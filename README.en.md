# wb-statbar

> A native-style compact capsule for the WorkBuddy composer toolbar: **session tokens · session credits · speed**. Hover to lift it, click to open the data-instrument panel (统计 / 概览 tabs).  
> Everything is read-only from local files — no network, no upload, no patching of the app bundle. Since v3.0 the daemon runs as a **WorkBuddy user-level MCP server** and lives exactly as long as the client; no launchd / scheduled task any more.

![Live on WorkBuddy](assets/live-workbuddy-bar.png?v=4)

> Since v2.0 the capsule sits inside the toolbar (32 px tall, right next to the native context-usage ring, numbers first and a small ring-arrow icon after speed). **v3.0** rebuilds the panel as a two-tab data instrument (统计 / 概览) and makes the daemon coexist with WorkBuddy via MCP — nothing to babysit after installation.

[中文](README.md) | **English** · [MIT](LICENSE) · Verified on WorkBuddy Desktop 5.13.2 (Windows + macOS)

A real reading looks like this:

```
18.3M tok   30.35 积分   82.7 tok/s ◯
```

> Unofficial third-party tool. Not affiliated with Tencent, WorkBuddy or CodeBuddy.

## Why

WorkBuddy's built-in context indicator only shows the current window share — no session total tokens / credits, no speed, no cache hit rate. Session traces hide behind a right-click menu, and third-party tools either ship no screenshots or patch `app.asar`. wb-statbar does one thing: puts session usage into the composer toolbar so that at rest it shows three minimal readings, and a click reveals every metric.

- **Local & read-only**: session JSONL + `workbuddy.db` + `artifact-index`; never touches the network
- **No patching**: leverages the native `WORKBUDDY_REMOTE_DEBUGGING_PORT` env switch to open a loopback CDP port, injects a renderer script via CDP
- **Zero third-party deps**: Node.js built-ins only; collector + daemon + injected script + installer = 4 source files
- **Coexists with WorkBuddy (v3.0)**: registered as a user-level MCP server; WorkBuddy spawns it on launch and it exits with the client
- **Native look**: anchored left of `.cr-context-usage-tooltip-trigger`, 32 px tall, theme-green speed with a 16×16 ring-arrow icon; hover/active turns it into a C-pill (999 px radius, white glass, soft shadow); light/dark aware

## Screenshots

| Live on WorkBuddy (dark) | Preview · dark |
|---|---|
| ![live](assets/live-workbuddy-bar.png?v=4) | ![preview dark](assets/preview-dark.png?v=4) |

Preview · light:

![preview light](assets/preview-light.png?v=4)

## Metrics

The capsule keeps three readings (value first, ring icon last); everything else lives in the click panel, which is split into **统计 (stats)** and **概览 (overview)** with no duplicated data:

| Shown | Where | Meaning | Source |
|---|---|---|---|
| `18.3M tok` | capsule | **Session tokens** = request-deduplicated input snapshot + Σ output, **including sub-agents**. Multiple model steps in a request share a growing context snapshot; only the final snapshot counts once (input includes cache hits), avoiding ~10× overcounting | main JSONL + `<sessionId>/subagents/agent-*.jsonl` |
| `30.35 积分` | capsule | **Session credits** = Σ `session_usage.credit_json` per request **+ `rawUsage.credit` from the session's sub-agent JSONL files**; credits stream in while a turn is running | `~/.workbuddy/workbuddy.db` (read-only) + sub-agent JSONL |
| `xx.x tok/s` | capsule (green) | **Session average output speed** = output tokens of settled steps ÷ summed generation time of those steps (tool execution and waits excluded) | `rawUsage.completion_tokens` + timestamps |
| context `xx.x% used` | stats · top meter | `contextTokens ÷ contextSize` from the `context-usage` record; the segmented meter is colored by `usageByCategory` (Messages / MCP / 系统工具 / 系统提示词 / 技能预设 / Free space) | `context-usage` records |
| throughput & cache | stats · dual chart | Last 14 settled steps: speed (tok/s) and cache hit rate (%) lines + avg / peak / latest | session JSONL |
| rounds / steps | stats · 会话统计 | **Rounds** = user messages (incl. in-flight); **steps** = model calls deduplicated by `(conversationRequestId, stepSeq)` | session JSONL |
| total tokens / total credits | stats · 会话统计 | Same as the capsule; when sub-agents exist the labels read 「总 token（含子代理）」「总积分（含子代理）」 | same |
| cache hit | stats · 会话统计 | Request-deduplicated Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens` (main + sub-agents), floored to one decimal (99.96% → 99.9%) | main + sub-agent JSONL |
| model / reasoning tokens / tool calls | stats · 会话统计 | Actual model (plus model distribution when >1); **reasoning tokens** = Σ `completion_tokens_details.reasoning_tokens` per step; **tool calls** = `function_call` count; **tool time** = Σ paired (`function_call` → `function_call_result`, by `callId`) | main JSONL |
| sub-agents | stats · 子代理 | Only when sub-agents exist: summary (tokens / credits / steps / cache) + 「主会话」 split + one row per sub-agent (`subagent_name`, task `description`, steps, tokens, credits, cache rate) | main JSONL + `subagents/*.jsonl` |
| per-round details | stats · 每轮明细 | Last 5 rounds split by user message: steps / tokens / credits per round | main JSONL |
| task progress | overview · 任务进度 | Session task list rebuilt from `TaskCreate` / `TaskUpdate` (subject + status): done / total · percent + progress bar; list shows 10 by default, expandable | main JSONL |
| tool-call distribution | overview · 工具调用分布 | Top 8 tool names by call count (chips); total count & time stay on the stats tab | main JSONL |
| file changes | overview · 文件变更 | Per-path deduplicated file operations (`acp-terminal-state.turnFileChanges`, last op wins): added / modified / deleted counts + A/M/D rows; 6 shown by default, expandable (detail cap 60; counts stay complete) | main JSONL |
| artifacts | overview · 产物 | Session artifact index: name, content type, size; 6 shown by default, expandable (detail cap 30) | `<home>/artifact-index/<sessionId>.json` (mtime+size cached) |

Details:

- **Interaction (v3.0)**: hover lifts the capsule into a C-pill; **click** opens / closes the panel (click outside or ESC also closes). The panel is anchored directly above the capsule, right-aligned to its right edge, and does not follow the mouse; data refreshes every 1.5 s while open. Narrow layouts degrade the capsule step by step (speed only → icon only → hidden) so it never crowds toolbar buttons.
- **Panel (440 px, 统计 / 概览 tabs)**: both tabs share the same width and the same height (the larger of the two tabs' default-collapsed content, capped to available space); the bottom edge sits 8 px above the capsule, so switching tabs never jumps width / height / position. It stays below the window title bar and its `-webkit-app-region: drag` area; the tab header is sticky while the content scrolls. Every section title carries a small line icon.
  - **统计**: context breakdown · throughput & cache chart · session stats · sub-agents (when present) · per-round details.
  - **概览**: task progress · tool-call distribution · file changes · artifacts (a card renders only when it has data).
- **Long lists**: tasks / files / artifacts are collapsed by default; click 「展开其余 N 个…」 to show everything (button becomes 「收起」). Expanding never grows the panel — extra rows scroll inside it; switching tabs or closing resets the expansion.
- Tokens / credits in the capsule use secondary size & color; speed is theme-green with a ring-arrow icon that turns opaque while the session is `working`. Data older than 12 s dims; the home / new-task view (`.wb-home-route`), empty sessions (0 rounds / 0 steps) or a disconnected daemon hide the bar entirely.
- Rounds / steps / tok/s count the main session only (matching the client's own readout); tokens / credits / cache hit rate include the session's sub-agents.

## Install

Requirements: Windows 10/11 or macOS + WorkBuddy Desktop (verified 5.13.2); Node ≥ 22.5 (`node:sqlite`). WorkBuddy's bundled Node 22 also works.

```bash
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

Then **fully quit WorkBuddy (including its tray / menu-bar icon) and reopen it** — the daemon is spawned by WorkBuddy itself as a user-level MCP server.

What `setup.mjs` does:

1. Copies the runtime to `~/.workbuddy/wb-statbar/` (`%USERPROFILE%\.workbuddy\wb-statbar\` on Windows; used in place if you run from the install dir)
2. **Removes legacy autostart leftovers**: macOS `com.workbuddy.statbar*.plist` LaunchAgents, Windows `WorkBuddy-StatBar` scheduled task + startup script, old export line in `~/.zprofile`
3. Sets `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` (Windows user env var; macOS `launchctl setenv` for the current login session + a marked `export` line in `~/.zprofile`). `0` makes Chromium assign a random debugging port per WorkBuddy instance; the daemon scans loopback ports and matches each profile's account `uid` from the page URL (`accountSnapshot.uid`) against the profile's session ledger — multiple accounts / windows never mix.
4. **Login env item**: on macOS writes `~/Library/LaunchAgents/com.wbstatbar.env.plist` (`launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT 0` and `NODE_ENV development` at login); on Windows sets the user env var `NODE_ENV=development` (skipped if it already has another value). **WorkBuddy 5.14.2+ only turns the debug-port env into `--remote-debugging-port` when `NODE_ENV === 'development'`** — without this, a WorkBuddy launched normally from the Dock is gated off and only recovers via the ~30 s cold-start relaunch; `NODE_ENV=development` is user-global (later Electron/Node GUI apps inherit it), pass `--no-env-agent` to skip (the relaunch fallback remains). Removed by `--uninstall` (Windows only if written by this tool).
5. **Registers a WorkBuddy user-level MCP server**:
   - `<wb-home>/mcp.json` → `mcpServers['wb-statbar'] = { command: <stable node path>, args: [<install>/agent.mjs, '--mcp', '--wb-home', <wb-home>] }`
   - `<wb-home>/mcp-approvals.json` → matching trust entry (same `computeTrustConfigHash` algorithm as the client; written for both `~/.workbuddy` and `~/.workbuddy-ai` when present)
   - `node` is picked from a stable install outside WorkBuddy when possible; override with `WB_STATBAR_NODE=/path/to/node`
6. Stops the previous daemon (if any) and waits for WorkBuddy to spawn the new MCP one.

There is no need to configure launchd / scheduled tasks / startup scripts — v3.0 handles everything through MCP; `supervisor.mjs` is kept only for old setups.

If WorkBuddy is running **without** any debugging port (e.g. restarted by the official updater without the env var, or the **5.14.2+** devtools gate rejects the port env), the daemon relaunches it once after ~30 s with `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` (cooldown / rate limit / circuit breaker; disable with `WB_STATBAR_NO_RELAUNCH=1`).

### Windows

If `node` is not on PATH, use WorkBuddy's bundled Node:

```powershell
$node = (Get-ChildItem "$env:USERPROFILE\.workbuddy\binaries\node\versions" -Directory |
  Sort-Object Name -Descending | Select-Object -First 1).FullName + "\node.exe"
& $node .\setup.mjs
```

### macOS

Run `node setup.mjs`, then fully quit WorkBuddy (menu-bar icon → Quit) and reopen it.

### Status & uninstall

```bash
node setup.mjs --status      # install dir / health / mcp entry & trust / envAgent / relaunch state / legacy leftovers
node setup.mjs --uninstall   # stop daemon, remove MCP entry & trust entry, clean legacy autostart, remove env var
```

In `--status`, look for `mcp[].matchesExpected === true`, `approved === true`, `health.ok === true`, and each `health.instances[]` having a `cdpPort` with `pages ≥ 1`.

## Not seeing it after a restart?

1. The bar sits inside the composer toolbar, right next to the native context-usage ring: a 32 px capsule `18.3M tok  30.35 积分  82.7 tok/s ◯`; click it for the stats / overview panel.
2. Make sure WorkBuddy was **fully quit** before reopening (the MCP server is read from `mcp.json` at launch).
3. Check `node setup.mjs --status` (`mcp[].matchesExpected / approved`, `health.ok`, `health.instances[].pages`) and the log `~/.workbuddy/wb-statbar/logs/agent.log`; a healthy startup logs:
   ```
   MCP 守护启动 pid=… version=3.0.0 wbHome=… 自动发现各 profile 调试端口…
   [<profile>/.workbuddy] 发现调试端口 54321（uid=xxxxxxxx…）
   [<profile>/.workbuddy] 已接管页面 WorkBuddy
   ```
4. If `approved=false` or `matchesExpected=false`, re-run `node setup.mjs` and restart WorkBuddy.
5. Other tools that rely on `WORKBUDDY_REMOTE_DEBUGGING_PORT` (e.g. WorkBuddy RateBar, default 9339) conflict — the env var holds a single value.
6. Relaunch diagnostics live in `~/.workbuddy/wb-statbar/relaunch.log` and `relaunch-state.json`.

## Preview without installing

Open [`preview.html`](preview.html) in Chrome / Edge. It loads the real `inject.js` with mock data, supports dark / light plus four scenarios (snapshot / live simulation / new session / offline), and never reads local sessions.

## How it works

```
~/.workbuddy/projects/*/<sessionId>.jsonl ─┐
~/.workbuddy/workbuddy.db (read-only) ─────┤
~/.workbuddy/artifact-index/<sid>.json ────┤
~/.workbuddy/mcp.json (wb-statbar entry) ──┘
        │ WorkBuddy reads mcp.json + mcp-approvals.json at launch and spawns:
        │   node agent.mjs --mcp --wb-home <home>   (stdio JSON-RPC: initialize/ping only)
        ▼
   agent.mjs --mcp  (lives exactly as long as WorkBuddy)
        · 127.0.0.1:9341 /health /api/stats
        · scans loopback ports for each profile's CDP port (page uid ↔ ledger user_id)
        · injects inject.js via CDP and pushes metrics every 1.5 s
        │
        ▼
WorkBuddy renderer  ◀── inject.js (capsule + stats/overview panel, position: fixed, host DOM untouched)
```

| File | Role |
|---|---|
| `collector.mjs` | Incremental JSONL parser; read-only queries against `workbuddy.db` and `artifact-index`; computes all metrics, context breakdown, speed series, task progress, file changes, artifacts |
| `agent.mjs` | Daemon: runs as the MCP server spawned by WorkBuddy (`--mcp`), discovers profile CDP ports, injects & pushes, local stats API, cold-start relaunch; also `--stats` / `--eval` / `--once` |
| `inject.js` | Renderer script: binds the visible conversation from the DOM (bridge only as fallback), renders the capsule and the stats/overview panel with collapsible lists |
| `setup.mjs` | Install / uninstall / status: copy files, clean legacy autostart, write env var, write `mcp.json` + `mcp-approvals.json`, stop old daemon |
| `preview.html` | High-fidelity demo page (real `inject.js` + mock data) |
| `docs/architecture.md` | Detailed notes on data model, injection and coexistence design |

Debug commands:

```bash
node agent.mjs --stats                                   # print metrics JSON for the active session (no CDP needed)
node agent.mjs --stats --session <sessionId>             # specific session
node agent.mjs --eval "JSON.stringify(window.__wbStatbar.state)"   # inspect the injected bar inside WorkBuddy
node agent.mjs --once                                    # inject & push once
node agent.mjs --daemon --verbose                        # foreground daemon with verbose logs (manual debug)
node agent.mjs --mcp --wb-home ~/.workbuddy              # run as an MCP server (what WorkBuddy launches)
```

## Privacy & security

- **Read-only**: only reads `~/.workbuddy*(/projects/*/<sessionId>.jsonl, workbuddy.db, artifact-index)`. It never writes session or database files.
- **No network**: collector, daemon and injected script make no outbound requests; the stats API listens on `127.0.0.1:9341` only.
- **What it changes** (all removed by `--uninstall`):
  - `~/.workbuddy/mcp.json` (and `~/.workbuddy-ai/mcp.json`): adds one `wb-statbar` entry under `mcpServers` (other servers untouched)
  - `~/.workbuddy/mcp-approvals.json` (and `~/.workbuddy-ai/…`): adds one trust key (other keys untouched)
  - env var `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` (Windows user env; macOS `launchctl setenv` + a marked `export` line in `~/.zprofile`)
  - `~/.workbuddy/wb-statbar/` (program, logs, `relaunch-state.json`, `relaunch.log`)
  - removes legacy autostart leftovers on install / uninstall (`~/Library/LaunchAgents/com.workbuddy.statbar*.plist`, Windows scheduled task & startup script)
- **Debugging port**: binds a random port on `127.0.0.1`; any local process can still connect to it via CDP and control that WorkBuddy client (inherent to CDP). Skip installing, or uninstall + restart, if that matters to you.

## Limitations

- **Scope of verification**: macOS (arm64) + WorkBuddy 5.13.2 fully verified for this release (capsule, stats / overview panel, expansion, MCP handshake & trust entry, relaunch logic). Windows 5.13.2 was verified for collection / injection / daemon, but the v3.0 MCP install path has not been re-tested on a Windows machine; Linux untested.
- **Internal formats**: `providerData.rawUsage / stepSeq / conversationRequestId`, `workbuddy.db` `session_usage.credit_json`, `acp-terminal-state.turnFileChanges`, `artifact-index/<sessionId>.json`, `TaskCreate / TaskUpdate` arguments, DOM class names (`.cr-input-container`, `.conversation-input[data-conversation-input-id]`, `.cr-document[data-root-id]`, `.wb-home-route`, `.cr-context-usage-tooltip-trigger`) and `__wbEventBridge` are all private internals. Client updates may break fields and show `—` / dim / hide the bar; `collector.mjs` / `inject.js` then need updating.
- **MCP coexistence**: the daemon exists only while WorkBuddy runs. It relies on the client loading user-level `mcp.json` and the trust entry at launch; if a future client changes the trust hash algorithm, re-run `setup.mjs`.
- **Cold-start relaunch**: when WorkBuddy is running but no usable debugging port is found, the daemon restarts WorkBuddy once with `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` (with cooldown & circuit breaker; may interrupt UI work). Disable with `WB_STATBAR_NO_RELAUNCH=1`.
- **WorkBuddy 5.14.2 devtools gate**: since 5.14.2 the client only turns `WORKBUDDY_REMOTE_DEBUGGING_PORT` into a debugging port when `isDevToolsEnabled()` is true (`NODE_ENV === 'development'` or a dev switch) — decompiled: `isOfficeDevToolsEnabled() && /^\d+$/.test(env)`; packaged builds run with `WORKBUDDY_IS_PACKAGED=1` and no `NODE_ENV`, so the env alone is rejected. v3.0.3 therefore passes `NODE_ENV=development` as well during cold-start relaunch; since v3.0.4 `setup.mjs` installs the login env item by default (`--no-env-agent` to opt out) so a WorkBuddy launched from the Dock already has it and does not need the extra relaunch; without the env item the daemon still relaunches once. `NODE_ENV=development` is the client's own check and may enable some dev-mode behaviour in that process's renderer.
- **`tok/s`** is a session average of settled steps; `completion_tokens` may include hidden reasoning tokens, so it can exceed plain-text speed.
- **Sub-agents**: token / credit / cache-hit totals include `<sessionId>/subagents/agent-*.jsonl`; rounds / steps / tok/s count the main session only. The first computation parses the whole sub-agent directory (≈1.4 s for 48 MB locally, incremental afterwards).
- **Credits stream**: values keep rising until a turn is settled.
- **Env var conflicts**: `WORKBUDDY_REMOTE_DEBUGGING_PORT` is a single global value; conflicts with other tools using it (e.g. RateBar).
- **Data caveats**: malformed JSONL lines are skipped; numbers may differ slightly from official billing. File-change detail is capped at 60 rows, artifact detail at 30 (counts remain complete).
- **Unofficial tool**: no long-term compatibility guarantee; use at your own risk.
- **Antivirus heuristics**: on Windows `setup.mjs` edits the user environment, writes `mcp.json`, cleans up old scheduled tasks and stops an old process — behavior-based endpoint security may flag this (Kaspersky once raised `PDM:Trojan.Win32.Generic` against a previous version; nothing was removed). Add the folders to exclusions first.

## Credits

- Composer-card positioning, the `__wbEventBridge` fallback for session ids and the debugging-port env var trick were informed by [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar) (MIT). Code and UI here are original; metric definitions, coexistence model and installer differ.
- The "user-level MCP server + daemon lives with the client" pattern and the overview-panel layout were inspired by [agy-powertools](https://github.com/whitebr1ck/agy-powertools); the WorkBuddy `mcp.json` / `mcp-approvals.json` behaviour comes from local experiments against the client.
- Metric naming (rounds / steps / session-average tok/s / cache hit rate) follows common DeepSeek Harness and Claude Code statusline conventions.

## License

[MIT](LICENSE) © 2026 wb-statbar contributors
