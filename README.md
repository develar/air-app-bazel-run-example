# Bazel Run: an example Air user app

> **Example only.** This repository is a test and a sample of an Air user app. It is not a product. It has no
> releases and no support, and it can change or go away at any time. Do not depend on it.

Bazel Run is an MCP server that Air starts as a user app. It lists the `DevMainKt` run configurations of the IntelliJ
monorepo with their Bazel targets. A click on Run starts `./bazel.cmd run <target>` with no agent turn, and the view
shows the status of each run live. The IDE shows the view in the bottom tool window "Bazel Run".

## What it shows

- An app file (`run-configs.yaml`) with a `tool:` view, a tool window place, a title action and a menu action.
- `renderer: swing`: the IDE draws the A2UI answer of the tool with the Compose Swing renderer. Remove the line to get
  the HTML renderer, the default.
- A tool view that answers A2UI patches, keeps the filter of the user, and refreshes itself while a run lives.
- A filter that applies as the user types. Each keystroke calls `show`, and the IDE coalesces the waiting calls.
- `toolWindow.header`: the tool `groups` draws a drop-down list of the groups in the title of the tool window. A choice
  limits the view to one group.
- Tests that drive the tool table through a host simulator.

## How it works

![The IDE process with the Swing tool window and the air-ide native library, the app process, and the six steps of one click on Run](docs/how-it-works.svg)

The IDE process holds two parts. The Kotlin tool window draws the A2UI view with IDE Swing components. The native Rust
library `air-ide` starts the app process and drives the tool view. The two parts talk over a held channel. The library
calls the tools of the app over MCP JSON-RPC on stdin and stdout. The app answers with A2UI messages. A click on Run
spends no agent turn, and no data goes to the model provider.

## Layout

| Path | Content |
| --- | --- |
| `run-configs.yaml` | The app file. Copy it to `~/.air/apps/`. |
| `run-configs/run-configs.ts` | The app: the tools, the A2UI view and the runtime. |
| `run-configs/run-configs.test.ts` | The tests (`bun test`). |
| `icons/` | The icon of the app for the light and the dark theme. |

## Requirements

- An Air build that reads user apps from `~/.air/apps`. The header and the live filter need a build from 2026-12-09
  or later. An older build refuses the `header` key.
- [Bun](https://bun.sh) on the `PATH`.
- The helper scripts of the `genui-apps` skill (`a2ui.ts`, `app-server.ts`, `host-simulator.ts`) in
  `~/.air/apps/genui-apps/scripts/`. This repository does not include them.
- A project that has `build/dev_server_run_configurations.bzl` and `build/docs/scripts/launchData.ts`. In another
  project, the view shows "No Bazel run configurations".
