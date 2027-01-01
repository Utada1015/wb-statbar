# 架构与实现说明

这份文档说明 wb-statbar 的数据口径、内部结构、注入方式和持久化设计，方便二次开发或适配 WorkBuddy 新版本。

## 0. v3.0 现状速览（2026-12-31，与旧章节冲突时以本节为准）

- **版本**：`collector.mjs` / `inject.js` / `package.json` 统一 `3.0.0`。
- **共存方式（A 方案）**：`setup.mjs` 把 wb-statbar 注册为 WorkBuddy 用户级 MCP server —— 写 `<wb-home>/mcp.json` 的 `mcpServers['wb-statbar'] = { command: <稳定 node>, args: [<install>/agent.mjs, '--mcp', '--wb-home', <home>] }`，并按客户端 `computeTrustConfigHash`（`sha256(command|sortedArgs|sortedEnvKeys[|cwd])` + `::name`）写 `<wb-home>/mcp-approvals.json` 信任条目；`~/.workbuddy` 与 `~/.workbuddy-ai` 都写。WorkBuddy 启动时拉起 `agent.mjs --mcp`（stdio 行分隔 JSON-RPC：应答 `initialize` / `ping` / `tools/list`〔空工具〕，其余 -32601），退出（stdin end/close/error 或 SIGINT/SIGTERM）即退出；**不再注册 launchd / 计划任务**，安装 / 卸载时清理旧版 LaunchAgent / 计划任务 / 启动脚本 / `~/.zprofile` 旧导出。
- **环境变量**：统一 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0`（随机端口 + 自动发现）；v3.0.4 起 `setup.mjs` 默认安装登录环境项（macOS `~/Library/LaunchAgents/com.wbstatbar.env.plist`，`/bin/sh -c 'launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT 0; launchctl setenv NODE_ENV development'`，label `com.wbstatbar.env` 不与旧版 `com.workbuddy.statbar*` 清理规则冲突；Windows 用户环境变量 `NODE_ENV=development` + `.dev-env-set` 标记；`--no-env-agent` 跳过）——5.14.2 的 devtools 门控只认 `NODE_ENV === 'development'`，`isDevEnvSwitchBuildEnabled()` 恒 false 无其它开关。Windows 写用户环境变量；macOS `launchctl setenv`（当前登录会话）+ `~/.zprofile` 中带标记的一行 `export`。
- **MCP 降级**：`apiServer` 监听 9341 遇 `EADDRINUSE`（旧实例在跑）时，`--mcp` 进程**不退出**，降级为纯 MCP 应答并每 15s 重试监听接管（`scheduleApiRetry`）；非 MCP 模式仍让位退出。`--mcp` 拿到 9341 才写 pid 文件。
- **冷启动自重启（relaunch）**：MCP/守护模式下，若 WorkBuddy 在运行但没有任何可用 CDP 端口，按冷却 / 限流 / 熔断策略带 `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` 重启 WorkBuddy 一次（`RELAUNCH_ENVS`；WorkBuddy 5.14.2 起 devtools 门控要求 `NODE_ENV === 'development'` 才读调试端口 env；macOS 用 `open --env`，Windows PowerShell 设两个 `$env:`）（`relaunchWatch` / `relaunchDecision` / `runRelaunchHelper`，状态与日志写 `<home>/wb-statbar/relaunch-state.json`、`relaunch.log`；`WB_STATBAR_NO_RELAUNCH=1` 关闭）。helper 通过 `--relaunch-helper` 子进程运行，退出后重新拉起/等待 WorkBuddy 并写回结果。
- **面板**：440px 宽、两页签（统计 / 概览）**同宽同高**（`refreshTip` 临时清空 `S.expand`，用离屏 `.wbsb-tip` 容器 `measureHeight` 量两页折叠态自然高取较大者存 `S.panelH`，`positionTip` 以 `height = clamp(panelH, 120, avail)` 落定，`top = anchorTop - 8 - 目标高`）；底边钉在胶囊上方；`topLimit()` 让顶边不进入 `.workbuddy-topbar`（高度 64px 的 `-webkit-app-region: drag` 区），`.wbsb` / `.wbsb-tip` 同时设 `-webkit-app-region: no-drag`；页签头 sticky；切页签 / 关闭复位展开与滚动。
- **概览页**：任务进度（TaskCreate/TaskUpdate 重建，默认 10 条）、工具调用分布（topTools top 8）、文件变更（`acp-terminal-state.turnFileChanges` 路径去重，默认 6 条，明细上限 60）、产物（`artifact-index/<sid>.json`，默认 6 条，上限 30）；展开按钮 `.wbsb-tip__more[data-wbsb-more]` 走 `click` 切换（`mousedown` 只 preventDefault），展开不改变面板高度、内部滚动，数据 1.5s 刷新保持展开。
- **统计页**：上下文 / 吞吐与缓存 / 会话统计 / 子代理 / 每轮明细；有子代理时合计标签为「总 token（含子代理）」「总积分（含子代理）」，不再有单独的「合计（含子代理）」行；各板块标题前有 12×12 线性小符号（`SEC_ICONS`）。
- **胶囊**：hover / 激活为 C-pill 药丸（999px 圆角、白玻底、阴影、上浮 1px），窄栏降级 `wbsb--compact → --mini → --tight`；面板锚在胶囊正上方，右缘与胶囊右缘对齐。
- 下文第 1～8 节保留各阶段的实现笔记；与本节冲突的旧描述（launchd、计划任务、supervisor、382px 面板、hover 出详情等）均已过时。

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
   ├─ 等待各 profile 的 CDP 端口（Windows：--port 0 扫描本机回环监听端口，用页面 accountSnapshot.uid 匹配 profile 的 sessions.user_id；macOS：supervisor 自动发现）
   └─ 每个页面 target 一条 WebSocket：Runtime.evaluate 注入 + 每 1.5s 推送
                                   │
                                   ▼
  WorkBuddy 渲染进程（Electron）
   inject.js：当前视图 DOM 取 conversationId（事件桥仅兜底） → findComposerRect() → fixed 状态条
```

设计目标：不修改 `app.asar` / 安装目录 / 签名；不写入会话文件；不发起外部网络请求；数据口径可解释；失败时静默隐藏，不影响宿主。

## 2. 数据采集与口径（collector.mjs）

### 2.1 会话日志

路径：`<workbuddyHome>/projects/<encoded-cwd>/<sessionId>.jsonl`（`<workbuddyHome>` 默认 `~/.workbuddy`，可用 `--wb-home` 指定）。

同会话的子代理 / 团队成员会话单独存放在 `<workbuddyHome>/projects/<encoded-cwd>/<sessionId>/subagents/agent-*.jsonl`（每个子代理一个文件，含各自的 `conversationRequestId` / `stepSeq` / `rawUsage`）。v1.0.4 起 `collector.mjs` 增量读取这些文件：其 Token 与积分（`rawUsage.credit`）并入会话的 Token / 积分 / 缓存命中率合计；轮次、步数、tok/s 仍只取主会话（与客户端左下角一致）。子代理的 `message role=user`（任务说明）不计轮次。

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

- `session_usage.credit_json` 是 `{请求ID: 积分}` 的逐次明细，求和得**主会话**累计积分（保留两位小数）。积分流式累加，本轮未结算时数值会继续变化。主会话账本缺失时回退主 JSONL 的 `rawUsage.credit` 合计。
- **子代理积分**：子代理不写入 `sessions` / `session_usage`，取各子代理 JSONL 中每步 `providerData.rawUsage.credit`（按 `(conversationRequestId, stepSeq)` 去重）求和，再加到主会话积分上，得到状态条显示的会话总积分。实测含 15 个子代理的会话：主账本 280.43 + 子代理 1221.02 = 1501.45。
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
  "totalTokens": 18490188,
  "inputTokens": 15316815,
  "outputTokens": 3173373,
  "cachedTokens": 15236864,
  "cacheHitRate": 99.48,
  "credits": 1501.45,
  "mainTokens": 9232865,
  "mainInputTokens": 8940323,
  "mainOutputTokens": 292542,
  "mainCredits": 280.43,
  "subagentCount": 15,
  "subagentSteps": 1473,
  "subagentTokens": 9257323,
  "subagentInputTokens": 6376492,
  "subagentOutputTokens": 2880831,
  "subagentCachedTokens": 6352640,
  "subagentCredits": 1221.02,
  "contextUsed": 530189,
  "contextSize": 1000000,
  "genSeconds": 4254.5,
  "generatedAt": 1798008679859
}
```

`totalTokens / inputTokens / outputTokens / cachedTokens / cacheHitRate / credits` 为会话合计（主会话 + 子代理）；`rounds / steps / usageSteps / tps / genSeconds` 只统计主会话；`main*` 与 `subagent*` 字段给 tooltip 展示拆分（无子代理时 subagent 字段为 0 / 0 个）。

### 2.5 增量解析与失败处理

- 记录文件偏移；只读取新增字节，按 `\n` 切行；不完整行留在 Buffer 中等待下次拼接；文件变短（轮转/重写）则重置状态。
- 单行 JSON 解析失败直接跳过，不影响其余记录。
- 会话文件找不到时返回 `{ ok: false, reason: 'session_file_not_found' }`，状态条隐藏。
- 最多缓存 24 个会话的解析状态（主 JSONL 与子代理文件各自维护偏移量，增量读取）；切换会话只重建对应状态。
- 子代理目录：有子代理时每 1 秒重扫 `subagents/*.jsonl`（发现新增/删除文件）；无子代理的会话每 5 秒检查一次目录是否存在。首次解析整目录（本机 15 个文件 / 48MB 约 1.4 秒），之后只读新增字节；`subagents/agent-*/tool-results` 等非 `.jsonl` 文件不读。

## 3. 守护进程（agent.mjs）

- **端口**：统计 API `9341`（`--api-port`），CDP 端口两种模式（`--port`）：
  - 固定端口（默认 `9340`，如 macOS）：等 `127.0.0.1:9340` 就绪；
  - **自动发现 + 多 profile**（Windows 安装器传 `--port 0`）：环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 让每个 WorkBuddy 实例各拿一个 Chromium 随机调试端口。实测 WorkBuddy/Electron 在随机端口模式下**不会**写 `DevToolsActivePort` 文件（macOS 版由 `supervisor.mjs` 用 `lsof` 扫端口兜住），所以 Windows 版同样改为扫描：`netstat -ano -p tcp` 列出本机回环监听端口 → 并发请求 `/json/list`，筛出 URL 含 `app.asar` / `renderer/index.html` 的 WorkBuddy 页面 → 从页面 URL 的 `accountSnapshot`（多层编码的 JSON）里解出 `uid`；同时守护启动时用 `discoverProfileHomes()` 找齐同机 profile（`--wb-home` 主 profile、真实用户目录下的 `.workbuddy`、`WorkBuddy*\<子目录>\.workbuddy`、以及 `--extra-homes` / `WB_STATBAR_EXTRA_HOMES`），并从每个 profile 的 `sessions` 表取 `user_id` 集合。扫描结果按 `uid ∈ profile.user_id` 把端口认领到对应 profile 实例 `{ home, label, collector, port, conns, uids }`；每 1.8s（有实例未连上）或 5s 重扫，端口漂移/实例重启时自动切换并重建连接。未匹配到 uid 的 profile 会定期刷新账本里的 uid；账本尚无任何 uid 时仅在只剩一个未认领端口时兜底。这样同时开多个 WorkBuddy（不同账号/profile）时每个窗口各显示自己 profile 的状态条与数据，互不抢占、互不串台。`/health` 返回 `profiles` 与 `instances[]`（各自的 `wbHome / label / cdpPort / pages`）。
  - 均绑定 `127.0.0.1`。
- **单实例**：启动时探测 `http://127.0.0.1:9341/health`，已有实例即退出；`apiServer` 监听报 `EADDRINUSE` 也会退出。不使用 `process.kill(pid, 0)`（Windows 下实测可能阻塞）。
- **等待调试端口**：轮询本实例端口的 `GET /json/version`；WorkBuddy 退出/重启导致端口断开时，关闭全部连接并回到等待状态（自动发现模式下一次扫描同时完成发现、匹配与端口漂移更新）。
- **target 过滤**：`/json/list` 中 `type === 'page'`，排除 `about:blank`、`devtools://`、截图编辑器等，保留 URL 含 `index.html` 或标题含 `WorkBuddy` 的页面。
- **接管**：每个 target 建立 WebSocket → `Page.enable` → `Page.addScriptToEvaluateOnNewDocument(source)`（覆盖后续刷新）→ `Runtime.evaluate` 探测/补注。`inject.js` 中的 `__WBSB_BUILD__` 替换为源码 SHA-1 前 12 位，作为构建指纹；页面实例与磁盘指纹不一致时重注入。
- **热更新**：每 4 秒重读 `inject.js`，hash 变化时重建全部连接并重新注入。
- **推送**：每 1.5 秒对每个页面执行 `Runtime.evaluate('window.__wbStatbar.getSession()')`，取到有效会话 id 则计算该会话 stats（一次 tick 内按会话去重）；没有有效会话 id 时推送 `{ ok:false, reason:'new_conversation' | 'session_unknown' }` 让状态条隐藏，不回退最近活跃会话；随后执行 `window.__wbStatbar.update(<json>)`，由 `inject.js` 校验 `stats.sessionId` 必须等于当前视图会话，否则丢弃。
- **HTTP**：`GET /health`（pid、端口、wbHome）；`GET /api/stats?id=`（缺省取最近活跃会话）；`Access-Control-Allow-Origin: *`，`Cache-Control: no-store`。
- **CLI**：`--daemon`、`--once`、`--eval <expr>`、`--stats [--session id]`、`--verbose`，以及 `--port / --api-port / --wb-home`。


### 3.1 macOS supervisor（1.0.1+）

`supervisor.mjs` 是可选的常驻层，专为 macOS 设计，由 launchd 托管（`RunAtLoad` + `KeepAlive`）。它解决了两个真机问题：

- **CDP 端口漂移**：WorkBuddy 官方更新器重启会丢 `--remote-debugging-port`；部分版本端口随机分配。supervisor 用 `lsof` 列本机监听端口，并发探测 `/json/list`，认 `WorkBuddy.app/Contents/Resources/app.asar` 页面锁定真实端口。
- **agent 崩溃自愈**：判活用 `GET /health`（而非 detached 子进程的 `exitCode`——外部 `kill -9` 后该字段可能仍为 null）。每 3 秒巡检，agent 不在或端口变化就重启它。

实测（macOS 27.3 / WorkBuddy 5.12.3）：`kill -9` agent 后 4 秒内拉起新进程；launchd 服务 `state=running`；状态条 `visible/live/fresh=true`。

## 4. 注入与界面（inject.js）

- **会话 id**：以当前视图 DOM 为准，依次读取 `.conversation-input[data-conversation-input-id]`、`.cr-document[data-root-id]`、侧边栏唯一选中的 `[data-conversation-id][class*="_selected_"]`；`tick()`、`getSession()`、`update()` 都先 `syncSession()`，切换视图会话时立刻清空旧数据、隐藏状态条并写入 `localStorage['wb-statbar:lastconv']`，等守护推来新会话读数再显示。`window.__wbEventBridge(cb)` 仅作 DOM 暂无信号时的兜底：它收到的是所有会话（含后台并行运行的其他会话）的 `wb:conversation:*` 全量广播，只要 DOM 有明确的当前会话 id，非当前会话的事件一律忽略；`update(stats)` 亦丢弃 `stats.sessionId` 与当前视图会话不一致的推送。**新建任务 / 首页**（`main.wb-home-route`，没有任何已绑定会话）会清空会话 id 与数据并隐藏状态条，`getSession()` 返回空、`isHome()` 返回 true；守护侧 `pushOnceTo` 在无有效会话 id 时推送 `{ ok:false, reason:'new_conversation' | 'session_unknown' }`，不回退最近活跃会话。
- **定位**：选择器 `textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]`，过滤不可见/过小/屏幕外元素，取最靠下且最宽者；向上最多 8 层寻找宽度合法（`≥ 控件宽`、`≤ 控件宽 + 180` 且不超过视口 94%）、高度 40–420 px、圆角 ≥ 8 px 的外层作为卡片矩形（在 WorkBuddy 5.12.3 中是 `.cr-input-container`，936×134，圆角 24 px）。找不到时按控件矩形外扩 12 px 兜底。
- **布局（v1.0.4+）**：`position: fixed; z-index: 2147483000`；卡片宽度 ≥ 640px 时根节点与输入框卡片下沿同宽（`left = 卡片左缘 + 4`、`width = 卡片宽 - 8`），`display: flex; justify-content: space-between`，左组（轮次步数 · tok/s）贴卡片左缘、右组（token · 积分 · 缓存）贴卡片右缘，中间空出来给 WorkBuddy 居中的「内容由 AI 生成，请核实重要信息」（`.wb-homepage-disclaimer` 内居中 `span`，11px，实测 159px 宽）——两组与提示互不重叠（1920 宽实测：左组 636–799、提示 1020–1180、右组 1335–1564）。`top = 卡片下沿 + 4`，下方空间不足则夹到 `视口高 - 条高 - 6`。卡片宽度 < 640px 时加 `.wbsb--solo` 退回卡片右下角单行右对齐（`right = 视口宽 - 卡片右缘 + 4`、`max-width = 卡片宽 - 8`）。
- **为什么不删官方提示 / 不挪到输入框上方**：① `.wb-homepage-disclaimer` 是 WorkBuddy 的 AI 生成内容提示，属于官方合规与信任标识，第三方工具不应隐藏；且依赖 DOM 类名隐藏会随版本失效。② 输入框上方没有预留间距——实测 `.cr-message-list` 下沿与 `.cr-input-container` 上沿同为 y=984，状态条放上方只能浮在聊天内容/滚动区上，或与顶栏控件抢位置，离输入焦点也更远。左右分组贴边既保留了官方提示，又保持底部状态栏的原生位置与对称观感。
- **样式**：13 px、行高 18 px、数字 500 字重 `tabular-nums`；颜色取自宿主 CSS 变量：文字 `--wb-color-text-secondary`，数字 `--wb-color-text-primary`，分隔符 0.3 透明度；`working` 时状态点呼吸动画（`prefers-reduced-motion` 下关闭）。
- **v2.0 紧凑胶囊 UI**：`inject.js` 不再在卡片下沿铺文字，而是锚在 `.cr-context-usage-tooltip-trigger` 左侧渲染 32px 高胶囊（与原工具栏按钮齐平，仅显示 `totalTokens / credits / tps`）。样式全部用宿主 CSS 变量，hover 触发详情面板；找不到锚点时兜底视口右下角。
- **v2.1 交互与数据仪表（方案 B）**：hover 只做胶囊浮起，点击切换面板；面板锚在输入框卡片上方、右缘对齐胶囊右缘；段标题全中文：上下文 / 吞吐与缓存 / 会话统计 / 子代理 / 每轮明细；`collector.mjs` 新增 `toolCalls` / `toolTimeSec` / `topTools` / `reasoningTokens` / `models` / `roundsList` / `subagents[]`（`subagent_name`+`description` 来自主会话 `Agent`/`task` 调用参数，与各子代理文件配对）。
- **v3.0 面板**：`#wb-statbar-tip.wbsb-tip` 改为 **440px**、两页签（`data-wbsb-view="stats|overview"`），锚在胶囊正上方（右缘对齐胶囊右缘）；同宽同高见第 0 节；overview 包含任务进度 / 工具调用分布 / 文件变更 / 产物；`S.expand` 记录长列表展开状态（`todos/files/artifacts`），`setView`、`hideTip` 复位；`onTipDown` 处理页签（mousedown 即切换）、对 `.wbsb-tip__more` 只 preventDefault，`onTipClick` 处理展开按钮与页签兜底；`positionTip` 避开标题栏拖拽区；`refreshTip` 重写 `innerHTML` 前后保存/恢复 `scrollTop`（绕开 Chromium 滚动锚定）；`tip.style.height = clamp(panelH,120,avail)`，`.wbsb-tip` 的 `transition` 含 `height .16s, top .16s`。section 标题由 `secHead(name, right)` 生成，带 `SEC_ICONS` 小图标。
- **v2.0.1 布局（antigravity 风格）**：顺序 `token → 积分 → 速度`，速度在最右、绿色高亮，其右侧再跟一个 16×16 圆环箭头 SVG 图标紧贴原生环（距离 8px）；去掉分隔点与胶囊底色边框，数字在前、图标在后；上下文占用不再由自绘进度环表达（原生环本身体现）。
- **详情可视化（v1.0.5+）**：`collector.mjs` 新增 `contextBreakdown`（最近一条 `context-usage` 的 `usageByCategory`）、`contextPercent`、`model`、`tpsPeak`、`tpsLatest`、`freshInput`（最近一步 `prompt_cache_miss_tokens`）与 `series`（最近 14 步 `{t: tok/s, c: cache%}`）。`inject.js` 据此在详情浮层顶部渲染上下文彩色分段进度条与吞吐/缓存双曲线（纯 SVG，零依赖），速度行附峰值/最新速度、Token 行附最新请求新输入、新增模型行；无分项/曲线数据时自动省略对应区块。
- **详情浮层（v1.0.4+）**：不再用原生 `title`，改为挂在 `body` 下的 `#wb-statbar-tip.wbsb-tip`（`position: fixed; z-index: 2147483001; width: 392px; max-width: calc(100vw - 16px); pointer-events: none`）。`mouseenter` 时按 `tipRows(d)` 渲染：头部「WorkBuddy 状态条 / 本机只读」，5 个基础行（`轮次 / 速度 / Token / 积分 / 缓存`），有子代理时追加 `子代理 / 主会话` 两行；每行是彩色标签 chip（`data-tone`：rounds 蓝、speed 青、token 紫、credit 金、cache 天蓝、sub 粉、main 灰）+ 13px/600 数值 + 11.5px 次要色口径说明，行间 8px 上下留白 + 1px 分隔线。浮层默认在状态条上方 10px、水平居中于鼠标 `clientX` 并夹在视口内（上方放不下则放到下方），`mousemove` 跟随，`mouseleave` 或状态条隐藏/会话切换时关闭。配色用主题变量：浅色默认白底深字，`body.dark / body.cb-dark / body.vscode-dark / html.dark` 下切换深色。`root.title` 移除，口径文本仍写入 `aria-label` 供读屏。
- **状态**：
  - `!data.ok` 或 `rounds/steps` 均为 0 → 隐藏；
  - 超过 12 秒没有 `update` → `--stale`（0.42 透明度）；
  - 每 350 ms 重算输入框矩形（无输入框的页面如设置页自动隐藏）；
  - 悬停弹出详情浮层（`#wb-statbar-tip`），替代原生 `title`；状态条隐藏、切换会话、数据清空时同步关闭。
- **对外 API**：`window.__wbStatbar = { version, build, update(stats), getSession(), setSession(id), remount(), destroy(), state }`。
- **幂等**：同版本同构建重复注入只 `remount()`；不同构建会 `destroy()` 旧实例（移除根节点、样式、事件桥订阅与定时器）。

## 5. 安装与持久化（setup.mjs / guard.vbs）

> **v3.0 起以第 0 节为准**：不再写 launchd / 计划任务 / 启动脚本；`setup.mjs` 写 `mcp.json` 与 `mcp-approvals.json`（信任 hash 见 `trustMaterial` / `trustHash` / `approvalKeyFor`，与客户端 `computeTrustConfigHash` 一致），清理旧版自启（`cleanOldAutostart`），环境变量统一为 `0`（`setEnvPort`），停掉旧守护后由 WorkBuddy 拉起 MCP 进程；`--status` 输出 `mcp[]`、`relaunch`、`legacy`。下面的旧流程仅作历史参考。

- **复制**：`agent.mjs`、`collector.mjs`、`inject.js`、`guard.vbs`、`preview.html`、`README.md`、`setup.mjs` → `%USERPROFILE%\.workbuddy\wb-statbar\`（从安装目录运行时跳过复制）。
- **环境变量**：Windows 用 `[Environment]::SetEnvironmentVariable('WORKBUDDY_REMOTE_DEBUGGING_PORT','0','User')`（`0` = 每个实例随机调试端口；守护扫描回环端口并按页面 uid 匹配 profile；注意此变量改动后要重启 Windows 或注销重登，Explorer 才会把新值传给新开的 WorkBuddy；旧版固定值 9340 会影响多实例，安装器会改为 0）；macOS 仍为 `9340`（`launchctl setenv` + LaunchAgent + `~/.zprofile`）。WorkBuddy 主进程读取该变量并追加 `remote-debugging-port`，会广播 `WM_SETTINGCHANGE`，但运行中的旧进程仍需重启才生效。
- **计划任务**（主）：`WorkBuddy-StatBar`，`AtLogOn` + 每 2 分钟重复触发（自愈：守护被 WorkBuddy 更新或误操作结束后自动拉起，已有实例时新进程探测 `/health` 后退出），动作是 WorkBuddy 自带 Node 以隐藏窗口运行 `agent.mjs --daemon --port 0 --api-port 9341 --wb-home <home>`（Windows；macOS plist 传 9340，端口由 supervisor 发现后重启 agent 带真实端口）。任务由任务计划程序托管，脱离安装脚本所在的终端/会话进程树。
- **启动目录脚本**（冗余）：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\WorkBuddy-StatBar.vbs`，安装时写入 node 与路径绝对值的 `WshShell.Run`，纯 ASCII。
- **启停**：安装/卸载用内置 `tasklist` 判断进程存活、`taskkill /PID <pid> /T /F` 结束旧守护（避免 `process.kill(pid, 0)` 的阻塞问题）。
- **状态**：`--status` 输出 `installDir`、`wbHome`、`envName/envValue`、`scheduledTask`、`daemonPid/daemonAlive`、`health`（含 `autoPort` 与当前发现的 `cdpPort`）。
- **卸载**：结束守护 → 移除 pid 文件 → `Unregister-ScheduledTask` → 删除启动 VBS → 若环境变量仍为 `0`（Windows，兼容清理旧值 9340）或 `9340`（macOS）则清除；保留程序文件与日志（可手动删除）。

## 6. 安全与隐私模型

- 采集器只打开本地文件的只读句柄；不执行会话里的任何内容。
- 守护只在 `127.0.0.1` 上监听；`/api/stats` 返回的是当前会话统计数字（不含消息正文），但同机进程均可访问，属本机低敏感接口。
- CDP 调试端口是主要攻击面：任何本机进程可连接它并操作 WorkBuddy；不使用时用 `--uninstall` 并重启 WorkBuddy 关闭。
- 脚本不会把会话正文、输入文本、模型输出写入日志；守护日志只记录会话 id 前 8 位与数值指标（`--verbose`）。

## 7. 兼容性与验证记录

- 2026-12-23（v1.0.4），Windows，WorkBuddy 5.13.2：详情浮层改版——深色真机截图（392×315，5 行，行间 8px 留白 + 分隔线、彩色标签、数值/说明分层）与临时子代理数据（7 行，含「子代理 / 主会话」）渲染正常；无头 Chrome 打开 `preview.html` 切浅色/深色均正常（浅色白底深字、深色深底浅字）；`title` 已移除，`aria-label` 保留纯文本口径。
- 2026-12-23（v1.0.4），Windows，WorkBuddy 5.13.2：定位「每个会话展示都一样」——`__wbEventBridge` 的 `wb:conversation:*` 是全量广播（9 秒内 78 条事件中 70 条来自后台会话），旧逻辑按事件 `conversationId` 绑定导致会话 id 每 1–2 秒抖动。改为以当前视图 DOM（`.conversation-input[data-conversation-input-id]` → `.cr-document[data-root-id]` → 侧边栏选中卡片）确定当前会话，事件桥仅兜底；切换会话实测状态条立即跟随（`d8459259` 31 轮 · 177 步 · 6.7M tok · 232.09 积分 ↔ `45f417ae` 39 轮 · 405 步 · 17.2M tok · 792.81 积分），后台会话继续广播不再影响。
- 2026-12-23（v1.0.4），Windows，WorkBuddy 5.13.2：含团队子代理的会话 `d8459259` 状态条积分明显偏低——主会话账本 `credit_json` 仅 280.43 积分 / 9.2M tok，而 `subagents/` 下 15 个子代理 JSONL 合计 1221.02 积分 / 9.26M tok / 1473 步（`rootRequestId` 可归属各自主请求）；合并后会话合计 1501.45 积分 / 18.5M tok / 缓存 99.48%，与“累计早已上千”的实际相符，页面状态条与 tooltip 同步显示；无子代理的会话数值不变。
- 2026-12-16，Windows 11，WorkBuddy 桌面端 5.12.3（国内版，内置 Node 22.23.4）：
  - 主进程读到环境变量后监听 `127.0.0.1:9340`；
  - 真实页面输入框卡片 `.cr-input-container`：936×134、圆角 24 px；状态条渲染在其下沿外 4 px，13 px 可读；
  - v1.0.4 布局复测（1920×1152）：卡片下沿左右分组，左组 x 636–799、官方提示 x 1020–1180、右组 x 1335–1564，间距 221px / 155px，`overlapLeft/overlapRight = false`；
  - 真机读数示例：`14 轮 · 189 步 | 94.9 tok/s | 57.8M tok | 213.59 积分 | 缓存 97.7%`。
- Chrome 无头（`--remote-debugging-port=9342`，1280×800）加载 `preview.html`：验证 `inject.js` 渲染、深浅主题、实时模拟递增、空会话隐藏、断连隐藏，见 `assets/preview-*.png`。
- 2026-12-17（v1.0.3），Windows 多实例：同一台机器同时运行两个 WorkBuddy（不同账号 / profile，各自独立的 `.workbuddy` 目录）时，固定端口 9340 被开机先启动的实例抢占，守护连到了另一个实例。改用 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 后发现 Electron 并不写 `DevToolsActivePort`，于是改为扫描回环监听端口（实测两个实例分别监听不同随机端口）+ 解析页面 URL 的 `accountSnapshot.uid` 匹配各自 profile 的 `sessions.user_id`；真机验证两个窗口同时出现状态条，各自显示自己 profile 的会话读数（互不串台）。另记录两条现场经验：① 环境变量改为 User 级后必须真正重启 Windows 或注销重登，Explorer 才会刷新环境块（仅重启 WorkBuddy 仍会继承旧值 9340）；② `setup.mjs` 修改环境变量/注册计划任务等行为会触发卡巴斯基 PDM 启发式误报（`PDM:Trojan.Win32.Generic`），需加信任/排除。
- 2026-12-16，macOS 27.3（arm64），Node 22.23.4：四个脚本 `node --check` 通过；`node:sqlite` 可只读打开 `~/.workbuddy/workbuddy.db` 且 `sessions` / `session_usage` 字段一致；`node agent.mjs --stats` 对真实会话输出完整五项指标；无头 Chrome 159 加载 `preview.html` 后 DOM 中状态条为可见态且数值、tooltip、定位正确；`setup.mjs --status` 在 macOS 分支正常输出。

## 8. 已知取舍与后续方向

- **会话平均速度 vs 实时瞬时速度**：当前完全由 JSONL 计算，优点是稳定、不依赖事件流字段；代价是进行中的步骤要等结算才进入速度。后续可订阅 `__wbEventBridge` 的流式帧做实时速度，同时保留 JSONL 校准。
- **子代理（v1.0.4 起已支持）**：扫描 `<sessionId>/subagents/agent-*.jsonl`，Token 与积分并入合计（轮次/步数/tok/s 仍为主会话）。子代理再嵌套子代理（多级）或客户端改目录结构时需扩展扫描；`subagents/agent-*/tool-results` 等非 `.jsonl` 文件不读。
- **结构化字段兼容**：`providerData.rawUsage` 字段名变化时可在 `extractUsage()` 增加映射；DOM 改版时调整 `findComposerRect()` 的选择器/类名候选即可。
- **跨平台**：`inject.js` 与统计采集本身不依赖平台，已在 macOS 上用真实会话验证。`setup.mjs` 已支持 Windows（计划任务 + 启动 VBS）与 macOS（`launchctl` + 两个 LaunchAgent + `~/.zprofile`）；Linux 尚未提供安装器，但 `node agent.mjs --stats` 可直接用。
- **环境变量冲突**：`WORKBUDDY_REMOTE_DEBUGGING_PORT` 只有单值；如果未来 WorkBuddy 支持多端口或独立开关，可去掉这个冲突。Windows 已改用 `0`（随机端口）规避多实例互抢；与要求固定端口的工具（如 RateBar）仍互斥。

## 9. 参考

- [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar)（MIT）：输入框卡片定位思路、`__wbEventBridge` 会话 id 捕获、环境变量开启调试端口。本项目未复制其源码，界面、布局、指标与守护实现均不同。
- DeepSeek Harness / Claude Code 状态栏生态的指标命名（轮次 / 步数 / 会话平均 tok/s / 缓存命中率）。
