import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchNativeCompactViaLsRpc, resolveLsEndpoint } from '../sidecars/panel/lib/dispatcher.mjs';

test('resolveLsEndpoint accepts only loopback addresses with CSRF token', () => {
  assert.deepEqual(
    resolveLsEndpoint({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
    { baseUrl: 'http://127.0.0.1:5387', csrfToken: 'tok' }
  );
  assert.equal(
    resolveLsEndpoint({ ANTIGRAVITY_LS_ADDRESS: 'evil.example:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
    null
  );
  assert.equal(resolveLsEndpoint({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' }), null);
});

test('dispatchNativeCompactViaLsRpc skips busy main sessions, busy subagents, and already-compacted trajectories', async () => {
  const mainId = 'main-conv-1';

  // Busy main
  const busyRes = await dispatchNativeCompactViaLsRpc({
    conversationId: mainId,
    callLsRpcFn: async (method) => {
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [mainId]: { status: 'RUN_STATE_RUNNING', stepCount: 2 } } };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.reason, 'main_running');

  // Busy subagent
  const subBusy = await dispatchNativeCompactViaLsRpc({
    conversationId: mainId,
    callLsRpcFn: async (method) => {
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            [mainId]: { status: 'RUN_STATE_IDLE', stepCount: 2 },
            'child-1': { status: 'RUN_STATE_RUNNING', parentConversationId: mainId },
          },
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.equal(subBusy.ok, false);
  assert.equal(subBusy.reason, 'subagent_running');

  // Already compacted
  const already = await dispatchNativeCompactViaLsRpc({
    conversationId: mainId,
    callLsRpcFn: async (method) => {
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [mainId]: { status: 'RUN_STATE_IDLE', stepCount: 5 } } };
      }
      if (method === 'GetCascadeTrajectorySteps') {
        return { steps: [{ type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'DONE' }] };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.equal(already.ok, false);
  assert.equal(already.reason, 'already_compacted');
});

test('dispatchNativeCompactViaLsRpc sends native slashCommand item with preserved userConfig and focus note', async () => {
  const mainId = 'main-conv-ok';
  const calls = [];
  const compactInfo = { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' };
  const userConfig = { model: 'gemini-helium-high' };
  const userAgentSpec = { role: 'coder' };

  const res = await dispatchNativeCompactViaLsRpc({
    conversationId: mainId,
    focus: '保留报错堆栈与迁移脚本',
    callLsRpcFn: async (method, body) => {
      calls.push({ method, body });
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [mainId]: { status: 'RUN_STATE_IDLE', stepCount: 4 } } };
      }
      if (method === 'GetCascadeTrajectorySteps') {
        return {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_USER_INPUT',
              status: 'DONE',
              userInput: { userConfig, userAgentSpec, items: [{ text: 'hello' }] },
            },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE' },
          ],
        };
      }
      if (method === 'GetSlashCommands') {
        return { commands: [{ info: compactInfo }] };
      }
      if (method === 'SendUserCascadeMessage') {
        return { ok: true };
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'triggered');
  assert.equal(res.hasPreservedConfig, true);
  const sendCall = calls.find((c) => c.method === 'SendUserCascadeMessage');
  assert.deepEqual(sendCall.body.items, [
    { item: { slashCommand: { info: compactInfo } } },
    { text: '保留报错堆栈与迁移脚本' },
  ]);
  assert.deepEqual(sendCall.body.cascadeConfig, userConfig);
  assert.deepEqual(sendCall.body.customAgentSpec, userAgentSpec);
});
