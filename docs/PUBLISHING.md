# 发布到 GitHub 指南

仓库已整理好并在本地完成初始提交（分支 `main`），`dist/wb-statbar-v1.0.3.zip` 是同一份源码的压缩包，可直接作为 Release 附件。发布前只需要做少量个性化。

## 1. 发布前改这几处（可选）

| 位置 | 现在 | 建议改为 |
|---|---|---|
| `README.md` / `README.en.md` 的 `git clone https://github.com/Utada1015/wb-statbar.git` | 已填为 Utada1015 | 如需换账号，全局替换用户名 |
| `LICENSE` 的 `Copyright (c) 2026 wb-statbar contributors` | 通用署名 | 可选：换成你的名字 / ID |
| 本地初始提交的作者 | `wb-statbar <wb-statbar@users.noreply.github.com>` | 可选：改成你自己（见下文） |

改提交作者（不改内容）：

```powershell
git config user.name "你的名字"
git config user.email "你的 GitHub 邮箱"
git commit --amend --reset-author --no-edit
```

## 2. 创建 GitHub 仓库

在 GitHub 新建空仓库：

- **Repository name**：`wb-statbar`
- 不要勾选 Add README / .gitignore / license（本地已包含）
- Visibility：Public
- **Description**（About，中文或英文二选一）：
  - 中文：`给 WorkBuddy 桌面端输入框加一行贴边状态条：轮次/步数、tok/s、会话总 token、总积分、缓存命中率。本机只读、不联网、不改安装包。`
  - English：`A lightweight read-only status bar under the WorkBuddy composer: rounds/steps, tok/s, session tokens, credits and prompt cache hit rate.`
- **Topics**：`workbuddy` `codebuddy` `status-bar` `hud` `token-usage` `credits` `cache-hit-rate` `electron` `cdp` `windows`

## 3. 推送到 GitHub

```powershell
cd wb-statbar
git remote add origin https://github.com/Utada1015/wb-statbar.git
git push -u origin main
```

打标签并推送（创建 Release 时用）：

```powershell
git tag -a v1.0.3 -m "wb-statbar v1.0.3"
git push origin v1.0.3
```

然后在 GitHub → Releases → Draft a new release：选择 tag `v1.0.3`，标题 `v1.0.3`，正文复制下面第 4 节的发布说明，附件上传 `dist/wb-statbar-v1.0.3.zip`。

## 4. Release 文案（v1.0.3，可直接复制）

```markdown
给 WorkBuddy 桌面端输入框加一行贴边状态条：**轮次 / 步数 · tok/s · 会话总 token · 会话总积分 · 缓存命中率**。

![live](assets/live-workbuddy-bar.png)

### 本次内容

- 输入框卡片下沿右侧贴边显示五项指标，13px、主题深浅色自动跟随、悬停可看口径明细
- 全部本机只读采集：会话 JSONL + `workbuddy.db`，不联网、不上传、不修改安装包
- 利用 WorkBuddy 原生 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 开本机调试端口，CDP 注入 + 1.5 秒推送
- 登录计划任务托管守护进程 + 启动脚本冗余，安装 / 状态 / 卸载一条命令
- `preview.html` 高保真预览页（真实 `inject.js` + 虚构数据），不安装也能看效果
- 中文 / English README、架构说明

### 安装（Windows / macOS 通用命令）

```powershell
git clone https://github.com/Utada1015/wb-statbar.git
cd wb-statbar
node setup.mjs
```

然后用托盘/任务管理器**完全退出 WorkBuddy 再重新打开**即可。

### 验证环境

- WorkBuddy 桌面端 5.12.3（Windows 11），真机实测
- macOS 27.3（arm64）+ Node 22.23.4：语法、真实会话采集、SQLite 只读、无头 Chrome 预览页渲染、安装器 `--status` 均通过
- Chrome 无头验证预览页：注入、深浅色、实时模拟、空会话/断连隐藏

### 已知限制

- Windows + macOS + WorkBuddy 5.12.3 验证；依赖客户端内部数据格式与 DOM，升级可能失效
- `tok/s` 为会话平均速度（已剔除工具执行与等待），不是瞬时速度
- 不单独统计子代理独立会话日志
- `WORKBUDDY_REMOTE_DEBUGGING_PORT` 为全局单值，与其它使用同一变量的工具互斥

非官方第三方工具，与腾讯 / WorkBuddy / CodeBuddy 无关联。MIT License。
```

## 5. 社区分享文案

**短版（即刻 / 朋友圈 / 微博）**

> 给 WorkBuddy 写了个小状态条：输入框下沿一行字，实时看这个会话跑了多少轮/步、平均 tok/s、总 token、总积分、缓存命中率。只读本机文件、不联网、不改安装包，MIT 开源，Windows 可用，带一个能直接打开看的预览页。仓库：<链接>

**中版（V2EX / 少数派 / 知乎想法 / 小红书）**

> 标题：给 WorkBuddy 做了个输入框状态条，把会话的 token / 积分 / 速度 / 缓存命中率摆在眼前
>
> 用 WorkBuddy 聊久了总想知道这个会话到底用了多少 token、多少积分、跑得多快，但自带的上下文用量只有窗口占比。于是写了个开源小工具 wb-statbar：
>
> - 输入框卡片下沿右侧贴一行：`13 轮 · 180 步 | 96.0 tok/s | 53.2M tok | 207.36 积分 | 缓存 97.5%`
> - 数据全部来自本机会话日志和 `workbuddy.db`，只读、不联网、不上传，不改 `app.asar`
> - 借用 WorkBuddy 原生环境变量开本机调试端口做 CDP 注入；计划任务托管守护进程，重启不丢
> - 零第三方依赖，只有 Node 内置模块；附高保真 `preview.html`，不安装也能打开看效果
> - 悬停能看到每项口径；新会话或断连自动隐藏
>
> 已知限制：只在 Windows + WorkBuddy 5.12.3 上验证；依赖客户端内部格式，客户端升级后可能需要适配；`tok/s` 是会话均值，非瞬时值。
>
> 仓库与 Release：<链接>（MIT，欢迎提 Issue / PR）

## 6. 发布前检查清单

- [x] 把 README 与 Release 文案里的 `<your-github-id>` 换成真实用户名（Utada1015）
- [ ] （可选）`LICENSE` 署名换成自己
- [ ] （可选）`git commit --amend --reset-author` 修改提交作者
- [ ] GitHub 仓库 About 与 Topics 已填
- [ ] 创建 Release 并上传 `dist/wb-statbar-v1.0.3.zip`
- [ ] 再次确认没有把 `logs/`、个人会话数据、本机截图放进仓库（仓库内只含 3 张脱敏截图：1 张真机裁剪图 + 2 张虚构数据预览图）

## 7. 仓库文件结构

```
wb-statbar/
├─ .gitignore
├─ LICENSE                  MIT
├─ README.md                中文说明
├─ README.en.md             English README
├─ CHANGELOG.md
├─ package.json             scripts / engines / keywords（private，不发布 npm）
├─ agent.mjs                守护进程（9341 HTTP + 9340 CDP + 1.5s 推送）
├─ collector.mjs            只读采集（JSONL 增量解析 + workbuddy.db）
├─ inject.js                渲染进程状态条（定位 / 渲染 / 事件桥取会话 id）
├─ setup.mjs                安装 / 卸载 / 状态
├─ guard.vbs                开机自启模板
├─ preview.html             高保真预览页（真实 inject.js + 虚构数据）
├─ assets/
│  ├─ live-workbuddy-bar.png   WorkBuddy 真机截图（仅输入框与状态条，无私人信息）
│  ├─ preview-dark.png         预览页深色（虚构数据）
│  └─ preview-light.png        预览页浅色（虚构数据）
└─ docs/
   ├─ architecture.md       数据口径与实现细节
   └─ PUBLISHING.md         本文件
```
