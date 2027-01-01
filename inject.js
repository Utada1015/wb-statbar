/* ============================================================================
 * wb-statbar · 输入框下沿状态条（WorkBuddy 渲染进程注入脚本）
 *
 * 位置：输入框工具栏右侧，紧贴原生上下文占用环左侧（胶囊：token · 积分 · tok/s + 圆环箭头图标）。
 *       固定定位，不修改宿主 DOM 结构。
 * 交互：hover 胶囊只做轻量高亮；点击胶囊在输入框卡片上方展开/收起数据仪表面板（方案 B），
 *       点面板外或按 ESC 关闭；面板打开期间数据随 agent 推送实时刷新。
 * 面板：顶栏「统计 / 概览」页签。两页分工不重复：
 *       统计页：上下文分项 · 吞吐与缓存曲线 · 会话统计 · 子代理（仅存在子代理时）· 每轮明细；
 *       概览页（方案 A）：任务进度 · 工具调用分布 · 文件变更 · 产物，有数据才渲染该卡；长列表默认折叠，可点按钮展开全部。
 *       两页同宽 440px、同高（= 两页默认折叠内容所需高度的较大者，封顶可用空间）：切换页签不跳宽 / 不跳高 / 不跳位；
 *       概览展开长列表不改变面板高度，超出的内容在面板内滚动。
 *       用量类数字（token / 积分 / 缓存 / 均速 / 模型）只在统计页；子代理明细只在统计页。
 *
 * 数据全部由本机守护进程 agent.mjs 计算后经 CDP 推入（window.__wbStatbar.update）。
 * 本脚本只负责：捕获当前会话 id、定位输入框、渲染。
 * 幂等：重复注入会按 BUILD 指纹替换旧实例，不叠加。
 * ========================================================================== */
(() => {
  'use strict';

  const VERSION = '3.0.4';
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
    view: 'stats',    // 面板页签：'stats' 统计（默认） / 'overview' 概览（两页同宽 440px、同高）
    panelH: 0,        // 两页统一的面板高度（按两页「折叠态」内容取较大者，封顶可用空间）
    measure: null,    // 离屏测量容器（量两页自然高度用）
    expand: {},       // 概览长列表的展开状态：{ todos, files, artifacts }（关闭面板 / 切页签时复位）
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
    white-space:nowrap;user-select:none;pointer-events:auto;cursor:pointer;-webkit-app-region:no-drag;
    color:var(--wb-color-text-secondary,rgba(150,150,150,.92));
    background:transparent;border:1px solid transparent;border-radius:999px;
    transition:background .15s ease,border-color .15s ease,box-shadow .15s ease,transform .15s ease,opacity .18s ease;
    --wbsb-accent:#178a5d}
  body.dark .wbsb,body.cb-dark .wbsb,body.vscode-dark .wbsb,html.dark .wbsb{--wbsb-accent:#4ad295}
  /* hover 态 / 面板打开（激活态）：药丸形（999px 圆角）白玻璃底 + 柔光阴影 + 上浮 1px，数值微亮 */
  .wbsb:hover,.wbsb--on{background:rgba(255,255,255,.72);border-color:rgba(16,19,26,.06);
    box-shadow:0 4px 14px rgba(15,23,42,.08);transform:translateY(-1px)}
  body.dark .wbsb:hover,body.dark .wbsb--on,body.cb-dark .wbsb:hover,body.cb-dark .wbsb--on,
  body.vscode-dark .wbsb:hover,body.vscode-dark .wbsb--on,html.dark .wbsb:hover,html.dark .wbsb--on{
    background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.12);box-shadow:0 4px 14px rgba(0,0,0,.4)}
  .wbsb--hidden{opacity:0!important;visibility:hidden;pointer-events:none}
  .wbsb--stale{opacity:.42}
  /* 窄栏/右侧面板打开时的降级：compact 只留速度，mini 只留圆环图标，tight 放不下就藏起来 */
  .wbsb--compact .wbsb__item{display:none}
  .wbsb--mini .wbsb__item{display:none}
  .wbsb--mini .wbsb__speed .wbsb__val,.wbsb--mini .wbsb__speed .wbsb__unit{display:none}
  .wbsb--mini .wbsb__speed{gap:0}
  .wbsb--tight{visibility:hidden;opacity:0!important;pointer-events:none}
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

  /* ---- 方案 B · 数据仪表：点击胶囊开/关，锚在胶囊正上方 ---- */
  .wbsb-tip{position:fixed;left:0;top:0;z-index:2147483001;box-sizing:border-box;width:440px;max-width:calc(100vw - 16px);
    max-height:calc(100vh - 16px);overflow-y:auto;padding:8px 14px 6px;border-radius:8px;
    font-family:inherit;font-size:12px;line-height:1.3;letter-spacing:.01em;font-variant-numeric:tabular-nums;
    text-align:left;white-space:normal;pointer-events:auto;user-select:none;-webkit-app-region:no-drag;
    visibility:hidden;opacity:0;transition:opacity .12s ease,height .16s ease,top .16s ease;
    --p-fg:#0f172a;--p-fg2:#64748b;--p-fg3:#94a3b8;
    --p-line:#e9edf2;--p-track:#eef1f5;--p-grid:#e8ecf1;--p-kvline:#f0f3f6;
    --p-bg:#fff;--p-bd:#d9dee5;--p-shadow:0 12px 32px rgba(15,23,42,.12),0 1px 2px rgba(15,23,42,.05);
    --p-speed:#0f7a4d;--p-cache:#5b7fa6;--p-danger:#dc2626;
    --p-c1:#3b82f6;--p-c2:#94a3b8;--p-c3:#10b981;--p-c4:#f59e0b;--p-c5:#8b5cf6;--p-c0:#e2e8f0;
    color:var(--p-fg);background:var(--p-bg);border:1px solid var(--p-bd);box-shadow:var(--p-shadow)}
  body.dark .wbsb-tip,body.cb-dark .wbsb-tip,body.vscode-dark .wbsb-tip,html.dark .wbsb-tip{
    --p-fg:#e6eaf0;--p-fg2:#9aa4b2;--p-fg3:#6b7684;
    --p-line:rgba(255,255,255,.08);--p-track:rgba(255,255,255,.08);--p-grid:rgba(255,255,255,.07);--p-kvline:rgba(255,255,255,.07);
    --p-bg:#191c21;--p-bd:rgba(255,255,255,.1);--p-shadow:0 14px 36px rgba(0,0,0,.55);
    --p-speed:#4ad295;--p-cache:#6fa8dc;--p-danger:#f87171;
    --p-c1:#3b82f6;--p-c2:#64748b;--p-c3:#10b981;--p-c4:#f59e0b;--p-c5:#8b5cf6;--p-c0:rgba(255,255,255,.1)}
  .wbsb-tip--show{visibility:visible;opacity:1}
  /* 面板固定 440px 宽 —— 统计 / 概览两页同宽，切换时左右边缘都不动 */
  /* 页签头：内容过长面板内部滚动时吸顶，滚到任何位置都能切「统计 / 概览」 */
  .wbsb-tip__head{position:sticky;top:-8px;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:8px;
    margin:0 -14px;padding:8px 14px 4px;background:var(--p-bg);box-shadow:0 1px 0 var(--p-line)}
  .wbsb-tip__tabs{display:inline-flex;align-items:center;gap:2px;padding:2px;margin-left:auto;border-radius:6px;background:var(--p-track)}
  .wbsb-tip__tab{appearance:none;-webkit-appearance:none;border:none;outline:none;background:transparent;margin:0;
    font-family:inherit;font-size:10.5px;font-weight:600;line-height:1.4;letter-spacing:.04em;color:var(--p-fg2);
    padding:2px 9px;border-radius:4px;cursor:pointer;white-space:nowrap;transition:background .12s ease,color .12s ease}
  .wbsb-tip__tab:hover{color:var(--p-fg)}
  .wbsb-tip__tab--on{background:var(--p-bg);color:var(--p-fg);box-shadow:0 1px 2px rgba(15,23,42,.14)}
  body.dark .wbsb-tip__tab--on,body.cb-dark .wbsb-tip__tab--on,body.vscode-dark .wbsb-tip__tab--on,html.dark .wbsb-tip__tab--on{
    background:rgba(255,255,255,.16);box-shadow:none}
  .wbsb-tip__title{font-size:10.5px;font-weight:600;letter-spacing:.08em;color:var(--p-fg3)}
  .wbsb-tip__badge{font-size:10px;color:var(--p-fg3)}
  .wbsb-tip__sec{padding:7px 0;border-bottom:1px solid var(--p-line)}
  .wbsb-tip__sec:last-child{border-bottom:none}
  .wbsb-tip__sec-h{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:5px}
  .wbsb-tip__sec-name{font-size:10.5px;font-weight:600;letter-spacing:.08em;color:var(--p-fg3)}
  /* 分节小符号：12px 线性图标，跟标题同色，每个板块固定一个 */
  .wbsb-tip__sec-ico{display:inline-block;width:12px;height:12px;margin-right:4px;vertical-align:-1.5px;
    fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round;stroke-linejoin:round;overflow:visible}
  .wbsb-tip__sec-val{font-size:15px;font-weight:650;color:var(--p-fg);font-variant-numeric:tabular-nums;line-height:1.2}
  .wbsb-tip__sec-val i{font-style:normal;font-size:10.5px;font-weight:400;color:var(--p-fg2);margin-left:3px}
  .wbsb-tip__chip{display:inline-block;padding:1px 7px;border-radius:4px;background:var(--p-track);color:var(--p-fg2);font-size:10.5px;font-weight:600;letter-spacing:0}
  .wbsb-tip__meter{display:flex;gap:2px;height:8px;border-radius:2px;overflow:hidden;background:var(--p-track);margin:4px 0 5px}
  .wbsb-tip__meter i{display:block;height:100%;min-width:1px}
  .wbsb-tip__legend{display:flex;flex-wrap:wrap;gap:3px 10px;font-size:10.5px;color:var(--p-fg2)}
  .wbsb-tip__legend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
  .wbsb-tip__legend em{width:6px;height:6px;border-radius:2px;display:inline-block;flex:none}
  .wbsb-tip__note{font-size:10.5px;color:var(--p-fg3);margin-top:4px}
  /* 长列表展开 / 收起按钮（概览：任务进度 / 文件变更 / 产物） */
  .wbsb-tip__more{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:3px;margin:5px 0 0;padding:2px 6px;
    border:none;border-radius:4px;background:transparent;color:var(--p-fg2);font-family:inherit;font-size:10.5px;font-weight:600;line-height:1.4;
    letter-spacing:0;cursor:pointer;user-select:none;-webkit-app-region:no-drag;transition:background .12s ease,color .12s ease}
  .wbsb-tip__more:hover{color:var(--p-fg);background:var(--p-track)}
  .wbsb-tip__chev{width:8px;height:8px;flex:none;fill:none;stroke:currentColor;stroke-width:1.3;stroke-linecap:round;stroke-linejoin:round;transition:transform .15s ease}
  .wbsb-tip__more[aria-expanded="true"] .wbsb-tip__chev{transform:rotate(180deg)}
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
  /* ---- 概览（方案 A）：任务进度 / 工具调用分布 / 文件变更 / 产物 ---- */
  .wbsb-tip__sum{font-size:12px;font-weight:650;color:var(--p-fg);font-variant-numeric:tabular-nums;white-space:nowrap}
  .wbsb-tip__meter--prog{height:6px;border-radius:3px;margin:5px 0 6px}
  .wbsb-tip__todos{display:flex;flex-direction:column}
  .wbsb-tip__todo{display:flex;align-items:baseline;gap:6px;padding:3px 0;font-size:11px;line-height:1.35;border-bottom:1px solid var(--p-kvline);min-width:0}
  .wbsb-tip__todo:last-child{border-bottom:none}
  .wbsb-tip__todo-ico{flex:none;width:12px;text-align:center;font-size:10.5px;font-weight:700;line-height:1.35}
  .wbsb-tip__todo-txt{flex:1;min-width:0;color:var(--p-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .wbsb-tip__todo-st{flex:none;font-size:10px;font-weight:600;letter-spacing:.02em;white-space:nowrap}
  .wbsb-tip__todo--done .wbsb-tip__todo-ico,.wbsb-tip__todo--done .wbsb-tip__todo-st{color:var(--p-speed)}
  .wbsb-tip__todo--done .wbsb-tip__todo-txt{color:var(--p-fg2)}
  .wbsb-tip__todo--doing .wbsb-tip__todo-ico,.wbsb-tip__todo--doing .wbsb-tip__todo-st{color:var(--p-c4)}
  .wbsb-tip__todo--todo .wbsb-tip__todo-ico,.wbsb-tip__todo--todo .wbsb-tip__todo-st{color:var(--p-fg3)}
  .wbsb-tip__chips{display:flex;flex-wrap:wrap;gap:4px 6px;margin-top:5px}
  .wbsb-tip__chips .wbsb-tip__chip b{font-weight:600;color:var(--p-fg);margin-left:3px;font-variant-numeric:tabular-nums}
  .wbsb-tip__files,.wbsb-tip__arts{display:flex;flex-direction:column;margin-top:5px}
  .wbsb-tip__frow,.wbsb-tip__arow{display:flex;align-items:center;gap:6px;padding:3px 0;font-size:11px;min-width:0;border-bottom:1px solid var(--p-kvline)}
  .wbsb-tip__frow:last-child,.wbsb-tip__arow:last-child{border-bottom:none}
  .wbsb-tip__op{flex:none;width:14px;height:14px;border-radius:3px;display:inline-flex;align-items:center;justify-content:center;
    font-size:9px;font-weight:700;line-height:1;letter-spacing:0;color:var(--p-fg2);background:var(--p-track)}
  .wbsb-tip__op--a{color:var(--p-c3);background:rgba(16,185,129,.14)}
  .wbsb-tip__op--m{color:var(--p-c4);background:rgba(245,158,11,.14)}
  .wbsb-tip__op--d{color:var(--p-danger);background:rgba(220,38,38,.12)}
  .wbsb-tip__fname,.wbsb-tip__aname{flex:1;min-width:0;color:var(--p-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .wbsb-tip__ameta{flex:none;max-width:46%;font-size:10px;color:var(--p-fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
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
        // v2.1.1：量出锚点左侧、工具栏左组控件的右缘，避免窄栏 / 右侧面板打开时胶囊挤到按钮上
        root.classList.remove('wbsb--compact', 'wbsb--mini', 'wbsb--tight');
        let limit = 8;
        try {
          const tb = anchor.closest('.cr-input-toolbar') || anchor.parentElement;
          if (tb) {
            for (const el of tb.querySelectorAll('button,[role="button"],a,select,input')) {
              if (el === root || root.contains(el) || anchor.contains(el)) continue;
              const r = el.getBoundingClientRect();
              if (r.width >= 6 && r.height >= 6 && r.right <= ar.left - 1 && r.right > limit) limit = r.right;
            }
          }
        } catch (e) { /* ignore */ }
        const room = ar.left - limit - 8;
        let w = root.offsetWidth || 220;
        if (w > room) { root.classList.add('wbsb--compact'); w = root.offsetWidth; }
        if (w > room) { root.classList.add('wbsb--mini'); w = root.offsetWidth; }
        if (w > room) { root.classList.add('wbsb--tight'); return; }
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
  // 分节小符号（12×12 线性图标，按板块名映射；实心点用内联 style 覆盖 CSS 的 fill:none）
  const DOT = ' style="fill:currentColor;stroke:none"';
  const SEC_ICONS = {
    // 统计页
    '上下文': '<circle cx="6" cy="6" r="4.4"/><circle cx="6" cy="6" r="1.4"' + DOT + '/>',                    // 同心环 · 上下文占用
    '吞吐与缓存': '<path d="M1 8.5h2l1.7-5 2.1 6.5 1.7-4 1.2 2.5H11"/>',                                       // 脉冲曲线 · 速度/缓存
    '会话统计': '<path d="M2.2 10.2V6.4M6 10.2V2.2M9.8 10.2V8"/>',                                              // 柱状图
    '子代理': '<circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="9" r="1.5"/><path d="M4.5 3H7a1.8 1.8 0 0 1 1.8 1.8v2.7"/>', // 分支节点
    '每轮明细': '<path d="M4 2.8h6.2M4 6h6.2M4 9.2h4.4"/><circle cx="1.7" cy="2.8" r=".85"' + DOT + '/><circle cx="1.7" cy="6" r=".85"' + DOT + '/><circle cx="1.7" cy="9.2" r=".85"' + DOT + '/>', // 列表
    // 概览页
    '任务进度': '<rect x="1.8" y="1.8" width="8.4" height="8.4" rx="2"/><path d="M3.9 6.1l1.5 1.5 2.8-3.1"/>',  // 勾选框
    '工具调用分布': '<path d="M2.6 3.3l2.3 2.4-2.3 2.4M6.6 8.4h3.1"/>',                                          // 终端提示符
    '文件变更': '<path d="M3.1 1.7h3.8l2.3 2.3v6.3H3.1z"/><path d="M6.9 1.7V4h2.3"/>',                          // 文档折角
    '产物': '<path d="M6 1.5l4.3 2.4v4.2L6 10.5 1.7 8.1V3.9z"/><path d="M1.7 3.9L6 6.3l4.3-2.4M6 6.3v4.2"/>',   // 立方体
  };
  const secIco = (name) => {
    const body = SEC_ICONS[name];
    if (!body) return '';
    return '<svg class="wbsb-tip__sec-ico" viewBox="0 0 12 12" aria-hidden="true">' + body + '</svg>';
  };
  const secHead = (name, right) => '<div class="wbsb-tip__sec-h"><span class="wbsb-tip__sec-name">' + secIco(name) + name + '</span>' + (right || '') + '</div>';
  const fmtSecs = (v) => (v == null || !isFinite(v) ? '—' : (Math.round(v * 10) / 10).toFixed(1) + 's');

  function contextSection(d) {
    const used = d.contextUsed, size = d.contextSize;
    if (used == null || !(size > 0)) return '';
    const pctRaw = Number(d.contextPercent != null ? d.contextPercent : (used / size) * 100);
    const pct = isFinite(pctRaw) ? pctRaw : 0;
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
    const hasSub = d.subagentCount > 0;
    cells.push(kv('轮次', `${fmtInt(d.rounds)} 轮 · ${fmtInt(d.steps)} 步`));
    if (d.model) cells.push(kv('模型', esc(d.model)));
    // 会话总 token / 积分本身就是含子代理的合计（collector: totalTokens = main + subagents），
    // 有子代理时在标签上注明，避免与下方「主会话」行对不上账而被当成两套数字。
    if (d.totalTokens != null) cells.push(kv(hasSub ? '总 token（含子代理）' : '会话总 token', fmtTok(d.totalTokens)));
    if (d.credits != null) cells.push(kv(hasSub ? '总积分（含子代理）' : '会话积分', fmtCredits(d.credits)));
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
    // 只保留「主会话」拆分；「合计（含子代理）」已由上方「总 token（含子代理）/ 总积分（含子代理）」给出，不再重复一遍
    cells.push(kv('主会话', `${fmtTok(d.mainTokens)} tok · ${fmtCredits(d.mainCredits)} 积分`, 'wide'));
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

  /* ------------------------------------------------------ 概览（方案 A） */
  // 与统计页同一套设计语言（.wbsb-tip__sec / sec-name / sec-val / chip / kv-grid / meter），
  // 只展示有数据的卡片；所有值经过 isFinite 校验，缺数据不渲染、不出现 undefined / NaN。
  // 与统计页分工（不重复展示）：
  //   统计页 = 过程与用量（上下文 / 吞吐缓存 / 会话统计 / 子代理明细 / 每轮明细）；
  //   概览页 = 任务与产出（任务进度 / 工具调用分布 / 文件变更 / 产物）。
  //   子代理明细、token / 积分 / 缓存 / 均速 / 模型只在统计页出现，概览页不再重复。
  const fmtBytes = (v) => {
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return '';
    if (v < 1024) return Math.round(v) + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB';
    return (v / 1073741824).toFixed(1) + ' GB';
  };
  const baseName = (p) => {
    const s = String(p == null ? '' : p).replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return i >= 0 ? s.slice(i + 1) : s;
  };
  const isNum = (v) => typeof v === 'number' && isFinite(v);

  // 列表折叠 / 展开：「展开其余 N 个…」「收起」按钮（data-wbsb-more 由 onTipClick 委托处理）
  const CHEV = '<svg class="wbsb-tip__chev" viewBox="0 0 8 8" aria-hidden="true"><path d="M1.6 2.8L4 5.3l2.4-2.5"/></svg>';
  function moreBtn(key, open, restN, unit) {
    return '<button type="button" class="wbsb-tip__more" data-wbsb-more="' + esc(key) +
      '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      (open ? '收起' : '展开其余 ' + restN + ' ' + unit) + CHEV + '</button>';
  }

  // 1) 任务进度：已完成 X / Y · P% + 进度条（已完成=绿 / 进行中=琥珀）+ 列表（进行中、待办优先，默认 10 条，可展开全部）
  function ovTodos(d) {
    const raw = Array.isArray(d.todos) ? d.todos : [];
    const items = [];
    for (const t of raw) {
      if (!t || typeof t !== 'object') continue;
      const idn = Number(t.id);
      if (!isFinite(idn)) continue;
      const subject = typeof t.subject === 'string' && t.subject.trim() ? t.subject.trim() : '任务 #' + idn;
      const status = t.status === 'completed' ? 'completed' : (t.status === 'in_progress' ? 'in_progress' : 'pending');
      items.push({ id: idn, subject, status });
    }
    if (!items.length) return '';
    items.sort((a, b) => a.id - b.id);
    const total = items.length;
    const done = items.filter((x) => x.status === 'completed').length;
    const doing = items.filter((x) => x.status === 'in_progress').length;
    const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
    let bar = '';
    if (done > 0) bar += '<i style="width:' + ((done / total) * 100).toFixed(2) + '%;background:var(--p-c3)"></i>';
    if (doing > 0) bar += '<i style="width:' + ((doing / total) * 100).toFixed(2) + '%;background:var(--p-c4)"></i>';
    const rank = { in_progress: 0, pending: 1, completed: 2 };
    const sorted = items.slice().sort((a, b) => (rank[a.status] - rank[b.status]) || (a.id - b.id));
    const LIMIT = 10;
    const all = !!S.expand.todos;
    const shown = all ? sorted : sorted.slice(0, LIMIT);
    const hidden = sorted.length - LIMIT;
    const rows = shown.map((t) => {
      const cls = t.status === 'completed' ? 'done' : (t.status === 'in_progress' ? 'doing' : 'todo');
      const ico = t.status === 'completed' ? '✓' : (t.status === 'in_progress' ? '●' : '○');
      const label = t.status === 'completed' ? '已完成' : (t.status === 'in_progress' ? '进行中' : '待办');
      return '<div class="wbsb-tip__todo wbsb-tip__todo--' + cls + '">' +
        '<span class="wbsb-tip__todo-ico">' + ico + '</span>' +
        '<span class="wbsb-tip__todo-txt" title="' + esc(t.subject) + '">' + esc(t.subject) + '</span>' +
        '<span class="wbsb-tip__todo-st">' + label + '</span></div>';
    }).join('');
    return '<div class="wbsb-tip__sec" data-ov="todos">' +
      secHead('任务进度', '<span class="wbsb-tip__sum">已完成 ' + done + ' / ' + total + ' · ' + pct + '%</span>') +
      '<div class="wbsb-tip__meter wbsb-tip__meter--prog">' + bar + '</div>' +
      '<div class="wbsb-tip__todos">' + rows + '</div>' +
      (sorted.length > LIMIT ? moreBtn('todos', all, hidden, '项') : '') +
      '</div>';
  }

  // 2) 工具调用分布：topTools chips（名字 ×次数，最多 8 个）。
  //    总次数 / 总用时是统计页「工具调用」的活，这里只给分布，不重复数字。
  function ovTools(d) {
    const n = isNum(d.toolCalls) ? d.toolCalls : 0;
    const list = Array.isArray(d.topTools)
      ? d.topTools.filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name) : [];
    if (!list.length && !(n > 0)) return '';
    const chips = list.slice(0, 8).map((t) => {
      const c = isNum(t.count) ? fmtInt(t.count) : '';
      return '<span class="wbsb-tip__chip">' + esc(t.name) + (c !== '' ? '<b>×' + c + '</b>' : '') + '</span>';
    }).join('');
    // 只有总数、拿不到分布时退回显示汇总，避免出现空卡
    const right = chips ? '' : '<span class="wbsb-tip__sec-val">' + fmtInt(n) + ' 次</span>';
    return '<div class="wbsb-tip__sec" data-ov="tools">' + secHead('工具调用分布', right) +
      (chips ? '<div class="wbsb-tip__chips">' + chips + '</div>' : '') + '</div>';
  }

  // 3) 文件变更：N 个文件 · 新增 a / 修改 b / 删除 c；列表默认 6 条（A/M/D 标记 + basename，title 放完整路径），
  //    可点「展开其余 N 个文件」看全部（collector 最多给 60 条明细，超出只给计数）
  function ovFiles(d) {
    const fc = d.fileChanges && typeof d.fileChanges === 'object' ? d.fileChanges : null;
    if (!fc) return '';
    const total = isNum(fc.total) ? fc.total : 0;
    if (!(total > 0)) return '';
    const parts = [];
    if (isNum(fc.add)) parts.push('新增 ' + fmtInt(fc.add));
    if (isNum(fc.modify)) parts.push('修改 ' + fmtInt(fc.modify));
    if (isNum(fc.delete)) parts.push('删除 ' + fmtInt(fc.delete));
    const right = '<span class="wbsb-tip__sec-val">' + fmtInt(total) +
      '<i> 个文件' + (parts.length ? ' · ' + parts.join(' / ') : '') + '</i></span>';
    const files = Array.isArray(fc.files)
      ? fc.files.filter((f) => f && typeof f === 'object' && typeof f.path === 'string' && f.path) : [];
    const LIMIT = 6;
    const all = !!S.expand.files;
    const shown = all ? files : files.slice(0, LIMIT);
    const rows = shown.map((f) => {
      const op = f.op === 'add' ? 'A' : (f.op === 'delete' ? 'D' : 'M');
      const cls = op === 'A' ? 'a' : (op === 'D' ? 'd' : 'm');
      const base = baseName(f.path) || f.path;
      return '<div class="wbsb-tip__frow" title="' + esc(f.path) + '">' +
        '<span class="wbsb-tip__op wbsb-tip__op--' + cls + '">' + op + '</span>' +
        '<span class="wbsb-tip__fname">' + esc(base) + '</span></div>';
    }).join('');
    const hidden = files.length - LIMIT;
    let footer = '';
    if (files.length > LIMIT) footer += moreBtn('files', all, hidden, '个文件');
    else if (!files.length) footer += '<div class="wbsb-tip__note">共 ' + fmtInt(total) + ' 个文件（无明细）</div>';
    // 展开后仍多于明细上限（collector 最多 60 条）：补一行说明，避免「展开了却还少」
    if (all && total > files.length) {
      footer += '<div class="wbsb-tip__note">共 ' + fmtInt(total) + ' 个，仅列出前 ' + fmtInt(files.length) + ' 个</div>';
    }
    return '<div class="wbsb-tip__sec" data-ov="files">' + secHead('文件变更', right) +
      (rows ? '<div class="wbsb-tip__files">' + rows + '</div>' : '') +
      footer + '</div>';
  }

  // 4) 产物：N 个 + 列表默认 6 条（name，title 放 contentType），可展开全部（collector 最多给 30 条）
  function ovArtifacts(d) {
    const count = isNum(d.artifactCount) ? d.artifactCount : 0;
    if (!(count > 0)) return '';
    const list = Array.isArray(d.artifacts) ? d.artifacts.filter((a) => a && typeof a === 'object') : [];
    const LIMIT = 6;
    const all = !!S.expand.artifacts;
    const shown = all ? list : list.slice(0, LIMIT);
    const rows = shown.map((a) => {
      const name = typeof a.name === 'string' && a.name ? a.name : '未命名';
      const ct = typeof a.contentType === 'string' ? a.contentType : '';
      const meta = [];
      if (ct) meta.push(ct);
      const sz = fmtBytes(a.size);
      if (sz) meta.push(sz);
      return '<div class="wbsb-tip__arow" title="' + esc(ct) + '">' +
        '<span class="wbsb-tip__aname">' + esc(name) + '</span>' +
        (meta.length ? '<span class="wbsb-tip__ameta">' + esc(meta.join(' · ')) + '</span>' : '') + '</div>';
    }).join('');
    const hidden = list.length - LIMIT;
    let footer = '';
    if (list.length > LIMIT) footer += moreBtn('artifacts', all, hidden, '个');
    else if (!list.length) footer += '<div class="wbsb-tip__note">共 ' + fmtInt(count) + ' 个（无明细）</div>';
    if (all && count > list.length) {
      footer += '<div class="wbsb-tip__note">共 ' + fmtInt(count) + ' 个，仅列出前 ' + fmtInt(list.length) + ' 个</div>';
    }
    return '<div class="wbsb-tip__sec" data-ov="artifacts">' +
      secHead('产物', '<span class="wbsb-tip__chip">' + fmtInt(count) + ' 个</span>') +
      (rows ? '<div class="wbsb-tip__arts">' + rows + '</div>' : '') +
      footer + '</div>';
  }

  function overviewHtml(d) {
    const body = ovTodos(d) + ovTools(d) + ovFiles(d) + ovArtifacts(d);
    return body || '<div class="wbsb-tip__sec"><div class="wbsb-tip__note">该会话暂无可展示的概览数据</div></div>';
  }

  function headHtml() {
    const tab = (v, label) =>
      '<button type="button" class="wbsb-tip__tab' + (S.view === v ? ' wbsb-tip__tab--on' : '') +
      '" data-wbsb-view="' + v + '" role="tab" aria-selected="' + (S.view === v ? 'true' : 'false') + '">' + label + '</button>';
    return '<div class="wbsb-tip__head"><span class="wbsb-tip__title">WorkBuddy 状态条</span>' +
      '<div class="wbsb-tip__tabs" role="tablist" aria-label="视图切换">' + tab('stats', '统计') + tab('overview', '概览') + '</div>' +
      '<span class="wbsb-tip__badge">本机只读</span></div>';
  }

  function statsHtml(d) {
    return contextSection(d) + chartSection(d) + statsSection(d) + subagentSection(d) + roundsSection(d);
  }

  // 离屏测量：把一页完整 HTML 放进同宽（440px）隐藏容器量自然高度（含边框）。
  // 不替换可见面板的 innerHTML，避免每次刷新闪屏。
  function measureHeight(html) {
    let box = S.measure;
    if (!box || !box.isConnected) {
      box = document.createElement('div');
      box.className = 'wbsb-tip';
      box.setAttribute('aria-hidden', 'true');
      box.style.cssText = 'left:-9999px!important;top:-9999px!important;max-height:none!important;height:auto!important;' +
        'visibility:hidden!important;opacity:0!important;pointer-events:none!important;transition:none!important;z-index:-1!important';
      (document.body || document.documentElement).appendChild(box);
      S.measure = box;
    }
    box.innerHTML = html;
    return Math.ceil(box.getBoundingClientRect().height);
  }


  // 两页同宽 440px，切换页签只换内容，不动面板宽度与位置
  function setView(v) {
    const next = v === 'overview' ? 'overview' : 'stats';
    if (next === S.view) return;
    S.view = next;
    S.expand = {}; // 切页签复位展开状态，另一页回到默认折叠
    if (S.tip) {
      S.tip.__wbsbHtml = '';
      S.tip.scrollTop = 0; // 切页签回到顶部，不在另一页的半截位置开局
    }
    if (S.tip && S.data && S.open) refreshTip(S.data);
  }

  // 页签点击 / 按下：事件委托挂在常驻的 tip 容器上（innerHTML 重绘后仍有效）
  function tabFromEvent(e) {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return null;
    const el = t.closest('[data-wbsb-view]');
    return el && S.tip && S.tip.contains(el) ? el : null;
  }
  // 概览长列表的「展开其余 N 个 / 收起」按钮（点击切换，不用 mousedown：
  // mousedown 就重绘会把它从 DOM 摘掉，随后 mouseup/click 落到面板外把面板关掉）
  function moreFromEvent(e) {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return null;
    const el = t.closest('[data-wbsb-more]');
    return el && S.tip && S.tip.contains(el) ? el : null;
  }
  function toggleExpand(key) {
    if (!key) return;
    S.expand[key] = !S.expand[key];
    if (S.tip) S.tip.__wbsbHtml = '';
    if (S.tip && S.data && S.open) refreshTip(S.data);
  }
  function onTipClick(e) {
    const mb = moreFromEvent(e);
    if (mb) {
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* ignore */ }
      toggleExpand(mb.getAttribute('data-wbsb-more'));
      return;
    }
    const el = tabFromEvent(e);
    if (!el) return;
    try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* ignore */ }
    setView(el.getAttribute('data-wbsb-view'));
  }
  function onTipDown(e) {
    const mb = moreFromEvent(e);
    if (mb) {
      // 只阻止默认（不抢焦点 / 不选中文字），实际切换留给 click
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* ignore */ }
      return;
    }
    const el = tabFromEvent(e);
    if (!el) return;
    // 按下即切换并阻止默认行为（不抢输入框焦点、不选中文字），避免与数据刷新重绘竞态
    try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* ignore */ }
    setView(el.getAttribute('data-wbsb-view'));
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
    if (!el.__wbsbBound) {
      el.__wbsbBound = true;
      el.addEventListener('click', onTipClick);
      el.addEventListener('mousedown', onTipDown);
    }
    S.tip = el;
    return el;
  }

  // 面板顶部不可压到窗口标题栏：Electron 顶栏是 -webkit-app-region:drag 拖拽区，
  // 面板内容变长顶到屏幕顶端时，页签按钮落在拖拽区上会被原生窗口拖动吞掉鼠标事件（点不动）。
  // 返回值 = 面板可用的最小 top（标题栏底边 + 8px；没有标题栏时 8px）。
  function topLimit() {
    let bottom = 0;
    try {
      const tb = document.querySelector('.workbuddy-topbar, .titlebar-row, .layout-window-frame__titlebar');
      if (tb) {
        const r = tb.getBoundingClientRect();
        if (r.top <= 1 && r.height > 0 && r.height < 140) bottom = r.bottom;
      }
    } catch (e) { /* ignore */ }
    return Math.max(8, Math.round(bottom) + (bottom > 0 ? 8 : 0));
  }

  // 面板锚在胶囊正上方（不遮输入区）：右缘与胶囊右缘对齐，底边钉在胶囊上方 8px。
  // 两页统一高度（= 两页折叠态所需高度的较大者，封顶可用空间）：切换页签时宽、高、位置全不动；
  // 概览里展开列表不改变面板高度，超出的内容在面板内滚动（CSS height .16s 过渡只用于数据增长时的平滑）。
  function positionTip() {
    const tip = S.tip, root = S.root;
    if (!tip || !root) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const cr = root.getBoundingClientRect();
    const gap = 8;
    // v2.1.1：面板直接悬在胶囊正上方（不再按输入框卡片顶边定位）
    const anchorTop = cr.top;
    const minTop = topLimit();
    const tw = tip.offsetWidth || 440;
    let left = cr.right - tw;
    left = Math.max(8, Math.min(left, Math.max(8, vw - tw - 8)));
    tip.style.left = Math.round(left) + 'px';
    // 可用空间 = 标题栏底边 ~ 胶囊顶边
    const avail = Math.max(120, Math.min(vh - minTop - 8, Math.round(anchorTop - gap - minTop)));
    const need = Math.round(S.panelH || 0);
    let h = 0;
    if (need > 0) {
      h = Math.max(120, Math.min(avail, need));
      const hs = h + 'px';
      if (tip.style.height !== hs) tip.style.height = hs;
    } else if (tip.style.height) {
      tip.style.height = '';
    }
    const mh = avail + 'px';
    if (tip.style.maxHeight !== mh) tip.style.maxHeight = mh;
    // 用「目标高度」算 top，不要读 offsetHeight：height 有 0.16s 过渡，动画中 offsetHeight 还是旧值，
    // 会让 top 慢半拍、面板底边短暂盖住胶囊/溢出视口
    const th = h || tip.offsetHeight;
    const top = Math.max(minTop, Math.round(anchorTop - gap - th));
    tip.style.top = top + 'px';
  }

  function refreshTip(d) {
    const tip = S.tip;
    if (!tip || !S.open || !d) return;
    const head = headHtml();
    // 统一高度只按两页「默认折叠」内容算：概览展开文件 / 产物 / 任务列表不把面板撑高，只多出内部滚动
    const keepExp = S.expand;
    let statsBody = '', ovBody = '';
    try {
      S.expand = {};
      statsBody = head + statsHtml(d);
      ovBody = head + overviewHtml(d);
    } finally {
      S.expand = keepExp;
    }
    const need = Math.max(measureHeight(statsBody), measureHeight(ovBody));
    if (Number.isFinite(need) && need > 0) S.panelH = need;
    const html = head + (S.view === 'overview' ? overviewHtml(d) : statsHtml(d));
    if (tip.__wbsbHtml !== html) {
      // 保存并恢复滚动位置：重写 innerHTML 时 Chromium 的滚动锚定会把面板莫名带到底部
      // （切页签时 setView 已把 scrollTop 置 0，这里恢复 0 才能真正回到顶部）
      const keepTop = tip.scrollTop;
      tip.innerHTML = html;
      tip.__wbsbHtml = html;
      if (tip.scrollTop !== keepTop) tip.scrollTop = keepTop;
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
    // 打开瞬间直接落到目标高度（只保留 opacity 淡入）：避免从上次关闭时的旧高度滑过来
    tip.style.transition = 'opacity .12s ease';
    tip.classList.add('wbsb-tip--show');
    tip.setAttribute('aria-hidden', 'false');
    tip.__wbsbHtml = '';
    refreshTip(d);
    void tip.offsetHeight;
    tip.style.transition = '';
  }

  function hideTip() {
    S.open = false;
    S.expand = {}; // 下次打开默认折叠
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
      try { S.measure && S.measure.remove(); } catch (e) { /* ignore */ }
      S.measure = null;
      S.panelH = 0;
      S.expand = {};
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
