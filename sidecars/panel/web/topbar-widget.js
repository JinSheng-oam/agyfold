// Injected into the Antigravity renderer window via CDP.
// Dual Shadow DOM design with full feature parity to the sidebar panel:
//   1. capsuleHost -> flow-docked inside the native titlebar flex group (zero-lag following)
//   2. portalHost  -> mounted on document.body (tabs, full settings, focus notes, history, actions)
function mountAgyFoldTopbar(config) {
  const HOST_ID = config.hostId;
  const PORTAL_ID = config.portalId || `${HOST_ID}-portal`;
  const CSS_TEXT = config.cssText;
  const WIDGET_HASH = String(config.widgetHash || '');
  const initialPayload = config.payload || {};

  const RIGHT_SIDEBAR_SELECTORS = [
    '[data-testid="side-panel-sash"]',
    '[data-testid="aux-pane-sash"]',
    '[data-testid="builtin-browser-pane"]',
    '[data-testid="wcv-browser-proxy"]',
    '.monaco-workbench .part.auxiliarybar',
    '.monaco-workbench .part.sidebar.right',
    '[data-testid="aux-pane"]',
    '[data-testid="aux-sidebar"]',
  ];

  // Clean up any previous mount deterministically
  const prevHost = document.getElementById(HOST_ID);
  if (prevHost) {
    try {
      prevHost.__agyfoldCleanup?.();
    } catch {
      // ignore
    }
    prevHost.remove();
  }
  const prevPortal = document.getElementById(PORTAL_ID);
  if (prevPortal) prevPortal.remove();

  // Ordered, idempotent disposable scope
  const cleanups = [];
  let disposed = false;
  const onDispose = (fn) => {
    if (disposed) {
      try { fn(); } catch { /* ignore */ }
    } else {
      cleanups.push(fn);
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const fn of cleanups.splice(0)) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  // Module-closure credentials (never exposed on `window`)
  let bridge = {
    port: Number(initialPayload.bridgePort || 0),
    token: String(initialPayload.bridgeToken || ''),
  };

  const S = globalThis.AgyFoldShared;

  const st = {
    open: false,
    tab: 'sessions', // 'sessions' | 'history'
    settingsOpen: false,
    busy: false,
    banner: null,
    searchQuery: '',
    filterMode: 'all', // 'all' | 'warn' | 'queued'
    sessions: Array.isArray(initialPayload.sessions) ? initialPayload.sessions : [],
    history: Array.isArray(initialPayload.history) ? initialPayload.history : [],
    historyStats: initialPayload.historyStats || null,
    config: initialPayload.config || {
      softThreshold: 180000,
      hardThreshold: 220000,
      backoffRatio: 1.15,
      cacheTtlSec: 300,
      cacheWarnAheadSec: 60,
      minCachedTokens: 50000,
      cacheExpireAction: 'notify',
      compactingTimeoutSec: 90,
      hookWaitTimeoutMs: 20000,
      enableDesktopNotify: true,
      injectMode: 'userMessage',
      dispatchMode: 'auto',
    },
    focusOpen: new Set(),
    focusDrafts: new Map(),
    overrideOpen: new Set(),
    collapsedProjects: S.readCollapsedProjects(),
    dockKind: 'fixed',
    lastPopSig: '',
  };

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const fmtK = S.fmtK;
  const fmtTime = S.fmtTime;

  const api = async (path, method = 'GET', body) => {
    if (!bridge.port || !bridge.token) {
      throw new Error('桥接未就绪');
    }
    const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method,
      headers: {
        'X-AgyFold-Token': bridge.token,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  };

  // --- Host theme sampling ---
  const parseLuminance = (colorStr) => {
    const m = String(colorStr || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return null;
    return 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3];
  };

  const sampleIsDark = () => {
    try {
      const rootStyle = getComputedStyle(document.documentElement);
      const scheme = (rootStyle.colorScheme || '').toLowerCase();
      if (scheme === 'dark') return true;
      if (scheme === 'light') return false;

      const bgCandidates = [
        rootStyle.getPropertyValue('--background').trim(),
        rootStyle.getPropertyValue('--vscode-sideBar-background').trim(),
        getComputedStyle(document.body).backgroundColor,
      ];
      for (const c of bgCandidates) {
        const lum = parseLuminance(c);
        if (lum !== null) return lum < 140;
      }
      const themeAttr = (
        document.documentElement.getAttribute('data-theme') ||
        document.body.getAttribute('data-theme') ||
        document.body.className ||
        ''
      ).toLowerCase();
      if (/\bdark\b/.test(themeAttr)) return true;
      if (/\blight\b/.test(themeAttr)) return false;
    } catch {
      // ignore
    }
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  };

  // --- Dual Shadow DOM hosts ---
  const capsuleHost = document.createElement('div');
  capsuleHost.id = HOST_ID;
  capsuleHost.setAttribute('data-ag-overlay-host', 'agyfold');
  capsuleHost.setAttribute('aria-label', 'AgyFold');
  if (WIDGET_HASH) capsuleHost.dataset.widgetHash = WIDGET_HASH;
  const capsuleRoot = capsuleHost.attachShadow({ mode: 'open' });

  const capsuleStyle = document.createElement('style');
  capsuleStyle.textContent = CSS_TEXT;
  const pillBtn = document.createElement('button');
  pillBtn.type = 'button';
  pillBtn.className = 'pill';
  pillBtn.setAttribute('aria-haspopup', 'dialog');
  capsuleRoot.append(capsuleStyle, pillBtn);

  const portalHost = document.createElement('div');
  portalHost.id = PORTAL_ID;
  portalHost.setAttribute('data-ag-overlay-host', 'agyfold-portal');
  portalHost.setAttribute('data-role', 'portal');
  const portalRoot = portalHost.attachShadow({ mode: 'open' });

  const portalStyle = document.createElement('style');
  portalStyle.textContent = CSS_TEXT;
  const popEl = document.createElement('div');
  popEl.className = 'popover';
  popEl.hidden = true;
  const toastEl = document.createElement('div');
  toastEl.className = 'toast';
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  toastEl.hidden = true;
  portalRoot.append(portalStyle, popEl, toastEl);

  onDispose(() => {
    capsuleHost.remove();
    portalHost.remove();
  });

  const syncTheme = () => {
    const theme = sampleIsDark() ? 'dark' : 'light';
    capsuleHost.dataset.theme = theme;
    portalHost.dataset.theme = theme;
  };

  // --- Native titlebar Flow Dock discovery ---
  const findIdeWorkbenchTitlebar = () => {
    const workbench = document.querySelector('.monaco-workbench');
    const partTitlebar = workbench?.querySelector('.part.titlebar');
    if (!partTitlebar) return null;
    const r = partTitlebar.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const container =
      partTitlebar.querySelector(':scope > .titlebar-container') ||
      partTitlebar.querySelector('.titlebar-container');
    const rightGroup =
      container?.querySelector(':scope > .titlebar-right') ||
      container?.querySelector('.titlebar-right');
    if (!container || !rightGroup) return null;
    return { kind: 'ide-titlebar', titlebar: container, targetContainer: rightGroup };
  };

  const findDesktopTitlebar = () => {
    const tb = document.querySelector('[class*="@container/titlebar"]');
    if (!tb) return null;
    const r = tb.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const children = Array.from(tb.children).filter(
      (el) => !el.hasAttribute?.('data-ag-overlay-host') && getComputedStyle(el).position !== 'fixed'
    );
    const explicitRight = tb.querySelector(':scope > div.shrink-0');
    const rightGroup =
      (explicitRight && !explicitRight.hasAttribute?.('data-ag-overlay-host') ? explicitRight : null) ||
      children[children.length - 1] ||
      null;
    const targetContainer = rightGroup && rightGroup !== children[0] ? rightGroup : tb;
    return { kind: 'flow', titlebar: tb, targetContainer };
  };

  let observedTitlebar = null;
  const dockCapsule = () => {
    const dockTarget = findIdeWorkbenchTitlebar() || findDesktopTitlebar();
    if (dockTarget) {
      const { kind, titlebar, targetContainer } = dockTarget;
      if (capsuleHost.parentElement !== targetContainer) {
        if (kind === 'ide-titlebar' || targetContainer !== titlebar) {
          targetContainer.insertBefore(capsuleHost, targetContainer.firstChild || null);
        } else {
          targetContainer.appendChild(capsuleHost);
        }
      }
      capsuleHost.setAttribute('data-dock', kind);
      capsuleHost.style.top = '';
      capsuleHost.style.right = '';
      capsuleHost.style.left = '';
      st.dockKind = kind;
      observedTitlebar = titlebar;
    } else {
      if (capsuleHost.parentElement !== document.body) {
        document.body.appendChild(capsuleHost);
      }
      capsuleHost.setAttribute('data-dock', 'fixed');
      st.dockKind = 'fixed';
      observedTitlebar = null;
    }
    if (portalHost.parentElement !== document.body) {
      document.body.appendChild(portalHost);
    }
  };

  const getRightSidebarLeftEdge = (vw) => {
    let minLeft = 0;
    for (const el of document.querySelectorAll(RIGHT_SIDEBAR_SELECTORS.join(', '))) {
      const r = el.getBoundingClientRect();
      const isSash = /^(?:side-panel|aux-pane)-sash$/.test(el.getAttribute('data-testid') || '');
      const usable = isSash ? r.width > 0 || r.height > 0 : r.width >= 120 && r.height > 0;
      if (usable && r.left > 24 && r.left < vw - 40 && (isSash || r.right >= vw - 24)) {
        const edge = Math.floor(r.left);
        if (minLeft === 0 || edge < minLeft) minLeft = edge;
      }
    }
    return minLeft;
  };

  const positionPortalPopover = () => {
    if (!st.open || popEl.hidden) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cr = capsuleHost.getBoundingClientRect();
    const rightEdge = getRightSidebarLeftEdge(vw);
    const maxRight = rightEdge > 0 ? Math.min(vw - 8, rightEdge - 8) : vw - 8;
    const popW = Math.min(356, Math.max(240, maxRight - 8));
    const top = Math.max(8, Math.min(vh - 120, Math.round(cr.bottom + 6)));
    let left = Math.round(cr.right - popW);
    left = Math.max(8, Math.min(maxRight - popW, left));

    const sig = `${left},${top},${popW},${vh}`;
    if (sig === st.lastPopSig) return;
    st.lastPopSig = sig;
    popEl.style.width = `${popW}px`;
    popEl.style.top = `${top}px`;
    popEl.style.left = `${left}px`;
  };

  // --- rAF-batched targeted layout observer ---
  let rafId = 0;
  let lastClosedSyncMs = 0;
  const runLayoutSync = () => {
    rafId = 0;
    if (disposed) return;
    const now = performance.now();
    if (!st.open && now - lastClosedSyncMs < 250) return;
    lastClosedSyncMs = now;
    syncTheme();
    dockCapsule();
    if (st.open) positionPortalPopover();
  };
  const scheduleLayoutSync = () => {
    if (disposed || rafId) return;
    rafId = requestAnimationFrame(runLayoutSync);
  };
  onDispose(() => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  });

  // --- Build static popover shell once so settings/focus inputs keep focus cleanly ---
  popEl.innerHTML = `
    <div class="pop-head">
      <span class="pop-title">AgyFold</span>
      <div class="pop-actions">
        <div class="segmented" role="tablist" aria-label="视图切换" data-role="tabs">
          <button class="seg-btn active" type="button" role="tab" aria-selected="true" data-tab="sessions">
            <span>会话</span><span class="tab-badge" data-role="sessions-count">0</span>
          </button>
          <button class="seg-btn" type="button" role="tab" aria-selected="false" data-tab="history">
            <span>记录</span><span class="tab-badge" data-role="history-count" hidden>0</span>
          </button>
        </div>
        <button class="icon-btn" type="button" data-action="settings" title="阈值与策略设置" aria-label="阈值与策略设置">
          <svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4.2h11M2.5 8h11M2.5 11.8h11"/><circle cx="5.5" cy="4.2" r="1.4" fill="var(--af-bg)"/><circle cx="10.5" cy="8" r="1.4" fill="var(--af-bg)"/><circle cx="6.8" cy="11.8" r="1.4" fill="var(--af-bg)"/></svg>
        </button>
        <button class="icon-btn" type="button" data-action="refresh" title="刷新" aria-label="刷新">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>
        </button>
        <button class="icon-btn" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
      </div>
    </div>
    <form class="settings-drawer" data-role="settings" autocomplete="off" hidden>
      <div class="settings-group">
        <div class="group-title">上下文阈值</div>
        <div class="settings-grid">
          <label class="field"><span class="field-label">软阈值 · 提醒</span><span class="input-unit"><input data-cfg="softThreshold" type="number" min="1" max="5000" step="1" required /><span class="unit">K</span></span></label>
          <label class="field"><span class="field-label">硬阈值 · 自动压缩</span><span class="input-unit"><input data-cfg="hardThreshold" type="number" min="1" max="5000" step="1" required /><span class="unit">K</span></span></label>
        </div>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-group">
        <div class="settings-row">
          <span class="group-title">缓存即将过期</span>
          <div class="segmented" data-role="cache-action-seg">
            <button class="seg-btn active" type="button" data-cache-action="notify">仅通知</button>
            <button class="seg-btn" type="button" data-cache-action="compact">自动压缩</button>
          </div>
        </div>
        <div class="settings-grid">
          <label class="field"><span class="field-label">缓存达到</span><span class="input-unit"><input data-cfg="minCachedTokens" type="number" min="0" max="5000" step="1" required /><span class="unit">K</span></span></label>
          <label class="field"><span class="field-label">剩余不足</span><span class="input-unit"><input data-cfg="cacheWarnAheadSec" type="number" min="5" max="3600" step="1" required /><span class="unit">秒</span></span></label>
        </div>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-group">
        <div class="settings-row">
          <span class="field-label">压缩方式</span>
          <div class="segmented" data-role="dispatch-seg">
            <button class="seg-btn active" type="button" data-dispatch="auto">自动</button>
            <button class="seg-btn" type="button" data-dispatch="agentapi">CLI</button>
            <button class="seg-btn" type="button" data-dispatch="notify">仅提醒</button>
          </div>
        </div>
        <label class="toggle-row">
          <span>桌面通知</span>
          <input type="checkbox" class="switch-input" data-cfg="enableDesktopNotify" />
          <span class="switch-track" aria-hidden="true"></span>
        </label>
      </div>
      <div class="settings-divider"></div>
      <details class="settings-advanced">
        <summary class="advanced-summary">
          <span>高级参数</span>
          <svg class="advanced-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
        </summary>
        <div class="settings-grid advanced-grid">
          <label class="field"><span class="field-label">Cache TTL</span><span class="input-unit"><input data-cfg="cacheTtlSec" type="number" min="30" max="7200" step="1" required /><span class="unit">秒</span></span></label>
          <label class="field"><span class="field-label">熔断倍率</span><span class="input-unit"><input data-cfg="backoffRatio" type="number" min="1.05" max="2.5" step="0.05" required /><span class="unit">×</span></span></label>
          <label class="field"><span class="field-label">压缩兜底</span><span class="input-unit"><input data-cfg="compactingTimeoutSec" type="number" min="15" max="600" step="1" required /><span class="unit">秒</span></span></label>
          <label class="field"><span class="field-label">Hook 等待</span><span class="input-unit"><input data-cfg="hookWaitTimeoutMs" type="number" min="1000" max="23000" step="500" required /><span class="unit">ms</span></span></label>
        </div>
      </details>
      <div class="settings-footer">
        <button class="btn btn-primary" style="flex:0 0 auto" type="submit" data-role="save-settings">保存并生效</button>
      </div>
    </form>
    <div class="banner" data-role="banner" hidden></div>
    <div class="filter-bar" data-role="filter-bar">
      <input class="input filter-input" type="search" data-role="search" placeholder="搜索标题 / 项目" aria-label="搜索会话" />
      <div class="segmented filter-seg" data-role="filter-seg" role="tablist" aria-label="状态筛选">
        <button class="seg-btn active" type="button" data-filter="all">全部</button>
        <button class="seg-btn" type="button" data-filter="warn">预警</button>
        <button class="seg-btn" type="button" data-filter="queued">排队</button>
      </div>
    </div>
    <div class="pop-body" data-role="body"></div>
  `;

  const refs = {
    tabs: popEl.querySelector('[data-role="tabs"]'),
    sessionsCount: popEl.querySelector('[data-role="sessions-count"]'),
    historyCount: popEl.querySelector('[data-role="history-count"]'),
    settingsBtn: popEl.querySelector('[data-action="settings"]'),
    settingsForm: popEl.querySelector('[data-role="settings"]'),
    cacheActionSeg: popEl.querySelector('[data-role="cache-action-seg"]'),
    dispatchSeg: popEl.querySelector('[data-role="dispatch-seg"]'),
    saveSettingsBtn: popEl.querySelector('[data-role="save-settings"]'),
    banner: popEl.querySelector('[data-role="banner"]'),
    body: popEl.querySelector('[data-role="body"]'),
  };

  let toastTimer = null;
  onDispose(() => clearTimeout(toastTimer));
  const showToast = (text, type = 'info', autoHideMs = 2800) => {
    clearTimeout(toastTimer);
    if (!text) {
      toastEl.hidden = true;
      return;
    }
    toastEl.className = `toast ${type}`;
    toastEl.textContent = text;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cr = capsuleHost.getBoundingClientRect();
    const top = Math.max(8, Math.min(vh - 48, Math.round(cr.bottom + 6)));
    toastEl.hidden = false;
    const tw = toastEl.offsetWidth || 160;
    const left = Math.max(8, Math.min(vw - tw - 8, Math.round(cr.right - tw)));
    toastEl.style.top = `${top}px`;
    toastEl.style.left = `${left}px`;
    if (autoHideMs > 0) {
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
      }, autoHideMs);
    }
  };

  let bannerTimer = null;
  onDispose(() => clearTimeout(bannerTimer));
  const setBanner = (text, type = 'info', autoHideMs = 3800) => {
    clearTimeout(bannerTimer);
    if (!text) {
      refs.banner.hidden = true;
      refs.banner.textContent = '';
      return;
    }
    refs.banner.className = `banner ${type}`;
    refs.banner.innerHTML = `<span>${esc(text)}</span><button class="banner-close" type="button" data-action="close-banner" aria-label="关闭">×</button>`;
    refs.banner.hidden = false;
    if (autoHideMs > 0) {
      bannerTimer = setTimeout(() => {
        refs.banner.hidden = true;
      }, autoHideMs);
    }
  };

  const fillSettings = (cfg) => {
    if (!cfg) return;
    const setVal = (key, val) => {
      const el = refs.settingsForm.querySelector(`[data-cfg="${key}"]`);
      if (el) el.value = val;
    };
    setVal('softThreshold', Math.round((cfg.softThreshold || 180000) / 1000));
    setVal('hardThreshold', Math.round((cfg.hardThreshold || 220000) / 1000));
    setVal('cacheTtlSec', cfg.cacheTtlSec || 300);
    setVal('cacheWarnAheadSec', cfg.cacheWarnAheadSec || 60);
    setVal('minCachedTokens', Math.round((cfg.minCachedTokens ?? 50000) / 1000));
    setVal('backoffRatio', cfg.backoffRatio || 1.15);
    setVal('compactingTimeoutSec', cfg.compactingTimeoutSec || 90);
    setVal('hookWaitTimeoutMs', cfg.hookWaitTimeoutMs || 20000);
    const notifyEl = refs.settingsForm.querySelector('[data-cfg="enableDesktopNotify"]');
    if (notifyEl) notifyEl.checked = cfg.enableDesktopNotify !== false;
    const cacheAction = cfg.cacheExpireAction === 'compact' ? 'compact' : 'notify';
    for (const b of refs.cacheActionSeg.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b.dataset.cacheAction === cacheAction);
    }
    const mode =
      cfg.dispatchMode === 'notify' || cfg.injectMode === 'notify'
        ? 'notify'
        : cfg.dispatchMode === 'agentapi'
          ? 'agentapi'
          : 'auto';
    for (const b of refs.dispatchSeg.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b.dataset.dispatch === mode);
    }
  };

  const renderPill = () => {
    syncTheme();
    const primary = st.sessions[0];
    const hasCompact = st.sessions.some((s) => s.state === 'COMPACTING');
    const cacheWarn = st.sessions.find((s) => s.cacheAlertActive);
    const hasHard = st.sessions.some((s) => s.thresholdLevel === 'hard');
    const hasSoft = st.sessions.some((s) => s.thresholdLevel === 'soft');
    const totalQueued = st.sessions.reduce((sum, s) => sum + (s.queue ? s.queue.length : 0), 0);

    let dotCls = 'dot';
    let pillCls = 'pill';
    let extra = '';

    if (hasCompact) {
      dotCls += ' compacting';
      extra = `<span class="sep">|</span><span class="badge compact">压缩中</span>`;
    } else if (hasHard) {
      dotCls += ' danger';
      pillCls += ' danger';
      extra = `<span class="sep">|</span><span class="badge danger">${fmtK(primary.totalInputTokens)}</span>`;
    } else if (cacheWarn) {
      dotCls += ' warn';
      pillCls += ' warn';
      extra = `<span class="sep">|</span><span class="badge warn">缓存 ${cacheWarn.cacheRemainingSec}s</span>`;
    } else if (primary) {
      if (hasSoft) dotCls += ' warn';
      extra = primary.compacted
        ? `<span class="sep">|</span><span>已压缩</span>`
        : `<span class="sep">|</span><span>${fmtK(primary.totalInputTokens)}</span>`;
    }

    if (totalQueued > 0 && !hasCompact) {
      extra += `<span class="sep">|</span><span class="badge warn">队 ${totalQueued}</span>`;
    }

    pillBtn.className = st.open ? `${pillCls} active` : pillCls;
    pillBtn.setAttribute('aria-expanded', String(st.open));
    pillBtn.innerHTML = `<span class="${dotCls}"></span><span>Fold</span>${extra}`;
    if (st.open) {
      st.lastPopSig = '';
      positionPortalPopover();
    }
  };

  const renderSessionsBody = () => {
    const active = portalRoot.activeElement;
    const focusedId = active?.dataset?.focusFor || '';
    const selStart = active?.selectionStart ?? null;

    const filtered = S.filterSessions(st.sessions, {
      query: st.searchQuery,
      filterMode: st.filterMode,
    });
    if (!filtered.length) {
      refs.body.innerHTML = `<div class="empty">${st.sessions.length ? '没有匹配的会话' : '暂无活跃会话'}</div>`;
      return;
    }

    const renderCardHtml = (s) => {
        const cacheTxt = s.compacted
          ? '已压缩 · 下轮刷新'
          : s.cachedTokens > 0
            ? s.cacheStatus === 'expired'
              ? `Cache ${fmtK(s.cachedTokens)} 过期`
              : `Cache ${fmtK(s.cachedTokens)} · ${s.cacheRemainingSec}s`
            : '无缓存';
        const tokTxt = s.compacted
          ? s.preCompactTokens > 0
            ? `原 ${fmtK(s.preCompactTokens)} · 下轮刷新`
            : '已压缩'
          : `${fmtK(s.totalInputTokens)} / ${fmtK(s.effectiveHardThreshold)}`;
        const cardCls = [
          'card',
          s.cacheAlertActive ? 'cache-warn' : '',
          s.thresholdLevel === 'hard' ? 'hard' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const primaryCls = s.compacted
          ? 'btn btn-grow'
          : s.cacheAlertActive
            ? 'btn btn-warn'
            : 'btn btn-primary';
        const primaryLabel = s.compacted
          ? '已压缩（待新回合）'
          : s.cacheAlertActive
            ? '趁缓存立即压缩'
            : '排队压缩';
        const badges = [
          s.product === 'cli' ? '<span class="tag">CLI</span>' : '',
          s.hasOverride ? `<span class="tag">${s.autoCompact === false ? '手动' : '自定义'}</span>` : '',
          s.compacted ? '<span class="tag IDLE">已压缩</span>' : '',
          s.backoffActive ? `<span class="tag warn">熔断 #${s.backoffLevel}</span>` : '',
          `<span class="tag ${esc(s.state)}">${esc(s.state)}</span>`,
        ]
          .filter(Boolean)
          .join('');
        const dispatchNote =
          s.lastDispatch && !s.lastDispatch.ok && s.lastDispatch.reason
            ? `<div class="dispatch-note">调度跳过：${esc(S.formatDispatchReason(s.lastDispatch.reason))}</div>`
            : '';
        const overrideRow = st.overrideOpen.has(s.conversationId)
          ? `<form class="override-panel" data-override-form="${esc(s.conversationId)}">
              <div class="override-grid">
                <label class="field"><span class="field-label">软阈值 (K)</span><input class="input" type="number" min="1" max="5000" step="1" name="soft" value="${Math.round((s.softThreshold || 180000) / 1000)}" /></label>
                <label class="field"><span class="field-label">硬阈值 (K)</span><input class="input" type="number" min="1" max="5000" step="1" name="hard" value="${Math.round((s.hardThreshold || 220000) / 1000)}" /></label>
              </div>
              <label class="override-row"><span>允许自动压缩</span><input type="checkbox" name="autoCompact" ${s.autoCompact !== false ? 'checked' : ''} /></label>
              <label class="override-row"><span>缓存过期动作</span><select class="input" name="cacheAction" style="width:auto;height:22px"><option value="notify" ${s.cacheExpireAction === 'compact' ? '' : 'selected'}>仅通知</option><option value="compact" ${s.cacheExpireAction === 'compact' ? 'selected' : ''}>自动压缩</option></select></label>
              <div class="override-actions">
                ${s.hasOverride ? `<button class="btn" type="button" data-override-reset="${esc(s.conversationId)}" style="flex:0 0 auto;height:22px;padding:0 7px">恢复全局</button>` : ''}
                <button class="btn btn-primary" type="submit" style="flex:0 0 auto;height:22px;padding:0 8px">应用</button>
              </div>
            </form>`
          : '';
        const focusRow = st.focusOpen.has(s.conversationId)
          ? `<form class="focus-row" data-focus-form="${esc(s.conversationId)}"><input class="input" type="text" data-focus-for="${esc(s.conversationId)}" placeholder="保留重点（如：报错堆栈）" value="${esc(st.focusDrafts.get(s.conversationId) || '')}" /><button class="btn" type="submit" ${st.busy ? 'disabled' : ''}>入队</button></form>`
          : '';
        const queueHtml = (s.queue || [])
          .map(
            (q, idx) =>
              `<div class="queue-row"><span class="queue-text">#${idx + 1} [${esc(q.source)}] ${esc(q.focus || '/compact')}</span><button class="queue-cancel" type="button" data-cancel="${esc(s.conversationId)}" data-task="${esc(q.id)}" title="取消">×</button></div>`
          )
          .join('');
        const resetBtn =
          s.state === 'COMPACTING' || s.backoffActive
            ? `<button class="btn btn-icon-sm" type="button" data-reset="${esc(s.conversationId)}" title="强制重置状态与熔断" aria-label="强制重置状态" ${st.busy ? 'disabled' : ''}><svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a5 5 0 1 0 1.4-3.5L3 6"/><path d="M3 3v3h3"/></svg></button>`
            : '';

        return `
          <div class="${cardCls}">
            <div class="card-head">
              <div class="card-title-wrap">
                <span class="dot ${s.state === 'COMPACTING' ? 'compacting' : s.thresholdLevel === 'hard' ? 'danger' : s.thresholdLevel === 'soft' || s.cacheAlertActive ? 'warn' : ''}"></span>
                <button class="card-title-btn" type="button" data-open-conv="${esc(s.conversationId)}" title="跳转会话：${esc(s.conversationId)}">${esc(s.title || s.shortId)}</button>
              </div>
              <div class="card-badges">${badges}</div>
            </div>
            <div class="meter">
              <div class="meter-fill ${esc(s.thresholdLevel)}" style="width:${Math.max(0, Math.min(100, s.usagePct))}%"></div>
              <span class="meter-tick" style="left:${Math.max(0, Math.min(100, s.softTickPct ?? 80))}%" title="软阈值 ${fmtK(s.softThreshold)}"></span>
            </div>
            <div class="meta mono">
              <span>${tokTxt}</span>
              <span>${cacheTxt}</span>
            </div>
            <div class="actions">
              <button class="${primaryCls}" type="button" data-enqueue="${esc(s.conversationId)}" data-source="${s.cacheAlertActive ? 'cache' : 'manual'}" ${st.busy || s.compacted ? 'disabled' : ''}>${primaryLabel}</button>
              <button class="btn btn-icon-sm" type="button" data-focus-toggle="${esc(s.conversationId)}" title="填写保留重点" aria-label="填写保留重点">注</button>
              <button class="btn btn-icon-sm" type="button" data-override-toggle="${esc(s.conversationId)}" title="单会话阈值与策略" aria-label="单会话阈值与策略">调</button>
              <button class="btn btn-icon-sm" type="button" data-copy="${esc(s.lastCompactCommand || '/compact')}" title="复制 ${esc(s.lastCompactCommand || '/compact')}" aria-label="复制 /compact 指令"><svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg></button>
              ${resetBtn}
            </div>
            ${dispatchNote}
            ${overrideRow}
            ${focusRow}
            ${queueHtml}
          </div>
        `;
    };

    const groups = S.groupSessionsByProject(filtered);
    refs.body.innerHTML = groups
      .map((g) => {
        const collapsed = st.collapsedProjects.has(g.key);
        const dotCls = g.sessions.some((s) => s.state === 'COMPACTING')
          ? 'compacting'
          : g.sessions.some((s) => s.thresholdLevel === 'hard')
            ? 'danger'
            : g.sessions.some((s) => s.cacheAlertActive || s.thresholdLevel === 'soft')
              ? 'warn'
              : g.sessions.some((s) => s.state === 'BUSY')
                ? 'busy'
                : '';
        const dotHtml = dotCls ? `<span class="project-dot ${dotCls}"></span>` : '';
        const bodyHtml = collapsed
          ? ''
          : `<div class="project-group-list">${g.sessions.map(renderCardHtml).join('')}</div>`;
        return `
          <section class="project-group">
            <button class="project-group-head" type="button" data-toggle-project="${esc(g.key)}" aria-expanded="${!collapsed}">
              <span class="project-group-left">
                <svg class="project-chevron" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
                <span class="project-name" title="${esc(g.label)}">${esc(g.label)}</span>
                ${dotHtml}
              </span>
              <span class="project-count">${g.sessions.length}</span>
            </button>
            ${bodyHtml}
          </section>
        `;
      })
      .join('');

    if (focusedId) {
      const next = refs.body.querySelector(`[data-focus-for="${CSS.escape(focusedId)}"]`);
      if (next) {
        next.focus();
        if (selStart !== null) next.setSelectionRange(selStart, selStart);
      }
    }
  };

  const renderHistoryBody = () => {
    const list = st.history || [];
    const statusMap = {
      completed: ['完成', 'IDLE'],
      backoff: ['熔断', 'warn'],
      timeout: ['超时', 'danger'],
      reset: ['重置', ''],
      notified: ['提醒', 'BUSY'],
    };
    if (!list.length) {
      refs.body.innerHTML = `<div class="history-head"><span>0 条记录</span></div><div class="empty">暂无压缩记录</div>`;
      return;
    }
    const stats = st.historyStats || S.computeHistoryStats(list);
    const statsHtml =
      stats.measuredCount > 0
        ? `<div class="history-stats">累计 ${stats.totalCompactions} 次 · 节省 ${fmtK(stats.totalSavedTokens)} · 均值 -${stats.avgSavedRatio}%</div>`
        : '';
    const itemsHtml = list
      .map((h) => {
        const [label, cls] = statusMap[h.status] || ['完成', ''];
        const tokText =
          h.afterTokens !== null && h.afterTokens !== undefined
            ? `${fmtK(h.beforeTokens)} → ${fmtK(h.afterTokens)}${h.savedRatio !== null ? ` (-${h.savedRatio}%)` : ''}`
            : `${fmtK(h.beforeTokens)} → —`;
        const projTag = h.projectName ? `<span class="tag">${esc(h.projectName)}</span>` : '';
        return `
          <div class="history-item">
            <div class="history-top">
              <div class="history-title-wrap">
                <span class="history-title">${esc(h.title || String(h.conversationId || '').slice(0, 8))}</span>
                ${projTag}
              </div>
              <span class="tag ${cls}">${label}</span>
            </div>
            ${h.focus ? `<div class="history-focus">${esc(h.focus)}</div>` : ''}
            <div class="history-meta mono">
              <span>${tokText}</span>
              <span>${esc(h.source)} · ${fmtTime(h.finishedAt)}</span>
            </div>
          </div>
        `;
      })
      .join('');
    refs.body.innerHTML = `${statsHtml}<div class="history-head"><span>${list.length} 条记录</span><div class="history-head-actions"><button class="ghost-btn" type="button" data-action="cleanup-history">清理异常</button><button class="ghost-btn" type="button" data-action="clear-history">清空</button></div></div>${itemsHtml}`;
  };

  const renderPopover = () => {
    popEl.hidden = !st.open;
    if (!st.open) return;

    refs.sessionsCount.textContent = String(st.sessions.length);
    refs.historyCount.textContent = String(st.history.length);
    refs.historyCount.hidden = st.history.length === 0;
    for (const b of refs.tabs.querySelectorAll('.seg-btn')) {
      const active = b.dataset.tab === st.tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    }
    refs.settingsBtn.classList.toggle('active', st.settingsOpen);
    refs.settingsForm.hidden = !st.settingsOpen;
    const filterBar = popEl.querySelector('[data-role="filter-bar"]');
    if (filterBar) filterBar.hidden = st.tab !== 'sessions';

    if (st.tab === 'sessions') {
      renderSessionsBody();
    } else {
      renderHistoryBody();
    }
    st.lastPopSig = '';
    positionPortalPopover();
  };

  const refreshState = async () => {
    const data = await api('/api/state', 'GET');
    st.sessions = data.sessions || [];
    st.history = data.history || [];
    if (data.historyStats) st.historyStats = data.historyStats;
    if (data.config) st.config = { ...st.config, ...data.config };
    if (st.settingsOpen && !portalRoot.activeElement?.matches?.('[data-cfg]')) {
      // Keep user edits intact while settings drawer is open
    }
    renderPill();
    renderPopover();
  };

  const setPopoverOpen = (nextOpen) => {
    st.open = Boolean(nextOpen);
    renderPill();
    if (st.open) {
      if (st.settingsOpen) fillSettings(st.config);
      renderPopover();
      void refreshState().catch(() => {});
    } else {
      popEl.hidden = true;
    }
  };

  const doEnqueue = async (conversationId, focus, source) => {
    st.busy = true;
    renderPopover();
    try {
      const res = await api('/api/queue', 'POST', { conversationId, source, focus });
      st.focusDrafts.delete(conversationId);
      st.focusOpen.delete(conversationId);
      st.sessions = res.snapshot?.sessions || st.sessions;
      st.history = res.snapshot?.history || st.history;
      if (res.dispatched) {
        setBanner(`已触发原生 /compact 压缩${res.dispatchMethod ? ` (${res.dispatchMethod})` : ''}`, 'ok');
      } else if (res.dispatchReason === 'already_compacted') {
        setBanner('当前会话已压缩，无需重复执行', 'info');
      } else if (
        res.dispatchReason === 'main_running' ||
        res.dispatchReason === 'subagent_running' ||
        res.dispatchReason === 'step_busy_or_waiting' ||
        !res.immediate
      ) {
        setBanner(`已排队（第 ${res.queueLength} 位），当前任务结束后自动压缩`, 'info');
      } else {
        setBanner(`已入队（${res.dispatchReason || '等待中'}），可点复制`, 'warn');
      }
    } catch (err) {
      setBanner(err.message, 'error');
    } finally {
      st.busy = false;
      renderPill();
      renderPopover();
    }
  };

  // --- Event isolation on capsuleHost ---
  const stopMouse = (e) => e.stopPropagation();
  const stopClick = (e) => e.stopPropagation();
  const stopKey = (e) => {
    if (e.key !== 'Escape') e.stopPropagation();
  };
  capsuleHost.addEventListener('mousedown', stopMouse);
  capsuleHost.addEventListener('click', stopClick);
  capsuleHost.addEventListener('keydown', stopKey);
  onDispose(() => {
    capsuleHost.removeEventListener('mousedown', stopMouse);
    capsuleHost.removeEventListener('click', stopClick);
    capsuleHost.removeEventListener('keydown', stopKey);
  });

  const onPillClick = (e) => {
    e.stopPropagation();
    setPopoverOpen(!st.open);
  };
  pillBtn.addEventListener('click', onPillClick);
  onDispose(() => pillBtn.removeEventListener('click', onPillClick));

  const onPopInput = (e) => {
    if (e.target.dataset?.role === 'search') {
      st.searchQuery = e.target.value;
      renderSessionsBody();
      return;
    }
    const inp = e.target.closest('[data-focus-for]');
    if (inp) {
      st.focusDrafts.set(inp.dataset.focusFor, inp.value);
    }
  };
  const onPopSubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form === refs.settingsForm) {
      const getNum = (k) => Number(refs.settingsForm.querySelector(`[data-cfg="${k}"]`)?.value);
      const activeCacheBtn = refs.cacheActionSeg.querySelector('.seg-btn.active');
      const cacheExpireAction = activeCacheBtn?.dataset?.cacheAction === 'compact' ? 'compact' : 'notify';
      const activeModeBtn = refs.dispatchSeg.querySelector('.seg-btn.active');
      const dispatchMode = activeModeBtn?.dataset?.dispatch || 'auto';
      const payload = {
        softThreshold: getNum('softThreshold') * 1000,
        hardThreshold: getNum('hardThreshold') * 1000,
        cacheTtlSec: getNum('cacheTtlSec'),
        cacheWarnAheadSec: getNum('cacheWarnAheadSec'),
        minCachedTokens: getNum('minCachedTokens') * 1000,
        cacheExpireAction,
        backoffRatio: getNum('backoffRatio'),
        compactingTimeoutSec: getNum('compactingTimeoutSec'),
        hookWaitTimeoutMs: getNum('hookWaitTimeoutMs'),
        dispatchMode,
        injectMode: dispatchMode === 'notify' ? 'notify' : 'userMessage',
        enableDesktopNotify: Boolean(
          refs.settingsForm.querySelector('[data-cfg="enableDesktopNotify"]')?.checked
        ),
      };
      refs.saveSettingsBtn.disabled = true;
      try {
        const res = await api('/api/config', 'POST', payload);
        st.config = res.config || payload;
        fillSettings(st.config);
        setBanner('配置已保存并热生效', 'ok', 2600);
      } catch (err) {
        setBanner(err.message, 'error');
      } finally {
        refs.saveSettingsBtn.disabled = false;
      }
      return;
    }
    const ovConvId = form.dataset?.overrideForm;
    if (ovConvId) {
      const soft = Number(form.querySelector('[name="soft"]')?.value) * 1000;
      const hard = Number(form.querySelector('[name="hard"]')?.value) * 1000;
      const autoCompact = Boolean(form.querySelector('[name="autoCompact"]')?.checked);
      const cacheExpireAction = form.querySelector('[name="cacheAction"]')?.value === 'compact' ? 'compact' : 'notify';
      try {
        const res = await api('/api/session/override', 'POST', {
          conversationId: ovConvId,
          softThreshold: soft,
          hardThreshold: hard,
          autoCompact,
          cacheExpireAction,
        });
        st.overrideOpen.delete(ovConvId);
        st.sessions = res.snapshot?.sessions || st.sessions;
        if (res.config) st.config = { ...st.config, ...res.config };
        setBanner('已保存单会话策略', 'ok', 2200);
        renderPill();
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    const convId = form.dataset?.focusForm;
    if (convId) {
      const focus = (st.focusDrafts.get(convId) || '').trim();
      await doEnqueue(convId, focus, 'manual');
    }
  };

  const onPopClick = async (e) => {
    const filterBtn = e.target.closest('[data-filter]');
    if (filterBtn) {
      st.filterMode = filterBtn.dataset.filter || 'all';
      const seg = popEl.querySelector('[data-role="filter-seg"]');
      if (seg) {
        for (const b of seg.querySelectorAll('.seg-btn')) {
          b.classList.toggle('active', b === filterBtn);
        }
      }
      renderSessionsBody();
      return;
    }
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      st.tab = tabBtn.dataset.tab;
      renderPopover();
      return;
    }
    const cacheBtn = e.target.closest('[data-cache-action]');
    if (cacheBtn) {
      for (const b of refs.cacheActionSeg.querySelectorAll('.seg-btn')) {
        b.classList.toggle('active', b === cacheBtn);
      }
      return;
    }
    const dispBtn = e.target.closest('[data-dispatch]');
    if (dispBtn) {
      for (const b of refs.dispatchSeg.querySelectorAll('.seg-btn')) {
        b.classList.toggle('active', b === dispBtn);
      }
      return;
    }
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.action === 'close') {
      setPopoverOpen(false);
      return;
    }
    if (btn.dataset.action === 'close-banner') {
      setBanner('');
      return;
    }
    if (btn.dataset.action === 'settings') {
      st.settingsOpen = !st.settingsOpen;
      if (st.settingsOpen) fillSettings(st.config);
      renderPopover();
      return;
    }
    if (btn.dataset.action === 'refresh') {
      try {
        const snap = await api('/api/refresh', 'POST');
        st.sessions = snap.sessions || st.sessions;
        st.history = snap.history || st.history;
        if (snap.historyStats) st.historyStats = snap.historyStats;
        if (snap.config) st.config = { ...st.config, ...snap.config };
        renderPill();
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    if (btn.dataset.action === 'cleanup-history') {
      try {
        const res = await api('/api/history/cleanup', 'POST', { removeAnomalies: true });
        st.history = res.history || st.history;
        st.historyStats = res.historyStats || st.historyStats;
        setBanner(res.removed > 0 ? `已清理 ${res.removed} 条重复/异常记录` : '没有可清理的异常记录', 'ok', 2600);
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    if (btn.dataset.action === 'clear-history') {
      try {
        const res = await api('/api/history/clear', 'POST');
        st.history = [];
        st.historyStats = res.historyStats || S.computeHistoryStats([]);
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    if (btn.dataset.toggleProject) {
      const key = btn.dataset.toggleProject;
      if (st.collapsedProjects.has(key)) st.collapsedProjects.delete(key);
      else st.collapsedProjects.add(key);
      S.writeCollapsedProjects(st.collapsedProjects);
      renderPopover();
      return;
    }
    if (btn.dataset.openConv) {
      const id = btn.dataset.openConv;
      const nextPath = `/c/${id}`;
      const link = document.querySelector(`a[href*="/c/${id}"]`);
      if (link) {
        link.click();
      } else {
        const url = new URL(window.location.href);
        url.pathname = nextPath;
        window.history.pushState({}, '', url.toString());
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
      setPopoverOpen(false);
      return;
    }
    if (btn.dataset.overrideToggle) {
      const id = btn.dataset.overrideToggle;
      if (st.overrideOpen.has(id)) st.overrideOpen.delete(id);
      else st.overrideOpen.add(id);
      renderPopover();
      return;
    }
    if (btn.dataset.overrideReset) {
      const id = btn.dataset.overrideReset;
      try {
        const res = await api('/api/session/override', 'POST', { conversationId: id, reset: true });
        st.overrideOpen.delete(id);
        st.sessions = res.snapshot?.sessions || st.sessions;
        if (res.config) st.config = { ...st.config, ...res.config };
        setBanner('已恢复全局策略', 'ok', 2200);
        renderPill();
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    if (btn.dataset.focusToggle) {
      const id = btn.dataset.focusToggle;
      if (st.focusOpen.has(id)) st.focusOpen.delete(id);
      else st.focusOpen.add(id);
      renderPopover();
      return;
    }
    if (btn.dataset.enqueue) {
      const id = btn.dataset.enqueue;
      const focus = (st.focusDrafts.get(id) || '').trim();
      await doEnqueue(id, focus, btn.dataset.source || 'manual');
      return;
    }
    if (btn.dataset.copy) {
      const text = btn.dataset.copy;
      try {
        await navigator.clipboard.writeText(text);
        setBanner(`已复制：${text}`, 'ok');
      } catch {
        setBanner(text, 'info');
      }
      return;
    }
    if (btn.dataset.reset) {
      st.busy = true;
      renderPopover();
      try {
        const res = await api('/api/session/reset', 'POST', {
          conversationId: btn.dataset.reset,
        });
        st.sessions = res.snapshot?.sessions || st.sessions;
        st.history = res.snapshot?.history || st.history;
        if (res.snapshot?.historyStats) st.historyStats = res.snapshot.historyStats;
        setBanner('已重置会话状态', 'ok');
      } catch (err) {
        setBanner(err.message, 'error');
      } finally {
        st.busy = false;
        renderPill();
        renderPopover();
      }
      return;
    }
    if (btn.dataset.cancel) {
      try {
        const res = await api('/api/queue/cancel', 'POST', {
          conversationId: btn.dataset.cancel,
          taskId: btn.dataset.task,
        });
        st.sessions = res.snapshot?.sessions || st.sessions;
        renderPill();
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
    }
  };

  popEl.addEventListener('input', onPopInput);
  popEl.addEventListener('submit', onPopSubmit);
  popEl.addEventListener('click', onPopClick);
  onDispose(() => {
    popEl.removeEventListener('input', onPopInput);
    popEl.removeEventListener('submit', onPopSubmit);
    popEl.removeEventListener('click', onPopClick);
  });

  const onDocClick = (e) => {
    if (!st.open) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (!path.includes(capsuleHost) && !path.includes(portalHost)) {
      setPopoverOpen(false);
    }
  };
  const onDocKeyDown = (e) => {
    if (st.open && e.key === 'Escape') {
      setPopoverOpen(false);
    }
  };

  // --- Composer Enter intercept: `compact` / `fold` / `/fold [focus]` / `/compact [focus]` (when BUSY) ---
  const parseComposerCompactCommand = (rawText, isBusy) => {
    const cleaned = String(rawText ?? '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .trim();
    if (!cleaned || /[\r\n]/.test(cleaned)) return null;

    const slashCompact = /^\/compact(?:\s+(.+))?$/i.exec(cleaned);
    if (slashCompact) {
      if (!isBusy) return null; // Let native /compact run directly when IDLE
      return { focus: (slashCompact[1] || '').trim(), source: 'manual' };
    }

    const slashFold = /^\/fold(?:\s+(.+))?$/i.exec(cleaned);
    if (slashFold) {
      return { focus: (slashFold[1] || '').trim(), source: 'skill' };
    }

    if (/^(?:compact|fold)$/i.test(cleaned)) {
      return { focus: '', source: 'manual' };
    }
    return null;
  };

  const getActiveConversationId = () => {
    const m = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
      String(window.location?.pathname || '')
    );
    if (m) return m[1];
    return st.sessions[0]?.conversationId || '';
  };

  const isComposerElement = (el) => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (capsuleHost.contains(el) || portalHost.contains(el)) return false;
    if (el.getAttribute('contenteditable') === 'true' && el.hasAttribute('data-lexical-editor')) {
      return true;
    }
    if (el.tagName === 'TEXTAREA') {
      const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`;
      return /消息|message|prompt|ask/i.test(hint);
    }
    return false;
  };

  const clearComposerElement = (el) => {
    try {
      el.focus();
      if (el.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(el, '');
        else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      const deleted = typeof document.execCommand === 'function'
        ? document.execCommand('delete', false, null)
        : false;
      if (!deleted) {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType: 'deleteContentBackward',
            bubbles: true,
            cancelable: true,
          })
        );
      }
      return true;
    } catch {
      return false;
    }
  };

  let interceptInFlight = false;
  const onComposerKeyDown = (e) => {
    if (disposed || e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;

    const target = e.target;
    if (!isComposerElement(target)) return;

    const rawText = target.tagName === 'TEXTAREA' ? target.value : target.textContent;
    const convId = getActiveConversationId();
    const session = st.sessions.find((s) => s.conversationId === convId);
    const isBusy = session ? session.state === 'BUSY' || session.state === 'COMPACTING' : false;
    const parsed = parseComposerCompactCommand(rawText, isBusy);
    if (!parsed) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    if (interceptInFlight) return;
    if (!convId) {
      showToast('AgyFold：未识别当前会话', 'warn');
      return;
    }

    clearComposerElement(target);
    interceptInFlight = true;
    void (async () => {
      try {
        const res = await api('/api/queue', 'POST', {
          conversationId: convId,
          source: parsed.source,
          focus: parsed.focus,
        });
        st.sessions = res.snapshot?.sessions || st.sessions;
        st.history = res.snapshot?.history || st.history;
        if (res.snapshot?.historyStats) st.historyStats = res.snapshot.historyStats;
        renderPill();
        if (st.open) renderPopover();

        let msg = '';
        let type = 'info';
        if (res.dispatched) {
          msg = '已触发原生 /compact 压缩';
          type = 'ok';
        } else if (res.dispatchReason === 'already_compacted') {
          msg = '当前会话已压缩，无需重复执行';
        } else if (
          res.dispatchReason === 'main_running' ||
          res.dispatchReason === 'subagent_running' ||
          res.dispatchReason === 'step_busy_or_waiting' ||
          !res.immediate
        ) {
          msg = `已排队压缩（第 ${res.queueLength} 位）`;
          type = 'ok';
        } else {
          msg = `已入队（${res.dispatchReason || '等待执行'}）`;
          type = 'warn';
        }
        if (st.open) setBanner(msg, type, 3500);
        else showToast(msg, type, 3000);
      } catch (err) {
        const msg = `压缩入队失败：${err.message}`;
        if (st.open) setBanner(msg, 'error', 4500);
        else showToast(msg, 'error', 4000);
      } finally {
        interceptInFlight = false;
      }
    })();
  };

  const onResize = () => scheduleLayoutSync();
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKeyDown, true);
  window.addEventListener('keydown', onComposerKeyDown, true);
  window.addEventListener('resize', onResize);
  onDispose(() => {
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
    window.removeEventListener('keydown', onComposerKeyDown, true);
    window.removeEventListener('resize', onResize);
  });

  // --- Initial mount + targeted observers ---
  dockCapsule();
  renderPill();

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(scheduleLayoutSync);
    ro.observe(document.body);
    if (observedTitlebar) ro.observe(observedTitlebar);
    for (const el of document.querySelectorAll(RIGHT_SIDEBAR_SELECTORS.join(', '))) {
      ro.observe(el);
    }
    onDispose(() => ro.disconnect());
  }

  if (typeof MutationObserver === 'function') {
    const themeMo = new MutationObserver(scheduleLayoutSync);
    themeMo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    themeMo.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    onDispose(() => themeMo.disconnect());

    const paneMo = new MutationObserver(scheduleLayoutSync);
    for (const el of document.querySelectorAll(RIGHT_SIDEBAR_SELECTORS.join(', '))) {
      paneMo.observe(el, {
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
      });
    }
    onDispose(() => paneMo.disconnect());
  }

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMq = () => scheduleLayoutSync();
    mq.addEventListener?.('change', onMq);
    onDispose(() => mq.removeEventListener?.('change', onMq));
  }

  capsuleHost.__agyfoldProbe = () => {
    const r = capsuleHost.getBoundingClientRect();
    return {
      alive: true,
      widgetHash: WIDGET_HASH,
      bridgePort: bridge.port,
      hasToken: Boolean(bridge.token),
      dockKind: st.dockKind,
      visible: r.width > 0 && r.height > 0,
    };
  };
  capsuleHost.__agyfoldUpdateBridge = (next) => {
    if (next?.port && next?.token) {
      bridge = { port: Number(next.port), token: String(next.token) };
    }
    return { rebound: true };
  };
  capsuleHost.__agyfoldSync = (payload) => {
    if (payload?.bridgePort && payload?.bridgeToken) {
      bridge = {
        port: Number(payload.bridgePort),
        token: String(payload.bridgeToken),
      };
    }
    st.sessions = Array.isArray(payload?.sessions) ? payload.sessions : st.sessions;
    if (Array.isArray(payload?.history)) st.history = payload.history;
    if (payload?.historyStats) st.historyStats = payload.historyStats;
    if (payload?.config) st.config = { ...st.config, ...payload.config };
    renderPill();
    if (st.open) renderPopover();
    return { synced: true };
  };
  capsuleHost.__agyfoldCleanup = dispose;

  return { mounted: true, dockKind: st.dockKind };
}
