import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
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
          projectId: 'proj-agyfold',
          projectName: 'agyfold',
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
  assert.equal(payload.sessions[0].projectId, 'proj-agyfold');
  assert.equal(payload.sessions[0].projectName, 'agyfold');
  assert.equal(payload.sessions[0].queue.length, 1);
  assert.equal(payload.sessions[0].cacheAlertActive, true);
});

test('normalizeConfig preserves and clamps topbar settings', () => {
  const cfg = normalizeConfig({ showTopbar: true, topbarMode: 'invalid', topbarOffsetX: 99999 });
  assert.equal(cfg.showTopbar, true);
  assert.equal(cfg.topbarMode, 'auto-left');
  assert.equal(cfg.topbarOffsetX, 4000);
});

test('topbar composer intercept parses compact/fold commands strictly without hijacking normal prose', () => {
  const src = readFileSync(new URL('../sidecars/panel/web/topbar-widget.js', import.meta.url), 'utf8');
  const match = /const parseComposerCompactCommand = \(([\s\S]*?)\n  \};/.exec(src);
  assert.ok(match, 'parseComposerCompactCommand should exist in topbar-widget.js');
  const fn = vm.runInThisContext(`((${match[1]}\n  })`);

  // Bare compact / fold always intercept
  assert.deepEqual(fn('compact', false), { focus: '', source: 'manual' });
  assert.deepEqual(fn('  COMPACT\u200B ', true), { focus: '', source: 'manual' });
  assert.deepEqual(fn('fold', false), { focus: '', source: 'manual' });

  // /fold always intercepts (with or without focus)
  assert.deepEqual(fn('/fold', false), { focus: '', source: 'skill' });
  assert.deepEqual(fn('/fold 保留报错堆栈', true), { focus: '保留报错堆栈', source: 'skill' });

  // /compact passes through when IDLE, intercepts when BUSY
  assert.equal(fn('/compact', false), null);
  assert.equal(fn('/compact 保留迁移脚本', false), null);
  assert.deepEqual(fn('/compact', true), { focus: '', source: 'manual' });
  assert.deepEqual(fn('/compact 保留迁移脚本', true), { focus: '保留迁移脚本', source: 'manual' });

  // Normal sentences & multiline text never intercepted
  assert.equal(fn('compact the layout please', true), null);
  assert.equal(fn('fold this array', false), null);
  assert.equal(fn('compact\nsecond line', true), null);
  assert.equal(fn('', true), null);
});
