#!/usr/bin/env node
/* ============================================================================
 * wb-statbar · 安装 / 卸载 / 状态（Windows + macOS，零第三方依赖）
 *
 * A 方案：把 wb-statbar 注册为 WorkBuddy 的「用户级 MCP server」——
 *   setup 合并写入 <wb-home>/mcp.json 的 mcpServers['wb-statbar'] 与对应的
 *   mcp-approvals.json 信任条目；WorkBuddy 启动后自己把 agent.mjs --mcp 拉起来，
 *   退出时随之关闭。不再注册 launchd / 计划任务；安装/卸载时清理旧版自启残留。
 *   找不到 WorkBuddy 调试端口时，agent 会在约 30s 后自动带 --env 重启 WorkBuddy
 *   （见 agent.mjs「冷启动自重启」）。
 *
 *   node setup.mjs              安装：复制程序、写 MCP 配置与信任条目、清理旧自启
 *   node setup.mjs --uninstall  卸载：停守护、移除 MCP 配置/信任条目、清理旧自启、移除环境变量
 *   node setup.mjs --status     查看安装状态、MCP 配置、信任条目与守护健康度
 *
 * 不改 WorkBuddy 安装目录、不改 app.asar、不改签名。
 * 测试：WB_STATBAR_TEST=1（系统命令空跑，不碰 launchd / 用户环境变量）+ HOME 指向临时目录。
 * ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
if (!IS_WIN && !IS_MAC) {
  console.error(`wb-statbar: 暂不支持 ${process.platform}。采集器（node agent.mjs --stats）仍可直接使用。`);
  process.exit(2);
}
// 测试模式：run()/ps()/getHealth() 全部空跑，所有路径由 HOME 决定，用于在临时 home 验配置合并
const TEST_MODE = process.env.WB_STATBAR_TEST === '1';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const WB_HOME = path.join(HOME, '.workbuddy');
const WB_HOME_AI = path.join(HOME, '.workbuddy-ai');
const INSTALL_DIR = path.join(WB_HOME, 'wb-statbar');
const ENV_NAME = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';
const LEGACY_CDP_PORT = 9340; // 旧版 macOS 固定端口，仅用于 uninstall 识别旧环境变量
// 环境变量写 0 → 每个 WorkBuddy 实例各拿一个随机调试端口（Chromium 写入 profile 的
// DevToolsActivePort）；守护默认 --port auto（--mcp 未显式给 --port 时）扫描回环端口精确发现。
const ENV_PORT_VALUE = '0';
// WorkBuddy 5.14.2 起：调试端口 env 只在 NODE_ENV === 'development'（isDevToolsEnabled）时才被采纳，
// 所以登录环境项还会写一个 NODE_ENV=development（全局用户级环境变量，副作用见 README）。
const DEV_ENV_NAME = 'NODE_ENV';
const DEV_ENV_VALUE = 'development';
const ENV_AGENT_LABEL = 'com.wbstatbar.env';
const API_PORT = 9341;
const TASK_NAME = 'WorkBuddy-StatBar';
const MCP_NAME = 'wb-statbar';

// MCP 配置里的 command 必须是「长期稳定」的 node 绝对路径：WorkBuddy 自带的
// ~/.workbuddy/binaries/node/versions/<ver>/… 会随客户端升级换目录，不能写进 mcp.json。
function nodeVersionOk(bin) {
  try {
    const out = execFileSync(bin, ['-v'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const m = String(out).match(/^v?(\d+)\.(\d+)/);
    if (!m) return false;
    const major = Number(m[1]); const minor = Number(m[2]);
    return major > 22 || (major === 22 && minor >= 5);
  } catch (e) { return false; }
}
function isWorkBuddyBundledBin(p) {
  const s = String(p || '').toLowerCase();
  return /[\\/]\.workbuddy[^\\/]*[\\/]binaries[\\/]/.test(s) || /workbuddy[^\\/]*\.app[\\/]/.test(s);
}
function resolveNodeBin() {
  const override = process.env.WB_STATBAR_NODE;
  if (override && fs.existsSync(override) && nodeVersionOk(override)) return override;
  const cands = [];
  const add = (p) => { if (p && !cands.some((x) => x.toLowerCase() === String(p).toLowerCase())) cands.push(p); };
  if (!isWorkBuddyBundledBin(process.execPath)) add(process.execPath);
  const exe = IS_WIN ? 'node.exe' : 'node';
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || isWorkBuddyBundledBin(dir)) continue;
    add(path.join(dir, exe));
  }
  if (IS_WIN) {
    const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : ''];
    for (const base of bases) if (base) add(path.join(base, 'nodejs', 'node.exe'));
  } else {
    add(path.join(HOME, '.local', 'node', 'bin', 'node'));
    add('/opt/homebrew/bin/node');
    add('/usr/local/bin/node');
    add('/usr/bin/node');
  }
  for (const c of cands) if (fs.existsSync(c) && nodeVersionOk(c)) return c;
  return process.execPath; // 兜底：WorkBuddy 自带 node（可用 WB_STATBAR_NODE 指定其它路径）
}
const NODE_BIN = resolveNodeBin();
const AGENT_PATH = path.join(INSTALL_DIR, 'agent.mjs');
const PID_FILE = path.join(INSTALL_DIR, 'logs', 'agent.pid');
const LOG_FILE = path.join(INSTALL_DIR, 'logs', 'agent.log');
const RELAUNCH_STATE_FILE = path.join(INSTALL_DIR, 'relaunch-state.json');
const RELAUNCH_LOG_FILE = path.join(INSTALL_DIR, 'relaunch.log');

const FILES = IS_WIN
  ? ['agent.mjs', 'collector.mjs', 'inject.js', 'guard.vbs', 'preview.html', 'README.md', 'setup.mjs']
  : ['agent.mjs', 'collector.mjs', 'inject.js', 'preview.html', 'README.md', 'setup.mjs'];

/* ---------------------------------------------------------------- 平台路径 */
// Windows
const STARTUP_DIR = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const GUARD_FILE = path.join(STARTUP_DIR, 'WorkBuddy-StatBar.vbs');
// macOS
const LAUNCH_DIR = path.join(HOME, 'Library', 'LaunchAgents');
const LEGACY_LABELS = ['com.workbuddy.statbar', 'com.workbuddy.statbar.env', 'com.workbuddy.statbar.daemon', 'com.workbuddy.statbar.relaunch-cdp', 'com.workbuddy.statbar.relaunch-main'];
const ZPROFILE = path.join(HOME, '.zprofile');
const ZPROFILE_MARK = 'wb-statbar:workbuddy-remote-debugging-port';
const UI_DOMAIN = `gui/${typeof process.getuid === 'function' ? process.getuid() : 501}`;
const ENV_AGENT_FILE = path.join(LAUNCH_DIR, ENV_AGENT_LABEL + '.plist');
const DEV_ENV_MARKER = path.join(INSTALL_DIR, '.dev-env-set'); // Windows：记录 NODE_ENV 是本工具写入的

const argv = process.argv.slice(2);
const UNINSTALL = argv.includes('--uninstall');
const STATUS = argv.includes('--status');
const NO_ENV_AGENT = argv.includes('--no-env-agent'); // 跳过登录环境项（NODE_ENV 全局变量有副作用，自重启仍兜底）

/* -------------------------------------------------------------------- 通用 */
function cleanEnv() {
  const e = { ...process.env };
  delete e.ELECTRON_RUN_AS_NODE;
  delete e.NODE_OPTIONS;
  return e;
}
function run(cmd, args, timeout = 25000) {
  if (TEST_MODE) return { ok: true, out: '' };
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: cleanEnv(),
    });
    return { ok: true, out: String(out).trim() };
  } catch (e) {
    return { ok: false, out: String((e && e.stderr) || (e && e.message) || '').trim() };
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getHealth(port = API_PORT, timeout = 1200) {
  if (TEST_MODE) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (b += d));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function readPid() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || 0; } catch (e) { return 0; }
}
function isAlive(pid) {
  if (!pid) return false;
  if (IS_WIN) {
    const r = run('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], 5000);
    return r.ok && new RegExp('(^|\\D)' + pid + '(\\D|$)').test(r.out);
  }
  try { process.kill(Number(pid), 0); return true; } catch (e) { return false; }
}
function killPid(pid) {
  if (!pid) return false;
  // 本环境里 taskkill 子进程偶尔会卡住，改用 PowerShell Stop-Process
  if (IS_WIN) return ps(`Stop-Process -Id ${Number(pid)} -Force -ErrorAction SilentlyContinue; 'OK'`).includes('OK');
  try { process.kill(Number(pid), 'SIGTERM'); return true; } catch (e) { return false; }
}
function copyFiles() {
  const src = path.resolve(SRC_DIR);
  const dst = path.resolve(INSTALL_DIR);
  if (src === dst) return false;
  fs.mkdirSync(dst, { recursive: true });
  for (const f of FILES) {
    const s = path.join(src, f);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(dst, f));
  }
  return true;
}
async function waitHealth(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await sleep(300);
    const h = await getHealth();
    if (h && h.ok) return h;
  }
  return null;
}

/* --------------------------------------------------- WorkBuddy home / MCP 配置 */
// WorkBuddy 可能使用 ~/.workbuddy，也可能迁到 ~/.workbuddy-ai；存在的都写。
function wbHomes() {
  const homes = [WB_HOME];
  if (fs.existsSync(WB_HOME_AI)) homes.push(WB_HOME_AI);
  return homes;
}
function mcpEntryFor(home) {
  return { command: NODE_BIN, args: [AGENT_PATH, '--mcp', '--wb-home', home] };
}
// 与 WorkBuddy 客户端 computeTrustConfigHash / trustMaterial(stdio) 完全一致：
//   material = command | args.map(String).sort().join(',') | Object.keys(env).sort().join(',') [| cwd]
//   hash     = sha256(material)
//   key      = `${hash}::${serverName}`（serverName 为 mcpServers 里的键名，即 custom-mcp:<name> 去掉前缀）
// 已用本机既有 kurocat / rea 两条记录复算验证。
function trustMaterial(entry) {
  const command = String(entry.command);
  const args = (Array.isArray(entry.args) ? entry.args : []).map(String).sort().join(',');
  const envKeys = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? Object.keys(entry.env).sort().join(',') : '';
  const parts = [command, args, envKeys];
  if (entry.cwd) parts.push(String(entry.cwd));
  return parts.join('|');
}
function trustHash(entry) {
  return crypto.createHash('sha256').update(trustMaterial(entry)).digest('hex');
}
function approvalKeyFor(name, entry) {
  return `${trustHash(entry)}::${name}`;
}

function readJsonFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return { ok: true, missing: true, data: null };
    return { ok: true, missing: false, data: JSON.parse(raw) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, missing: true, data: null };
    return { ok: false, error: String((e && e.message) || e) };
  }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}
function sameEntry(a, b) {
  if (!a || !b) return false;
  return a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args)
    && JSON.stringify(a.env || null) === JSON.stringify(b.env || null) && (a.cwd || null) === (b.cwd || null);
}

// 合并写 <home>/mcp.json + <home>/mcp-approvals.json；不动其它 server 与其它 key；幂等。
function installMcpForHome(home) {
  const mcpFile = path.join(home, 'mcp.json');
  const approvalsFile = path.join(home, 'mcp-approvals.json');
  const entry = mcpEntryFor(home);
  const m = readJsonFile(mcpFile);
  if (!m.ok) return { home, ok: false, error: `无法解析 ${mcpFile}: ${m.error}（未改动该文件）` };
  const cfg = (m.data && typeof m.data === 'object' && !Array.isArray(m.data)) ? m.data : {};
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) cfg.mcpServers = {};
  const changed = m.missing || !sameEntry(cfg.mcpServers[MCP_NAME], entry);
  cfg.mcpServers[MCP_NAME] = entry;
  writeJsonAtomic(mcpFile, cfg);

  const key = approvalKeyFor(MCP_NAME, entry);
  const a = readJsonFile(approvalsFile);
  if (!a.ok) return { home, ok: false, error: `无法解析 ${approvalsFile}: ${a.error}（mcp.json 已写入，但信任条目未写）` };
  const appr = (a.data && typeof a.data === 'object' && !Array.isArray(a.data)) ? a.data : {};
  const stale = Object.keys(appr).filter((k) => k.endsWith('::' + MCP_NAME) && k !== key);
  for (const k of stale) delete appr[k];
  if (typeof appr[key] !== 'number') appr[key] = Date.now(); // 已有同 key 保留原时间戳（幂等）
  writeJsonAtomic(approvalsFile, appr);
  return { home, ok: true, changed, key, mcpFile, approvalsFile, staleRemoved: stale.length };
}

function uninstallMcpForHome(home) {
  const mcpFile = path.join(home, 'mcp.json');
  const approvalsFile = path.join(home, 'mcp-approvals.json');
  const out = { home, ok: true, removedEntry: false, removedApprovals: 0 };
  const m = readJsonFile(mcpFile);
  if (!m.ok) { out.ok = false; out.error = m.error; }
  if (m.ok && m.data && typeof m.data === 'object' && m.data.mcpServers && typeof m.data.mcpServers === 'object'
    && Object.prototype.hasOwnProperty.call(m.data.mcpServers, MCP_NAME)) {
    delete m.data.mcpServers[MCP_NAME];
    writeJsonAtomic(mcpFile, m.data);
    out.removedEntry = true;
  }
  const a = readJsonFile(approvalsFile);
  if (a.ok && a.data && typeof a.data === 'object' && !Array.isArray(a.data)) {
    for (const k of Object.keys(a.data)) {
      if (k.endsWith('::' + MCP_NAME)) { delete a.data[k]; out.removedApprovals++; }
    }
    if (out.removedApprovals) writeJsonAtomic(approvalsFile, a.data);
  } else if (!a.ok) { out.ok = false; out.error = (out.error ? out.error + '; ' : '') + a.error; }
  return out;
}

function mcpStatusForHome(home) {
  const mcpFile = path.join(home, 'mcp.json');
  const approvalsFile = path.join(home, 'mcp-approvals.json');
  const m = readJsonFile(mcpFile);
  const entry = (m.ok && m.data && m.data.mcpServers && m.data.mcpServers[MCP_NAME]) || null;
  const expected = mcpEntryFor(home);
  const out = { home, file: mcpFile, entry: entry || null, expected, matchesExpected: sameEntry(entry, expected), approvalKey: null, approved: false };
  if (entry && typeof entry === 'object' && entry.command) {
    out.approvalKey = approvalKeyFor(MCP_NAME, entry);
    const a = readJsonFile(approvalsFile);
    out.approved = !!(a.ok && a.data && typeof a.data === 'object' && Object.prototype.hasOwnProperty.call(a.data, out.approvalKey));
  }
  return out;
}

/* ---------------------------------------------------- 旧版自启清理（launchd / 计划任务） */
// 清理旧版留下的自启；不再新建任何 launchd / 计划任务。返回已清理项描述数组。
function cleanOldAutostart() {
  const removed = [];
  if (IS_WIN) {
    if (getTaskState()) {
      unregisterTask();
      removed.push(`计划任务 ${TASK_NAME}`);
    }
    run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], 8000); // 双保险（旧版可能用 schtasks 注册）
    if (fs.existsSync(GUARD_FILE)) {
      try { fs.unlinkSync(GUARD_FILE); removed.push(GUARD_FILE); } catch (e) { console.log('移除启动项失败:', e.message); }
    }
    return removed;
  }
  // macOS：先按已知 label 卸载（plist 文件可能已被改名/删除）
  for (const label of LEGACY_LABELS) {
    run('launchctl', ['bootout', `${UI_DOMAIN}/${label}`], 6000);
    run('launchctl', ['remove', label], 5000);
  }
  let files = [];
  try { files = fs.readdirSync(LAUNCH_DIR); } catch (e) { files = []; }
  for (const f of files) {
    if (!/^com\.workbuddy\.statbar.*\.plist$/.test(f)) continue; // 只认 com.workbuddy.statbar*.plist
    const p = path.join(LAUNCH_DIR, f);
    run('launchctl', ['bootout', UI_DOMAIN, p], 6000);
    run('launchctl', ['unload', '-w', p], 6000);
    try { if (fs.existsSync(p)) { fs.unlinkSync(p); removed.push(p); } } catch (e) { console.log('移除 LaunchAgent 失败:', e.message); }
  }
  return removed;
}

/* ----------------------------------------------------------------- Windows */
function ps(expr) {
  if (TEST_MODE) return '';
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr]).out;
}
function getTaskState() {
  if (!IS_WIN) return null;
  return ps(`(Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue).State`) || null;
}
function unregisterTask() {
  return ps(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue; 'OK'`).includes('OK');
}

/* ------------------------------------------------------------------- macOS */
function appendZprofileLine(value, quiet = false) {
  let text = '';
  try { text = fs.readFileSync(ZPROFILE, 'utf8'); } catch (e) { /* 不存在则新建 */ }
  if (text.includes(ZPROFILE_MARK)) return;
  const line = `\n# ${ZPROFILE_MARK}\nexport ${ENV_NAME}=${value}\n`;
  fs.writeFileSync(ZPROFILE, text.replace(/\s*$/, '') + line, { encoding: 'utf8', mode: 0o644 });
  if (!quiet) console.log('已追加环境变量导出行到', ZPROFILE);
}
function removeZprofileLine() {
  try {
    const text = fs.readFileSync(ZPROFILE, 'utf8');
    const out = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(ZPROFILE_MARK)) {
        if (i + 1 < lines.length && lines[i + 1].startsWith(`export ${ENV_NAME}=`)) i++;
        continue;
      }
      out.push(lines[i]);
    }
    fs.writeFileSync(ZPROFILE, out.join('\n').replace(/\n{3,}/g, '\n\n'), 'utf8');
  } catch (e) { /* ignore */ }
}
function writeZprofileLine(value) {
  let text = null;
  try { text = fs.readFileSync(ZPROFILE, 'utf8'); } catch (e) { text = null; }
  if (text !== null && text.includes(ZPROFILE_MARK)) {
    const m = text.match(new RegExp(`export ${ENV_NAME}=([^\\s]+)`));
    if (m && m[1] === String(value)) return; // 已是目标值，不动
    removeZprofileLine();
    appendZprofileLine(value, true);
    console.log('已更新环境变量导出行（' + ZPROFILE + '）');
    return;
  }
  appendZprofileLine(value);
}

/* -------------------------------------------------------- 环境变量（共用） */
function getEnvPort() {
  if (IS_WIN) return ps(`[Environment]::GetEnvironmentVariable('${ENV_NAME}','User')`);
  return run('launchctl', ['getenv', ENV_NAME], 5000).out;
}
function setEnvPort(value) {
  if (IS_WIN) {
    const expr = value == null
      ? `[Environment]::SetEnvironmentVariable('${ENV_NAME}',$null,'User')`
      : `[Environment]::SetEnvironmentVariable('${ENV_NAME}','${value}','User')`;
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr]);
    return r.ok;
  }
  // macOS：只对当前登录会话 launchctl setenv（不再写 env LaunchAgent）；zprofile 供终端启动的 WorkBuddy 继承
  if (value == null) {
    run('launchctl', ['unsetenv', ENV_NAME], 5000);
    removeZprofileLine();
    return true;
  }
  const ok = run('launchctl', ['setenv', ENV_NAME, String(value)], 5000).ok;
  writeZprofileLine(String(value));
  return ok;
}

/* --------------------------------------- 登录环境项（WorkBuddy 5.14.2+ devtools 门控） */
// WorkBuddy 5.14.2 起：只有 NODE_ENV === 'development' 时才把 WORKBUDDY_REMOTE_DEBUGGING_PORT 转成
// --remote-debugging-port；而 launchctl setenv 不跨重启。这里写一个登录时执行的 LaunchAgent（macOS）/
// 持久化用户环境变量（Windows），让正常从 Dock 启动的 WorkBuddy 直接带上两个变量，无需每次等自重启。
// 副作用：NODE_ENV=development 是用户级全局变量，之后启动的其它 Electron/Node GUI 应用也会继承；
// 不想接受可 `node setup.mjs --no-env-agent` 跳过（守护的冷启动自重启仍会兜底）。
function envAgentPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ENV_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>/bin/launchctl setenv ${ENV_NAME} ${ENV_PORT_VALUE}; /bin/launchctl setenv ${DEV_ENV_NAME} ${DEV_ENV_VALUE}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}
function installEnvAgent() {
  if (NO_ENV_AGENT) return { ok: true, skipped: true };
  if (IS_WIN) {
    const cur = ps(`[Environment]::GetEnvironmentVariable('${DEV_ENV_NAME}','User')`);
    if (cur && cur !== DEV_ENV_VALUE) return { ok: false, skipped: true, error: `${DEV_ENV_NAME} 已是 ${cur}，不覆盖` };
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Environment]::SetEnvironmentVariable('${DEV_ENV_NAME}','${DEV_ENV_VALUE}','User')`]);
    if (!r.ok) return { ok: false, error: r.out || 'SetEnvironmentVariable 失败' };
    try { fs.mkdirSync(INSTALL_DIR, { recursive: true }); fs.writeFileSync(DEV_ENV_MARKER, DEV_ENV_VALUE); } catch (e) { /* ignore */ }
    return { ok: true };
  }
  try {
    fs.mkdirSync(LAUNCH_DIR, { recursive: true });
    fs.writeFileSync(ENV_AGENT_FILE, envAgentPlist(), 'utf8');
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  // 立即对当前 GUI 会话生效（非 GUI 会话里可能被拒，失败无妨；下次登录 LaunchAgent 会补上）
  run('launchctl', ['setenv', DEV_ENV_NAME, DEV_ENV_VALUE], 5000);
  run('launchctl', ['bootout', `${UI_DOMAIN}/${ENV_AGENT_LABEL}`], 5000);
  const b = run('launchctl', ['bootstrap', UI_DOMAIN, ENV_AGENT_FILE], 5000);
  if (!b.ok) {
    run('launchctl', ['enable', `${UI_DOMAIN}/${ENV_AGENT_LABEL}`], 5000);
    run('launchctl', ['kickstart', `${UI_DOMAIN}/${ENV_AGENT_LABEL}`], 5000);
  }
  return { ok: true };
}
function uninstallEnvAgent() {
  if (IS_WIN) {
    let marked = false;
    try { marked = fs.existsSync(DEV_ENV_MARKER); } catch (e) { /* ignore */ }
    if (!marked) return '';
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Environment]::SetEnvironmentVariable('${DEV_ENV_NAME}',$null,'User')`]);
    try { fs.unlinkSync(DEV_ENV_MARKER); } catch (e) { /* ignore */ }
    return 'removed-win';
  }
  if (!fs.existsSync(ENV_AGENT_FILE)) return '';
  run('launchctl', ['bootout', `${UI_DOMAIN}/${ENV_AGENT_LABEL}`], 5000);
  try { fs.unlinkSync(ENV_AGENT_FILE); } catch (e) { /* ignore */ }
  run('launchctl', ['unsetenv', DEV_ENV_NAME], 5000);
  return 'removed-mac';
}

function readRelaunchInfo() {
  try {
    const st = JSON.parse(fs.readFileSync(RELAUNCH_STATE_FILE, 'utf8'));
    return {
      file: RELAUNCH_STATE_FILE,
      attempts: Array.isArray(st.attempts) ? st.attempts.length : 0,
      failures: st.failures || 0,
      circuitOpenUntil: st.circuitOpenUntil || 0,
      lastAttemptAt: st.lastAttemptAt || 0,
      lastResult: st.lastResult || null,
    };
  } catch (e) { return null; }
}

/* ------------------------------------------------------------------ 主流程 */
async function main() {
  if (STATUS) {
    const pid = readPid();
    const health = await getHealth();
    const info = {
      mode: 'workbuddy-user-mcp-server (A)',
      installDir: INSTALL_DIR,
      wbHome: WB_HOME,
      nodePath: NODE_BIN,
      agentPath: AGENT_PATH,
      envName: ENV_NAME,
      envValue: getEnvPort() || null,
      daemonPid: pid || null,
      daemonAlive: isAlive(pid) || !!(health && health.pid),
      health,
      mcp: wbHomes().map(mcpStatusForHome),
      relaunch: readRelaunchInfo(),
    };
    if (IS_WIN) {
      info.legacy = { scheduledTask: getTaskState(), startupScript: fs.existsSync(GUARD_FILE) };
      info.envAgent = { nodeEnvUser: ps(`[Environment]::GetEnvironmentVariable('${DEV_ENV_NAME}','User')`) || null, marker: fs.existsSync(DEV_ENV_MARKER) };
    } else {
      const legacyAgents = {};
      try {
        for (const f of fs.readdirSync(LAUNCH_DIR)) {
          if (/^com\.workbuddy\.statbar.*\.plist$/.test(f)) legacyAgents[f] = run('launchctl', ['list', f.replace(/\.plist$/, '')], 5000).ok ? 'loaded' : 'installed';
        }
      } catch (e) { /* ignore */ }
      info.legacy = {
        launchAgents: Object.keys(legacyAgents).length ? legacyAgents : null,
        zprofileEntry: fs.existsSync(ZPROFILE) && fs.readFileSync(ZPROFILE, 'utf8').includes(ZPROFILE_MARK),
      };
      info.envAgent = { file: ENV_AGENT_FILE, exists: fs.existsSync(ENV_AGENT_FILE), loaded: run('launchctl', ['print', `${UI_DOMAIN}/${ENV_AGENT_LABEL}`], 3000).ok };
    }
    console.log(JSON.stringify(info, null, 2));
    process.exit(0);
  }

  if (UNINSTALL) {
    console.log('== 卸载 wb-statbar ==');
    const health = await getHealth();
    const pid = readPid() || (health && health.pid) || 0;
    if (pid && (isAlive(pid) || health)) {
      console.log(killPid(pid) ? `已停止守护进程 (pid ${pid})` : `停止守护进程失败 (pid ${pid}，可手动结束)`);
      await sleep(400);
    } else {
      console.log('守护进程未在运行');
    }
    try { fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ }

    for (const home of wbHomes()) {
      const r = uninstallMcpForHome(home);
      if (!r.ok) console.log(`移除 MCP 配置出错（${home}）: ${r.error}`);
      console.log(`[${home}] mcp.json 条目${r.removedEntry ? '已移除' : '不存在'}；mcp-approvals.json 移除 ${r.removedApprovals} 条信任记录`);
    }

    const cleaned = cleanOldAutostart();
    if (cleaned.length) console.log('已清理旧自启: ' + cleaned.join('；'));
    else console.log('旧自启（launchd / 计划任务）未安装');

    const cur = getEnvPort();
    let zpEntry = false;
    if (!IS_WIN) { try { zpEntry = fs.readFileSync(ZPROFILE, 'utf8').includes(ZPROFILE_MARK); } catch (e) { /* ignore */ } }
    if (cur === ENV_PORT_VALUE || cur === String(LEGACY_CDP_PORT) || (!cur && zpEntry)) {
      const ok = setEnvPort(null);
      console.log(ok ? `已移除环境变量 ${ENV_NAME}` : `移除环境变量失败，请手动删除 ${ENV_NAME}`);
      if (zpEntry) console.log(`已移除 ${ZPROFILE} 中的导出行`);
    } else if (cur) {
      console.log(`环境变量 ${ENV_NAME}=${cur} 不是本工具写入的，未改动`);
    } else {
      console.log(`环境变量 ${ENV_NAME} 未设置`);
    }

    const eaRemoved = uninstallEnvAgent();
    if (eaRemoved === 'removed-mac') console.log(`已移除登录环境项 ${ENV_AGENT_FILE} 并 unset ${DEV_ENV_NAME}`);
    else if (eaRemoved === 'removed-win') console.log(`已移除用户环境变量 ${DEV_ENV_NAME}（此前由本工具写入）`);

    for (const f of [RELAUNCH_STATE_FILE, RELAUNCH_LOG_FILE]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { /* ignore */ }
    }
    console.log('卸载完成。程序文件保留在 ' + INSTALL_DIR + '，可手动删除。');
    console.log('已打开着的 WorkBuddy 里 wb-statbar 的 MCP 子进程会随 WorkBuddy 退出/重启而消失。');
    process.exit(0);
  }

  console.log('== 安装 wb-statbar (' + (IS_WIN ? 'Windows' : 'macOS') + ') ==');
  const copied = copyFiles();
  console.log(copied ? `已复制程序到 ${INSTALL_DIR}` : `就地安装（${INSTALL_DIR}）`);
  if (isWorkBuddyBundledBin(NODE_BIN)) {
    console.log(`注意：未找到 WorkBuddy 之外的稳定 Node（>=22.5），mcp.json 暂用 WorkBuddy 自带 node：${NODE_BIN}`);
    console.log('      WorkBuddy 升级后该路径可能失效，届时重跑 setup.mjs（或用 WB_STATBAR_NODE 指定 node 路径）。');
  }

  // 1) 清理旧版自启（launchd / 计划任务 / 启动脚本）
  const cleaned = cleanOldAutostart();
  if (cleaned.length) console.log('已清理旧自启: ' + cleaned.join('；'));
  else console.log('未发现旧版自启（launchd / 计划任务）');

  // 2) 环境变量（macOS 仅当前会话生效，不落 LaunchAgent）
  const prevPort = getEnvPort();
  if (prevPort && prevPort !== ENV_PORT_VALUE) {
    console.log(`注意：环境变量 ${ENV_NAME} 原值为 ${prevPort}（可能属于旧版本或其它注入工具），将改为 ${ENV_PORT_VALUE}`);
  }
  const envOk = setEnvPort(ENV_PORT_VALUE);
  console.log(envOk ? `已设置 ${ENV_NAME}=${ENV_PORT_VALUE}（随机调试端口 + 自动发现）` : `设置环境变量失败（不影响 MCP 模式；自重启时会用 open --env 带上）`);

  // 2.5) 登录环境项：让正常从 Dock 启动的 WorkBuddy 直接带 5.14.2 门控所需的 NODE_ENV=development
  const ea = installEnvAgent();
  if (ea.skipped) console.log(ea.error ? `跳过登录环境项: ${ea.error}` : '跳过登录环境项（--no-env-agent）');
  else if (ea.ok) {
    console.log(IS_WIN
      ? `已设置用户环境变量 ${DEV_ENV_NAME}=${DEV_ENV_VALUE}（重启后新开的 WorkBuddy 直接过 devtools 门控；全局副作用见 README）`
      : `已安装登录环境项 ${ENV_AGENT_FILE}（登录时设置 ${ENV_NAME}=${ENV_PORT_VALUE} 与 ${DEV_ENV_NAME}=${DEV_ENV_VALUE}；全局副作用见 README）`);
  } else {
    console.log('登录环境项安装失败（不影响：守护会用冷启动自重启兜底）: ' + (ea.error || 'unknown'));
  }

  // 3) 注册为用户级 MCP server（mcp.json + 信任条目）
  let mcpOk = true;
  for (const home of wbHomes()) {
    const r = installMcpForHome(home);
    if (r.ok) {
      console.log(`[${home}] 已写入 mcp.json${r.changed ? '' : '（配置未变化）'}，信任条目 ${path.basename(r.approvalsFile)} → ${r.key.slice(0, 12)}…::${MCP_NAME}${r.staleRemoved ? `（清理旧 key ${r.staleRemoved} 条）` : ''}`);
    } else {
      mcpOk = false;
      console.log('写入 MCP 配置失败: ' + r.error);
    }
  }
  if (!mcpOk) {
    console.log('安装未完成：请检查上面失败的配置文件（可能不是合法 JSON），修正后重新运行 setup.mjs。');
    process.exit(1);
  }

  // 4) 停掉旧守护（旧版 launchd/独立守护或上一次安装的 MCP 子进程；只动属于本 wbHome 的）
  const preHealth = await getHealth();
  const oldPid = readPid() || (preHealth && preHealth.pid) || 0;
  const healthHome = preHealth && preHealth.wbHome ? path.resolve(String(preHealth.wbHome)) : '';
  if (oldPid && oldPid !== process.pid && (!healthHome || healthHome === path.resolve(WB_HOME))) {
    if (isAlive(oldPid) || preHealth) {
      if (killPid(oldPid)) console.log(`已停止旧的守护进程 (pid ${oldPid})`);
      await sleep(600);
    }
  }

  // 5) 守护由 WorkBuddy 拉起：这里只做一次短等待（WorkBuddy 可能正巧在重启/热加载 mcp.json）
  const health = await waitHealth(12000);
  console.log('');
  if (health) {
    console.log(`守护进程已在运行 (pid ${health.pid})，统计接口 http://127.0.0.1:${API_PORT}/health`);
    console.log('若刚更新过程序，请把 WorkBuddy 完全退出后重新打开一次，让它用新版本重新拉起 MCP server。');
  } else {
    console.log('守护进程将由 WorkBuddy 在启动时作为用户级 MCP server 自动拉起（随 WorkBuddy 退出而退出）。');
    console.log('下一步：把 WorkBuddy 完全退出（含托盘 / 菜单栏图标）后重新打开。');
    console.log('如果 WorkBuddy 正在运行但没有调试端口，wb-statbar 会在约 30 秒后自动带调试端口重启 WorkBuddy（5.14.2+ 同时带 NODE_ENV=development 以通过客户端 devtools 开关）');
    console.log('（可用 WB_STATBAR_NO_RELAUNCH=1 关闭；日志见 ' + RELAUNCH_LOG_FILE + '）。');
  }
  console.log('查看状态：node "' + path.join(INSTALL_DIR, 'setup.mjs') + '" --status');
  console.log('卸载：node "' + path.join(INSTALL_DIR, 'setup.mjs') + '" --uninstall');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
