import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeConfig } from '../sidecars/panel/lib/config.mjs';
import {
  isAllowedBridgeOrigin,
  isLoopbackBridgeHost,
  isMainPageTarget,
  normalizeTopbarPayload,
  verifyBridgeToken,
} from '../sidecars/panel/lib/topbar.mjs';

test('topbar bridge validates loopback hosts, origins, and tokens with constant-time compare', () => {
  assert.equal(isLoopbackBridgeHost('127.0.0.1:47891'), true);
  assert.equal(isLoopbackBridgeHost('localhost:47891'), true);
  assert.equal(isLoopbackBridgeHost('evil.example:80'), false);

  assert.equal(isAllowedBridgeOrigin('vscode-webview://abc'), true);
  assert.equal(isAllowedBridgeOrigin('http://127.0.0.1:4400'), true);
  assert.equal(isAllowedBridgeOrigin('https://attacker.example'), false);

  assert.equal(verifyBridgeToken('secret-token-1', 'secret-token-1'), true);
  assert.equal(verifyBridgeToken('secret-token-2', 'secret-token-1'), false);
  assert.equal(verifyBridgeToken('', 'secret-token-1'), false);
});

test('isMainPageTarget excludes data URLs, devtools, child frames, and extension views', () => {
  // Valid IDE workbench
  assert.equal(
    isMainPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    }),
    true
  );
  // Valid loopback https
  assert.equal(
    isMainPageTarget({
      type: 'page',
      url: 'https://127.0.0.1:4400/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2',
    }),
    true
  );
  // Valid loopback http with Antigravity title
  assert.equal(
    isMainPageTarget({
      type: 'page',
      title: 'Antigravity',
      url: 'http://127.0.0.1:4400/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/3',
    }),
    true
  );
  // Hidden Electron splash/blank data:text/html -> rejected
  assert.equal(
    isMainPageTarget({
      type: 'page',
      title: 'Antigravity',
      url: 'data:text/html,<html></html>',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/4',
    }),
    false
  );
  // Child frame / extension view -> rejected
  assert.equal(
    isMainPageTarget({
      type: 'page',
      url: 'https://127.0.0.1:4400/?extensionView=sidebar',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/5',
    }),
    false
  );
  assert.equal(
    isMainPageTarget({
      type: 'page',
      parentId: 'root',
      url: 'https://127.0.0.1:4400/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/6',
    }),
    false
  );
  // Non-loopback wsUrl -> rejected
  assert.equal(
    isMainPageTarget({
      type: 'page',
      url: 'https://127.0.0.1:4400/',
      webSocketDebuggerUrl: 'ws://evil.example:9222/devtools/page/7',
    }),
    false
  );
});

test('normalizeTopbarPayload shapes sessions and config cleanly', () => {
  const payload = normalizeTopbarPayload(
    {
      config: { topbarMode: 'custom', topbarOffsetX: 48, softThreshold: 180000, hardThreshold: 220000 },
      sessions: [
        {
          conversationId: 'conv-12345678',
          shortId: 'conv-123',
          title: '测试会话',
          state: 'IDLE',
          totalInputTokens: 150000,
          cachedTokens: 80000,
          effectiveHardThreshold: 220000,
          usagePct: 68.2,
          cacheRemainingSec: 45,
          cacheStatus: 'warning',
          cacheAlertActive: true,
          queue: [{ id: 'q-1', source: 'cache', focus: '保留错误', command: '/compact 保留错误' }],
        },
      ],
    },
    { port: 51234, token: 'abc' }
  );
  assert.equal(payload.bridgePort, 51234);
  assert.equal(payload.config.softThreshold, 180000);
  assert.equal(payload.config.hardThreshold, 220000);
  assert.equal(payload.config.cacheExpireAction, 'notify');
  assert.deepEqual(payload.history, []);
  assert.equal(payload.sessions.length, 1);
  assert.equal(payload.sessions[0].queue.length, 1);
  assert.equal(payload.sessions[0].cacheAlertActive, true);
});

test('normalizeConfig preserves and clamps topbar settings', () => {
  const cfg = normalizeConfig({ showTopbar: true, topbarMode: 'invalid', topbarOffsetX: 99999 });
  assert.equal(cfg.showTopbar, true);
  assert.equal(cfg.topbarMode, 'auto-left');
  assert.equal(cfg.topbarOffsetX, 4000);
});
