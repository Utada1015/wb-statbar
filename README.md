# wb-statbar

> 给 WorkBuddy 桌面端输入框工具栏加一枚原生风格紧凑胶囊：**会话总 token · 会话总积分 · 速度**，悬停浮起、点击弹出数据仪表分区面板。  
> 全部来自本机文件的只读采集，不联网、不上传、不修改安装包。

![WorkBuddy 真机效果](assets/live-workbuddy-bar.png?v=3)

> v2.0 起状态条融入工具栏：紧挨原生上下文占用环左侧，32px 高、同款主题变量，只显示 token / 积分 / 速度；数字在前、小环图标在后紧贴原生环（antigravity 风格）；v2.1 起改为数据仪表面板：悬停只做轻量浮起，点击胶囊展开（点外 / ESC 关闭）。

**中文** | [English](README.en.md) · [MIT](LICENSE) · 已验证 WorkBuddy 桌面端 5.12.3（Windows + macOS）

一行真实读数长这样：

```
8.4M tok   8.29 积分   54.0 tok/s ◯
```

> 非官方第三方工具，与腾讯 / WorkBuddy / CodeBuddy 无任何关联。

## 为什么做

WorkBuddy 自带的上下文用量只显示当前窗口占比，看不到「这个会话一共用了多少 token / 积分、跑得多快、缓存命中多少」；会话轨迹要右键翻菜单，第三方工具要么没有官方效果图、要么要改 `app.asar` 或附带一大堆账号管理功能。

wb-statbar 只做一件事：把会话用量无缝放进 WorkBuddy 输入框工具栏，平时只露三项极简读数，点击看全部口径。实现上：

- **只读本地文件**：会话日志 JSONL + `workbuddy.db`，不联网、不上传
- **不碰安装目录**：利用 WorkBuddy 原生支持的 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 环境变量开本机调试端口，CDP 注入渲染脚本
- **零第三方依赖**：只有 Node.js 内置模块；守护进程 + 统计接口 + 注入脚本一共 4 个源文件
- **原生观感**：锚在 `.cr-context-usage-tooltip-trigger` 左侧，32px 高与工具栏按钮齐平，速度用主题绿高亮、其后跟 16×16 圆环箭头小图标紧贴原生环，文字与配色全部使用宿主 CSS 变量，深浅色自动跟随
- **不遮挡原生元素**：紧贴上下文环左侧，与模型选择器、官方提示各安其位；不占聊天区、不改宿主 DOM 结构

## 效果

| WorkBuddy 真机（深色） | 预览页 · 深色 |
|---|---|
| ![真机](assets/live-workbuddy-bar.png?v=3) | ![preview dark](assets/preview-dark.png?v=3) |

预览页浅色：

![preview light](assets/preview-light.png?v=3)

## 指标口径

工具栏胶囊只常驻三项（数值在前、小环图标在后），其余指标都在悬停弹出的分区面板里：

| 显示 | 位置 | 含义 | 数据来源 |
|---|---|---|---|
| `53.2M tok` | 工具栏胶囊 | **会话总 token** = 按请求去重的输入快照 + Σ 输出，**含子代理**。同一请求内多个模型步共享一份逐步增长的上下文快照，只取最终快照一次（输入含缓存命中部分），避免约一个数量级的虚高 | 主会话 JSONL + `<sessionId>/subagents/agent-*.jsonl` |
| `207.36 积分` | 工具栏胶囊 | **会话总积分** = `session_usage.credit_json` 各请求求和 + 同会话子代理 JSONL 的 `rawUsage.credit` 合计。积分流式累加，本轮未结算时数字会继续上涨，结算后才定稿 | `~/.workbuddy/workbuddy.db`（只读打开）+ 子代理 JSONL |
| `xx.x tok/s` | 工具栏胶囊（绿色高亮） | **会话平均输出速度** = 已结算步骤的输出 token 总数 ÷ 这些步骤的生成耗时之和。单步耗时 = 上一条工具结果 / 用户消息结束 → 本步最后一条记录；已剔除工具执行与等待，不是瞬时滑窗速度 | 同上，`rawUsage.completion_tokens` 与记录时间戳 |
| `N 轮 · M 步` | 点击面板 · 会话统计 | **轮次** = 会话里用户消息条数（含进行中的这一轮）；**步数** = 模型调用步数，按 `(conversationRequestId, stepSeq)` 去重（含进行中步骤） | `~/.workbuddy/projects/*/<sessionId>.jsonl` |
| `缓存 97.5%` | 点击面板 | **prompt 缓存命中率** = 按请求去重的 Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens`（主会话 + 子代理合并）；向下取整到 1 位小数（99.96% 显示 99.9%，不四舍五入成 100%） | 主会话 + 子代理 JSONL |
| `上下文 62.2%` | 点击面板 · 顶部进度条 | 当前上下文占用 = `context-usage` 记录的 `contextTokens ÷ contextSize`；分段进度条按官方 `usageByCategory`（Messages / MCP / System tools / 系统提示词 / 技能预设）着色 | 同会话 JSONL 的 `context-usage` 记录 |
| 模型 / 峰值 / 最新速度 / Fresh input | 点击面板 · 会话统计 | 实际模型名、`tpsPeak`、`tpsLatest`、最近一步 `prompt_cache_miss_tokens`；多模型时还有模型分布（按 `providerData.model` 的步数） | 同会话 JSONL |
| 工具调用 / 思考 token | 点击面板 · 会话统计 | **工具调用** = 主会话 `function_call` 次数；**工具耗时** = 按 `callId` 配对 `function_call`→`function_call_result` 的耗时之和（并发调用分别累加，故可能大于墙钟时长）；**思考 token** = `rawUsage.completion_tokens_details.reasoning_tokens` 按 step 去重求和 | 主会话 JSONL |
| 每轮明细 | 点击面板 · 每轮明细 | 按用户消息切轮，最近 5 轮各自的步数 / token / 积分（token 用该轮内 request 去重口径） | 主会话 JSONL |
| 子代理明细 | 点击面板 · 子代理 | 每个子代理一行：`subagent_name` + 任务 `description`（来自主会话 `Agent` / `task` 调用参数）· token · 步数 · 积分 · 缓存率；上方汇总含子代理合计 / 主会话 / 合计 | 主会话 JSONL + 各子代理 `subagents/*.jsonl` |

细节：

- **交互（v2.1）**：悬停胶囊只做轻量浮起（1px 细描边 + 浅底 + 数值微亮）；**点击**胶囊弹出 / 收起面板，点面板外或按 ESC 也关。面板锚在输入框卡片上方（不遮输入区）、右缘与胶囊右缘对齐，不跟鼠标；打开期间数据照常实时刷新。自动适配深浅主题。
- **面板（方案 B · 数据仪表）**：382px 宽、8px 圆角、实底、两列键值网格；分段全部中文：**上下文**（百分比 + 彩色分段进度条 + Messages / MCP / 系统工具 / 系统提示词 / 技能预设 / Free space）、**吞吐与缓存**（最近 14 步速度 + 缓存命中率双曲线 + 均速 / 峰值 / 最新）、**会话统计**（轮次步数、模型、总 token、积分、缓存命中、思考 token、工具调用、模型/耗时等）、**子代理**（仅当有子代理时出现：汇总 + 逐个子代理列表）、**每轮明细**（最近 5 轮）。
- 胶囊里 token / 积分是次要字号与字色，速度用主题绿高亮、后面跟 16×16 圆环箭头图标；会话活跃时图标不透明、闲置半透明。数据超过 12 秒未更新整体变淡；**新建任务 / 首页**（WorkBuddy 的 `main.wb-home-route`）、新会话（0 轮 0 步）或守护断连时自动隐藏，不会把上一个会话的读数带过来。
- 轮次 / 步数 / tok/s 只统计主会话（与客户端左下角显示一致）；**Token / 积分 / 缓存命中率含同会话子代理**（`<projects>/<cwd>/<sessionId>/subagents/*.jsonl`），点击面板可看主会话与子代理拆分以及每个子代理的明细。

## 安装

前置：Windows 10/11 或 macOS + WorkBuddy 桌面端（实测 5.12.3）。Node ≥ 22.5（`node:sqlite` 依赖）；WorkBuddy 自带 Node 22 可直接使用。

```bash
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

### Windows

若 `node` 不在 PATH，可用 WorkBuddy 自带的 Node：

```powershell
$node = (Get-ChildItem "$env:USERPROFILE\.workbuddy\binaries\node\versions" -Directory |
  Sort-Object Name -Descending | Select-Object -First 1).FullName + "\node.exe"
& $node .\setup.mjs
```

Windows 安装脚本会做四件事：

1. 复制程序到 `%USERPROFILE%\.workbuddy\wb-statbar\`
2. 写用户环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0`（WorkBuddy 主进程原生支持，据此带 `--remote-debugging-port=0` 启动）：Chromium 会给**每个实例**随机分配一个调试端口（实测 WorkBuddy / Electron 不会写 `DevToolsActivePort` 文件）。守护扫描本机回环监听端口，读取页面 URL 中的 `accountSnapshot.uid`，与同机各 WorkBuddy profile 账本里的 `sessions.user_id` 匹配，为每个 profile 建独立实例（各自的端口、页面连接与 `collector`）——**同时开多个 WorkBuddy（不同账号 / profile）时，每个窗口都会各自挂上一条状态条，显示各自 profile 的会话数据，互不串台**
3. 注册登录计划任务 `WorkBuddy-StatBar`（任务计划程序托管守护，脱离调用方进程树；另有每 2 分钟一次的自愈触发，守护被 WorkBuddy 更新或误操作结束后会自动拉起）
4. 把 `WorkBuddy-StatBar.vbs` 放入 `shell:startup` 作冗余自启；两个入口同时拉起时靠 9341 健康检查 / `EADDRINUSE` 自动让位

### macOS

macOS 安装脚本会做四件事：

1. 复制程序到 `~/.workbuddy/wb-statbar/`
2. 用 `launchctl setenv` 设置 `WORKBUDDY_REMOTE_DEBUGGING_PORT=9340`（当前登录会话立即生效），并写入 `~/Library/LaunchAgents/com.workbuddy.statbar.env.plist` 保证下次登录自动恢复
3. 追加一行 `export` 到 `~/.zprofile`（仅让终端子进程继承；GUI 应用依靠 launchctl）
4. 写入 `~/Library/LaunchAgents/com.workbuddy.statbar.daemon.plist`（`RunAtLoad` + `KeepAlive`）并加载，守护进程常驻

**然后必须把 WorkBuddy 完全退出（含菜单栏图标）再重新打开**，新进程才会带上调试端口；守护每 1.5 秒自动接管页面并刷新状态条。

> macOS 提示：如果重启后状态条没出现，先用 `node setup.mjs --status` 确认守护与环境变量都已就绪，再用 `node agent.mjs --stats` 确认采集本身正常。状态条依赖你这版 WorkBuddy 读取 `WORKBUDDY_REMOTE_DEBUGGING_PORT`；采集与预览页不依赖该变量。


#### macOS 常驻守护（推荐）

macOS 上 WorkBuddy 官方更新器重启客户端时会丢掉 `--remote-debugging-port`，部分版本的 CDP 端口还会随机分配。用 `supervisor.mjs` 配合 launchd 可以彻底托管这件事——它自动发现真实 CDP 端口，agent 崩溃自动重启，端口漂移自动重连：

```bash
# 1. 写 launchd 配置（把 <HOME> 换成你的家目录，或用 $HOME 展开后写入绝对路径）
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

# 2. 加载（注意 bootout 后要 sleep，紧接着 bootstrap 会撞 I/O error）
launchctl bootout gui/$(id -u)/com.workbuddy.statbar 2>/dev/null; sleep 3
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workbuddy.statbar.plist

# 3. 验证
launchctl print gui/$(id -u)/com.workbuddy.statbar | grep -E 'state =|pid ='
curl -s http://127.0.0.1:9341/health
```

`/path/to/node` 可用 WorkBuddy 自带的 Node（如 `~/.workbuddy/binaries/node/versions/<版本>/bin/node`），`/path/to/wb-statbar` 是本仓库路径。排障看 `~/.workbuddy/wb-statbar/logs/supervisor.log`（若从仓库目录运行则日志在仓库的 `logs/`）。

验证安装状态与卸载：

```bash
node setup.mjs --status      # 环境变量 / 自启项 / 守护 / health
node setup.mjs --uninstall   # 停守护、删自启、移除环境变量（保留程序文件）
```

卸载后同样需要重启一次 WorkBuddy，调试端口才会关闭。

## 重启后没看到？

1. 状态条在**输入框工具栏右侧、原生上下文占用环（圆环图标）的左边**，是一个 32px 高的紧凑胶囊：`8.1M tok  0.00 积分  54.4 tok/s ◯`（数值在前，小环图标在后贴原生环）。三个数值分别是会话总 token、总积分、会话均速；点击可见完整分区面板。
2. 确认 WorkBuddy 是**完全退出**（托盘退出，或任务管理器里没有 `WorkBuddy-app.exe` 进程）再启动的；只关窗口不算。
3. `node setup.mjs --status` 看 `scheduledTask`、`health.ok`、`daemonAlive`；日志在 `%USERPROFILE%\.workbuddy\wb-statbar\logs\agent.log`，正常会看到：

   ```
   [<profile>/.workbuddy] 发现调试端口 54321（uid=xxxxxxxx…）
   [<profile>/.workbuddy] 已接管页面 WorkBuddy
   ```

   （macOS 与固定端口模式会显示 `调试端口 9340 已就绪`。）

4. **同时开着多个 WorkBuddy 实例**：Windows 新版（v1.0.3 起）每个 profile 各有随机调试端口，守护按 profile 分别接管、分别采数，每个窗口都会显示各自的（日志里会看到 `profiles=2` 与 `[<profile>/.workbuddy]` 前缀）。升级后：先用新版 `setup.mjs` 把计划任务参数与旧环境变量 9340 更新为 `0`，然后**真正重启 Windows 或注销重新登录**（只重开 WorkBuddy 不够，Explorer 仍会带着旧值 `9340` 启动它们），再打开各 WorkBuddy。若还有其它位置的 profile，可用 `--extra-homes "<路径1>;<路径2>"` 或环境变量 `WB_STATBAR_EXTRA_HOMES` 追加。

5. 若曾安装其它使用 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 的工具（例如 WorkBuddy RateBar），该变量是全局单值，需要二选一（RateBar 需要固定端口，本项目 Windows 用 `0`）。

## 本地预览页

不安装也能看效果：用 Chrome / Edge 打开 [`preview.html`](preview.html)。

- 直接加载真实的 `inject.js` 渲染，不是另画的示意图
- 右上角可切换**深色 / 浅色**，以及四种场景：**快照 / 实时模拟 / 新会话 / 断连**
- 数据为虚构演示值，不读取任何本机会话

## 工作原理

```
~/.workbuddy/projects/*/<sessionId>.jsonl ─┐
                                           ├─▶ collector.mjs（只读、增量）
~/.workbuddy/workbuddy.db ─────────────────┘          │
                                                      ▼
                                        agent.mjs（守护进程）
                                        · 127.0.0.1:9341 /health /api/stats
                                        · 每实例随机端口（Windows：扫描回环端口 + 账号 uid 匹配 profile；macOS：supervisor 自动扫描） CDP 注入 + 每 1.5s 推送
                                                      │
                                                      ▼
WorkBuddy 渲染进程  ◀── inject.js（fixed 定位工具栏上下文环旁、渲染胶囊与详情面板）
```

| 文件 | 职责 |
|---|---|
| `collector.mjs` | 增量解析会话 JSONL；只读查询 `workbuddy.db`；计算全部指标与上下文分项 / 速度曲线 |
| `agent.mjs` | 守护进程：等待/自动发现本实例调试端口、CDP 接管页面、注入与推送、本机统计接口、`--stats` / `--eval` / `--once` |
| `inject.js` | 注入渲染进程：以当前视图 DOM 确定会话 id（事件桥仅作兜底，过滤其他会话的广播）、锚在原生上下文环左侧渲染 32px 胶囊、antigravity 风格详情面板、隐藏/变淡状态 |
| `setup.mjs` | 安装 / 卸载 / 状态：复制、写环境变量、注册计划任务（Win）/ LaunchAgent（macOS）、启停守护 |
| `guard.vbs` | Windows 开机自启模板（安装时写入绝对路径，纯 ASCII） |
| `preview.html` | 高保真演示页（真实 `inject.js` + 虚构数据） |
| `docs/architecture.md` | 数据口径、数据结构、注入与持久化设计的详细说明 |

调试命令：

```powershell
node agent.mjs --stats                                   # 打印当前会话指标 JSON（不依赖 CDP）
node agent.mjs --stats --session <sessionId>             # 指定会话
node agent.mjs --eval "JSON.stringify(window.__wbStatbar.state)"   # 在 WorkBuddy 页面里查状态条状态
node agent.mjs --once                                    # 只注入并推一次
node agent.mjs --daemon --verbose                        # 前台常驻 + 详细日志
```

## 隐私与安全

- **只读**：仅读取 `~/.workbuddy/projects/*/<sessionId>.jsonl` 与 `~/.workbuddy/workbuddy.db`（`mode=ro` / `readOnly: true`）；不写任何会话或数据库文件。
- **不联网**：采集、守护、注入脚本均不发起外部网络请求；统计接口只监听 `127.0.0.1:9341`。
- **会修改的东西**（全部可在 `--uninstall` 时移除）：
  - 用户环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT`（Windows 为 `0` 随机端口；macOS 为 `9340`）
  - 计划任务 `WorkBuddy-StatBar`（`AtLogOn`，执行 WorkBuddy 自带 Node 运行 `agent.mjs --daemon`）
  - `shell:startup\WorkBuddy-StatBar.vbs`
  - `%USERPROFILE%\.workbuddy\wb-statbar\`（程序与日志）
- **调试端口**：`--remote-debugging-port` 绑定 `127.0.0.1`（Windows 每个实例随机端口，macOS 9340），但本机任意进程都能通过 CDP 连接并控制对应 WorkBuddy 客户端（CDP 固有属性）。介意的话不要安装或卸载后重启。

## 已知限制与风险

- **Windows + macOS 验证**（Windows：WorkBuddy 5.13.2；macOS：5.12.3）；Linux 未测试。
- **依赖内部数据格式**：会话 JSONL 的 `providerData.rawUsage / stepSeq / conversationRequestId`、`workbuddy.db` 的 `session_usage.credit_json`、注入依赖的 DOM 类名与属性（`.cr-input-container`、`.conversation-input[data-conversation-input-id]`、`.cr-document[data-root-id]`、`.wb-home-route`）以及兜底用的 `__wbEventBridge`，都是客户端内部实现，不是公开 API。客户端升级后字段或结构变化可能导致状态条显示 `—` / 变淡 / 隐藏；需要随版本调整 `collector.mjs` 与 `inject.js`。
- **`tok/s` 口径**：会话平均而非实时瞬时；只统计数据已结算的步骤；`completion_tokens` 可能包含服务端回报的隐藏思考 token，因此数值可能高于纯正文速度。
- **子代理统计（v1.0.4 起）**：会增量读取 `<sessionId>/subagents/agent-*.jsonl`，把子代理的 Token 与积分并入状态条的 Token / 积分 / 缓存命中率合计；子代理积分取各步 `rawUsage.credit` 求和（子代理不写入 `session_usage` 账本）。轮次、步数、tok/s 仍只统计主会话，与客户端左下角一致。若以后子代理目录或字段变化，子代理部分可能漏计；多 Agent 会话首次计算需解析整个子代理目录（本机 48MB 约 1.4s，之后增量读取）。
- **积分为流式累加**：本轮未结束时数值会持续变化，结算后才定稿。
- **环境变量冲突**：`WORKBUDDY_REMOTE_DEBUGGING_PORT` 只有一个值；和 WorkBuddy RateBar 等使用同一变量的工具互斥，后装者覆盖前者（RateBar 默认 9339，本项目 Windows 为 `0` 随机端口 / macOS 9340）。
- **数据口径边界**：`rounds` 以用户消息条数计；`steps` 按步序号去重；非正常格式的 JSONL 行会被跳过，个别记录缺失时对应指标可能略低，不保证与官方账单的 token 完全一致（积分来自官方账本字段）。
- **非官方工具**：不保证长期兼容；使用风险自负。
- **杀软误报 / 拦截**：Windows 上 `setup.mjs` 会写用户环境变量、注册登录计划任务并结束旧进程，可能被带行为检测的安全软件误判（实测 Kaspersky Endpoint Security 弹出 `PDM:Trojan.Win32.Generic` 启发式告警，文件与任务未被清除）。请先把程序目录加入信任 / 排除项；若计划任务被拦截，守护不会自启，可改为前台运行 `node agent.mjs --daemon --port 0`。

## 设计参考与致谢

- 输入框卡片定位思路、`__wbEventBridge` 会话 id 捕获方式、环境变量开启调试端口的做法，参考了 [baochaofan0404/workbuddy-ratebar](https://github.com/baochaofan0404/workbuddy-ratebar)（MIT）的实践；本项目代码与界面为独立实现，指标口径、守护与安装方式不同。
- 指标口径命名（轮次 / 步数 / 会话平均 tok/s / 缓存命中率）参考了 DeepSeek Harness 与 Claude Code 状态栏生态的常见定义。

## License

[MIT](LICENSE) © 2026 wb-statbar contributors
