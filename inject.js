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
  /* ---- 详情浮层：替换原生 title，每行带彩色标签、数值与说明分层、行间留白与分隔线 ---- */
  .wbsb-tip{position:fixed;left:0;top:0;z-index:2147483001;box-sizing:border-box;width:392px;max-width:calc(100vw - 16px);
    padding:12px 14px 5px;border-radius:12px;font-family:inherit;font-size:12.5px;line-height:1.45;letter-spacing:.01em;
    font-variant-numeric:tabular-nums;text-align:left;white-space:normal;pointer-events:none;user-select:none;
    visibility:hidden;opacity:0;transition:opacity .12s ease;
    --t-rounds:#2563eb;--t-speed:#0f766e;--t-token:#7c3aed;--t-credit:#b45309;--t-cache:#0369a1;--t-sub:#be185d;--t-main:#475569;
    --tip-fg:#1f2328;--tip-sub:#5b6570;--tip-bg:rgba(255,255,255,.985);--tip-bd:rgba(15,23,42,.1);
    --tip-chip:rgba(15,23,42,.06);--tip-sep:rgba(15,23,42,.08);
    --tip-shadow:0 12px 32px rgba(15,23,42,.16),0 2px 8px rgba(15,23,42,.08);
    color:var(--tip-fg);background:var(--tip-bg);border:1px solid var(--tip-bd);box-shadow:var(--tip-shadow)}
  body.dark .wbsb-tip,body.cb-dark .wbsb-tip,body.vscode-dark .wbsb-tip,html.dark .wbsb-tip{
    --t-rounds:#7db0ff;--t-speed:#5fd4b2;--t-token:#c09bff;--t-credit:#ffc266;--t-cache:#7cd4ff;--t-sub:#f19bd3;--t-main:#b8c0cc;
    --tip-fg:rgba(238,241,246,.96);--tip-sub:rgba(158,167,178,.95);--tip-bg:rgba(28,30,35,.97);--tip-bd:rgba(255,255,255,.1);
    --tip-chip:rgba(255,255,255,.075);--tip-sep:rgba(255,255,255,.075);
    --tip-shadow:0 14px 36px rgba(0,0,0,.55),0 2px 10px rgba(0,0,0,.4)}
  .wbsb-tip--show{visibility:visible;opacity:1}
  .wbsb-tip__head{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-bottom:8px;border-bottom:1px solid var(--tip-sep)}
  .wbsb-tip__title{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--tip-fg)}
  .wbsb-tip__dot{width:6px;height:6px;border-radius:50%;background:#5fd4b2;box-shadow:0 0 0 3px rgba(95,212,178,.18);flex:none}
  .wbsb-tip__badge{flex:none;font-size:10.5px;font-weight:500;letter-spacing:.03em;padding:2px 7px;border-radius:999px;color:var(--tip-sub);background:var(--tip-chip)}
  .wbsb-tip__row{display:flex;align-items:flex-start;gap:10px;padding:8px 0}
  .wbsb-tip__row + .wbsb-tip__row{border-top:1px solid var(--tip-sep)}
  .wbsb-tip__label{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:52px;height:21px;margin-top:1px;padding:0 7px;
    border-radius:6px;font-size:11px;font-weight:600;letter-spacing:.02em;line-height:1;white-space:nowrap;
    color:var(--tone,var(--tip-fg));background:var(--tip-chip);background:color-mix(in srgb,currentColor 13%,transparent)}
  .wbsb-tip__label[data-tone="rounds"]{--tone:var(--t-rounds)}
  .wbsb-tip__label[data-tone="speed"]{--tone:var(--t-speed)}
  .wbsb-tip__label[data-tone="token"]{--tone:var(--t-token)}
  .wbsb-tip__label[data-tone="credit"]{--tone:var(--t-credit)}
  .wbsb-tip__label[data-tone="cache"]{--tone:var(--t-cache)}
  .wbsb-tip__label[data-tone="sub"]{--tone:var(--t-sub)}
  .wbsb-tip__label[data-tone="main"]{--tone:var(--t-main)}
  .wbsb-tip__body{flex:1 1 auto;min-width:0}
  .wbsb-tip__val{font-size:13px;font-weight:600;line-height:1.35;color:var(--tip-fg)}
  .wbsb-tip__sub{margin-top:2px;font-size:11.5px;line-height:1.5;color:var(--tip-sub)}
  /* ---- 上下文占用条 + 吞吐/缓存双曲线（借鉴 agy-powertools 的信息设计） ---- */
  .wbsb-tip__viz{padding:8px 0 7px;border-bottom:1px solid var(--tip-sep)}
  .wbsb-tip__viz + .wbsb-tip__viz{padding-top:7px}
  .wbsb-tip__viz-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:5px;font-size:11.5px;color:var(--tip-sub)}
  .wbsb-tip__viz-head b{font-size:12px;font-weight:600;color:var(--tip-fg)}
  .wbsb-tip__bar{display:flex;height:7px;border-radius:999px;overflow:hidden;background:var(--tip-chip);gap:1px}
  .wbsb-tip__bar i{display:block;height:100%;min-width:1px}
  .wbsb-tip__legend{display:flex;flex-wrap:wrap;gap:3px 10px;margin-top:5px;font-size:10.5px;color:var(--tip-sub)}
  .wbsb-tip__legend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
  .wbsb-tip__legend em{width:6px;height:6px;border-radius:2px;flex:none}
  .wbsb-tip__chart{display:block;width:100%;height:44px;overflow:visible}
  .wbsb-tip__chart-key{display:flex;align-items:center;gap:12px;margin-top:3px;font-size:10.5px;color:var(--tip-sub)}
  .wbsb-tip__row{padding:6px 0}
  .wbsb-tip__chart-key span{display:inline-flex;align-items:center;gap:4px}
  .wbsb-tip__chart-key i{width:10px;height:2px;border-radius:1px;display:inline-block}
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
  // 每行：彩色标签 + 主数值 + 次级说明；有子代理时追加「子代理」「主会话」两行拆分。
  function tipRows(d) {
    const rows = [];
    rows.push({ tone: 'rounds', label: '轮次', value: `${fmtInt(d.rounds)} 轮 · ${fmtInt(d.steps)} 步`, sub: '主会话模型调用步，与客户端左下角一致' });
    const speedOut = d.mainOutputTokens != null ? d.mainOutputTokens : d.outputTokens;
    if (d.tps != null) {
      const extra = d.tpsPeak != null ? ` · 峰值 ${fmtTps(d.tpsPeak)} / 最新 ${fmtTps(d.tpsLatest)}` : '';
      rows.push({ tone: 'speed', label: '速度', value: `${fmtTps(d.tps)} tok/s`, sub: `主会话输出 ${fmtTok(speedOut)} ÷ 生成耗时 ${d.genSeconds != null ? Math.round(d.genSeconds) + 's' : '—'}，已剔除工具与等待${extra}` });
    } else {
      rows.push({ tone: 'speed', label: '速度', value: '— tok/s', sub: '等待首个步骤结算' });
    }
    const fresh = d.freshInput != null && d.freshInput > 0 ? ` · 最新请求新输入 ${fmtTok(d.freshInput)}` : '';
    rows.push({ tone: 'token', label: 'Token', value: `${fmtTok(d.totalTokens)} tok`, sub: `输入 ${fmtTok(d.inputTokens)}（缓存命中 ${fmtTok(d.cachedTokens)}）· 输出 ${fmtTok(d.outputTokens)}${fresh}` });
    if (d.model) {
      rows.push({ tone: 'main', label: '模型', value: d.model, sub: '当前会话最近一次调用的实际模型' });
    }
    rows.push({ tone: 'credit', label: '积分', value: `${fmtCredits(d.credits)} 积分`, sub: d.subagentCount > 0 ? '主会话本机账本 + 子代理求和，本轮未结算时会继续累加' : '本机账本求和，本轮未结算时会继续累加' });
    rows.push({ tone: 'cache', label: '缓存', value: fmtPct(d.cacheHitRate), sub: 'prompt 缓存命中 ÷ 输入，向下取整到 1 位小数' });
    if (d.subagentCount > 0) {
      rows.push({ tone: 'sub', label: '子代理', value: `${fmtInt(d.subagentCount)} 个 · ${fmtCredits(d.subagentCredits)} 积分`, sub: `${fmtInt(d.subagentSteps)} 步 · ${fmtTok(d.subagentTokens)} tok，已计入上方 Token 与积分合计` });
      rows.push({ tone: 'main', label: '主会话', value: `${fmtCredits(d.mainCredits)} 积分 · ${fmtTok(d.mainTokens)} tok`, sub: '轮次 / 步数 / tok/s 只统计主会话，与客户端一致' });
    }
    return rows;
  }

  /* 上下文占用条：按官方 context-usage 的 usageByCategory 分段着色 */
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : 0));
  const CTX_CATS = [
    { key: 'conversation', label: '消息', color: '#5b9bff' },
    { key: 'mcp', label: 'MCP', color: '#8b95a5' },
    { key: 'tools', label: '工具', color: '#34b89a' },
    { key: 'systemPrompt', label: '系统提示', color: '#f59e42' },
    { key: 'skills', label: '技能', color: '#a78bfa' },
  ];
  function contextViz(d) {
    const used = d.contextUsed, size = d.contextSize;
    if (used == null || !size || size <= 0) return '';
    const pct = d.contextPercent != null ? d.contextPercent : (used / size) * 100;
    const bd = d.contextBreakdown || {};
    const catSum = CTX_CATS.reduce((a, c) => a + (num(bd[c.key]) || 0), 0);
    const scale = catSum > 0 ? Math.min(size / catSum, 1) : 1; // 分项合计通常略小于 contextUsed
    const segs = CTX_CATS.map((c) => ({ ...c, v: Math.round((num(bd[c.key]) || 0) * scale) })).filter((x) => x.v > 0);
    const rest = Math.max(0, Math.round(used - segs.reduce((a, x) => a + x.v, 0)));
    const bar = segs.map((x) => `<i style="width:${(x.v / size * 100).toFixed(2)}%;background:${x.color}"></i>`).join('')
      + (rest > 0 ? `<i style="width:${(rest / size * 100).toFixed(2)}%;background:var(--tip-sub);opacity:.45"></i>` : '');
    const legend = segs.length
      ? '<div class="wbsb-tip__legend">' + segs.map((x) => `<span><em style="background:${x.color}"></em>${x.label} ${fmtTok(x.v)}</span>`).join('') + '</div>'
      : '';
    return '<div class="wbsb-tip__viz">' +
      '<div class="wbsb-tip__viz-head"><span>上下文</span><b>' + pct.toFixed(1) + '% · ' + fmtTok(used) + ' / ' + fmtTok(size) + '</b></div>' +
      '<div class="wbsb-tip__bar">' + bar + '</div>' + legend + '</div>';
  }

  /* 吞吐与缓存双曲线：最近 14 个模型步，蓝线速度、绿线缓存命中率 */
  function chartViz(d) {
    const s = Array.isArray(d.series) ? d.series.filter((x) => x && x.t != null) : [];
    if (s.length < 2) return '';
    const W = 364, H = 44, pad = 3;
    const maxT = Math.max(20, ...s.map((x) => x.t)) * 1.12;
    const xAt = (i) => pad + (i / (s.length - 1)) * (W - pad * 2);
    const yT = (v) => H - pad - (v / maxT) * (H - pad * 2);
    const yC = (v) => H - pad - ((v == null ? 0 : Math.min(100, v)) / 100) * (H - pad * 2);
    const path = (fn) => s.map((x, i) => (i ? 'L' : 'M') + xAt(i).toFixed(1) + ' ' + fn(x).toFixed(1)).join(' ');
    const avgT = s.reduce((a, x) => a + x.t, 0) / s.length;
    const dots = s.map((x, i) => `<circle cx="${xAt(i).toFixed(1)}" cy="${yT(x.t).toFixed(1)}" r="1.7" fill="#5b9bff"/>`).join('');
    return '<div class="wbsb-tip__viz">' +
      '<div class="wbsb-tip__viz-head"><span>吞吐 &amp; 缓存 · 最近 ' + s.length + ' 步</span><b>均 ' + fmtTps(avgT) + ' tok/s</b></div>' +
      '<svg class="wbsb-tip__chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
        '<path d="' + path((x) => yC(x.c)) + '" fill="none" stroke="#4ad295" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity=".95"/>' +
        '<path d="' + path((x) => yT(x.t)) + '" fill="none" stroke="#5b9bff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        dots +
        '<circle cx="' + xAt(s.length - 1).toFixed(1) + '" cy="' + yC(s[s.length - 1].c).toFixed(1) + '" r="2.4" fill="#4ad295"/>' +
      '</svg>' +
      '<div class="wbsb-tip__chart-key"><span><i style="background:#5b9bff"></i>速度 tok/s</span><span><i style="background:#4ad295"></i>缓存命中 %</span></div>' +
      '</div>';
  }

  function tipHtml(d) {
    const rows = tipRows(d).map((r) =>
      '<div class="wbsb-tip__row">' +
        '<span class="wbsb-tip__label" data-tone="' + r.tone + '">' + r.label + '</span>' +
        '<div class="wbsb-tip__body">' +
          '<div class="wbsb-tip__val">' + r.value + '</div>' +
          '<div class="wbsb-tip__sub">' + r.sub + '</div>' +
        '</div>' +
      '</div>'
    ).join('');
    return '<div class="wbsb-tip__head"><span class="wbsb-tip__title"><i class="wbsb-tip__dot"></i>WorkBuddy 状态条</span><span class="wbsb-tip__badge">本机只读</span></div>' +
      contextViz(d) + chartViz(d) +
      '<div class="wbsb-tip__rows">' + rows + '</div>';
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
    set('rounds', fmtInt(d.rounds));
    set('steps', fmtInt(d.steps));
    set('tps', fmtTps(d.tps));
    set('tok', fmtTok(d.totalTokens));
    set('credits', fmtCredits(d.credits));
    set('cache', fmtPct(d.cacheHitRate));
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
      // 以界面 DOM 为准同步当前会话；新建任务 / 首页会清掉旧会话 id 并隐藏，避免带出上一个会话的读数
      const sid = syncSession();
      if (!sid) {
        S.root.classList.add('wbsb--hidden');
        hideTip();
        return;
      }
      const rect = findComposerRect();
      if (!rect || rect.width < 200) {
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
      applyPosition(rect);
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
