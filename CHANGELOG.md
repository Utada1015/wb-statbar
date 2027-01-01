# Changelog

所有值得记录的变更都写在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [3.0.4] - 2027-01-01

登录环境项：让正常从 Dock 启动的 WorkBuddy 在 5.14.2 上直接带调试端口，不必每次冷启动都等一次自重启（会闪退重开、可能要重新登录）。

### 背景

- 5.14.2 的 `isDevToolsEnabled()` 只剩 `NODE_ENV === 'development'` 一条路（另一分支 `isDevEnvSwitchBuildEnabled()` 被编译成恒 `false`；`!isPackagedRuntime() && perfProfiling` 在 `WORKBUDDY_IS_PACKAGED=1` 的打包版也走不通）。`launchctl setenv` 不跨重启，所以正常冷启动仍会被门控挡掉、靠 30 秒后的自重启兜底。

### 新增

- `setup.mjs` 默认安装**登录环境项**：
  - macOS：写 `~/Library/LaunchAgents/com.wbstatbar.env.plist`（label `com.wbstatbar.env`，不与旧版 `com.workbuddy.statbar*` 清理规则冲突；`RunAtLoad` 执行 `/bin/sh -c "/bin/launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT 0; /bin/launchctl setenv NODE_ENV development"`），安装时 `bootstrap` 并立即对当前 GUI 会话 `setenv NODE_ENV=development`；
  - Windows：写用户环境变量 `NODE_ENV=development`（原值不是 `development` 则跳过不覆盖），安装目录写 `.dev-env-set` 标记；
  - `--no-env-agent` 跳过该步骤（继续靠冷启动自重启兜底）；
  - `--uninstall` 清理：macOS `bootout` + 删 plist + `launchctl unsetenv NODE_ENV`；Windows 仅当 `.dev-env-set` 标记存在时清除该用户变量；
  - `--status` 增加 `envAgent` 字段（macOS `{file, exists, loaded}`；Windows `{nodeEnvUser, marker}`）。
- 副作用说明：`NODE_ENV=development` 是用户级全局变量，之后从 Dock / 登录启动的其它 Electron / Node GUI 应用也会继承；不想接受就 `--no-env-agent`。README（中 / 英）与 `docs/architecture.md` 已写明。
- 版本号同步到 `3.0.4`（`package.json` / `collector.mjs` / `inject.js`）。

### 验证

- 临时 HOME + `WB_STATBAR_TEST=1`：`node setup.mjs` 生成 `~/Library/LaunchAgents/com.wbstatbar.env.plist`（两条 `launchctl setenv` + `RunAtLoad`）；`--status` 的 `envAgent.exists=true`；`--uninstall` 删除 plist 并 unset；`--no-env-agent` 不生成 plist。
- 本机为 macOS + WorkBuddy 5.13.2；5.14.2 门控逻辑来自替代电脑的反编译，未在本机 5.14.2 实机复验。

## [3.0.3] - 2027-01-01

兼容 WorkBuddy 5.14.2：该版本给 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 加了 devtools 门控，只带端口环境变量不再生效。

### 修复

- 反编译 5.14.2 `app.asar`：`if (isOfficeDevToolsEnabled() && /^\d+$/.test(env)) → 追加 remote-debugging-port`，其中 `isOfficeDevToolsEnabled() = isDevToolsEnabled() || (!isPackagedRuntime() && perfProfiling)`、`isDevToolsEnabled() = (NODE_ENV === 'development') || dev 开关`。打包版运行在 `WORKBUDDY_IS_PACKAGED=1`、`NODE_ENV` 未设置的状态下，条件为 false —— 即使 Agent 把 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 传进环境也不会开 CDP（5.13.2 没有这层门控）。
- `agent.mjs` 冷启动自重启（macOS / Windows）的环境变量改为两条：`WORKBUDDY_REMOTE_DEBUGGING_PORT=0` + `NODE_ENV=development`（新增 `RELAUNCH_ENVS` 常量；macOS `open -na App --env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development`，Windows `$env:WORKBUDDY_REMOTE_DEBUGGING_PORT='0'; $env:NODE_ENV='development'; Start-Process ...`）；dry-run 日志同步显示两条 env。
- `setup.mjs` 安装提示补充 5.14.2+ 需要 `NODE_ENV=development`；README（中 / 英）与 `docs/architecture.md` 补充该门控说明。
- 版本号同步到 `3.0.3`（`package.json` / `collector.mjs` / `inject.js`）。

### 注意

- 正常从 Dock 启动的 WorkBuddy 仍不带 `NODE_ENV=development`，会被 5.14.2 门控挡掉；守护发现「客户端在跑但无调试端口」后会在约 30 秒观察期后自动带两条 env 重启客户端一次（会闪退重开，属正常流程）。
- `NODE_ENV=development` 是客户端 `isDevToolsEnabled()` 自己检查的开关，可能让这次 WorkBuddy 进程的渲染层开启一些开发模式行为；它只作用于 wb-statbar 拉起的那次进程。

### 验证

- macOS 干跑（`WB_STATBAR_RELAUNCH_DRY=1 node agent.mjs --relaunch-helper ...`）：日志显示 `干跑：将执行 osascript quit com.tencent.workbuddy.mac → 等退出 → open -na /Applications/WorkBuddy.app --env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development`。
- 5.14.2 门控逻辑来自替代电脑上的反编译结论，本机为 5.13.2，未在 5.14.2 实机复验。

## [3.0.2] - 2027-01-01

Windows 冷启动自重启分支同类修复：退出判定只认 Electron 主进程，不再被同名子进程拖住。

### 修复（Windows）

- **退出判定只认主进程**：`helperWin` 与 `detectClient` 原先用 `tasklist /FI "IMAGENAME eq WorkBuddy.exe"` 判定客户端是否在跑。Electron 的 renderer / gpu-process / utility / crashpad 等子进程与主进程**同名同镜像**（命令行带 `--type=...`），和 macOS 的 `"<appPath>/"` 前缀 pgrep 是同一类问题：主进程退出后残留子进程会让「全部退出」永远等不到，最终超时放弃 `Start-Process` 带 env 重开。
- 新增 `winMainPids(exeName)`：PowerShell `Get-CimInstance Win32_Process -Filter "Name='WorkBuddy.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' }` 只取主进程 PID；PowerShell 异常时返回 `null`，调用方退回 `winTasklistPids`。
- `helperWin` 改用主进程 PID：`taskkill /PID <主进程>` 优雅关闭（WM_CLOSE，不再 `/IM` 误伤全部同名进程）→ 等 6s → 仍不退则 `taskkill /PID <主进程> /T /F` → 等 5s；`detectClient` 的 win32 分支也改为按主进程判定 `running`。
- 版本号同步到 `3.0.2`（`package.json` / `collector.mjs` / `inject.js`）。

### 验证

- `node --check agent.mjs` 通过；生成的 PowerShell 查询语句在本机人工核对（`Name='WorkBuddy.exe'` 过滤 + `--type=` 排除子进程）。
- 本机为 macOS，Windows 分支未在 Windows 真机上跑过（此前 v3 的 MCP 安装流程同样未实机复测）；macOS 侧 v3.0.1 的 bundle 判定不受影响。

## [3.0.1] - 2027-01-01

修复 macOS 冷启动自重启的退出判定：之前会被常驻扩展/Helper 进程误导，导致 WorkBuddy 被强杀后不再带调试端口重开。

### 修复

- **退出判定只认主应用 bundle**：`helperMac` 与 `detectClient` 原先用 `pgrep -f "<appPath>/"` 兜底，会命中 `WorkBuddy.app/Contents/PlugIns/...` 的 FinderSync 扩展、Helper、sandbox-center 等常驻进程（主程序可执行文件实际叫 `Contents/MacOS/Electron`，按进程名也查不到），于是永远认为「WorkBuddy 还没退出」→ 等满超时后 SIGKILL 主进程，随后判定失败放弃，`open -na ... --env WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 从未执行。现在用 `NSRunningApplication.runningApplicationsWithBundleIdentifier`（`macMainPids`，本机实测约 0.05–0.2s）只取主 App 的 PID；仅当读不到 bundle id 时才退回 `<app>/Contents/MacOS/` 主可执行目录匹配。
- **退出等待时长调整**：优雅退出 15s → 6s，SIGTERM 后 4s → 3s，SIGKILL 后 3s → 5s。整体仍覆盖 quit → TERM → KILL 三段，但不再在误判上空等 22 秒。
- 背景：替代电脑上安装时 `launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 被系统拒绝（`Not privileged to set domain environment`，在非 GUI 会话执行 setup 时会出现），WorkBuddy 重启后没带调试端口，此时唯一的自愈路径就是冷启动自重启；上面的误判让这条路径失效。`setup.mjs` 此时仍会写 `~/.zprofile`，并提示「自重启时会用 open --env 带上」。
- 版本号同步到 `3.0.1`（`package.json` / `collector.mjs` / `inject.js`）。

### 验证

- macOS + WorkBuddy 5.13.2：`WB_STATBAR_RELAUNCH_DRY=1 node agent.mjs --relaunch-helper --wb-home ~/.workbuddy --state-file /tmp/...` 干跑输出 `目标 /Applications/WorkBuddy.app（bundle=com.tencent.workbuddy.mac）running=true` 与 `干跑：将执行 osascript quit com.tencent.workbuddy.mac → 等退出 → open -na /Applications/WorkBuddy.app --env WORKBUDDY_REMOTE_DEBUGGING_PORT=0`；`pgrep -f "/Applications/WorkBuddy.app/"` 在本机命中 11 个非主进程（Helper / sandbox-center / node fork 等），现逻辑不再使用该模式。

## [3.0.0] - 2026-12-31

v3.0：与 WorkBuddy 共生（用户级 MCP server 拉起，不再依赖 launchd / 计划任务）+ 数据仪表面板重做（统计 / 概览双页签）+ 概览页（任务进度 / 工具调用分布 / 文件变更 / 产物）。

### 共存方式（A 方案）

- `setup.mjs` 把 wb-statbar 注册为 WorkBuddy 用户级 MCP server：写入 `<wb-home>/mcp.json` 的 `mcpServers['wb-statbar']`（`node agent.mjs --mcp --wb-home <home>`），并在 `<wb-home>/mcp-approvals.json` 写入对应的信任条目（信任 hash 与客户端 `computeTrustConfigHash` 一致，已用本机既有 MCP 记录复算验证）；`~/.workbuddy` 与 `~/.workbuddy-ai` 同时存在的都写。
- `agent.mjs --mcp`：WorkBuddy 启动时拉起、退出时（stdin 关闭）随之结束；stdio 只应答 MCP `initialize` / `ping` / `tools/list`（空工具），指标仍走本机 `127.0.0.1:9341`。9341 被旧实例占用时降级为纯 MCP 应答并每 15s 重试接管，不让 WorkBuddy 的 MCP 会话失败。
- 冷启动自重启：WorkBuddy 在跑但没有调试端口（被官方更新器重启丢了 env 等）时，守护按冷却 / 限流 / 熔断策略带 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 重启 WorkBuddy 一次；`WB_STATBAR_NO_RELAUNCH=1` 可关。
- 安装 / 卸载会清理旧版自启残留（macOS LaunchAgents、Windows 计划任务与启动脚本、旧环境变量），不再注册 launchd / 计划任务；`supervisor.mjs` 不再是必需组件。
- `setup.mjs --status` 输出改为 MCP 条目 / 信任状态 / relaunch 状态 / 旧自启残留。

### 概览页（方案 A）

- 面板顶栏新增「统计 | 概览」页签。概览页四张卡：**任务进度**（TaskCreate / TaskUpdate 重建的进度条 + 列表，默认 10 条可展开）、**工具调用分布**（按名字的次数 chips，top 8）、**文件变更**（`turnFileChanges` 按路径去重，A/M/D 标记 + basename，默认 6 条可展开，明细上限 60）、**产物**（`artifact-index` 的名称 / 类型 / 大小，默认 6 条可展开，明细上限 30）。
- 概览与统计**分工不重复**：token / 积分 / 缓存 / 均速 / 模型、子代理明细只在统计页；工具的总次数 / 总用时在统计页，概览只给分布。
- 长列表默认折叠，点「展开其余 N 个文件 / 项 / 个」可展开全部，展开后按钮变「收起」；展开**不撑高面板**（统一高度按两页折叠态计算），超出部分在面板内滚动；切页签或关闭面板自动复位展开状态。数据 1.5s 刷新时保持展开。
- collector 新增输出 `todos`、`fileChanges`（`{total, add, modify, delete, files}`）、`artifacts`（`[{name, contentType, mimeType, size}]`）与 `artifactCount`。

### 统计页

- 上下文分项、吞吐与缓存双曲线、会话统计、子代理（仅存在时，含主会话拆分与逐项明细）、每轮明细。
- 有子代理时「会话统计」的合计标签写明「总 token（含子代理）」「总积分（含子代理）」，并移除子代理块里重复的「合计（含子代理）」行。
- 每个板块标题前加 12×12 线性小符号（上下文=同心环、吞吐与缓存=脉冲线、会话统计=柱状图、子代理=分支节点、每轮明细=列表、任务进度=勾选框、工具调用分布=终端提示符、文件变更=文档折角、产物=立方体）。

### 交互与面板

- 面板宽 440px（两页同宽），高 = 两页**默认折叠**内容所需高度的较大者（封顶可用空间），切换页签不跳宽 / 不跳高 / 不跳位；底边始终贴在胶囊上方 8px；高度变化（数据增长）有 0.16s 过渡。
- 面板改锚在**胶囊正上方**（不再按输入框卡片顶边定位），右缘与胶囊右缘对齐。
- 面板顶部不会压进窗口标题栏（`.workbuddy-topbar`，`-webkit-app-region: drag`）——此前内容长时把页签按钮送到拖拽区里，鼠标点不动；同时 `.wbsb` 与 `.wbsb-tip` 加 `-webkit-app-region: no-drag` 双保险。
- 页签头改成 sticky 吸顶：面板内部滚动时页签始终可点；切页签回到顶部（并修正 Chromium 滚动锚定在 `innerHTML` 重写后把面板带到底部的问题）。
- 胶囊 hover / 激活态改为药丸形浮起（999px 圆角、白玻底、柔光阴影、上浮 1px）；窄栏 / 右侧面板打开时按 compact → mini → tight 依次降级，不再挤到左侧按钮。
- 子代理明细、每轮明细等沿用原采集口径；`tooltip` 文本与 `aria-label` 同步更新。

### 修复

- 长会话统计页高度顶到屏幕顶部时「概览」页签点不动（拖拽区吞鼠标事件）。
- 概览页数据少时与统计页高度不一致、切换割裂。
- 概览页展开长列表后撑高面板（现为固定高度内滚动）。
- 面板重写 `innerHTML` 后滚动位置被滚动锚定带到底部。
- `contextPercent` 为字符串时 `toFixed` 报错的防御（`Number()` + `isFinite`）。

### 验证

- macOS（arm64）+ WorkBuddy 5.13.2 真机：胶囊、统计页、概览页、双页签切换、长列表展开 / 收起、短会话（9 轮 103 步）与长会话（66 轮 800+ 步）两页同宽 440px 同高、展开不改变高度只在面板内滚动、底边恒在胶囊上方 8px。离屏 `measureHeight` 只在折叠态内容上计算，`refreshTip` 用 try/finally 恢复展开状态。
- 无头 Chrome（1262×900）加载 `preview.html`：v3.0.0 注入无控制台错误，深 / 浅主题面板各截一张（`assets/preview-dark.png`、`assets/preview-light.png`）。

## [2.1.0] - 2026-12-31

交互与面板重做：从「悬停出 antigravity 卡片」升级为「hover 浮起胶囊 + 点击开数据仪表面板」，并新增五类数据。

### 交互

- 悬停胶囊只做轻量浮起（1px 描边 + 浅底 + 数值微亮），不再 hover 出面板。
- **点击胶囊**切换面板开/关；点面板外或按 ESC 关闭；面板打开时胶囊保持激活态。
- 面板锚在输入框卡片上方（不遮输入区），右缘对齐胶囊右缘，不跟随鼠标；打开期间数据实时刷新。

### 面板（方案 B · 数据仪表）

- 382px 宽、8px 圆角、实底、两列键值网格；段标题全部中文：上下文 / 吞吐与缓存 / 会话统计 / 子代理 / 每轮明细。
- 胶囊主次拉开：速度 13px 主题绿，token / 积分 11.5px 次要。

### 新增采集

- 工具调用次数与工具耗时（按 `callId` 配对 `function_call` → `function_call_result`）。
- 思考 token（`rawUsage.completion_tokens_details.reasoning_tokens`）。
- 模型分布（`providerData.model` 各模型步数）。
- 每轮明细（最近 5 轮：步数 / token / 积分）。
- 子代理逐项明细（`subagent_name` + `description` + 步数 / token / 积分 / 缓存率），与汇总一致；无子代理时该分区不出现。

## [2.0.1] - 2026-12-29

胶囊布局与观感向 antigravity 风格靠拢。

### 变更

- 读数顺序改为 `会话总 token · 会话总积分 · 速度`；速度移到最右侧、紧邻原生上下文占用环左侧。
- 图标改到数值右侧：速度后跟 16×16 圆环箭头小图标（`wbsb__icon`），活跃时绿色高亮、闲置时半透明；移除原先的左侧进度环（上下文占用由原生环本身体现，不再重复画一份）。
- 去掉分隔点与胶囊底色/边框，字号与间距向工具栏原生按钮对齐；token / 积分保持次要字色，速度用主题绿高亮。

### 验证

- macOS（arm64）+ WorkBuddy 5.13.2 真机：胶囊贴原生环 8px、32px 高，文本顺序与图标位置正确；悬停详情面板（3 分区 17 项 + 双曲线）正常。

## [2.0.0] - 2026-12-29

v2.0：状态条融入 WorkBuddy 原生工具栏，详情面板升级为 antigravity 风格分区统计。

### 变更

- **紧凑原生胶囊**：输入框上只保留 `速度 · token · 积分` 三项极简读数，锚在原生上下文占用环（`.cr-context-usage-tooltip-trigger`）左侧，32px 高与工具栏按钮齐平；16×16 环形图标用宿主 `--cr-ring-*` 变量反映上下文占用，移除原先卡片下沿的左右分组文字与贴底特判。
- **antigravity 风格详情面板**：改为「上下文」（百分比 + 彩色分段进度条 + Messages / MCP / System tools / 系统提示词 / 技能预设 / Free space 分项）、「Throughput & cache」（最近 14 步速度/缓存双曲线）、「Session statistics」（Turns/steps、实际模型、总 token、均速/峰值/最新速度、缓存命中、积分、模型耗时、Fresh input）及「子代理」分区；不再用彩色标签行平铺。
- 预览页工具栏补齐原生上下文环模拟，展示 v2.0 胶囊与面板。

### 验证

- macOS（arm64）+ WorkBuddy 5.13.2：胶囊精确落在上下文环左侧 8px、32px 高齐平，三项读数与环形进度取自真实会话；悬停面板 3 分区 17 项键值 + 双曲线渲染正常。
- 无头 Chrome 预览页深浅主题均通过；零第三方依赖、只读、不联网保持不变。

## [1.0.5] - 2026-12-28

借鉴 agy-powertools 的上下文与吞吐信息设计，丰富详情浮层卡片（状态条本体不变）。

### 改进

- **上下文占用分段条**：`collector.mjs` 读取客户端 `context-usage` 记录的 `usageByCategory`（`systemPrompt / conversation / tools / mcp / skills`），在详情卡片顶部渲染彩色分段进度条与百分比、分项图例；对应 `contextBreakdown` / `contextPercent` 字段。
- **吞吐 & 缓存双曲线**：按最近 14 个模型步的逐步速度与缓存命中率绘制双曲线（纯 SVG，零第三方依赖），附区间均速；对应 `series` 字段。
- **速度 / Token / 模型补充**：新增 `tpsPeak`（峰值速度）、`tpsLatest`（最新速度）、`freshInput`（最近一步非缓存输入）、`model`（实际模型名），在详情行与 `aria-label` 中展示。
- 预览页 `preview.html` 的虚构快照同步补齐示例字段。

### 验证

- macOS（arm64）+ WorkBuddy 5.13.2：真实会话上下文 48.7% / 467.9k÷960k、5 项官方分项、14 步双曲线、峰值 261.6 tok/s、模型 `hy4.1-flash-free` 全部渲染正常；无头 Chrome 深浅主题均通过；无分项/曲线数据时优雅降级省略对应区块。
- 状态条本体、零依赖、只读、本机贴底与隐藏提示个性化均不受影响。

## [1.0.4] - 2026-12-23

三个改动合并发布：状态条详情浮层卡片、子代理 Token 与积分并入合计、会话绑定以当前视图 DOM 为准。

### 改进

- **自定义详情浮层**：悬停状态条不再用浏览器原生 `title`，改为 `#wb-statbar-tip.wbsb-tip` 浮层卡片——每行彩色标签（轮次 / 速度 / Token / 积分 / 缓存，含子代理时追加 子代理 / 主会话）+ 13px/600 数值 + 11.5px 次级口径说明，行间留白与分隔线；水平居中于鼠标并夹在视口内，位于状态条上方 10px（上方放不下则下方），`mousemove` 跟随、`mouseleave` 收起；自动适配深浅主题，`aria-label` 保留完整纯文本口径、`role="tooltip"` 同步 `aria-hidden`。

### 修复

- **子代理 Token 与积分并入会话合计**：WorkBuddy 把子代理 / 团队成员会话写在 `<projects>/<cwd>/<sessionId>/subagents/agent-*.jsonl`，主会话 JSONL 与 `session_usage.credit_json` 都不包含它们的消耗。`collector.mjs` 增量读取这些文件：子代理 `rawUsage.credit` 按 `(conversationRequestId, stepSeq)` 去重求和后加到主会话积分；子代理 Token 按请求去重并入 `totalTokens / inputTokens / outputTokens / cachedTokens`，缓存率按合并后的命中 ÷ 输入计算。轮次、步数、tok/s 仍只统计主会话。`computeStats()` 新增 `mainTokens / mainCredits / subagentCount / subagentSteps / subagentTokens / subagentCredits` 等字段。
- **会话绑定以当前视图 DOM 为准**：`__wbEventBridge` 是全量广播，后台并行会话也会持续发事件，导致状态条会话 id 抖动、串到别的会话。现改为从当前对话视图 DOM 读取会话 id（`.conversation-input[data-conversation-input-id]` → `.cr-document[data-root-id]` → 侧边栏选中项），事件桥降级为兜底；`update(stats)` 校验 `stats.sessionId` 与当前视图会话一致；`agent.mjs` 在无有效会话 id 时统一推送 `{ ok:false, reason:'new_conversation' | 'session_unknown' }`，不再回退「最近活跃会话」。

### 验证

- Windows 5.13.2 真机：浮层 5 行 / 子代理会话 7 行正常；含 15 个子代理会话合计 1,501.45 积分 / 18.5M tok；两会话切换读数不再抖动。
- macOS（arm64）：5 脚本语法全过、零依赖；v1.0.6 三个 DOM 选择器均存在且指向同一会话 id；无子代理时采集口径与 v1.0.3 完全一致（回归通过）；无头 Chrome 深浅主题浮层渲染、定位、aria 全通过；浮层定位读 `root.getBoundingClientRect()`，与本机贴底特判兼容。

## [1.0.3] - 2026-12-19

三个改动合并发布：多 WorkBuddy 实例各自显示、状态条避让官方提示、新建会话不串旧数据。

### 新增

- **多实例 / 多 profile（Windows）**：环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 让每个 WorkBuddy 实例各拿一个随机调试端口；守护扫描本机回环监听端口，读取 CDP 页面 URL 的 `accountSnapshot.uid`，与各 profile 账本 `sessions.user_id` 匹配，为每个 profile 建立独立实例（各自的 `collector`、端口、页面连接、推送），互不串台。`/health` 新增 `profiles` 与 `instances[]`；可用 `--extra-homes` / `WB_STATBAR_EXTRA_HOMES` 追加 profile。固定端口模式（macOS / 旧参数）行为不变。

### 变更

- **下沿左右分组布局**：卡片宽度 ≥ 640px 时状态条与输入框卡片下沿同宽，左组（轮次步数 · tok/s）贴左缘、右组（token · 积分 · 缓存）贴右缘，中间留给官方居中的「内容由 AI 生成，请核实重要信息」，互不遮挡；不隐藏官方提示、不挪到输入框上方。窄卡片 < 640px 退回右下角单行（`.wbsb--solo`）。预览页与三张截图更新。

### 修复

- **新建会话串旧数据**：新建任务 / 首页（`main.wb-home-route`）不再沿用上一个会话的 id、也不回退到「最近活跃会话」；状态条自动隐藏，进入具体会话后才显示。`inject.js` 新增 `isHome()`，`agent.mjs` 在 home 且无会话 id 时推送 `{ ok:false, reason:'new_conversation' }`。
- **守护自愈**：Windows 计划任务 `WorkBuddy-StatBar` 增加每 2 分钟重复触发器，守护被 WorkBuddy 更新或误操作结束后自动拉起；已有实例时新进程探测 `/health` 后自行退出。
- 已适配 WorkBuddy 桌面端 5.13.2。

### 验证

- Windows 真机双实例（两个账号 / profile）：两窗口各自显示自己 profile 的读数，`/health` 返回 `profiles: 2`；1920×1152 布局实测左右组与官方提示间距 221px / 155px 无重叠；新建任务页状态条隐藏、返回会话后恢复。
- macOS：语法全检、真实会话采集口径（沿用 v1.0.2 的按请求去重）、预览页渲染、home 检测判定均通过。

## [1.0.2] - 2026-12-16

修复会话总 token 与缓存命中率的统计口径（此前虚高约一个数量级）。

### 修复

- **token 总量按请求去重**：同一 `conversationRequestId` 内多个模型步共享一份逐步增长的上下文快照，原实现逐步累加 `prompt_tokens` 导致重复计数（实测 39.3M vs WorkBuddy 原生 4M）。现改为每个请求只取最大输入快照一次、输出逐 step 累加，实测降到 4.8M，与官方口径一致。
- **缓存命中率同步按去重口径计算**：从虚高的 95.6% 修正为 92.01%。
- `tok/s` 保持逐步口径不变（速度与总量口径相互独立）。
- 更新中英文 README 与架构文档的指标口径说明。

## [1.0.1] - 2026-12-16

macOS 实战加固：新增自动发现 CDP 端口的常驻 supervisor，扛住客户端重启与端口漂移。

### 新增

- **`supervisor.mjs`（macOS 常驻守护）**：自动扫描本机监听端口、认 WorkBuddy 的 `app.asar` 页面锁定真实 CDP 端口（不写死 9340/9222），拉起 `agent.mjs`；端口变化或 agent 崩溃时自动重启。以 `/health` 接口判活，规避 detached 子进程 `exitCode` 在外部 kill 后失准的问题。供 launchd 直接托管（node 跑 .mjs，无 shell 依赖）。

### 变更

- **macOS 安装说明**：从「写死端口 + LaunchAgent」升级为「supervisor 自动发现端口 + LaunchAgent」，应对 WorkBuddy 官方更新器重启丢 `--remote-debugging-port`、以及部分版本 CDP 端口随机分配的情况。
- 文档补充 macOS 真机验证与排障命令。

### 验证

- macOS 27.3（arm64）+ WorkBuddy 5.12.3：launchd 托管 supervisor 登录自启；实测 `kill -9` agent 后 4 秒内自动拉起新进程；CDP 端口漂移后自动重连；状态条持续可见、每 1.5 秒刷新。

## [1.0.0] - 2026-12-16

首个公开版本。

### 新增

- **输入框下沿状态条**：贴着 WorkBuddy 输入框卡片下沿右侧显示一行 13px 小字，共五项指标：
  - 轮次 · 步数（用户消息条数；模型调用步数，按 `(conversationRequestId, stepSeq)` 去重，含进行中步骤）
  - 会话平均 `tok/s`（已结算步骤输出 token ÷ 生成耗时，剔除工具执行与等待）
  - 会话总 `tok`（Σ prompt + Σ completion，逐模型步累加）
  - 会话总积分（`workbuddy.db` 的 `session_usage.credit_json` 求和）
  - prompt 缓存命中率（Σ `prompt_cache_hit_tokens` ÷ Σ `prompt_tokens`，向下取整到 1 位小数）
- **只读采集** `collector.mjs`：增量解析会话 JSONL + 只读查询 `workbuddy.db`（`node:sqlite`），不联网、不上传、不写会话文件。
- **本地守护** `agent.mjs`：`127.0.0.1:9341` 统计接口（`/health`、`/api/stats`）+ CDP 注入与 1.5s 推送；`inject.js` 热更新；单实例判重（健康检查 + `EADDRINUSE` 自动退出）。
- **注入脚本** `inject.js`：通过 `__wbEventBridge` 只读捕获当前会话 id；定位输入框圆角卡片并 `position: fixed` 贴边；深浅主题跟随 `--wb-color-text-*`；悬停查看口径明细；数据超过 12 秒未更新变淡；新会话 / 守护断连自动隐藏。
- **安装器** `setup.mjs`：跨平台安装 / 卸载 / 状态。Windows 写入用户环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=9340`、注册登录计划任务 `WorkBuddy-StatBar`，另写 `shell:startup` VBS 作冗余；macOS 使用 `launchctl setenv`、两个 LaunchAgent（env / daemon）与一行 `~/.zprofile` 导出。两者均提供 `--status` 与 `--uninstall`。
- **高保真预览** `preview.html`：用真实 `inject.js` 渲染，支持深/浅色切换与「快照 / 实时模拟 / 新会话 / 断连」四种场景。
- 文档：中文 README、English README、架构说明、发布说明。
- 截图：`assets/live-workbuddy-bar.png`（WorkBuddy 5.12.3 真机）、`assets/preview-dark.png`、`assets/preview-light.png`（Chrome 实测）。

### 验证

- WorkBuddy 桌面端 5.12.3 / Windows 11 真机：环境变量带起 9340 调试端口，守护接管页面，状态条注入并实时刷新。
- macOS 14+（Node 22.23.4）：脚本语法、真实会话采集（`--stats`）、`node:sqlite` 只读查询与无头 Chrome 预览页渲染均通过；安装器 macOS 分支通过 `--status` 只读验证。
- Chrome 无头实测：数据注入、深/浅色、实时模拟、空会话隐藏、断连隐藏。

### 已知限制

- Windows 与 macOS 验证；仅 WorkBuddy 桌面端 5.12.3 验证；Linux 未提供安装器。
- 依赖客户端内部数据结构（会话 JSONL 的 `providerData`、`workbuddy.db` 表结构），客户端升级后字段变化会失效。
- 不单独统计子代理独立会话日志中的 token / 步数。
- `tok/s` 为会话平均而非实时瞬时速度；含服务端回报的隐藏思考 token（若存在）。
- 与其它同样使用 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 的工具互斥（如 RateBar 默认 9339），后装者覆盖前者。
