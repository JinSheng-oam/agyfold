// Injected into the Antigravity renderer window via CDP.
// Wrapped in a single function so it can be syntax-checked with `node --check`
// and invoked cleanly by `sidecars/panel/lib/topbar.mjs`.
function mountAgyFoldTopbar(config) {
  const ID = config.hostId;
  const AGYPULL_ID = config.agypullId;
  const UM_ID = config.usageMonitorId;
  const CSS_TEXT = config.cssText;
  const initialPayload = config.payload;

  let bridge = {
    port: Number(initialPayload.bridgePort || 0),
    token: String(initialPayload.bridgeToken || ''),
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

  const detectDark = () => {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) return 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3] < 140;
    } catch {
      // ignore
    }
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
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
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  };

  const existing = document.getElementById(ID);
  if (existing) {
    try {
      existing.__agyfoldCleanup?.();
    } catch {
      // ignore
    }
    existing.remove();
  }

  const host = document.createElement('div');
  host.id = ID;
  host.setAttribute('aria-label', 'AgyFold');
  if (config.widgetHash) host.dataset.widgetHash = String(config.widgetHash);
  const root = host.attachShadow({ mode: 'open' });

  const st = {
    open: false,
    busy: false,
    banner: null,
    sessions: initialPayload.sessions || [],
    topbarMode: String(initialPayload.topbarMode || 'auto-left'),
    topbarOffsetX: Number(initialPayload.topbarOffsetX || 0),
  };

  const syncTheme = () => {
    host.dataset.theme = detectDark() ? 'dark' : 'light';
  };

  const getElRect = (id) => {
    const el = document.getElementById(id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left > 60 && r.top < 80 ? r : null;
  };

  const getPaneRightEdge = () => {
    let edge = window.innerWidth - 180;
    const sash = document.querySelector('[data-testid="aux-pane-sash"]');
    if (sash) {
      const sr = sash.getBoundingClientRect();
      if (sr.left > 160 && sr.left < window.innerWidth - 40) {
        edge = Math.min(edge, sr.left - 8);
      }
    }
    const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
    if (toggleBtn) {
      const tr = toggleBtn.getBoundingClientRect();
      if (tr.width > 0 && tr.left > 80 && tr.top < 80) {
        edge = Math.min(edge, tr.left - 6);
      }
    }
    return edge;
  };

  // Position to the left of AgyPull (if mounted), else Usage Monitor, else sidebar toggle
  const getAnchorEdge = () => {
    let edge = getPaneRightEdge();
    const apRect = getElRect(AGYPULL_ID);
    const umRect = getElRect(UM_ID);
    if (apRect) edge = Math.min(edge, apRect.left - 6);
    if (umRect) edge = Math.min(edge, umRect.left - 6);
    return edge;
  };

  const positionPopover = () => {
    const pop = root.querySelector('.popover');
    if (!pop || pop.hidden) return;
    const pillRect = host.getBoundingClientRect();
    const popWidth = Math.min(320, window.innerWidth - 16);
    const margin = 8;
    const defaultLeft = pillRect.right - popWidth;
    if (defaultLeft < margin) {
      const shift = Math.min(window.innerWidth - margin - popWidth, margin) - pillRect.left;
      pop.style.left = `${Math.round(shift)}px`;
      pop.style.right = 'auto';
    } else {
      pop.style.left = 'auto';
      pop.style.right = '0';
    }
  };

  const positionPill = () => {
    try {
      const pill = root.querySelector('.pill');
      const pillWidth = pill ? pill.getBoundingClientRect().width : 84;
      const paneEdge = getPaneRightEdge();
      const anchor = getAnchorEdge();

      let left;
      if (st.topbarMode === 'custom') {
        const safeOffset = Math.max(0, Number(st.topbarOffsetX || 0));
        left = anchor - pillWidth - safeOffset;
      } else if (st.topbarMode === 'auto-right') {
        left = paneEdge - pillWidth;
      } else {
        left = anchor - pillWidth;
      }

      const maxLeft = Math.max(8, window.innerWidth - pillWidth - 8);
      left = Math.max(120, Math.min(maxLeft, Math.round(left)));
      host.style.left = `${left}px`;
      host.style.right = 'auto';

      const refRect =
        getElRect(AGYPULL_ID) ||
        getElRect(UM_ID) ||
        (() => {
          const tb = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (!tb) return null;
          const r = tb.getBoundingClientRect();
          return r.height > 0 && r.top < 80 ? r : null;
        })();
      if (refRect) {
        host.style.top = `${Math.max(1, Math.round(refRect.top + (refRect.height - 26) / 2))}px`;
      }
      positionPopover();
    } catch {
      // ignore transient layout errors
    }
  };

  const setBanner = (text, type = 'info') => {
    st.banner = text ? { text, type } : null;
    renderPopover();
    if (text) {
      setTimeout(() => {
        if (st.banner && st.banner.text === text) {
          st.banner = null;
          renderPopover();
        }
      }, 3200);
    }
  };

  const refreshState = async () => {
    const data = await api('/api/state', 'GET');
    st.sessions = data.sessions || [];
    renderPill();
    renderPopover();
  };

  const renderPill = () => {
    const pill = root.querySelector('.pill');
    if (!pill) return;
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
      extra = `<span class="sep">|</span><span>${fmtK(primary.totalInputTokens)}</span>`;
    }

    if (totalQueued > 0 && !hasCompact) {
      extra += `<span class="sep">|</span><span class="badge warn">队 ${totalQueued}</span>`;
    }

    pill.className = st.open ? `${pillCls} active` : pillCls;
    pill.innerHTML = `<span class="${dotCls}"></span><span>Fold</span>${extra}`;
    positionPill();
  };

  const renderPopover = () => {
    const pop = root.querySelector('.popover');
    if (!pop) return;
    pop.hidden = !st.open;
    if (!st.open) return;

    const bannerHtml = st.banner
      ? `<div class="banner ${esc(st.banner.type)}"><span>${esc(st.banner.text)}</span></div>`
      : '';

    const cardsHtml = st.sessions.length
      ? st.sessions
          .map((s) => {
            const cacheTxt =
              s.cachedTokens > 0
                ? s.cacheStatus === 'expired'
                  ? `Cache ${fmtK(s.cachedTokens)} 过期`
                  : `Cache ${fmtK(s.cachedTokens)} · ${s.cacheRemainingSec}s`
                : '无缓存';
            const cardCls = [
              'card',
              s.cacheAlertActive ? 'cache-warn' : '',
              s.thresholdLevel === 'hard' ? 'hard' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const primaryCls = s.cacheAlertActive ? 'btn btn-warn' : 'btn btn-primary';
            const primaryLabel = s.cacheAlertActive ? '趁缓存立即压缩' : '排队压缩';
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
                  <span class="tag ${esc(s.state)}">${esc(s.state)}</span>
                </div>
                <div class="meter">
                  <div class="meter-fill ${esc(s.thresholdLevel)}" style="width:${Math.max(0, Math.min(100, s.usagePct))}%"></div>
                </div>
                <div class="meta mono">
                  <span>${fmtK(s.totalInputTokens)} / ${fmtK(s.effectiveHardThreshold)}</span>
                  <span>${cacheTxt}</span>
                </div>
                <div class="actions">
                  <button class="${primaryCls}" type="button" data-enqueue="${esc(s.conversationId)}" data-source="${s.cacheAlertActive ? 'cache' : 'manual'}" ${st.busy ? 'disabled' : ''}>${primaryLabel}</button>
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

    pop.innerHTML = `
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
      <div class="pop-foot">
        <span>拖动胶囊可调整位置</span>
        <span>双击复位</span>
      </div>
    `;
    positionPopover();
  };

  const styleEl = document.createElement('style');
  styleEl.textContent = CSS_TEXT;
  const pillBtn = document.createElement('button');
  pillBtn.type = 'button';
  pillBtn.className = 'pill';
  pillBtn.setAttribute('aria-haspopup', 'dialog');
  const popEl = document.createElement('div');
  popEl.className = 'popover';
  popEl.hidden = true;
  root.append(styleEl, pillBtn, popEl);

  let dragStartX = 0;
  let dragStartLeft = 0;
  let dragged = false;

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragStartX = e.clientX;
    dragStartLeft = host.getBoundingClientRect().left;
    dragged = false;
    const onMove = (ev) => {
      const dx = ev.clientX - dragStartX;
      if (Math.abs(dx) > 4) dragged = true;
      if (!dragged) return;
      const w = pillBtn.getBoundingClientRect().width || 84;
      const left = Math.max(120, Math.min(window.innerWidth - w - 8, Math.round(dragStartLeft + dx)));
      host.style.left = `${left}px`;
    };
    const onUp = async () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (dragged) {
        const w = pillBtn.getBoundingClientRect().width || 84;
        const offsetX = Math.max(0, Math.round(getAnchorEdge() - w - host.getBoundingClientRect().left));
        st.topbarMode = 'custom';
        st.topbarOffsetX = offsetX;
        positionPopover();
        try {
          await api('/api/topbar-position', 'POST', {
            topbarMode: 'custom',
            topbarOffsetX: offsetX,
          });
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onPillClick = () => {
    if (dragged) {
      dragged = false;
      return;
    }
    st.open = !st.open;
    renderPill();
    renderPopover();
    if (st.open) void refreshState().catch(() => {});
  };

  const onPillDblClick = async () => {
    st.topbarMode = 'auto-left';
    st.topbarOffsetX = 0;
    positionPill();
    try {
      await api('/api/topbar-position', 'POST', {
        topbarMode: 'auto-left',
        topbarOffsetX: 0,
      });
    } catch {
      // ignore
    }
  };

  const onPopClick = async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.action === 'close') {
      st.open = false;
      renderPill();
      renderPopover();
      return;
    }
    if (btn.dataset.action === 'refresh') {
      try {
        await api('/api/refresh', 'POST');
        await refreshState();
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
        setBanner(res.immediate ? `已就绪：${res.task.command}` : `已排队（第 ${res.queueLength} 位）`, 'ok');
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

  const onDocClick = (e) => {
    if (!st.open) return;
    if (!e.composedPath().includes(host)) {
      st.open = false;
      renderPill();
      renderPopover();
    }
  };

  const onResize = () => positionPill();
  const posTimer = setInterval(positionPill, 1500);

  pillBtn.addEventListener('pointerdown', onPointerDown);
  pillBtn.addEventListener('click', onPillClick);
  pillBtn.addEventListener('dblclick', onPillDblClick);
  popEl.addEventListener('click', onPopClick);
  document.addEventListener('click', onDocClick, true);
  window.addEventListener('resize', onResize);

  host.__agyfoldSync = (payload) => {
    if (payload.bridgePort && payload.bridgeToken) {
      bridge = {
        port: Number(payload.bridgePort),
        token: String(payload.bridgeToken),
      };
    }
    st.sessions = Array.isArray(payload.sessions) ? payload.sessions : st.sessions;
    if (payload.topbarMode) st.topbarMode = String(payload.topbarMode);
    if (payload.topbarOffsetX !== undefined) st.topbarOffsetX = Number(payload.topbarOffsetX);
    renderPill();
    if (st.open) renderPopover();
    return { synced: true };
  };

  host.__agyfoldCleanup = () => {
    clearInterval(posTimer);
    pillBtn.removeEventListener('pointerdown', onPointerDown);
    pillBtn.removeEventListener('click', onPillClick);
    pillBtn.removeEventListener('dblclick', onPillDblClick);
    popEl.removeEventListener('click', onPopClick);
    document.removeEventListener('click', onDocClick, true);
    window.removeEventListener('resize', onResize);
  };

  document.body.appendChild(host);
  renderPill();
  return { mounted: true };
}
