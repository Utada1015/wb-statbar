# 架构与实现说明

这份文档说明 wb-statbar 的数据口径、内部结构、注入方式和持久化设计，方便二次开发或适配 WorkBuddy 新版本。

## 1. 总览

```
┌───────────────────────────── 本机文件（只读） ─────────────────────────────┐
│  ~/.workbuddy/projects/<cwd-hash>/<sessionId>.jsonl  会话过程日志           │
│  ~/.workbuddy/workbuddy.db                            sessions / usage 表  │
└──────────────────────────────────┬────────────────────────────────────────┘
                                   │ fs.readSync（增量）+ node:sqlite（readOnly）
                                   ▼
              collector.mjs（Collector：缓存各会话解析状态，计算 stats 对象）
                                   │
                                   ▼
  agent.mjs（守护进程）
   ├─ HTTP 127.0.0.1:9341   /health /api/stats?id=<sessionId>
   ├─ 等待 CDP 127.0.0.1:9340（由 WORKBUDDY_REMOTE_DEBUGGING_PORT 触发）
   └─ 每个页面 target 一条 WebSocket：Runtime.evaluate 注入 + 每 1.5s 推送
                                   │
                                   ▼
  WorkBuddy 渲染进程（Electron）
   inject.js：__wbEventBridge 取 conversationId → findComposerRect() → fixed 状态条
```

设计目标：不修改 `app.asar` / 安装目录 / 签名；不写入会话文件；不发起外部网络请求；数据口径可解释；失败时静默隐藏，不影响宿主。

## 2. 数据采集与口径（collector.mjs）

### 2.1 会话日志

路径：`<workbuddyHome>/projects/<encoded-cwd>/<sessionId>.jsonl`（`<workbuddyHome>` 默认 `~/.workbuddy`，可用 `--wb-home` 指定）。

相关记录：

| `type` | 用途 |
|---|---|
| `message` + `role=user` | 轮次计数（每出现一条 `rounds += 1`，并作为「生成耗时」边界时间戳） |
| `function_call_result` | 工具结束时刻，更新边界时间戳 |
| `reasoning` / `function_call` / `message(role=assistant)` | 模型步记录：`providerData.conversationRequestId` + `providerData.stepSeq` 组成唯一键 |

Token 用量从记录中按优先级提取。**总量按 request 去重**：同一 `conversationRequestId` 内每个 step 的 prompt 是同一份逐步增长的上下文快照，只取最大值一次，output 逐 step 累加；tok/s 仍按 step 计算：

1. `providerData.rawUsage`：`prompt_tokens`、`completion_tokens`、`prompt_cache_hit_tokens`（缺失时回退 `cache_read_input_tokens` / `prompt_tokens_details.cached_tokens`）
2. `providerData.usage`：`inputTokens`、`outputTokens`、`inputTokensDetails[].cached_tokens`
3. `message.usage`：`input_tokens`、`output_tokens`、`cache_read_input_tokens`

同一模型步可能有多条记录（例如多个并行工具调用），每个 `(requestId, stepSeq)` 只采一份 usage，后写覆盖前写。

### 2.2 单步耗时与 tok/s

- 边界 `boundary`：用户消息或工具结果的时间戳。
- 一条步记录第一次出现时记 `start = boundary`，后续同一步的记录不断更新 `end = 当前记录时间戳`，并把 `boundary` 推进到当前时间。
- 单步耗时 = `end - start`；包含模型排队/首字与工具参数输出，剔除工具执行本身与等待授权。
- `tok/s = Σ(已结算步骤 completion_tokens) ÷ Σ(这些步骤耗时)`，耗时 ≤ 0.05 s 的步骤不计入速度（仍计入总量）。
- 只统计有 `rawUsage` 的步骤；进行中的步骤计入 `steps` 但不计入 token/speed，直到结算。

### 2.3 积分与状态

`workbuddy.db`（`DatabaseSync(..., { readOnly: true })`）：

- `session_usage.credit_json` 是 `{请求ID: 积分}` 的逐次明细，求和得会话累计积分（保留两位小数）。积分流式累加，本轮未结算时数值会继续变化。
- `sessions.status == "working"` 时状态点呼吸；`title` / `custom_title` 用于调试输出。

### 2.4 输出对象

```json
{
  "ok": true,
  "sessionId": "…",
  "title": "…",
  "status": "working",
  "working": true,
  "rounds": 13,
  "steps": 180,
  "usageSteps": 180,
  "tps": 96.0,
  "totalTokens": 53200000,
  "inputTokens": 53000000,
  "outputTokens": 200000,
  "cachedTokens": 51675000,
  "cacheHitRate": 97.5,
  "credits": 207.36,
  "contextUsed": 492104,
  "contextSize": 1000000,
  "genSeconds": 2044.4,
  "generatedAt": 1797400542474
}
```

### 2.5 增量解析与失败处理

- 记录文件偏移；只读取新增字节，按 `\n` 切行；不完整行留在 Buffer 中等待下次拼接；文件变短（轮转/重写）则重置状态。
- 单行 JSON 解析失败直接跳过，不影响其余记录。
- 会话文件找不到时返回 `{ ok: false, reason: 'session_file_not_found' }`，状态条隐藏。
- 最多缓存 24 个会话的解析状态；切换会话只重建对应状态。

## 3. 守护进程（agent.mjs）

- **端口**：CDP `9340`（`--port`）、统计 API `9341`（`--api-port`）。均绑定 `127.0.0.1`。
- **单实例**：启动时探测 `http://127.0.0.1:9341/health`，已有实例即退出；`apiServer` 监听报 `EADDRINUSE` 也会退出。不使用 `process.kill(pid, 0)`（Windows 下实测可能阻塞）。
- **等待调试端口**：轮询 `GET /json/version`；WorkBuddy 退出/重启导致端口断开时，关闭全部连接并回到等待状态。
- **target 过滤**：`/json/list` 中 `type === 'page'`，排除 `about:blank`、`devtools://`、截图编辑器等，保留 URL 含 `index.html` 或标题含 `WorkBuddy` 的页面。
- **接管**：每个 target 建立 WebSocket → `Page.enable` → `Page.addScriptToEvaluateOnNewDocument(source)`（覆盖后续刷新）→ `Runtime.evaluate` 探测/补注。`inject.js` 中的 `__WBSB_BUILD__` 替换为源码 SHA-1 前 12 位，作为构建指纹；页面实例与磁盘指纹不一致时重注入。
- **热更新**：每 4 秒重读 `inject.js`，hash 变化时重建全部连接并重新注入。
- **推送**：每 1.5 秒对每个页面执行 `Runtime.evaluate('window.__wbStatbar.getSession()')`，取到有效会话 id 则计算该会话 stats（一次 tick 内按会话去重），否则回退最近活跃会话；随后执行 `window.__wbStatbar.update(<json>)`。
- **HTTP**：`GET /health`（pid、端口、wbHome）；`GET /api/stats?id=`（缺省取最近活跃会话）；`Access-Control-Allow-Origin: *`，`Cache-Control: no-store`。
- **CLI**：`--daemon`、`--once`、`--eval <expr>`、`--stats [--session id]`、`--verbose`，以及 `--port / --api-port / --wb-home`。


### 3.1 macOS supervisor（1.0.1+）

`supervisor.mjs` 是可选的常驻层，专为 macOS 设计，由 launchd 托管（`RunAtLoad` + `KeepAlive`）。它解决了两个真机问题：

- **CDP 端口漂移**：WorkBuddy 官方更新器重启会丢 `--remote-debugging-port`；部分版本端口随机分配。supervisor 用 `lsof` 列本机监听端口，并发探测 `/json/list`，认 `WorkBuddy.app/Contents/Resources/app.asar` 页面锁定真实端口。
- **agent 崩溃自愈**：判活用 `GET /health`（而非 detached 子进程的 `exitCode`——外部 `kill -9` 后该字段可能仍为 null）。每 3 秒巡检，agent 不在或端口变化就重启它。

实测（macOS 27.3 / WorkBuddy 5.12.3）：`kill -9` agent 后 4 秒内拉起新进程；launchd 服务 `state=running`；状态条 `visible/live/fresh=true`。

## 4. 注入与界面（inject.js）

- **会话 id**：只读订阅 `window.__wbEventBridge(cb)`，仅识别 `channel` 以 `wb:conversation:` 开头的帧并从 `payload.conversationId` 取 id；换会话时先隐藏旧数据等待新推送，并写入 `localStorage['wb-statbar:lastconv']`，重启后可先恢复上次会话。
- **定位**：选择器 `textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]`，过滤不可见/过小/屏幕外元素，取最靠下且最宽者；向上最多 8 层寻找宽度合法（`≥ 控件宽`、`≤ 控件宽 + 180` 且不超过视口 94%）、高度 40–420 px、圆角 ≥ 8 px 的外层作为卡片矩形（在 WorkBuddy 5.12.3 中是 `.cr-input-container`，936×134，圆角 24 px）。找不到时按控件矩形外扩 12 px 兜底。
- **布局**：`position: fixed; z-index: 2147483000`；`right = 视口宽 - 卡片右缘 + 4`；`top = 卡片下沿 + 4`；若下方空间不足则夹到 `视口高 - 条高 - 6`；`max-width = 卡片宽 - 8`，必要时自动换行。
- **样式**：13 px、行高 18 px、数字 500 字重 `tabular-nums`；颜色取自宿主 CSS 变量：文字 `--wb-color-text-secondary`，数字 `--wb-color-text-primary`，分隔符 0.3 透明度；`working` 时状态点呼吸动画（`prefers-reduced-motion` 下关闭）。
- **状态**：
  - `!data.ok` 或 `rounds/steps` 均为 0 → 隐藏；
  - 超过 12 秒没有 `update` → `--stale`（0.42 透明度）；
  - 每 350 ms 重算输入框矩形（无输入框的页面如设置页自动隐藏）；
  - 悬停 `title` 显示口径明细。
- **对外 API**：`window.__wbStatbar = { version, build, update(stats), getSession(), setSession(id), remount(), destroy(), state }`。
- **幂等**：同版本同构建重复注入只 `remount()`；不同构建会 `destroy()` 旧实例（移除根节点、样式、事件桥订阅与定时器）。

## 5. 安装与持久化（setup.mjs / guard.vbs）

- **复制**：`agent.mjs`、`collector.mjs`、`inject.js`、`guard.vbs`、`preview.html`、`README.md`、`setup.mjs` → `%USERPROFILE%\.workbuddy\wb-statbar\`（从安装目录运行时跳过复制）。
- **环境变量**：`[Environment]::SetEnvironmentVariable('WORKBUDDY_REMOTE_DEBUGGING_PORT','9340','User')`；WorkBuddy 主进程读取该变量并追加 `remote-debugging-port`。会广播 `WM_SETTINGCHANGE`，但运行中的旧进程仍需重启才生效。
- **计划任务**（主）：`WorkBuddy-StatBar`，`AtLogOn`，动作是 WorkBuddy 自带 Node 以隐藏窗口运行 `agent.mjs --daemon --port 9340 --api-port 9341 --wb-home <home>`。任务由任务计划程序托管，脱离安装脚本所在的终端/会话进程树。
- **启动目录脚本**（冗余）：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\WorkBuddy-StatBar.vbs`，安装时写入 node 与路径绝对值的 `WshShell.Run`，纯 ASCII。
- **启停**：安装/卸载用内置 `tasklist` 判断进程存活、`taskkill /PID <pid> /T /F` 结束旧守护（避免 `process.kill(pid, 0)` 的阻塞问题）。
- **状态**：`--status` 输出 `installDir`、`wbHome`、`envName/envValue`、`scheduledTask`、`daemonPid/daemonAlive`、`health`。
- **卸载**：结束守护 → 移除 pid 文件 → `Unregister-ScheduledTask` → 删除启动 VBS → 若环境变量仍为 9340 则清除；保留程序文件与日志（可手动删除）。

## 6. 安全与隐私模型

- 采集器只打开本地文件的只读句柄；不执行会话里的任何内容。
- 守护只在 `127.0.0.1` 上监听；`/api/stats` 返回的是当前会话统计数字（不含消息正文），但同机进程均可访问，属本机低敏感接口。
- CDP 调试端口是主要攻击面：任何本机进程可连接它并操作 WorkBuddy；不使用时用 `--uninstall` 并重启 WorkBuddy 关闭。
- 脚本不会把会话正文、输入文本、模型输出写入日志；守护日志只记录会话 id 前 8 位与数值指标（`--verbose`）。

## 7. 兼容性与验证记录

- 2026-12-16，Windows 11，WorkBuddy 桌面端 5.12.3（国内版，内置 Node 22.23.4）：
  - 主进程读到环境变量后监听 `127.0.0.1:9340`；
  - 真实页面输入框卡片 `.cr-input-container`：936×134、圆角 24 px；状态条渲染在其下沿右对齐外 4 px，13 px 可读；
  - 真机读数示例：`14 轮 · 189 步 | 94.9 tok/s | 57.8M tok | 213.59 积分 | 缓存 97.7%`。
- Chrome 无头（`--remote-debugging-port=9342`，1280×800）加载 `preview.html`：验证 `inject.js` 渲染、深浅主题、实时模拟递增、空会话隐藏、断连隐藏，见 `assets/preview-*.png`。
- 2026-12-16，macOS 27.3（arm64），Node 22.23.4：四个脚本 `node --check` 通过；`node:sqlite` 可只读打开 `~/.workbuddy/workbuddy.db` 且 `sessions` / `session_usage` 字段一致；`node agent.mjs --stats` 对真实会话输出完整五项指标；无头 Chrome 159 加载 `preview.html` 后 DOM 中状态条为可见态且数值、tooltip、定位正确；`setup.mjs --status` 在 macOS 分支正常输出。

## 8. 已知取舍与后续方向

- **会话平均速度 vs 实时瞬时速度**：当前完全由 JSONL 计算，优点是稳定、不依赖事件流字段；代价是进行中的步骤要等结算才进入速度。后续可订阅 `__wbEventBridge` 的流式帧做实时速度，同时保留 JSONL 校准。
- **子代理**：目前仅主会话 JSONL；若需要可增加扫描同会话子目录或独立子会话文件。
- **结构化字段兼容**：`providerData.rawUsage` 字段名变化时可在 `extractUsage()` 增加映射；DOM 改版时调整 `findComposerRect()` 的选择器/类名候选即可。
- **跨平台**：`inject.js` 与统计采集本身不依赖平台，已在 macOS 上用真实会话验证。`setup.mjs` 已支持 Windows（计划任务 + 启动 VBS）与 macOS（`launchctl` + 两个 LaunchAgent + `~/.zprofile`）；Linux 尚未提供安装器，但 `node agent.mjs --stats` 可直接用。
- **环境变量冲突**：`WORKBUDDY_REMOTE_DEBUGGING_PORT` 只有单值；如果未来 WorkBuddy 支持多端口或独立开关，可去掉这个冲突。

## 9. 参考

- [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar)（MIT）：输入框卡片定位思路、`__wbEventBridge` 会话 id 捕获、环境变量开启调试端口。本项目未复制其源码，界面、布局、指标与守护实现均不同。
- DeepSeek Harness / Claude Code 状态栏生态的指标命名（轮次 / 步数 / 会话平均 tok/s / 缓存命中率）。
