import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionQueueManager, SessionState } from '../sidecars/panel/lib/queue-manager.mjs';

function makeManager(overrides = {}) {
  let clock = 1_700_000_000_000;
  const alerts = [];
  const history = [];
  const manager = new SessionQueueManager({
    config: {
      softThreshold: 180000,
      hardThreshold: 220000,
      backoffRatio: 1.15,
      cacheTtlSec: 300,
      cacheWarnAheadSec: 60,
      minCachedTokens: 50000,
      compactingTimeoutSec: 90,
      hookWaitTimeoutMs: 20000,
      autoInjectCompact: true,
      injectMode: 'userMessage',
      dispatchMode: 'hook',
      ...overrides,
    },
    now: () => clock,
    onAlert: (a) => alerts.push(a),
    onHistoryChange: (h) => {
      history.length = 0;
      history.push(...h);
    },
  });
  return {
    manager,
    alerts,
    history,
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

test('soft threshold warns once per crossing and resets only after falling below hysteresis', () => {
  const { manager, alerts } = makeManager();
  const id = 'conv-soft';

  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 185000, uncachedInputTokens: 10000, cachedTokens: 175000, stepIndex: 1 },
  });
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 195000, uncachedInputTokens: 10000, cachedTokens: 185000, stepIndex: 2 },
  });
  assert.equal(alerts.filter((a) => a.type === 'soft-threshold').length, 1);

  // Still above 180k*0.9 = 162k -> stays suppressed
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 170000, uncachedInputTokens: 10000, cachedTokens: 160000, stepIndex: 3 },
  });
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 186000, uncachedInputTokens: 10000, cachedTokens: 176000, stepIndex: 4 },
  });
  assert.equal(alerts.filter((a) => a.type === 'soft-threshold').length, 1);

  // Drops below 162k -> rearms
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 150000, uncachedInputTokens: 10000, cachedTokens: 140000, stepIndex: 5 },
  });
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 188000, uncachedInputTokens: 10000, cachedTokens: 178000, stepIndex: 6 },
  });
  assert.equal(alerts.filter((a) => a.type === 'soft-threshold').length, 2);
});

test('hard threshold auto-enqueues and anti-loop backoff raises threshold by 15% when post-compact tokens remain high', () => {
  const { manager, alerts, history } = makeManager();
  const id = 'conv-hard';

  // Trigger hard threshold
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 225000, uncachedInputTokens: 5000, cachedTokens: 220000, stepIndex: 1 },
  });
  const s1 = manager.getSnapshot().sessions[0];
  assert.equal(s1.queue.length, 1);
  assert.equal(s1.queue[0].source, 'auto');
  assert.equal(alerts.filter((a) => a.type === 'hard-threshold').length, 1);

  // Turn ends -> hook injects /compact and enters COMPACTING
  const post = manager.handlePostInvocation({ conversationId: id, turnEnding: true });
  assert.equal(post.action, 'inject');
  assert.equal(post.command, '/compact');
  assert.equal(manager.getSnapshot().sessions[0].state, SessionState.COMPACTING);

  // Compaction finishes but context is STILL 224K -> backoff triggered (+15% = 253K)
  manager.handlePostInvocation({ conversationId: id });
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 224000, uncachedInputTokens: 4000, cachedTokens: 220000, stepIndex: 2 },
  });
  const s2 = manager.getSnapshot().sessions[0];
  assert.equal(s2.state, SessionState.IDLE);
  assert.equal(s2.backoffActive, true);
  assert.equal(s2.backoffLevel, 1);
  assert.equal(s2.effectiveHardThreshold, Math.round(220000 * 1.15));
  assert.equal(s2.queue.length, 0); // NO infinite re-enqueue!
  assert.equal(history[0].status, 'backoff');

  // Drop below baseline reset ratio -> backoff clears
  manager.ingestTranscriptUpdate(id, {
    usage: { totalInputTokens: 100000, uncachedInputTokens: 4000, cachedTokens: 96000, stepIndex: 3 },
  });
  const s3 = manager.getSnapshot().sessions[0];
  assert.equal(s3.backoffActive, false);
  assert.equal(s3.backoffLevel, 0);
  assert.equal(s3.effectiveHardThreshold, 220000);
});

test('cache warning fires only when IDLE, cachedTokens >= threshold, and remaining <= warnAhead', () => {
  const { manager, alerts, advance, now } = makeManager();
  const id = 'conv-cache';

  // Enough cache, fresh timestamp
  manager.ingestTranscriptUpdate(id, {
    usage: {
      totalInputTokens: 90000,
      uncachedInputTokens: 5000,
      cachedTokens: 85000,
      timestampMs: now(),
      stepIndex: 1,
    },
  });
  assert.equal(alerts.filter((a) => a.type === 'cache-warn').length, 0);

  // Move to 250s elapsed (50s remaining <= 60s), while BUSY -> should NOT warn
  manager.handlePreInvocation({ conversationId: id, invocationNum: 0 });
  advance(250_000);
  manager.tick();
  assert.equal(alerts.filter((a) => a.type === 'cache-warn').length, 0);

  // Turn ends -> IDLE -> fires once
  manager.handleStop({ conversationId: id });
  // wait: handleStop refreshes lastRequestAt; set older timestamp via tick test
  manager.ingestTranscriptUpdate(id, {
    usage: {
      totalInputTokens: 92000,
      uncachedInputTokens: 5000,
      cachedTokens: 87000,
      timestampMs: now() - 250_000,
      stepIndex: 2,
    },
  });
  // Reset lastRequestAt directly through a fresh session test:
  const m2 = makeManager();
  m2.manager.ingestTranscriptUpdate('c2', {
    usage: {
      totalInputTokens: 90000,
      uncachedInputTokens: 5000,
      cachedTokens: 85000,
      timestampMs: m2.now(),
      stepIndex: 1,
    },
  });
  m2.advance(255_000);
  m2.manager.tick();
  assert.equal(m2.alerts.filter((a) => a.type === 'cache-warn').length, 1);
  m2.advance(5_000);
  m2.manager.tick();
  assert.equal(m2.alerts.filter((a) => a.type === 'cache-warn').length, 1);
});

test('FIFO queue respects order and compacting watchdog auto-unlocks after timeout', async () => {
  const { manager, alerts, history, advance } = makeManager({ compactingTimeoutSec: 60 });
  const id = 'conv-fifo';

  manager.enqueue(id, { source: 'manual', focus: 'first focus' });
  manager.enqueue(id, { source: 'manual', focus: 'second focus' });

  const first = manager.handlePostInvocation({ conversationId: id, turnEnding: true });
  assert.equal(first.action, 'inject');
  assert.equal(first.command, '/compact first focus');
  assert.equal(manager.getSnapshot().sessions[0].state, SessionState.COMPACTING);

  // Waiter should unblock when watchdog times out
  const waitPromise = manager.waitForCompactingDone(id, 5000);
  advance(61_000);
  manager.tick();
  const waitRes = await waitPromise;
  assert.equal(waitRes.released, true);
  assert.equal(manager.getSnapshot().sessions[0].state, SessionState.IDLE);
  assert.equal(history[0].status, 'timeout');
  assert.equal(alerts.some((a) => a.type === 'compacting-timeout'), true);

  // Next queued task is preserved in FIFO order
  const second = manager.handlePostInvocation({ conversationId: id, turnEnding: true });
  assert.equal(second.command, '/compact second focus');
});

test('detected manual CHECKPOINT records before/after tokens in audit history', () => {
  const { manager, history } = makeManager();
  const id = 'conv-manual-cp';

  manager.ingestTranscriptUpdate(
    id,
    {
      usage: { totalInputTokens: 200000, uncachedInputTokens: 5000, cachedTokens: 195000, stepIndex: 10 },
    },
    { isInitialSeed: true }
  );

  // Manual /compact creates a CHECKPOINT line (usage on checkpoint is pre-compact summary input)
  manager.ingestTranscriptUpdate(
    id,
    {
      isPostCheckpoint: true,
      checkpoint: {
        stepIndex: 11,
        timestampMs: 1_700_000_010_000,
        usage: { totalInputTokens: 210000, type: 'CHECKPOINT' },
      },
      usage: { totalInputTokens: 210000, uncachedInputTokens: 4000, cachedTokens: 206000, stepIndex: 11, type: 'CHECKPOINT' },
    },
    { isInitialSeed: false }
  );
  assert.equal(history.length, 0);
  const midSnap = manager.getSnapshot().sessions[0];
  assert.equal(midSnap.compacted, true);
  assert.equal(midSnap.thresholdLevel, 'ok');
  assert.equal(midSnap.usagePct, 0);
  assert.equal(midSnap.preCompactTokens, 210000);

  // Next PLANNER_RESPONSE carries true post-compaction token count
  manager.ingestTranscriptUpdate(
    id,
    {
      isPostCheckpoint: false,
      usage: { totalInputTokens: 52500, uncachedInputTokens: 2500, cachedTokens: 50000, stepIndex: 12, type: 'PLANNER_RESPONSE' },
    },
    { isInitialSeed: false }
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].source, 'detected');
  assert.equal(history[0].beforeTokens, 210000);
  assert.equal(history[0].afterTokens, 52500);
  assert.equal(history[0].savedRatio, 75);
  assert.equal(manager.getSnapshot().sessions[0].compacted, false);
});

test('cacheExpireAction=compact auto-enqueues once in warn window and ignores already expired cache', () => {
  const m = makeManager({ cacheTtlSec: 300, cacheWarnAheadSec: 45, cacheExpireAction: 'compact' });
  m.manager.ingestTranscriptUpdate('c-auto', {
    usage: {
      totalInputTokens: 110000,
      uncachedInputTokens: 5000,
      cachedTokens: 105000,
      timestampMs: m.now(),
      stepIndex: 1,
    },
  });

  // Still 240s elapsed (60s left > 45s) -> nothing yet
  m.advance(240_000);
  m.manager.tick();
  assert.equal(m.manager.getSnapshot().sessions[0].queue.length, 0);

  // Enter warn window (260s elapsed, 40s left <= 45s) -> auto-enqueues once with source='cache'
  m.advance(20_000);
  m.manager.tick();
  let s = m.manager.getSnapshot().sessions[0];
  assert.equal(s.queue.length, 1);
  assert.equal(s.queue[0].source, 'cache');
  assert.equal(m.alerts.filter((a) => a.type === 'cache-warn' && a.autoQueued).length, 1);

  // User cancels -> must NOT re-enqueue on subsequent ticks in the same idle cycle
  m.manager.cancelTask('c-auto', s.queue[0].id);
  m.advance(5_000);
  m.manager.tick();
  assert.equal(m.manager.getSnapshot().sessions[0].queue.length, 0);

  // Expired cache session must never auto-enqueue
  const mExp = makeManager({ cacheTtlSec: 300, cacheWarnAheadSec: 45, cacheExpireAction: 'compact' });
  mExp.manager.ingestTranscriptUpdate('c-exp', {
    usage: {
      totalInputTokens: 110000,
      uncachedInputTokens: 5000,
      cachedTokens: 105000,
      timestampMs: mExp.now(),
      stepIndex: 1,
    },
  });
  mExp.advance(310_000);
  mExp.manager.tick();
  assert.equal(mExp.manager.getSnapshot().sessions[0].queue.length, 0);

  // Switching live from notify -> compact inside warn window triggers auto-enqueue immediately
  const mSwitch = makeManager({ cacheTtlSec: 300, cacheWarnAheadSec: 60, cacheExpireAction: 'notify' });
  mSwitch.manager.ingestTranscriptUpdate('c-switch', {
    usage: {
      totalInputTokens: 100000,
      uncachedInputTokens: 5000,
      cachedTokens: 95000,
      timestampMs: mSwitch.now(),
      stepIndex: 1,
    },
  });
  mSwitch.advance(255_000);
  mSwitch.manager.tick();
  assert.equal(mSwitch.manager.getSnapshot().sessions[0].queue.length, 0);
  mSwitch.manager.updateConfig({ cacheExpireAction: 'compact' });
  s = mSwitch.manager.getSnapshot().sessions[0];
  assert.equal(s.queue.length, 1);
  assert.equal(s.queue[0].source, 'cache');
});

test('native dispatch modes never inject literal /compact text or spam compact-ready alerts in hooks', () => {
  const { manager, alerts } = makeManager({ dispatchMode: 'auto', injectMode: 'userMessage' });
  const id = 'conv-native';
  manager.enqueue(id, { source: 'manual', focus: 'keep errors' });

  const pre = manager.handlePreInvocation({ conversationId: id, invocationNum: 0 });
  assert.equal(pre.action, 'proceed');
  assert.equal(manager.getSnapshot().sessions[0].queue.length, 1);

  const post = manager.handlePostInvocation({ conversationId: id, turnEnding: true });
  assert.equal(post.action, 'proceed');
  assert.equal(post.state, SessionState.IDLE);
  assert.equal(manager.getSnapshot().sessions[0].queue.length, 1);

  const stop = manager.handleStop({ conversationId: id });
  assert.equal(stop.action, 'proceed');
  assert.equal(alerts.filter((a) => a.type === 'compact-ready').length, 0);
});

test('applyHostTitles overrides transcript title, survives later transcript refreshes, supports rename, and backfills history', () => {
  const { manager, history } = makeManager();
  const id = 'BB6747AA-99e3-4691-9ad1-6d8039d68930';

  manager.ingestTranscriptUpdate(id, {
    title: '先创建一个公开仓库',
    usage: { totalInputTokens: 50000, uncachedInputTokens: 5000, cachedTokens: 45000, stepIndex: 1 },
  });
  manager._recordHistory({
    conversationId: id,
    title: '先创建一个公开仓库',
    beforeTokens: 200000,
    afterTokens: 40000,
  });

  // Apply authoritative host title (case-insensitive id)
  const updated = manager.applyHostTitles(new Map([[id.toLowerCase(), 'Create A Public Repository']]));
  assert.equal(updated, 1);
  assert.equal(manager.getSnapshot().sessions[0].title, 'Create A Public Repository');
  assert.equal(history[0].title, 'Create A Public Repository');

  // Later transcript update must NOT revert host title
  manager.ingestTranscriptUpdate(id, {
    title: '先创建一个公开仓库',
    usage: { totalInputTokens: 60000, uncachedInputTokens: 5000, cachedTokens: 55000, stepIndex: 2 },
  });
  assert.equal(manager.getSnapshot().sessions[0].title, 'Create A Public Repository');

  // User renames in Antigravity -> host title updates cleanly
  const renamed = manager.applyHostTitles({ [id]: 'AgyFold 开发会话' });
  assert.equal(renamed, 1);
  assert.equal(manager.getSnapshot().sessions[0].title, 'AgyFold 开发会话');
  assert.equal(history[0].title, 'AgyFold 开发会话');

  // Project metadata propagates to snapshot
  const projUpdated = manager.applyHostMetadata(
    new Map([[id.toLowerCase(), { title: 'AgyFold 开发会话', projectId: 'proj-1', projectName: 'agyfold' }]])
  );
  assert.equal(projUpdated, 1);
  const s = manager.getSnapshot().sessions[0];
  assert.equal(s.projectId, 'proj-1');
  assert.equal(s.projectName, 'agyfold');
});

test('markSubagent hides child sessions and first-sight CHECKPOINT never records fake 0->N history', () => {
  const { manager, alerts, history } = makeManager();

  // First sight with an existing CHECKPOINT must NOT record a bogus 0->40K history row
  manager.ingestTranscriptUpdate(
    'child-conv',
    {
      checkpoint: { stepIndex: 10, timestampMs: 1_699_000_000_000, usage: null },
      usage: { totalInputTokens: 200000, uncachedInputTokens: 5000, cachedTokens: 195000, stepIndex: 11 },
    },
    { isFirstSight: true }
  );
  assert.equal(history.length, 0);
  assert.equal(alerts.length, 0);

  // Marking as subagent removes it from visible snapshot and blocks future alerts/history
  assert.equal(manager.markSubagent('child-conv', true), true);
  assert.equal(manager.getSnapshot().sessions.length, 0);

  manager.ingestTranscriptUpdate('child-conv', {
    checkpoint: { stepIndex: 20, timestampMs: 1_699_500_000_000, usage: { totalInputTokens: 250000 } },
    usage: { totalInputTokens: 260000, uncachedInputTokens: 5000, cachedTokens: 255000, stepIndex: 21 },
  });
  assert.equal(manager.getSnapshot().sessions.length, 0);
  assert.equal(history.length, 0);
  assert.equal(alerts.length, 0);
});

test('per-session overrides control thresholds, autoCompact, and cacheExpireAction independently', () => {
  const { manager, alerts, advance, now } = makeManager({
    softThreshold: 180000,
    hardThreshold: 220000,
    cacheExpireAction: 'notify',
    cacheTtlSec: 300,
    cacheWarnAheadSec: 60,
  });

  manager.ingestTranscriptUpdate('c-ov', {
    usage: {
      totalInputTokens: 250000,
      uncachedInputTokens: 5000,
      cachedTokens: 245000,
      timestampMs: now(),
      stepIndex: 1,
    },
  });
  assert.equal(manager.getSnapshot().sessions[0].queue.length, 1);
  manager.cancelTask('c-ov', manager.getSnapshot().sessions[0].queue[0].id);

  // Raise hard threshold to 300K and disable autoCompact for this session
  manager.setSessionOverride('c-ov', { softThreshold: 260000, hardThreshold: 300000, autoCompact: false });
  manager.ingestTranscriptUpdate('c-ov', {
    usage: {
      totalInputTokens: 280000,
      uncachedInputTokens: 5000,
      cachedTokens: 275000,
      timestampMs: now(),
      stepIndex: 2,
    },
  });
  let s = manager.getSnapshot().sessions[0];
  assert.equal(s.hasOverride, true);
  assert.equal(s.autoCompact, false);
  assert.equal(s.softThreshold, 260000);
  assert.equal(s.effectiveHardThreshold, 300000);
  assert.equal(s.queue.length, 0);

  // Even inside cache warn window, autoCompact: false prevents auto-enqueue
  manager.setSessionOverride('c-ov', { cacheExpireAction: 'compact' });
  advance(250_000);
  manager.tick();
  assert.equal(manager.getSnapshot().sessions[0].queue.length, 0);

  // Re-enable autoCompact -> cache warn auto-enqueues immediately
  manager.setSessionOverride('c-ov', { autoCompact: true });
  s = manager.getSnapshot().sessions[0];
  assert.equal(s.queue.length, 1);
  assert.equal(s.queue[0].source, 'cache');

  // Reset restores global defaults
  manager.setSessionOverride('c-ov', { reset: true });
  s = manager.getSnapshot().sessions[0];
  assert.equal(s.hasOverride, false);
  assert.equal(s.softThreshold, 180000);
  assert.equal(s.hardThreshold, 220000);
  assert.ok(alerts.length >= 1);
});

test('cleanupHistory removes duplicate detected entries and computes accurate historyStats', () => {
  const { manager } = makeManager();
  manager._recordHistory({
    conversationId: 'c1',
    title: '',
    source: 'detected',
    startedAt: 1000,
    beforeTokens: 0,
    afterTokens: 40000,
  });
  manager._recordHistory({
    conversationId: 'c2',
    title: 'Main',
    projectName: 'agyfold',
    source: 'detected',
    startedAt: 2000,
    beforeTokens: 200000,
    afterTokens: 50000,
  });
  // Same (conversationId, startedAt) detected duplicate is ignored at write time
  manager._recordHistory({
    conversationId: 'c2',
    title: 'Main',
    projectName: 'agyfold',
    source: 'detected',
    startedAt: 2000,
    beforeTokens: 200000,
    afterTokens: 50000,
  });
  assert.equal(manager.history.length, 2);

  const res = manager.cleanupHistory({ removeAnomalies: true });
  assert.equal(res.removed, 1);
  const stats = manager.getSnapshot().historyStats;
  assert.equal(stats.totalCompactions, 1);
  assert.equal(stats.measuredCount, 1);
  assert.equal(stats.totalSavedTokens, 150000);
  assert.equal(stats.avgSavedRatio, 75);
});
