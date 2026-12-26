// Shared pure helpers for both the sidebar (app.js) and topbar widget (topbar-widget.js).
// Zero dependencies, safe in browser <script>, inline sidecar_sdk HTML, and CDP closure.
(function attachAgyFoldShared(root) {
  const DISPATCH_REASON_LABELS = {
    main_running: '主会话运行中',
    subagent_running: '子代理运行中',
    step_busy_or_waiting: '等待当前步骤结束',
    already_compacted: '已压缩无需重复',
    compact_already_queued: '已提交压缩',
    conversation_not_found: '宿主未加载该会话',
    not_main_conversation: '非主会话已跳过',
    ls_unavailable: '未检测到宿主 RPC',
    slash_commands_unavailable: '压缩指令不可用',
    compact_command_unavailable: '宿主未提供 /compact',
    agentapi_unavailable: '未检测到 agentapi',
    cooldown: '短暂冷却中',
    notify_mode: '仅提醒模式',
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

  function formatDispatchReason(reason) {
    const key = String(reason || '').trim();
    if (!key) return '';
    if (DISPATCH_REASON_LABELS[key]) return DISPATCH_REASON_LABELS[key];
    if (key.startsWith('list_failed:')) return '查询宿主状态失败';
    if (key.startsWith('steps_failed:')) return '读取会话步骤失败';
    return key.slice(0, 48);
  }

  function computeHistoryStats(history) {
    const list = Array.isArray(history) ? history : [];
    let totalSavedTokens = 0;
    let measuredCount = 0;
    let ratioSum = 0;
    for (const h of list) {
      if (h && h.savedTokens !== null && h.savedTokens !== undefined && Number(h.beforeTokens) > 0) {
        totalSavedTokens += Math.max(0, Number(h.savedTokens) || 0);
        measuredCount += 1;
        if (h.savedRatio !== null && h.savedRatio !== undefined) {
          ratioSum += Number(h.savedRatio) || 0;
        }
      }
    }
    return {
      totalCompactions: list.length,
      measuredCount,
      totalSavedTokens: Math.round(totalSavedTokens),
      avgSavedRatio: measuredCount > 0 ? Math.round((ratioSum / measuredCount) * 10) / 10 : 0,
    };
  }

  function filterSessions(sessions, { query = '', filterMode = 'all' } = {}) {
    const list = Array.isArray(sessions) ? sessions : [];
    const q = String(query || '').trim().toLowerCase();
    return list.filter((s) => {
      if (filterMode === 'warn') {
        const isWarn =
          Boolean(s.cacheAlertActive) ||
          s.thresholdLevel === 'soft' ||
          s.thresholdLevel === 'hard' ||
          Boolean(s.backoffActive);
        if (!isWarn) return false;
      } else if (filterMode === 'queued') {
        const isQueued = (s.queue?.length || 0) > 0 || s.state === 'COMPACTING';
        if (!isQueued) return false;
      }
      if (!q) return true;
      const hay = `${s.title || ''} ${s.projectName || ''} ${s.shortId || ''} ${s.conversationId || ''}`.toLowerCase();
      return hay.includes(q);
    });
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
    for (const s of Array.isArray(sessions) ? sessions : []) {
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

  function readCollapsedProjects(storageKey = 'agyfold.collapsedProjects.v1') {
    try {
      const raw = globalThis.localStorage?.getItem(storageKey);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === 'string')) : new Set();
    } catch {
      return new Set();
    }
  }

  function writeCollapsedProjects(set, storageKey = 'agyfold.collapsedProjects.v1') {
    try {
      globalThis.localStorage?.setItem(storageKey, JSON.stringify([...set].slice(0, 100)));
    } catch {
      // ignore storage quota/privacy failures
    }
  }

  function sampleHostDarkMode() {
    try {
      const doc = globalThis.document;
      const html = doc?.documentElement;
      const body = doc?.body;
      const attrTheme = String(html?.getAttribute('data-theme') || body?.getAttribute('data-theme') || '').toLowerCase();
      if (attrTheme === 'dark') return true;
      if (attrTheme === 'light') return false;
      if (html?.classList?.contains('dark') || body?.classList?.contains('dark')) return true;
      const cs = String(html?.style?.colorScheme || (globalThis.getComputedStyle && html ? getComputedStyle(html).colorScheme : '')).toLowerCase();
      if (cs.includes('dark') && !cs.includes('light')) return true;
      if (cs.includes('light') && !cs.includes('dark')) return false;
      const bg = body && globalThis.getComputedStyle ? getComputedStyle(body).backgroundColor : '';
      const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(bg || '');
      if (m && (m[4] === undefined || Number(m[4]) > 0.2)) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128;
      }
      if (globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches) return true;
    } catch {
      // ignore
    }
    return false;
  }

  root.AgyFoldShared = {
    fmtK,
    fmtTime,
    formatDispatchReason,
    computeHistoryStats,
    filterSessions,
    groupSessionsByProject,
    readCollapsedProjects,
    writeCollapsedProjects,
    sampleHostDarkMode,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
