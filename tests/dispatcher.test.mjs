import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchNativeCompactViaLsRpc,
  fetchConversationDetail,
  fetchConversationMeta,
  fetchConversationTitles,
  isSubagentMetadata,
  loadProjectNames,
  resolveLsEndpoint,
} from '../sidecars/panel/lib/dispatcher.mjs';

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

test('fetchConversationTitles prefers annotations.title, falls back to state.summary, and handles pagination', async () => {
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321', ANTIGRAVITY_CSRF_TOKEN: 'secret' };
  const calls = [];
  const titles = await fetchConversationTitles({
    env,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, headers: init.headers, body });
      if (!body.pageToken) {
        return {
          ok: true,
          json: async () => ({
            conversations: [
              { id: 'AAA-111', annotations: { title: 'Real Title' }, state: { summary: 'Fallback Summary' } },
              { id: 'bbb-222', annotations: { title: '   ' }, state: { summary: 'Summary Only' } },
            ],
            nextPageToken: 'p2',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          conversations: [{ id: 'ccc-333', annotations: { title: 'Page 2 Title' }, state: {} }],
        }),
      };
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/product.v1.ConversationService/ListConversations');
  assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'secret');
  assert.equal(calls[0].body.includeArchived, true);
  assert.equal(titles.get('aaa-111'), 'Real Title');
  assert.equal(titles.get('bbb-222'), 'Summary Only');
  assert.equal(titles.get('ccc-333'), 'Page 2 Title');

  assert.equal(await fetchConversationTitles({ env: {} }), null);
  assert.equal(
    await fetchConversationTitles({
      env,
      fetchFn: async () => ({ ok: false, json: async () => ({}) }),
    }),
    null
  );
});

test('loadProjectNames and fetchConversationMeta resolve real project names and outside-of-project fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-proj-'));
  try {
    const projectsDir = join(dir, 'config', 'projects');
    mkdirSync(projectsDir, { recursive: true });
    writeFileSync(
      join(projectsDir, 'p1.json'),
      JSON.stringify({ id: 'Proj-AAA', name: 'agyfold' }),
      'utf8'
    );
    writeFileSync(join(projectsDir, 'bad.json'), '{not-json', 'utf8');

    const names = loadProjectNames({ geminiDir: dir });
    assert.equal(names.get('proj-aaa'), 'agyfold');

    const meta = await fetchConversationMeta({
      geminiDir: dir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321', ANTIGRAVITY_CSRF_TOKEN: 'secret' },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            {
              id: 'c1',
              metadata: { projectId: 'proj-aaa' },
              annotations: { title: 'Main Conv' },
              state: {},
            },
            {
              id: 'c2',
              metadata: { projectId: 'outside-of-project' },
              annotations: { title: 'Standalone' },
              state: {},
            },
            {
              id: 'c3',
              metadata: { projectId: 'unknown-123456' },
              annotations: { title: 'Other' },
              state: {},
            },
          ],
        }),
      }),
    });

    assert.deepEqual(meta.get('c1'), {
      title: 'Main Conv',
      projectId: 'proj-aaa',
      projectName: 'agyfold',
      isArchived: false,
    });
    assert.equal(meta.get('c2').projectName, '未归属项目');
    assert.equal(meta.get('c3').projectName, 'unknown-');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchConversationDetail and isSubagentMetadata distinguish child subagents from main conversations', async () => {
  assert.equal(isSubagentMetadata({ id: 'child-1', parentConversationId: 'main-1' }), true);
  assert.equal(isSubagentMetadata({ id: 'main-1', parentConversationId: 'main-1' }), false);
  assert.equal(isSubagentMetadata({ id: 'main-1', parentConversationId: '' }), false);

  const detail = await fetchConversationDetail('child-1', {
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321', ANTIGRAVITY_CSRF_TOKEN: 'secret' },
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        id: 'child-1',
        metadata: {
          parentConversationId: 'main-1',
          rootConversationId: 'main-1',
          projectId: 'proj-1',
        },
        annotations: {},
        state: {},
      }),
    }),
  });
  assert.equal(detail.parentConversationId, 'main-1');
  assert.equal(isSubagentMetadata(detail), true);
});
