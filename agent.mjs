#!/usr/bin/env node
/* ============================================================================
 * wb-statbar · 守护进程（Node 22+，零第三方依赖）
 *
 * 做三件事：
 *   1. 只读采集本机会话指标（collector.mjs）：轮次/步数、tok/s、总 token、积分、缓存命中率
 *   2. 本机回环 HTTP：GET /api/stats?id=<sessionId>、GET /health（仅 127.0.0.1）
 *   3. CDP 注入：连接 WorkBuddy 自身的调试端口（WORKBUDDY_REMOTE_DEBUGGING_PORT），
 *      向每个页面注入 inject.js，并每 1.5s 把当前会话指标推给状态条
 *
 * 用法：
 *   node agent.mjs --mcp                  作为 WorkBuddy 用户级 MCP server 常驻（A 方案）：
 *                                         stdio JSON-RPC 应答 + 同时运行守护逻辑；stdin 关闭即退出。
 *                                         默认自动发现 CDP 端口（未显式 --port 时）；若客户端在跑却没有
 *                                         CDP，会安排一次冷启动自重启（见「冷启动自重启」一节）
 *   node agent.mjs --daemon               常驻（默认）
 *   node agent.mjs --once                 只注入并推一次
 *   node agent.mjs --eval "<表达式>"       在客户端页面里执行表达式（调试用）
 *   node agent.mjs --stats [--session id] 打印统计 JSON（不依赖 CDP）
 *   --port 9340 --api-port 9341 --wb-home <path>
 * ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Collector, resolveWorkBuddyHome, VERSION } from './collector.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INJECT_PATH = path.join(__dirname, 'inject.js');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'agent.log');

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return def;
}
const MCP = argv.includes('--mcp');
const RELAUNCH_HELPER = argv.includes('--relaunch-helper');
const PORT_ARG_EXPLICIT = argv.includes('--port');
const PORT_ARG = arg('port', process.env.WBSB_CDP_PORT || 9340);
// --port 0 / auto：不写死端口。同一台机器同时开多个 WorkBuddy 实例时，固定端口会被先启动的实例
// 抢占；把 WORKBUDDY_REMOTE_DEBUGGING_PORT 设为 0 后每个实例各拿一个随机端口，守护扫描本机回环
// 监听端口，用页面 accountSnapshot.uid 与各 profile 账本里的 user_id 匹配，精确锁定每个实例。
// --mcp（A 方案）且未显式 --port 时默认 auto：MCP 进程由 WorkBuddy 拉起，它可能带 0（随机端口）
// 也可能根本没带 env，固定端口没有意义。
const AUTO_PORT = (MCP && !PORT_ARG_EXPLICIT) || String(PORT_ARG).toLowerCase() === 'auto' || String(PORT_ARG) === '0';
let CDP_PORT = AUTO_PORT ? 0 : Number(PORT_ARG);
const API_PORT = Number(arg('api-port', process.env.WBSB_API_PORT || 9341));
const WB_HOME = resolveWorkBuddyHome(arg('wb-home', null));
const ONCE = argv.includes('--once');
const STATS_ONLY = argv.includes('--stats');
const EVAL_EXPR = arg('eval', null);
const SESSION_ARG = arg('session', null);
const EXTRA_HOMES = arg('extra-homes', process.env.WB_STATBAR_EXTRA_HOMES || '');
const VERBOSE = argv.includes('--verbose') || argv.includes('-v');
const DAEMON = !RELAUNCH_HELPER && (argv.includes('--daemon') || (!ONCE && !EVAL_EXPR && !STATS_ONLY));
const PID_FILE = path.join(LOG_DIR, 'agent.pid');
const PUSH_INTERVAL = 1500;

const collector = new Collector(WB_HOME);

// 多 home 自动适配：WorkBuddy 新版客户端会把数据目录迁到 ~/.workbuddy-ai（或其它 .workbuddy*）。
// 页面 DOM 给的 sessionId 只会在真正存着它的那个 home 里找到 session JSONL；
// 主 collector 找不到（session_file_not_found）时，自动在其它候选 home 里兜底。
function discoverOtherHomes(primary) {
  const out = [];
  const seen = new Set();
  try { seen.add(path.resolve(primary)); } catch (e) { /* ignore */ }
  const add = (h) => {
    if (!h) return;
    let r;
    try { r = path.resolve(h); } catch (e) { return; }
    if (seen.has(r)) return;
    if (fs.existsSync(path.join(r, 'workbuddy.db'))) { seen.add(r); out.push(r); }
  };
  const home = os.homedir();
  add(path.join(home, '.workbuddy-ai'));
  try {
    for (const d of fs.readdirSync(home, { withFileTypes: true })) {
      if (d.isDirectory() && /^\.?workbuddy/i.test(d.name)) add(path.join(home, d.name));
    }
  } catch (e) { /* ignore */ }
  for (const h of String(EXTRA_HOMES || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean)) add(h);
  return out;
}
const OTHER_HOMES = discoverOtherHomes(WB_HOME);
const otherCollectors = new Map();
function otherCollector(home) {
  let c = otherCollectors.get(home);
  if (!c) { c = new Collector(home); otherCollectors.set(home, c); }
  return c;
}
// 在主 collector 里算不到该会话时，按其它 home 依次兜底
function computeStatsAny(sid, primary) {
  const first = primary.computeStats(sid);
  if (first && first.ok) return first;
  for (const h of OTHER_HOMES) {
    try {
      const s = otherCollector(h).computeStats(sid);
      if (s && s.ok) return s;
    } catch (e) { /* ignore */ }
  }
  return first;
}

/* ---------------------------------------------------------------- 日志 */
let logFd = null;
function log(...args) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ` + args.map(String).join(' ');
  // --mcp 模式下 stdout 是 JSON-RPC 通道，绝不能混入日志；改走 stderr（WorkBuddy 会收进它的日志）
  if (MCP) { try { process.stderr.write(line + '\n'); } catch (e) { /* ignore */ } }
  else if (!ONCE) console.log(line);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (logFd === null) logFd = fs.openSync(LOG_FILE, 'a');
    fs.writeSync(logFd, line + '\n');
    if (fs.fstatSync(logFd).size > 1_000_000) {
      try { fs.closeSync(logFd); } catch (e) { /* ignore */ }
      logFd = null;
      try { fs.renameSync(LOG_FILE, LOG_FILE.replace('.log', '.1.log')); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* 日志失败不影响主流程 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;

/* ------------------------------------------------------------- 单实例 */
if (DAEMON && !MCP) {
  // 用本机健康接口判重：Windows 上 process.kill(pid, 0) 在本环境偶发阻塞，不用它
  try {
    const h = await httpGetJson(API_PORT, '/health', 900);
    if (h && h.ok && h.pid && h.pid !== process.pid) {
      console.log(`已有守护进程在跑 (pid ${h.pid})，本次退出`);
      process.exit(0);
    }
  } catch (e) { /* 没有在跑的实例 */ }
  writePidFile();
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

let pidHookInstalled = false;
function writePidFile() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
    if (!pidHookInstalled) {
      pidHookInstalled = true;
      process.on('exit', () => {
        try {
          if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
        } catch (e) { /* ignore */ }
      });
    }
  } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------- HTTP */
function httpGetJson(port, pathname, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('bad json')); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------- MCP stdio */
// 最小 MCP server：按行分隔的 JSON-RPC 2.0（MCP stdio 传输规范）。
// stdout 只允许出现 JSON-RPC；stdin 关闭（WorkBuddy 退出）即清理退出。
const MCP_PROTOCOL_VERSION = '2024-11-05';
const mcpState = { started: false, shuttingDown: false };

function mcpSend(msg) {
  try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch (e) { /* 管道已断 */ }
}
function mcpHandleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  if (typeof msg.method !== 'string') return; // 客户端对服务端请求的响应：本服务不发起请求，忽略
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
  if (!hasId) return; // 通知（notifications/initialized、notifications/cancelled…）无需应答
  const id = msg.id;
  if (msg.method === 'initialize') {
    const asked = msg.params && typeof msg.params.protocolVersion === 'string' ? msg.params.protocolVersion : '';
    mcpSend({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: asked || MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'wb-statbar', version: VERSION },
      },
    });
    return;
  }
  if (msg.method === 'ping') { mcpSend({ jsonrpc: '2.0', id, result: {} }); return; }
  if (msg.method === 'tools/list') { mcpSend({ jsonrpc: '2.0', id, result: { tools: [] } }); return; }
  mcpSend({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
}
function mcpHandleLine(line) {
  const s = String(line || '').trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch (e) {
    mcpSend({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(msg)) { for (const m of msg) mcpHandleMessage(m); return; }
  mcpHandleMessage(msg);
}
function startMcpStdio() {
  if (mcpState.started) return;
  mcpState.started = true;
  let buf = '';
  try {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        mcpHandleLine(line.replace(/\r$/, ''));
      }
      if (buf.length > 8 * 1024 * 1024) buf = ''; // 异常输入保护
    });
    process.stdin.on('end', () => { if (buf.trim()) { mcpHandleLine(buf); buf = ''; } mcpShutdown('stdin end'); });
    process.stdin.on('close', () => mcpShutdown('stdin close'));
    process.stdin.on('error', () => mcpShutdown('stdin error'));
    process.stdin.resume();
  } catch (e) {
    log('MCP stdio 启动失败: ' + (e && e.message));
  }
}
function mcpShutdown(why) {
  if (mcpState.shuttingDown) return;
  mcpState.shuttingDown = true;
  stopping = true;
  log(`MCP stdio 结束（${why}），退出`);
  // 不用 process.exit(0)：先让 stdout 里已排队的 JSON-RPC 应答刷出去；主循环最迟 1s 内退出，
  // 进程自然结束（exit code 0）。另设兜底定时器，避免主循环卡住时退不出去。
  setTimeout(() => process.exit(0), 3000).unref();
  try { if (apiServer.listening) apiServer.close(); } catch (e) { /* ignore */ }
  try { if (apiRetryTimer) { clearInterval(apiRetryTimer); apiRetryTimer = null; } } catch (e) { /* ignore */ }
  try {
    for (const inst of daemonInstances || []) {
      for (const [, c] of inst.conns) { try { c.cdp.close(); } catch (e) { /* ignore */ } }
      inst.conns.clear();
    }
  } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------- CDP 客户端 */
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
  }
  connect(timeout = 5000) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket !== 'function') return reject(new Error('当前 Node 不支持 WebSocket（需要 Node 22+）'));
      let ws;
      try { ws = new WebSocket(this.wsUrl); } catch (e) { return reject(e); }
      const timer = setTimeout(() => { try { ws.close(); } catch (e) { /* ignore */ } reject(new Error('ws connect timeout')); }, timeout);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this._bind();
        resolve(this);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('ws error'));
      });
    });
  }
  _bind() {
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'cdp error'));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('ws closed')); }
      this.pending.clear();
    });
  }
  send(method, params = {}, timeout = 8000) {
    if (!this.ws || this.closed) return Promise.reject(new Error('not connected'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout')); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); reject(e); }
    });
  }
  async evaluate(expression, { returnByValue = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue, awaitPromise: false, includeCommandLineAPI: false, silent: true,
    });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || 'evaluate exception');
    }
    return returnByValue ? (r && r.result ? r.result.value : undefined) : r;
  }
  close() { try { this.ws && this.ws.close(); } catch (e) { /* ignore */ } }
}

/* ------------------------------------------------------------- 注入配置 */
let injectSource = '';
let INJECT_HASH = '';
function readInject() {
  const src = fs.readFileSync(INJECT_PATH, 'utf8');
  const h = crypto.createHash('sha1').update(src).digest('hex').slice(0, 12);
  if (h !== INJECT_HASH) {
    INJECT_HASH = h;
    injectSource = src.replaceAll('__WBSB_BUILD__', h);
  }
  return injectSource;
}
const expected = () => VERSION + '#' + INJECT_HASH;
const PROBE = '(() => { try { const r = window.__wbStatbar; return r ? (r.version + "#" + (r.build || "")) : ""; } catch (e) { return ""; } })()';

function isAppPage(t) {
  if (!t || t.type !== 'page') return false;
  const url = t.url || '';
  if (!url || url === 'about:blank') return false;
  if (url.startsWith('devtools://')) return false;
  if (/screenshot-editor|pdfjs|markdown-shared-guest|splash\.html|update-window/.test(url)) return false;
  return /index\.html/.test(url) || /WorkBuddy/i.test(t.title || '');
}
// 从页面 target URL 的 accountSnapshot 取当前登录账号 uid（WorkBuddy 会把 URL 编码多层）
function extractUidFromUrl(url) {
  try {
    let s = String(url || '');
    for (let i = 0; i < 4 && !s.includes('"uid"'); i++) {
      try { s = decodeURIComponent(s); } catch (e) { break; }
    }
    const m = s.match(/"uid"\s*:\s*"([0-9a-fA-F-]{8,})"/);
    if (m) return m[1];
  } catch (e) { /* ignore */ }
  return '';
}
// 本机回环监听端口（macOS 用 lsof，Windows 用 netstat，无需第三方库）
function listListeningPorts() {
  const ports = new Set();
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 4000 });
      for (const line of String(out).split(/\r?\n/)) {
        const m = line.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/);
        if (m) ports.add(Number(m[1]));
      }
    } else {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      for (const line of String(out).split(/\r?\n/)) {
        const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0|\*:\*)\s+\S+\s+\d+/);
        if (m) ports.add(Number(m[1]));
      }
    }
  } catch (e) { /* 端口枚举失败时返回空，下一轮再试 */ }
  return [...ports];
}
// 扫描本机监听端口中带 WorkBuddy CDP 页面的端口，返回 [{ port, uid }]
async function scanWorkBuddyPorts() {
  const ports = listListeningPorts().filter((p) => p !== API_PORT && p !== 9341);
  const results = await Promise.all(ports.map(async (port) => {
    try {
      const list = await httpGetJson(port, '/json/list', 650);
      if (!Array.isArray(list)) return null;
      const pages = list.filter((t) => t && t.type === 'page' && isAppPage(t));
      const page = pages.find((t) => extractUidFromUrl(t.url)) || null;
      if (!page) return null;
      const uid = extractUidFromUrl(page.url);
      return uid ? { port, uid } : null;
    } catch (e) { return null; }
  }));
  return results.filter(Boolean);
}
// CLI 用：为“本 profile”找端口（按 profile 账本里的账号 uid 匹配）
async function discoverPrimaryPort() {
  const uids = new Set();
  try { for (const u of collector.getUserIds()) uids.add(u); } catch (e) { /* ignore */ }
  const found = await scanWorkBuddyPorts();
  const hit = found.find((f) => uids.has(f.uid));
  if (hit) return hit.port;
  // 账本里尚无 uid 信息时，只在仅发现一个 WorkBuddy CDP 端口的情况下兜底采用
  if (!uids.size && found.length === 1) return found[0].port;
  return 0;
}
async function listTargetsOn(port) {
  const list = await httpGetJson(port, '/json/list', 1600);
  return Array.isArray(list) ? list.filter(isAppPage) : [];
}
async function listTargets() {
  if (!CDP_PORT) throw new Error('no cdp port');
  return listTargetsOn(CDP_PORT);
}

function shortHome(home) {
  const parts = String(home).split(/[\\/]/).filter(Boolean);
  const tail = parts.slice(-2).join('/');
  return tail.length > 28 ? '…' + tail.slice(-27) : tail;
}

// 发现同机可用的 WorkBuddy profile（每个 profile 有自己的 workbuddy.db 与 app/DevToolsActivePort）：
//  1) 主 profile（--wb-home）
//  2) 同机其它 profile：真实用户目录下的 .workbuddy、WorkBuddy*\*\ .workbuddy 等
//  3) 显式扩展 --extra-homes / WB_STATBAR_EXTRA_HOMES（path.delimiter 分隔）
function discoverProfileHomes(primary) {
  const out = [];
  const add = (h) => {
    if (!h) return;
    let r;
    try { r = path.resolve(h); } catch (e) { return; }
    if (!out.includes(r) && fs.existsSync(path.join(r, 'workbuddy.db'))) out.push(r);
  };
  add(primary);
  const safeDirs = (dir) => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
    catch (e) { return []; }
  };
  const p = path.resolve(primary);
  // primary 形如 ~/.workbuddy 或 ~/.workbuddy-ai：其父目录即真实用户目录
  const realUserHome = /^\.?workbuddy/i.test(path.basename(p)) ? path.dirname(p) : path.dirname(path.dirname(p));
  add(path.join(realUserHome, '.workbuddy'));
  add(path.join(realUserHome, '.workbuddy-ai'));
  for (const d of safeDirs(realUserHome)) {
    add(path.join(realUserHome, d));
    add(path.join(realUserHome, d, '.workbuddy'));
    if (/^\.?workbuddy/i.test(d)) {
      for (const e of safeDirs(path.join(realUserHome, d))) add(path.join(realUserHome, d, e, '.workbuddy'));
    }
  }
  for (const h of String(EXTRA_HOMES || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean)) add(h);
  return out;
}

async function attach(target) {
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    let regId = null;
    try {
      await cdp.send('Page.enable', {}, 4000);
      const r = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: injectSource }, 12000);
      regId = r && r.identifier;
    } catch (e) { /* 前置脚本失败不致命，后面补注即可 */ }
    const ver = await cdp.evaluate(PROBE);
    if (ver !== expected()) await cdp.evaluate(injectSource, { returnByValue: false });
    const after = await cdp.evaluate(PROBE);
    if (!after) throw new Error('注入后未检测到实例');
    return { cdp, regId, hash: INJECT_HASH, ver: after, at: Date.now() };
  } catch (e) {
    try { cdp.close(); } catch (e2) { /* ignore */ }
    throw e;
  }
}

function isContextDead(err) {
  const m = String(err && err.message || err);
  return /Cannot find context|Execution context was destroyed|Inspected target navigated|Session closed|Target closed|not connected|ws closed|timeout/i.test(m);
}

/* ------------------------------------------------ A 方案：冷启动自重启 */
// 背景：wb-statbar 由 WorkBuddy 作为用户级 MCP server 拉起（--mcp）。如果 WorkBuddy 启动时没带
// WORKBUDDY_REMOTE_DEBUGGING_PORT（开机自启 / 双击启动），它自己不会开 CDP 调试端口，守护就无从
// 注入。此时若确认客户端进程在跑但没有 CDP，安排一个脱离进程树的 helper：优雅退出 WorkBuddy →
// 等它退出（必要时 TERM/KILL）→ `open -na <App> --env WORKBUDDY_REMOTE_DEBUGGING_PORT=0 --env NODE_ENV=development` 重新打开。
// （WorkBuddy 5.14.2 起读取该端口 env 前还要求 isDevToolsEnabled()=NODE_ENV==='development'，
//   详见 RELAUNCH_ENVS 常量注释。）
// 约束：状态文件落盘；冷却 + 每 10 分钟最多 2 次；连续失败熔断 30 分钟；WB_STATBAR_NO_RELAUNCH=1 禁用；
//      WB_STATBAR_RELAUNCH_DRY=1 只记录不真正重启（helper 用）；全过程写 relaunch.log。
const RELAUNCH_DISABLED = ['1', 'true', 'yes'].includes(String(process.env.WB_STATBAR_NO_RELAUNCH || '').toLowerCase());
const RELAUNCH_DRY = ['1', 'true', 'yes'].includes(String(process.env.WB_STATBAR_RELAUNCH_DRY || '').toLowerCase());
const RELAUNCH_GRACE_MS = Number(process.env.WB_STATBAR_RELAUNCH_GRACE_MS || 30000);
const RELAUNCH_WINDOW_MS = 10 * 60 * 1000;
const RELAUNCH_MAX_PER_WINDOW = 2;
const RELAUNCH_MIN_GAP_MS = 60 * 1000;
const RELAUNCH_MAX_FAILURES = 4;
const RELAUNCH_CIRCUIT_MS = 30 * 60 * 1000;
const RELAUNCH_STATE_FILE = path.resolve(arg('state-file', path.join(WB_HOME, 'wb-statbar', 'relaunch-state.json')));
const RELAUNCH_LOG_FILE = path.join(path.dirname(RELAUNCH_STATE_FILE), 'relaunch.log');
const RELAUNCH_ENV_ARG = 'WORKBUDDY_REMOTE_DEBUGGING_PORT=0';
// WorkBuddy 5.14.2 起给调试端口 env 加了门控（反编译 app.asar）：
//   if (isOfficeDevToolsEnabled() && /^\d+$/.test(envPort)) → 追加 --remote-debugging-port
//   isOfficeDevToolsEnabled() = isDevToolsEnabled() || (!isPackagedRuntime() && perfProfiling)
//   isDevToolsEnabled() = (NODE_ENV === 'development') || dev 开关
// 打包版默认 WORKBUDDY_IS_PACKAGED=1 且不设 NODE_ENV → 只带 PORT 会被直接挡掉（5.13.2 无此限制）。
// 所以自重启必须同时带 NODE_ENV=development；macOS 用多个 `--env`，Windows 在 PowerShell 里设两个 $env:。
const RELAUNCH_ENVS = [RELAUNCH_ENV_ARG, 'NODE_ENV=development'];

function relaunchLog(msg) {
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${msg}`;
  try {
    fs.mkdirSync(path.dirname(RELAUNCH_LOG_FILE), { recursive: true });
    fs.appendFileSync(RELAUNCH_LOG_FILE, line + '\n');
  } catch (e) { /* ignore */ }
  log('relaunch: ' + msg);
}
const relaunchDefaultState = () => ({ attempts: [], failures: 0, circuitOpenUntil: 0, lastAttemptAt: 0, settledAttemptAt: 0, lastResult: null });
function readRelaunchState() {
  try {
    const raw = JSON.parse(fs.readFileSync(RELAUNCH_STATE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('bad state');
    const st = { ...relaunchDefaultState(), ...raw };
    if (!Array.isArray(st.attempts)) st.attempts = [];
    return st;
  } catch (e) { return relaunchDefaultState(); }
}
function writeRelaunchState(st) {
  try {
    fs.mkdirSync(path.dirname(RELAUNCH_STATE_FILE), { recursive: true });
    const tmp = RELAUNCH_STATE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, RELAUNCH_STATE_FILE);
  } catch (e) { log('写入自重启状态失败: ' + (e && e.message)); }
}
// 结算 helper 回报 + 熔断判定
function reconcileRelaunchState(st, now) {
  if (st.lastAttemptAt && st.lastAttemptAt > st.settledAttemptAt) {
    const r = st.lastResult;
    if (r && typeof r.at === 'number' && r.at >= st.lastAttemptAt - 1000) {
      st.settledAttemptAt = st.lastAttemptAt;
      st.failures = r.ok ? 0 : (st.failures || 0) + 1;
    } else if (now - st.lastAttemptAt > 150000) {
      st.settledAttemptAt = st.lastAttemptAt; // helper 没回报（崩溃/被杀），按失败计
      st.failures = (st.failures || 0) + 1;
    }
  }
  if (st.failures >= RELAUNCH_MAX_FAILURES && !st.circuitOpenUntil) {
    st.circuitOpenUntil = now + RELAUNCH_CIRCUIT_MS;
    relaunchLog(`连续失败 ${st.failures} 次，熔断 ${Math.round(RELAUNCH_CIRCUIT_MS / 60000)} 分钟`);
  }
  if (st.circuitOpenUntil && now >= st.circuitOpenUntil) { st.circuitOpenUntil = 0; st.failures = 0; }
  return st;
}
function relaunchDecision(st, now) {
  reconcileRelaunchState(st, now);
  st.attempts = st.attempts.filter((t) => typeof t === 'number' && now - t < RELAUNCH_WINDOW_MS);
  if (st.circuitOpenUntil && now < st.circuitOpenUntil) return { ok: false, reason: '熔断中（至 ' + new Date(st.circuitOpenUntil).toISOString() + '）' };
  if (st.attempts.length >= RELAUNCH_MAX_PER_WINDOW) return { ok: false, reason: '10 分钟内已达上限 ' + RELAUNCH_MAX_PER_WINDOW + ' 次' };
  if (st.lastAttemptAt && now - st.lastAttemptAt < RELAUNCH_MIN_GAP_MS) return { ok: false, reason: '冷却中' };
  return { ok: true, reason: 'ok' };
}

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// 候选客户端 .app / .exe：-ai 数据目录优先 WorkBuddy AI.app，其余优先 WorkBuddy.app
function appCandidates() {
  const list = [];
  const ai = /-ai$/i.test(path.basename(WB_HOME));
  if (process.platform === 'win32') {
    const la = process.env.LOCALAPPDATA || '';
    const pf = process.env.ProgramFiles || '';
    const ws = (la ? [path.join(la, 'Programs', 'WorkBuddy AI', 'WorkBuddy AI.exe'), path.join(la, 'Programs', 'WorkBuddy', 'WorkBuddy.exe')] : []);
    const pfws = (pf ? [path.join(pf, 'WorkBuddy AI', 'WorkBuddy AI.exe'), path.join(pf, 'WorkBuddy', 'WorkBuddy.exe')] : []);
    const all = [...(ai ? [...ws, ...pfws] : [...ws.reverse(), ...pfws.reverse()])];
    for (const p of all) if (p && !list.some((x) => x.toLowerCase() === p.toLowerCase())) list.push(p);
    return list;
  }
  const bases = ai ? ['WorkBuddy AI.app', 'WorkBuddy.app'] : ['WorkBuddy.app', 'WorkBuddy AI.app'];
  for (const b of bases) for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
    const p = path.join(dir, b);
    if (!list.includes(p)) list.push(p);
  }
  try {
    for (const d of fs.readdirSync('/Applications')) {
      if (/^WorkBuddy.*\.app$/i.test(d)) { const p = path.join('/Applications', d); if (!list.includes(p)) list.push(p); }
    }
  } catch (e) { /* ignore */ }
  return list;
}
function macBundleId(appPath) {
  try {
    return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(appPath, 'Contents', 'Info.plist')], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch (e) { return ''; }
}
function macPidsByBundle(bundleId) {
  if (!bundleId) return [];
  try {
    const script = 'ObjC.import("AppKit"); function run(argv){ var a=$.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]); var out=[]; for (var i=0;i<a.count;i++) out.push(a.objectAtIndex(i).processIdentifier); return out.join(","); }';
    const out = execFileSync('osascript', ['-l', 'JavaScript', '-e', script, bundleId], { encoding: 'utf8', timeout: 4000 }).trim();
    return out ? out.split(',').map(Number).filter((n) => n > 0) : [];
  } catch (e) { return []; }
}
function pgrepPids(pat) {
  try {
    return execFileSync('pgrep', ['-f', pat], { encoding: 'utf8', timeout: 3000 }).trim().split(/\s+/).map(Number).filter((n) => n > 0);
  } catch (e) { return []; }
}
function winTasklistPids(imageName) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    return out.split(/\r?\n/).map((l) => l.match(/^(.+?)\s+(\d+)\s+/)).filter((m) => m && m[1].trim().toLowerCase() === imageName.toLowerCase()).map((m) => Number(m[2]));
  } catch (e) { return []; }
}
// Windows 主进程 PID（Electron 主进程命令行不带 --type=；renderer / gpu-process / utility / crashpad 等子进程
// 同镜像名但带 --type=…）。tasklist 只按镜像名匹配会把子进程一起算进去——和 macOS 的 "<appPath>/" 前缀 pgrep
// 同类问题：主进程被关后残留同名子进程会让「全部退出」永远等不到，自重启被拖死。PowerShell 查
// Win32_Process.CommandLine 只留主进程；PowerShell 不可用（异常）时返回 null，由调用方退回 tasklist。
function winMainPids(exeName) {
  const q = String(exeName).replaceAll("'", "''");
  const filter = `Name='${q}'`;
  const script = `$p = Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId }; ($p -join ',')`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
    return out ? out.split(',').map(Number).filter((n) => n > 0) : [];
  } catch (e) { return null; }
}
// macOS 主进程 PID：只认主应用的 bundle（NSRunningApplication，不含 FinderSync / Helper 等子进程）。
// 不能用 "<appPath>/" 前缀的 pgrep：会命中 WorkBuddy.app/Contents/PlugIns/... 常驻扩展（FinderSync）、
// Helper、sandbox-center 等，导致永远判定「主程序还在跑」（自重启会被拖死并放弃重开）；而且主程序
// 可执行文件叫 Contents/MacOS/Electron，按进程名查也对不上。仅在读不到 bundle id 时才退回
// /Contents/MacOS/ 主可执行目录兜底。
function macMainPids(appPath, bundleId) {
  const bid = bundleId || (appPath ? macBundleId(appPath) : '');
  if (bid) return macPidsByBundle(bid);
  return appPath ? pgrepPids(escapeRegExp(appPath) + '/Contents/MacOS/') : [];
}
// 当前机器上目标 WorkBuddy 客户端是否在跑 / 安装在哪。running=false 时 appPath 仍返回最可能的安装路径。
function detectClient() {
  if (process.platform === 'win32') {
    const exes = appCandidates();
    for (const exe of exes) {
      const image = path.basename(exe);
      const mains = winMainPids(image);
      const pids = mains === null ? winTasklistPids(image) : mains;
      if (pids.length) return { running: true, appPath: exe, bundleId: '', pids };
    }
    return { running: false, appPath: exes.find((p) => fs.existsSync(p)) || exes[0] || '', bundleId: '', pids: [] };
  }
  const cands = appCandidates().filter((p) => fs.existsSync(p));
  for (const appPath of cands) {
    const bundleId = macBundleId(appPath);
    const pids = macMainPids(appPath, bundleId);
    if (pids.length) return { running: true, appPath, bundleId, pids };
  }
  const appPath = cands[0] || '/Applications/WorkBuddy.app';
  return { running: false, appPath, bundleId: cands.length ? macBundleId(appPath) : '', pids: [] };
}

// 主循环里的观察器：仅在 --mcp（且默认 auto 发现端口）时生效。
let lastWatchAt = 0;
let noCdpSince = 0;
let relaunchNoteAt = 0;
let lastAutoScanFound = 0;
let lastAutoScanAt = 0;
async function relaunchWatch(instances) {
  if (!MCP || !AUTO_PORT || RELAUNCH_DISABLED) return;
  const now = Date.now();
  if (now - lastWatchAt < 5000) return;
  lastWatchAt = now;
  if (instances.some((i) => i.port)) { noCdpSince = 0; return; }
  let found = lastAutoScanFound;
  if (Date.now() - lastAutoScanAt > 10000) {
    try { found = (await scanWorkBuddyPorts()).length; lastAutoScanFound = found; lastAutoScanAt = Date.now(); } catch (e) { found = 0; }
  }
  if (found > 0) { noCdpSince = 0; return; } // 有 CDP 只是还没匹配到账号 uid，不重启
  const client = detectClient();
  if (!client.running) { noCdpSince = 0; return; }
  if (!noCdpSince) {
    noCdpSince = now;
    relaunchLog(`检测到 ${path.basename(client.appPath || 'WorkBuddy')} 在运行但没有调试端口，观察 ${Math.round(RELAUNCH_GRACE_MS / 1000)}s 后视情况自重启`);
    return;
  }
  if (now - noCdpSince < RELAUNCH_GRACE_MS) return;
  const st = readRelaunchState();
  const d = relaunchDecision(st, now);
  if (!d.ok) {
    writeRelaunchState(st);
    if (now - relaunchNoteAt > 60000) { relaunchNoteAt = now; relaunchLog('暂不自重启：' + d.reason); }
    return;
  }
  st.attempts.push(now);
  st.lastAttemptAt = now;
  st.lastResult = null;
  writeRelaunchState(st);
  relaunchLog(`安排第 ${st.attempts.length} 次冷启动自重启（10 分钟内）：${client.appPath || '?'} 在运行但没有 CDP`);
  spawnRelaunchHelper();
  noCdpSince = 0; // 重启完成后重新观察
}
function spawnRelaunchHelper() {
  if (RELAUNCH_DRY) { relaunchLog('干跑：跳过派生 helper'); return; }
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      fileURLToPath(import.meta.url),
      '--relaunch-helper', '--wb-home', WB_HOME, '--state-file', RELAUNCH_STATE_FILE,
    ], { detached: true, stdio: 'ignore', windowsHide: true, env });
    child.unref();
    relaunchLog(`helper 已派生 pid=${child.pid}`);
  } catch (e) {
    relaunchLog('helper 派生失败: ' + (e && e.message));
  }
}

async function waitGone(probe, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (!probe()) return true; await sleep(500); }
  return !probe();
}
function helperRecord(st, ok, detail) {
  st.lastResult = { at: Date.now(), ok, detail: String(detail || '') };
  st.helperPid = process.pid;
  writeRelaunchState(st);
}
async function helperWaitCdp(seconds = 60) {
  const t0 = Date.now();
  while (Date.now() - t0 < seconds * 1000) {
    await sleep(1000);
    try { if ((await scanWorkBuddyPorts()).length > 0) return Math.round((Date.now() - t0) / 1000); } catch (e) { /* ignore */ }
  }
  return -1;
}
async function runRelaunchHelper() {
  const st = readRelaunchState();
  relaunchLog(`helper 启动 pid=${process.pid} platform=${process.platform} wbHome=${WB_HOME} dry=${RELAUNCH_DRY ? 1 : 0}`);
  await sleep(1500); // 先让派生方完成本轮事件循环
  if (process.platform === 'darwin') return helperMac(st);
  if (process.platform === 'win32') return helperWin(st);
  helperRecord(st, false, 'unsupported-platform');
}

async function helperMac(st) {
  const client = detectClient();
  const appPath = client.appPath;
  if (!appPath || !fs.existsSync(appPath)) {
    relaunchLog(`找不到 WorkBuddy.app（${appPath}），放弃`);
    helperRecord(st, false, 'app-not-found');
    return;
  }
  const bundleId = client.bundleId || macBundleId(appPath);
  // 只认主应用的 bundle：FinderSync 扩展 / Helper / sandbox-center 常驻，用 "<appPath>/" 前缀 pgrep 会永远命中
  const running = () => macMainPids(appPath, bundleId).length > 0;
  relaunchLog(`目标 ${appPath}（bundle=${bundleId || '?'}）running=${running()}`);
  if (RELAUNCH_DRY) {
    relaunchLog(`干跑：将执行 osascript quit ${bundleId || path.basename(appPath, '.app')} → 等退出 → open -na ${appPath} ${RELAUNCH_ENVS.map((e) => '--env ' + e).join(' ')}`);
    helperRecord(st, true, 'dry-run');
    return;
  }
  if (running()) {
    // 1) 优雅退出（Apple Event）
    try {
      const expr = bundleId ? `tell application id "${bundleId}" to quit` : `tell application "${path.basename(appPath, '.app')}" to quit`;
      execFileSync('osascript', ['-e', expr], { encoding: 'utf8', timeout: 10000 });
      relaunchLog('已发送优雅退出（osascript quit）');
    } catch (e) { relaunchLog('osascript quit 失败/超时: ' + String((e && (e.stderr || e.message)) || e).slice(0, 160)); }
    let gone = await waitGone(running, 6000);
    if (!gone) {
      // 2) 优雅退出没生效：按 JXA 拿到的主进程 pid 发 SIGTERM，再不行 SIGKILL（只针对该 bundle）
      const pids = macMainPids(appPath, bundleId);
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch (e) { /* ignore */ } }
      relaunchLog(`优雅退出超时，已发送 SIGTERM → pids=${pids.join(',') || '?'}`);
      gone = await waitGone(running, 3000);
      if (!gone) {
        const pids2 = macMainPids(appPath, bundleId);
        for (const pid of pids2) { try { process.kill(pid, 'SIGKILL'); } catch (e) { /* ignore */ } }
        relaunchLog(`SIGTERM 后仍在运行，已发送 SIGKILL → pids=${pids2.join(',') || '?'}`);
        gone = await waitGone(running, 5000);
      }
    }
    if (!gone) { relaunchLog('旧客户端未能退出，放弃本次自重启'); helperRecord(st, false, 'quit-timeout'); return; }
  }
  // 3) 带 env 重新打开：--env 让 WorkBuddy 拿到 WORKBUDDY_REMOTE_DEBUGGING_PORT=0 与 NODE_ENV=development
  //    （5.14.2+ 的 devtools 门控要求 NODE_ENV=development 才会读取调试端口；随机端口由守护自动发现）
  try {
    const envArgs = RELAUNCH_ENVS.flatMap((e) => ['--env', e]);
    const out = execFileSync('open', ['-na', appPath, ...envArgs], { encoding: 'utf8', timeout: 15000 });
    relaunchLog(`已重新打开 ${appPath}${out && out.trim() ? '：' + out.trim() : ''}`);
  } catch (e) {
    relaunchLog(`open -na --env 失败: ${String((e && (e.stderr || e.message)) || e).slice(0, 200)}`);
    helperRecord(st, false, 'open-failed');
    return;
  }
  // 4) 等待新客户端的 CDP 就绪
  const secs = await helperWaitCdp(60);
  if (secs >= 0) { relaunchLog(`新客户端调试端口已就绪（${secs}s）`); helperRecord(st, true, 'cdp-ready'); }
  else { relaunchLog('重新打开后 60s 内未发现调试端口'); helperRecord(st, false, 'cdp-timeout'); }
}

// Windows 分支：逻辑与 macOS 对齐（优雅关闭 → 等待 → 强杀兜底 → PowerShell 带 env 启动）。
// 只认 Electron 主进程（winMainPids：命令行不带 --type= 的那个），不被同名 renderer / gpu / utility 子进程拖住；
// 本机为 macOS，Windows 真机未实测；路径 / 引号均按 PowerShell 单引号规则转义。
async function helperWin(st) {
  const client = detectClient();
  const exe = client.appPath;
  if (!exe) { relaunchLog('找不到 WorkBuddy.exe，放弃'); helperRecord(st, false, 'app-not-found'); return; }
  const image = path.basename(exe);
  const mainPids = () => { const p = winMainPids(image); return p === null ? winTasklistPids(image) : p; };
  relaunchLog(`目标 ${exe}（${image}）主进程 running=${mainPids().length > 0}`);
  if (RELAUNCH_DRY) {
    relaunchLog(`干跑：将执行 taskkill /PID <主进程>（优雅）→ 等退出 → taskkill /PID <主进程> /T /F → PowerShell 带 env（${RELAUNCH_ENVS.join(', ')}）启动 ${exe}`);
    helperRecord(st, true, 'dry-run');
    return;
  }
  const taskkill = (pid, extra) => {
    try { execFileSync('taskkill', ['/PID', String(pid), ...extra], { windowsHide: true, timeout: 10000 }); } catch (e) { /* 可能已退出 */ }
  };
  const first = mainPids();
  if (first.length) {
    for (const pid of first) taskkill(pid, []); // 优雅关闭（不带 /F：向主窗口发 WM_CLOSE）
    let gone = await waitGone(() => mainPids().length > 0, 6000);
    if (!gone) {
      const left = mainPids();
      for (const pid of left) taskkill(pid, ['/T', '/F']);
      relaunchLog(`优雅退出超时，已强制结束主进程 → pids=${left.join(',') || '?'}`);
      gone = await waitGone(() => mainPids().length > 0, 5000);
    }
    if (!gone) { relaunchLog('旧客户端未能退出，放弃本次自重启'); helperRecord(st, false, 'quit-timeout'); return; }
  }
  const q = (s) => String(s).replaceAll("'", "''");
  const script = `$env:WORKBUDDY_REMOTE_DEBUGGING_PORT='0'; $env:NODE_ENV='development'; Start-Process -FilePath '${q(exe)}'`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000 });
    relaunchLog(`已通过 PowerShell 带 env 重新打开 ${exe}`);
  } catch (e) {
    relaunchLog('PowerShell 重新打开失败: ' + String((e && e.message) || e).slice(0, 200));
    helperRecord(st, false, 'open-failed');
    return;
  }
  const secs = await helperWaitCdp(60);
  if (secs >= 0) { relaunchLog(`新客户端调试端口已就绪（${secs}s）`); helperRecord(st, true, 'cdp-ready'); }
  else { relaunchLog('重新打开后 60s 内未发现调试端口'); helperRecord(st, false, 'cdp-timeout'); }
}

/* ------------------------------------------------------------- 统计 HTTP */
let daemonInstances = null;
let apiOwned = false;
let apiRetryTimer = null;
function scheduleApiRetry() {
  if (apiRetryTimer) return;
  apiRetryTimer = setInterval(() => {
    if (apiOwned || mcpState.shuttingDown || stopping) return;
    try { apiServer.close(); } catch (e) { /* ignore */ }
    try { apiServer.listen(API_PORT, '127.0.0.1'); } catch (e) { /* listen 错误走 error 事件 */ }
  }, 15000);
}
const apiServer = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (u.pathname === '/health') {
      const list = daemonInstances
        ? daemonInstances.map((i) => ({ wbHome: i.home, label: i.label, cdpPort: i.port || null, pages: i.conns.size }))
        : [];
      const primary = daemonInstances && (daemonInstances.find((i) => i.isPrimary) || daemonInstances[0]);
      res.end(JSON.stringify({
        ok: true, name: 'wb-statbar', version: VERSION, pid: process.pid,
        cdpPort: primary ? (primary.port || null) : (CDP_PORT || null), autoPort: AUTO_PORT,
        apiPort: API_PORT, wbHome: WB_HOME, profiles: list.length, instances: list,
      }));
      return;
    }
    if (u.pathname === '/api/stats') {
      const homeParam = u.searchParams.get('home');
      const col = homeParam ? new Collector(homeParam) : collector;
      const id = u.searchParams.get('id') || col.getActiveSessionId();
      res.end(JSON.stringify(col.computeStats(id)));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  } catch (e) {
    res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
  }
});

/* ------------------------------------------------------------- 主流程 */
async function waitForPort(ms) {
  const t0 = Date.now();
  let warned = false;
  while (Date.now() - t0 < ms) {
    if (AUTO_PORT) {
      const p = await discoverPrimaryPort();
      if (p) { CDP_PORT = p; return true; }
    } else if (CDP_PORT) {
      try { await httpGetJson(CDP_PORT, '/json/version', 1200); return true; } catch (e) { /* 还没就绪 */ }
    }
    if (!warned && ms >= 5000) {
      log(AUTO_PORT ? '等待 WorkBuddy 调试端口（扫描本机回环端口并匹配本 profile 账号 uid）…' : `等待 WorkBuddy 调试端口 127.0.0.1:${CDP_PORT} …`);
      warned = true;
    }
    await sleep(700);
  }
  return false;
}

async function pushOnceTo(conn, cache, col = collector) {
  // 一次求值同时拿当前会话 id 与是否处于新建任务 / 首页
  const probeRaw = await conn.cdp.evaluate('JSON.stringify((()=>{try{const s=window.__wbStatbar;if(!s)return {sid:"",home:false};return {sid:s.getSession?s.getSession():"",home:!!(s.isHome&&s.isHome())};}catch(e){return {sid:"",home:false};}})())');
  let sid = '', home = false;
  try { const o = JSON.parse(probeRaw || '{}'); sid = String(o.sid || '').trim(); home = !!o.home; } catch (e) { /* ignore */ }
  if (!/^[A-Za-z0-9_-]{6,}$/.test(sid)) {
    // 没有确定的当前会话（首页 / 新建任务 / 页面尚未渲染出会话）：
    // 不能回退到“最近活跃会话”，否则会把另一个会话或后台会话的数据显示在当前界面上。
    // 推空状态让状态条保持隐藏，等页面给出当前会话 id 后下一轮推送自然恢复。
    const stats = { ok: false, reason: home ? 'new_conversation' : 'session_unknown' };
    await conn.cdp.evaluate('window.__wbStatbar && window.__wbStatbar.update(' + JSON.stringify(stats) + ')');
    return stats;
  }
  let stats = cache.get(sid || '::none');
  if (!stats) { stats = computeStatsAny(sid, col); cache.set(sid || '::none', stats); }
  await conn.cdp.evaluate('window.__wbStatbar && window.__wbStatbar.update(' + JSON.stringify(stats) + ')');
  return stats;
}

// 构造守护实例列表：固定端口模式只有主 profile 一个实例；
// 自动发现模式为每个发现的 profile 建一个实例（各自的 collector / 端口 / 页面连接）。
function makeDaemonInstances() {
  if (!AUTO_PORT) {
    return [{ home: WB_HOME, label: shortHome(WB_HOME), collector, port: CDP_PORT, conns: new Map(), lostLogged: false, isPrimary: true, uids: new Set() }];
  }
  const homes = discoverProfileHomes(WB_HOME);
  if (!homes.length) homes.push(WB_HOME);
  return homes.map((home, i) => {
    const col = i === 0 ? collector : new Collector(home);
    let uids = [];
    try { uids = col.getUserIds(); } catch (e) { /* ignore */ }
    return {
      home, label: shortHome(home), collector: col,
      port: 0, conns: new Map(), lostLogged: false, isPrimary: i === 0,
      uids: new Set(uids),
    };
  });
}

async function main() {
  if (RELAUNCH_HELPER) {
    await runRelaunchHelper();
    return;
  }
  if (MCP) {
    startMcpStdio(); // 先挂上 stdio JSON-RPC：守护初始化期间 WorkBuddy 发来的 initialize 也能立刻应答
    await sleep(50); // 让首帧 initialize 先被处理，再做后面的同步初始化（读 profile 账本等）
  }

  if (STATS_ONLY) {
    const id = SESSION_ARG || collector.getActiveSessionId();
    console.log(JSON.stringify(computeStatsAny(id, collector), null, 2));
    return;
  }

  if (EVAL_EXPR) {
    if (!(await waitForPort(15000))) { console.error('调试端口未开放，无法执行表达式'); process.exit(2); }
    const targets = await listTargets();
    if (!targets.length) { console.error('没有找到 WorkBuddy 页面 target'); process.exit(2); }
    let lastErr = null;
    for (const t of targets) {
      const cdp = new Cdp(t.webSocketDebuggerUrl);
      try {
        await cdp.connect();
        const v = await cdp.evaluate(EVAL_EXPR);
        console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
        cdp.close();
        return;
      } catch (e) { lastErr = e; try { cdp.close(); } catch (e2) { /* ignore */ } }
    }
    console.error('evaluate 失败: ' + (lastErr && lastErr.message));
    process.exit(1);
  }

  readInject();

  if (ONCE) {
    if (!(await waitForPort(15000))) { console.error(`端口 ${CDP_PORT} 未开放`); process.exit(2); }
    const targets = await listTargets();
    if (!targets.length) { console.error('没有找到 WorkBuddy 页面 target'); process.exit(2); }
    const cache = new Map();
    let n = 0;
    for (const t of targets) {
      try {
        const conn = await attach(t);
        const stats = await pushOnceTo(conn, cache);
        conn.cdp.close();
        n++;
        console.log(`已注入并推送 ${(t.title || '').slice(0, 24)} -> rounds=${stats.rounds} steps=${stats.steps} tps=${stats.tps} tok=${stats.totalTokens} credits=${stats.credits} cache=${stats.cacheHitRate}`);
      } catch (e) {
        console.error('注入失败:', e.message);
      }
    }
    process.exit(n > 0 ? 0 : 1);
  }

  /* ------------------------------------------------------ 守护模式 */
  apiServer.on('listening', () => {
    apiOwned = true;
    log(`统计接口就绪 http://127.0.0.1:${API_PORT}/health`);
    if (MCP) writePidFile(); // MCP 进程只有真正拿到统计接口才算守护实例（卸载时按 pid 文件停它）
  });
  apiServer.on('error', (e) => {
    log('统计接口监听失败: ' + e.message);
    if (e && e.code === 'EADDRINUSE') {
      // 非 MCP：端口被占说明已有实例在跑，直接让位退出
      if (!MCP) process.exit(0);
      // A 方案：本进程是 WorkBuddy 拉起的 MCP server，不能因端口被占退出。
      // 降级为纯 MCP（仍正常应答 stdio），并每 15s 重试监听；原实例退出后自动接管守护。
      apiOwned = false;
      log(`统计接口 ${API_PORT} 被其它 wb-statbar 实例占用，本进程降级为纯 MCP server，稍后重试接管`);
      scheduleApiRetry();
    }
  });
  try { apiServer.listen(API_PORT, '127.0.0.1'); } catch (e) { log('统计接口 listen 异常: ' + (e && e.message)); }

  const instances = makeDaemonInstances();
  daemonInstances = instances;
  const profileList = instances.map((i) => i.label).join(' | ');
  if (AUTO_PORT) {
    log(`${MCP ? 'MCP 守护' : '守护'}启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 自动发现各 profile 调试端口（扫描回环端口 + 页面账号 uid 匹配），profiles=${instances.length}（${profileList}）`);
    log(`等待 profile 启动（${instances.map((i) => `${i.label} uid=${[...i.uids].map((u) => String(u).slice(0, 8)).join(',') || '?'}`).join(' ; ')}）…`);
  } else if (MCP) {
    // MCP 模式不能阻塞在等待端口上（stdio 必须随时可用），交给主循环轮询
    log(`MCP 守护启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 固定调试端口 ${CDP_PORT}`);
  } else {
    log(`守护启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 等待调试端口 ${CDP_PORT} …`);
    await waitForPort(Infinity);
    log(`调试端口 ${CDP_PORT} 已就绪，开始接管页面`);
  }

  const stop = () => { stopping = true; };
  if (MCP) {
    // WorkBuddy 退出时先关 stdin（mcpShutdown → exit(0)）；被直接终止时走信号
    process.on('SIGINT', () => mcpShutdown('SIGINT'));
    process.on('SIGTERM', () => mcpShutdown('SIGTERM'));
  } else {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  const closeConns = (inst) => {
    for (const [id, c] of inst.conns) { try { c.cdp.close(); } catch (e2) { /* ignore */ } inst.conns.delete(id); }
  };

  let lastPushAt = 0;
  let lastInjectRead = 0;
  let lastScanAt = 0;

  while (!stopping) {
    // 0) --mcp 降级态：统计接口被另一个 wb-statbar 实例占用。不重复注入页面，只保持 MCP 应答；
    //    scheduleApiRetry 会定期重试接管，接管成功后 apiOwned=true 自动恢复完整守护。
    if (MCP && !apiOwned) {
      await sleep(1000);
      continue;
    }

    // 1) 自动发现模式：扫描本机 WorkBuddy CDP 端口，用页面 accountSnapshot.uid 匹配各 profile 的账号 uid
    if (AUTO_PORT) {
      const anyMissing = instances.some((i) => !i.port || i.conns.size === 0);
      const interval = anyMissing ? 1800 : 5000;
      if (Date.now() - lastScanAt >= interval) {
        lastScanAt = Date.now();
        let found = [];
        try { found = await scanWorkBuddyPorts(); } catch (e) { found = []; }
        lastAutoScanFound = found.length;
        lastAutoScanAt = Date.now();
        // 还没匹配到端口的 profile：刷新一次账本里的 uid（可能在应用里刚切换过账号）
        for (const inst of instances) {
          if (inst.port) continue;
          try { for (const u of inst.collector.getUserIds()) inst.uids.add(u); } catch (e) { /* ignore */ }
        }
        const claimed = new Set();
        for (const inst of instances) {
          let hit = null;
          for (const f of found) { if (f.uid && inst.uids.has(f.uid)) { hit = f; break; } }
          // 账本里还没有任何 uid 的 profile：仅当只剩一个未认领端口时兜底
          if (!hit && !inst.uids.size) {
            const rest = found.filter((f) => !claimed.has(f.port));
            if (rest.length === 1) hit = rest[0];
          }
          const newPort = hit ? hit.port : 0;
          if (hit) claimed.add(hit.port);
          if (newPort !== inst.port) {
            const old = inst.port;
            if (inst.conns.size) closeConns(inst);
            inst.port = newPort;
            inst.lostLogged = false;
            if (newPort) log(`[${inst.label}] 发现调试端口 ${newPort}（uid=${hit.uid.slice(0, 8)}…）${old ? `（旧 ${old}）` : ''}`);
            else if (old) log(`[${inst.label}] WorkBuddy 调试端口消失`);
          }
        }
      }
    }

    // 2) 注入脚本热更新（全局一次）
    if (Date.now() - lastInjectRead > 4000) {
      lastInjectRead = Date.now();
      try {
        const before = INJECT_HASH;
        readInject();
        if (before && before !== INJECT_HASH) {
          log('inject.js 已更新，重建页面连接');
          for (const inst of instances) closeConns(inst);
        }
      } catch (e) { log('读取 inject.js 失败: ' + e.message); }
    }

    // 3) 每个实例：列 target、清理失效连接、接管新页面
    for (const inst of instances) {
      if (!inst.port) continue;
      let targets;
      try {
        targets = await listTargetsOn(inst.port);
      } catch (e) {
        if (inst.conns.size) {
          closeConns(inst);
          log(`[${inst.label}] 调试端口断开（WorkBuddy 可能已退出/重启）`);
        }
        inst.lostLogged = true;
        continue;
      }
      if (inst.lostLogged) { log(`[${inst.label}] 调试端口恢复`); inst.lostLogged = false; }
      const ids = new Set(targets.map((t) => t.id));
      for (const [id, c] of inst.conns) {
        if (!ids.has(id) || c.cdp.closed) { try { c.cdp.close(); } catch (e) { /* ignore */ } inst.conns.delete(id); }
      }
      for (const t of targets) {
        const e = inst.conns.get(t.id);
        if (e && !e.cdp.closed && e.hash === INJECT_HASH) continue;
        if (e) { try { e.cdp.close(); } catch (e2) { /* ignore */ } inst.conns.delete(t.id); }
        try {
          const conn = await attach(t);
          inst.conns.set(t.id, conn);
          log(`[${inst.label}] 已接管页面 ${(t.title || '').slice(0, 24)}`);
        } catch (err) {
          log(`[${inst.label}] 接管失败:`, err.message);
        }
      }
    }

    // 4) 周期推送（每个实例用各自 profile 的 collector 计算）
    if (Date.now() - lastPushAt >= PUSH_INTERVAL) {
      lastPushAt = Date.now();
      for (const inst of instances) {
        if (!inst.conns.size) continue;
        const cache = new Map();
        for (const [id, conn] of inst.conns) {
          try {
            const stats = await pushOnceTo(conn, cache, inst.collector);
            if (VERBOSE) log(`[${inst.label}] 推送 ${stats.sessionId ? stats.sessionId.slice(0, 8) : '-'} rounds=${stats.rounds} steps=${stats.steps} tps=${stats.tps} credits=${stats.credits}`);
          } catch (err) {
            log(`[${inst.label}] 推送失败:`, err.message);
            if (isContextDead(err)) { try { conn.cdp.close(); } catch (e2) { /* ignore */ } inst.conns.delete(id); }
          }
        }
      }
    }

    // 5) A 方案：客户端在跑但没有 CDP 时，按冷却/限流/熔断策略安排一次冷启动自重启
    await relaunchWatch(instances);

    await sleep(AUTO_PORT ? 700 : 500);
  }

  try { apiServer.close(); } catch (e) { /* ignore */ }
}

main().catch((e) => {
  log('fatal:', e && e.stack || e);
  process.exit(1);
});
