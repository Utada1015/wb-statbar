# wb-statbar

> 给 WorkBuddy 桌面端输入框工具栏加一枚原生风格紧凑胶囊：**会话总 token · 会话总积分 · 速度**，悬停浮起、点击弹出数据仪表面板（统计 / 概览双页签）。  
> 数据全部来自本机文件的只读采集，不联网、不上传、不修改安装包；v3.0 起直接作为 WorkBuddy 的用户级 MCP server 随客户端启停，不再需要 launchd / 计划任务。

![WorkBuddy 真机效果](assets/live-workbuddy-bar.png?v=4)

> v2.0 起胶囊融入工具栏（紧挨原生上下文占用环左侧，32px 高，数字在前、小环图标在后）；**v3.0** 起面板重做为「统计 / 概览」双页签数据仪表，并与 WorkBuddy 共生——装好之后你不需要再管守护进程。

**中文** | [English](README.en.md) · [MIT](LICENSE) · 已验证 WorkBuddy 桌面端 5.13.2（Windows + macOS）

一行真实读数长这样：

```
18.3M tok   30.35 积分   82.7 tok/s ◯
```

> 非官方第三方工具，与腾讯 / WorkBuddy / CodeBuddy 无任何关联。

## 为什么做

WorkBuddy 自带的上下文用量只显示当前窗口占比，看不到「这个会话一共用了多少 token / 积分、跑得多快、缓存命中多少」；会话轨迹要右键翻菜单，第三方工具要么没有官方效果图、要么要改 `app.asar` 或附带一大堆账号管理功能。

wb-statbar 只做一件事：把会话用量无缝放进 WorkBuddy 输入框工具栏，平时只露三项极简读数，点击看全部口径。实现上：

- **只读本地文件**：会话日志 JSONL + `workbuddy.db` + `artifact-index`，不联网、不上传
- **不碰安装目录**：利用 WorkBuddy 原生支持的 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 环境变量开本机调试端口，CDP 注入渲染脚本
- **零第三方依赖**：只有 Node.js 内置模块；采集器 + 守护进程 + 注入脚本 + 安装器一共 4 个源文件
- **与 WorkBuddy 共生（v3.0）**：注册为用户级 MCP server，由 WorkBuddy 启动时自动拉起、退出时随之结束，不驻留、不需要自启项
- **原生观感**：锚在 `.cr-context-usage-tooltip-trigger` 左侧，32px 高与工具栏按钮齐平，速度用主题绿高亮、其后跟 16×16 圆环箭头小图标紧贴原生环；悬停 / 激活时浮起为药丸胶囊（999px 圆角、白玻底、柔光阴影）；深浅色自动跟随

## 效果

| WorkBuddy 真机（深色） | 预览页 · 深色 |
|---|---|
| ![真机](assets/live-workbuddy-bar.png?v=4) | ![preview dark](assets/preview-dark.png?v=4) |

预览页浅色：

![preview light](assets/preview-light.png?v=4)

## 指标口径

工具栏胶囊常驻三项（数值在前、小环图标在后）；其余指标都在点击弹出的面板里。面板分「统计」与「概览」两页，**分工不重复**：

| 显示 | 位置 | 含义 | 数据来源 |
|---|---|---|---|
| `18.3M tok` | 工具栏胶囊 | **会话总 token** = 按请求去重的输入快照 + Σ 输出，**含子代理**。同一请求内多个模型步共享一份逐步增长的上下文快照，只取最终快照一次（输入含缓存命中部分），避免约一个数量级的虚高 | 主会话 JSONL + `<sessionId>/subagents/agent-*.jsonl` |
| `30.35 积分` | 工具栏胶囊 | **会话总积分** = `session_usage.credit_json` 各请求求和 + 同会话子代理 JSONL 的 `rawUsage.credit` 合计。积分流式累加，本轮未结算时数字会继续上涨，结算后才定稿 | `~/.workbuddy/workbuddy.db`（只读打开）+ 子代理 JSONL |
| `xx.x tok/s` | 工具栏胶囊（绿色高亮） | **会话平均输出速度** = 已结算步骤的输出 token 总数 ÷ 这些步骤的生成耗时之和。单步耗时 = 上一条工具结果 / 用户消息结束 → 本步最后一条记录；已剔除工具执行与等待，不是瞬时滑窗速度 | 同上，`rawUsage.completion_tokens` 与记录时间戳 |
| 上下文 `xx.x% used` | 统计 · 顶部进度条 | 当前上下文占用 = `context-usage` 记录的 `contextTokens ÷ contextSize`；分段进度条按官方 `usageByCategory`（Messages / MCP / 系统工具 / 系统提示词 / 技能预设 / Free space）着色 | 同会话 JSONL 的 `context-usage` 记录 |
| 吞吐与缓存 | 统计 · 双曲线 | 最近 14 个已结算步骤的速度（tok/s）与缓存命中率（%）双折线，下方给均速 / 峰值 / 最新 | 同会话 JSONL |
| 轮次 / 步数 | 统计 · 会话统计 | **轮次** = 会话里用户消息条数（含进行中的这一轮）；**步数** = 模型调用步数，按 `(conversationRequestId, stepSeq)` 去重（含进行中步骤） | `~/.workbuddy/projects/*/<sessionId>.jsonl` |
| 总 token / 总积分 | 统计 · 会话统计 | 同胶囊两项；存在子代理时标签写明「总 token（含子代理）」「总积分（含子代理）」 | 同上 |
| 缓存命中 | 统计 · 会话统计 | **prompt 缓存命中率** = 按请求去重的 Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens`（主会话 + 子代理合并）；向下取整到 1 位小数（99.96% 显示 99.9%，不四舍五入成 100%） | 主会话 + 子代理 JSONL |
| 模型 / 思考 token / 工具调用 | 统计 · 会话统计 | 实际模型名（多模型时另有模型分布）；**思考 token** = `rawUsage.completion_tokens_details.reasoning_tokens` 按 step 去重求和；**工具调用** = 主会话 `function_call` 次数；**工具耗时** = 按 `callId` 配对 `function_call` → `function_call_result` 的耗时之和（并发调用分别累加，故可能大于墙钟时长） | 主会话 JSONL |
| 子代理 | 统计 · 子代理 | 仅当存在子代理时出现：汇总（子代理 token / 积分 / 步数 / 缓存）+「主会话」拆分 + 逐个子代理一行（`subagent_name` + 任务 `description` + 步数 / token / 积分 / 缓存率） | 主会话 JSONL + `subagents/*.jsonl` |
| 每轮明细 | 统计 · 每轮明细 | 按用户消息切轮，最近 5 轮各自的步数 / token / 积分（token 用该轮内 request 去重口径） | 主会话 JSONL |
| 任务进度 | 概览 · 任务进度 | 会话任务列表（`TaskCreate` / `TaskUpdate` 记录重建的 subject 与状态）：完成数 / 总数 · 百分比 + 进度条；列表默认 10 条，可展开全部；进行中 / 待办优先 | 主会话 JSONL |
| 工具调用分布 | 概览 · 工具调用分布 | 按名字统计的工具调用次数 top 8（chips）；总次数与总用时见统计页 | 主会话 JSONL |
| 文件变更 | 概览 · 文件变更 | 每轮文件操作去重（`acp-terminal-state.turnFileChanges`，同一路径取最后一次操作）：新增 / 修改 / 删除计数 + A/M/D 列表；默认 6 条，可展开全部（明细最多 60 条，超出只计数） | 主会话 JSONL |
| 产物 | 概览 · 产物 | 会话产物索引：名称、content type、大小；默认 6 条，可展开全部（明细最多 30 条，超出只计数） | `<home>/artifact-index/<sessionId>.json`（按 mtime+size 缓存） |

细节：

- **交互（v3.0）**：悬停胶囊浮起为药丸胶囊（999px 圆角 + 浅底 + 柔光阴影 + 上浮 1px）；**点击**胶囊弹出 / 收起面板，点面板外或按 ESC 也关。面板锚在**胶囊正上方**、右缘与胶囊右缘对齐，不跟鼠标；打开期间数据每 1.5 秒刷新。自动适配深浅主题。窄栏 / 右侧面板打开时胶囊依次降级（只留速度 → 只留图标 → 隐藏），不挤工具栏按钮。
- **面板（440px，统计 / 概览双页签）**：两页同宽、同高（取两页默认折叠内容所需高度的较大者，封顶可用空间），底边贴胶囊上方 8px，切换页签不跳宽 / 不跳高 / 不跳位；顶部避让窗口标题栏与拖拽区；页签头吸顶，滚到哪都能切页。每个板块标题前有一个小符号。
  - **统计**：上下文分项 · 吞吐与缓存曲线 · 会话统计 · 子代理（仅存在时）· 每轮明细。
  - **概览**：任务进度 · 工具调用分布 · 文件变更 · 产物（有数据才渲染该卡）。
- **长列表折叠**：概览的任务 / 文件 / 产物默认折叠，点「展开其余 N 个…」可看全部，展开后按钮变「收起」；**展开不撑高面板**，超出部分在面板内滚动；切页签或关面板自动复位。
- 胶囊里 token / 积分是次要字号与字色，速度用主题绿高亮、后面跟 16×16 圆环箭头图标；会话活跃时图标不透明、闲置半透明。数据超过 12 秒未更新整体变淡；**新建任务 / 首页**（`main.wb-home-route`）、新会话（0 轮 0 步）或守护断连时自动隐藏，不会把上一个会话的读数带过来。
- 轮次 / 步数 / tok/s 只统计主会话（与客户端左下角显示一致）；**Token / 积分 / 缓存命中率含同会话子代理**（`<projects>/<cwd>/<sessionId>/subagents/*.jsonl`）。

## 安装

前置：Windows 10/11 或 macOS + WorkBuddy 桌面端（已实测 5.13.2）；Node ≥ 22.5（`node:sqlite` 依赖），WorkBuddy 自带的 Node 22 也可用。

```bash
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

然后把 **WorkBuddy 完全退出（含托盘 / 菜单栏图标）再重新打开**——新的守护进程由 WorkBuddy 启动时作为用户级 MCP server 拉起。

`setup.mjs` 会做：

1. 复制程序到 `~/.workbuddy/wb-statbar/`（Windows：`%USERPROFILE%\.workbuddy\wb-statbar\`；源码目录就是安装目录时只就地使用）
2. **清理旧版自启残留**：macOS 的 `com.workbuddy.statbar*.plist` LaunchAgent、Windows 的计划任务 `WorkBuddy-StatBar` 与启动脚本、macOS `~/.zprofile` 里的旧导出行
3. 设置 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0`（Windows 写入用户环境变量；macOS 对当前登录会话 `launchctl setenv` 并往 `~/.zprofile` 追加一行 export，供终端启动的 WorkBuddy 继承）。`0` 表示让 Chromium 给每个 WorkBuddy 实例各分配一个随机调试端口，守护扫描回环监听端口并用页面 URL 中的 `accountSnapshot.uid` 匹配各 profile 的账号，**多开 / 多账号互不串台**
4. **登录环境项**：macOS 写入 `~/Library/LaunchAgents/com.wbstatbar.env.plist`（登录时 `launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT 0` 与 `NODE_ENV development`）；Windows 写用户环境变量 `NODE_ENV=development`（若原先已有别的值则不覆盖）。**WorkBuddy 5.14.2+ 只在 `NODE_ENV === 'development'` 时才把调试端口变量转成 `--remote-debugging-port`**，没有这项的话正常从 Dock 启动会被门控挡掉、只能等约 30 秒后的自重启；`NODE_ENV=development` 是用户级全局变量（之后启动的其它 Electron/Node GUI 应用也会继承），不想接受可加 `--no-env-agent` 跳过（自重启兜底仍在）。`--uninstall` 会一并移除（Windows 仅当由本工具写入）。
5. 注册为 WorkBuddy 用户级 MCP server（**核心步骤**）：
   - `<wb-home>/mcp.json` → `mcpServers['wb-statbar'] = { command: <稳定 node 路径>, args: [<安装目录>/agent.mjs, '--mcp', '--wb-home', <wb-home>] }`
   - `<wb-home>/mcp-approvals.json` → 写入对应的信任条目（与客户端 `computeTrustConfigHash` 同算法；`~/.workbuddy` 与 `~/.workbuddy-ai` 同时存在的都会写）
   - `node` 路径优先取 WorkBuddy 之外的长期稳定 Node（`PATH` → 常见路径）；找不到时会用 WorkBuddy 自带 node 并在安装输出里提示，可用 `WB_STATBAR_NODE=/path/to/node` 覆盖
6. 停掉旧的守护进程（若有）；等待 WorkBuddy 拉起新的 MCP 守护

**不要**再手动配 launchd / 计划任务 / 开机脚本——v3.0 已全部由 MCP 共生接管；`supervisor.mjs` 只为旧版本保留。

若 WorkBuddy 开着但**没有**调试端口（被官方更新器重启时丢了环境变量，或 **5.14.2+** 的 devtools 门控把调试端口 env 挡掉），守护会在约 30 秒后带 `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` 自动重启一次 WorkBuddy（带冷却 / 限流 / 熔断；`WB_STATBAR_NO_RELAUNCH=1` 可关闭这一行为）。

### Windows

若 `node` 不在 PATH，可用 WorkBuddy 自带的 Node：

```powershell
$node = (Get-ChildItem "$env:USERPROFILE\.workbuddy\binaries\node\versions" -Directory |
  Sort-Object Name -Descending | Select-Object -First 1).FullName + "\node.exe"
& $node .\setup.mjs
```

### macOS

`node setup.mjs` 之后**完全退出 WorkBuddy（菜单栏图标里退出）重新打开**即可。环境变量通过 `launchctl setenv` 对当前登录会话生效（并写入 `~/.zprofile`）；若没有生效，守护的冷启动自重启会带 `--env` 把调试端口补上。

### 验证与卸载

```bash
node setup.mjs --status      # 程序位置 / 守护 health / mcp 条目与信任状态 / relaunch 状态 / 旧自启残留
node setup.mjs --uninstall   # 停守护、移除 MCP 配置与信任条目、清理旧自启、移除环境变量（保留程序文件）
```

`--status` 里重点看（`envAgent.exists` 是登录环境项、`mcp` 是 MCP 条目、`health` 是守护状态）：

- `mcp[].matchesExpected` 为 `true`、`approved` 为 `true`
- `health.ok` 为 `true`，且 `health.instances` 里每个 profile 都有 `cdpPort` 和 `pages ≥ 1`

## 重启后没看到？

1. 状态条在**输入框工具栏右侧、原生上下文占用环（圆环图标）的左边**：一个 32px 高的胶囊 `18.3M tok  30.35 积分  82.7 tok/s ◯`。点击胶囊可打开统计 / 概览面板。
2. 确认 WorkBuddy 是**完全退出**再启动的（MCP server 在启动时读取 `mcp.json` 拉起；只关窗口不算）。
3. 看 `node setup.mjs --status`：`mcp[].matchesExpected / approved` 是否为 true、`health.ok`、`health.instances[].pages`；日志在 `~/.workbuddy/wb-statbar/logs/agent.log`，正常会看到：
   ```
   MCP 守护启动 pid=… version=3.0.0 wbHome=… 自动发现各 profile 调试端口…
   [<profile>/.workbuddy] 发现调试端口 54321（uid=xxxxxxxx…）
   [<profile>/.workbuddy] 已接管页面 WorkBuddy
   ```
4. **多 profile / 多开**：`~/.workbuddy` 与 `~/.workbuddy-ai` 各自都会写入 MCP 条目；守护按回环端口 + 账号 uid 匹配各 profile，每个窗口显示各自的会话数据（日志里有 `profiles=2` 与 `[<profile>/.workbuddy]` 前缀）。其它位置的 profile 可用 `--extra-homes "<p1>;<p2>"` 或 `WB_STATBAR_EXTRA_HOMES` 追加。
5. 若 `approved=false` 或 `matchesExpected=false`：重跑 `node setup.mjs` 后重启 WorkBuddy。
6. 若曾安装其它使用 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 的工具（例如 WorkBuddy RateBar），该变量是全局单值，需要二选一（RateBar 默认 9339，本项目用 `0`）。
7. 自重启排障：`~/.workbuddy/wb-statbar/relaunch.log` 与 `relaunch-state.json` 记录每次冷启动自重启尝试、结果与熔断状态。

## 本地预览页

不安装也能看效果：用 Chrome / Edge 打开 [`preview.html`](preview.html)。

- 直接加载真实的 `inject.js` 渲染，不是另画的示意图
- 右上角可切换**深色 / 浅色**，以及四种场景：**快照 / 实时模拟 / 新会话 / 断连**
- 数据为虚构演示值，不读取任何本机会话

## 工作原理

```
~/.workbuddy/projects/*/<sessionId>.jsonl ─┐
~/.workbuddy/workbuddy.db（只读）──────────┤
~/.workbuddy/artifact-index/<sid>.json ────┤
~/.workbuddy/mcp.json（wb-statbar）────────┘
        │ WorkBuddy 启动时读取 mcp.json，拉起并信任（mcp-approvals.json）：
        │   node agent.mjs --mcp --wb-home <home>   （stdio JSON-RPC，仅握手 / ping）
        ▼
   agent.mjs --mcp（守护进程，随 WorkBuddy 退出而结束）
        · 127.0.0.1:9341 /health /api/stats
        · 扫描回环端口发现各 profile 的 CDP 端口（页面 accountSnapshot.uid ↔ 账本 user_id 匹配）
        · CDP 注入 inject.js + 每 1.5s 推送当前会话指标
        │
        ▼
WorkBuddy 渲染进程  ◀── inject.js（胶囊 + 统计 / 概览面板，fixed 定位，不改宿主 DOM）
```

| 文件 | 职责 |
|---|---|
| `collector.mjs` | 增量解析会话 JSONL；只读查询 `workbuddy.db` 与 `artifact-index`；计算全部指标、上下文分项、速度曲线、任务进度、文件变更与产物 |
| `agent.mjs` | 守护进程：`--mcp` 作为 WorkBuddy 的 MCP server 被拉起；自动发现各 profile 调试端口、CDP 接管页面、注入与推送、本机统计接口、冷启动自重启；`--stats` / `--eval` / `--once` |
| `inject.js` | 注入渲染进程：以当前视图 DOM 确定会话 id（事件桥仅作兜底，过滤其他会话广播）、锚在原生上下文环左侧渲染胶囊、统计 / 概览面板、长列表展开、隐藏 / 变淡 / 降级状态 |
| `setup.mjs` | 安装 / 卸载 / 状态：复制程序、清理旧自启、写环境变量、写 `mcp.json` 与 `mcp-approvals.json`、停旧守护 |
| `preview.html` | 高保真演示页（真实 `inject.js` + 虚构数据） |
| `docs/architecture.md` | 数据口径、数据结构、注入与共生设计的详细说明 |

调试命令：

```bash
node agent.mjs --stats                                   # 打印当前会话指标 JSON（不依赖 CDP）
node agent.mjs --stats --session <sessionId>             # 指定会话
node agent.mjs --eval "JSON.stringify(window.__wbStatbar.state)"   # 在 WorkBuddy 页面里查状态条状态
node agent.mjs --once                                    # 只注入并推一次
node agent.mjs --daemon --verbose                        # 前台常驻 + 详细日志（手动调试用）
node agent.mjs --mcp --wb-home ~/.workbuddy              # 以 MCP server 模式运行（WorkBuddy 就是这么拉它的）
```

## 隐私与安全

- **只读**：仅读取 `~/.workbuddy*(/projects/*/<sessionId>.jsonl、workbuddy.db、artifact-index)`；不写任何会话或数据库文件。
- **不联网**：采集、守护、注入脚本均不发起外部网络请求；统计接口只监听 `127.0.0.1:9341`。
- **会修改的东西**（全部可在 `--uninstall` 时移除）：
  - `~/.workbuddy/mcp.json`（及 `~/.workbuddy-ai/mcp.json`）：`mcpServers` 里新增一个 `wb-statbar` 条目（其它 server 原样保留）
  - `~/.workbuddy/mcp-approvals.json`（及 `~/.workbuddy-ai/…`）：新增一个信任条目（其它 key 原样保留）
  - 环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0`（Windows 用户环境变量；macOS `launchctl setenv` + `~/.zprofile` 一行被标记的 export）
  - `~/.workbuddy/wb-statbar/`（程序、日志、`relaunch-state.json`、`relaunch.log`）
  - 安装 / 卸载时清理旧版自启残留（`~/Library/LaunchAgents/com.workbuddy.statbar*.plist`、Windows 计划任务与启动脚本）
- **调试端口**：`--remote-debugging-port` 绑定 `127.0.0.1` 的随机端口，但本机任意进程都能通过 CDP 连接并控制对应 WorkBuddy 客户端（CDP 固有属性）。介意的话不要安装或卸载后重启。

## 已知限制与风险

- **验证范围**：macOS（arm64）+ WorkBuddy 5.13.2 对本版（胶囊、统计 / 概览面板、展开、MCP 握手与信任条目、冷启动自重启逻辑）完整验证；Windows 5.13.2 上验证过采集 / 注入 / 守护，v3.0 的 MCP 安装流程与 Windows 实机组合尚未复测；Linux 未测试。
- **依赖内部数据格式**：会话 JSONL 的 `providerData.rawUsage / stepSeq / conversationRequestId`、`workbuddy.db` 的 `session_usage.credit_json`、`acp-terminal-state.turnFileChanges`、`artifact-index/<sessionId>.json`、`TaskCreate / TaskUpdate` 参数、注入依赖的 DOM 类名与属性（`.cr-input-container`、`.conversation-input[data-conversation-input-id]`、`.cr-document[data-root-id]`、`.wb-home-route`、`.cr-context-usage-tooltip-trigger`）以及兜底用的 `__wbEventBridge`，都是客户端内部实现，不是公开 API。客户端升级后字段或结构变化可能导致状态条显示 `—` / 变淡 / 隐藏；需要随版本调整 `collector.mjs` 与 `inject.js`。
- **MCP 共生**：守护进程只在 WorkBuddy 运行时存在；WorkBuddy 未运行时没有采集与推送。它依赖客户端启动时读取用户级 `mcp.json` 并信任条目（信任 hash 与客户端算法一致；客户端升级改了算法时重跑 `setup.mjs` 即可）。
- **冷启动自重启**：当 WorkBuddy 在运行却没有任何可用调试端口时，守护会带 `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` 重启 WorkBuddy 一次（最多尝试数次，带冷却与熔断；可能打断正在进行的界面操作）。不需要时设 `WB_STATBAR_NO_RELAUNCH=1`。
- **WorkBuddy 5.14.2 的 devtools 门控**：5.14.2 起客户端仅在 `isDevToolsEnabled()` 为真（`NODE_ENV === 'development'` 或 dev 开关）时才把 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 转成调试端口（反编译：`isOfficeDevToolsEnabled() && /^\d+$/.test(env)`；打包版默认 `WORKBUDDY_IS_PACKAGED=1`、`NODE_ENV` 未设置 → 被挡）。v3.0.3 的自重启因此同时带 `NODE_ENV=development`；v3.0.4 起 `setup.mjs` 默认安装登录环境项（`--no-env-agent` 可关），让正常从 Dock 启动的 WorkBuddy 直接带上它，不再需要每次冷启动都等自重启；未装环境项时仍会被守护的冷启动自重启带参数重启一次。`NODE_ENV=development` 是客户端 `isDevToolsEnabled()` 自己检查的开关，可能让这次 WorkBuddy 进程的渲染层启用一些开发模式行为。
- **`tok/s` 口径**：会话平均而非实时瞬时；只统计数据已结算的步骤；`completion_tokens` 可能包含服务端回报的隐藏思考 token，因此数值可能高于纯正文速度。
- **子代理统计（v1.0.4 起）**：会增量读取 `<sessionId>/subagents/agent-*.jsonl`，把子代理的 Token 与积分并入 Token / 积分 / 缓存命中率合计；子代理积分取各步 `rawUsage.credit` 求和（子代理不写入 `session_usage` 账本）。轮次、步数、tok/s 仍只统计主会话，与客户端左下角一致。若以后子代理目录或字段变化，子代理部分可能漏计；多 Agent 会话首次计算需解析整个子代理目录（本机 48MB 约 1.4s，之后增量读取）。
- **积分为流式累加**：本轮未结束时数值会持续变化，结算后才定稿。
- **环境变量冲突**：`WORKBUDDY_REMOTE_DEBUGGING_PORT` 只有一个值；和 WorkBuddy RateBar 等使用同一变量的工具互斥，后装者覆盖前者。
- **数据口径边界**：`rounds` 以用户消息条数计；`steps` 按步序号去重；非正常格式的 JSONL 行会被跳过，个别记录缺失时对应指标可能略低，不保证与官方账单的 token 完全一致（积分来自官方账本字段）。文件变更明细上限 60 条、产物明细上限 30 条（计数仍完整）。
- **非官方工具**：不保证长期兼容；使用风险自负。
- **杀软误报 / 拦截**：Windows 上 `setup.mjs` 会改用户环境变量、写 `mcp.json`、清理旧计划任务并结束旧进程，可能被带行为检测的安全软件误判（旧版实测 Kaspersky 曾告警 `PDM:Trojan.Win32.Generic`，文件与任务未被清除）。请先把程序目录加入信任 / 排除项。

## 设计参考与致谢

- 输入框卡片定位思路、`__wbEventBridge` 会话 id 捕获方式、环境变量开启调试端口的做法，参考了 [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar)（MIT）的实践；本项目代码与界面为独立实现，指标口径、共生方式与安装方式不同。
- 「用户级 MCP server + 守护随客户端启停」的形态与概览面板设计参考了 [agy-powertools](https://github.com/whitebr1ck/agy-powertools) 的思路；WorkBuddy 侧的 `mcp.json` / `mcp-approvals.json` 行为来自对本机客户端的实测。
- 指标口径命名（轮次 / 步数 / 会话平均 tok/s / 缓存命中率）参考了 DeepSeek Harness 与 Claude Code 状态栏生态的常见定义。

## License

[MIT](LICENSE) © 2026 wb-statbar contributors
