import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function loadShared() {
  const code = readFileSync(new URL('../sidecars/panel/web/shared.js', import.meta.url), 'utf8');
  const prev = globalThis.AgyFoldShared;
  try {
    delete globalThis.AgyFoldShared;
    vm.runInThisContext(code);
    return globalThis.AgyFoldShared;
  } finally {
    if (prev !== undefined) globalThis.AgyFoldShared = prev;
    else delete globalThis.AgyFoldShared;
  }
}

test('shared.js formats dispatch reasons, computes history stats, filters, and groups sessions by project', () => {
  const S = loadShared();
  assert.equal(S.fmtK(185400), '185K');
  assert.equal(S.fmtK(24500), '24.5K');
  assert.equal(S.formatDispatchReason('subagent_running'), '子代理运行中');

  const stats = S.computeHistoryStats([
    { beforeTokens: 200000, afterTokens: 50000, savedTokens: 150000, savedRatio: 75 },
    { beforeTokens: 100000, afterTokens: 50000, savedTokens: 50000, savedRatio: 50 },
    { beforeTokens: 0, afterTokens: 40000, savedTokens: null, savedRatio: null },
  ]);
  assert.equal(stats.totalCompactions, 3);
  assert.equal(stats.measuredCount, 2);
  assert.equal(stats.totalSavedTokens, 200000);
  assert.equal(stats.avgSavedRatio, 62.5);

  const sessions = [
    { conversationId: '1', shortId: '1', title: 'Alpha', projectId: '', projectName: '', state: 'IDLE', thresholdLevel: 'soft', cacheAlertActive: false, queue: [], lastRequestAt: 999 },
    { conversationId: '2', shortId: '2', title: 'Beta', projectId: 'outside-of-project', projectName: '未归属项目', state: 'IDLE', thresholdLevel: 'ok', cacheAlertActive: false, queue: [], lastRequestAt: 500 },
    { conversationId: '3', shortId: '3', title: 'Gamma', projectId: 'proj-a', projectName: 'agyfold', state: 'IDLE', thresholdLevel: 'ok', cacheAlertActive: false, queue: [], lastRequestAt: 400 },
  ];

  // Named project stays above outside-of-project and unassigned stale soft threshold
  const groups = S.groupSessionsByProject(sessions);
  assert.deepEqual(groups.map((g) => g.label), ['agyfold', '未归属项目', '未分类']);

  // Filtering
  assert.equal(S.filterSessions(sessions, { query: 'agyfold' }).length, 1);
  assert.equal(S.filterSessions(sessions, { filterMode: 'warn' }).length, 1);
  assert.equal(S.filterSessions(sessions, { filterMode: 'queued' }).length, 0);
});
