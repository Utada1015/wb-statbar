/* ============================================================================
 * wb-statbar · 输入框下沿状态条（WorkBuddy 渲染进程注入脚本）
 *
 * 位置：输入框工具栏右侧，紧贴原生上下文占用环左侧（胶囊：token · 积分 · tok/s + 圆环箭头图标）。
 *       固定定位，不修改宿主 DOM 结构。
 * 交互：hover 胶囊只做轻量高亮；点击胶囊在输入框卡片上方展开/收起数据仪表面板（方案 B），
 *       点面板外或按 ESC 关闭；面板打开期间数据随 agent 推送实时刷新。
 * 面板：上下文分项 · 吞吐与缓存曲线 · 会话统计 · 子代理（仅存在子代理时）· 每轮明细
 *
 * 数据全部由本机守护进程 agent.mjs 计算后经 CDP 推入（window.__wbStatbar.update）。
 * 本脚本只负责：捕获当前会话 id、定位输入框、渲染。
 * 幂等：重复注入会按 BUILD 指纹替换旧实例，不叠加。
 * ========================================================================== */
(() => {
  'use strict';

  const VERSION = '2.1.0';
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
    open: false,      // 面板是否打开（点击胶囊切换；不跟随鼠标）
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
  /* v2.1：融入 WorkBuddy 工具栏的极简胶囊（token · 积分 · 速度+右侧圆环箭头，贴原生上下文环左侧） */
  .wbsb{position:fixed;z-index:2147483000;display:inline-flex;align-items:center;gap:10px;
    box-sizing:border-box;height:32px;padding:0 8px;
    font-family:inherit;font-size:12px;line-height:1;letter-spacing:.01em;font-variant-numeric:tabular-nums;
    white-space:nowrap;user-select:none;pointer-events:auto;cursor:pointer;
    color:var(--wb-color-text-secondary,rgba(150,150,150,.92));
    background:transparent;border:1px solid transparent;border-radius:6px;
    transition:background .15s ease,border-color .15s ease,opacity .18s ease;
    --wbsb-accent:#3f9c66}
  body.dark .wbsb,body.cb-dark .wbsb,body.vscode-dark .wbsb,html.dark .wbsb{--wbsb-accent:#9ed49f}
  /* hover 态 / 面板打开（激活态）：1px 细描边 + 极浅底 + 6px 圆角，数值微亮 */
  .wbsb:hover,.wbsb--on{border-color:rgba(15,23,42,.16);background:#fbfcfd;border-radius:6px}
  body.dark .wbsb:hover,body.dark .wbsb--on,body.cb-dark .wbsb:hover,body.cb-dark .wbsb--on,
  body.vscode-dark .wbsb:hover,body.vscode-dark .wbsb--on,html.dark .wbsb:hover,html.dark .wbsb--on{
    border-color:rgba(255,255,255,.18);background:rgba(255,255,255,.04)}
  .wbsb--hidden{opacity:0!important;visibility:hidden;pointer-events:none}
  .wbsb--stale{opacity:.42}
  .wbsb__item{display:inline-flex;align-items:baseline;gap:1px}
  .wbsb__val{font-weight:600;font-size:11.5px;opacity:.9;
    color:var(--wb-color-text-primary,rgba(230,230,230,.95));transition:opacity .15s ease}
  .wbsb__unit{font-size:10px;opacity:.72;color:var(--wb-color-text-secondary,rgba(150,150,150,.92));margin-left:1px}
  .wbsb:hover .wbsb__val,.wbsb--on .wbsb__val{opacity:1}
  .wbsb__speed{display:inline-flex;align-items:center;gap:5px}
  .wbsb__speed .wbsb__val{font-size:13px;color:var(--wbsb-accent)}
  .wbsb__speed .wbsb__unit{font-size:11px;font-weight:500;color:var(--wbsb-accent);opacity:.78;margin-left:1px}
  .wbsb__icon{width:16px;height:16px;flex:none;display:block;color:var(--wbsb-accent);opacity:.55;margin-left:1px;transition:opacity .2s ease}
  .wbsb--live .wbsb__icon,.wbsb:hover .wbsb__icon,.wbsb--on .wbsb__icon{opacity:1}

  /* ---- 方案 B · 数据仪表：点击胶囊开/关，锚在输入框卡片上方 ---- */
  .wbsb-tip{position:fixed;left:0;top:0;z-index:2147483001;box-sizing:border-box;width:382px;max-width:calc(100vw - 16px);
    max-height:calc(100vh - 16px);overflow-y:auto;padding:8px 14px 6px;border-radius:8px;
    font-family:inherit;font-size:12px;line-height:1.3;letter-spacing:.01em;font-variant-numeric:tabular-nums;
    text-align:left;white-space:normal;pointer-events:auto;user-select:none;
    visibility:hidden;opacity:0;transition:opacity .12s ease;
    --p-fg:#0f172a;--p-fg2:#64748b;--p-fg3:#94a3b8;
    --p-line:#e9edf2;--p-track:#eef1f5;--p-grid:#e8ecf1;--p-kvline:#f0f3f6;
    --p-bg:#fff;--p-bd:#d9dee5;--p-shadow:0 12px 32px rgba(15,23,42,.12),0 1px 2px rgba(15,23,42,.05);
    --p-speed:#0f7a4d;--p-cache:#5b7fa6;
    --p-c1:#3b82f6;--p-c2:#94a3b8;--p-c3:#10b981;--p-c4:#f59e0b;--p-c5:#8b5cf6;--p-c0:#e2e8f0;
    color:var(--p-fg);background:var(--p-bg);border:1px solid var(--p-bd);box-shadow:var(--p-shadow)}
  body.dark .wbsb-tip,body.cb-dark .wbsb-tip,body.vscode-dark .wbsb-tip,html.dark .wbsb-tip{
    --p-fg:#e6eaf0;--p-fg2:#9aa4b2;--p-fg3:#6b7684;
    --p-line:rgba(255,255,255,.08);--p-track:rgba(255,255,255,.08);--p-grid:rgba(255,255,255,.07);--p-kvline:rgba(255,255,255,.07);
    --p-bg:#191c21;--p-bd:rgba(255,255,255,.1);--p-shadow:0 14px 36px rgba(0,0,0,.55);
    --p-speed:#4ad295;--p-cache:#6fa8dc;
    --p-c1:#3b82f6;--p-c2:#64748b;--p-c3:#10b981;--p-c4:#f59e0b;--p-c5:#8b5cf6;--p-c0:rgba(255,255,255,.1)}
  .wbsb-tip--show{visibility:visible;opacity:1}
  .wbsb-tip__head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 0 4px}
  .wbsb-tip__title{font-size:10.5px;font-weight:600;letter-spacing:.08em;color:var(--p-fg3)}
  .wbsb-tip__badge{font-size:10px;color:var(--p-fg3)}
  .wbsb-tip__sec{padding:7px 0;border-bottom:1px solid var(--p-line)}
  .wbsb-tip__sec:last-child{border-bottom:none}
  .wbsb-tip__sec-h{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:5px}
  .wbsb-tip__sec-name{font-size:10.5px;font-weight:600;letter-spacing:.08em;color:var(--p-fg3)}
  .wbsb-tip__sec-val{font-size:15px;font-weight:650;color:var(--p-fg);font-variant-numeric:tabular-nums;line-height:1.2}
  .wbsb-tip__sec-val i{font-style:normal;font-size:10.5px;font-weight:400;color:var(--p-fg2);margin-left:3px}
  .wbsb-tip__chip{display:inline-block;padding:1px 7px;border-radius:4px;background:var(--p-track);color:var(--p-fg2);font-size:10.5px;font-weight:600;letter-spacing:0}
  .wbsb-tip__meter{display:flex;gap:2px;height:8px;border-radius:2px;overflow:hidden;background:var(--p-track);margin:4px 0 5px}
  .wbsb-tip__meter i{display:block;height:100%;min-width:1px}
  .wbsb-tip__legend{display:flex;flex-wrap:wrap;gap:3px 10px;font-size:10.5px;color:var(--p-fg2)}
  .wbsb-tip__legend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
  .wbsb-tip__legend em{width:6px;height:6px;border-radius:2px;display:inline-block;flex:none}
  .wbsb-tip__note{font-size:10.5px;color:var(--p-fg3);margin-top:4px}
  .wbsb-tip__chart{display:block;width:100%;height:46px;overflow:visible}
  .wbsb-tip__grid{stroke:var(--p-grid)}
  .wbsb-tip__chart-key{display:flex;gap:12px;font-size:10.5px;color:var(--p-fg2);margin-top:4px}
  .wbsb-tip__chart-key span{display:inline-flex;align-items:center;gap:4px}
  .wbsb-tip__chart-key i{width:10px;height:2px;border-radius:1px;display:inline-block}
  .wbsb-tip__chart-stats{font-size:10.5px;color:var(--p-fg3);margin-top:3px}
  .wbsb-tip__chart-stats b{font-weight:600;color:var(--p-fg2)}
  .wbsb-tip__kv-grid{display:grid;grid-template-columns:1fr 1fr;column-gap:18px}
  .wbsb-tip__kv{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:4px 0;font-size:11px;color:var(--p-fg2);border-bottom:1px solid var(--p-kvline);min-width:0}
  .wbsb-tip__kv.wide{grid-column:1/-1}
  .wbsb-tip__kv span{white-space:nowrap}
  .wbsb-tip__kv b{font-weight:600;font-size:11.5px;color:var(--p-fg);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  .wbsb-tip__subs{margin-top:5px}
  .wbsb-tip__sub{padding:5px 0;border-bottom:1px solid var(--p-kvline)}
  .wbsb-tip__sub:last-child{border-bottom:none;padding-bottom:0}
  .wbsb-tip__sub-main{display:flex;align-items:baseline;gap:5px;min-width:0}
  .wbsb-tip__sub-name{font-size:11px;font-weight:600;color:var(--p-fg);white-space:nowrap}
  .wbsb-tip__sub-desc{font-size:10.5px;color:var(--p-fg2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  .wbsb-tip__sub-tok{margin-left:auto;font-size:10.5px;color:var(--p-fg3);white-space:nowrap;flex:none}
  .wbsb-tip__sub-tok b{font-weight:600;color:var(--p-fg);font-variant-numeric:tabular-nums}
  .wbsb-tip__sub-meta{font-size:10px;color:var(--p-fg3);margin-top:2px;font-variant-numeric:tabular-nums}
  .wbsb-tip__rounds{display:flex;flex-direction:column}
  .wbsb-tip__rrow{display:flex;gap:8px;font-size:10.5px;color:var(--p-fg2);padding:3px 0;border-bottom:1px solid var(--p-kvline);font-variant-numeric:tabular-nums}
  .wbsb-tip__rrow:last-child{border-bottom:none}
  .wbsb-tip__rrow span:first-child{width:48px;flex:none;color:var(--p-fg);font-weight:500;white-space:nowrap}
  .wbsb-tip__rrow span:nth-child(2){width:36px;flex:none;white-space:nowrap}
  .wbsb-tip__rrow span:nth-child(3){flex:1;text-align:right;white-space:nowrap}
  .wbsb-tip__rrow span:nth-child(4){width:60px;flex:none;text-align:right;white-space:nowrap}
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
    // antigravity 风格：token / 积分（次要）+ 速度（绿高亮）+ 右侧小环图标，紧贴原生上下文环左侧
    root.innerHTML =
      '<span class="wbsb__item"><span class="wbsb__val" data-k="tok">—</span><span class="wbsb__unit">tok</span></span>' +
      '<span class="wbsb__item"><span class="wbsb__val" data-k="credits">—</span><span class="wbsb__unit">积分</span></span>' +
      '<span class="wbsb__speed">' +
        '<span class="wbsb__val" data-k="tps">—</span>' +
        '<span class="wbsb__unit">tok/s</span>' +
        '<svg class="wbsb__icon" viewBox="0 0 16 16" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.4"></circle>' +
          '<path d="M6.5 5.5 L9.7 8 L6.5 10.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path>' +
        '</svg>' +
      '</span>';
    (document.body || document.documentElement).appendChild(root);
    // v2.1：hover 只做轻量高亮（CSS）；点击胶囊切换面板开/关；点面板外或 ESC 关闭
    root.addEventListener('click', (e) => {
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* ignore */ }
      toggleTip();
    });
    S.root = root;
  }

  // 点击面板外 / 按 ESC 关闭面板（document 上只挂一次，destroy 时移除）
  function onDocClick(e) {
    if (!S.open) return;
    const t = e.target;
    if (S.root && t && S.root.contains(t)) return;
    if (S.tip && t && S.tip.contains(t)) return;
    hideTip();
  }
  function onDocKey(e) {
    if (!S.open) return;
    if (e.key === 'Escape' || e.key === 'Esc' || e.keyCode === 27) hideTip();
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

  /* ---------------------------------------------------------------- 面板 */
  // 方案 B · 数据仪表：上下文 / 吞吐与缓存 / 会话统计 / 子代理 / 每轮明细，全部中文段标题
  const CTX_CATS = [
    { key: 'conversation', label: 'Messages', color: 'var(--p-c1)' },
    { key: 'mcp', label: 'MCP', color: 'var(--p-c2)' },
    { key: 'tools', label: '系统工具', color: 'var(--p-c3)' },
    { key: 'systemPrompt', label: '系统提示词', color: 'var(--p-c4)' },
    { key: 'skills', label: '技能预设', color: 'var(--p-c5)' },
  ];
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : 0));
  const esc = (v) => String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const kv = (k, v, cls) => `<div class="wbsb-tip__kv${cls ? ' ' + cls : ''}"><span>${k}</span><b>${v}</b></div>`;
  const secVal = (v) => `<span class="wbsb-tip__sec-val">${v}</span>`;
  const secHead = (name, right) => '<div class="wbsb-tip__sec-h"><span class="wbsb-tip__sec-name">' + name + '</span>' + (right || '') + '</div>';
  const fmtSecs = (v) => (v == null || !isFinite(v) ? '—' : (Math.round(v * 10) / 10).toFixed(1) + 's');

  function contextSection(d) {
    const used = d.contextUsed, size = d.contextSize;
    if (used == null || !(size > 0)) return '';
    const pct = d.contextPercent != null ? d.contextPercent : (used / size) * 100;
    const bd = d.contextBreakdown && typeof d.contextBreakdown === 'object' ? d.contextBreakdown : {};
    const cats = CTX_CATS.map((c) => ({ ...c, v: num(bd[c.key]) })).filter((x) => x.v > 0);
    const sum = cats.reduce((a, x) => a + x.v, 0);
    const scale = sum > 0 ? Math.min(size / sum, 1) : 1;
    const items = cats.map((x) => ({ ...x, v: Math.round(x.v * scale) })).filter((x) => x.v > 0);
    const catSum = items.reduce((a, x) => a + x.v, 0);
    let bar;
    if (items.length) {
      bar = items.map((x) => `<i style="width:${(x.v / size * 100).toFixed(2)}%;background:${x.color}"></i>`).join('');
    } else {
      const u = Math.max(0, Math.min(size, used));
      bar = `<i style="width:${(u / size * 100).toFixed(2)}%;background:var(--p-c1)"></i>`;
    }
    const free = Math.max(0, size - (items.length ? catSum : Math.max(0, Math.min(size, used))));
    const legend = items.map((x) => `<span><em style="background:${x.color}"></em>${esc(x.label)} ${((x.v / size) * 100).toFixed(1)}%</span>`).join('')
      + (free > 0 ? `<span><em style="background:var(--p-c0)"></em>Free space ${((free / size) * 100).toFixed(1)}%</span>` : '');
    return '<div class="wbsb-tip__sec">' +
      secHead('上下文', secVal(pct.toFixed(1) + '%<i>used</i>')) +
      '<div class="wbsb-tip__meter">' + bar + '</div>' +
      '<div class="wbsb-tip__legend">' + legend + '</div>' +
      '<div class="wbsb-tip__note">' + fmtTok(used) + ' / ' + fmtTok(size) + ' tokens</div>' +
      '</div>';
  }

  function chartSection(d) {
    const s0 = Array.isArray(d.series) ? d.series.filter((x) => x && x.t != null && isFinite(x.t)) : [];
    if (s0.length < 2) return '';
    const W = 340, H = 52, top = 5, bottom = 48;
    const range = bottom - top;
    const maxT = Math.max(20, ...s0.map((x) => x.t)) * 1.1;
    const xAt = (i) => (i / (s0.length - 1)) * W;
    const yT = (v) => bottom - (Math.max(0, Math.min(v, maxT)) / maxT) * range;
    const yC = (v) => bottom - (Math.max(0, Math.min(100, v == null ? 0 : v)) / 100) * range;
    const path = (fn) => s0.map((x, i) => (i ? 'L' : 'M') + xAt(i).toFixed(1) + ' ' + fn(x).toFixed(1)).join(' ');
    const avgT = s0.reduce((a, x) => a + x.t, 0) / s0.length;
    const peak = d.tpsPeak != null ? d.tpsPeak : Math.max(...s0.map((x) => x.t));
    const latest = d.tpsLatest != null ? d.tpsLatest : s0[s0.length - 1].t;
    return '<div class="wbsb-tip__sec">' +
      secHead('吞吐与缓存', secVal('最近 ' + s0.length + ' 步')) +
      '<svg class="wbsb-tip__chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true">' +
        '<line class="wbsb-tip__grid" x1="0" y1="48" x2="' + W + '" y2="48" stroke-width="1" stroke-dasharray="2 3"></line>' +
        '<line class="wbsb-tip__grid" x1="0" y1="26" x2="' + W + '" y2="26" stroke-width="1" stroke-dasharray="2 3"></line>' +
        '<path d="' + path((x) => yC(x.c)) + '" fill="none" stroke="var(--p-cache)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path d="' + path((x) => yT(x.t)) + '" fill="none" stroke="var(--p-speed)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>' +
      '<div class="wbsb-tip__chart-key"><span><i style="background:var(--p-speed)"></i>速度 (tok/s)</span><span><i style="background:var(--p-cache)"></i>缓存命中 (%)</span></div>' +
      '<div class="wbsb-tip__chart-stats">均速 <b>' + fmtTps(avgT) + '</b> · 峰值 <b>' + fmtTps(peak) + '</b> · 最新 <b>' + fmtTps(latest) + '</b></div>' +
      '</div>';
  }

  function statsSection(d) {
    const cells = [];
    cells.push(kv('轮次', `${fmtInt(d.rounds)} 轮 · ${fmtInt(d.steps)} 步`));
    if (d.model) cells.push(kv('模型', esc(d.model)));
    if (d.totalTokens != null) cells.push(kv('会话总 token', fmtTok(d.totalTokens)));
    if (d.credits != null) cells.push(kv('会话积分', fmtCredits(d.credits)));
    if (d.cacheHitRate != null) cells.push(kv('缓存命中', fmtPct(d.cacheHitRate)));
    if (typeof d.reasoningTokens === 'number' && isFinite(d.reasoningTokens) && d.reasoningTokens > 0) {
      cells.push(kv('思考 token', fmtTok(d.reasoningTokens)));
    }
    if (typeof d.toolCalls === 'number' && isFinite(d.toolCalls) && d.toolCalls > 0) {
      let t = fmtInt(d.toolCalls) + ' 次';
      if (typeof d.toolTimeSec === 'number' && isFinite(d.toolTimeSec) && d.toolTimeSec > 0) t += ' · ' + fmtSecs(d.toolTimeSec);
      cells.push(kv('工具调用', t));
    }
    if (!cells.length) return '';
    return '<div class="wbsb-tip__sec">' + secHead('会话统计') +
      '<div class="wbsb-tip__kv-grid">' + cells.join('') + '</div></div>';
  }

  function subagentSection(d) {
    if (!(d.subagentCount > 0)) return '';
    const cells = [];
    cells.push(kv('子代理 token', fmtTok(d.subagentTokens)));
    cells.push(kv('子代理积分', fmtCredits(d.subagentCredits)));
    cells.push(kv('子代理步数', fmtInt(d.subagentSteps)));
    const subCache = d.subagentInputTokens > 0 && d.subagentCachedTokens != null
      ? fmtPct((d.subagentCachedTokens / d.subagentInputTokens) * 100) : '—';
    cells.push(kv('子代理缓存', subCache));
    cells.push(kv('主会话', `${fmtTok(d.mainTokens)} tok · ${fmtCredits(d.mainCredits)} 积分`, 'wide'));
    cells.push(kv('合计（含子代理）', `${fmtTok(d.totalTokens)} tok · ${fmtCredits(d.credits)} 积分`, 'wide'));
    let subs = '';
    const list = Array.isArray(d.subagents) ? d.subagents.filter((s) => s && typeof s === 'object') : [];
    if (list.length) {
      subs = '<div class="wbsb-tip__subs">' + list.map((s) => {
        const meta = [];
        if (s.steps != null) meta.push(fmtInt(s.steps) + ' 步');
        if (typeof s.credits === 'number' && isFinite(s.credits) && s.credits > 0) meta.push(fmtCredits(s.credits) + ' 积分');
        if (typeof s.cacheRate === 'number' && isFinite(s.cacheRate)) meta.push('缓存 ' + s.cacheRate.toFixed(1) + '%');
        const desc = s.description ? `<span class="wbsb-tip__sub-desc">${esc(s.description)}</span>` : '';
        return '<div class="wbsb-tip__sub">' +
          '<div class="wbsb-tip__sub-main"><span class="wbsb-tip__sub-name">' + esc(s.name || s.id || '子代理') + '</span>' + desc +
            '<span class="wbsb-tip__sub-tok"><b>' + fmtTok(s.tokens) + '</b> tok</span></div>' +
          (meta.length ? '<div class="wbsb-tip__sub-meta">' + meta.join(' · ') + '</div>' : '') +
          '</div>';
      }).join('') + '</div>';
    }
    return '<div class="wbsb-tip__sec">' +
      secHead('子代理', '<span class="wbsb-tip__chip">' + fmtInt(d.subagentCount) + ' 个</span>') +
      '<div class="wbsb-tip__kv-grid">' + cells.join('') + '</div>' + subs + '</div>';
  }

  function roundsSection(d) {
    const list = Array.isArray(d.roundsList) ? d.roundsList.filter((r) => r && typeof r === 'object' && r.round > 0) : [];
    if (!list.length) return '';
    const rows = list.map((r) =>
      '<div class="wbsb-tip__rrow"><span>第 ' + fmtInt(r.round) + ' 轮</span><span>' + fmtInt(r.steps) + ' 步</span>' +
      '<span>' + fmtTok(r.tokens) + ' tok</span><span>' + fmtCredits(r.credits) + ' 积分</span></div>').join('');
    return '<div class="wbsb-tip__sec">' +
      secHead('每轮明细', secVal('最近 ' + list.length + ' 轮')) +
      '<div class="wbsb-tip__rounds">' + rows + '</div></div>';
  }

  function tipHtml(d) {
    return '<div class="wbsb-tip__head"><span class="wbsb-tip__title">WorkBuddy 状态条</span><span class="wbsb-tip__badge">本机只读</span></div>' +
      contextSection(d) + chartSection(d) + statsSection(d) + subagentSection(d) + roundsSection(d);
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

  // 面板锚在输入框卡片上方（不遮输入区）：右缘与胶囊右缘对齐，不跟随鼠标
  function positionTip() {
    const tip = S.tip, root = S.root;
    if (!tip || !root) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const cr = root.getBoundingClientRect();
    const card = findComposerRect();
    const gap = 10;
    const cardTop = card && card.top > 0 ? card.top : cr.top;
    const tw = tip.offsetWidth || 382;
    let left = cr.right - tw;
    left = Math.max(8, Math.min(left, Math.max(8, vw - tw - 8)));
    // 面板高度不超出「卡片上方可用空间」，也不超出视口；内容多时内部滚动
    const avail = Math.max(120, Math.min(vh - 16, Math.round(cardTop - gap - 8)));
    const mh = avail + 'px';
    if (tip.style.maxHeight !== mh) tip.style.maxHeight = mh;
    const th = tip.offsetHeight;
    const top = Math.max(8, Math.round(cardTop - gap - th));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = top + 'px';
  }

  function refreshTip(d) {
    const tip = S.tip;
    if (!tip || !S.open || !d) return;
    const html = tipHtml(d);
    if (tip.__wbsbHtml !== html) {
      tip.innerHTML = html;
      tip.__wbsbHtml = html;
    }
    positionTip();
  }

  function showTip() {
    const sid = syncSession();
    const d = S.data;
    if (!S.root || !sid || !d || !d.ok || !(d.rounds > 0 || d.steps > 0) || (d.sessionId && d.sessionId !== sid)) return;
    if (S.root.classList.contains('wbsb--hidden')) return;
    const tip = ensureTip();
    S.open = true;
    S.root.classList.add('wbsb--on');
    tip.classList.add('wbsb-tip--show');
    tip.setAttribute('aria-hidden', 'false');
    tip.__wbsbHtml = '';
    refreshTip(d);
  }

  function hideTip() {
    S.open = false;
    if (S.root) S.root.classList.remove('wbsb--on');
    if (S.tip) {
      S.tip.classList.remove('wbsb-tip--show');
      S.tip.setAttribute('aria-hidden', 'true');
    }
  }

  function toggleTip() {
    if (S.open) hideTip(); else showTip();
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
    root.removeAttribute('title');
    root.setAttribute('aria-label', tooltip(d));
    const live = !!d.working;
    root.classList.toggle('wbsb--live', live);
    S.live = live;
    root.classList.remove('wbsb--hidden');
    root.classList.toggle('wbsb--on', S.open);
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
      if (S.open) positionTip();
    } catch (e) { /* 渲染失败绝不影响宿主 */ }
  }

  /* ---------------------------------------------------------------- 启动 */
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKey, true);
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
      try { document.removeEventListener('click', onDocClick, true); } catch (e) { /* ignore */ }
      try { document.removeEventListener('keydown', onDocKey, true); } catch (e) { /* ignore */ }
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
        lastPush: S.lastPush, open: S.open, data: S.data,
      };
    },
  };
})();
