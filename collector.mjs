/* ============================================================================
 * wb-statbar · 本机会话指标采集（只读）
 *
 * 数据来源：
 *   1) <workbuddy-home>/projects/<cwd-hash>/<sessionId>.jsonl   会话过程日志
 *      - 轮次：type=message 且 role=user 的记录数
 *      - 步数：(providerData.conversationRequestId, providerData.stepSeq) 去重
 *      - Token：各步 providerData.rawUsage（prompt / completion / cache hit）
 *      - tok/s：Σ 输出 token ÷ Σ 单步生成耗时（上一条工具结果/用户消息 → 本步最后一条记录）
 *   2) <workbuddy-home>/projects/<cwd>/<sessionId>/subagents/agent-*.jsonl   子代理 / 团队成员会话日志
 *      - Token 与积分（rawUsage.credit）：增量读取并并入会话合计（轮次/步数/tok/s 仍只算主会话）
 *   3) <workbuddy-home>/workbuddy.db  sessions + session_usage
 *      - 积分：主会话取 session_usage.credit_json 各请求之和，再加子代理 JSONL 的 rawUsage.credit 合计
 *      - 状态：sessions.status（working 时状态点为呼吸态）
 *
 * 全部只读：数据库用 readOnly 打开，日志只读追加；不联网、不写入任何会话文件。
 * ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const VERSION = '1.0.0';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (e) {
  DatabaseSync = null;
}

export function resolveWorkBuddyHome(explicit) {
  const cands = [];
  if (explicit) cands.push(explicit);
  if (process.env.WB_STATBAR_WB_HOME) cands.push(process.env.WB_STATBAR_WB_HOME);
  if (process.env.WORKBUDDY_HOME) cands.push(process.env.WORKBUDDY_HOME);
  cands.push(path.join(os.homedir(), '.workbuddy'));
  cands.push(path.join(process.env.USERPROFILE || '', '.workbuddy'));
  for (const c of cands) {
    if (c && fs.existsSync(path.join(c, 'workbuddy.db'))) return c;
  }
  return cands.find(Boolean) || path.join(os.homedir(), '.workbuddy');
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : 0));
const round = (v, d = 2) => {
  if (v == null || !Number.isFinite(v)) return null;
  const m = 10 ** d;
  return Math.round(v * m) / m;
};

function extractUsage(d, pd) {
  // 1) 模型步原始 usage（最完整：同时带 prompt_cache_hit_tokens）
  const raw = pd.rawUsage;
  if (raw && typeof raw === 'object' && (raw.prompt_tokens != null || raw.input_tokens != null || raw.completion_tokens != null)) {
    const input = num(raw.prompt_tokens ?? raw.input_tokens);
    const output = num(raw.completion_tokens ?? raw.output_tokens);
    let cached = raw.prompt_cache_hit_tokens;
    if (cached == null) cached = raw.cache_read_input_tokens;
    if (cached == null && raw.prompt_tokens_details) cached = raw.prompt_tokens_details.cached_tokens;
    if (input + output + num(cached) <= 0) return null;
    return { input, output, cached: Math.min(num(cached), input), credit: raw.credit != null ? num(raw.credit) : null };
  }
  // 2) 规范化 usage（部分记录只带这一份）
  const u = pd.usage;
  if (u && typeof u === 'object' && (u.inputTokens != null || u.outputTokens != null)) {
    const input = num(u.inputTokens);
    const output = num(u.outputTokens);
    let cached = 0;
    if (Array.isArray(u.inputTokensDetails)) {
      for (const x of u.inputTokensDetails) cached += num(x && x.cached_tokens);
    }
    if (!cached && u.cachedReadTokens != null) cached = num(u.cachedReadTokens);
    if (input + output + cached <= 0) return null;
    return { input, output, cached: Math.min(cached, input), credit: null };
  }
  // 3) 消息级 usage（message.usage）
  if (d.type === 'message' && d.message && d.message.usage) {
    const m = d.message.usage;
    const input = num(m.input_tokens ?? m.inputTokens);
    const output = num(m.output_tokens ?? m.outputTokens);
    let cached = m.cache_read_input_tokens ?? m.prompt_cache_hit_tokens ?? 0;
    if (!cached && Array.isArray(m.input_tokens_details)) {
      for (const x of m.input_tokens_details) cached += num(x && x.cached_tokens);
    }
    if (input + output + num(cached) <= 0) return null;
    return { input, output, cached: Math.min(num(cached), input), credit: null };
  }
  return null;
}

function newState(file) {
  return {
    file,
    offset: 0,
    remainder: Buffer.alloc(0),
    rounds: 0,
    steps: new Map(),      // key=`${req}::${seq}` -> { start, end, usage, hasCredit }，用于步数与 tok/s
    reqs: new Map(),       // key=conversationRequestId -> { input, cached, output }，用于 token 总量/缓存率
    credits: 0,            // Σ providerData.rawUsage.credit（按 step 去重；主会话以 DB 账本为准，子代理用它求和）
    boundary: null,
    contextUsage: null,    // 最近一条 context-usage 的 usageByCategory（官方上下文分项）
    lastModel: '',         // 最近一次模型调用的名称
    freshInput: null,      // 最近一步的非缓存输入 token（prompt_cache_miss_tokens）
  };
}

function resetState(st) {
  st.offset = 0;
  st.remainder = Buffer.alloc(0);
  st.rounds = 0;
  st.steps = new Map();
  st.reqs = new Map();
  st.credits = 0;
  st.boundary = null;
  st.contextUsage = null;
  st.lastModel = '';
  st.freshInput = null;
}

function consumeRecord(st, d) {
  if (!d || typeof d !== 'object') return;
  const type = d.type;
  const ts = num(d.timestamp);
  const pd = d.providerData && typeof d.providerData === 'object' ? d.providerData : null;

  if (type === 'message' && d.role === 'user') {
    st.rounds += 1;
    st.boundary = ts || st.boundary;
    return;
  }
  if (type === 'function_call_result') {
    st.boundary = ts || st.boundary;
    return;
  }
  // 官方上下文分项快照（systemPrompt / conversation / tools / mcp / skills）
  if (type === 'context-usage' && d.usageByCategory && typeof d.usageByCategory === 'object') {
    st.contextUsage = d.usageByCategory;
    return;
  }
  const isStepRecord = type === 'reasoning' || type === 'function_call' || (type === 'message' && d.role === 'assistant');
  if (!isStepRecord || !pd) return;
  const req = pd.conversationRequestId;
  const seq = pd.stepSeq;
  if (req == null || seq == null) return;
  const key = `${req}::${seq}`;
  let step = st.steps.get(key);
  if (!step) {
    step = { start: st.boundary != null ? st.boundary : ts, end: ts, usage: null };
    st.steps.set(key, step);
  } else {
    if (ts && (!step.end || ts > step.end)) step.end = ts;
  }
  if (st.boundary == null || !step.start) step.start = st.boundary != null ? st.boundary : ts;
  if (ts) st.boundary = ts;
  const usage = extractUsage(d, pd);
  if (usage) {
    step.usage = usage;
    step.model = pd.model || pd.requestModelName || pd.requestModelId || step.model;
    if (ts) st.lastModel = step.model || st.lastModel;
    if (pd.rawUsage) {
      const miss = num(pd.rawUsage.prompt_cache_miss_tokens);
      if (miss > 0) st.freshInput = miss;
    }
    if (usage.credit != null && !step.hasCredit) {
      step.hasCredit = true;
      st.credits += usage.credit;
    }
    // 按请求聚合 token：同一个 request 内每个 step 的 prompt 都是同一份上下文快照
    // （随工具调用逐步增长），逐 step 累加会重复计数约一个数量级。
    // input/cached 取该 request 内的最大值（最终上下文快照），output 累加所有 step。
    let agg = st.reqs.get(req);
    if (!agg) { agg = { input: 0, cached: 0, output: 0 }; st.reqs.set(req, agg); }
    if (usage.input > agg.input) agg.input = usage.input;
    if (usage.cached > agg.cached) agg.cached = usage.cached;
    agg.output += usage.output;
  }
}

export class Collector {
  constructor(wbHome) {
    this.home = wbHome || resolveWorkBuddyHome();
    this.projectsDir = path.join(this.home, 'projects');
    this.dbPath = path.join(this.home, 'workbuddy.db');
    this.cache = new Map();     // sessionId -> { file, state, checkedAt }
    this.subCache = new Map();  // sessionId -> { dir, dirExists, checkedAt, agents: Map<file, { file, state }> }
    this.db = null;
    this.dbError = null;
  }

  /* --------------------------------------------------------------- SQLite */
  _db() {
    if (this.db) return this.db;
    if (!DatabaseSync) { this.dbError = 'node:sqlite unavailable'; return null; }
    try {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      try { this.db.exec('PRAGMA busy_timeout = 800'); } catch (e) { /* ignore */ }
      this.dbError = null;
    } catch (e) {
      this.dbError = e.message;
      this.db = null;
    }
    return this.db;
  }

  _query(sql, params = []) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = this._db();
      if (!db) return null;
      try {
        const stmt = db.prepare(sql);
        return stmt.all(...params);
      } catch (e) {
        this.dbError = e.message;
        try { this.db && this.db.close(); } catch (e2) { /* ignore */ }
        this.db = null;
      }
    }
    return null;
  }

  _queryOne(sql, params = []) {
    const rows = this._query(sql, params);
    return rows && rows.length ? rows[0] : null;
  }

  getActiveSessionId() {
    const r = this._queryOne("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1");
    return r && r.id ? String(r.id) : '';
  }

  /** 本 profile 账本里出现过的账号 uid（用于把 CDP 端口对应的页面认到正确 profile） */
  getUserIds() {
    const rows = this._query("SELECT user_id, COUNT(*) AS c FROM sessions WHERE user_id IS NOT NULL AND user_id <> '' GROUP BY user_id ORDER BY c DESC");
    return rows ? rows.map((r) => String(r.user_id)) : [];
  }

  _sessionMeta(sessionId) {
    return this._queryOne('SELECT id, title, custom_title, status, model, updated_at, last_activity_at FROM sessions WHERE id = ?', [sessionId]);
  }

  _credits(sessionId) {
    const r = this._queryOne('SELECT credit_json, used, size, updated_at FROM session_usage WHERE session_id = ?', [sessionId]);
    if (!r || !r.credit_json) return { credits: null, contextUsed: null, contextSize: null };
    let credits = 0;
    let ok = false;
    try {
      const obj = JSON.parse(r.credit_json);
      if (obj && typeof obj === 'object') {
        for (const v of Object.values(obj)) {
          const n = Number(v);
          if (Number.isFinite(n)) { credits += n; ok = true; }
        }
      }
    } catch (e) { /* 损坏时不猜数 */ }
    return {
      credits: ok ? round(credits, 2) : null,
      contextUsed: r.used != null ? Number(r.used) : null,
      contextSize: r.size != null ? Number(r.size) : null,
    };
  }

  /* ----------------------------------------------------------- 会话日志 */
  _findSessionFile(sessionId) {
    if (!/^[A-Za-z0-9_-]{6,}$/.test(String(sessionId || ''))) return null;
    const direct = path.join(this.projectsDir, sessionId + '.jsonl');
    if (fs.existsSync(direct)) return direct;
    try {
      const dirs = fs.readdirSync(this.projectsDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const p = path.join(this.projectsDir, d.name, sessionId + '.jsonl');
        if (fs.existsSync(p)) return p;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  _stateFor(sessionId) {
    let entry = this.cache.get(sessionId);
    if (entry && !fs.existsSync(entry.file)) {
      this.cache.delete(sessionId);
      entry = null;
    }
    if (!entry) {
      const file = this._findSessionFile(sessionId);
      if (!file) return null;
      entry = { file, state: newState(file), checkedAt: 0 };
      this.cache.set(sessionId, entry);
      if (this.cache.size > 24) {
        const first = this.cache.keys().next().value;
        if (first !== sessionId) this.cache.delete(first);
      }
    }
    return entry;
  }

  _refresh(entry) {
    const st = entry.state;
    let stat;
    try { stat = fs.statSync(entry.file); } catch (e) { return; }
    if (stat.size < st.offset) resetState(st);
    if (stat.size === st.offset) return;
    const len = stat.size - st.offset;
    const buf = Buffer.allocUnsafe(len);
    let fd = null;
    try {
      fd = fs.openSync(entry.file, 'r');
      fs.readSync(fd, buf, 0, len, st.offset);
    } catch (e) {
      return;
    } finally {
      if (fd != null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
    }
    st.offset = stat.size;
    const data = st.remainder.length ? Buffer.concat([st.remainder, buf]) : buf;
    let start = 0;
    let nl;
    while ((nl = data.indexOf(10, start)) >= 0) {
      const line = data.subarray(start, nl).toString('utf8').trim();
      start = nl + 1;
      if (!line) continue;
      try { consumeRecord(st, JSON.parse(line)); } catch (e) { /* 单行损坏不影响其余 */ }
    }
    st.remainder = Buffer.from(data.subarray(start));
  }

  refreshNow(sessionId) {
    const entry = this._stateFor(sessionId);
    if (!entry) return null;
    this._refresh(entry);
    return entry.state;
  }

  /* ------------------------------------------------------- 子代理（subagents） */
  // WorkBuddy 把子代理 / 团队成员会话写在 <projects>/<cwd>/<sessionId>/subagents/agent-*.jsonl，
  // 与主会话分开存放：主会话 JSONL 和 session_usage.credit_json 都不包含它们的消耗。
  // 这里增量读取全部子代理文件，把 token 与积分（rawUsage.credit 求和）并入会话合计。
  _subEntry(sessionId, mainFile) {
    let entry = this.subCache.get(sessionId);
    const dir = mainFile ? path.join(path.dirname(mainFile), sessionId, 'subagents') : '';
    if (!entry || entry.dir !== dir) {
      entry = { dir, exists: null, checkedAt: 0, agents: new Map() };
      this.subCache.set(sessionId, entry);
      if (this.subCache.size > 24) {
        const first = this.subCache.keys().next().value;
        if (first !== sessionId) this.subCache.delete(first);
      }
    }
    return entry;
  }

  _refreshSubagents(sessionId, mainFile) {
    const entry = this._subEntry(sessionId, mainFile);
    if (!entry.dir) return entry;
    const now = Date.now();
    // 有子代理目录时 1 秒扫一次；没有时 5 秒扫一次，避免无子代理的会话频繁 stat
    const ttl = entry.exists === true ? 1000 : 5000;
    if (now - entry.checkedAt >= ttl) {
      entry.checkedAt = now;
      let files = [];
      try {
        entry.exists = fs.existsSync(entry.dir);
        if (entry.exists) {
          files = fs.readdirSync(entry.dir).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(entry.dir, n));
        }
      } catch (e) { entry.exists = false; files = []; }
      const keep = new Set(files);
      for (const f of [...entry.agents.keys()]) if (!keep.has(f)) entry.agents.delete(f);
      for (const f of files) if (!entry.agents.has(f)) entry.agents.set(f, { file: f, state: newState(f) });
    }
    for (const a of entry.agents.values()) this._refresh(a);
    return entry;
  }

  _subStats(sessionId, mainFile) {
    const entry = this._refreshSubagents(sessionId, mainFile);
    const out = { count: 0, steps: 0, input: 0, output: 0, cached: 0, credits: 0 };
    for (const a of entry.agents.values()) {
      const st = a.state;
      let has = false;
      for (const agg of st.reqs.values()) {
        has = true;
        out.input += agg.input;
        out.output += agg.output;
        out.cached += agg.cached;
      }
      if (has || st.steps.size) { out.count += 1; out.steps += st.steps.size; }
      out.credits += st.credits;
    }
    out.credits = round(out.credits, 2) || 0;
    return out;
  }

  /* -------------------------------------------------------------- 指标 */
  computeStats(sessionId) {
    const sid = String(sessionId || '').trim();
    const generatedAt = Date.now();
    if (!sid) return { ok: false, reason: 'no_session', generatedAt };
    const entry = this._stateFor(sid);
    const state = this.refreshNow(sid);
    if (!state) {
      return { ok: false, reason: 'session_file_not_found', sessionId: sid, generatedAt };
    }
    // 主会话 token / 缓存率：按请求聚合（每个 request 只算一份上下文快照）
    let mainInput = 0, mainOutput = 0, mainCached = 0;
    for (const agg of state.reqs.values()) {
      mainInput += agg.input;
      mainOutput += agg.output;
      mainCached += agg.cached;
    }
    // 子代理（Task / 团队成员）独立 JSONL：token 与积分并入会话合计；
    // 轮次 / 步数 / tok/s 仍只算主会话（与客户端左下角 39 轮 · 211 步 · 68.8 tok/s 保持一致）。
    const sub = this._subStats(sid, entry ? entry.file : null);
    const input = mainInput + sub.input;
    const output = mainOutput + sub.output;
    const cached = mainCached + sub.cached;
    // tok/s：仍按模型步计算（速度本就是逐步口径，与 token 总量口径无关）
    let speedOut = 0, speedDur = 0;
    let usageSteps = 0;
    let tpsPeak = null, tpsLatest = null;
    const series = [];
    for (const step of state.steps.values()) {
      if (step.usage) {
        usageSteps += 1;
        const dur = (step.end - step.start) / 1000;
        if (dur > 0.05 && step.usage.output > 0) {
          const stepTps = step.usage.output / dur;
          speedOut += step.usage.output;
          speedDur += dur;
          if (tpsPeak == null || stepTps > tpsPeak) tpsPeak = stepTps;
          tpsLatest = stepTps;
          const inTok = step.usage.input;
          series.push({
            t: round(stepTps, 1),
            c: inTok > 0 ? round((step.usage.cached / inTok) * 100, 1) : null,
          });
        }
      }
    }
    const recentSeries = series.length > 14 ? series.slice(-14) : series;
    const meta = this._sessionMeta(sid) || {};
    const cred = this._credits(sid);
    // 主会话积分以 DB 账本为准（无记录时退回主 JSONL 的 rawUsage.credit 合计）；再加子代理积分
    const mainCredits = cred.credits != null ? cred.credits : (state.credits > 0 ? round(state.credits, 2) : null);
    const subCredits = sub.credits > 0 ? sub.credits : 0;
    const credits = mainCredits != null ? round(mainCredits + subCredits, 2) : (subCredits > 0 ? subCredits : null);
    const totalTokens = input + output;
    const working = meta.status === 'working' || meta.status === 'running';
    return {
      ok: true,
      sessionId: sid,
      title: meta.custom_title || meta.title || '',
      status: meta.status || '',
      working,
      rounds: state.rounds,
      steps: state.steps.size,
      usageSteps,
      tps: speedDur > 0.05 ? round(speedOut / speedDur, 1) : null,
      totalTokens,
      inputTokens: input,
      outputTokens: output,
      cachedTokens: cached,
      cacheHitRate: input > 0 ? round((cached / input) * 100, 2) : null,
      credits,
      mainTokens: mainInput + mainOutput,
      mainInputTokens: mainInput,
      mainOutputTokens: mainOutput,
      mainCredits,
      subagentCount: sub.count,
      subagentSteps: sub.steps,
      subagentTokens: sub.input + sub.output,
      subagentInputTokens: sub.input,
      subagentOutputTokens: sub.output,
      subagentCachedTokens: sub.cached,
      subagentCredits: subCredits,
      contextUsed: cred.contextUsed,
      contextSize: cred.contextSize,
      contextPercent: cred.contextUsed != null && cred.contextSize > 0
        ? round((cred.contextUsed / cred.contextSize) * 100, 1) : null,
      contextBreakdown: state.contextUsage || null,
      model: state.lastModel || meta.model || '',
      freshInput: state.freshInput,
      tpsPeak: tpsPeak != null ? round(tpsPeak, 1) : null,
      tpsLatest: tpsLatest != null ? round(tpsLatest, 1) : null,
      series: recentSeries,
      genSeconds: round(speedDur, 1),
      generatedAt,
    };
  }

  /** 给预览/调试用的紧凑统计（不含大字段） */
  getStats(sessionId) {
    return this.computeStats(sessionId || this.getActiveSessionId());
  }
}
