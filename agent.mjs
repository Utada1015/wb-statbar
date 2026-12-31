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
import { execFileSync } from 'node:child_process';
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
const PORT_ARG = arg('port', process.env.WBSB_CDP_PORT || 9340);
// --port 0 / auto：不写死端口。同一台机器同时开多个 WorkBuddy 实例时，固定端口会被先启动的实例
// 抢占；把 WORKBUDDY_REMOTE_DEBUGGING_PORT 设为 0 后每个实例各拿一个随机端口，守护扫描本机回环
// 监听端口，用页面 accountSnapshot.uid 与各 profile 账本里的 user_id 匹配，精确锁定每个实例。
const AUTO_PORT = String(PORT_ARG).toLowerCase() === 'auto' || String(PORT_ARG) === '0';
let CDP_PORT = AUTO_PORT ? 0 : Number(PORT_ARG);
const API_PORT = Number(arg('api-port', process.env.WBSB_API_PORT || 9341));
const WB_HOME = resolveWorkBuddyHome(arg('wb-home', null));
const ONCE = argv.includes('--once');
const STATS_ONLY = argv.includes('--stats');
const EVAL_EXPR = arg('eval', null);
const SESSION_ARG = arg('session', null);
const EXTRA_HOMES = arg('extra-homes', process.env.WB_STATBAR_EXTRA_HOMES || '');
const VERBOSE = argv.includes('--verbose') || argv.includes('-v');
const DAEMON = argv.includes('--daemon') || (!ONCE && !EVAL_EXPR && !STATS_ONLY);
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
  if (!ONCE) console.log(line);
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

/* ------------------------------------------------------------- 单实例 */
if (DAEMON) {
  // 用本机健康接口判重：Windows 上 process.kill(pid, 0) 在本环境偶发阻塞，不用它
  try {
    const h = await httpGetJson(API_PORT, '/health', 900);
    if (h && h.ok && h.pid && h.pid !== process.pid) {
      console.log(`已有守护进程在跑 (pid ${h.pid})，本次退出`);
      process.exit(0);
    }
  } catch (e) { /* 没有在跑的实例 */ }
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
    const clean = () => {
      try {
        if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
      } catch (e) { /* ignore */ }
    };
    process.on('exit', clean);
  } catch (e) { /* ignore */ }
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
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

/* ------------------------------------------------------------- 统计 HTTP */
let daemonInstances = null;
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
  let apiStarted = false;
  apiServer.on('error', (e) => {
    log('统计接口监听失败: ' + e.message);
    // 端口被占说明已有实例在跑（开机任务与启动脚本同时拉起时会撞上），直接让位退出
    if (e && e.code === 'EADDRINUSE') process.exit(0);
  });
  apiServer.listen(API_PORT, '127.0.0.1', () => {
    apiStarted = true;
    log(`统计接口就绪 http://127.0.0.1:${API_PORT}/health`);
  });

  const instances = makeDaemonInstances();
  daemonInstances = instances;
  const profileList = instances.map((i) => i.label).join(' | ');
  if (AUTO_PORT) {
    log(`守护启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 自动发现各 profile 调试端口（扫描回环端口 + 页面账号 uid 匹配），profiles=${instances.length}（${profileList}）`);
    log(`等待 profile 启动（${instances.map((i) => `${i.label} uid=${[...i.uids].map((u) => String(u).slice(0, 8)).join(',') || '?'}`).join(' ; ')}）…`);
  } else {
    log(`守护启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 等待调试端口 ${CDP_PORT} …`);
    await waitForPort(Infinity);
    log(`调试端口 ${CDP_PORT} 已就绪，开始接管页面`);
  }

  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const closeConns = (inst) => {
    for (const [id, c] of inst.conns) { try { c.cdp.close(); } catch (e2) { /* ignore */ } inst.conns.delete(id); }
  };

  let lastPushAt = 0;
  let lastInjectRead = 0;
  let lastScanAt = 0;

  while (!stopping) {
    // 1) 自动发现模式：扫描本机 WorkBuddy CDP 端口，用页面 accountSnapshot.uid 匹配各 profile 的账号 uid
    if (AUTO_PORT) {
      const anyMissing = instances.some((i) => !i.port || i.conns.size === 0);
      const interval = anyMissing ? 1800 : 5000;
      if (Date.now() - lastScanAt >= interval) {
        lastScanAt = Date.now();
        let found = [];
        try { found = await scanWorkBuddyPorts(); } catch (e) { found = []; }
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
    await sleep(AUTO_PORT ? 700 : 500);
  }

  try { apiServer.close(); } catch (e) { /* ignore */ }
}

main().catch((e) => {
  log('fatal:', e && e.stack || e);
  process.exit(1);
});
