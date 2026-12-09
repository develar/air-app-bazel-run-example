#!/usr/bin/env bun
/**
 * EXAMPLE ONLY: a sample of an Air user app for tests, not a product.
 *
 * `run-configs`: a user app that lists the `DevMainKt` run configurations of the IntelliJ monorepo with their Bazel
 * targets, and runs a target with `./bazel.cmd run <target>` with no agent turn. The IDE shows the view `main` in the
 * bottom tool window "Bazel Run". The view is a `tool:` view: the IDE calls the tool `show` and renders its A2UI answer.
 *
 * Usage:
 *   run-configs.ts serve [--project <dir>]    the MCP server of the app over stdio; Air starts it
 *   run-configs.ts render [--project <dir>]   read the table, render, print the full document
 *
 * The tools are `show`, `run`, `stop`, `refresh`, and `facts` ([runConfigsTools]). The launch table comes from
 * `build/docs/scripts/launchData.ts` of the project, so a lease reads its own table. A run is a detached process group
 * with its output in `<project>/out/genui-apps/run-configs/<target>.log`. The runs and the recent targets live in
 * `<project>/.awb/genui-apps/run-configs/runs.json`. While a run lives, a timer reads the status every few seconds,
 * and each change sends the event `refresh` to the views.
 */
import {spawn} from "node:child_process";
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync} from "node:fs";
import {open, stat} from "node:fs/promises";
import {dirname, join} from "node:path";
import {pathToFileURL} from "node:url";
import {
  AIR_CATALOG_ID,
  appTool,
  badge,
  binding,
  button,
  callout,
  card,
  choicePicker,
  codeBlock,
  column,
  type Component,
  type Envelope,
  list,
  row,
  surfaceDocument,
  type SurfaceState,
  template,
  text,
  textField,
} from "../genui-apps/scripts/a2ui.ts";
import {
  A2UI_RESOURCE_URI,
  answerView,
  AppError,
  AppStore,
  AppViews,
  arg,
  argsSchema,
  type App,
  type AppTool,
  type Banner,
  bannerCallout,
  BaseCache,
  type CallMeta,
  firstLine,
  refusal,
  runApp,
  stringArg,
  textResult,
  type ToolResult,
} from "../genui-apps/scripts/app-server.ts";

export const APP = "run-configs";
export const TITLE = "Bazel Run";
export const SURFACE_ID = APP;
/** The surface of the header in the title of the tool window. */
export const HEADER_SURFACE_ID = `${APP}-header`;
/** The value of the group choice that shows each group. */
export const ALL_GROUPS = "*";
/** The data model paths that the view owns: the filter. */
export const VIEW_STATE = ["/view"] as const;
/** The table of the ultimate half. A project without it has no run configurations. */
export const TABLE_FILE = "build/dev_server_run_configurations.bzl";
/** The tables that the launch entries read. A change of one of them reads the entries again. */
export const TABLE_FILES = [TABLE_FILE, "community/build/dev_server_run_configurations.bzl"];
/** The loader of the launch entries in the project. */
export const LAUNCH_DATA_FILE = "build/docs/scripts/launchData.ts";
/** The folder of the Bazel logs, relative to the project. */
export const LOG_DIR = "out/genui-apps/run-configs";
/** The line of the IDE log at the end of the start of the IDE. */
export const IDE_STARTED = "IDE STARTED";
/** The view shows this many recent targets. */
export const RECENT_CAP = 8;
/** The active row shows this many last lines of the Bazel log. */
export const LOG_LINES = 15;
/** The period of the status timer while a run lives. */
export const WATCH_MS = 3000;
/** The variables that the child process does not get. */
export const DROPPED_ENV = /^(CLAUDE_|ANTHROPIC_|AIR_CLI_)/;

/** One launch target of the table, as `loadLaunchEntries` of `launchData.ts` gives it. */
export interface LaunchEntry {
  name: string;
  target: string;
  command: string;
  half: "ultimate" | "community";
  configurationFile: string;
  product?: string;
}

/** One run as the store keeps it. */
export interface RunRecord {
  target: string;
  pid: number;
  startedAt: number;
  logPath: string;
  /** The size of the IDE log of the target at the start, so the status reads only the new lines. */
  ideLogOffset: number;
  /** The exit code of the exit handler. Null after a signal. Undefined while the run lives or when the code is unknown. */
  exitCode?: number | null;
  /** The time when the app saw the end of the run. */
  endedAt?: number;
  /** The time of the first `IDE STARTED` line of this run. */
  ideStartedAt?: number;
  /** True after a click of Stop. */
  stopRequested?: boolean;
}

export interface RunsFile {
  runs: Record<string, RunRecord>;
  /** The recent targets, the newest first. */
  recent: string[];
}

export type RunStatus = "building" | "running" | "exited" | "failed" | "stopped";

/** A run with its status now. */
export interface RunView {
  target: string;
  status: RunStatus;
  /** The text of the status chip, such as `failed 1`. */
  label: string;
  startedAt: number;
  logPath: string;
}

/** The outside world of the app, replaced in tests. */
export interface Runtime {
  now(): number;
  /** The launch entries of the project, or null when the project has no table. */
  entries(): Promise<LaunchEntry[] | null>;
  /**
   * Starts `./bazel.cmd run <target>` in the project as its own process group, with stdin ignored and the output in
   * `logPath`. `onExit` gets the exit code, or null after a signal. The result is the pid.
   */
  spawn(target: string, logPath: string, onExit: (code: number | null) => void): number;
  /** True while the process group of `pid` lives. */
  alive(pid: number): boolean;
  /** Sends SIGTERM to the process group of `pid`. False when the group is gone. */
  terminate(pid: number): boolean;
  /** The size of a file, or 0 when it is missing. */
  fileSize(path: string): Promise<number>;
  /** The text of a file from the byte `offset`, or null when it is missing. */
  readFrom(path: string, offset: number): Promise<string | null>;
  /** Runs `tick` every `ms` milliseconds. The result stops the timer. The timer keeps no process alive. */
  every(ms: number, tick: () => void): () => void;
}

// ---------------------------------------------------------------------------------------------
// Targets, paths, and statuses

/** The name of a target, the part after the colon: `idea` of `//build:idea` and `idea_community` of `@community//build:idea_community`. */
export function targetName(target: string): string {
  return target.slice(target.lastIndexOf(":") + 1);
}

/** A file name for a target: `build_idea` of `//build:idea`, `community_build_idea_community` of `@community//build:idea_community`. */
export function targetFileName(target: string): string {
  return target.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
}

/** The Bazel log of a target, relative to the project. */
export function logPathOf(target: string): string {
  return `${LOG_DIR}/${targetFileName(target)}.log`;
}

/**
 * The IDE log of a target, relative to the project. A target passes `${BUILD_WORKSPACE_DIRECTORY}/out/dev-data/<name>`
 * as its data directories, and the log directory is `system/log`. A target of the community half runs from the
 * project root too, so its log is under the same `out/dev-data`.
 */
export function ideLogPathOf(target: string): string {
  return `out/dev-data/${targetName(target)}/system/log/idea.log`;
}

/** The time of a line of the IDE log, such as `2026-10-05 07:23:36,019`, in the local time, or null. */
export function ideLogTime(line: string): number | null {
  const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d),(\d{3})/.exec(line);
  if (match === null) return null;
  const at = new Date(`${match[1]}T${match[2]}.${match[3]}`).getTime();
  return Number.isNaN(at) ? null : at;
}

/** True when `text` holds an `IDE STARTED` line at or after `since`. The log writes whole seconds and milliseconds, so one second of skew counts. */
export function ideStartedSince(text: string, since: number): boolean {
  for (const line of text.split("\n")) {
    if (!line.includes(IDE_STARTED)) continue;
    const at = ideLogTime(line);
    if (at !== null && at >= since - 1000) return true;
  }
  return false;
}

/** The last `count` lines of a Bazel log, without the color codes and the carriage returns. */
export function logTail(textValue: string, count = LOG_LINES): string[] {
  const lines = textValue
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((it) => it.slice(it.lastIndexOf("\r") + 1).trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-count);
}

/** The status of an ended run. */
function endedStatus(record: RunRecord): {status: RunStatus; label: string} {
  if (record.stopRequested || record.exitCode === null || record.exitCode === undefined) return {status: "stopped", label: "stopped"};
  return record.exitCode === 0 ? {status: "exited", label: "exited 0"} : {status: "failed", label: `failed ${record.exitCode}`};
}

const LIVE: ReadonlySet<RunStatus> = new Set(["building", "running"]);

export const isLive = (status: RunStatus) => LIVE.has(status);

// ---------------------------------------------------------------------------------------------
// The store

/** The runs of the project in `<project>/.awb/genui-apps/run-configs/runs.json`. */
export class RunStore extends AppStore {
  constructor(projectDir: string) {
    super(projectDir, APP);
  }

  async read(): Promise<RunsFile> {
    const file = await this.readJson<RunsFile>("runs.json");
    return {runs: file?.runs ?? {}, recent: file?.recent ?? []};
  }

  write(file: RunsFile): Promise<void> {
    return this.writeJson("runs.json", file);
  }
}

// ---------------------------------------------------------------------------------------------
// The context and the status read

export interface Context {
  runtime: Runtime;
  projectDir: string;
  store: RunStore;
  bases: BaseCache;
  views: AppViews;
  watcher: Watcher;
  /** The group that the header shows, or [ALL_GROUPS]. The header holds the choice, and the view follows it. */
  group: string;
  /** The store writes go one after another, so an exit handler and a call do not lose a write. */
  queue: Promise<unknown>;
}

/** Runs `change` on the runs file after each earlier change, and writes the result when it changed. */
async function updateRuns<T>(ctx: Context, change: (file: RunsFile) => Promise<T> | T): Promise<T> {
  const next = ctx.queue.then(async () => {
    const file = await ctx.store.read();
    const before = JSON.stringify(file);
    const result = await change(file);
    if (JSON.stringify(file) !== before) await ctx.store.write(file);
    return result;
  });
  ctx.queue = next.catch(() => undefined);
  return next;
}

/**
 * The status of each run now. A run whose process group is gone with no exit code ends as `stopped`, as after a restart
 * of the server. A live run reads the new lines of its IDE log once, until the `IDE STARTED` line of this run shows.
 * The changes go to the store.
 */
export async function readRuns(ctx: Context): Promise<{views: RunView[]; recent: string[]}> {
  return updateRuns(ctx, async (file) => {
    const views: RunView[] = [];
    for (const record of Object.values(file.runs)) {
      if (record.endedAt === undefined && !ctx.runtime.alive(record.pid)) record.endedAt = ctx.runtime.now();
      let status: {status: RunStatus; label: string};
      if (record.endedAt !== undefined) {
        status = endedStatus(record);
      }
      else {
        if (record.ideStartedAt === undefined) {
          const path = join(ctx.projectDir, ideLogPathOf(record.target));
          const size = await ctx.runtime.fileSize(path);
          const textValue = await ctx.runtime.readFrom(path, size < record.ideLogOffset ? 0 : record.ideLogOffset);
          if (textValue !== null && ideStartedSince(textValue, record.startedAt)) record.ideStartedAt = ctx.runtime.now();
        }
        status = record.ideStartedAt === undefined ? {status: "building", label: "building"} : {status: "running", label: "running"};
      }
      views.push({target: record.target, ...status, startedAt: record.startedAt, logPath: record.logPath});
    }
    views.sort((a, b) => b.startedAt - a.startedAt);
    return {views, recent: [...file.recent]};
  });
}

/**
 * The status timer. While a run lives, it reads the runs every [WATCH_MS] and sends `refresh` to the views on each
 * change of a status, and while a run builds, on each growth of its Bazel log. It stops when no run lives.
 */
export class Watcher {
  private stopTimer: (() => void) | null = null;
  private last: string | null = null;

  constructor(private readonly ctx: () => Context) {
  }

  get running(): boolean {
    return this.stopTimer !== null;
  }

  /** Starts the timer when it does not run. */
  ensure(): void {
    if (this.stopTimer !== null) return;
    this.stopTimer = this.ctx().runtime.every(WATCH_MS, () => void this.tick().catch((error) => console.error(error)));
  }

  /** Starts the timer when a run lives. */
  async start(): Promise<void> {
    const {views} = await readRuns(this.ctx());
    this.last = await this.signature(views);
    if (views.some((it) => isLive(it.status))) this.ensure();
  }

  /** Reads the runs once, and sends `refresh` to each view after a change. */
  async tick(): Promise<void> {
    const ctx = this.ctx();
    const {views} = await readRuns(ctx);
    const signature = await this.signature(views);
    if (signature !== this.last) {
      this.last = signature;
      await ctx.views.notifyView(undefined, "refresh");
    }
    if (!views.some((it) => isLive(it.status))) {
      this.stopTimer?.();
      this.stopTimer = null;
    }
  }

  private async signature(views: RunView[]): Promise<string> {
    const parts: string[] = [];
    for (const view of views) {
      const size = view.status === "building" ? await this.ctx().runtime.fileSize(join(this.ctx().projectDir, view.logPath)) : 0;
      parts.push(`${view.target}=${view.label}@${view.startedAt}:${size}`);
    }
    return parts.join(";");
  }
}

// ---------------------------------------------------------------------------------------------
// A2UI document

export interface RenderInput {
  /** The launch entries, or null when the project has no table. */
  entries: LaunchEntry[] | null;
  runs: RunView[];
  recent: string[];
  filter: string;
  banner: Banner | null;
  /** The target of the active row and the last lines of its Bazel log, or null. */
  active: {target: string; lines: string[]} | null;
  /** The group that the header shows. Absent or [ALL_GROUPS] shows each group. */
  group?: string;
}

/** The component tree. It is the same for any data: each optional part is a template over a list of zero or one item. */
export function components(): Component[] {
  return [
    column("root", ["header", "banner", "filter", "sections", "empty", "footer"], {gap: "md"}),
    row("header", ["headText", "refreshBtn"], {gap: "sm", align: "center"}),
    column("headText", ["title", "counts"], {gap: "xs", weight: 1}),
    text("title", TITLE, {variant: "h3"}),
    text("counts", binding("/header/counts"), {variant: "caption", tone: "muted"}),
    button("refreshBtn", "Refresh", appTool("show", {}), {size: "xs", variant: "borderless", icon: "refresh-cw"}),
    column("banner", template("bannerBox", "/banner"), {gap: "none"}),
    callout("bannerBox", binding("variant"), binding("title"), {text: binding("text")}),
    textField("filter", {
      label: "Filter",
      value: binding("/view/filter"),
      placeholder: "Name or target",
      // Each keystroke calls show, so the list filters as the user types. The driver coalesces the waiting calls.
      onChange: appTool("show", {}),
      onSubmit: appTool("show", {}),
    }),
    column("sections", template("section", "/sections"), {gap: "md"}),
    card("section", "sectionList", {title: binding("title"), size: "sm"}),
    list("sectionList", template("runRow", "rows"), {divided: true}),
    // One configuration: the name, the status chip, Run, and Stop, then the target, then the log of the active row.
    column("runRow", ["runTop", "runTarget", "runLog"], {gap: "xs"}),
    row("runTop", ["runName", "runBadge", "runBtn", "stopSlot"], {gap: "sm", align: "center"}),
    text("runName", binding("name"), {emphasis: "medium", truncate: true, weight: 1}),
    row("runBadge", template("statusBadge", "badge"), {gap: "none"}),
    badge("statusBadge", binding("text"), {variant: binding("variant")}),
    button("runBtn", "Run", appTool("run", {target: binding("target")}), {size: "xs", variant: "secondary", icon: "play", disabled: binding("live")}),
    row("stopSlot", template("stopBtn", "stop"), {gap: "none"}),
    button("stopBtn", "Stop", appTool("stop", {target: binding("target")}), {size: "xs", variant: "destructive", icon: "circle-stop"}),
    text("runTarget", binding("target"), {variant: "caption", tone: "muted", mono: true, truncate: true}),
    column("runLog", template("logBlock", "log"), {gap: "none"}),
    codeBlock("logBlock", "text", binding("text"), {title: binding("title")}),
    column("empty", template("emptyText", "/empty"), {gap: "none"}),
    text("emptyText", binding("text"), {variant: "caption"}),
    text("footer", binding("/footer"), {variant: "caption", tone: "muted"}),
  ];
}

const BADGE_VARIANTS: Readonly<Record<RunStatus, string>> = {
  building: "info",
  running: "success",
  exited: "neutral",
  failed: "danger",
  stopped: "warning",
};

/** The group of an entry: `Community` for the community half, one group for each JetBrains Client, else the product. */
export function groupOf(entry: LaunchEntry): string {
  if (entry.half === "community") return "Community";
  const product = entry.product ?? "Other";
  if (product.endsWith("JetBrainsClient")) return "JetBrains Client";
  return product.charAt(0).toUpperCase() + product.slice(1);
}

/** True when the name or the target of `entry` holds `filter`, in any case. An empty filter matches each entry. */
export function matches(entry: Pick<LaunchEntry, "name" | "target">, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  return needle === "" || entry.name.toLowerCase().includes(needle) || entry.target.toLowerCase().includes(needle);
}

/** The data model of the view. Pure: the same input gives the same model. */
export function dataModel(input: RenderInput): Record<string, unknown> {
  const {entries, runs, recent, filter, banner, active} = input;
  const group = input.group ?? ALL_GROUPS;
  const names = new Map((entries ?? []).map((it) => [it.target, it.name]));
  const byTarget = new Map<string, RunView>();
  for (const run of runs) if (!byTarget.has(run.target)) byTarget.set(run.target, run);
  let logShown = false;
  const rowOf = (target: string, withLog: boolean) => {
    const run = byTarget.get(target);
    const live = run !== undefined && isLive(run.status);
    const showLog = withLog && !logShown && active !== null && active.target === target;
    if (showLog) logShown = true;
    return {
      name: names.get(target) ?? targetName(target),
      target,
      live,
      badge: run === undefined ? [] : [{text: run.label, variant: BADGE_VARIANTS[run.status]}],
      stop: live ? [{target}] : [],
      log: showLog ? [{title: `Bazel log, last ${LOG_LINES} lines`, text: active!.lines.join("\n") || "The log is empty."}] : [],
    };
  };

  const sections: Array<{title: string; rows: unknown[]}> = [];
  const liveRuns = runs.filter((it) => isLive(it.status));
  if (liveRuns.length > 0) sections.push({title: "Running", rows: liveRuns.map((it) => rowOf(it.target, true))});
  const recentRows = recent.filter((it) => !liveRuns.some((run) => run.target === it)).slice(0, RECENT_CAP);
  if (recentRows.length > 0) sections.push({title: "Recent", rows: recentRows.map((it) => rowOf(it, true))});

  const groups = new Map<string, LaunchEntry[]>();
  for (const entry of entries ?? []) {
    if (!matches(entry, filter)) continue;
    const entryGroup = groupOf(entry);
    if (group !== ALL_GROUPS && entryGroup !== group) continue;
    groups.set(entryGroup, [...(groups.get(entryGroup) ?? []), entry]);
  }
  const order = [...groups.keys()].sort((a, b) => (a === "Community" ? 1 : b === "Community" ? -1 : a.localeCompare(b)));
  for (const name of order) {
    const rows = groups.get(name)!;
    sections.push({title: `${name} (${rows.length})`, rows: rows.map((it) => rowOf(it.target, false))});
  }

  const building = liveRuns.filter((it) => it.status === "building").length;
  const counts = entries === null
    ? "No run configurations."
    : `${entries.length} configurations. ${liveRuns.length - building} running, ${building} building.`;
  const emptyBanner: Banner = {
    variant: "info",
    title: "No Bazel run configurations",
    text: `This project has no ${TABLE_FILE}. Open the IntelliJ monorepo to run its configurations.`,
  };
  const shownBanner = banner ?? (entries === null ? emptyBanner : null);
  return {
    header: {counts},
    banner: shownBanner === null ? [] : [bannerCallout(shownBanner)],
    view: {filter},
    sections,
    empty: entries !== null && entries.length > 0 && groups.size === 0 ? [{text: "No configuration matches the filter."}] : [],
    footer: `Run calls ./bazel.cmd run <target> in the project. The log of each run is in ${LOG_DIR}.`,
  };
}

/** The surface of the view. Pure: the same input gives the same surface. */
export function render(input: RenderInput): SurfaceState {
  return {components: components(), dataModel: dataModel(input)};
}

/** The component tree of the header: one drop-down list of the groups. */
export function headerComponents(): Component[] {
  return [
    row("root", ["groupPicker"], {gap: "none", align: "center"}),
    choicePicker("groupPicker", binding("/groups"), binding("/view/group"), {
      displayStyle: "dropdown",
      placeholder: "All groups",
      onChange: appTool("groups", {}),
    }),
  ];
}

/** The groups of the entries, sorted as the view sorts its sections. */
export function groupNames(entries: LaunchEntry[] | null): string[] {
  const names = [...new Set((entries ?? []).map(groupOf))];
  return names.sort((a, b) => (a === "Community" ? 1 : b === "Community" ? -1 : a.localeCompare(b)));
}

/** The surface of the header. Pure: the same input gives the same surface. */
export function renderHeader(entries: LaunchEntry[] | null, group: string): SurfaceState {
  return {
    components: headerComponents(),
    dataModel: {
      groups: [{label: "All groups", value: ALL_GROUPS}, ...groupNames(entries).map((it) => ({label: it, value: it}))],
      view: {group: [group]},
    },
  };
}

/** The group choice that the header holds, or null when it holds none. */
function headerGroupOf(meta: CallMeta): string | null {
  const view = meta.dataModel.view;
  const value = view !== null && typeof view === "object" ? (view as Record<string, unknown>).group : undefined;
  return Array.isArray(value) && typeof value[0] === "string" && value[0] !== "" ? value[0] : null;
}

/** The full document of the view. */
export function messages(input: RenderInput): Envelope[] {
  return surfaceDocument(SURFACE_ID, AIR_CATALOG_ID, render(input));
}

// ---------------------------------------------------------------------------------------------
// Tools

/** The filter of the view: the argument, else the filter that the view holds. */
function filterOf(meta: CallMeta, argument: string | undefined): string {
  if (argument !== undefined) return argument;
  const view = meta.dataModel.view;
  const value = view !== null && typeof view === "object" ? (view as Record<string, unknown>).filter : undefined;
  return typeof value === "string" ? value : "";
}

/** Reads the table and the runs, and builds the input of the view. */
export async function readInput(ctx: Context, filter: string, banner: Banner | null): Promise<RenderInput> {
  const entries = await ctx.runtime.entries();
  const {views, recent} = await readRuns(ctx);
  const head = views.find((it) => isLive(it.status)) ?? views[0];
  let active: RenderInput["active"] = null;
  if (head !== undefined) {
    const textValue = await ctx.runtime.readFrom(join(ctx.projectDir, head.logPath), 0);
    active = {target: head.target, lines: logTail(textValue ?? "")};
  }
  return {entries, runs: views, recent, filter, banner, active, group: ctx.group};
}

/** The sentence for the agent: the banner, or the counts. */
function sentence(input: RenderInput): string {
  if (input.banner !== null) return `${input.banner.title}. ${input.banner.text}`;
  if (input.entries === null) return "The project has no Bazel run configurations.";
  const live = input.runs.filter((it) => isLive(it.status));
  return `${input.entries.length} configurations. ${live.length === 0 ? "No run lives." : `Live: ${live.map((it) => `${it.target} (${it.label})`).join(", ")}.`}`;
}

/** Answers the view. `filter` of a call writes the filter of the view. */
async function present(ctx: Context, meta: CallMeta, banner: Banner | null, filterArgument?: string): Promise<ToolResult> {
  const input = await readInput(ctx, filterOf(meta, filterArgument), banner);
  return answerView(sentence(input), meta, render(input), {
    surfaceId: SURFACE_ID,
    viewState: VIEW_STATE,
    cache: ctx.bases,
    title: TITLE,
    ...(filterArgument === undefined ? {} : {set: {"/view/filter": filterArgument}}),
  });
}

/** The entry of `target`, or a refusal. */
async function entryOf(ctx: Context, target: string): Promise<LaunchEntry> {
  const entries = await ctx.runtime.entries();
  const entry = entries?.find((it) => it.target === target);
  if (entry === undefined) throw new AppError(`The target ${target} is not a run configuration of this project.`);
  return entry;
}

export function runConfigsTools(ctx: Context): AppTool[] {
  const targetArg = argsSchema({target: arg.string("The Bazel target of the run configuration, such as //build:idea.")}, ["target"]);
  return [
    {
      name: "show",
      description: "Shows the run configurations with their Bazel targets, the live runs, and the recent runs. filter limits the configurations to a name or a target.",
      inputSchema: argsSchema({filter: arg.string("The text that the name or the target holds.")}),
      readOnlyHint: true,
      destructiveHint: false,
      ui: A2UI_RESOURCE_URI,
      handler: (args, meta) => present(ctx, meta, null, typeof args.filter === "string" ? args.filter : undefined),
    },
    {
      name: "run",
      description: "Runs ./bazel.cmd run <target> in the project. The target must be a run configuration of the table, and it must not run already.",
      inputSchema: targetArg,
      readOnlyHint: false,
      destructiveHint: false,
      ui: A2UI_RESOURCE_URI,
      handler: async (args, meta) => {
        const target = stringArg(args.target);
        const entry = await entryOf(ctx, target);
        const logPath = logPathOf(target);
        // The check and the start run in one store change, so a second click waits and sees the first run.
        await updateRuns(ctx, async (file) => {
          const last = file.runs[target];
          if (last !== undefined && last.endedAt === undefined && ctx.runtime.alive(last.pid)) throw new AppError(`${entry.name} runs already. Stop it first.`);
          const ideLogOffset = await ctx.runtime.fileSize(join(ctx.projectDir, ideLogPathOf(target)));
          const startedAt = ctx.runtime.now();
          const pid = ctx.runtime.spawn(target, join(ctx.projectDir, logPath), (code) => {
            void updateRuns(ctx, (later) => {
              const record = later.runs[target];
              if (record?.pid === pid && record.endedAt === undefined) {
                record.exitCode = code;
                record.endedAt = ctx.runtime.now();
              }
            }).then(() => ctx.watcher.tick()).catch((error) => console.error(error));
          });
          file.runs[target] = {target, pid, startedAt, logPath, ideLogOffset};
          file.recent = [target, ...file.recent.filter((it) => it !== target)].slice(0, RECENT_CAP);
        });
        ctx.watcher.ensure();
        return present(ctx, meta, {variant: "success", title: `Started ${entry.name}`, text: `The log is in ${logPath}.`});
      },
    },
    {
      name: "stop",
      description: "Stops the run of a target: SIGTERM to its process group.",
      inputSchema: targetArg,
      readOnlyHint: false,
      destructiveHint: true,
      ui: A2UI_RESOURCE_URI,
      handler: async (args, meta) => {
        const target = stringArg(args.target);
        const {views} = await readRuns(ctx);
        if (!views.some((it) => it.target === target && isLive(it.status))) throw new AppError(`The target ${target} does not run.`);
        await updateRuns(ctx, (file) => {
          const record = file.runs[target];
          record.stopRequested = true;
          if (!ctx.runtime.terminate(record.pid)) record.endedAt = ctx.runtime.now();
        });
        ctx.watcher.ensure();
        const name = (await ctx.runtime.entries())?.find((it) => it.target === target)?.name ?? target;
        return present(ctx, meta, {variant: "info", title: `Stopping ${name}`, text: "The app sent SIGTERM to the process group of the run."});
      },
    },
    {
      name: "groups",
      description: "Shows the group choice of the header of the tool window. A choice limits the list of the view to one group.",
      inputSchema: argsSchema(),
      readOnlyHint: true,
      destructiveHint: false,
      ui: A2UI_RESOURCE_URI,
      handler: async (_args, meta) => {
        // The header holds the choice, so it also gives the choice back after a restart of the server.
        const chosen = headerGroupOf(meta);
        if (chosen !== null && chosen !== ctx.group) {
          ctx.group = chosen;
          await ctx.views.notifyView(undefined, "refresh");
        }
        const entries = await ctx.runtime.entries();
        const text = ctx.group === ALL_GROUPS ? "The view shows each group." : `The view shows the group ${ctx.group}.`;
        return answerView(text, meta, renderHeader(entries, ctx.group), {surfaceId: HEADER_SURFACE_ID, viewState: VIEW_STATE, cache: ctx.bases});
      },
    },
    {
      name: "refresh",
      description: "Makes each open view of the app call show again. The title action of the tool window calls it.",
      inputSchema: argsSchema(),
      readOnlyHint: true,
      destructiveHint: false,
      handler: async () => {
        const sent = await ctx.views.notifyView(undefined, "refresh");
        return textResult(sent ? "Each open view shows the new data." : "No view is connected.");
      },
    },
    {
      name: "facts",
      description: "The run configurations, the runs with their status, and the recent targets, as JSON.",
      inputSchema: argsSchema(),
      readOnlyHint: true,
      destructiveHint: false,
      handler: async () => {
        const entries = await ctx.runtime.entries();
        const {views, recent} = await readRuns(ctx);
        return textResult(JSON.stringify({
          configurations: entries?.map((it) => ({name: it.name, target: it.target, group: groupOf(it)})) ?? null,
          runs: views,
          recent,
        }));
      },
    },
  ];
}

export const INSTRUCTIONS =
  "Bazel Run lists the DevMainKt run configurations of the IntelliJ monorepo with their Bazel targets. `show {filter?}` shows them, " +
  "`run {target}` runs ./bazel.cmd run <target>, `stop {target}` stops a run, and `facts` gives the configurations and the runs as JSON. " +
  "Run a target only when the user asks for it.";

// ---------------------------------------------------------------------------------------------
// The live runtime

/** The environment of the child: the environment of the server without [DROPPED_ENV]. */
export function childEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && !DROPPED_ENV.test(key)) out[key] = value;
  return out;
}

/** The runtime of the project directory. */
export function liveRuntime(projectDir: string): Runtime {
  let cache: {key: string; entries: LaunchEntry[]} | null = null;
  const mtimes = () => TABLE_FILES.map((it) => {
    try {
      return statSync(join(projectDir, it)).mtimeMs;
    }
    catch {
      return 0;
    }
  }).join(",");
  return {
    now: () => Date.now(),
    entries: async () => {
      if (!existsSync(join(projectDir, TABLE_FILE))) return null;
      const key = mtimes();
      if (cache?.key === key) return cache.entries;
      const loader = join(projectDir, LAUNCH_DATA_FILE);
      if (!existsSync(loader)) throw new AppError(`The project has ${TABLE_FILE} but no ${LAUNCH_DATA_FILE}, so the app cannot read the table.`);
      const module = (await import(pathToFileURL(loader).href)) as {
        loadLaunchEntries(findings: Array<{file: string; line: number; message: string}>, readFile: (path: string) => string): LaunchEntry[];
      };
      const findings: Array<{file: string; line: number; message: string}> = [];
      const entries = module.loadLaunchEntries(findings, (path) => readFileSync(join(projectDir, path), "utf8"));
      for (const finding of findings) console.error(`${finding.file}:${finding.line}: ${finding.message}`);
      cache = {key, entries};
      return entries;
    },
    spawn: (target, logPath, onExit) => {
      mkdirSync(dirname(logPath), {recursive: true});
      const fd = openSync(logPath, "w");
      writeSync(fd, `$ ./bazel.cmd run ${target}\n`);
      let child: ReturnType<typeof spawn>;
      try {
        // stdin and stdout of the server carry the protocol, so the child never inherits them.
        // bazel.cmd is a script for sh and cmd with no shebang, so the system cannot start it directly (ENOEXEC).
        const [command, args] = process.platform === "win32"
          ? ["cmd.exe", ["/d", "/s", "/c", "bazel.cmd", "run", target]]
          : ["/bin/sh", ["./bazel.cmd", "run", target]];
        child = spawn(command, args, {cwd: projectDir, detached: true, stdio: ["ignore", fd, fd], env: childEnv()});
      }
      finally {
        closeSync(fd);
      }
      if (child.pid === undefined) throw new AppError(`./bazel.cmd did not start in ${projectDir}.`);
      child.on("error", (error) => console.error(`run ${target}: ${firstLine(error)}`));
      child.on("exit", (code) => onExit(code));
      child.unref();
      return child.pid;
    },
    alive: (pid) => {
      try {
        process.kill(-pid, 0);
        return true;
      }
      catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    terminate: (pid) => {
      try {
        process.kill(-pid, "SIGTERM");
        return true;
      }
      catch {
        return false;
      }
    },
    fileSize: async (path) => {
      try {
        return (await stat(path)).size;
      }
      catch {
        return 0;
      }
    },
    readFrom: async (path, offset) => {
      let handle;
      try {
        handle = await open(path, "r");
      }
      catch {
        return null;
      }
      try {
        const size = (await handle.stat()).size;
        const start = Math.min(offset, size);
        const buffer = Buffer.alloc(size - start);
        await handle.read(buffer, 0, buffer.length, start);
        return buffer.toString("utf8");
      }
      finally {
        await handle.close();
      }
    },
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

/** The context of one server process. */
export function makeContext(projectDir: string, runtime: Runtime): Context {
  const ctx: Context = {
    runtime,
    projectDir,
    store: new RunStore(projectDir),
    bases: new BaseCache(),
    views: new AppViews(),
    watcher: new Watcher(() => ctx),
    group: ALL_GROUPS,
    queue: Promise.resolve(),
  };
  return ctx;
}

export function runConfigsApp(ctx: Context): App {
  return {
    name: APP,
    instructions: INSTRUCTIONS,
    tools: runConfigsTools(ctx),
    views: ctx.views,
    render: async () => messages(await readInput(ctx, "", null)),
  };
}

if (import.meta.main) {
  await runApp(async (projectDir, args) => {
    const ctx = makeContext(projectDir, liveRuntime(projectDir));
    if (args.command === "serve") await ctx.watcher.start().catch((error) => console.error(refusal(error).content[0].text));
    return runConfigsApp(ctx);
  });
}
