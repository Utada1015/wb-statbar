/* ============================================================================
 * wb-statbar · 输入框下沿状态条（WorkBuddy 渲染进程注入脚本）
 *
 * 位置：输入框卡片下沿，左右两组贴边（左：轮次步数 · tok/s；右：token · 积分 · 缓存），
 *       中间空出来给 WorkBuddy 官方居中的「内容由 AI 生成，请核实重要信息」提示，互不遮挡。
 *       固定定位，不修改宿主 DOM 结构
 * 指标：轮次 · 步数 │ tok/s │ 会话总 token │ 会话总积分 │ 缓存命中率
 *
 * 数据全部由本机守护进程 agent.mjs 计算后经 CDP 推入（window.__wbStatbar.update）。
 * 本脚本只负责：捕获当前会话 id、定位输入框、渲染。
 * 幂等：重复注入会按 BUILD 指纹替换旧实例，不叠加。
 * ========================================================================== */
(() => {
  'use strict';

  const VERSION = '1.0.0';
  const BUILD = '__WBSB_BUILD__';
  const LAST_KEY = 'wb-statbar:lastconv';
  const STALE_MS = 12000;

  if (window.__wbStatbar && window.__wbStatbar.version === VERSION && window.__wbStatbar.build === BUILD) {
    try { window.__wbStatbar.remount(); } catch (e) { /* ignore */ }
    return;
  }
  try { window.__wbStatbar && window.__wbStatbar.destroy && window.__wbStatbar.destroy(); } catch (e) { /* ignore */ }

  const S = {
    sessionId: '',
    bridge: false,
    unsub: null,
    lastBridgeTry: 0,
    lastPush: 0,
    data: null,
    root: null,
    tickTimer: 0,
    live: false,
  };

  /* ------------------------------------------------------- 会话 id 捕获 */
  // 新建任务 / 首页（WorkBuddy 用 main.wb-home-route 渲染）没有绑定任何会话：
  // 此时不能沿用 lastconv 或最近活跃会话，否则会把上一个会话的读数带过来。
  function isHomeContext() {
    try { return !!document.querySelector('.wb-home-route'); } catch (e) { return false; }
  }
  if (!isHomeContext()) {
    try {
      const prev = localStorage.getItem(LAST_KEY);
      if (prev && typeof prev === 'string' && prev.length >= 8) S.sessionId = prev;
    } catch (e) { /* ignore */ }
  }

  function bindSession(id) {
    if (typeof id !== 'string' || id.length < 8) return;
    if (isHomeContext()) return; // 新建会话首页：忽略残留/历史事件
    if (id === S.sessionId) return;
    S.sessionId = id;
    S.lastPush = 0;
    // 换会话：先藏起旧数字，等 agent 推来新会话的数据
    if (S.root) { S.root.classList.add('wbsb--hidden'); }
    try { localStorage.setItem(LAST_KEY, id); } catch (e) { /* ignore */ }
  }

  function hookBridge() {
    if (S.bridge) return;
    const now = Date.now();
    if (now - S.lastBridgeTry < 2500) return;
    S.lastBridgeTry = now;
    if (typeof window.__wbEventBridge !== 'function') return;
    try {
      const unsub = window.__wbEventBridge(function (channel, payload) {
        try {
          if (typeof channel !== 'string' || channel.indexOf('wb:conversation:') !== 0) return;
          if (payload && typeof payload === 'object' && typeof payload.conversationId === 'string') {
            bindSession(payload.conversationId);
          }
        } catch (e) { /* ignore */ }
      });
      S.bridge = true;
      if (typeof unsub === 'function') S.unsub = unsub;
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------ 数字格式 */
  const fmtInt = (v) => (v == null || !isFinite(v) ? '—' : String(Math.round(v)));
  const fmtTps = (v) => {
    if (v == null || !isFinite(v)) return '—';
    return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
  };
  const fmtTok = (v) => {
    if (v == null || !isFinite(v)) return '—';
    if (v < 1000) return String(Math.round(v));
    if (v < 1e6) return (v / 1e3).toFixed(1) + 'k';
    if (v < 1e9) return (v / 1e6).toFixed(1) + 'M';
    return (v / 1e9).toFixed(2) + 'B';
  };
  const fmtCredits = (v) => {
    if (v == null || !isFinite(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const fmtPct = (v) => {
    if (v == null || !isFinite(v)) return '—';
    // 向下取整到 1 位小数：99.96% 显示 99.9%，不四舍五入成 100%
    return (Math.floor(v * 10 + 1e-9) / 10).toFixed(1) + '%';
  };

  /* ---------------------------------------------------------------- 样式 */
  const CSS = `
  .wbsb{position:fixed;z-index:2147483000;display:flex;align-items:center;justify-content:space-between;
    column-gap:10px;font-family:inherit;font-size:var(--wbsb-fs,13px);line-height:var(--wbsb-lh,18px);letter-spacing:.01em;
    font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none;pointer-events:auto;cursor:default;
    color:var(--wb-color-text-secondary,rgba(150,150,150,.92));transition:opacity .18s ease}
  .wbsb--solo{justify-content:flex-end;column-gap:7px}
  .wbsb--hidden{opacity:0!important;visibility:hidden;pointer-events:none}
  .wbsb--stale{opacity:.42}
  .wbsb__group{display:inline-flex;align-items:center;column-gap:7px;white-space:nowrap;flex:none}
  .wbsb__seg{display:inline-flex;align-items:center;gap:3px}
  .wbsb__num{font-weight:500;color:var(--wb-color-text-primary,rgba(230,230,230,.95))}
  .wbsb--live .wbsb__num{color:var(--wb-color-text-primary,rgba(230,230,230,.95))}
  .wbsb__sep{opacity:.3;font-weight:400}
  .wbsb__dot{width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.32;flex:none;margin-right:2px}
  .wbsb--live .wbsb__dot{opacity:1;animation:wbsb-pulse 1.2s ease-in-out infinite}
  @keyframes wbsb-pulse{0%,100%{opacity:.3;transform:scale(.82)}50%{opacity:1;transform:scale(1.12)}}
  @media (prefers-reduced-motion:reduce){.wbsb--live .wbsb__dot{animation:none;opacity:1}}
  `;

  function ensureStyle() {
    if (document.getElementById('wb-statbar-style')) return;
    const st = document.createElement('style');
    st.id = 'wb-statbar-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function build() {
    ensureStyle();
    const root = document.createElement('div');
    root.id = 'wb-statbar';
    root.className = 'wbsb wbsb--hidden';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'off');
    root.setAttribute('aria-label', 'WorkBuddy 会话状态条');
    root.innerHTML = [
      '<span class="wbsb__group wbsb__group--left">',
      '<span class="wbsb__seg"><i class="wbsb__dot"></i>',
      '<span class="wbsb__num" data-k="rounds">—</span><span data-k="ru">轮</span>',
      '<span>·</span>',
      '<span class="wbsb__num" data-k="steps">—</span><span data-k="su">步</span></span>',
      '<span class="wbsb__sep">|</span>',
      '<span class="wbsb__seg"><span class="wbsb__num" data-k="tps">—</span><span>tok/s</span></span>',
      '</span>',
      '<span class="wbsb__group wbsb__group--right">',
      '<span class="wbsb__seg"><span class="wbsb__num" data-k="tok">—</span><span>tok</span></span>',
      '<span class="wbsb__sep">|</span>',
      '<span class="wbsb__seg"><span class="wbsb__num" data-k="credits">—</span><span>积分</span></span>',
      '<span class="wbsb__sep">|</span>',
      '<span class="wbsb__seg"><span>缓存</span><span class="wbsb__num" data-k="cache">—</span></span>',
      '</span>',
    ].join('');
    (document.body || document.documentElement).appendChild(root);
    S.root = root;
  }

  /* ---------------------------------------------------------------- 定位 */
  function isVisible(el) {
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  }

  // 与 WorkBuddy 客户端输入框卡片对齐：从可见输入控件向上找圆角外壳
  function findComposerRect() {
    const sel = 'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]';
    const cands = [];
    let nodes;
    try { nodes = document.querySelectorAll(sel); } catch (e) { return null; }
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 18) continue;
      if (r.bottom < 0 || r.top > window.innerHeight) continue;
      cands.push({ el, r });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => (b.r.bottom - a.r.bottom) || (b.r.width - a.r.width));
    const t = cands[0];
    const r = t.r;
    const maxW = Math.min(window.innerWidth * 0.94, r.width + 180);
    let shell = null;
    let node = t.el.parentElement;
    for (let i = 0; i < 8 && node && node !== document.body; i++) {
      const rr = node.getBoundingClientRect();
      if (rr.width >= r.width && rr.width <= maxW && rr.height > 40 && rr.height < 420) {
        const cs = getComputedStyle(node);
        const rad = parseFloat(cs.borderTopLeftRadius) || 0;
        if (rad >= 8) shell = rr;
      }
      node = node.parentElement;
    }
    if (shell) return shell;
    const pad = 12;
    return {
      left: r.left - pad, right: r.right + pad, top: r.top - pad, bottom: r.bottom + pad,
      width: r.width + pad * 2, height: r.height + pad * 2,
    };
  }

  // 状态条与输入框卡片下沿同宽（左右各内缩 4px），左右两组贴边、中间留给官方居中的 AI 提示。
  // 卡片过窄（< 640px）时，两侧放不下两组，退回到卡片右下角单行右对齐。
  function applyPosition(rect) {
    const root = S.root;
    if (!root) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const split = rect.width >= 640;
    root.classList.toggle('wbsb--solo', !split);
    if (split) {
      const left = Math.max(8, Math.min(rect.left + 4, vw - 16));
      const width = Math.max(220, Math.min(rect.width - 8, vw - left - 8));
      root.style.left = left + 'px';
      root.style.width = width + 'px';
      root.style.right = 'auto';
      root.style.maxWidth = 'none';
    } else {
      root.style.left = 'auto';
      root.style.width = 'auto';
      root.style.maxWidth = Math.max(220, Math.min(rect.width - 8, vw - 16)) + 'px';
      root.style.right = Math.max(8, vw - rect.right + 4) + 'px';
    }
    const barH = root.offsetHeight || 18;
    let top = rect.bottom + 4;
    // 输入框贴底、下方没有余量时，落到窗口最下沿
    if (top + barH > vh - 4) top = Math.max(2, vh - barH - 6);
    root.style.top = top + 'px';
    root.style.bottom = 'auto';
  }

  /* ---------------------------------------------------------------- 渲染 */
  function tooltip(d) {
    const lines = ['WorkBuddy 状态条 · 本机只读'];
    lines.push(`轮次 ${fmtInt(d.rounds)} 轮 · 步数 ${fmtInt(d.steps)} 步（模型调用步，含进行中步骤）`);
    if (d.tps != null) {
      lines.push(`会话均速 ${fmtTps(d.tps)} tok/s（输出 ${fmtTok(d.outputTokens)} ÷ 生成耗时 ${d.genSeconds != null ? Math.round(d.genSeconds) : '—'}s，已剔除工具与等待）`);
    } else {
      lines.push('会话均速 —（等待首个步骤结算）');
    }
    if (d.totalTokens != null) {
      lines.push(`Token 合计 ${fmtTok(d.totalTokens)}：输入 ${fmtTok(d.inputTokens)}（缓存命中 ${fmtTok(d.cachedTokens)}）· 输出 ${fmtTok(d.outputTokens)}`);
    }
    lines.push(`积分 ${fmtCredits(d.credits)}（本机账本求和，本轮未结算时会继续累加）`);
    lines.push(`缓存命中率 ${fmtPct(d.cacheHitRate)}（命中 ÷ 输入）`);
    return lines.join('\n');
  }

  function paint() {
    const root = S.root;
    if (!root) return;
    const d = S.data;
    if (!d || !d.ok || !(d.rounds > 0 || d.steps > 0)) {
      root.classList.add('wbsb--hidden');
      return;
    }
    const q = (k) => root.querySelector('[data-k="' + k + '"]');
    const set = (k, v) => { const el = q(k); if (el && el.textContent !== v) el.textContent = v; };
    set('rounds', fmtInt(d.rounds));
    set('steps', fmtInt(d.steps));
    set('tps', fmtTps(d.tps));
    set('tok', fmtTok(d.totalTokens));
    set('credits', fmtCredits(d.credits));
    set('cache', fmtPct(d.cacheHitRate));
    root.title = tooltip(d);
    const live = !!d.working;
    root.classList.toggle('wbsb--live', live);
    S.live = live;
    root.classList.remove('wbsb--hidden');
    root.classList.toggle('wbsb--stale', Date.now() - S.lastPush > STALE_MS);
  }

  function tick() {
    try {
      hookBridge();
      if (!S.root) return;
      // 新建任务 / 首页：清掉旧会话 id 并隐藏状态条，避免把上一个会话的读数带过来
      if (isHomeContext()) {
        S.sessionId = '';
        S.root.classList.add('wbsb--hidden');
        return;
      }
      const rect = findComposerRect();
      if (!rect || rect.width < 200) {
        S.root.classList.add('wbsb--hidden');
        return;
      }
      if (!S.data || !S.data.ok || !(S.data.rounds > 0 || S.data.steps > 0)) {
        S.root.classList.add('wbsb--hidden');
        return;
      }
      applyPosition(rect);
      S.root.classList.remove('wbsb--hidden');
      S.root.classList.toggle('wbsb--stale', Date.now() - S.lastPush > STALE_MS);
    } catch (e) { /* 渲染失败绝不影响宿主 */ }
  }

  /* ---------------------------------------------------------------- 启动 */
  build();
  hookBridge();
  S.tickTimer = setInterval(tick, 350);
  tick();

  /* ---------------------------------------------------------------- API */
  window.__wbStatbar = {
    version: VERSION,
    build: BUILD,
    update(stats) {
      S.lastPush = Date.now();
      if (isHomeContext()) {
        S.data = null;
        if (S.root) S.root.classList.add('wbsb--hidden');
        return;
      }
      if (!stats || !stats.ok) {
        S.data = null;
        if (S.root) S.root.classList.add('wbsb--hidden');
        return;
      }
      S.data = stats;
      paint();
    },
    isHome() { return isHomeContext(); },
    getSession() { return isHomeContext() ? '' : (S.sessionId || ''); },
    setSession(id) { bindSession(id); },
    remount() {
      if (!S.root || !document.body.contains(S.root)) {
        try { S.root && S.root.remove(); } catch (e) { /* ignore */ }
        build();
        paint();
        tick();
      }
    },
    destroy() {
      try { clearInterval(S.tickTimer); } catch (e) { /* ignore */ }
      try { if (typeof S.unsub === 'function') S.unsub(); } catch (e) { /* ignore */ }
      try { S.root && S.root.remove(); } catch (e) { /* ignore */ }
      try { const st = document.getElementById('wb-statbar-style'); st && st.remove(); } catch (e) { /* ignore */ }
      try { delete window.__wbStatbar; } catch (e) { /* ignore */ }
    },
    get state() {
      return {
        sessionId: S.sessionId, bridge: S.bridge, live: S.live,
        lastPush: S.lastPush, data: S.data,
      };
    },
  };
})();
