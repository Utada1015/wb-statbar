# wb-statbar

> A lightweight input-dock status bar for the WorkBuddy desktop app: **rounds / steps · tok/s · session tokens · session credits · prompt cache hit rate**.  
> Everything is read-only from local files. No network, no upload, no patching of the app bundle.

![Live on WorkBuddy](assets/live-workbuddy-bar.png)

> The screenshot shows the single-line clean variant with the official notice hidden locally. The default renders two groups under the composer with the notice in the middle (see "Effect" / "Not seeing it?" below). Both are supported.

[中文](README.md) | **English** · [MIT](LICENSE) · Verified on WorkBuddy Desktop 5.12.3 (Windows + macOS)

A real reading looks like this:

```
● 13 轮 · 180 步 | 96.0 tok/s | 53.2M tok | 207.36 积分 | 缓存 97.5%
```

> Unofficial third-party tool. Not affiliated with Tencent, WorkBuddy or CodeBuddy.

## Metrics

| Shown | Meaning | Source |
|---|---|---|
| `N 轮 · M 步` | **Rounds** = number of user messages in the session (including the in-flight turn); **steps** = model-call steps, deduplicated by `(conversationRequestId, stepSeq)` (includes the in-flight step) | `~/.workbuddy/projects/*/<sessionId>.jsonl` |
| `xx.x tok/s` | **Session average output speed** = output tokens of settled steps ÷ summed generation time of those steps. Each step's time runs from the end of the previous tool result / user message to the step's last record; tool execution and waits are excluded. Not an instant sliding window | same JSONL, `rawUsage.completion_tokens` + timestamps |
| `53.2M tok` | **Session total tokens** = deduplicated input snapshot per request + Σ output, **including sub-agents**. Multiple model steps in one request share a growing context snapshot; only the final snapshot is counted once (input includes cache hits), avoiding ~10x overcounting | main JSONL + `<sessionId>/subagents/agent-*.jsonl` |
| `207.36 积分` | **Session credits** = sum of `session_usage.credit_json` per request **+ `rawUsage.credit` from the session's sub-agent JSONL files**. Credits stream in while a turn is running; the number keeps rising until settled | `~/.workbuddy/workbuddy.db` (read-only) + sub-agent JSONL |
| `缓存 97.5%` | **Prompt cache hit rate** = request-deduplicated Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens` (main session + sub-agents combined), floored to one decimal | main + sub-agent JSONL |

Hover the bar for a card-style details panel: a **context usage segmented bar** (from the client's `context-usage` `usageByCategory`: messages / MCP / tools / system prompt / skills) and a **throughput & cache dual-line chart** (last 14 steps, speed in blue, cache hit rate in green) sit above labeled rows (`rounds` / `speed` / `tokens` / `model` / `credits` / `cache`, plus `sub-agents` / `main session` when present), each with a bold value, a secondary formula line, peak & latest speed, mouse-following placement and light/dark theme support. While the session is `working`, the leading dot pulses. Data older than 12 s dims; the new-task/home page (`.wb-home-route`), empty sessions (0 rounds / 0 steps) or a disconnected daemon hide the bar, so a fresh conversation never inherits the previous session's numbers. Rounds / steps / tok/s count the main session only (matching the client's own bottom-left readout); tokens / credits / cache hit rate include the session's sub-agents (Task sub-agents and team members written to `<projects>/<cwd>/<sessionId>/subagents/agent-*.jsonl`), and the panel shows the main / sub-agent split.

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

- The bar sits **under the composer card in two groups**: `N 轮 · M 步 | tok/s` on the left and `tok | credits | cache %` on the right, leaving the center to WorkBuddy's own "内容由 AI 生成，请核实重要信息" notice (13 px, close to the window's bottom edge). Screenshots that only capture the input box crop it out. On very narrow windows (composer card narrower than 640 px) it falls back to the old single-line, bottom-right layout.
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
WorkBuddy renderer  ◀── inject.js (fixed bar under the composer card)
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
