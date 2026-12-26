import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG, dedupeHistory, normalizeConfig, normalizeSessionOverrideEntry } from './config.mjs';

export const SessionState = Object.freeze({
  IDLE: 'IDLE',
  BUSY: 'BUSY',
  COMPACTING: 'COMPACTING',
});

const SOFT_RESET_RATIO = 0.9;
const HARD_BACKOFF_RESET_RATIO = 0.95;
const MAX_ALERTS = 30;
const MAX_HISTORY_IN_MEMORY = 200;

export function buildCompactCommand(focus = '') {
  const cleaned = String(focus || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  return cleaned ? `/compact ${cleaned}` : '/compact';
}

export function usesNativeDispatch(config = DEFAULT_CONFIG) {
  return (
    config.injectMode !== 'notify' &&
    config.dispatchMode !== 'notify' &&
    config.dispatchMode !== 'hook'
  );
}

export class SessionQueueManager extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {object} [options.config]
   * @param {Array} [options.initialHistory]
   * @param {() => number} [options.now]
   * @param {(entry: object[]) => void} [options.onHistoryChange]
   * @param {(alert: object) => void} [options.onAlert]
   */
  constructor({
    config = DEFAULT_CONFIG,
    initialHistory = [],
    now = () => Date.now(),
    onHistoryChange = () => {},
    onAlert = () => {},
  } = {}) {
    super();
    this.config = normalizeConfig(config, DEFAULT_CONFIG);
    this.now = now;
    this.onHistoryChange = onHistoryChange;
    this.onAlert = onAlert;
    /** @type {Map<string, object>} */
    this.sessions = new Map();
    /** @type {Array<object>} */
    this.history = Array.isArray(initialHistory)
      ? initialHistory.slice(0, MAX_HISTORY_IN_MEMORY)
      : [];
    /** @type {Array<object>} */
    this.alerts = [];
    /** @type {Map<string, Set<() => void>>} */
    this.compactingWaiters = new Map();
    this._seq = 1;
  }

  getConfig() {
    return {
      ...this.config,
      sessionOverrides: { ...(this.config.sessionOverrides || {}) },
    };
  }

  getSessionOverride(conversationId) {
    const map = this.config.sessionOverrides || {};
    const entry = map[conversationId];
    return entry && typeof entry === 'object' ? { ...entry } : null;
  }

  getEffectivePolicy(session) {
    const ov = this.getSessionOverride(session?.conversationId || '');
    const softThreshold = ov?.softThreshold ?? this.config.softThreshold;
    const rawHard = ov?.hardThreshold ?? this.config.hardThreshold;
    const baseHard = Math.max(softThreshold, rawHard);
    const autoCompact = ov?.autoCompact !== undefined ? Boolean(ov.autoCompact) : true;
    const cacheExpireAction = ov?.cacheExpireAction || this.config.cacheExpireAction;
    return {
      softThreshold,
      hardThreshold: baseHard,
      autoCompact,
      cacheExpireAction,
      override: ov,
    };
  }

  updateConfig(partial) {
    const prevCacheAction = this.config.cacheExpireAction;
    const prevWarnAhead = this.config.cacheWarnAheadSec;
    const prevOverridesJson = JSON.stringify(this.config.sessionOverrides || {});
    this.config = normalizeConfig(partial, this.config);
    const overridesChanged = prevOverridesJson !== JSON.stringify(this.config.sessionOverrides || {});
    const cacheRuleChanged =
      prevCacheAction !== this.config.cacheExpireAction ||
      prevWarnAhead !== this.config.cacheWarnAheadSec ||
      overridesChanged;
    for (const session of this.sessions.values()) {
      const policy = this.getEffectivePolicy(session);
      if (session.backoffLevel === 0) {
        session.effectiveHardThreshold = policy.hardThreshold;
      } else {
        session.effectiveHardThreshold = Math.round(
          policy.hardThreshold * Math.pow(this.config.backoffRatio, session.backoffLevel)
        );
      }
      if (
        cacheRuleChanged &&
        session.cacheWarned &&
        !session.compacted &&
        session.queue.length === 0 &&
        (policy.cacheExpireAction === 'compact' || prevWarnAhead !== this.config.cacheWarnAheadSec)
      ) {
        session.cacheWarned = false;
      }
      if (overridesChanged && policy.autoCompact) {
        session.hardAutoQueuedForRun = false;
      }
      if (!session.isSubagent) {
        this._evaluateThresholds(session);
        this._evaluateCacheWarning(session);
      }
    }
    this.emit('change', this.getSnapshot());
    return this.getConfig();
  }

  setSessionOverride(conversationId, patch) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    const nextOverrides = { ...(this.config.sessionOverrides || {}) };
    if (!patch || patch.reset === true) {
      delete nextOverrides[id];
    } else {
      const merged = { ...(nextOverrides[id] || {}) };
      if (patch.softThreshold === null) delete merged.softThreshold;
      else if (patch.softThreshold !== undefined) merged.softThreshold = patch.softThreshold;
      if (patch.hardThreshold === null) delete merged.hardThreshold;
      else if (patch.hardThreshold !== undefined) merged.hardThreshold = patch.hardThreshold;
      if (patch.autoCompact === null) delete merged.autoCompact;
      else if (typeof patch.autoCompact === 'boolean') merged.autoCompact = patch.autoCompact;
      if (patch.cacheExpireAction === null) delete merged.cacheExpireAction;
      else if (patch.cacheExpireAction === 'compact' || patch.cacheExpireAction === 'notify') {
        merged.cacheExpireAction = patch.cacheExpireAction;
      }
      const normalized = normalizeSessionOverrideEntry(merged);
      if (normalized) nextOverrides[id] = normalized;
      else delete nextOverrides[id];
    }
    return this.updateConfig({ sessionOverrides: nextOverrides });
  }

  setLastDispatch(conversationId, result) {
    const session = this.sessions.get(String(conversationId || '').trim());
    if (!session) return;
    if (!result) {
      if (session.lastDispatch) {
        session.lastDispatch = null;
        this.emit('change', this.getSnapshot());
      }
      return;
    }
    session.lastDispatch = {
      at: this.now(),
      ok: Boolean(result.ok),
      status: String(result.status || ''),
      reason: String(result.reason || ''),
      method: String(result.method || ''),
    };
    this.emit('change', this.getSnapshot());
  }

  _getOrCreateSession(conversationId, meta = {}) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    let session = this.sessions.get(id);
    if (!session) {
      const ts = this.now();
      session = {
        conversationId: id,
        product: meta.product || 'desktop',
        title: meta.title || '',
        titleSource: meta.titleSource || (meta.title ? 'transcript' : ''),
        projectId: meta.projectId || '',
        projectName: meta.projectName || '',
        isSubagent: Boolean(meta.isSubagent),
        model: meta.model || '',
        transcriptPath: meta.transcriptPath || '',
        state: SessionState.IDLE,
        queue: [],
        // Token & cache stats
        totalInputTokens: 0,
        uncachedInputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        lastStepIndex: -1,
        lastCheckpointStep: -1,
        lastPlannerHasToolCalls: null,
        // Timestamps
        lastActivityAt: ts,
        lastRequestAt: 0,
        updatedAt: ts,
        // Threshold & anti-loop state
        softWarned: false,
        hardAutoQueuedForRun: false,
        backoffLevel: 0,
        backoffActive: false,
        effectiveHardThreshold: this.config.hardThreshold,
        // Cache warning state
        cacheWarned: false,
        cacheAlertActive: false,
        // Compaction tracking
        compacted: false,
        preCompactTokens: 0,
        activeCompaction: null,
        awaitingPostCompactCheck: false,
        lastCompactionAt: 0,
        lastCompactionFocus: '',
        lastCompactCommand: '/compact',
        lastDispatch: null,
      };
      this.sessions.set(id, session);
    } else {
      if (meta.product && !session.product) session.product = meta.product;
      if (meta.product && meta.product !== 'desktop') session.product = meta.product;
      if (meta.title && (meta.titleSource === 'host' || session.titleSource !== 'host')) {
        session.title = meta.title;
        session.titleSource = meta.titleSource || 'transcript';
      }
      if (meta.projectId) session.projectId = meta.projectId;
      if (meta.projectName) session.projectName = meta.projectName;
      if (meta.model) session.model = meta.model;
      if (meta.transcriptPath) session.transcriptPath = meta.transcriptPath;
    }
    return session;
  }

  _pushAlert(session, type, message, extra = {}) {
    const alert = {
      id: `a-${this._seq++}-${this.now()}`,
      type,
      conversationId: session.conversationId,
      title: session.title || session.conversationId.slice(0, 8),
      message,
      timestamp: this.now(),
      ...extra,
    };
    this.alerts.unshift(alert);
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts.length = MAX_ALERTS;
    }
    this.onAlert(alert);
    this.emit('alert', alert);
    return alert;
  }

  _recordHistory(entry) {
    const before = Math.max(0, Math.round(Number(entry.beforeTokens) || 0));
    const after =
      entry.afterTokens === null || entry.afterTokens === undefined
        ? null
        : Math.max(0, Math.round(Number(entry.afterTokens) || 0));
    const savedTokens = after !== null && before > 0 ? Math.max(0, before - after) : null;
    const savedRatio =
      savedTokens !== null && before > 0 ? Math.round((savedTokens / before) * 1000) / 10 : null;

    const record = {
      id: `h-${this._seq++}-${this.now()}`,
      conversationId: entry.conversationId,
      title: entry.title || '',
      projectName: entry.projectName || '',
      source: entry.source || 'manual',
      status: entry.status || 'completed',
      focus: String(entry.focus || '').slice(0, 300),
      startedAt: entry.startedAt || this.now(),
      finishedAt: entry.finishedAt || this.now(),
      beforeTokens: before,
      afterTokens: after,
      savedTokens,
      savedRatio,
      backoffLevel: entry.backoffLevel || 0,
    };
    if (record.source === 'detected') {
      const dupIdx = this.history.findIndex(
        (h) =>
          h.source === 'detected' &&
          String(h.conversationId || '').toLowerCase() === String(record.conversationId || '').toLowerCase() &&
          h.startedAt === record.startedAt
      );
      if (dupIdx >= 0) {
        return this.history[dupIdx];
      }
    }
    this.history.unshift(record);
    if (this.history.length > MAX_HISTORY_IN_MEMORY) {
      this.history.length = MAX_HISTORY_IN_MEMORY;
    }
    this.onHistoryChange(this.history);
    return record;
  }

  cleanupHistory({ removeAnomalies = true } = {}) {
    const before = this.history.length;
    this.history = dedupeHistory(this.history, { removeAnomalies });
    const removed = before - this.history.length;
    if (removed > 0) {
      this.onHistoryChange(this.history);
      this.emit('change', this.getSnapshot());
    }
    return { removed, history: this.history };
  }

  computeHistoryStats() {
    let totalSavedTokens = 0;
    let measuredCount = 0;
    let ratioSum = 0;
    for (const h of this.history) {
      if (h.savedTokens !== null && h.savedTokens !== undefined && h.beforeTokens > 0) {
        totalSavedTokens += Math.max(0, Number(h.savedTokens) || 0);
        measuredCount += 1;
        if (h.savedRatio !== null && h.savedRatio !== undefined) {
          ratioSum += Number(h.savedRatio) || 0;
        }
      }
    }
    return {
      totalCompactions: this.history.length,
      measuredCount,
      totalSavedTokens: Math.round(totalSavedTokens),
      avgSavedRatio: measuredCount > 0 ? Math.round((ratioSum / measuredCount) * 10) / 10 : 0,
    };
  }

  clearHistory() {
    this.history = [];
    this.onHistoryChange(this.history);
    this.emit('change', this.getSnapshot());
    return [];
  }

  _resolveCompactingWaiters(conversationId) {
    const waiters = this.compactingWaiters.get(conversationId);
    if (!waiters || waiters.size === 0) return;
    this.compactingWaiters.delete(conversationId);
    for (const done of waiters) {
      try {
        done();
      } catch {
        // ignore
      }
    }
  }

  waitForCompactingDone(conversationId, timeoutMs = this.config.hookWaitTimeoutMs) {
    const session = this.sessions.get(conversationId);
    if (!session || session.state !== SessionState.COMPACTING) {
      return Promise.resolve({ released: true, timedOut: false, state: session?.state || SessionState.IDLE });
    }
    const clampedMs = Math.max(100, Math.min(23_000, Number(timeoutMs) || this.config.hookWaitTimeoutMs));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.compactingWaiters.get(conversationId);
        if (set) {
          set.delete(onDone);
          if (set.size === 0) this.compactingWaiters.delete(conversationId);
        }
        const cur = this.sessions.get(conversationId);
        resolve({
          released: !timedOut,
          timedOut,
          state: cur?.state || SessionState.IDLE,
        });
      };
      const onDone = () => finish(false);
      let set = this.compactingWaiters.get(conversationId);
      if (!set) {
        set = new Set();
        this.compactingWaiters.set(conversationId, set);
      }
      set.add(onDone);
      const timer = setTimeout(() => finish(true), clampedMs);
      timer.unref?.();
    });
  }

  _evaluateThresholds(session) {
    const policy = this.getEffectivePolicy(session);
    const tokens = session.totalInputTokens;
    const soft = policy.softThreshold;
    const baseHard = policy.hardThreshold;
    const effectiveHard = session.effectiveHardThreshold || baseHard;

    // Reset hysteresis flags when tokens fall back below baseline
    if (session.compacted) {
      session.softWarned = false;
      session.hardAutoQueuedForRun = false;
      session.cacheAlertActive = false;
      return;
    }
    if (tokens < Math.round(soft * SOFT_RESET_RATIO)) {
      session.softWarned = false;
    }
    if (tokens < Math.round(baseHard * HARD_BACKOFF_RESET_RATIO)) {
      if (session.backoffLevel > 0 || session.backoffActive) {
        session.backoffLevel = 0;
        session.backoffActive = false;
        session.effectiveHardThreshold = baseHard;
      }
      session.hardAutoQueuedForRun = false;
    } else if (tokens < effectiveHard) {
      session.hardAutoQueuedForRun = false;
    }

    // Hard threshold auto-enqueue (respects per-session autoCompact override)
    if (tokens >= effectiveHard) {
      if (
        policy.autoCompact &&
        !session.hardAutoQueuedForRun &&
        session.state !== SessionState.COMPACTING &&
        !session.queue.some((item) => item.source === 'auto')
      ) {
        session.hardAutoQueuedForRun = true;
        this.enqueue(session.conversationId, {
          source: 'auto',
          focus: '',
          silent: true,
        });
        this._pushAlert(
          session,
          'hard-threshold',
          `上下文达 ${Math.round(tokens / 1000)}K（硬阈值 ${Math.round(effectiveHard / 1000)}K），已自动排队压缩`
        );
      }
      return;
    }

    // Soft threshold warning (once per crossing)
    if (tokens >= soft && !session.softWarned) {
      session.softWarned = true;
      this._pushAlert(
        session,
        'soft-threshold',
        `上下文达 ${Math.round(tokens / 1000)}K（软阈值 ${Math.round(soft / 1000)}K），建议排队压缩`
      );
    }
  }

  _computeCacheStatus(session, ts = this.now()) {
    if (session.compacted || session.cachedTokens <= 0 || session.lastRequestAt <= 0) {
      return {
        remainingSec: 0,
        status: session.compacted ? 'reset' : 'none',
        inWarnWindow: false,
      };
    }
    const elapsedSec = Math.max(0, (ts - session.lastRequestAt) / 1000);
    const remainingSec = Math.max(0, Math.ceil(this.config.cacheTtlSec - elapsedSec));
    const meetsSize = session.cachedTokens >= this.config.minCachedTokens;
    const inWarnWindow =
      session.state === SessionState.IDLE &&
      meetsSize &&
      remainingSec > 0 &&
      remainingSec <= this.config.cacheWarnAheadSec;
    const status = remainingSec <= 0 ? 'expired' : inWarnWindow ? 'warning' : 'warm';
    return { remainingSec, status, inWarnWindow };
  }

  _evaluateCacheWarning(session, ts = this.now()) {
    const cache = this._computeCacheStatus(session, ts);
    session.cacheAlertActive = cache.inWarnWindow;
    if (cache.inWarnWindow && !session.cacheWarned) {
      session.cacheWarned = true;
      const policy = this.getEffectivePolicy(session);
      const shouldAutoCompact =
        policy.autoCompact &&
        policy.cacheExpireAction === 'compact' &&
        !session.compacted &&
        session.state === SessionState.IDLE &&
        !session.queue.some((item) => item.source === 'cache' || item.source === 'auto');

      if (shouldAutoCompact) {
        this.enqueue(session.conversationId, {
          source: 'cache',
          focus: '',
          silent: true,
        });
        this._pushAlert(
          session,
          'cache-warn',
          `缓存 ${Math.round(session.cachedTokens / 1000)}K 将在 ${cache.remainingSec}s 后过期，已自动排队压缩`,
          { remainingSec: cache.remainingSec, cachedTokens: session.cachedTokens, autoQueued: true }
        );
        return true;
      }

      this._pushAlert(
        session,
        'cache-warn',
        `缓存 ${Math.round(session.cachedTokens / 1000)}K 将在 ${cache.remainingSec}s 后过期，可趁热立即压缩`,
        { remainingSec: cache.remainingSec, cachedTokens: session.cachedTokens }
      );
      return true;
    }
    if (!cache.inWarnWindow && cache.remainingSec > this.config.cacheWarnAheadSec) {
      session.cacheWarned = false;
    }
    return false;
  }

  _completeCompaction(session, { postTokens = null, status = 'completed' } = {}) {
    const active = session.activeCompaction;
    const ts = this.now();
    session.state = SessionState.IDLE;
    session.activeCompaction = null;
    session.lastCompactionAt = ts;
    session.lastActivityAt = ts;
    session.updatedAt = ts;

    if (postTokens !== null && postTokens !== undefined) {
      session.totalInputTokens = Math.max(0, Math.round(postTokens));
    }

    const beforeTokens = active ? active.beforeTokens : session.totalInputTokens;
    const measuredAfter =
      postTokens !== null && postTokens !== undefined
        ? Math.max(0, Math.round(postTokens))
        : null;

    if (status === 'timeout') {
      this._recordHistory({
        conversationId: session.conversationId,
        title: session.title,
        projectName: session.projectName,
        source: active?.source || 'manual',
        status: 'timeout',
        focus: active?.focus || '',
        startedAt: active?.startedAt || ts,
        finishedAt: ts,
        beforeTokens,
        afterTokens: measuredAfter,
        backoffLevel: session.backoffLevel,
      });
      this._pushAlert(session, 'compacting-timeout', '压缩等待超时，已自动解锁会话状态');
      this._resolveCompactingWaiters(session.conversationId);
      return;
    }

    // If we already know the post-compaction token level, run anti-loop check immediately.
    // Otherwise defer final backoff check to the next transcript usage update.
    if (measuredAfter !== null && measuredAfter > 0) {
      session.awaitingPostCompactCheck = false;
      this._finalizePostCompactCheck(session, active, measuredAfter, ts);
    } else {
      session.awaitingPostCompactCheck = {
        startedAt: active?.startedAt || ts,
        finishedAt: ts,
        source: active?.source || 'manual',
        focus: active?.focus || '',
        beforeTokens,
      };
    }

    this._resolveCompactingWaiters(session.conversationId);
  }

  _finalizePostCompactCheck(session, meta, afterTokens, ts = this.now()) {
    const beforeTokens = meta?.beforeTokens ?? session.totalInputTokens;
    const policy = this.getEffectivePolicy(session);
    const effectiveHard = session.effectiveHardThreshold || policy.hardThreshold;

    if (afterTokens >= effectiveHard) {
      session.backoffLevel += 1;
      session.backoffActive = true;
      session.effectiveHardThreshold = Math.round(effectiveHard * this.config.backoffRatio);
      session.hardAutoQueuedForRun = true;
      this._recordHistory({
        conversationId: session.conversationId,
        title: session.title,
        projectName: session.projectName,
        source: meta?.source || 'auto',
        status: 'backoff',
        focus: meta?.focus || '',
        startedAt: meta?.startedAt || ts,
        finishedAt: ts,
        beforeTokens,
        afterTokens,
        backoffLevel: session.backoffLevel,
      });
      this._pushAlert(
        session,
        'backoff',
        `压缩后仍达 ${Math.round(afterTokens / 1000)}K，硬阈值已临时上浮至 ${Math.round(session.effectiveHardThreshold / 1000)}K（熔断 #${session.backoffLevel}）`
      );
      return;
    }

    // Success drop below threshold -> clear backoff if below baseline reset ratio
    if (afterTokens < Math.round(policy.hardThreshold * HARD_BACKOFF_RESET_RATIO)) {
      session.backoffLevel = 0;
      session.backoffActive = false;
      session.effectiveHardThreshold = policy.hardThreshold;
      session.hardAutoQueuedForRun = false;
    }
    if (afterTokens < Math.round(policy.softThreshold * SOFT_RESET_RATIO)) {
      session.softWarned = false;
    }

    this._recordHistory({
      conversationId: session.conversationId,
      title: session.title,
      projectName: session.projectName,
      source: meta?.source || 'manual',
      status: 'completed',
      focus: meta?.focus || '',
      startedAt: meta?.startedAt || ts,
      finishedAt: ts,
      beforeTokens,
      afterTokens,
      backoffLevel: session.backoffLevel,
    });
  }

  _dequeueAndStartCompaction(session) {
    const task = session.queue.shift();
    if (!task) return null;
    const ts = this.now();
    const command = buildCompactCommand(task.focus);
    session.state = SessionState.COMPACTING;
    session.lastActivityAt = ts;
    session.updatedAt = ts;
    session.lastCompactionFocus = task.focus;
    session.lastCompactCommand = command;
    session.activeCompaction = {
      id: task.id,
      source: task.source,
      focus: task.focus,
      command,
      startedAt: ts,
      beforeTokens: session.totalInputTokens,
      startCheckpointStep: session.lastCheckpointStep,
    };
    if (task.source === 'auto') {
      session.hardAutoQueuedForRun = true;
    }
    return { task, command };
  }

  /**
   * Marks the queued task as actively COMPACTING after native LS RPC / agentapi dispatch succeeds.
   */
  markCompactingStarted(conversationId, taskId) {
    const session = this.sessions.get(conversationId);
    if (!session || !session.queue.length) return null;
    const idx = taskId ? session.queue.findIndex((q) => q.id === taskId) : 0;
    if (idx < 0) return null;
    const [task] = session.queue.splice(idx, 1);
    const ts = this.now();
    session.state = SessionState.COMPACTING;
    session.lastActivityAt = ts;
    session.updatedAt = ts;
    session.lastCompactionFocus = task.focus;
    session.lastCompactCommand = task.command;
    session.activeCompaction = {
      id: task.id,
      source: task.source,
      focus: task.focus,
      command: task.command,
      startedAt: ts,
      beforeTokens: session.totalInputTokens,
      startCheckpointStep: session.lastCheckpointStep,
    };
    if (task.source === 'auto') {
      session.hardAutoQueuedForRun = true;
    }
    this.emit('change', this.getSnapshot());
    return task;
  }

  /**
   * Enqueues a compaction task in the conversation's FIFO queue.
   * When `immediateIfIdle` is true and session is IDLE, marks ready for immediate dispatch
   * (returning `compactCommand` so callers/UI can inject or copy it).
   */
  enqueue(conversationId, { source = 'manual', focus = '', silent = false } = {}) {
    const session = this._getOrCreateSession(conversationId);
    if (!session) return { ok: false, error: 'Missing conversationId' };
    const cleanFocus = String(focus || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const task = {
      id: `q-${this._seq++}`,
      source: ['manual', 'auto', 'cache', 'skill'].includes(source) ? source : 'manual',
      focus: cleanFocus,
      command: buildCompactCommand(cleanFocus),
      enqueuedAt: this.now(),
    };
    session.queue.push(task);
    session.lastCompactCommand = task.command;
    session.updatedAt = this.now();

    if (!silent) {
      this.emit('change', this.getSnapshot());
    }
    return {
      ok: true,
      task,
      immediate: session.state === SessionState.IDLE,
      state: session.state,
      queueLength: session.queue.length,
    };
  }

  cancelTask(conversationId, taskId) {
    const session = this.sessions.get(conversationId);
    if (!session) return { ok: false, error: 'Session not found' };
    const idx = taskId ? session.queue.findIndex((item) => item.id === taskId) : session.queue.length - 1;
    if (idx < 0) return { ok: false, error: 'Task not found' };
    const [removed] = session.queue.splice(idx, 1);
    if (removed?.source === 'auto') {
      session.hardAutoQueuedForRun = false;
    }
    session.updatedAt = this.now();
    this.emit('change', this.getSnapshot());
    return { ok: true, removed, queueLength: session.queue.length };
  }

  resetSession(conversationId) {
    const session = this.sessions.get(conversationId);
    if (!session) return { ok: false, error: 'Session not found' };
    const ts = this.now();
    const wasCompacting = session.state === SessionState.COMPACTING;
    const beforeTokens = session.activeCompaction?.beforeTokens ?? session.totalInputTokens;
    session.state = SessionState.IDLE;
    session.activeCompaction = null;
    session.awaitingPostCompactCheck = false;
    session.backoffLevel = 0;
    session.backoffActive = false;
    session.effectiveHardThreshold = this.config.hardThreshold;
    session.hardAutoQueuedForRun = false;
    session.softWarned = false;
    session.cacheWarned = false;
    session.updatedAt = ts;
    session.lastActivityAt = ts;
    if (wasCompacting) {
      this._recordHistory({
        conversationId: session.conversationId,
        title: session.title,
        source: 'manual',
        status: 'reset',
        focus: '',
        startedAt: ts,
        finishedAt: ts,
        beforeTokens,
        afterTokens: session.totalInputTokens,
        backoffLevel: 0,
      });
    }
    this._resolveCompactingWaiters(conversationId);
    this.emit('change', this.getSnapshot());
    return { ok: true, state: session.state };
  }

  /**
   * Handles Antigravity `PreInvocation` hook callback.
   * Returns `{ action: 'proceed'|'inject', command?, waitTimedOut?, state }`.
   */
  handlePreInvocation(payload = {}) {
    const conversationId = String(payload.conversationId || '').trim();
    if (!conversationId) return { action: 'proceed', state: SessionState.IDLE };

    const session = this._getOrCreateSession(conversationId, {
      model: payload.modelName || '',
      transcriptPath: payload.transcriptPath || '',
      product: this._inferProduct(payload.transcriptPath),
    });
    const ts = this.now();
    const invNum = Number(payload.invocationNum);
    const isTurnStart = !Number.isFinite(invNum) || invNum === 0;

    session.lastActivityAt = ts;
    session.updatedAt = ts;
    session.cacheWarned = false;
    session.cacheAlertActive = false;

    if (session.state === SessionState.COMPACTING) {
      return { action: 'wait', state: SessionState.COMPACTING, waitTimeoutMs: this.config.hookWaitTimeoutMs };
    }

    // If a compaction task is already waiting and a new turn is starting from IDLE,
    // dispatch it via Hook inject only in explicit `hook` mode (native modes use LS RPC / agentapi).
    if (
      isTurnStart &&
      session.state === SessionState.IDLE &&
      session.queue.length > 0 &&
      !usesNativeDispatch(this.config) &&
      this.config.autoInjectCompact &&
      this.config.injectMode === 'userMessage'
    ) {
      const started = this._dequeueAndStartCompaction(session);
      this.emit('change', this.getSnapshot());
      if (started) {
        return {
          action: 'inject',
          command: started.command,
          task: started.task,
          state: session.state,
        };
      }
    }

    session.state = SessionState.BUSY;
    this.emit('change', this.getSnapshot());
    return { action: 'proceed', state: session.state };
  }

  /**
   * Handles Antigravity `PostInvocation` hook callback.
   * Only dequeues when the turn is actually concluding (no pending tool calls) or forced.
   */
  handlePostInvocation(payload = {}) {
    const conversationId = String(payload.conversationId || '').trim();
    if (!conversationId) return { action: 'proceed', state: SessionState.IDLE };

    const session = this._getOrCreateSession(conversationId, {
      model: payload.modelName || '',
      transcriptPath: payload.transcriptPath || '',
      product: this._inferProduct(payload.transcriptPath),
    });
    const ts = this.now();
    session.lastActivityAt = ts;
    session.lastRequestAt = ts;
    session.updatedAt = ts;

    if (session.state === SessionState.COMPACTING) {
      this._completeCompaction(session, { postTokens: null, status: 'completed' });
      this.emit('change', this.getSnapshot());
      return { action: 'proceed', state: session.state };
    }

    // If the planner step explicitly had tool calls, keep BUSY until the turn ends.
    if (session.lastPlannerHasToolCalls === true && !payload.turnEnding) {
      this.emit('change', this.getSnapshot());
      return { action: 'proceed', state: session.state };
    }

    if (session.queue.length > 0 && payload.turnEnding !== false) {
      if (usesNativeDispatch(this.config)) {
        // Native LS RPC / agentapi dispatcher handles queued compaction after turn ends.
      } else if (this.config.autoInjectCompact && this.config.injectMode === 'userMessage') {
        const started = this._dequeueAndStartCompaction(session);
        this.emit('change', this.getSnapshot());
        if (started) {
          return {
            action: 'inject',
            command: started.command,
            task: started.task,
            state: session.state,
          };
        }
      } else {
        const nextTask = session.queue[0];
        this._pushAlert(
          session,
          'compact-ready',
          `回合已结束，请执行：${nextTask.command}`,
          { command: nextTask.command }
        );
      }
    }

    session.state = SessionState.IDLE;
    this._evaluateCacheWarning(session, ts);
    this.emit('change', this.getSnapshot());
    return { action: 'proceed', state: session.state };
  }

  /**
   * Handles Antigravity `Stop` hook callback.
   */
  handleStop(payload = {}) {
    const conversationId = String(payload.conversationId || '').trim();
    if (!conversationId) return { action: 'proceed', state: SessionState.IDLE };

    const session = this._getOrCreateSession(conversationId, {
      model: payload.modelName || '',
      transcriptPath: payload.transcriptPath || '',
      product: this._inferProduct(payload.transcriptPath),
    });
    const ts = this.now();
    session.lastActivityAt = ts;
    session.lastRequestAt = ts;
    session.updatedAt = ts;

    if (session.state === SessionState.COMPACTING) {
      this._completeCompaction(session, { postTokens: null, status: 'completed' });
      this.emit('change', this.getSnapshot());
      return { action: 'proceed', state: session.state };
    }

    session.state = SessionState.IDLE;

    // Notify loudly only when manual/notify fallback is active (native modes dispatch automatically).
    if (session.queue.length > 0 && !usesNativeDispatch(this.config)) {
      const nextTask = session.queue[0];
      this._pushAlert(
        session,
        'compact-ready',
        `回合结束，待执行压缩：${nextTask.command}`,
        { command: nextTask.command }
      );
    }

    this._evaluateCacheWarning(session, ts);
    this.emit('change', this.getSnapshot());
    return { action: 'proceed', state: session.state };
  }

  /**
   * Applies parsed transcript updates from `SessionTranscriptWatcher`.
   * Dual-channel: works cleanly even if Hooks aren't firing on a particular host build.
   */
  ingestTranscriptUpdate(conversationId, snapshot, meta = {}) {
    if (!conversationId || !snapshot) return null;
    const session = this._getOrCreateSession(conversationId, {
      product: meta.product || 'desktop',
      title: snapshot.title || meta.title || '',
      transcriptPath: meta.transcriptPath || '',
      model: snapshot.usage?.model || '',
    });

    const ts = this.now();
    let changed = false;

    if (snapshot.title && session.titleSource !== 'host' && snapshot.title !== session.title) {
      session.title = snapshot.title;
      session.titleSource = 'transcript';
      changed = true;
    }
    if (snapshot.lastPlannerHasToolCalls !== null && snapshot.lastPlannerHasToolCalls !== undefined) {
      session.lastPlannerHasToolCalls = snapshot.lastPlannerHasToolCalls;
    }

    const cp = snapshot.checkpoint;
    if (cp && cp.stepIndex > session.lastCheckpointStep) {
      const isFirstSight = meta.isInitialSeed || meta.isFirstSight || session.lastStepIndex < 0;
      session.lastCheckpointStep = cp.stepIndex;
      if (session.state === SessionState.COMPACTING && !session.isSubagent) {
        this._completeCompaction(session, {
          postTokens: snapshot.usage?.totalInputTokens ?? null,
          status: 'completed',
        });
        changed = true;
      } else if (!isFirstSight && !session.isSubagent) {
        // Record manual / host-triggered CHECKPOINT compaction in audit history
        const beforeTokens =
          cp.usage?.totalInputTokens || session.totalInputTokens || 0;
        if (beforeTokens > 0) {
          session.awaitingPostCompactCheck = {
            startedAt: cp.timestampMs || ts,
            finishedAt: ts,
            source: 'detected',
            focus: '',
            beforeTokens,
          };
          changed = true;
        }
      }
    }

    if (snapshot.isPostCheckpoint === true) {
      if (!session.compacted) {
        session.compacted = true;
        session.preCompactTokens =
          snapshot.checkpoint?.usage?.totalInputTokens ||
          snapshot.usage?.totalInputTokens ||
          session.totalInputTokens ||
          0;
        session.softWarned = false;
        session.hardAutoQueuedForRun = false;
        session.cacheAlertActive = false;
        session.cacheWarned = false;
        changed = true;
      }
    } else if (snapshot.usage && snapshot.usage.type !== 'CHECKPOINT' && session.compacted) {
      session.compacted = false;
      changed = true;
    }

    const usage = snapshot.usage;
    if (usage) {
      const isNewStep = usage.stepIndex >= 0 && usage.stepIndex > session.lastStepIndex;
      const isNewTokens =
        usage.totalInputTokens !== session.totalInputTokens ||
        usage.cachedTokens !== session.cachedTokens ||
        usage.outputTokens !== session.outputTokens;
      const reqTs = usage.timestampMs || snapshot.lastTimestampMs || 0;

      if (usage.model && usage.model !== session.model) {
        session.model = usage.model;
        changed = true;
      }

      if (isNewStep || isNewTokens || (reqTs > 0 && reqTs !== session.lastRequestAt)) {
        if (session.compacted && usage.type === 'CHECKPOINT') {
          session.preCompactTokens = usage.totalInputTokens;
          if (usage.stepIndex >= 0) {
            session.lastStepIndex = Math.max(session.lastStepIndex, usage.stepIndex);
          }
          if (reqTs > session.lastRequestAt) {
            session.lastRequestAt = reqTs;
          }
          session.updatedAt = ts;
          changed = true;
        } else {
          session.totalInputTokens = usage.totalInputTokens;
          session.uncachedInputTokens = usage.uncachedInputTokens;
          session.cachedTokens = usage.cachedTokens;
          session.outputTokens = usage.outputTokens;
          if (usage.stepIndex >= 0) {
            session.lastStepIndex = Math.max(session.lastStepIndex, usage.stepIndex);
          }
          if (reqTs > session.lastRequestAt) {
            session.lastRequestAt = reqTs;
            session.cacheWarned = false;
          }
          session.updatedAt = ts;
          changed = true;

          // If awaiting post-compaction token confirmation, finalize anti-loop check now
          // Wait for a step AFTER the checkpoint itself so we measure true post-compaction tokens
          if (session.awaitingPostCompactCheck && usage.type !== 'CHECKPOINT') {
            const pending = session.awaitingPostCompactCheck;
            session.awaitingPostCompactCheck = false;
            this._finalizePostCompactCheck(session, pending, usage.totalInputTokens, ts);
          }

          // Only evaluate automatic thresholds on fresh / active updates of main conversations
          if (!meta.isInitialSeed && !meta.isFirstSight && !session.compacted && !session.isSubagent) {
            this._evaluateThresholds(session);
          }
        }
      }
    } else if (snapshot.lastTimestampMs > session.lastRequestAt) {
      session.lastRequestAt = snapshot.lastTimestampMs;
      changed = true;
    }

    if (changed) {
      if (!session.isSubagent) {
        this._evaluateCacheWarning(session, ts);
      }
      this.emit('change', this.getSnapshot());
    }
    return this._serializeSession(session, ts);
  }

  /**
   * Applies authoritative conversation metadata (title & project classification)
   * from Antigravity's ConversationService. Accepts either a string title or
   * `{ title, projectId, projectName }` per conversation ID.
   *
   * @param {Map<string, string|object>|Record<string, string|object>} metaMap
   * @returns {number} Number of sessions whose title or project changed
   */
  applyHostMetadata(metaMap) {
    if (!metaMap) return 0;
    const lookup = new Map();
    const entries = metaMap instanceof Map ? metaMap.entries() : Object.entries(metaMap);
    for (const [id, rawVal] of entries) {
      const cleanId = String(id || '').trim().toLowerCase();
      if (!cleanId) continue;
      if (typeof rawVal === 'string') {
        const cleanTitle = rawVal.trim().slice(0, 120);
        if (cleanTitle) lookup.set(cleanId, { title: cleanTitle, projectId: '', projectName: '' });
      } else if (rawVal && typeof rawVal === 'object') {
        const cleanTitle = String(rawVal.title || '').trim().slice(0, 120);
        const cleanProjId = String(rawVal.projectId || '').trim().slice(0, 100);
        const cleanProjName = String(rawVal.projectName || '').trim().slice(0, 80);
        if (cleanTitle || cleanProjId || cleanProjName) {
          lookup.set(cleanId, {
            title: cleanTitle,
            projectId: cleanProjId,
            projectName: cleanProjName,
          });
        }
      }
    }
    if (lookup.size === 0) return 0;

    let updatedSessions = 0;
    for (const session of this.sessions.values()) {
      const info = lookup.get(session.conversationId.toLowerCase());
      if (!info) continue;
      let changed = false;
      if (info.title && (session.title !== info.title || session.titleSource !== 'host')) {
        if (session.title !== info.title) changed = true;
        session.title = info.title;
        session.titleSource = 'host';
      }
      if (info.projectId && session.projectId !== info.projectId) {
        session.projectId = info.projectId;
        changed = true;
      }
      if (info.projectName && session.projectName !== info.projectName) {
        session.projectName = info.projectName;
        changed = true;
      }
      if (changed) updatedSessions += 1;
    }

    let updatedHistory = false;
    for (const item of this.history) {
      const info = lookup.get(String(item?.conversationId || '').toLowerCase());
      if (!info) continue;
      if (info.title) {
        const clipped = info.title.slice(0, 80);
        if (item.title !== clipped) {
          item.title = clipped;
          updatedHistory = true;
        }
      }
      if (info.projectName) {
        const clippedProj = info.projectName.slice(0, 80);
        if (item.projectName !== clippedProj) {
          item.projectName = clippedProj;
          updatedHistory = true;
        }
      }
    }

    if (updatedHistory) {
      this.onHistoryChange(this.history);
    }
    if (updatedSessions > 0 || updatedHistory) {
      this.emit('change', this.getSnapshot());
    }
    return updatedSessions;
  }

  /**
   * Marks a session as a child/subagent conversation so it is excluded from
   * visible session lists, alerts, auto-queueing, and detected history rows.
   */
  markSubagent(conversationId, isSubagent = true) {
    const session = this.sessions.get(String(conversationId || '').trim());
    if (!session) return false;
    const next = Boolean(isSubagent);
    if (session.isSubagent === next) return false;
    session.isSubagent = next;
    if (next) {
      session.queue = [];
      session.cacheAlertActive = false;
      session.awaitingPostCompactCheck = false;
    }
    this.emit('change', this.getSnapshot());
    return true;
  }

  /**
   * Backward-compatible alias for applying host conversation titles.
   */
  applyHostTitles(titleMap) {
    return this.applyHostMetadata(titleMap);
  }

  /**
   * 1-second watchdog tick: updates cache TTL warnings & unlocks timed-out COMPACTING sessions.
   */
  tick() {
    const ts = this.now();
    let changed = false;

    for (const session of this.sessions.values()) {
      if (session.isSubagent) continue;
      // Safety unlock for stuck COMPACTING sessions
      if (session.state === SessionState.COMPACTING && session.activeCompaction) {
        const elapsedMs = ts - session.activeCompaction.startedAt;
        if (elapsedMs >= this.config.compactingTimeoutSec * 1000) {
          this._completeCompaction(session, { postTokens: null, status: 'timeout' });
          changed = true;
        }
      }

      const prevAlert = session.cacheAlertActive;
      const fired = this._evaluateCacheWarning(session, ts);
      if (fired || prevAlert !== session.cacheAlertActive) {
        changed = true;
      }
    }

    if (changed) {
      this.emit('change', this.getSnapshot());
    }
    return changed;
  }

  _inferProduct(transcriptPath) {
    const p = String(transcriptPath || '').toLowerCase();
    if (p.includes('antigravity-cli')) return 'cli';
    if (p.includes('antigravity-ide')) return 'ide';
    return 'desktop';
  }

  _serializeSession(session, ts = this.now()) {
    const cache = this._computeCacheStatus(session, ts);
    const policy = this.getEffectivePolicy(session);
    const effectiveHard = session.effectiveHardThreshold || policy.hardThreshold;
    const isCompacted = Boolean(session.compacted);
    const pct =
      !isCompacted && effectiveHard > 0
        ? Math.min(100, Math.round((session.totalInputTokens / effectiveHard) * 1000) / 10)
        : 0;
    const softPct =
      effectiveHard > 0 ? Math.min(100, Math.round((policy.softThreshold / effectiveHard) * 1000) / 10) : 80;
    const level = isCompacted
      ? 'ok'
      : session.totalInputTokens >= effectiveHard
        ? 'hard'
        : session.totalInputTokens >= policy.softThreshold
          ? 'soft'
          : 'ok';

    return {
      conversationId: session.conversationId,
      shortId: session.conversationId.slice(0, 8),
      product: session.product,
      title: session.title,
      projectId: session.projectId || '',
      projectName: session.projectName || '',
      model: session.model,
      state: session.state,
      compacted: isCompacted,
      preCompactTokens: session.preCompactTokens || 0,
      totalInputTokens: session.totalInputTokens,
      uncachedInputTokens: session.uncachedInputTokens,
      cachedTokens: session.cachedTokens,
      outputTokens: session.outputTokens,
      softThreshold: policy.softThreshold,
      hardThreshold: policy.hardThreshold,
      effectiveHardThreshold: effectiveHard,
      autoCompact: policy.autoCompact,
      cacheExpireAction: policy.cacheExpireAction,
      hasOverride: Boolean(policy.override),
      override: policy.override,
      usagePct: pct,
      softTickPct: softPct,
      thresholdLevel: level,
      backoffLevel: session.backoffLevel,
      backoffActive: session.backoffActive,
      cacheRemainingSec: cache.remainingSec,
      cacheStatus: cache.status,
      cacheAlertActive: cache.inWarnWindow,
      queue: session.queue.map((q) => ({ ...q })),
      lastCompactCommand: session.queue[0]?.command || session.lastCompactCommand || '/compact',
      lastDispatch: session.lastDispatch ? { ...session.lastDispatch } : null,
      lastRequestAt: session.lastRequestAt,
      lastActivityAt: session.lastActivityAt,
      compactingSince: session.activeCompaction?.startedAt || 0,
      updatedAt: session.updatedAt,
    };
  }

  getSnapshot() {
    const ts = this.now();
    const sessions = [...this.sessions.values()]
      .filter((s) => !s.isSubagent)
      .map((s) => this._serializeSession(s, ts))
      .sort((a, b) => {
        // Priority: COMPACTING > cache alert > hard > soft > queued > most recent
        const rank = (s) => {
          if (s.state === SessionState.COMPACTING) return 5;
          if (s.cacheAlertActive) return 4;
          if (s.thresholdLevel === 'hard') return 3;
          if (s.queue.length > 0) return 2;
          if (s.thresholdLevel === 'soft') return 1;
          return 0;
        };
        const dr = rank(b) - rank(a);
        if (dr !== 0) return dr;
        return (b.lastRequestAt || b.updatedAt) - (a.lastRequestAt || a.updatedAt);
      });

    return {
      ok: true,
      serverTime: ts,
      config: this.getConfig(),
      sessions,
      history: this.history.slice(0, 100),
      historyStats: this.computeHistoryStats(),
      alerts: this.alerts.slice(0, 20),
    };
  }

  /**
   * Resolves a target session by explicit ID, prefix, or most recently active session.
   */
  resolveConversationId(rawId = '') {
    const id = String(rawId || '').trim();
    if (id) {
      if (this.sessions.has(id)) return id;
      for (const key of this.sessions.keys()) {
        if (key.startsWith(id)) return key;
      }
      return id;
    }
    const snap = this.getSnapshot();
    return snap.sessions[0]?.conversationId || '';
  }
}
