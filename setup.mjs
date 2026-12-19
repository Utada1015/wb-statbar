#!/usr/bin/env node
/* ============================================================================
 * wb-statbar · 安装 / 卸载 / 状态（Windows + macOS）
 *
 *   node setup.mjs              安装：复制程序、设置调试端口环境变量、注册自启、拉起守护
 *   node setup.mjs --uninstall  卸载：停守护、删自启、移除环境变量（保留程序文件）
 *   node setup.mjs --status     查看安装状态与守护健康度
 *
 * Windows：用户环境变量 + 登录计划任务 + shell:startup VBS 冗余自启
 * macOS  ：launchctl 环境变量 + 两个 LaunchAgent（env / daemon）
 *          + ~/.zprofile 导出行（让终端子进程也继承调试端口）
 *
 * 不改 WorkBuddy 安装目录、不改 app.asar、不改签名。
 * ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
if (!IS_WIN && !IS_MAC) {
  console.error(`wb-statbar: 暂不支持 ${process.platform}。采集器（node agent.mjs --stats）仍可直接使用。`);
  process.exit(2);
}

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const WB_HOME = path.join(HOME, '.workbuddy');
const INSTALL_DIR = path.join(WB_HOME, 'wb-statbar');
const ENV_NAME = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';
const CDP_PORT = 9340;
// Windows：环境变量写 0 → 每个 WorkBuddy 实例各拿一个随机调试端口（Chromium 写入 profile 的
// DevToolsActivePort）；守护用 --port 0 从本 profile 的 user-data-dir 精确发现端口，避免多开时
// 固定端口被先启动的另一个实例抢占。macOS 保持 9340（由 supervisor.mjs 自动发现端口）。
const ENV_PORT_VALUE = IS_WIN ? '0' : String(CDP_PORT);
const PORT_ARG = IS_WIN ? '0' : String(CDP_PORT);
const API_PORT = 9341;
const TASK_NAME = 'WorkBuddy-StatBar';
const PID_FILE = path.join(INSTALL_DIR, 'logs', 'agent.pid');
const LOG_FILE = path.join(INSTALL_DIR, 'logs', 'agent.log');

const FILES = IS_WIN
  ? ['agent.mjs', 'collector.mjs', 'inject.js', 'guard.vbs', 'preview.html', 'README.md', 'setup.mjs']
  : ['agent.mjs', 'collector.mjs', 'inject.js', 'preview.html', 'README.md', 'setup.mjs'];

/* ---------------------------------------------------------------- 平台路径 */
// Windows
const STARTUP_DIR = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const GUARD_FILE = path.join(STARTUP_DIR, 'WorkBuddy-StatBar.vbs');
// macOS
const LAUNCH_DIR = path.join(HOME, 'Library', 'LaunchAgents');
const ENV_LABEL = 'com.workbuddy.statbar.env';
const DAEMON_LABEL = 'com.workbuddy.statbar.daemon';
const ENV_PLIST = path.join(LAUNCH_DIR, ENV_LABEL + '.plist');
const DAEMON_PLIST = path.join(LAUNCH_DIR, DAEMON_LABEL + '.plist');
const ZPROFILE = path.join(HOME, '.zprofile');
const ZPROFILE_MARK = 'wb-statbar:workbuddy-remote-debugging-port';
const UI_DOMAIN = `gui/${typeof process.getuid === 'function' ? process.getuid() : 501}`;

const argv = process.argv.slice(2);
const UNINSTALL = argv.includes('--uninstall');
const STATUS = argv.includes('--status');

/* -------------------------------------------------------------------- 通用 */
function cleanEnv() {
  const e = { ...process.env };
  delete e.ELECTRON_RUN_AS_NODE;
  delete e.NODE_OPTIONS;
  return e;
}
function run(cmd, args, timeout = 25000) {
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
async function launchDaemon() {
  try {
    const child = spawn(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      path.join(INSTALL_DIR, 'agent.mjs'),
      '--daemon', '--port', PORT_ARG, '--api-port', String(API_PORT), '--wb-home', WB_HOME,
    ], { detached: true, stdio: 'ignore', windowsHide: true, env: cleanEnv() });
    child.unref();
  } catch (e) { /* health 兜底判断 */ }
  return waitHealth(6000);
}

/* ----------------------------------------------------------------- Windows */
function ps(expr) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr]).out;
}
function getTaskState() {
  if (!IS_WIN) return null;
  return ps(`(Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue).State`) || null;
}
function writeGuard() {
  const tpl = fs.readFileSync(path.join(INSTALL_DIR, 'guard.vbs'), 'utf8');
  const content = tpl
    .replaceAll('__NODE__', process.execPath)
    .replaceAll('__APP__', path.join(INSTALL_DIR, 'agent.mjs'))
    .replaceAll('__WB_HOME__', WB_HOME)
    .replaceAll('__CDP_PORT__', PORT_ARG)
    .replaceAll('__API_PORT__', String(API_PORT));
  fs.mkdirSync(STARTUP_DIR, { recursive: true });
  fs.writeFileSync(GUARD_FILE, content, 'utf8');
}
function registerTask() {
  const q = (s) => `'${String(s).replaceAll("'", "''")}'`;
  const argStr = `--disable-warning=ExperimentalWarning "${path.join(INSTALL_DIR, 'agent.mjs')}" --daemon --port ${PORT_ARG} --api-port ${API_PORT} --wb-home "${WB_HOME}"`;
  const cmd = [
    "$ErrorActionPreference='Stop'",
    `$a=New-ScheduledTaskAction -Execute ${q(process.execPath)} -Argument ${q(argStr)} -WorkingDirectory ${q(INSTALL_DIR)}`,
    '$t=New-ScheduledTaskTrigger -AtLogOn',
    // 每 2 分钟一次的自愈触发：守护被 WorkBuddy 更新/误操作结束后自动拉起；已有实例时新进程会探测 9341 健康后自行退出
    '$r=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)',
    '$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Hidden',
    `Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $a -Trigger $t,$r -Settings $s -Description 'wb-statbar daemon (WorkBuddy input status bar)' -Force | Out-Null`,
    `Start-ScheduledTask -TaskName '${TASK_NAME}'`,
    "'OK'",
  ].join('; ');
  return ps(cmd).includes('OK');
}
function unregisterTask() {
  return ps(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue; 'OK'`).includes('OK');
}

/* ------------------------------------------------------------------- macOS */
function xml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function buildPlist(label, args, extra = {}) {
  const argXml = args.map((a) => `    <string>${xml(a)}</string>`).join('\n');
  const keys = Object.entries(extra).map(([k, v]) => {
    if (typeof v === 'boolean') return `  <key>${xml(k)}</key><${v ? 'true' : 'false'}/>`;
    return `  <key>${xml(k)}</key><string>${xml(v)}</string>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
${keys}
</dict>
</plist>
`;
}
function appendZprofileLine(value) {
  let text = '';
  try { text = fs.readFileSync(ZPROFILE, 'utf8'); } catch (e) { /* 不存在则新建 */ }
  if (text.includes(ZPROFILE_MARK)) return;
  const line = `\n# ${ZPROFILE_MARK}\nexport ${ENV_NAME}=${value}\n`;
  fs.writeFileSync(ZPROFILE, text.replace(/\s*$/, '') + line, { encoding: 'utf8', mode: 0o644 });
  console.log('已追加环境变量导出行到', ZPROFILE);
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
function macLoadAgent(plist) {
  run('launchctl', ['bootout', UI_DOMAIN, plist], 8000); // 先卸旧服务，保证幂等
  const r = run('launchctl', ['bootstrap', UI_DOMAIN, plist], 8000);
  if (r.ok) return true;
  return run('launchctl', ['load', '-w', plist], 8000).ok; // 老系统兜底
}
function macUnloadAgent(plist) {
  const a = run('launchctl', ['bootout', UI_DOMAIN, plist], 8000);
  const b = run('launchctl', ['unload', '-w', plist], 8000);
  return a.ok || b.ok;
}
function writeDaemonPlist() {
  fs.mkdirSync(LAUNCH_DIR, { recursive: true });
  fs.mkdirSync(path.join(INSTALL_DIR, 'logs'), { recursive: true });
  const args = [
    process.execPath, '--disable-warning=ExperimentalWarning',
    path.join(INSTALL_DIR, 'agent.mjs'),
    '--daemon', '--port', String(CDP_PORT), '--api-port', String(API_PORT), '--wb-home', WB_HOME,
  ];
  fs.writeFileSync(DAEMON_PLIST, buildPlist(DAEMON_LABEL, args, {
    RunAtLoad: true,
    KeepAlive: true,
    WorkingDirectory: INSTALL_DIR,
    StandardOutPath: path.join(INSTALL_DIR, 'logs', 'agent.out.log'),
    StandardErrorPath: path.join(INSTALL_DIR, 'logs', 'agent.err.log'),
  }), 'utf8');
}
function macAgentState(label) {
  const r = run('launchctl', ['list', label], 5000);
  if (!r.ok) return null;
  const m = r.out.match(/"PID"\s*=\s*(\d+)/);
  return m ? `running (pid ${m[1]})` : 'loaded';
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
  // macOS：当前会话立即生效；plist 负责登录时设置；zprofile 负责 shell 子进程
  if (value == null) {
    run('launchctl', ['unsetenv', ENV_NAME], 5000);
    removeZprofileLine();
    try { fs.unlinkSync(ENV_PLIST); } catch (e) { /* ignore */ }
    return true;
  }
  const ok = run('launchctl', ['setenv', ENV_NAME, String(value)], 5000).ok;
  appendZprofileLine(String(value));
  fs.mkdirSync(LAUNCH_DIR, { recursive: true });
  fs.writeFileSync(ENV_PLIST, buildPlist(ENV_LABEL, [
    '/bin/launchctl', 'setenv', ENV_NAME, String(value),
  ], { RunAtLoad: true }), 'utf8');
  const loaded = macLoadAgent(ENV_PLIST);
  return ok || loaded;
}

/* ------------------------------------------------------------------ 主流程 */
async function main() {
  if (STATUS) {
    const pid = readPid();
    const health = await getHealth();
    const info = {
      installDir: INSTALL_DIR,
      wbHome: WB_HOME,
      envName: ENV_NAME,
      envValue: getEnvPort() || null,
      daemonPid: pid || null,
      daemonAlive: isAlive(pid) || !!(health && health.pid === pid),
      health,
    };
    if (IS_WIN) {
      info.scheduledTask = getTaskState();
      info.startupScript = fs.existsSync(GUARD_FILE);
    } else {
      info.launchAgents = {
        env: fs.existsSync(ENV_PLIST) ? (macAgentState(ENV_LABEL) || 'installed') : null,
        daemon: fs.existsSync(DAEMON_PLIST) ? (macAgentState(DAEMON_LABEL) || 'installed') : null,
      };
      info.zprofileEntry = fs.existsSync(ZPROFILE) && fs.readFileSync(ZPROFILE, 'utf8').includes(ZPROFILE_MARK);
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

    if (IS_WIN) {
      if (getTaskState()) console.log(unregisterTask() ? `已移除计划任务 ${TASK_NAME}` : `移除计划任务失败，请手动删除 ${TASK_NAME}`);
      if (fs.existsSync(GUARD_FILE)) {
        try { fs.unlinkSync(GUARD_FILE); console.log('已移除开机自启:', GUARD_FILE); } catch (e) { console.log('移除自启失败:', e.message); }
      } else console.log('开机自启未安装');
    } else {
      for (const [plist, label] of [[ENV_PLIST, ENV_LABEL], [DAEMON_PLIST, DAEMON_LABEL]]) {
        if (fs.existsSync(plist)) {
          macUnloadAgent(plist);
          try { fs.unlinkSync(plist); console.log('已移除 LaunchAgent:', plist); } catch (e) { console.log('移除 LaunchAgent 失败:', e.message); }
        }
      }
    }

    const cur = getEnvPort();
    if (cur === ENV_PORT_VALUE || (IS_WIN && cur === String(CDP_PORT))) {
      const ok = setEnvPort(null);
      console.log(ok ? `已移除环境变量 ${ENV_NAME}` : `移除环境变量失败，请手动删除 ${ENV_NAME}`);
    } else if (cur) {
      console.log(`环境变量 ${ENV_NAME}=${cur} 不是本工具写入的，未改动`);
    } else {
      console.log(`环境变量 ${ENV_NAME} 未设置`);
    }
    console.log('卸载完成。程序文件保留在 ' + INSTALL_DIR + '，可手动删除。');
    console.log('正在运行的 WorkBuddy 需要重启一次，调试端口才会关闭。');
    process.exit(0);
  }

  console.log('== 安装 wb-statbar (' + (IS_WIN ? 'Windows' : 'macOS') + ') ==');
  const copied = copyFiles();
  console.log(copied ? `已复制程序到 ${INSTALL_DIR}` : `就地安装（${INSTALL_DIR}）`);

  const prevPort = getEnvPort();
  if (prevPort && prevPort !== ENV_PORT_VALUE) {
    console.log(`注意：环境变量 ${ENV_NAME} 原值为 ${prevPort}（可能属于其它注入工具或旧版本），将改为 ${ENV_PORT_VALUE}`);
  }
  const envOk = setEnvPort(ENV_PORT_VALUE);
  console.log(envOk ? `已设置 ${ENV_NAME}=${ENV_PORT_VALUE}${IS_WIN ? '（随机端口 + 按 profile 自动发现，多实例不再抢端口）' : ''}` : '设置环境变量失败（macOS 请确认 launchctl 可用）');

  let autoStartOk = false;
  if (IS_WIN) {
    try {
      writeGuard();
      console.log('已写入开机自启:', GUARD_FILE);
    } catch (e) { console.log('写入开机自启失败:', e.message); }
    const preHealth = await getHealth();
    const oldPid = readPid() || (preHealth && preHealth.pid) || 0;
    if (oldPid && oldPid !== process.pid) {
      if (isAlive(oldPid) || preHealth) { killPid(oldPid); await sleep(500); }
    }
    autoStartOk = registerTask();
    console.log(autoStartOk ? `已注册计划任务 ${TASK_NAME}（登录自启）并启动` : `注册计划任务失败，改用直接派生守护`);
  } else {
    writeDaemonPlist();
    autoStartOk = macLoadAgent(DAEMON_PLIST);
    console.log(autoStartOk ? `已注册 LaunchAgent ${DAEMON_LABEL}（登录自启）并启动` : `注册 LaunchAgent 失败，改用直接派生守护`);
  }

  let health = autoStartOk ? await waitHealth(8000) : null;
  if (!health) health = await launchDaemon();
  if (health) {
    console.log(`守护进程已启动 (pid ${health.pid})，统计接口 http://127.0.0.1:${API_PORT}/health`);
  } else {
    console.log('守护进程未能在预期时间内就绪，请查看日志:', LOG_FILE);
  }

  console.log('');
  console.log('下一步：把 WorkBuddy 完全退出（含托盘 / 菜单栏图标）后重新打开。');
  console.log('重启后 WorkBuddy 会带调试端口启动，守护进程接管页面，状态条出现在输入框下沿右侧。');
  console.log('卸载：node "' + path.join(INSTALL_DIR, 'setup.mjs') + '" --uninstall');
  process.exit(health ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
