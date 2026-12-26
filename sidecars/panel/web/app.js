(() => {
  const S = globalThis.AgyFoldShared;

  const state = {
    tab: 'sessions',
    snapshot: null,
    connected: false,
    searchQuery: '',
    filterMode: 'all', // 'all' | 'warn' | 'queued'
    focusOpen: new Set(),
    focusDrafts: new Map(),
    overrideOpen: new Set(),
    collapsedProjects: S.readCollapsedProjects(),
    busyIds: new Set(),
    settingsOpen: false,
    cacheExpireAction: 'notify',
    dispatchMode: 'auto',
    eventSource: null,
    sseEverOpened: false,
    reconnectTimer: null,
    bannerTimer: null,
  };

  const els = {
    connDot: document.getElementById('conn-dot'),
    tabs: document.getElementById('view-tabs'),
    tabSessionsCount: document.getElementById('tab-sessions-count'),
    tabHistoryCount: document.getElementById('tab-history-count'),
    settingsToggle: document.getElementById('settings-toggle'),
    settingsDrawer: document.getElementById('settings-drawer'),
    refreshBtn: document.getElementById('refresh-btn'),
    topbarToggle: document.getElementById('topbar-toggle'),
    sessionSummary: document.getElementById('session-summary'),
    banner: document.getElementById('banner'),
    sessionsView: document.getElementById('sessions-view'),
    historyView: document.getElementById('history-view'),
    sessionList: document.getElementById('session-list'),
    sessionSearch: document.getElementById('session-search'),
    sessionFilterSeg: document.getElementById('session-filter-seg'),
    historyList: document.getElementById('history-list'),
    historyStats: document.getElementById('history-stats'),
    historySummary: document.getElementById('history-summary'),
    cleanupHistoryBtn: document.getElementById('cleanup-history-btn'),
    clearHistoryBtn: document.getElementById('clear-history-btn'),
    cfgSoft: document.getElementById('cfg-soft'),
    cfgHard: document.getElementById('cfg-hard'),
    cfgTtl: document.getElementById('cfg-ttl'),
    cfgWarnAhead: document.getElementById('cfg-warn-ahead'),
    cfgMinCache: document.getElementById('cfg-min-cache'),
    cfgBackoff: document.getElementById('cfg-backoff'),
    cfgCompactTimeout: document.getElementById('cfg-compact-timeout'),
    cfgHookWait: document.getElementById('cfg-hook-wait'),
    cfgNotify: document.getElementById('cfg-notify'),
    cacheActionSeg: document.getElementById('cache-action-seg'),
    dispatchModeSeg: document.getElementById('dispatch-mode-seg'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
  };

  const fmtK = S.fmtK;
  const fmtTime = S.fmtTime;
  const groupSessionsByProject = S.groupSessionsByProject;

  function setConnStatus(mode) {
    state.connected = mode === 'online';
    els.connDot.className = `conn-dot ${mode === 'online' ? '' : mode}`;
    els.connDot.title =
      mode === 'online' ? '实时连接' : mode === 'connecting' ? '连接中…' : '已断开（自动重连）';
  }

  function showBanner(msg, type = 'info', autoHideMs = 4500) {
    clearTimeout(state.bannerTimer);
    els.banner.className = `banner ${type}`;
    els.banner.textContent = '';
    const span = document.createElement('span');
    span.textContent = msg;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'banner-close';
    close.setAttribute('aria-label', '关闭提示');
    close.textContent = '×';
    close.onclick = () => {
      els.banner.hidden = true;
    };
    els.banner.append(span, close);
    els.banner.hidden = false;
    if (autoHideMs > 0) {
      state.bannerTimer = setTimeout(() => {
        els.banner.hidden = true;
      }, autoHideMs);
    }
  }

  function isInsideSidecarHost() {
    return typeof window !== 'undefined' && typeof window.sidecar?.fetch === 'function';
  }

  async function sidecarFetch(path, init) {
    if (isInsideSidecarHost()) {
      return window.sidecar.fetch(path, init);
    }
    return window.fetch(path, init);
  }

  async function api(method, path, body) {
    const res = await sidecarFetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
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
  }

  function fillSettingsForm(cfg) {
    if (!cfg) return;
    els.cfgSoft.value = Math.round(cfg.softThreshold / 1000);
    els.cfgHard.value = Math.round(cfg.hardThreshold / 1000);
    els.cfgTtl.value = cfg.cacheTtlSec;
    els.cfgWarnAhead.value = cfg.cacheWarnAheadSec;
    els.cfgMinCache.value = Math.round(cfg.minCachedTokens / 1000);
    els.cfgBackoff.value = cfg.backoffRatio;
    els.cfgCompactTimeout.value = cfg.compactingTimeoutSec;
    els.cfgHookWait.value = cfg.hookWaitTimeoutMs;
    els.cfgNotify.checked = Boolean(cfg.enableDesktopNotify);
    state.cacheExpireAction = cfg.cacheExpireAction === 'compact' ? 'compact' : 'notify';
    for (const btn of els.cacheActionSeg.querySelectorAll('.seg-btn')) {
      const active = btn.dataset.cacheAction === state.cacheExpireAction;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    }
    state.dispatchMode =
      cfg.dispatchMode === 'notify' || cfg.injectMode === 'notify'
        ? 'notify'
        : cfg.dispatchMode === 'agentapi'
          ? 'agentapi'
          : 'auto';
    for (const btn of els.dispatchModeSeg.querySelectorAll('.seg-btn')) {
      const active = btn.dataset.dispatch === state.dispatchMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function copyCommand(text) {
    try {
      await navigator.clipboard.writeText(text);
      showBanner(`已复制：${text}`, 'ok', 2500);
    } catch {
      showBanner(text, 'info', 6000);
    }
  }

  function renderSessionCard(s) {
      const card = el(
        'article',
        [
          'session-card',
          s.state === 'COMPACTING' ? 'state-compacting' : '',
          s.cacheAlertActive ? 'cache-warn' : '',
          s.thresholdLevel === 'hard' ? 'level-hard' : '',
        ]
          .filter(Boolean)
          .join(' ')
      );

      // Head
      const head = el('div', 'card-head');
      const titleWrap = el('div', 'card-title-wrap');
      titleWrap.append(el('span', `state-dot ${s.state}`));
      const titleText = s.title || s.shortId;
      const titleEl = el('button', 'session-title-btn', titleText);
      titleEl.type = 'button';
      titleEl.title = `跳转会话：${titleText} (${s.conversationId})`;
      titleEl.onclick = () => openConversation(s.conversationId);
      titleWrap.append(titleEl);

      const badges = el('div', 'card-badges');
      if (s.product === 'cli') badges.append(el('span', 'pill', 'CLI'));
      if (s.hasOverride) badges.append(el('span', 'pill', s.autoCompact === false ? '手动' : '自定义'));
      if (s.compacted) badges.append(el('span', 'pill IDLE', '已压缩'));
      if (s.backoffActive) badges.append(el('span', 'pill warn', `熔断 #${s.backoffLevel}`));
      badges.append(el('span', `pill ${s.state}`, s.state));
      head.append(titleWrap, badges);
      card.append(head);

      // Meter
      const meter = el('div', 'meter-wrap');
      const track = el('div', 'meter-track');
      const fill = el('div', `meter-fill ${s.thresholdLevel}`);
      fill.style.width = `${Math.max(0, Math.min(100, s.usagePct))}%`;
      const softTick = el('span', 'meter-tick');
      softTick.style.left = `${Math.max(0, Math.min(100, s.softTickPct))}%`;
      softTick.title = `软阈值 ${fmtK(s.softThreshold)}`;
      track.append(fill, softTick);

      const meta = el('div', 'meter-meta');
      if (s.compacted) {
        const preText = s.preCompactTokens > 0 ? `原 ${fmtK(s.preCompactTokens)} · ` : '';
        meta.append(
          el('span', 'meter-tokens mono', `${preText}下轮刷新`),
          el('span', 'pill IDLE', '已压缩')
        );
      } else {
        const tokSpan = el(
          'span',
          'meter-tokens mono',
          `${fmtK(s.totalInputTokens)} / ${fmtK(s.effectiveHardThreshold)}`
        );
        meta.append(tokSpan);

        if (s.cachedTokens > 0) {
          const cls = s.cacheAlertActive
            ? 'pill warn'
            : s.cacheStatus === 'expired'
              ? 'pill expired'
              : 'pill';
          const txt =
            s.cacheStatus === 'expired'
              ? `Cache ${fmtK(s.cachedTokens)} 已过期`
              : `Cache ${fmtK(s.cachedTokens)} · ${s.cacheRemainingSec}s`;
          meta.append(el('span', cls, txt));
        } else {
          meta.append(el('span', 'mono', '无缓存'));
        }
      }
      meter.append(track, meta);
      card.append(meter);

      // Actions
      const actions = el('div', 'card-actions');
      const isBusy = state.busyIds.has(s.conversationId);
      const primaryBtn = el(
        'button',
        `btn btn-sm grow ${s.compacted ? '' : s.cacheAlertActive ? 'btn-warn' : 'btn-primary'}`,
        s.compacted ? '已压缩（待新回合）' : s.cacheAlertActive ? '趁缓存立即压缩' : '排队压缩'
      );
      primaryBtn.type = 'button';
      primaryBtn.disabled = isBusy || Boolean(s.compacted);
      primaryBtn.onclick = async () => {
        const focus = (state.focusDrafts.get(s.conversationId) || '').trim();
        await enqueueSession(s.conversationId, focus, s.cacheAlertActive ? 'cache' : 'manual');
      };

      const focusBtn = el('button', 'btn btn-icon-sm', '注');
      focusBtn.type = 'button';
      focusBtn.title = '填写保留重点';
      focusBtn.setAttribute('aria-label', '填写保留重点');
      focusBtn.onclick = () => {
        if (state.focusOpen.has(s.conversationId)) state.focusOpen.delete(s.conversationId);
        else state.focusOpen.add(s.conversationId);
        renderSessions(state.snapshot?.sessions || []);
      };

      const overrideBtn = el('button', 'btn btn-icon-sm', '调');
      overrideBtn.type = 'button';
      overrideBtn.title = '单会话阈值与自动策略覆盖';
      overrideBtn.setAttribute('aria-label', '单会话阈值与自动策略覆盖');
      overrideBtn.onclick = () => {
        if (state.overrideOpen.has(s.conversationId)) state.overrideOpen.delete(s.conversationId);
        else state.overrideOpen.add(s.conversationId);
        renderSessions(state.snapshot?.sessions || []);
      };

      const copyBtn = el('button', 'btn btn-icon-sm');
      copyBtn.type = 'button';
      copyBtn.title = `复制 ${s.lastCompactCommand || '/compact'}`;
      copyBtn.setAttribute('aria-label', '复制 /compact 指令');
      copyBtn.innerHTML =
        '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg>';
      copyBtn.onclick = () => copyCommand(s.lastCompactCommand || '/compact');

      actions.append(primaryBtn, focusBtn, overrideBtn, copyBtn);

      if (s.state === 'COMPACTING' || s.backoffActive) {
        const resetBtn = el('button', 'btn btn-icon-sm');
        resetBtn.type = 'button';
        resetBtn.title = '强制重置状态与熔断';
        resetBtn.setAttribute('aria-label', '强制重置状态');
        resetBtn.disabled = isBusy;
        resetBtn.innerHTML =
          '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.4-3.5L3 6"/><path d="M3 3v3h3"/></svg>';
        resetBtn.onclick = () => resetSession(s.conversationId);
        actions.append(resetBtn);
      }
      card.append(actions);

      // Inline dispatch skip/error note
      if (s.lastDispatch && !s.lastDispatch.ok && s.lastDispatch.reason) {
        const reasonTxt = S.formatDispatchReason(s.lastDispatch.reason);
        card.append(el('div', 'dispatch-note', `调度跳过：${reasonTxt}`));
      }

      // Per-session threshold / auto-compact override panel
      if (state.overrideOpen.has(s.conversationId)) {
        const panel = el('form', 'override-panel');
        const grid = el('div', 'override-grid');

        const softField = el('label', 'field');
        softField.append(el('span', 'field-label', '软阈值 (K)'));
        const softInput = el('input', 'input');
        softInput.type = 'number';
        softInput.min = '1';
        softInput.max = '5000';
        softInput.step = '1';
        softInput.value = String(Math.round((s.softThreshold || 180000) / 1000));
        softField.append(softInput);

        const hardField = el('label', 'field');
        hardField.append(el('span', 'field-label', '硬阈值 (K)'));
        const hardInput = el('input', 'input');
        hardInput.type = 'number';
        hardInput.min = '1';
        hardInput.max = '5000';
        hardInput.step = '1';
        hardInput.value = String(Math.round((s.hardThreshold || 220000) / 1000));
        hardField.append(hardInput);
        grid.append(softField, hardField);

        const autoRow = el('label', 'override-row');
        autoRow.append(el('span', '', '允许自动压缩（硬阈值/缓存）'));
        const autoChk = el('input');
        autoChk.type = 'checkbox';
        autoChk.checked = s.autoCompact !== false;
        autoRow.append(autoChk);

        const cacheRow = el('label', 'override-row');
        cacheRow.append(el('span', '', '缓存过期动作'));
        const cacheSel = el('select', 'input');
        cacheSel.style.width = 'auto';
        cacheSel.style.height = '24px';
        cacheSel.innerHTML =
          '<option value="notify">仅通知</option><option value="compact">自动压缩</option>';
        cacheSel.value = s.cacheExpireAction === 'compact' ? 'compact' : 'notify';
        cacheRow.append(cacheSel);

        const actRow = el('div', 'override-actions');
        if (s.hasOverride) {
          const resetOv = el('button', 'btn btn-sm', '恢复全局');
          resetOv.type = 'button';
          resetOv.onclick = () => saveSessionOverride(s.conversationId, { reset: true });
          actRow.append(resetOv);
        }
        const saveOv = el('button', 'btn btn-primary btn-sm', '应用');
        saveOv.type = 'submit';
        actRow.append(saveOv);

        panel.onsubmit = async (e) => {
          e.preventDefault();
          await saveSessionOverride(s.conversationId, {
            softThreshold: Number(softInput.value) * 1000,
            hardThreshold: Number(hardInput.value) * 1000,
            autoCompact: autoChk.checked,
            cacheExpireAction: cacheSel.value,
          });
        };
        panel.append(grid, autoRow, cacheRow, actRow);
        card.append(panel);
      }

      // Optional focus input
      if (state.focusOpen.has(s.conversationId)) {
        const row = el('form', 'focus-row');
        const input = el('input', 'input');
        input.type = 'text';
        input.placeholder = '保留重点（如：报错堆栈与迁移脚本）';
        input.value = state.focusDrafts.get(s.conversationId) || '';
        input.dataset.focusInputFor = s.conversationId;
        input.oninput = (e) => state.focusDrafts.set(s.conversationId, e.target.value);
        row.onsubmit = async (e) => {
          e.preventDefault();
          await enqueueSession(s.conversationId, input.value.trim(), 'manual');
        };
        const submitBtn = el('button', 'btn btn-sm', '入队');
        submitBtn.type = 'submit';
        submitBtn.disabled = isBusy;
        row.append(input, submitBtn);
        card.append(row);
      }

      // Queue strip
      if (s.queue && s.queue.length > 0) {
        const qStrip = el('div', 'queue-strip');
        s.queue.forEach((item, idx) => {
          const qi = el('div', 'queue-item');
          const label = item.focus ? `#${idx + 1} [${item.source}] ${item.focus}` : `#${idx + 1} [${item.source}] /compact`;
          qi.append(el('span', 'queue-text', label));
          const cancel = el('button', 'queue-cancel', '×');
          cancel.type = 'button';
          cancel.title = '取消该排队任务';
          cancel.setAttribute('aria-label', '取消排队任务');
          cancel.onclick = () => cancelTask(s.conversationId, item.id);
          qi.append(cancel);
          qStrip.append(qi);
        });
        card.append(qStrip);
      }

      return card;
  }

  function renderSessions(sessions) {
    els.tabSessionsCount.textContent = String(sessions.length);
    const filtered = S.filterSessions(sessions, {
      query: state.searchQuery,
      filterMode: state.filterMode,
    });
    if (els.sessionSummary) {
      const queued = sessions.reduce((sum, s) => sum + (s.queue?.length || 0), 0);
      els.sessionSummary.textContent = queued > 0 ? `${sessions.length} 会话 · ${queued} 排队` : `${sessions.length} 个会话`;
    }
    if (!filtered.length) {
      els.sessionList.textContent = '';
      els.sessionList.append(
        el('div', 'empty-state', sessions.length ? '没有匹配的会话' : '暂无活跃会话')
      );
      return;
    }

    // Preserve active focus input cursor if user is typing
    const activeEl = document.activeElement;
    const focusedInputId = activeEl?.dataset?.focusInputFor || '';
    const selStart = activeEl?.selectionStart ?? null;

    const groups = groupSessionsByProject(filtered);
    const frag = document.createDocumentFragment();
    for (const g of groups) {
      const collapsed = state.collapsedProjects.has(g.key);
      const groupEl = el('section', 'project-group');
      const headBtn = el('button', 'project-group-head');
      headBtn.type = 'button';
      headBtn.setAttribute('aria-expanded', String(!collapsed));
      headBtn.onclick = () => {
        if (state.collapsedProjects.has(g.key)) state.collapsedProjects.delete(g.key);
        else state.collapsedProjects.add(g.key);
        S.writeCollapsedProjects(state.collapsedProjects);
        renderSessions(state.snapshot?.sessions || []);
      };

      const left = el('span', 'project-group-left');
      left.innerHTML =
        '<svg class="project-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
      const nameEl = el('span', 'project-name', g.label);
      nameEl.title = g.label;
      left.append(nameEl);

      if (g.sessions.some((s) => s.state === 'COMPACTING')) {
        left.append(el('span', 'project-dot compacting'));
      } else if (g.sessions.some((s) => s.thresholdLevel === 'hard')) {
        left.append(el('span', 'project-dot danger'));
      } else if (g.sessions.some((s) => s.cacheAlertActive || s.thresholdLevel === 'soft')) {
        left.append(el('span', 'project-dot warn'));
      } else if (g.sessions.some((s) => s.state === 'BUSY')) {
        left.append(el('span', 'project-dot busy'));
      }

      headBtn.append(left, el('span', 'project-count', String(g.sessions.length)));
      groupEl.append(headBtn);

      if (!collapsed) {
        const listEl = el('div', 'project-group-list');
        for (const s of g.sessions) {
          listEl.append(renderSessionCard(s));
        }
        groupEl.append(listEl);
      }
      frag.append(groupEl);
    }

    els.sessionList.textContent = '';
    els.sessionList.append(frag);

    if (focusedInputId) {
      const nextInput = els.sessionList.querySelector(
        `[data-focus-input-for="${CSS.escape(focusedInputId)}"]`
      );
      if (nextInput) {
        nextInput.focus();
        if (selStart !== null) nextInput.setSelectionRange(selStart, selStart);
      }
    }
  }

  function renderHistory(history, stats) {
    const count = history.length;
    els.tabHistoryCount.textContent = String(count);
    els.tabHistoryCount.hidden = count === 0;
    els.historySummary.textContent = `${count} 条记录`;
    els.clearHistoryBtn.hidden = count === 0;
    if (els.cleanupHistoryBtn) els.cleanupHistoryBtn.hidden = count === 0;

    const st = stats || S.computeHistoryStats(history);
    if (els.historyStats) {
      if (count > 0 && st.measuredCount > 0) {
        els.historyStats.hidden = false;
        els.historyStats.textContent = `累计 ${st.totalCompactions} 次 · 节省 ${fmtK(st.totalSavedTokens)} · 均值 -${st.avgSavedRatio}%`;
      } else {
        els.historyStats.hidden = true;
      }
    }

    if (!count) {
      els.historyList.textContent = '';
      els.historyList.append(el('div', 'empty-state', '暂无压缩记录'));
      return;
    }

    const statusLabel = {
      completed: ['完成', 'IDLE'],
      backoff: ['熔断', 'warn'],
      timeout: ['超时', 'danger'],
      reset: ['重置', ''],
      notified: ['提醒', 'BUSY'],
    };

    const frag = document.createDocumentFragment();
    for (const h of history) {
      const item = el('div', 'history-item');
      const top = el('div', 'history-top');
      const titleWrap = el('div', 'history-title-wrap');
      titleWrap.append(el('span', 'history-title', h.title || h.conversationId.slice(0, 8)));
      if (h.projectName) titleWrap.append(el('span', 'pill', h.projectName));
      top.append(titleWrap);
      const [label, cls] = statusLabel[h.status] || ['完成', ''];
      top.append(el('span', `pill ${cls}`, label));
      item.append(top);

      if (h.focus) {
        item.append(el('div', 'history-focus', h.focus));
      }

      const meta = el('div', 'history-meta mono');
      const tokensText =
        h.afterTokens !== null && h.afterTokens !== undefined
          ? `${fmtK(h.beforeTokens)} → ${fmtK(h.afterTokens)}${h.savedRatio !== null ? ` (-${h.savedRatio}%)` : ''}`
          : `${fmtK(h.beforeTokens)} → —`;
      meta.append(el('span', '', tokensText), el('span', '', `${h.source} · ${fmtTime(h.finishedAt)}`));
      item.append(meta);
      frag.append(item);
    }
    els.historyList.textContent = '';
    els.historyList.append(frag);
  }

  function applySnapshot(snap, { syncSettings = false } = {}) {
    state.snapshot = snap;
    if (els.topbarToggle && typeof snap?.config?.showTopbar === 'boolean') {
      els.topbarToggle.checked = snap.config.showTopbar;
    }
    if (syncSettings && !state.settingsOpen) {
      fillSettingsForm(snap.config);
    }
    renderSessions(snap.sessions || []);
    renderHistory(snap.history || [], snap.historyStats);
  }

  async function saveSessionOverride(conversationId, patch) {
    try {
      const res = await api('POST', '/api/session/override', { conversationId, ...patch });
      state.overrideOpen.delete(conversationId);
      if (res.snapshot) applySnapshot(res.snapshot);
      showBanner(patch.reset ? '已恢复全局策略' : '已保存单会话策略', 'ok', 2500);
    } catch (err) {
      showBanner(err.message, 'error', 4000);
    }
  }

  async function openConversation(conversationId) {
    try {
      const res = await api('POST', '/api/session/open', { conversationId });
      if (!res.ok) {
        showBanner(`未能在主窗口切换会话（${res.reason || '不可用'}）`, 'warn', 3000);
      }
    } catch (err) {
      showBanner(err.message, 'error', 3000);
    }
  }

  async function enqueueSession(conversationId, focus, source) {
    state.busyIds.add(conversationId);
    renderSessions(state.snapshot?.sessions || []);
    try {
      const res = await api('POST', '/api/queue', { conversationId, focus, source });
      state.focusDrafts.delete(conversationId);
      state.focusOpen.delete(conversationId);
      if (res.snapshot) applySnapshot(res.snapshot);
      if (res.dispatched) {
        showBanner(`已触发原生 /compact 压缩${res.dispatchMethod ? ` (${res.dispatchMethod})` : ''}`, 'ok', 4000);
      } else if (res.dispatchReason === 'already_compacted') {
        showBanner('当前会话已压缩，无需重复执行', 'info', 3500);
      } else if (
        res.dispatchReason === 'main_running' ||
        res.dispatchReason === 'subagent_running' ||
        res.dispatchReason === 'step_busy_or_waiting' ||
        !res.immediate
      ) {
        showBanner(`已排队（第 ${res.queueLength} 位），当前任务结束后自动压缩`, 'info', 4000);
      } else if (res.dispatchReason) {
        showBanner(`已入队，暂未直连触发（${res.dispatchReason}），可点复制粘贴 ${res.task.command}`, 'warn', 5500);
      } else {
        showBanner(`已入队，可点复制粘贴 ${res.task.command}`, 'info', 4500);
      }
    } catch (err) {
      showBanner(err.message, 'error', 5000);
    } finally {
      state.busyIds.delete(conversationId);
      if (state.snapshot) renderSessions(state.snapshot.sessions || []);
    }
  }

  async function cancelTask(conversationId, taskId) {
    try {
      const res = await api('POST', '/api/queue/cancel', { conversationId, taskId });
      if (res.snapshot) applySnapshot(res.snapshot);
    } catch (err) {
      showBanner(err.message, 'error', 4000);
    }
  }

  async function resetSession(conversationId) {
    state.busyIds.add(conversationId);
    try {
      const res = await api('POST', '/api/session/reset', { conversationId });
      if (res.snapshot) applySnapshot(res.snapshot);
      showBanner('会话状态已重置', 'ok', 2500);
    } catch (err) {
      showBanner(err.message, 'error', 4000);
    } finally {
      state.busyIds.delete(conversationId);
      if (state.snapshot) renderSessions(state.snapshot.sessions || []);
    }
  }

  function bindEvents() {
    els.tabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.tab = btn.dataset.tab;
      for (const b of els.tabs.querySelectorAll('.seg-btn')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      }
      els.sessionsView.hidden = state.tab !== 'sessions';
      els.historyView.hidden = state.tab !== 'history';
    });

    els.settingsToggle.addEventListener('click', () => {
      state.settingsOpen = !state.settingsOpen;
      els.settingsDrawer.hidden = !state.settingsOpen;
      els.settingsToggle.setAttribute('aria-expanded', String(state.settingsOpen));
      if (state.settingsOpen && state.snapshot?.config) {
        fillSettingsForm(state.snapshot.config);
      }
    });

    els.cacheActionSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.cacheExpireAction = btn.dataset.cacheAction;
      for (const b of els.cacheActionSeg.querySelectorAll('.seg-btn')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      }
    });

    els.dispatchModeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.dispatchMode = btn.dataset.dispatch;
      for (const b of els.dispatchModeSeg.querySelectorAll('.seg-btn')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      }
    });

    els.settingsDrawer.addEventListener('submit', async (e) => {
      e.preventDefault();
      els.saveSettingsBtn.disabled = true;
      try {
        const payload = {
          softThreshold: Number(els.cfgSoft.value) * 1000,
          hardThreshold: Number(els.cfgHard.value) * 1000,
          cacheTtlSec: Number(els.cfgTtl.value),
          cacheWarnAheadSec: Number(els.cfgWarnAhead.value),
          minCachedTokens: Number(els.cfgMinCache.value) * 1000,
          cacheExpireAction: state.cacheExpireAction,
          backoffRatio: Number(els.cfgBackoff.value),
          compactingTimeoutSec: Number(els.cfgCompactTimeout.value),
          hookWaitTimeoutMs: Number(els.cfgHookWait.value),
          dispatchMode: state.dispatchMode,
          injectMode: state.dispatchMode === 'notify' ? 'notify' : 'userMessage',
          enableDesktopNotify: els.cfgNotify.checked,
        };
        const res = await api('POST', '/api/config', payload);
        fillSettingsForm(res.config);
        showBanner('配置已保存并热生效', 'ok', 2500);
      } catch (err) {
        showBanner(err.message, 'error', 5000);
      } finally {
        els.saveSettingsBtn.disabled = false;
      }
    });

    els.refreshBtn.addEventListener('click', async () => {
      els.refreshBtn.disabled = true;
      try {
        const snap = await api('POST', '/api/refresh');
        applySnapshot(snap, { syncSettings: true });
      } catch (err) {
        showBanner(err.message, 'error', 4000);
      } finally {
        els.refreshBtn.disabled = false;
      }
    });

    if (els.sessionSearch) {
      els.sessionSearch.addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        renderSessions(state.snapshot?.sessions || []);
      });
    }

    if (els.sessionFilterSeg) {
      els.sessionFilterSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        state.filterMode = btn.dataset.filter || 'all';
        for (const b of els.sessionFilterSeg.querySelectorAll('.seg-btn')) {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        }
        renderSessions(state.snapshot?.sessions || []);
      });
    }

    if (els.cleanupHistoryBtn) {
      els.cleanupHistoryBtn.addEventListener('click', async () => {
        try {
          const res = await api('POST', '/api/history/cleanup', { removeAnomalies: true });
          if (res.snapshot) applySnapshot(res.snapshot);
          showBanner(res.removed > 0 ? `已清理 ${res.removed} 条重复/异常记录` : '没有可清理的异常记录', 'ok', 2800);
        } catch (err) {
          showBanner(err.message, 'error', 4000);
        }
      });
    }

    els.clearHistoryBtn.addEventListener('click', async () => {
      try {
        await api('POST', '/api/history/clear');
        if (state.snapshot) {
          state.snapshot.history = [];
          state.snapshot.historyStats = S.computeHistoryStats([]);
          renderHistory([], state.snapshot.historyStats);
        }
      } catch (err) {
        showBanner(err.message, 'error', 4000);
      }
    });

    if (els.topbarToggle) {
      els.topbarToggle.addEventListener('change', async () => {
        const enabled = els.topbarToggle.checked;
        els.topbarToggle.disabled = true;
        try {
          const res = await api('POST', '/api/topbar', { enabled });
          if (state.snapshot?.config) state.snapshot.config.showTopbar = Boolean(res.showTopbar);
          if (enabled && res.warning) {
            showBanner(res.warning, 'warn', 5000);
          } else {
            showBanner(enabled ? '已开启顶栏快捷入口' : '已关闭顶栏快捷入口', 'ok', 2500);
          }
        } catch (err) {
          els.topbarToggle.checked = !enabled;
          showBanner(err.message, 'error', 5000);
        } finally {
          els.topbarToggle.disabled = false;
        }
      });
    }
  }

  function connectSse() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    clearTimeout(state.reconnectTimer);
    setConnStatus('connecting');

    let es;
    try {
      es = new EventSource('/api/events');
    } catch {
      startPollingFallback();
      return;
    }
    state.eventSource = es;

    const handleSnap = (evt) => {
      try {
        state.sseEverOpened = true;
        setConnStatus('online');
        applySnapshot(JSON.parse(evt.data), { syncSettings: !state.snapshot });
      } catch {
        // ignore bad frame
      }
    };

    es.addEventListener('state', handleSnap);
    es.addEventListener('tick', handleSnap);
    es.addEventListener('alert', (evt) => {
      try {
        const alert = JSON.parse(evt.data);
        const type =
          alert.type === 'hard-threshold' || alert.type === 'compacting-timeout'
            ? 'error'
            : alert.type === 'soft-threshold' || alert.type === 'cache-warn' || alert.type === 'backoff'
              ? 'warn'
              : 'info';
        showBanner(`${alert.title}：${alert.message}`, type, 6000);
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      es.close();
      state.eventSource = null;
      if (!state.sseEverOpened) {
        // Inside sidecar_sdk where SSE route isn't proxied: switch quietly to 1.5s polling
        startPollingFallback();
        return;
      }
      setConnStatus('offline');
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(async () => {
        try {
          const snap = await api('GET', '/api/state');
          applySnapshot(snap, { syncSettings: !state.snapshot });
        } catch {
          // keep retrying SSE
        }
        connectSse();
      }, 2000);
    };
  }

  function startPollingFallback() {
    clearTimeout(state.reconnectTimer);
    const loop = async () => {
      try {
        const snap = await api('GET', '/api/state');
        setConnStatus('online');
        applySnapshot(snap, { syncSettings: !state.snapshot });
      } catch {
        setConnStatus('offline');
      }
      state.reconnectTimer = setTimeout(loop, 1500);
    };
    void loop();
  }

  async function boot() {
    bindEvents();
    try {
      const snap = await api('GET', '/api/state');
      setConnStatus('online');
      applySnapshot(snap, { syncSettings: true });
    } catch {
      setConnStatus('offline');
      els.sessionList.textContent = '';
      els.sessionList.append(el('div', 'empty-state', '无法连接本地 Sidecar（127.0.0.1:47890）'));
    }
    if (isInsideSidecarHost()) {
      // sidecar_sdk proxies API routes via window.sidecar.fetch without SSE
      startPollingFallback();
    } else {
      connectSse();
    }
  }

  boot();
})();
