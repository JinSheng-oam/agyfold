import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CONFIG,
  dedupeHistory,
  loadConfig,
  loadHistory,
  normalizeConfig,
  normalizeSessionOverrides,
  saveConfig,
  saveHistory,
} from '../sidecars/panel/lib/config.mjs';

test('normalizeConfig clamps out-of-range values and enforces hard >= soft', () => {
  const cfg = normalizeConfig({
    port: 80,
    softThreshold: 250000,
    hardThreshold: 120000,
    backoffRatio: 9.9,
    cacheTtlSec: 100,
    cacheWarnAheadSec: 500,
    cacheExpireAction: 'invalid',
    hookWaitTimeoutMs: 99999,
    injectMode: 'invalid',
  });
  assert.equal(cfg.port, 1024);
  assert.equal(cfg.softThreshold, 250000);
  assert.equal(cfg.hardThreshold, 250000);
  assert.equal(cfg.backoffRatio, 2.5);
  assert.equal(cfg.cacheTtlSec, 100);
  assert.equal(cfg.cacheWarnAheadSec, 99);
  assert.equal(cfg.cacheExpireAction, 'notify');
  assert.equal(cfg.hookWaitTimeoutMs, 23000);
  assert.equal(cfg.injectMode, 'userMessage');
});

test('saveConfig and loadConfig persist atomically and merge defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-cfg-'));
  try {
    const cfgPath = join(dir, 'config.json');
    assert.deepEqual(loadConfig(cfgPath), DEFAULT_CONFIG);
    saveConfig(
      { softThreshold: 150000, hardThreshold: 200000, injectMode: 'notify', cacheExpireAction: 'compact' },
      DEFAULT_CONFIG,
      cfgPath
    );
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.softThreshold, 150000);
    assert.equal(loaded.hardThreshold, 200000);
    assert.equal(loaded.injectMode, 'notify');
    assert.equal(loaded.cacheExpireAction, 'compact');
    assert.equal(loaded.port, 47890);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveHistory computes savedTokens and savedRatio accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-hist-'));
  try {
    saveHistory(
      [
        {
          id: 'h1',
          conversationId: 'conv-12345678',
          source: 'auto',
          status: 'completed',
          beforeTokens: 200000,
          afterTokens: 50000,
          focus: '保留报错',
        },
      ],
      dir
    );
    const list = loadHistory(dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].savedTokens, 150000);
    assert.equal(list[0].savedRatio, 75);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeSessionOverrides and dedupeHistory enforce bounds and remove anomalies/duplicates', () => {
  const ov = normalizeSessionOverrides({
    'conv-1': { softThreshold: 200000, hardThreshold: 150000, autoCompact: false, cacheExpireAction: 'compact' },
    'conv-empty': { cacheExpireAction: 'invalid' },
  });
  assert.deepEqual(ov, {
    'conv-1': { softThreshold: 200000, hardThreshold: 200000, autoCompact: false, cacheExpireAction: 'compact' },
  });

  const cleaned = dedupeHistory(
    [
      { conversationId: 'c1', source: 'detected', startedAt: 1000, beforeTokens: 0, afterTokens: 40000, title: '' },
      { conversationId: 'c2', source: 'detected', startedAt: 2000, beforeTokens: 200000, afterTokens: 40000, title: 'Main' },
      { conversationId: 'c2', source: 'detected', startedAt: 2000, beforeTokens: 200000, afterTokens: 40000, title: 'Main' },
      { conversationId: 'c3', source: 'manual', startedAt: 3000, beforeTokens: 180000, afterTokens: 36000, title: 'Manual' },
    ],
    { removeAnomalies: true }
  );
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].conversationId, 'c2');
  assert.equal(cleaned[1].conversationId, 'c3');
});
