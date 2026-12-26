(() => {
  const state = {
    tab: 'sessions',
    snapshot: null,
    connected: false,
    focusOpen: new Set(),
    focusDrafts: new Map(),
    collapsedProjects: new Set(),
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
    historyList: document.getElementById('history-list'),
    historySummary: document.getElementById('history-summary'),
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

  function fmtK(num) {
    const n = Number(num) || 0;
    if (n >= 100000) return `${Math.round(n / 1000)}K`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return `${n}`;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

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

  function groupSessionsByProject(sessions) {
    const rankSession = (s) => {
      if (s.state === 'COMPACTING') return 5;
      if (s.cacheAlertActive) return 4;
      if ((s.queue?.length || 0) > 0) return 3;
      if (s.thresholdLevel === 'hard') return 2;
      if (s.thresholdLevel === 'soft') return 1;
      return 0;
    };
    const isUrgent = (rank) => rank >= 3;
    const bucketMap = new Map();
    for (const s of sessions) {
      const projectId = String(s.projectId || '').trim();
      const key = projectId || '__unassigned__';
      let bucket = bucketMap.get(key);
      if (!bucket) {
        const label =
          String(s.projectName || '').trim() ||
          (projectId === 'outside-of-project' ? '未归属项目' : '未分类');
        const kindRank =
          projectId && projectId !== 'outside-of-project'
            ? 2
            : projectId === 'outside-of-project'
              ? 1
              : 0;
        bucket = { key, label, kindRank, maxRank: 0, maxTime: 0, sessions: [] };
        bucketMap.set(key, bucket);
      }
      bucket.sessions.push(s);
      const r = rankSession(s);
      if (r > bucket.maxRank) bucket.maxRank = r;
      const t = Number(s.lastRequestAt || s.updatedAt || 0);
      if (t > bucket.maxTime) bucket.maxTime = t;
    }
    return [...bucketMap.values()].sort((a, b) => {
      const ua = isUrgent(a.maxRank) ? 1 : 0;
      const ub = isUrgent(b.maxRank) ? 1 : 0;
      if (ub !== ua) return ub - ua;
      if (b.kindRank !== a.kindRank) return b.kindRank - a.kindRank;
      if (b.maxRank !== a.maxRank) return b.maxRank - a.maxRank;
      if (b.maxTime !== a.maxTime) return b.maxTime - a.maxTime;
      return a.label.localeCompare(b.label, 'zh-CN');
    });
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
      const titleEl = el('span', 'session-title', titleText);
      titleEl.title = `${titleText} (${s.conversationId})`;
      titleWrap.append(titleEl);

      const badges = el('div', 'card-badges');
      if (s.product === 'cli') badges.append(el('span', 'pill', 'CLI'));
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

      const copyBtn = el('button', 'btn btn-icon-sm');
      copyBtn.type = 'button';
      copyBtn.title = `复制 ${s.lastCompactCommand || '/compact'}`;
      copyBtn.setAttribute('aria-label', '复制 /compact 指令');
      copyBtn.innerHTML =
        '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg>';
      copyBtn.onclick = () => copyCommand(s.lastCompactCommand || '/compact');

      actions.append(primaryBtn, focusBtn, copyBtn);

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
    if (els.sessionSummary) {
      const queued = sessions.reduce((sum, s) => sum + (s.queue?.length || 0), 0);
      els.sessionSummary.textContent = queued > 0 ? `${sessions.length} 会话 · ${queued} 排队` : `${sessions.length} 个会话`;
    }
    if (!sessions.length) {
      els.sessionList.textContent = '';
      els.sessionList.append(el('div', 'empty-state', '暂无活跃会话'));
      return;
    }

    // Preserve active focus input cursor if user is typing
    const activeEl = document.activeElement;
    const focusedInputId = activeEl?.dataset?.focusInputFor || '';
    const selStart = activeEl?.selectionStart ?? null;

    const groups = groupSessionsByProject(sessions);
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

  function renderHistory(history) {
    const count = history.length;
    els.tabHistoryCount.textContent = String(count);
    els.tabHistoryCount.hidden = count === 0;
    els.historySummary.textContent = `${count} 条记录`;
    els.clearHistoryBtn.hidden = count === 0;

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
      top.append(el('span', 'history-title', h.title || h.conversationId.slice(0, 8)));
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
    renderHistory(snap.history || []);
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

    els.clearHistoryBtn.addEventListener('click', async () => {
      try {
        await api('POST', '/api/history/clear');
        if (state.snapshot) {
          state.snapshot.history = [];
          renderHistory([]);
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
