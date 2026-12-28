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
    tip: null,
    tipShown: false,
    pointerX: null,
    tipW: 0,
    tipH: 0,
  };

  /* ------------------------------------------------------- 会话 id 捕获 */
  const ID_RE = /^[A-Za-z0-9_-]{6,}$/;

  // 新建任务 / 首页（WorkBuddy 用 main.wb-home-route 渲染）没有绑定任何会话：
  // 此时不能沿用 lastconv 或最近活跃会话，否则会把上一个会话的读数带过来。
  function isHomeContext() {
    try { return !!document.querySelector('.wb-home-route'); } catch (e) { return false; }
  }

  // 当前视图正在显示哪个会话：以界面 DOM 为准，而不是事件流。
  // 原因：__wbEventBridge 的 wb:conversation:* 事件是「全量广播」的，后台并行运行的其他会话
  // （子代理/多会话同时 working）也会持续发事件。若按事件里的 conversationId 绑定，状态条会被
  // 后台会话反复抢走，在多个会话之间抖动，表现为「每个会话展示都一样」。
  function domSessionId() {
    try {
      if (isHomeContext()) return '';
      // 1) 当前对话输入区容器（与会话一一对应，最贴近“正在看的会话”）
      const inputs = document.querySelectorAll('.conversation-input[data-conversation-input-id]');
      let fallback = '';
      for (const el of inputs) {
        const id = el.getAttribute('data-conversation-input-id') || '';
        if (!ID_RE.test(id)) continue;
        if (isVisible(el)) return id;
        if (!fallback) fallback = id;
      }
      // 2) 当前对话文档根
      const docs = document.querySelectorAll('.cr-document[data-root-id]');
      for (const el of docs) {
        const id = el.getAttribute('data-root-id') || '';
        if (!ID_RE.test(id)) continue;
        if (isVisible(el)) return id;
        if (!fallback) fallback = id;
      }
      // 3) 侧边栏唯一选中的会话卡片
      const sel = document.querySelectorAll('[data-conversation-id][class*="_selected_"]');
      if (sel.length === 1) {
        const id = sel[0].getAttribute('data-conversation-id') || '';
        if (ID_RE.test(id)) return id;
      }
      return fallback;
    } catch (e) { return ''; }
  }

  // 以 DOM 为准同步 S.sessionId；切换会话时立刻清空旧数据，等 agent 推新会话的读数。
  // DOM 暂时没有信号（页面刚加载/结构变化）时，退回事件桥记录的最后会话。
  function syncSession() {
    if (isHomeContext()) {
      S.sessionId = '';
      S.data = null;
      return '';
    }
    const dom = domSessionId();
    if (dom) {
      if (dom !== S.sessionId) {
        S.sessionId = dom;
        S.data = null;
        S.lastPush = 0;
        try { localStorage.setItem(LAST_KEY, dom); } catch (e) { /* ignore */ }
      }
      return dom;
    }
    return S.sessionId || '';
  }

  function bindSession(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return;
    if (isHomeContext()) return; // 新建会话首页：忽略残留/历史事件
    // 只接受与当前视图 DOM 一致的会话；后台其他会话的事件一律忽略
    const dom = domSessionId();
    if (dom && dom !== id) return;
    if (id === S.sessionId) return;
    S.sessionId = id;
    S.data = null;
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
            // 事件桥仅作兜底：DOM 有明确当前会话时只接受属于它的会话事件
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
  /* v2.0：融入 WorkBuddy 工具栏的原生风格紧凑胶囊（32px 高，与上下文环齐平） */
  .wbsb{position:fixed;z-index:2147483000;display:inline-flex;align-items:center;gap:7px;
    box-sizing:border-box;height:32px;padding:0 9px 0 7px;border-radius:8px;
    font-family:inherit;font-size:12px;line-height:1;letter-spacing:.01em;font-variant-numeric:tabular-nums;
    white-space:nowrap;user-select:none;pointer-events:auto;cursor:default;
    color:var(--wb-color-text-secondary,rgba(150,150,150,.92));
    background:var(--wbsb-bg,transparent);border:1px solid transparent;
    transition:opacity .18s ease,background .14s ease,border-color .14s ease}
  .wbsb:hover{background:var(--wbsb-hover,rgba(128,128,128,.1));border-color:var(--wbsb-bd,rgba(128,128,128,.14))}
  .wbsb--hidden{opacity:0!important;visibility:hidden;pointer-events:none}
  .wbsb--stale{opacity:.42}
  .wbsb__ring{width:16px;height:16px;flex:none;display:block}
  .wbsb__ring-track{stroke:var(--cr-ring-track,rgba(128,128,128,.2))}
  .wbsb__ring-prog{stroke:var(--cr-ring-progress,var(--wb-color-text-secondary,#9CA3AF));transition:stroke-dashoffset .4s ease}
  .wbsb--live .wbsb__ring-prog{stroke:var(--wbsb-live-color,#5fd4b2)}
  .wbsb__val{font-weight:600;color:var(--wb-color-text-primary,rgba(230,230,230,.95))}
  .wbsb__unit{opacity:.68;font-size:10.5px;margin-left:1px}
  .wbsb__sep{opacity:.28;margin:0 1px}

  /* ---- 详情浮层：antigravity 风格分区统计面板 ---- */
  .wbsb-tip{position:fixed;left:0;top:0;z-index:2147483001;box-sizing:border-box;width:376px;max-width:calc(100vw - 16px);
    max-height:calc(100vh - 16px);overflow-y:auto;padding:12px 14px 10px;border-radius:12px;
    font-family:inherit;font-size:12.5px;line-height:1.45;letter-spacing:.01em;font-variant-numeric:tabular-nums;
    text-align:left;white-space:normal;pointer-events:none;user-select:none;
    visibility:hidden;opacity:0;transition:opacity .12s ease;
    --tip-fg:#1f2328;--tip-sub:#5b6570;--tip-bg:rgba(255,255,255,.985);--tip-bd:rgba(15,23,42,.1);
    --tip-chip:rgba(15,23,42,.055);--tip-sep:rgba(15,23,42,.085);--tip-hover:rgba(15,23,42,.04);
    --tip-blue:#3b82f6;--tip-green:#10b981;--tip-amber:#f59e0b;--tip-purple:#8b5cf6;
    --tip-shadow:0 12px 32px rgba(15,23,42,.16),0 2px 8px rgba(15,23,42,.08);
    color:var(--tip-fg);background:var(--tip-bg);border:1px solid var(--tip-bd);box-shadow:var(--tip-shadow)}
  body.dark .wbsb-tip,body.cb-dark .wbsb-tip,body.vscode-dark .wbsb-tip,html.dark .wbsb-tip{
    --tip-fg:rgba(238,241,246,.96);--tip-sub:rgba(158,167,178,.95);--tip-bg:rgba(24,26,31,.98);--tip-bd:rgba(255,255,255,.1);
    --tip-chip:rgba(255,255,255,.07);--tip-sep:rgba(255,255,255,.08);--tip-hover:rgba(255,255,255,.04);
    --tip-blue:#6aa9ff;--tip-green:#4ad295;--tip-amber:#ffc266;--tip-purple:#c09bff;
    --tip-shadow:0 14px 36px rgba(0,0,0,.55),0 2px 10px rgba(0,0,0,.4)}
  .wbsb-tip--show{visibility:visible;opacity:1}
  .wbsb-tip__head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:9px;border-bottom:1px solid var(--tip-sep)}
  .wbsb-tip__title{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--tip-fg)}
  .wbsb-tip__dot{width:6px;height:6px;border-radius:50%;background:var(--tip-green);flex:none}
  .wbsb-tip__badge{font-size:10.5px;font-weight:500;padding:2px 7px;border-radius:999px;color:var(--tip-sub);background:var(--tip-chip)}
  .wbsb-tip__sec{padding:9px 0;border-bottom:1px solid var(--tip-sep)}
  .wbsb-tip__sec:last-child{border-bottom:none;padding-bottom:2px}
  .wbsb-tip__sec-h{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;
    font-size:13px;font-weight:600;color:var(--tip-fg)}
  .wbsb-tip__sec-h small{font-size:10.5px;font-weight:400;color:var(--tip-sub)}
  .wbsb-tip__kv{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:3px 0;font-size:12px;color:var(--tip-sub)}
  .wbsb-tip__kv b{font-size:12.5px;font-weight:600;color:var(--tip-fg);font-variant-numeric:tabular-nums}
  .wbsb-tip__meter{position:relative;height:8px;border-radius:999px;overflow:hidden;background:var(--tip-chip);display:flex;gap:1px;margin:6px 0 5px}
  .wbsb-tip__meter i{display:block;height:100%;min-width:1px}
  .wbsb-tip__legend{display:flex;flex-wrap:wrap;gap:3px 10px;margin-top:5px;font-size:10.5px;color:var(--tip-sub)}
  .wbsb-tip__legend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
  .wbsb-tip__legend em{width:6px;height:6px;border-radius:2px;flex:none}
  .wbsb-tip__chart{display:block;width:100%;height:56px;overflow:visible}
  .wbsb-tip__chart-key{display:flex;align-items:center;gap:12px;margin-top:4px;font-size:10.5px;color:var(--tip-sub)}
  .wbsb-tip__chart-key span{display:inline-flex;align-items:center;gap:4px}
  .wbsb-tip__chart-key i{width:10px;height:2px;border-radius:1px;display:inline-block}
  .wbsb-tip__chip{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:5px;
    font-size:10.5px;color:var(--tip-fg);background:var(--tip-chip)}
  .wbsb-tip__sub{font-size:11px;color:var(--tip-sub);margin-top:3px}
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
    root.setAttribute('aria-label', 'WorkBuddy 会话状态');
    // 原生风格 16×16 环形进度图标 + 极简三项读数（速度 / token / 积分）
    root.innerHTML =
      '<svg class="wbsb__ring" viewBox="0 0 16 16" aria-hidden="true">' +
        '<circle class="wbsb__ring-track" cx="8" cy="8" r="7" fill="none" stroke-width="2"></circle>' +
        '<circle class="wbsb__ring-prog" cx="8" cy="8" r="7" fill="none" stroke-width="2" stroke-linecap="round" ' +
          'stroke-dasharray="43.9823" stroke-dashoffset="43.9823" transform="rotate(-90 8 8)"></circle>' +
      '</svg>' +
      '<span><span class="wbsb__val" data-k="tps">—</span><span class="wbsb__unit">tok/s</span></span>' +
      '<span class="wbsb__sep">·</span>' +
      '<span><span class="wbsb__val" data-k="tok">—</span><span class="wbsb__unit">tok</span></span>' +
      '<span class="wbsb__sep">·</span>' +
      '<span><span class="wbsb__val" data-k="credits">—</span><span class="wbsb__unit">积分</span></span>';
    (document.body || document.documentElement).appendChild(root);
    root.addEventListener('mouseenter', (e) => {
      S.pointerX = typeof e.clientX === 'number' ? e.clientX : null;
      showTip();
    });
    root.addEventListener('mousemove', (e) => {
      if (!S.tipShown) return;
      if (typeof e.clientX === 'number') S.pointerX = e.clientX;
      positionTip();
    });
    root.addEventListener('mouseleave', hideTip);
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
  // 贴在原生上下文占用环左侧，与工具栏 32px 按钮齐平；找不到锚点时回退到卡片右下角
  function applyPosition(rect) {
    const root = S.root;
    if (!root) return;
    const anchor = document.querySelector('.cr-context-usage-tooltip-trigger');
    const vw = window.innerWidth, vh = window.innerHeight;
    if (anchor) {
      const ar = anchor.getBoundingClientRect();
      if (ar.width > 0 && ar.top >= 0 && ar.bottom <= vh && ar.right <= vw) {
        const w = root.offsetWidth || 220;
        root.style.left = Math.max(8, Math.round(ar.left - w - 8)) + 'px';
        root.style.top = Math.max(2, Math.round(ar.top + (ar.height - 32) / 2)) + 'px';
        return;
      }
    }
    // 兜底：视口右下角
    const w = root.offsetWidth || 220;
    root.style.left = Math.max(8, vw - w - 8) + 'px';
    root.style.top = Math.max(2, vh - 40) + 'px';
  }

  /* ---------------------------------------------------------------- 渲染 */
  function tooltip(d) {
    const lines = ['WorkBuddy 状态条 · 本机只读'];
    lines.push(`轮次 ${fmtInt(d.rounds)} 轮 · 步数 ${fmtInt(d.steps)} 步（主会话模型调用步，与客户端一致）`);
    if (d.tps != null) {
      const speedOut = d.mainOutputTokens != null ? d.mainOutputTokens : d.outputTokens;
      lines.push(`会话均速 ${fmtTps(d.tps)} tok/s（主会话输出 ${fmtTok(speedOut)} ÷ 生成耗时 ${d.genSeconds != null ? Math.round(d.genSeconds) : '—'}s，已剔除工具与等待）`);
    } else {
      lines.push('会话均速 —（等待首个步骤结算）');
    }
    if (d.totalTokens != null) {
      lines.push(`Token 合计 ${fmtTok(d.totalTokens)}：输入 ${fmtTok(d.inputTokens)}（缓存命中 ${fmtTok(d.cachedTokens)}）· 输出 ${fmtTok(d.outputTokens)}`);
    }
    if (d.contextPercent != null) lines.push(`上下文 ${d.contextPercent}%：${fmtTok(d.contextUsed)} / ${fmtTok(d.contextSize)}`);
    if (d.tpsPeak != null) lines.push(`峰值速度 ${fmtTps(d.tpsPeak)} tok/s · 最新 ${fmtTps(d.tpsLatest)} tok/s`);
    if (d.model) lines.push(`模型 ${d.model}`);
    if (d.subagentCount > 0) {
      lines.push(`含子代理 ${fmtInt(d.subagentCount)} 个：${fmtInt(d.subagentSteps)} 步 · Token ${fmtTok(d.subagentTokens)} · 积分 ${fmtCredits(d.subagentCredits)}（已计入上面 Token 与积分合计）`);
      lines.push(`主会话：Token ${fmtTok(d.mainTokens)} · 积分 ${fmtCredits(d.mainCredits)}`);
    }
    if (d.subagentCount > 0) {
      lines.push(`积分 ${fmtCredits(d.credits)}（主会话本机账本 + 子代理 JSONL 求和，本轮未结算时会继续累加）`);
    } else {
      lines.push(`积分 ${fmtCredits(d.credits)}（本机账本求和，本轮未结算时会继续累加）`);
    }
    lines.push(`缓存命中率 ${fmtPct(d.cacheHitRate)}（命中 ÷ 输入）`);
    return lines.join('\n');
  }

  /* ------------------------------------------------------------ 详情浮层 */
  // antigravity 风格分区统计面板：上下文分项 + 吞吐/缓存双曲线 + 会话统计 + 子代理
  const CTX_CATS = [
    { key: 'conversation', label: 'Messages', color: '#5b9bff' },
    { key: 'mcp', label: 'MCP 工具', color: '#8b95a5' },
    { key: 'tools', label: 'System tools', color: '#34b89a' },
    { key: 'systemPrompt', label: '系统提示词', color: '#f59e42' },
    { key: 'skills', label: '技能预设', color: '#a78bfa' },
  ];
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : 0));
  const esc = (v) => String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const kv = (k, v) => `<div class="wbsb-tip__kv"><span>${k}</span><b>${v}</b></div>`;

  function contextSection(d) {
    const used = d.contextUsed, size = d.contextSize;
    if (used == null || !size || size <= 0) return '';
    const pct = d.contextPercent != null ? d.contextPercent : (used / size) * 100;
    const bd = d.contextBreakdown || {};
    const cats = CTX_CATS.map((c) => ({ ...c, v: num(bd[c.key]) })).filter((x) => x.v > 0);
    const sum = cats.reduce((a, x) => a + x.v, 0);
    const scale = sum > 0 ? Math.min(size / sum, 1) : 1;
    const items = cats.map((x) => ({ ...x, v: Math.round(x.v * scale) }));
    const rest = Math.max(0, Math.round(used - items.reduce((a, x) => a + x.v, 0)));
    const bar = items.map((x) => `<i style="width:${(x.v / size * 100).toFixed(2)}%;background:${x.color}"></i>`).join('')
      + (rest > 0 ? `<i style="width:${(rest / size * 100).toFixed(2)}%;background:var(--tip-sub);opacity:.4"></i>` : '');
    const list = items.map((x) => kv(`<span style="display:inline-flex;align-items:center;gap:6px"><em style="width:7px;height:7px;border-radius:2px;background:${x.color};display:inline-block"></em>${x.label}</span>`,
      `${fmtTok(x.v)} · ${((x.v / size) * 100).toFixed(1)}%`)).join('');
    return '<div class="wbsb-tip__sec">' +
      '<div class="wbsb-tip__sec-h"><span>上下文</span><small>' + pct.toFixed(1) + '% used</small></div>' +
      kv('已用 / 上限', `${fmtTok(used)} / ${fmtTok(size)}`) +
      '<div class="wbsb-tip__meter">' + bar + '</div>' +
      (list ? '<div style="margin-top:5px">' + list + '</div>' : '') +
      (rest > 0 ? kv('Free space', `${fmtTok(rest)} · ${((rest / size) * 100).toFixed(1)}%`) : '') +
      '</div>';
  }

  function chartSection(d) {
    const s0 = Array.isArray(d.series) ? d.series.filter((x) => x && x.t != null) : [];
    if (s0.length < 2) return '';
    const W = 348, H = 56, pad = 3;
    const maxT = Math.max(20, ...s0.map((x) => x.t)) * 1.12;
    const xAt = (i) => pad + (i / (s0.length - 1)) * (W - pad * 2);
    const yT = (v) => H - pad - (v / maxT) * (H - pad * 2);
    const yC = (v) => H - pad - ((v == null ? 0 : Math.min(100, v)) / 100) * (H - pad * 2);
    const path = (fn) => s0.map((x, i) => (i ? 'L' : 'M') + xAt(i).toFixed(1) + ' ' + fn(x).toFixed(1)).join(' ');
    const avgT = s0.reduce((a, x) => a + x.t, 0) / s0.length;
    const dots = s0.map((x, i) => `<circle cx="${xAt(i).toFixed(1)}" cy="${yT(x.t).toFixed(1)}" r="1.7" fill="var(--tip-blue)"/>`).join('');
    return '<div class="wbsb-tip__sec">' +
      '<div class="wbsb-tip__sec-h"><span>Throughput &amp; cache</span><small>last ' + s0.length + ' avg ' + fmtTps(avgT) + ' tok/s</small></div>' +
      '<svg class="wbsb-tip__chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
        '<path d="' + path((x) => yC(x.c)) + '" fill="none" stroke="var(--tip-green)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path d="' + path((x) => yT(x.t)) + '" fill="none" stroke="var(--tip-blue)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        dots +
        '<circle cx="' + xAt(s0.length - 1).toFixed(1) + '" cy="' + yC(s0[s0.length - 1].c).toFixed(1) + '" r="2.4" fill="var(--tip-green)"/>' +
      '</svg>' +
      '<div class="wbsb-tip__chart-key"><span><i style="background:var(--tip-blue)"></i>Speed (tok/s)</span><span><i style="background:var(--tip-green)"></i>Cache hit rate (%)</span></div>' +
      '</div>';
  }

  function statsSection(d) {
    const speedOut = d.mainOutputTokens != null ? d.mainOutputTokens : d.outputTokens;
    let h = '<div class="wbsb-tip__sec"><div class="wbsb-tip__sec-h"><span>Session statistics</span></div>';
    h += kv('Turns / steps', `${fmtInt(d.rounds)} / ${fmtInt(d.steps)}`);
    if (d.model) h += kv('Actual model', esc(d.model));
    h += kv('Total tokens', fmtTok(d.totalTokens));
    h += kv('Average speed', `${fmtTps(d.tps)} tok/s`);
    if (d.tpsPeak != null) h += kv('Peak speed', `${fmtTps(d.tpsPeak)} tok/s`);
    if (d.tpsLatest != null) h += kv('Latest speed', `${fmtTps(d.tpsLatest)} tok/s`);
    h += kv('Cache hit', fmtPct(d.cacheHitRate));
    h += kv('Credits', `${fmtCredits(d.credits)} 积分`);
    if (d.genSeconds != null) h += kv('Model time', Math.round(d.genSeconds) + 's');
    if (d.freshInput != null && d.freshInput > 0) h += kv('Fresh input', fmtTok(d.freshInput));
    h += `<div class="wbsb-tip__sub">均速口径：输出 ${fmtTok(speedOut)} ÷ 生成耗时 ${d.genSeconds != null ? Math.round(d.genSeconds) + 's' : '—'}（已剔除工具与等待）；积分含子代理，本轮未结算时会继续累加。</div>`;
    return h + '</div>';
  }

  function subagentSection(d) {
    if (!(d.subagentCount > 0)) return '';
    return '<div class="wbsb-tip__sec">' +
      '<div class="wbsb-tip__sec-h"><span><span class="wbsb-tip__chip">子代理 ' + fmtInt(d.subagentCount) + '</span></span></div>' +
      kv('Subagent tokens', fmtTok(d.subagentTokens)) +
      kv('Subagent steps', fmtInt(d.subagentSteps)) +
      kv('Subagent credits', fmtCredits(d.subagentCredits) + ' 积分') +
      kv('Combined total', fmtTok(d.totalTokens)) +
      kv('Main session', fmtTok(d.mainTokens) + ' · ' + fmtCredits(d.mainCredits) + ' 积分') +
      '</div>';
  }

  function tipHtml(d) {
    return '<div class="wbsb-tip__head"><span class="wbsb-tip__title"><i class="wbsb-tip__dot"></i>WorkBuddy 状态条</span><span class="wbsb-tip__badge">本机只读</span></div>' +
      contextSection(d) + chartSection(d) + statsSection(d) + subagentSection(d);
  }

  function ensureTip() {
    if (S.tip && document.body.contains(S.tip)) return S.tip;
    let el = document.getElementById('wb-statbar-tip');
    if (!el) {
      el = document.createElement('div');
      el.id = 'wb-statbar-tip';
      el.className = 'wbsb-tip';
      el.setAttribute('role', 'tooltip');
      el.setAttribute('aria-hidden', 'true');
      (document.body || document.documentElement).appendChild(el);
    }
    S.tip = el;
    return el;
  }

  function positionTip() {
    const tip = S.tip, root = S.root;
    if (!tip || !root) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const r = root.getBoundingClientRect();
    const tw = S.tipW || tip.offsetWidth, th = S.tipH || tip.offsetHeight;
    let left = S.pointerX != null ? S.pointerX - tw / 2 : r.left + 8;
    left = Math.max(8, Math.min(left, Math.max(8, vw - tw - 8)));
    let top = r.top - th - 10; // 优先浮在状态条上方
    if (top < 8) top = Math.max(8, Math.min(vh - th - 8, r.bottom + 10));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  function refreshTip(d) {
    const tip = S.tip;
    if (!tip || !S.tipShown || !d) return;
    const html = tipHtml(d);
    if (tip.__wbsbHtml !== html) {
      tip.innerHTML = html;
      tip.__wbsbHtml = html;
      S.tipW = tip.offsetWidth;
      S.tipH = tip.offsetHeight;
    }
    positionTip();
  }

  function showTip() {
    const sid = syncSession();
    const d = S.data;
    if (!S.root || !sid || !d || !d.ok || !(d.rounds > 0 || d.steps > 0) || (d.sessionId && d.sessionId !== sid)) return;
    if (S.root.classList.contains('wbsb--hidden')) return;
    const tip = ensureTip();
    S.tipShown = true;
    tip.classList.add('wbsb-tip--show');
    tip.setAttribute('aria-hidden', 'false');
    S.tipW = 0; S.tipH = 0;
    tip.__wbsbHtml = '';
    refreshTip(d);
  }

  function hideTip() {
    S.tipShown = false;
    if (S.tip) {
      S.tip.classList.remove('wbsb-tip--show');
      S.tip.setAttribute('aria-hidden', 'true');
    }
  }

  function paint() {
    const root = S.root;
    if (!root) return;
    const d = S.data;
    const sid = syncSession();
    if (!sid || !d || !d.ok || !(d.rounds > 0 || d.steps > 0) || (d.sessionId && d.sessionId !== sid)) {
      root.classList.add('wbsb--hidden');
      hideTip();
      return;
    }
    const q = (k) => root.querySelector('[data-k="' + k + '"]');
    const set = (k, v) => { const el = q(k); if (el && el.textContent !== v) el.textContent = v; };
    set('tps', fmtTps(d.tps));
    set('tok', fmtTok(d.totalTokens));
    set('credits', fmtCredits(d.credits));
    // 环形图标反映上下文占用（优先 contextPercent，其次 contextUsed/contextSize）
    const pct = d.contextPercent != null ? d.contextPercent
      : (d.contextUsed != null && d.contextSize > 0 ? (d.contextUsed / d.contextSize) * 100 : null);
    const ring = root.querySelector('.wbsb__ring-prog');
    if (ring) {
      const C = 43.9823;
      const frac = pct != null ? Math.max(0, Math.min(1, pct / 100)) : 0;
      ring.setAttribute('stroke-dashoffset', String((C * (1 - frac)).toFixed(2)));
    }
    root.removeAttribute('title');
    root.setAttribute('aria-label', tooltip(d));
    const live = !!d.working;
    root.classList.toggle('wbsb--live', live);
    S.live = live;
    root.classList.remove('wbsb--hidden');
    root.classList.toggle('wbsb--stale', Date.now() - S.lastPush > STALE_MS);
    refreshTip(d);
  }

  function tick() {
    try {
      hookBridge();
      if (!S.root) return;
      const sid = syncSession();
      if (!sid) {
        S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      const anchor = document.querySelector('.cr-context-usage-tooltip-trigger');
      if (!anchor) {
        S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      const d = S.data;
      if (!d || !d.ok || !(d.rounds > 0 || d.steps > 0) || (d.sessionId && d.sessionId !== sid)) {
        S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      applyPosition(null);
      S.root.classList.remove('wbsb--hidden');
      S.root.classList.toggle('wbsb--stale', Date.now() - S.lastPush > STALE_MS);
      if (S.tipShown) positionTip();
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
      const sid = syncSession();
      if (!sid) {
        S.data = null;
        if (S.root) S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      if (!stats || !stats.ok) {
        S.data = null;
        if (S.root) S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      // 只收当前视图会话的数据：后台其他会话、或切会话瞬间推来的旧数据直接丢弃
      if (stats.sessionId && stats.sessionId !== sid) {
        if (S.data && S.data.sessionId && S.data.sessionId !== sid) {
          S.data = null;
          if (S.root) S.root.classList.add('wbsb--hidden');
          hideTip();
        }
        return;
      }
      S.lastPush = Date.now();
      S.data = stats;
      paint();
    },
    isHome() { return isHomeContext(); },
    getSession() { return syncSession(); },
    setSession(id) { bindSession(id); },
    remount() {
      if (!S.root || !document.body.contains(S.root)) {
        hideTip();
        try { S.root && S.root.remove(); } catch (e) { /* ignore */ }
        build();
        paint();
        tick();
      }
    },
    destroy() {
      try { clearInterval(S.tickTimer); } catch (e) { /* ignore */ }
      try { if (typeof S.unsub === 'function') S.unsub(); } catch (e) { /* ignore */ }
      try { hideTip(); } catch (e) { /* ignore */ }
      try { S.root && S.root.remove(); } catch (e) { /* ignore */ }
      try { S.tip && S.tip.remove(); } catch (e) { /* ignore */ }
      S.tip = null;
      try { const st = document.getElementById('wb-statbar-style'); st && st.remove(); } catch (e) { /* ignore */ }
      try { delete window.__wbStatbar; } catch (e) { /* ignore */ }
    },
    get state() {
      return {
        sessionId: syncSession(), bridge: S.bridge, live: S.live,
        lastPush: S.lastPush, data: S.data,
      };
    },
  };
})();
