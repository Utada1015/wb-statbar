#!/usr/bin/env node
/* ============================================================================
 * wb-statbar · macOS 常驻 supervisor（纯 Node，供 launchd 直接托管）
 *
 * 职责：自动发现 WorkBuddy 的 CDP 端口（不写死），拉起 agent.mjs；
 *       端口变化 / agent 崩溃时自动重启 agent。
 * 判活用 /health 接口（不用 detached child 的 exitCode，外部 kill 后不可靠）。
 *
 * 设计动机：WorkBuddy 官方更新器重启客户端时会丢 --remote-debugging-port，
 * 且部分版本 CDP 端口是随机的（未必固定 9340/9222）。supervisor 扫描本机
 * 监听端口、认 WorkBuddy 的 app.asar 页面来锁定真实端口，从而扛住重启与端口变化。
 * ========================================================================== */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(DIR, 'logs', 'supervisor.log');
const AGENT_PATH = path.join(DIR, 'agent.mjs');
const WB_HOME = process.env.WB_STATBAR_WB_HOME || path.join(os.homedir(), '.workbuddy');
const API_PORT = Number(process.env.WBSB_API_PORT || 9341);
const TICK_MS = 3000;

function log(msg) {
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${msg}\n`;
  try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, line); } catch (e) { /* ignore */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGet(port, pathname, timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout }, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(b));
    });
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.on('error', () => resolve(''));
  });
}

async function agentAlive() {
  const h = await httpGet(API_PORT, '/health', 800);
  if (!h) return false;
  try { return JSON.parse(h).ok === true; } catch (e) { return false; }
}

// 扫描 lsof 监听端口，探测 /json/list 是否含 WorkBuddy app.asar 页面。
// 并发探测 + 超时保护，避免慢端口卡死主循环。
async function findWbCdp() {
  let ports = [];
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 4000 });
    const seen = new Set();
    for (const line of stdout.split('\n')) {
      const m = line.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/);
      if (m && !seen.has(m[1])) { seen.add(m[1]); ports.push(Number(m[1])); }
    }
  } catch (e) { log('lsof 失败: ' + e.message); return null; }
  const probes = ports.map((p) => httpGet(p, '/json/list', 800).then((body) =>
    body.includes('WorkBuddy.app/Contents/Resources/app.asar') ? p : null));
  const results = await Promise.all(probes);
  return results.find((p) => p !== null) || null;
}

let curPort = null;
let stopping = false;

async function waitApiFree() {
  for (let i = 0; i < 10; i++) {
    if (!(await agentAlive())) return;
    await sleep(250);
  }
}

async function startAgent(port) {
  await waitApiFree();
  const child = spawn(process.execPath, [
    '--disable-warning=ExperimentalWarning', AGENT_PATH,
    '--daemon', '--port', String(port), '--api-port', String(API_PORT), '--wb-home', WB_HOME,
  ], { detached: true, stdio: 'ignore', env: { ...process.env } });
  child.unref();
  curPort = port;
  log(`agent 启动 pid=${child.pid} port=${port}`);
}

process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

log(`supervisor 启动 pid=${process.pid}`);
let errorCount = 0;
while (!stopping) {
  try {
    const [port, alive] = await Promise.all([findWbCdp(), agentAlive()]);
    if (port && (!alive || port !== curPort)) {
      log(`CDP=${port} (prev=${curPort}, alive=${alive}) — 重启 agent`);
      await startAgent(port);
    } else if (!port && alive) {
      log('WorkBuddy 调试端口消失，等待端口恢复');
      curPort = null;
    }
    errorCount = 0;
  } catch (e) {
    errorCount++;
    log(`循环异常(${errorCount}): ${e && e.message}`);
  }
  await sleep(TICK_MS);
}
log('supervisor 退出');
