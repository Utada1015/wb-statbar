# 发布到 GitHub 指南

仓库在本地完成提交（分支 `main`），`dist/wb-statbar-v3.0.0.zip` 是同一份源码的压缩包，可直接作为 Release 附件。

## 1. 发布前改这几处（可选）

| 位置 | 现在 | 建议改为 |
|---|---|---|
| `README.md` / `README.en.md` 的 `git clone https://github.com/Utada1015/wb-statbar.git` | 已填为 Utada1015 | 如需换账号，全局替换用户名 |
| `LICENSE` 的 `Copyright (c) 2026 wb-statbar contributors` | 通用署名 | 可选：换成你的名字 / ID |
| 本地提交的作者 | `wb-statbar <wb-statbar@users.noreply.github.com>` | 可选：改成你自己 |

改提交作者（不改内容）：

```bash
git config user.name "你的名字"
git config user.email "你的 GitHub 邮箱"
git commit --amend --reset-author --no-edit
```

## 2. 仓库信息

- **Repository name**：`wb-statbar`
- **Description（About）**：
  - 中文：`给 WorkBuddy 桌面端输入框加一枚胶囊状态条 + 统计/概览双页签面板：会话 token、积分、速度、缓存、子代理、任务进度、文件变更、产物。本机只读、不联网、不改安装包；以用户级 MCP server 随 WorkBuddy 启停。`
  - English：`A native capsule and stats/overview panel for the WorkBuddy composer toolbar: session tokens, credits, speed, cache, sub-agents, task progress, file changes and artifacts — read-only, coexisting as a WorkBuddy MCP server.`
- **Topics**：`workbuddy` `codebuddy` `status-bar` `hud` `token-usage` `credits` `cache-hit-rate` `mcp` `electron` `cdp` `windows` `macos`

## 3. 打标签并发布

```bash
git tag -a v3.0.0 -m "wb-statbar v3.0.0"
git push origin main v3.0.0
```

然后在 GitHub → Releases → Draft a new release：选择 tag `v3.0.0`，标题 `v3.0.0`，正文复制第 4 节，附件上传 `dist/wb-statbar-v3.0.0.zip`。

## 4. Release 文案（v3.0.0，可直接复制）

```markdown
给 WorkBuddy 桌面端输入框加一枚原生胶囊 + **统计 / 概览双页签数据面板**；本机只读采集，不联网、不上传、不改安装包。v3.0 起与 WorkBuddy 共生：作为用户级 MCP server 随客户端拉起 / 退出，不再需要 launchd 或计划任务。

![live](assets/live-workbuddy-bar.png)

### 本次内容（v3.0）

- **与 WorkBuddy 共生（A 方案）**：`setup.mjs` 把 wb-statbar 注册为用户级 MCP server（`mcp.json` + `mcp-approvals.json` 信任条目），由 WorkBuddy 启动时自动拉起、退出时结束；安装 / 卸载会清理旧版 launchd / 计划任务残留。WorkBuddy 开着但调试端口丢失时，守护会带 `--env WORKBUDDY_REMOTE_DEBUGGING_PORT=0` 自动重启它一次（可关）
- **点击胶囊打开数据仪表面板**：440px 同宽同高，统计 / 概览两页分工不重复，切换页签不跳宽 / 不跳高 / 不跳位；锚在胶囊正上方，避开窗口标题栏拖拽区，页签吸顶；每段带线性小符号
  - **统计**：上下文分项进度条 · 吞吐与缓存双曲线 · 会话统计 · 子代理明细 · 每轮明细
  - **概览**：任务进度 · 工具调用分布 · 文件变更 · 产物；长列表默认折叠，可展开全部（不撑高面板，内部滚动）
- **胶囊深化**：悬停 / 激活呈药丸浮起效果；窄栏 / 右侧面板打开时依次降级（只留速度 → 只留图标 → 隐藏）
- 继续零第三方依赖（仅 Node 内置模块）；`preview.html` 高保真预览页；中文 / English README
- 全部本机只读：会话 JSONL + `workbuddy.db` + `artifact-index`

### 安装（Windows / macOS 通用）

```bash
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

然后把 **WorkBuddy 完全退出（含托盘 / 菜单栏图标）再重新打开**即可。

### 验证环境

- macOS（arm64）+ WorkBuddy 5.13.2 真机完整验证：胶囊、统计 / 概览面板、双页签切换、长列表展开 / 收起、短 / 长会话同高、展开只在面板内滚动、MCP 握手与信任 hash 复算、自重启逻辑
- 无头 Chrome 加载 `preview.html`：深 / 浅主题各截图，v3.0.0 注入无控制台错误

### 已知限制

- 依赖客户端内部数据格式与 DOM，升级可能失效；Windows 5.13.2 验证过采集 / 注入 / 守护，v3.0 的 MCP 安装流程尚未在 Windows 实机复测
- `tok/s` 为会话平均速度（已剔除工具执行与等待），不是瞬时速度
- 概览文件变更明细上限 60 条、产物明细上限 30 条（计数完整）
- `WORKBUDDY_REMOTE_DEBUGGING_PORT` 为全局单值，与其它使用同一变量的工具互斥

非官方第三方工具，与腾讯 / WorkBuddy / CodeBuddy 无关联。MIT License。
```

## 5. 社区分享文案

**短版**

> 给 WorkBuddy 写了个状态条插件：工具栏一枚胶囊看会话 token / 积分 / 速度，点开是「统计 / 概览」双页签面板——上下文、吞吐缓存、会话统计、子代理、任务进度、文件变更、产物一屏看全。只读本机文件、不联网、不改安装包；v3.0 作为用户级 MCP server 随 WorkBuddy 启停，装完不用管守护。MIT 开源，带预览页。仓库：<链接>

**中版（V2EX / 少数派 / 小红书）**

> 标题：给 WorkBuddy 做了个状态条 + 数据仪表面板：token / 积分 / 速度 / 子代理 / 任务进度全在输入框边上
>
> 用 WorkBuddy 聊久了总想知道这个会话到底用了多少 token、多少积分、跑得多快、子代理花了多少。于是写了开源小工具 wb-statbar：
>
> - 工具栏胶囊：`18.3M tok · 30.35 积分 · 82.7 tok/s`，悬停浮起，点击弹出面板
> - 面板双页签：**统计**（上下文分项、吞吐与缓存曲线、会话统计、子代理明细、每轮明细）与 **概览**（任务进度、工具调用分布、文件变更、产物；长列表可展开）
> - v3.0 与 WorkBuddy 共生：注册为用户级 MCP server，客户端启动时自动拉起、退出即关；不再需要 launchd / 计划任务
> - 全部来自本机会话日志、`workbuddy.db` 与 `artifact-index`，只读、不联网、不改 `app.asar`；零第三方依赖
> - 附高保真 `preview.html`，不安装也能打开看效果
>
> 已知限制：依赖客户端内部格式，客户端升级后可能需要适配；`tok/s` 是会话均值，非瞬时值。
>
> 仓库与 Release：<链接>（MIT，欢迎 Issue / PR）

## 6. 发布前检查清单

- [x] README 与 Release 文案里的仓库地址为 `Utada1015/wb-statbar`
- [ ] （可选）`LICENSE` 署名换成自己
- [ ] （可选）`git commit --amend --reset-author` 修改提交作者
- [ ] GitHub 仓库 About 与 Topics 已填
- [ ] 创建 Release 并上传 `dist/wb-statbar-v3.0.0.zip`
- [ ] 再次确认没有把 `logs/`、个人会话数据、本机个性化改动（隐藏 disclaimer 的 CSS）放进仓库；仓库内只含脱敏截图：1 张真机裁剪图 + 2 张虚构数据预览图

## 7. 仓库文件结构

```
wb-statbar/
├─ .gitignore
├─ LICENSE                  MIT
├─ README.md                中文说明
├─ README.en.md             English README
├─ CHANGELOG.md
├─ package.json             scripts / engines / keywords（private，不发布 npm）
├─ agent.mjs                守护进程（9341 HTTP + CDP 自动发现 + 1.5s 推送；--mcp 被 WorkBuddy 拉起）
├─ collector.mjs            只读采集（JSONL 增量解析 + workbuddy.db + artifact-index）
├─ inject.js                渲染进程胶囊 + 统计 / 概览面板
├─ setup.mjs                安装 / 卸载 / 状态（写 mcp.json / mcp-approvals.json，清理旧自启）
├─ guard.vbs                旧版 Windows 启动脚本模板（仅用于旧版清理 / 卸载兼容）
├─ preview.html             高保真预览页（真实 inject.js + 虚构数据）
├─ assets/
│  ├─ live-workbuddy-bar.png   WorkBuddy 真机截图（仅输入框与状态条，无私人信息）
│  ├─ preview-dark.png         预览页深色（虚构数据）
│  └─ preview-light.png        预览页浅色（虚构数据）
└─ docs/
   ├─ architecture.md       数据口径与实现细节
   └─ PUBLISHING.md         本文件
```
