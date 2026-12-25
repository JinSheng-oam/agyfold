import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractConversationMeta,
  extractUsageFromEntry,
  parseTranscriptTail,
  readTranscriptSnapshot,
} from '../sidecars/panel/lib/transcript-parser.mjs';

test('extractConversationMeta handles desktop, cli, and ide paths on Windows and POSIX', () => {
  assert.deepEqual(
    extractConversationMeta(
      'C:\\Users\\Jin\\.gemini\\antigravity\\brain\\bb6747aa-99e3-4691-9ad1-6d8039d68930\\.system_generated\\logs\\transcript.jsonl'
    ),
    { conversationId: 'bb6747aa-99e3-4691-9ad1-6d8039d68930', product: 'desktop' }
  );
  assert.deepEqual(
    extractConversationMeta(
      '/home/u/.gemini/antigravity-cli/brain/3149c677-e462-4b7c-93e7-ba31877f6615/.system_generated/logs/transcript.jsonl'
    ),
    { conversationId: '3149c677-e462-4b7c-93e7-ba31877f6615', product: 'cli' }
  );
  assert.equal(extractConversationMeta('/tmp/not-a-transcript.jsonl'), null);
});

test('extractUsageFromEntry sums uncached + cached for Antigravity native and Claude formats, keeps Gemini promptTokenCount intact', () => {
  // Real Antigravity transcript line (verified Phase 0)
  const agy = extractUsageFromEntry({
    step_index: 37,
    type: 'PLANNER_RESPONSE',
    model: 'gemini-helium-high',
    created_at: '2026-12-25T15:14:34Z',
    input_tokens: 3625,
    cache_read_tokens: 67807,
    output_tokens: 599,
  });
  assert.equal(agy.format, 'antigravity');
  assert.equal(agy.totalInputTokens, 71432);
  assert.equal(agy.cachedTokens, 67807);
  assert.equal(agy.outputTokens, 599);

  // Gemini usageMetadata (promptTokenCount already includes cachedContentTokenCount)
  const gemini = extractUsageFromEntry({
    usageMetadata: {
      promptTokenCount: 120000,
      cachedContentTokenCount: 80000,
      candidatesTokenCount: 500,
    },
  });
  assert.equal(gemini.format, 'gemini');
  assert.equal(gemini.totalInputTokens, 120000);
  assert.equal(gemini.cachedTokens, 80000);

  // Claude usage object
  const claude = extractUsageFromEntry({
    usage: {
      input_tokens: 4000,
      cache_read_input_tokens: 90000,
      cache_creation_input_tokens: 1000,
      output_tokens: 250,
    },
  });
  assert.equal(claude.format, 'claude');
  assert.equal(claude.totalInputTokens, 95000);
  assert.equal(claude.cachedTokens, 90000);
});

test('parseTranscriptTail skips truncated head line and corrupted tail line while detecting CHECKPOINT and tool_calls', () => {
  const text = [
    'truncated-prefix-without-brace":123}',
    JSON.stringify({
      step_index: 10,
      type: 'CHECKPOINT',
      created_at: '2026-12-25T15:00:00Z',
      input_tokens: 2000,
      cache_read_tokens: 100000,
    }),
    JSON.stringify({
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T15:01:00Z',
      input_tokens: 3000,
      cache_read_tokens: 40000,
      output_tokens: 200,
      tool_calls: [{ name: 'read_file' }],
    }),
    '{"step_index":12,"type":"PLANNER_RESPO',
  ].join('\n');

  const snap = parseTranscriptTail(text, { truncated: true });
  assert.equal(snap.usage.totalInputTokens, 43000);
  assert.equal(snap.usage.stepIndex, 11);
  assert.equal(snap.checkpoint.stepIndex, 10);
  assert.equal(snap.isPostCheckpoint, false);
  assert.equal(snap.lastPlannerHasToolCalls, true);
});

test('parseTranscriptTail sets isPostCheckpoint when CHECKPOINT is newer than last PLANNER_RESPONSE', () => {
  const text = [
    JSON.stringify({
      step_index: 209,
      type: 'PLANNER_RESPONSE',
      input_tokens: 2381,
      cache_read_tokens: 271844,
    }),
    JSON.stringify({
      step_index: 210,
      type: 'USER_INPUT',
      content: '/compact',
    }),
    JSON.stringify({
      step_index: 211,
      type: 'CHECKPOINT',
      input_tokens: 3729,
      cache_read_tokens: 272176,
      output_tokens: 5168,
    }),
  ].join('\n');

  const snap = parseTranscriptTail(text, { truncated: false });
  assert.equal(snap.isPostCheckpoint, true);
  assert.equal(snap.checkpoint.stepIndex, 211);
});

test('readTranscriptSnapshot handles files larger than 256KB tail slice without reading full contents into parser', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-tr-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    const firstLine = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n优化长会话缓存调度\n</USER_REQUEST>',
    });
    const filler = JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      content: 'x'.repeat(2048),
    });
    const lastLine = JSON.stringify({
      step_index: 99,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T15:20:00Z',
      input_tokens: 5000,
      cache_read_tokens: 185000,
      output_tokens: 400,
    });
    const content = [firstLine, ...Array.from({ length: 160 }, () => filler), lastLine].join('\n');
    assert.ok(content.length > 300 * 1024);
    writeFileSync(file, content, 'utf8');

    const snap = readTranscriptSnapshot(file, { includeTitle: true });
    assert.equal(snap.title, '优化长会话缓存调度');
    assert.equal(snap.usage.totalInputTokens, 190000);
    assert.equal(snap.usage.cachedTokens, 185000);
    assert.equal(snap.usage.stepIndex, 99);
    assert.equal(snap.lastPlannerHasToolCalls, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
