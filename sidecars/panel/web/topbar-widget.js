// Injected into the Antigravity renderer window via CDP.
// Dual Shadow DOM design:
//   1. capsuleHost -> flow-docked inside the native titlebar flex group (zero-lag following)
//   2. portalHost  -> mounted on document.body (no clipping under titlebar/sidebar stacking contexts)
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

  const st = {
    open: false,
    busy: false,
    banner: null,
    sessions: Array.isArray(initialPayload.sessions) ? initialPayload.sessions : [],
    dockKind: 'fixed',
    lastPopSig: '',
  };

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const fmtK = (n) => {
    const v = Number(n) || 0;
    if (v >= 100000) return `${Math.round(v / 1000)}K`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return `${v}`;
  };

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

  // --- Host theme sampling (native CSS variables + body luminance fallback) ---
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
  portalRoot.append(portalStyle, popEl);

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
    const popW = Math.min(320, Math.max(220, maxRight - 8));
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

  // --- Rendering ---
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

  let bannerTimer = null;
  onDispose(() => clearTimeout(bannerTimer));
  const setBanner = (text, type = 'info') => {
    clearTimeout(bannerTimer);
    st.banner = text ? { text, type } : null;
    renderPopover();
    if (text) {
      bannerTimer = setTimeout(() => {
        if (st.banner && st.banner.text === text) {
          st.banner = null;
          renderPopover();
        }
      }, 3200);
    }
  };

  const renderPopover = () => {
    popEl.hidden = !st.open;
    if (!st.open) return;

    const bannerHtml = st.banner
      ? `<div class="banner ${esc(st.banner.type)}"><span>${esc(st.banner.text)}</span></div>`
      : '';

    const cardsHtml = st.sessions.length
      ? st.sessions
          .map((s) => {
            const cacheTxt = s.compacted
              ? '已压缩 · 下轮刷新'
              : s.cachedTokens > 0
                ? s.cacheStatus === 'expired'
                  ? `Cache ${fmtK(s.cachedTokens)} 过期`
                  : `Cache ${fmtK(s.cachedTokens)} · ${s.cacheRemainingSec}s`
                : '无缓存';
            const tokTxt = s.compacted
              ? s.preCompactTokens > 0
                ? `原 ${fmtK(s.preCompactTokens)}`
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
              ? 'btn'
              : s.cacheAlertActive
                ? 'btn btn-warn'
                : 'btn btn-primary';
            const primaryLabel = s.compacted
              ? '已压缩'
              : s.cacheAlertActive
                ? '趁缓存立即压缩'
                : '排队压缩';
            const queueHtml = (s.queue || [])
              .map(
                (q, idx) =>
                  `<div class="queue-row"><span>#${idx + 1} [${esc(q.source)}] ${esc(q.focus || '/compact')}</span><button class="queue-cancel" type="button" data-cancel="${esc(s.conversationId)}" data-task="${esc(q.id)}" title="取消">×</button></div>`
              )
              .join('');

            return `
              <div class="${cardCls}">
                <div class="card-head">
                  <span class="card-title" title="${esc(s.conversationId)}">${esc(s.title || s.shortId)}</span>
                  <span class="tag ${esc(s.compacted ? 'IDLE' : s.state)}">${esc(s.compacted ? '已压缩' : s.state)}</span>
                </div>
                <div class="meter">
                  <div class="meter-fill ${esc(s.thresholdLevel)}" style="width:${Math.max(0, Math.min(100, s.usagePct))}%"></div>
                </div>
                <div class="meta mono">
                  <span>${tokTxt}</span>
                  <span>${cacheTxt}</span>
                </div>
                <div class="actions">
                  <button class="${primaryCls}" type="button" data-enqueue="${esc(s.conversationId)}" data-source="${s.cacheAlertActive ? 'cache' : 'manual'}" ${st.busy || s.compacted ? 'disabled' : ''}>${primaryLabel}</button>
                  <button class="btn" type="button" data-copy="${esc(s.lastCompactCommand || '/compact')}" title="复制 /compact 指令">复制</button>
                  ${
                    s.state === 'COMPACTING' || s.backoffActive
                      ? `<button class="btn" type="button" data-reset="${esc(s.conversationId)}" ${st.busy ? 'disabled' : ''}>重置</button>`
                      : ''
                  }
                </div>
                ${queueHtml}
              </div>
            `;
          })
          .join('')
      : '<div class="empty">暂无活跃会话</div>';

    popEl.innerHTML = `
      <div class="pop-head">
        <span class="pop-title">AgyFold</span>
        <div class="pop-actions">
          <button class="icon-btn" type="button" data-action="refresh" title="刷新" aria-label="刷新">
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>
          </button>
          <button class="icon-btn" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
        </div>
      </div>
      ${bannerHtml}
      <div class="pop-body">${cardsHtml}</div>
    `;
    st.lastPopSig = '';
    positionPortalPopover();
  };

  const setPopoverOpen = (nextOpen) => {
    st.open = Boolean(nextOpen);
    renderPill();
    renderPopover();
    if (st.open) {
      void api('/api/state', 'GET')
        .then((data) => {
          st.sessions = data.sessions || [];
          renderPill();
          renderPopover();
        })
        .catch(() => {});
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

  const onPopClick = async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.action === 'close') {
      setPopoverOpen(false);
      return;
    }
    if (btn.dataset.action === 'refresh') {
      try {
        const snap = await api('/api/refresh', 'POST');
        st.sessions = snap.sessions || st.sessions;
        renderPill();
        renderPopover();
      } catch (err) {
        setBanner(err.message, 'error');
      }
      return;
    }
    if (btn.dataset.enqueue) {
      st.busy = true;
      renderPopover();
      try {
        const res = await api('/api/queue', 'POST', {
          conversationId: btn.dataset.enqueue,
          source: btn.dataset.source || 'manual',
          focus: '',
        });
        st.sessions = res.snapshot?.sessions || st.sessions;
        if (res.dispatched) {
          setBanner('已触发原生 /compact 压缩', 'ok');
        } else if (res.dispatchReason === 'already_compacted') {
          setBanner('当前会话已压缩', 'info');
        } else if (
          res.dispatchReason === 'main_running' ||
          res.dispatchReason === 'subagent_running' ||
          res.dispatchReason === 'step_busy_or_waiting' ||
          !res.immediate
        ) {
          setBanner(`已排队（第 ${res.queueLength} 位），结束后自动压缩`, 'info');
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
  popEl.addEventListener('click', onPopClick);
  onDispose(() => popEl.removeEventListener('click', onPopClick));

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
  const onResize = () => scheduleLayoutSync();
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKeyDown, true);
  window.addEventListener('resize', onResize);
  onDispose(() => {
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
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

  // Expose lightweight probe, hot-rebind, incremental sync, and deterministic cleanup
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
    renderPill();
    if (st.open) renderPopover();
    return { synced: true };
  };
  capsuleHost.__agyfoldCleanup = dispose;

  return { mounted: true, dockKind: st.dockKind };
}
