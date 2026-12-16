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
import http from 'node:http';
import crypto from 'node:crypto';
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
const CDP_PORT = Number(arg('port', process.env.WBSB_CDP_PORT || 9340));
const API_PORT = Number(arg('api-port', process.env.WBSB_API_PORT || 9341));
const WB_HOME = resolveWorkBuddyHome(arg('wb-home', null));
const ONCE = argv.includes('--once');
const STATS_ONLY = argv.includes('--stats');
const EVAL_EXPR = arg('eval', null);
const SESSION_ARG = arg('session', null);
const VERBOSE = argv.includes('--verbose') || argv.includes('-v');
const DAEMON = argv.includes('--daemon') || (!ONCE && !EVAL_EXPR && !STATS_ONLY);
const PID_FILE = path.join(LOG_DIR, 'agent.pid');
const PUSH_INTERVAL = 1500;

const collector = new Collector(WB_HOME);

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
async function listTargets() {
  const list = await httpGetJson(CDP_PORT, '/json/list', 2000);
  return Array.isArray(list) ? list.filter(isAppPage) : [];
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
const apiServer = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (u.pathname === '/health') {
      res.end(JSON.stringify({
        ok: true, name: 'wb-statbar', version: VERSION, pid: process.pid,
        cdpPort: CDP_PORT, apiPort: API_PORT, wbHome: WB_HOME,
      }));
      return;
    }
    if (u.pathname === '/api/stats') {
      const id = u.searchParams.get('id') || collector.getActiveSessionId();
      res.end(JSON.stringify(collector.computeStats(id)));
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
    try { await httpGetJson(CDP_PORT, '/json/version', 1200); return true; } catch (e) {
      if (!warned && ms >= 5000) { log(`等待 WorkBuddy 调试端口 127.0.0.1:${CDP_PORT} …`); warned = true; }
      await sleep(700);
    }
  }
  return false;
}

async function pushOnceTo(conn, cache) {
  const sidRaw = await conn.cdp.evaluate('(window.__wbStatbar && window.__wbStatbar.getSession && window.__wbStatbar.getSession()) || ""');
  let sid = typeof sidRaw === 'string' ? sidRaw.trim() : '';
  if (!/^[A-Za-z0-9_-]{6,}$/.test(sid)) sid = collector.getActiveSessionId();
  let stats = cache.get(sid || '::none');
  if (!stats) { stats = collector.computeStats(sid); cache.set(sid || '::none', stats); }
  await conn.cdp.evaluate('window.__wbStatbar && window.__wbStatbar.update(' + JSON.stringify(stats) + ')');
  return stats;
}

async function main() {
  if (STATS_ONLY) {
    const id = SESSION_ARG || collector.getActiveSessionId();
    console.log(JSON.stringify(collector.computeStats(id), null, 2));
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

  log(`守护启动 pid=${process.pid} version=${VERSION} wbHome=${WB_HOME} 等待调试端口 ${CDP_PORT} …`);
  await waitForPort(Infinity);
  log(`调试端口 ${CDP_PORT} 已就绪，开始接管页面`);

  const conns = new Map(); // targetId -> conn
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lastPushAt = 0;
  let lastInjectRead = 0;
  let portLostLogged = false;

  while (!stopping) {
    let targets = null;
    try {
      targets = await listTargets();
      if (portLostLogged) { log('调试端口恢复'); portLostLogged = false; }
    } catch (e) {
      if (conns.size) {
        for (const [id, c] of conns) { try { c.cdp.close(); } catch (e2) { /* ignore */ } conns.delete(id); }
        log('调试端口断开（WorkBuddy 可能已退出/重启）');
      }
      portLostLogged = true;
      await sleep(1200);
      continue;
    }

    // 清理已消失的 target
    const ids = new Set(targets.map((t) => t.id));
    for (const [id, c] of conns) {
      if (!ids.has(id) || c.cdp.closed) { try { c.cdp.close(); } catch (e) { /* ignore */ } conns.delete(id); }
    }

    // 注入脚本热更新
    if (Date.now() - lastInjectRead > 4000) {
      lastInjectRead = Date.now();
      try {
        const before = INJECT_HASH;
        readInject();
        if (before && before !== INJECT_HASH) {
          log('inject.js 已更新，重建页面连接');
          for (const [id, c] of conns) { try { c.cdp.close(); } catch (e) { /* ignore */ } conns.delete(id); }
        }
      } catch (e) { log('读取 inject.js 失败: ' + e.message); }
    }

    // 接管新页面
    for (const t of targets) {
      const e = conns.get(t.id);
      if (e && !e.cdp.closed && e.hash === INJECT_HASH) continue;
      if (e) { try { e.cdp.close(); } catch (e2) { /* ignore */ } conns.delete(t.id); }
      try {
        const conn = await attach(t);
        conns.set(t.id, conn);
        log(`已接管页面 ${(t.title || '').slice(0, 24)}`);
      } catch (err) {
        log('接管失败:', err.message);
      }
    }

    // 周期推送
    if (Date.now() - lastPushAt >= PUSH_INTERVAL) {
      lastPushAt = Date.now();
      const cache = new Map();
      for (const [id, conn] of conns) {
        try {
          const stats = await pushOnceTo(conn, cache);
          if (VERBOSE) log(`推送 ${stats.sessionId ? stats.sessionId.slice(0, 8) : '-'} rounds=${stats.rounds} steps=${stats.steps} tps=${stats.tps} credits=${stats.credits}`);
        } catch (err) {
          log('推送失败:', err.message);
          if (isContextDead(err)) { try { conn.cdp.close(); } catch (e2) { /* ignore */ } conns.delete(id); }
        }
      }
    }
    await sleep(500);
  }
  try { apiServer.close(); } catch (e) { /* ignore */ }
}

main().catch((e) => {
  log('fatal:', e && e.stack || e);
  process.exit(1);
});
