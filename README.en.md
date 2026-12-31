# wb-statbar

> A native-style compact capsule for the WorkBuddy composer toolbar: **session tokens · session credits · speed**, with a click-to-open data-instrument details panel.  
> Everything is read-only from local files. No network, no upload, no patching of the app bundle.

![Live on WorkBuddy](assets/live-workbuddy-bar.png?v=3)

> Since v2.0 the capsule sits to the left of the native context-usage ring in the toolbar (32 px tall, same theme variables), showing only tokens / credits / speed — numbers first, a small ring icon on the right hugging the native ring (antigravity style). Since v2.1, hovering only lifts the capsule and a **click** opens a Data-Instrument panel above the composer (sections: 上下文 / 吞吐与缓存 / 会话统计 / 子代理 / 每轮明细).

[中文](README.md) | **English** · [MIT](LICENSE) · Verified on WorkBuddy Desktop 5.12.3 (Windows + macOS)

A real reading looks like this:

```
8.4M tok   8.29 积分   54.0 tok/s ◯
```

> Unofficial third-party tool. Not affiliated with Tencent, WorkBuddy or CodeBuddy.

## Metrics

The toolbar capsule only shows three items (value first, small ring icon last); everything else lives in the click panel:

| Shown | Where | Meaning | Source |
|---|---|---|---|
| `53.2M tok` | capsule | **Session total tokens** = deduplicated input snapshot per request + Σ output, **including sub-agents**. Multiple model steps in one request share a growing context snapshot; only the final snapshot is counted once (input includes cache hits), avoiding ~10x overcounting | main JSONL + `<sessionId>/subagents/agent-*.jsonl` |
| `207.36 积分` | capsule | **Session credits** = sum of `session_usage.credit_json` per request **+ `rawUsage.credit` from the session's sub-agent JSONL files**. Credits stream in while a turn is running; the number keeps rising until settled | `~/.workbuddy/workbuddy.db` (read-only) + sub-agent JSONL |
| `xx.x tok/s` | capsule (green) | **Session average output speed** = output tokens of settled steps ÷ summed generation time of those steps. Each step's time runs from the end of the previous tool result / user message to the step's last record; tool execution and waits are excluded. Not an instant sliding window | same JSONL, `rawUsage.completion_tokens` + timestamps |
| `N 轮 · M 步` | click panel · 会话统计 | **Rounds** = number of user messages in the session (including the in-flight turn); **steps** = model-call steps, deduplicated by `(conversationRequestId, stepSeq)` (includes the in-flight step) | `~/.workbuddy/projects/*/<sessionId>.jsonl` |
| `缓存 97.5%` | click panel | **Prompt cache hit rate** = request-deduplicated Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens` (main session + sub-agents combined), floored to one decimal | main + sub-agent JSONL |
| `上下文 62.2%` | click panel · top meter | Context usage = `contextTokens ÷ contextSize` from the `context-usage` record; the segmented meter is colored by the client's `usageByCategory` (Messages / MCP / System tools / system prompt / skills) | `context-usage` records in the session JSONL |
| model / peak / latest speed / fresh input | click panel · 会话统计 | Actual model name, `tpsPeak`, `tpsLatest`, `prompt_cache_miss_tokens` of the latest step; model distribution (steps per `providerData.model`) when more than one model | session JSONL |
| tool calls / reasoning tokens | click panel · 会话统计 | **Tool calls** = count of `function_call` records in the main session; **tool time** = Σ (`function_call_result` − `function_call`) paired by `callId` (parallel calls add up, may exceed wall-clock); **reasoning tokens** = Σ `rawUsage.completion_tokens_details.reasoning_tokens` deduplicated per step | main JSONL |
| per-round details | click panel · 每轮明细 | Last 5 rounds split by user messages: steps / tokens / credits per round (tokens use the per-round request-deduplicated rule) | main JSONL |
| sub-agent details | click panel · 子代理 | One row per sub-agent: `subagent_name` + task `description` (from the main session `Agent` / `task` call arguments) · tokens · steps · credits · cache rate; summary above includes sub-agents / main / combined total | main JSONL + each sub-agent `subagents/*.jsonl` |

Details:

- **Interaction (v2.1)**: hovering the capsule only lifts it (1 px border + light fill + brighter values); a **click** opens / closes the panel (click outside or press ESC to close). The panel is anchored above the composer card (never covering the input), right-aligned to the capsule's right edge, and does not follow the mouse; live data keeps refreshing while open. Light / dark theme aware.
- **Panel (Scheme B · Data-Instrument)**: 382 px wide, 8 px radius, solid surface, two-column key-value grid; all sections in Chinese: **上下文** (percent + segmented meter + Messages / MCP / 系统工具 / 系统提示词 / 技能预设 / Free space), **吞吐与缓存** (last 14 steps dual-line chart + avg / peak / latest), **会话统计** (rounds/steps, model, total tokens, credits, cache hit, reasoning tokens, tool calls, model/time), **子代理** (only when sub-agents exist: summary + per-sub-agent rows), **每轮明细** (last 5 rounds).
- In the capsule, tokens / credits use secondary size and color while speed is highlighted in the theme green with a 16×16 ring-arrow icon after it; the icon is fully opaque while the session is `working` and dim otherwise. Data older than 12 s dims; the new-task/home page (`.wb-home-route`), empty sessions (0 rounds / 0 steps) or a disconnected daemon hide the bar, so a fresh conversation never inherits the previous session's numbers.
- Rounds / steps / tok/s count the main session only (matching the client's own bottom-left readout); tokens / credits / cache hit rate include the session's sub-agents (`<projects>/<cwd>/<sessionId>/subagents/*.jsonl`), and the click panel shows the main / sub-agent split plus per-sub-agent details.

## Install

Prerequisites: Windows 10/11 or macOS + WorkBuddy Desktop (verified 5.12.3). Node ≥ 22.5 (for `node:sqlite`); the Node 22 runtime bundled with WorkBuddy works out of the box.

```bash
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

### Windows

If `node` is not on PATH, use the bundled runtime:

```powershell
$node = (Get-ChildItem "$env:USERPROFILE\.workbuddy\binaries\node\versions" -Directory |
  Sort-Object Name -Descending | Select-Object -First 1).FullName + "\node.exe"
& $node .\setup.mjs
```

The Windows installer will:

1. Copy the program to `%USERPROFILE%\.workbuddy\wb-statbar\`
2. Set the user environment variable `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` — WorkBuddy launches with `--remote-debugging-port=0`, so Chromium assigns **each instance** its own random debugging port (in practice WorkBuddy / Electron does **not** write a `DevToolsActivePort` file). The daemon scans localhost listening ports, reads `accountSnapshot.uid` from each CDP page URL and matches it against `sessions.user_id` in every discovered WorkBuddy profile's database, giving each profile its own instance (port, page connections and collector) — **multiple WorkBuddy windows (different accounts/profiles) each get a bar showing their own profile's session data**, with no cross-talk
3. Register a logon scheduled task `WorkBuddy-StatBar` with a 2-minute repetition trigger for self-healing, and start it immediately (detached from the caller's process tree)
4. Place `WorkBuddy-StatBar.vbs` in `shell:startup` as a redundant autostart; duplicates back off via the 9341 health check / `EADDRINUSE`

### macOS

The macOS installer will:

1. Copy the program to `~/.workbuddy/wb-statbar/`
2. Run `launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT=9340` (effective immediately for the login session) and write `~/Library/LaunchAgents/com.workbuddy.statbar.env.plist` so it is restored on next login
3. Append one `export` line to `~/.zprofile` (for terminal child processes; GUI apps rely on launchctl)
4. Write and load `~/Library/LaunchAgents/com.workbuddy.statbar.daemon.plist` (`RunAtLoad` + `KeepAlive`) to keep the daemon alive

**Fully quit WorkBuddy (including the menu-bar icon) and reopen it** so the new process picks up the debugging port. The daemon then attaches and pushes stats every 1.5 s.

> macOS tip: if the bar does not appear after a restart, run `node setup.mjs --status` to confirm the daemon and env var, then `node agent.mjs --stats` to confirm collection works. The bar depends on your WorkBuddy build honoring `WORKBUDDY_REMOTE_DEBUGGING_PORT`; collection and the preview page do not.


#### macOS supervisor (recommended)

On macOS, WorkBuddy's official updater drops `--remote-debugging-port` when restarting the client, and some builds assign a random CDP port. `supervisor.mjs` + launchd handles this for good: it discovers the real CDP port automatically, restarts the agent on crash, and reconnects on port drift.

```bash
# 1. Write a launchd plist (replace /path/to/node and /path/to/wb-statbar)
cat > ~/Library/LaunchAgents/com.workbuddy.statbar.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.workbuddy.statbar</string>
  <key>ProgramArguments</key>
  <array>
    <string>/path/to/node</string>
    <string>/path/to/wb-statbar/supervisor.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
PLIST

# 2. Load (sleep after bootout — an immediate bootstrap hits an I/O error)
launchctl bootout gui/$(id -u)/com.workbuddy.statbar 2>/dev/null; sleep 3
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workbuddy.statbar.plist

# 3. Verify
launchctl print gui/$(id -u)/com.workbuddy.statbar | grep -E 'state =|pid ='
curl -s http://127.0.0.1:9341/health
```

`/path/to/node` can be WorkBuddy's bundled Node (e.g. `~/.workbuddy/binaries/node/versions/<ver>/bin/node`); `/path/to/wb-statbar` is this repo. Logs: `logs/supervisor.log` under the run directory.

```bash
node setup.mjs --status      # env var / autostart / daemon / health
node setup.mjs --uninstall   # stop daemon, remove autostart, clear env var
```

Restart WorkBuddy once after uninstalling so the port closes.

### Not seeing it after a restart?

- The capsule sits **in the composer toolbar, immediately left of the native context-usage ring**: `8.1M tok  0.00 积分  54.4 tok/s ◯` (32 px tall, value first, small ring icon last touching the native ring). Click for the full panel.
- Make sure WorkBuddy was **fully quit** (tray / no `WorkBuddy-app.exe` in Task Manager), not just its window closed.
- Run `node setup.mjs --status` and check `scheduledTask`, `health.ok`, `daemonAlive`; log: `%USERPROFILE%\.workbuddy\wb-statbar\logs\agent.log` (Windows logs show `[<profile>] 发现调试端口 <port>（uid=…）` / `已接管页面` once attached).
- **Multiple WorkBuddy instances**: since v1.0.3 on Windows every profile gets its own random debugging port and the daemon attaches to each profile separately with its own collector, so all running windows show their own bar (check `node setup.mjs --status`: `health.profiles` / `health.instances`; logs show `[<profile>/.workbuddy]` prefixes). After upgrading, run the new `setup.mjs` to move the scheduled task and old env value (9340) to `0`, then **reboot Windows or sign out and back in** — reopening WorkBuddy alone is not enough because Explorer keeps the old environment value. Extra profile locations can be added via `--extra-homes "<p1>;<p2>"` or `WB_STATBAR_EXTRA_HOMES`.
- `WORKBUDDY_REMOTE_DEBUGGING_PORT` is a single global value; other tools using it (e.g. WorkBuddy RateBar, which needs a fixed port) conflict with this project (Windows uses `0`; macOS 9340).

## Preview without installing

Open [`preview.html`](preview.html) in Chrome / Edge. It loads the real `inject.js`, renders with a fictional demo snapshot, and lets you toggle dark / light plus four scenes: snapshot, live simulation, empty session, disconnected.

## How it works

```
~/.workbuddy/projects/*/<sessionId>.jsonl ─┐
                                           ├─▶ collector.mjs (read-only, incremental)
~/.workbuddy/workbuddy.db ─────────────────┘          │
                                                      ▼
                                        agent.mjs (daemon)
                                        · 127.0.0.1:9341 /health /api/stats
                                        · per-instance random port (Windows: localhost scan + account-uid profile matching; macOS: auto-discovery) CDP inject + push every 1.5s
                                                      │
                                                      ▼
WorkBuddy renderer  ◀── inject.js (fixed capsule beside the native context ring)
```

- `collector.mjs` — incremental JSONL parser + read-only SQLite (`node:sqlite`) queries.
- `agent.mjs` — daemon: waits for the CDP port, attaches to page targets, injects `inject.js`, pushes stats, serves the local stats API, and offers `--stats` / `--eval` / `--once`.
- `inject.js` — resolves the current conversation id from the visible view DOM (composer container `.conversation-input[data-conversation-input-id]`, document root `.cr-document[data-root-id]`, selected sidebar card; `__wbEventBridge` is only a fallback and ignores broadcasts from background conversations), finds the composer card, positions a `position: fixed` bar under it, formats numbers and handles states.
- `setup.mjs` / `guard.vbs` — installation, login autostart (scheduled task on Windows, LaunchAgent on macOS) and uninstallation.
- See [`docs/architecture.md`](docs/architecture.md) for data schema, formulas and design notes.

## Privacy & security

- Read-only: only `~/.workbuddy/projects/*/<sessionId>.jsonl` and `~/.workbuddy/workbuddy.db` (`readOnly`). No session or database file is written.
- No outbound network: the stats server listens on `127.0.0.1:9341` only.
- Modifications are limited to: `WORKBUDDY_REMOTE_DEBUGGING_PORT` (`0` on Windows, `9340` on macOS), the autostart entry (scheduled task + startup VBS on Windows, two LaunchAgents + one `~/.zprofile` line on macOS), and `~/.workbuddy/wb-statbar/`. All removed by `--uninstall`.
- The debugging port binds to `127.0.0.1` (random per instance on Windows, 9340 on macOS), but any local process can connect via CDP and control the corresponding WorkBuddy client while it is open (inherent to CDP). Uninstall + restart if that matters to you.

## Limitations

- Tested on **Windows and macOS** (Windows: WorkBuddy Desktop 5.13.2; macOS: 5.12.3); Linux untested.
- Relies on client internals (`providerData.rawUsage`, `stepSeq`, `credit_json`, DOM classes/attributes such as `.cr-input-container`, `.conversation-input[data-conversation-input-id]`, `.cr-document[data-root-id]`, and `__wbEventBridge` as fallback). App upgrades may break parsing or positioning.
- `tok/s` is a session average of settled steps, not an instant rate; `completion_tokens` may include hidden reasoning tokens reported by the server.
- Sub-agent accounting (since v1.0.4): `<sessionId>/subagents/agent-*.jsonl` is read incrementally and sub-agent tokens / credits are added to the token, credit and cache-hit totals (sub-agent credits come from each step's `rawUsage.credit`, since sub-agents are not written to `session_usage`). Rounds, steps and tok/s still cover the main session only, matching the client's bottom-left readout. If the sub-agent directory or fields change in a future client, those numbers may under-count; the first calculation for a heavy multi-agent session parses the whole sub-agent directory (~1.4 s for 48 MB here), then stays incremental.
- Credits are streamed; an in-flight turn keeps changing until settled.
- JSONL lines that fail to parse are skipped; token totals may differ slightly from official billing (credits come straight from the official ledger fields).
- Unofficial tool, no affiliation; use at your own risk.
- **Antivirus heuristics**: on Windows, `setup.mjs` changes a user environment variable, registers a logon scheduled task and terminates an old daemon process. Behavior-based endpoint security may flag this (observed: Kaspersky Endpoint Security raised `PDM:Trojan.Win32.Generic`; files and task were left intact). Add the install/workspace folders to your AV exclusions first; if the task is blocked, run the daemon manually with `node agent.mjs --daemon --port 0`.

## Credits

- Composer-card anchoring, `__wbEventBridge` conversation-id capture and the env-var debug-port trick were inspired by [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar) (MIT). This project is an independent implementation with different metrics, daemon and installer.
- Metric naming follows conventions common to DeepSeek Harness and Claude Code statusline tools.

## License

[MIT](LICENSE) © 2026 wb-statbar contributors
