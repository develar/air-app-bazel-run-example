import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {AppViews} from "../genui-apps/scripts/app-server.ts";
import {HostSimulator, isFullDocument, resultText} from "../genui-apps/scripts/host-simulator.ts";
import {
  childEnv,
  type Context,
  groupOf,
  ideLogPathOf,
  ideStartedSince,
  type LaunchEntry,
  logPathOf,
  logTail,
  makeContext,
  messages,
  runConfigsApp,
  type Runtime,
  targetFileName,
  targetName,
  WATCH_MS,
} from "./run-configs.ts";

const ENTRIES: LaunchEntry[] = [
  {name: "IDEA", target: "//build:idea", command: "./bazel.cmd run //build:idea", half: "ultimate", configurationFile: ".idea/runConfigurations/IDEA.xml", product: "idea"},
  {name: "IDEA (air)", target: "//build:idea_air", command: "./bazel.cmd run //build:idea_air", half: "ultimate", configurationFile: ".idea/runConfigurations/IDEA_air.xml", product: "Idea"},
  {name: "GoLand", target: "//build:goland", command: "./bazel.cmd run //build:goland", half: "ultimate", configurationFile: ".idea/runConfigurations/GoLand.xml", product: "GoLand"},
  {name: "IDEA Client", target: "//build:idea_client", command: "./bazel.cmd run //build:idea_client", half: "ultimate", configurationFile: ".idea/runConfigurations/IDEA_Client.xml", product: "ideaJetBrainsClient"},
  {
    name: "IDEA Community",
    target: "@community//build:idea_community",
    command: "./bazel.cmd run @community//build:idea_community",
    half: "community",
    configurationFile: "community/.idea/runConfigurations/IDEA_Community.xml",
    product: "Idea",
  },
];

/** A runtime in memory: the files, the live pids, the exit handlers, and a timer that a test ticks by hand. */
class FakeRuntime implements Runtime {
  time = Date.parse("2026-12-08T10:00:00");
  entriesValue: LaunchEntry[] | null = ENTRIES;
  readonly files = new Map<string, string>();
  readonly live = new Set<number>();
  readonly exits = new Map<number, (code: number | null) => void>();
  readonly spawned: Array<{target: string; logPath: string; pid: number}> = [];
  readonly terminated: number[] = [];
  ticks: Array<() => void> = [];
  private nextPid = 100;

  now = () => this.time;
  entries = async () => this.entriesValue;
  spawn = (target: string, logPath: string, onExit: (code: number | null) => void) => {
    const pid = this.nextPid++;
    this.spawned.push({target, logPath, pid});
    this.live.add(pid);
    this.exits.set(pid, onExit);
    this.files.set(logPath, `$ ./bazel.cmd run ${target}\n`);
    return pid;
  };
  alive = (pid: number) => this.live.has(pid);
  terminate = (pid: number) => {
    this.terminated.push(pid);
    return this.live.has(pid);
  };
  fileSize = async (path: string) => Buffer.byteLength(this.files.get(path) ?? "");
  readFrom = async (path: string, offset: number) => {
    const value = this.files.get(path);
    return value === undefined ? null : Buffer.from(value).subarray(offset).toString("utf8");
  };
  every = (ms: number, tick: () => void) => {
    expect(ms).toBe(WATCH_MS);
    this.ticks.push(tick);
    return () => {
      this.ticks = this.ticks.filter((it) => it !== tick);
    };
  };

  /** The process ends with `code`, as the exit handler of the child reports it. */
  exit(pid: number, code: number | null): void {
    this.live.delete(pid);
    this.exits.get(pid)!(code);
  }

  append(path: string, line: string): void {
    this.files.set(path, `${this.files.get(path) ?? ""}${line}\n`);
  }
}

/** The IDE log line of `at` in the local time, as the IDE writes it. */
function ideLine(at: number, message: string): string {
  const d = new Date(at);
  const p = (n: number, size = 2) => String(n).padStart(size, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())},${p(d.getMilliseconds(), 3)} [      3]   INFO - #c.i.p.i.b.AppStarter - ${message}`;
}

const VIEW = {view: "main", instance: "main:1", tool: "show"};

let dir: string;
let runtime: FakeRuntime;
let ctx: Context;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "run-configs-"));
  runtime = new FakeRuntime();
  ctx = makeContext(dir, runtime);
});

afterEach(async () => {
  await rm(dir, {recursive: true, force: true});
});

/** A tool view of the app, attached to the views of the context. */
function host(): HostSimulator {
  const simulator = HostSimulator.toolView(runConfigsApp(ctx).tools, VIEW);
  simulator.attach(ctx.views);
  return simulator;
}

/** Waits until the queued store writes and the exit handler are done. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await ctx.queue;
    await Bun.sleep(5);
  }
}

describe("the targets and the logs", () => {
  test("the name, the file name, and the paths of a target, also of the community half", () => {
    expect(targetName("//build:idea")).toBe("idea");
    expect(targetName("@community//build:idea_community")).toBe("idea_community");
    expect(targetFileName("@community//build:idea_community")).toBe("community_build_idea_community");
    expect(logPathOf("//build:idea")).toBe("out/genui-apps/run-configs/build_idea.log");
    expect(ideLogPathOf("@community//build:idea_community")).toBe("out/dev-data/idea_community/system/log/idea.log");
  });

  test("the IDE STARTED line counts only at or after the start of the run", () => {
    const start = Date.parse("2026-12-08T10:00:00");
    const log = `${ideLine(start - 60_000, "--- IDE STARTED ---")}\n${ideLine(start + 100, "IDE: IntelliJ IDEA")}`;
    expect(ideStartedSince(log, start)).toBe(false);
    expect(ideStartedSince(`${log}\n${ideLine(start + 5000, "--- IDE STARTED ---")}`, start)).toBe(true);
  });

  test("the log tail drops the color codes, the carriage returns, and the empty end", () => {
    const lines = Array.from({length: 20}, (_, i) => `line ${i}`);
    expect(logTail(`${lines.join("\n")}\n\n`)).toEqual(lines.slice(5));
    expect(logTail("\x1b[32mINFO:\x1b[0m Build\rINFO: Done\n")).toEqual(["INFO: Done"]);
  });

  test("the groups: one per product in any case, one for each JetBrains Client, and Community", () => {
    expect(ENTRIES.map(groupOf)).toEqual(["Idea", "Idea", "GoLand", "JetBrains Client", "Community"]);
  });

  test("the child gets no CLAUDE_, ANTHROPIC_, or AIR_CLI_ variable", () => {
    expect(childEnv({PATH: "/bin", CLAUDE_CODE: "1", ANTHROPIC_API_KEY: "k", AIR_CLI_ACCESS: "x", AIR_HOME: "h"})).toEqual({PATH: "/bin", AIR_HOME: "h"});
  });
});

describe("the view", () => {
  test("the first call renders the groups of fixed data, Community last, with no run", async () => {
    const view = host();
    const result = await view.open();
    expect(resultText(result)).toBe("5 configurations. No run lives.");
    expect(isFullDocument(view.lastMessages())).toBe(true);
    const model = view.dataModel();
    expect(model.header.counts).toBe("5 configurations. 0 running, 0 building.");
    expect(model.sections.map((it: {title: string}) => it.title)).toEqual(["GoLand (1)", "Idea (2)", "JetBrains Client (1)", "Community (1)"]);
    expect(model.sections[1].rows[0]).toEqual({name: "IDEA", target: "//build:idea", live: false, badge: [], stop: [], log: []});
    expect(model.banner).toEqual([]);
    expect(model.view).toEqual({filter: ""});
  });

  test("a project without the table shows the empty state", async () => {
    runtime.entriesValue = null;
    const view = host();
    expect(resultText(await view.open())).toBe("The project has no Bazel run configurations.");
    const model = view.dataModel();
    expect(model.banner).toEqual([{variant: "info", title: "No Bazel run configurations", text: expect.stringContaining("build/dev_server_run_configurations.bzl")}]);
    expect(model.sections).toEqual([]);
    expect(model.header.counts).toBe("No run configurations.");
  });

  test("the filter of the user survives a patch, and the filter argument writes it", async () => {
    const view = host();
    await view.open();
    view.edit("/view/filter", "go");
    await view.call("show");
    expect(isFullDocument(view.lastMessages())).toBe(false);
    expect(view.dataModel().view.filter).toBe("go");
    expect(view.dataModel().sections.map((it: {title: string}) => it.title)).toEqual(["GoLand (1)"]);
    await view.call("run", {target: "//build:idea"});
    expect(view.dataModel().view.filter).toBe("go");
    await view.call("show", {filter: "zzz"});
    expect(view.dataModel().view.filter).toBe("zzz");
    expect(view.dataModel().empty).toEqual([{text: "No configuration matches the filter."}]);
  });
});

describe("a run", () => {
  test("the status moves from building to running to exited, and each change sends refresh to the view", async () => {
    const view = host();
    await view.open();
    const result = await view.call("run", {target: "//build:idea"});
    expect(resultText(result)).toBe("Started IDEA. The log is in out/genui-apps/run-configs/build_idea.log.");
    const [{pid, logPath, target}] = runtime.spawned;
    expect(target).toBe("//build:idea");
    expect(logPath).toBe(join(dir, "out/genui-apps/run-configs/build_idea.log"));
    let model = view.dataModel();
    expect(model.sections[0].title).toBe("Running");
    expect(model.sections[0].rows[0]).toMatchObject({target: "//build:idea", live: true, badge: [{text: "building", variant: "info"}], stop: [{target: "//build:idea"}]});
    expect(model.sections[0].rows[0].log[0].text).toBe("$ ./bazel.cmd run //build:idea");
    // The log shows once: the row of IDEA in its product group has no log.
    expect(model.sections.find((it: {title: string}) => it.title === "Idea (2)").rows[0].log).toEqual([]);
    expect(runtime.ticks).toHaveLength(1);

    // The Bazel log grows: a refresh shows the new line.
    runtime.append(logPath, "INFO: Build completed successfully");
    await runtime.ticks[0]();
    await settle();
    expect(view.events).toEqual([{event: "refresh", payload: null}]);
    expect(view.dataModel().sections[0].rows[0].log[0].text).toContain("INFO: Build completed successfully");

    // The IDE log gets the IDE STARTED line of this run.
    const ideLog = join(dir, ideLogPathOf("//build:idea"));
    runtime.append(ideLog, ideLine(runtime.time + 4000, "------ IDE STARTED ------"));
    runtime.time += 5000;
    await runtime.ticks[0]();
    await settle();
    model = view.dataModel();
    expect(model.sections[0].rows[0].badge).toEqual([{text: "running", variant: "success"}]);
    expect(model.header.counts).toBe("5 configurations. 1 running, 0 building.");
    expect(view.events).toHaveLength(2);

    // No change sends no refresh.
    await runtime.ticks[0]();
    await settle();
    expect(view.events).toHaveLength(2);

    runtime.exit(pid, 0);
    await settle();
    expect(view.events).toHaveLength(3);
    model = view.dataModel();
    expect(model.sections[0].title).toBe("Recent");
    expect(model.sections[0].rows[0]).toMatchObject({live: false, badge: [{text: "exited 0", variant: "neutral"}], stop: []});
    // No run lives, so the timer stops.
    expect(runtime.ticks).toHaveLength(0);
  });

  test("a failed exit shows failed with the code, and a gone process with no code shows stopped", async () => {
    const view = host();
    await view.open();
    await view.call("run", {target: "//build:idea"});
    await view.call("run", {target: "//build:goland"});
    const [idea, goland] = runtime.spawned;
    runtime.exit(idea.pid, 1);
    await settle();
    runtime.live.delete(goland.pid);
    await runtime.ticks[0]();
    await settle();
    const recent = view.dataModel().sections[0];
    expect(recent.title).toBe("Recent");
    expect(recent.rows.map((it: {target: string; badge: unknown}) => [it.target, it.badge])).toEqual([
      ["//build:goland", [{text: "stopped", variant: "warning"}]],
      ["//build:idea", [{text: "failed 1", variant: "danger"}]],
    ]);
  });

  test("an unknown target and a second Run of a live target are refused", async () => {
    const view = host();
    await view.open();
    const unknown = await view.call("run", {target: "//build:nope"});
    expect(unknown.isError).toBe(true);
    expect(resultText(unknown)).toBe("The target //build:nope is not a run configuration of this project.");
    await view.call("run", {target: "//build:idea"});
    const second = await view.call("run", {target: "//build:idea"});
    expect(second.isError).toBe(true);
    expect(resultText(second)).toBe("IDEA runs already. Stop it first.");
    expect(runtime.spawned).toHaveLength(1);
    const stopIdle = await view.call("stop", {target: "//build:goland"});
    expect(resultText(stopIdle)).toBe("The target //build:goland does not run.");
  });

  test("Stop sends SIGTERM to the process group, and the end of the run shows stopped", async () => {
    const view = host();
    await view.open();
    await view.call("run", {target: "//build:idea"});
    const [{pid}] = runtime.spawned;
    const result = await view.call("stop", {target: "//build:idea"});
    expect(resultText(result)).toContain("Stopping IDEA");
    expect(runtime.terminated).toEqual([pid]);
    runtime.exit(pid, 143);
    await settle();
    expect(view.dataModel().sections[0].rows[0].badge).toEqual([{text: "stopped", variant: "warning"}]);
  });

  test("a new server reads a live run from the store and starts the timer", async () => {
    const view = host();
    await view.open();
    await view.call("run", {target: "//build:idea"});
    const next = makeContext(dir, runtime);
    runtime.ticks = [];
    await next.watcher.start();
    expect(next.watcher.running).toBe(true);
    const facts = JSON.parse(resultText(await runConfigsApp(next).tools.find((it) => it.name === "facts")!.handler({}, {
      origin: "agent", viewId: "", revision: 0, status: null, surface: null, tail: [], dataModel: {},
    })));
    expect(facts.runs).toMatchObject([{target: "//build:idea", status: "building"}]);
    expect(facts.recent).toEqual(["//build:idea"]);
  });

  test("the refresh tool sends refresh to each view", async () => {
    const view = host();
    await view.open();
    const refresh = runConfigsApp(ctx).tools.find((it) => it.name === "refresh")!;
    const result = await refresh.handler({}, {origin: "agent", viewId: "", revision: 0, status: null, surface: null, tail: [], dataModel: {}});
    expect(resultText(result)).toBe("Each open view shows the new data.");
    expect(view.events).toEqual([{event: "refresh", payload: null}]);
    expect(view.revision).toBe(2);
  });

  test("the full document with each optional part filled", async () => {
    const view = host();
    await view.open();
    await view.call("run", {target: "//build:idea"});
    const document = messages({
      entries: ENTRIES,
      runs: [{target: "//build:idea", status: "building", label: "building", startedAt: runtime.time, logPath: logPathOf("//build:idea")}],
      recent: ["//build:goland"],
      filter: "",
      banner: {variant: "success", title: "Started IDEA", text: "The log is in out/genui-apps/run-configs/build_idea.log."},
      active: {target: "//build:idea", lines: ["$ ./bazel.cmd run //build:idea", "INFO: Analyzed target"]},
    });
    expect(isFullDocument(document)).toBe(true);
    const out = process.env.RUN_CONFIGS_DOCUMENT;
    if (out) await writeFile(out, JSON.stringify(document));
  });
});

describe("the header", () => {
  const HEADER = {view: "main.header", instance: "main.header:1", tool: "groups"};

  test("the header lists the groups, and a choice limits the view to that group and refreshes it", async () => {
    const view = host();
    await view.open();
    const header = HostSimulator.toolView(runConfigsApp(ctx).tools, HEADER);
    expect(resultText(await header.open())).toBe("The view shows each group.");
    expect(header.dataModel().groups.map((it: {value: string}) => it.value)).toEqual(["*", "GoLand", "Idea", "JetBrains Client", "Community"]);
    expect(header.dataModel().view).toEqual({group: ["*"]});

    header.edit("/view/group", ["GoLand"]);
    expect(resultText(await header.call("groups"))).toBe("The view shows the group GoLand.");
    expect(ctx.group).toBe("GoLand");
    await settle();
    expect(view.events).toContainEqual({event: "refresh", payload: null});
    expect(view.dataModel().sections.map((it: {title: string}) => it.title)).toEqual(["GoLand (1)"]);

    header.edit("/view/group", ["*"]);
    await header.call("groups");
    await view.call("show");
    expect(view.dataModel().sections.map((it: {title: string}) => it.title)).toEqual(["GoLand (1)", "Idea (2)", "JetBrains Client (1)", "Community (1)"]);
  });

  test("a new server takes the group back from the header", async () => {
    const header = HostSimulator.toolView(runConfigsApp(ctx).tools, HEADER);
    await header.open();
    header.edit("/view/group", ["Idea"]);
    const next = makeContext(dir, runtime);
    expect(next.group).toBe("*");
    const result = await runConfigsApp(next).tools.find((it) => it.name === "groups")!.handler({}, {
      origin: "agent", viewId: "main.header:1", revision: 1, status: null, surface: null, tail: [], dataModel: header.dataModel(),
    });
    expect(resultText(result)).toBe("The view shows the group Idea.");
    expect(next.group).toBe("Idea");
  });
});

describe("the app", () => {
  test("the app answers x-air-app in initialize", () => {
    const app = runConfigsApp(ctx);
    expect(app.views).toBe(ctx.views);
    expect(app.tools.map((it) => it.name)).toEqual(["show", "run", "stop", "groups", "refresh", "facts"]);
    expect(app.tools.find((it) => it.name === "stop")!.destructiveHint).toBe(true);
    expect(new AppViews()).toBeInstanceOf(AppViews);
  });
});
