import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGate } from '../scripts/gate.mjs';
import { createAgyFoldRuntime, isAllowedRequest } from '../sidecars/panel/main.mjs';

function post(port, path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

test('isAllowedRequest blocks cross-site and non-loopback hosts', () => {
  assert.equal(isAllowedRequest({ headers: { host: '127.0.0.1:47890' } }), true);
  assert.equal(isAllowedRequest({ headers: { host: 'evil.com' } }), false);
  assert.equal(
    isAllowedRequest({ headers: { host: '127.0.0.1:47890', 'sec-fetch-site': 'cross-site' } }),
    false
  );
  assert.equal(
    isAllowedRequest({ headers: { host: '127.0.0.1:47890', origin: 'vscode-webview://abc123' } }),
    true
  );
  assert.equal(
    isAllowedRequest({ headers: { host: '127.0.0.1:47890', origin: 'https://evil.example' } }),
    false
  );
});

test('bootId is exposed on /api/state and /api/reload skips exit in standalone mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-reload-'));
  const runtime = createAgyFoldRuntime({
    configDir: dir,
    configPath: join(dir, 'config.json'),
    enableWatcher: false,
    enableNotifications: false,
    enableTicker: false,
    isStandalone: true,
  });
  try {
    const stateOut = await runtime.dispatchApi('/api/state', 'GET', {}, null);
    const stateData = JSON.parse(stateOut.body);
    assert.equal(typeof stateData.bootId, 'string');
    assert.ok(stateData.bootId.length >= 10);

    const reloadOut = await runtime.dispatchApi('/api/reload', 'POST', {}, null);
    const reloadData = JSON.parse(reloadOut.body);
    assert.equal(reloadData.ok, true);
    assert.equal(reloadData.restarting, false);
    assert.equal(reloadData.previousBootId, stateData.bootId);
    assert.equal(reloadData.reason, 'standalone');
  } finally {
    runtime.stopBackground();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full enqueue -> post inject -> concurrent pre wait -> release flow works over HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-srv-'));
  const runtime = createAgyFoldRuntime({
    configDir: dir,
    configPath: join(dir, 'config.json'),
    enableWatcher: false,
    enableNotifications: false,
    enableTicker: false,
  });
  runtime.manager.updateConfig({ dispatchMode: 'hook' });
  const server = runtime.createHttpServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const id = 'conv-e2e-1';
    // Turn starts -> BUSY
    const pre1 = await runGate({
      argEvent: 'pre',
      port,
      payload: { conversationId: id, hookEventName: 'PreInvocation', invocationNum: 0 },
    });
    assert.deepEqual(pre1, {});

    // User queues focused compaction mid-turn
    const qRes = await post(port, '/api/queue', {
      conversationId: id,
      source: 'manual',
      focus: '保留迁移脚本',
    });
    assert.equal(qRes.status, 200);
    assert.equal(qRes.data.immediate, false);

    // Turn ends -> PostInvocation injects /compact with force_continue and switches to COMPACTING
    const post1 = await runGate({
      argEvent: 'post',
      port,
      payload: { conversationId: id, hookEventName: 'PostInvocation' },
    });
    assert.deepEqual(post1, {
      injectSteps: [{ userMessage: '/compact 保留迁移脚本' }],
      terminationBehavior: 'force_continue',
    });

    // Concurrent PreInvocation arrives while COMPACTING -> blocks until compaction ends
    let pre2Done = false;
    const pre2Promise = runGate({
      argEvent: 'pre',
      port,
      payload: { conversationId: id, hookEventName: 'PreInvocation', invocationNum: 0 },
    }).then((res) => {
      pre2Done = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pre2Done, false);

    // Compaction turn finishes -> unlocks waiting PreInvocation
    await runGate({
      argEvent: 'stop',
      port,
      payload: { conversationId: id, hookEventName: 'Stop' },
    });
    const pre2Res = await pre2Promise;
    assert.equal(pre2Done, true);
    assert.deepEqual(pre2Res, {});
  } finally {
    runtime.stopBackground();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PreInvocation hook does not inject literal /compact when native dispatchMode is auto', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-native-'));
  const runtime = createAgyFoldRuntime({
    configDir: dir,
    configPath: join(dir, 'config.json'),
    enableWatcher: false,
    enableNotifications: false,
    enableTicker: false,
  });
  runtime.manager.updateConfig({ dispatchMode: 'auto', injectMode: 'userMessage' });
  const server = runtime.createHttpServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const id = 'conv-native-http';
    runtime.manager.enqueue(id, { source: 'manual', focus: 'keep stack' });
    const pre = await runGate({
      argEvent: 'pre',
      port,
      payload: { conversationId: id, hookEventName: 'PreInvocation', invocationNum: 0 },
    });
    assert.deepEqual(pre, {});
    assert.equal(runtime.manager.getSnapshot().sessions[0].queue.length, 1);
  } finally {
    runtime.stopBackground();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/session/override and /api/history/cleanup work end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyfold-ov-'));
  const runtime = createAgyFoldRuntime({
    configDir: dir,
    configPath: join(dir, 'config.json'),
    enableWatcher: false,
    enableNotifications: false,
    enableTicker: false,
  });
  try {
    runtime.manager.ingestTranscriptUpdate('conv-ov', {
      usage: { totalInputTokens: 120000, uncachedInputTokens: 5000, cachedTokens: 115000, stepIndex: 1 },
    });
    const ovOut = await runtime.dispatchApi('/api/session/override', 'POST', {
      conversationId: 'conv-ov',
      softThreshold: 100000,
      hardThreshold: 150000,
      autoCompact: false,
    });
    const ovData = JSON.parse(ovOut.body);
    assert.equal(ovData.ok, true);
    assert.equal(ovData.snapshot.sessions[0].hasOverride, true);
    assert.equal(ovData.snapshot.sessions[0].softThreshold, 100000);
    assert.equal(ovData.snapshot.sessions[0].autoCompact, false);

    runtime.manager._recordHistory({
      conversationId: 'c-bad',
      source: 'detected',
      title: '',
      beforeTokens: 0,
      afterTokens: 40000,
      startedAt: 100,
    });
    const cleanOut = await runtime.dispatchApi('/api/history/cleanup', 'POST', { removeAnomalies: true });
    const cleanData = JSON.parse(cleanOut.body);
    assert.equal(cleanData.ok, true);
    assert.equal(cleanData.removed, 1);
  } finally {
    runtime.stopBackground();
    rmSync(dir, { recursive: true, force: true });
  }
});
