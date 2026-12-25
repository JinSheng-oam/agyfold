import assert from 'node:assert/strict';
import test from 'node:test';
import { runGate, sanitizeHookResponse } from '../scripts/gate.mjs';

test('runGate fails open immediately when Sidecar port is unreachable', async () => {
  const start = Date.now();
  const res = await runGate({
    argEvent: 'pre',
    port: 49999, // unused port
    payload: { conversationId: 'conv-offline', hookEventName: 'PreInvocation', invocationNum: 0 },
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(res, {});
  assert.ok(elapsed < 1000, `Expected fast fail-open, took ${elapsed}ms`);
});

test('sanitizeHookResponse strips unknown top-level keys to keep protojson strict', () => {
  const pre = sanitizeHookResponse(
    {
      hookResponse: {
        unknownKey: 'should-be-dropped',
        injectSteps: [
          { userMessage: '/compact 保留报错' },
          { bogus: true },
        ],
        terminationBehavior: 'invalid_value',
      },
    },
    '/api/hook/pre'
  );
  assert.deepEqual(pre, {
    injectSteps: [{ userMessage: '/compact 保留报错' }],
  });

  const stop = sanitizeHookResponse(
    { hookResponse: { decision: 'continue', reason: 'wait', extra: 1 } },
    '/api/hook/stop'
  );
  assert.deepEqual(stop, { decision: 'continue', reason: 'wait' });

  const stopAllow = sanitizeHookResponse({ hookResponse: { decision: 'stop' } }, '/api/hook/stop');
  assert.deepEqual(stopAllow, {});
});
