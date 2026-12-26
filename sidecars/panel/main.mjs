import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadHistory, saveConfig, saveHistory } from './lib/config.mjs';
import {
  dispatchCompactViaAgentApi,
  dispatchNativeCompactViaLsRpc,
  fetchConversationDetail,
  fetchConversationMeta,
  getDispatcherStatus,
  isSubagentMetadata,
} from './lib/dispatcher.mjs';
import { sendDesktopNotification } from './lib/notifier.mjs';
import { SessionQueueManager, usesNativeDispatch } from './lib/queue-manager.mjs';
import {
  focusConversationInDesktop,
  startTopbarLoop,
  stopBridgeServer,
  stopTopbarLoop,
  syncTopbarNow,
} from './lib/topbar.mjs';
import { readTranscriptSnapshot } from './lib/transcript-parser.mjs';
import { SessionTranscriptWatcher } from './lib/watcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, 'web');
const MAX_BODY_BYTES = 128 * 1024;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

function readWebAsset(filename) {
  return readFileSync(join(WEB_DIR, filename), 'utf8');
}

export function isLoopbackHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return true;
  return (
    raw === 'localhost' ||
    raw.startsWith('localhost:') ||
    raw === '127.0.0.1' ||
    raw.startsWith('127.0.0.1:') ||
    raw === '[::1]' ||
    raw.startsWith('[::1]:')
  );
}

export function isAllowedRequest(req) {
  if (!req?.headers) return true;
  if (!isLoopbackHost(req.headers.host)) return false;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = String(req.headers.origin || '').trim().toLowerCase();
  if (origin) {
    if (/^vscode-webview:\/\/[a-z0-9._-]+$/.test(origin)) return true;
    try {
      const parsed = new URL(origin);
      if (
        parsed.hostname !== '127.0.0.1' &&
        parsed.hostname !== 'localhost' &&
        parsed.hostname !== '::1'
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function jsonPayload(data, status = 200) {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: NO_STORE_HEADERS,
    body: JSON.stringify(data),
  };
}

function renderIndexHtml({ standalone = false } = {}) {
  const html = readWebAsset('index.html');
  const css = readWebAsset('styles.css');
  const sharedJs = readWebAsset('shared.js').replace(/<\/script>/gi, '<\\/script>');
  const js = readWebAsset('app.js').replace(/<\/script>/gi, '<\\/script>');
  let out = html
    .replace('<link rel="stylesheet" href="/styles.css">', `<style>\n${css}\n</style>`)
    .replace('<script src="/shared.js"></script>', `<script>\n${sharedJs}\n</script>`)
    .replace('<script src="/app.js"></script>', `<script>\n${js}\n</script>`);
  if (standalone) {
    out = out.replace('<script src="/preload.js"></script>', '');
  }
  return out;
}

export function createAgyFoldRuntime({
  configDir,
  configPath,
  geminiDir,
  enableWatcher = true,
  enableNotifications = true,
  enableTicker = true,
  isStandalone = false,
} = {}) {
  const bootId = randomUUID();
  const initialConfig = loadConfig(configPath);
  const initialHistory = loadHistory(configDir);

  const manager = new SessionQueueManager({
    config: initialConfig,
    initialHistory,
    onHistoryChange: (entries) => {
      try {
        saveHistory(entries, configDir);
      } catch {
        // non-fatal disk write failure
      }
    },
    onAlert: (alert) => {
      if (!enableNotifications) return;
      if (
        alert.type === 'soft-threshold' ||
        alert.type === 'hard-threshold' ||
        alert.type === 'cache-warn' ||
        alert.type === 'backoff' ||
        alert.type === 'compact-ready'
      ) {
        sendDesktopNotification({
          key: `${alert.conversationId}:${alert.type}`,
          title: `AgyFold · ${alert.title}`,
          message: alert.message,
          enabled: manager.getConfig().enableDesktopNotify,
        });
      }
    },
  });

  const watcher = enableWatcher ? new SessionTranscriptWatcher({ manager, geminiDir }) : null;
  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set();
  /** @type {Array<object>} */
  const recentHookEvents = [];
  /** @type {Array<object>} */
  const recentDispatchEvents = [];
  /** @type {Set<string>} */
  const dispatchInFlight = new Set();
  /** @type {Map<string, number>} */
  const dispatchCooldownUntil = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const dispatchTimers = new Map();
  let tickTimer = null;
  let titleSyncInFlight = null;
  let lastTitleSyncAt = 0;
  /** @type {Set<string>} */
  const titleQueriedSessionIds = new Set();
  /** @type {Map<string, 'main'|'subagent'>} */
  const subagentCheckCache = new Map();

  function syncHostTitles({ force = false } = {}) {
    if (!enableWatcher || !getDispatcherStatus().hasLsEnv) {
      return Promise.resolve(0);
    }
    if (titleSyncInFlight) return titleSyncInFlight;
    const nowMs = Date.now();
    const hasNewSession = [...manager.sessions.keys()].some((id) => !titleQueriedSessionIds.has(id));
    const minIntervalMs = hasNewSession ? 3_000 : 30_000;
    if (!force && nowMs - lastTitleSyncAt < minIntervalMs) {
      return Promise.resolve(0);
    }
    lastTitleSyncAt = nowMs;
    for (const id of manager.sessions.keys()) {
      titleQueriedSessionIds.add(id);
    }
    titleSyncInFlight = fetchConversationMeta({ geminiDir })
      .then(async (meta) => {
        if (!meta) return 0;
        let updated = manager.applyHostMetadata(meta);
        // Classify sessions absent from ListConversations via GetConversation (once per session)
        for (const session of manager.sessions.values()) {
          const id = session.conversationId;
          const idLower = id.toLowerCase();
          if (meta.has(idLower)) {
            subagentCheckCache.set(idLower, 'main');
            continue;
          }
          const cached = subagentCheckCache.get(idLower);
          if (cached === 'subagent') {
            if (manager.markSubagent(id, true)) updated += 1;
            continue;
          }
          if (cached === 'main') continue;
          const detail = await fetchConversationDetail(id);
          if (!detail) continue;
          if (isSubagentMetadata(detail)) {
            subagentCheckCache.set(idLower, 'subagent');
            if (manager.markSubagent(id, true)) updated += 1;
          } else {
            subagentCheckCache.set(idLower, 'main');
          }
        }
        return updated;
      })
      .catch(() => 0)
      .finally(() => {
        titleSyncInFlight = null;
      });
    return titleSyncInFlight;
  }

  function useNativeDispatch() {
    return usesNativeDispatch(manager.getConfig());
  }

  function logDispatchEvent(conversationId, result) {
    recentDispatchEvents.unshift({
      at: Date.now(),
      shortId: String(conversationId || '').slice(0, 8),
      ok: Boolean(result?.ok),
      status: result?.status || '',
      reason: result?.reason || '',
      method: result?.method || '',
    });
    if (recentDispatchEvents.length > 20) recentDispatchEvents.length = 20;
    if (conversationId) {
      manager.setLastDispatch(conversationId, result?.ok ? null : result);
    }
  }

  async function tryDispatchHead(conversationId, { ignoreCooldown = false } = {}) {
    if (!useNativeDispatch()) {
      return { ok: false, status: 'skipped', reason: 'notify_mode' };
    }
    const session = manager.sessions.get(conversationId);
    if (!session || session.queue.length === 0) {
      return { ok: false, status: 'skipped', reason: 'empty_queue' };
    }
    if (session.state === 'COMPACTING') {
      return { ok: false, status: 'skipped', reason: 'already_compacting' };
    }
    if (dispatchInFlight.has(conversationId)) {
      return { ok: false, status: 'skipped', reason: 'dispatch_in_flight' };
    }
    const nowMs = Date.now();
    if (!ignoreCooldown && nowMs < (dispatchCooldownUntil.get(conversationId) || 0)) {
      return { ok: false, status: 'skipped', reason: 'cooldown' };
    }

    const head = session.queue[0];
    const mode = manager.getConfig().dispatchMode || 'auto';
    dispatchInFlight.add(conversationId);
    try {
      let result = null;
      if (mode === 'auto' || mode === 'lsRpc') {
        result = await dispatchNativeCompactViaLsRpc({
          conversationId,
          focus: head.focus,
        });
      }
      if ((!result || result.status === 'unsupported') && (mode === 'auto' || mode === 'agentapi')) {
        result = await dispatchCompactViaAgentApi({
          conversationId,
          focus: head.focus,
        });
      }
      if (result?.ok && result.status === 'triggered') {
        manager.markCompactingStarted(conversationId, head.id);
        dispatchCooldownUntil.delete(conversationId);
        logDispatchEvent(conversationId, result);
        return result;
      }
      if (result?.reason === 'already_compacted') {
        manager.cancelTask(conversationId, head.id);
      }
      dispatchCooldownUntil.set(conversationId, nowMs + 8_000);
      const finalResult = result || { ok: false, status: 'unsupported', reason: 'dispatch_unavailable' };
      logDispatchEvent(conversationId, finalResult);
      return finalResult;
    } finally {
      dispatchInFlight.delete(conversationId);
    }
  }

  function scheduleDispatchHead(conversationId, delayMs = 350) {
    if (!useNativeDispatch()) return;
    const prev = dispatchTimers.get(conversationId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      dispatchTimers.delete(conversationId);
      void tryDispatchHead(conversationId, { ignoreCooldown: true });
    }, delayMs);
    timer.unref?.();
    dispatchTimers.set(conversationId, timer);
  }

  function logHookEvent(event, payload, decision) {
    recentHookEvents.unshift({
      at: Date.now(),
      event,
      shortId: String(payload?.conversationId || '').slice(0, 8),
      invocationNum: payload?.invocationNum ?? null,
      action: decision?.action || 'proceed',
      command: decision?.command || '',
      state: decision?.state || '',
    });
    if (recentHookEvents.length > 25) recentHookEvents.length = 25;
  }

  function broadcastEvent(eventName, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  let broadcastPending = false;
  manager.on('change', () => {
    if (broadcastPending) return;
    broadcastPending = true;
    queueMicrotask(() => {
      broadcastPending = false;
      broadcastEvent('state', manager.getSnapshot());
    });
  });

  manager.on('alert', (alert) => {
    broadcastEvent('alert', alert);
  });

  function startBackground() {
    watcher?.start();
    void syncHostTitles({ force: true });
    if (enableTicker && !tickTimer) {
      tickTimer = setInterval(() => {
        manager.tick();
        void syncHostTitles();
        if (useNativeDispatch()) {
          for (const session of manager.sessions.values()) {
            if (session.state === 'IDLE' && session.queue.length > 0) {
              void tryDispatchHead(session.conversationId);
            }
          }
        }
        if (sseClients.size > 0) {
          broadcastEvent('tick', manager.getSnapshot());
        }
      }, 1000);
      tickTimer.unref?.();
    }
    if (enableWatcher && manager.getConfig().showTopbar) {
      startTopbarLoop(() => manager.getSnapshot(), dispatchApi, { forceFirst: true });
    }
  }

  function stopBackground() {
    stopTopbarLoop();
    stopBridgeServer();
    for (const timer of dispatchTimers.values()) clearTimeout(timer);
    dispatchTimers.clear();
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    watcher?.stop();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  async function dispatchApi(pathname, method, body, req) {
    if (!isAllowedRequest(req)) {
      return jsonPayload({ ok: false, error: '拒绝非本地来源请求。' }, 403);
    }

    try {
      if (pathname === '/api/health' && method === 'GET') {
        return jsonPayload({
          ok: true,
          service: 'agyfold',
          port: manager.getConfig().port,
          sessions: manager.sessions.size,
        });
      }

      if (pathname === '/api/state' && method === 'GET') {
        return jsonPayload({ ...manager.getSnapshot(), bootId });
      }

      if (pathname === '/api/reload' && method === 'POST') {
        if (isStandalone) {
          return jsonPayload({
            ok: true,
            restarting: false,
            previousBootId: bootId,
            reason: 'standalone',
          });
        }
        const timer = setTimeout(() => {
          stopBackground();
          process.exit(0);
        }, 150);
        timer.unref?.();
        return jsonPayload({
          ok: true,
          restarting: true,
          previousBootId: bootId,
        });
      }

      if (pathname === '/api/refresh' && method === 'POST') {
        watcher?.refreshNow();
        await syncHostTitles({ force: true });
        return jsonPayload(manager.getSnapshot());
      }

      if (pathname === '/api/config' && method === 'GET') {
        return jsonPayload({ ok: true, config: manager.getConfig() });
      }

      if (pathname === '/api/config' && method === 'POST') {
        const nextConfig = saveConfig(body || {}, manager.getConfig(), configPath);
        manager.updateConfig(nextConfig);
        return jsonPayload({ ok: true, config: manager.getConfig() });
      }

      if (pathname === '/api/dispatch/status' && method === 'GET') {
        return jsonPayload({
          ok: true,
          ...getDispatcherStatus(),
          dispatchMode: manager.getConfig().dispatchMode,
          injectMode: manager.getConfig().injectMode,
          recentEvents: recentDispatchEvents,
        });
      }

      if (pathname === '/api/queue' && method === 'POST') {
        const targetId = manager.resolveConversationId(body?.conversationId);
        if (!targetId) {
          return jsonPayload({ ok: false, error: '未找到活跃会话。' }, 400);
        }
        const res = manager.enqueue(targetId, {
          source: body?.source || 'manual',
          focus: body?.focus || '',
        });
        if (!res.ok) return jsonPayload(res, 400);

        let dispatchResult = null;
        if (res.immediate && useNativeDispatch()) {
          dispatchResult = await tryDispatchHead(targetId, { ignoreCooldown: true });
        }

        return jsonPayload({
          ...res,
          dispatched: Boolean(dispatchResult?.ok && dispatchResult.status === 'triggered'),
          dispatchStatus: dispatchResult?.status || (res.immediate ? 'skipped' : 'queued'),
          dispatchReason: dispatchResult?.reason || '',
          dispatchMethod: dispatchResult?.method || '',
          snapshot: manager.getSnapshot(),
        });
      }

      if (pathname === '/api/queue/cancel' && method === 'POST') {
        const targetId = manager.resolveConversationId(body?.conversationId);
        const res = manager.cancelTask(targetId, body?.taskId);
        if (res.ok) manager.setLastDispatch(targetId, null);
        return jsonPayload({ ...res, snapshot: manager.getSnapshot() }, res.ok ? 200 : 404);
      }

      if (pathname === '/api/session/reset' && method === 'POST') {
        const targetId = manager.resolveConversationId(body?.conversationId);
        const res = manager.resetSession(targetId);
        if (res.ok) manager.setLastDispatch(targetId, null);
        return jsonPayload({ ...res, snapshot: manager.getSnapshot() }, res.ok ? 200 : 404);
      }

      if (pathname === '/api/session/override' && method === 'POST') {
        const targetId = manager.resolveConversationId(body?.conversationId);
        if (!targetId) {
          return jsonPayload({ ok: false, error: '未找到目标会话。' }, 400);
        }
        const nextCfg = manager.setSessionOverride(targetId, body || {});
        if (nextCfg) saveConfig({ sessionOverrides: nextCfg.sessionOverrides }, manager.getConfig(), configPath);
        return jsonPayload({ ok: true, config: manager.getConfig(), snapshot: manager.getSnapshot() });
      }

      if (pathname === '/api/session/open' && method === 'POST') {
        const targetId = manager.resolveConversationId(body?.conversationId);
        if (!targetId) {
          return jsonPayload({ ok: false, error: '未找到目标会话。' }, 400);
        }
        const navRes = await focusConversationInDesktop(targetId);
        return jsonPayload({ ok: Boolean(navRes?.ok), conversationId: targetId, reason: navRes?.reason || '' });
      }

      if (pathname === '/api/history/clear' && method === 'POST') {
        manager.clearHistory();
        return jsonPayload({ ok: true, history: [], historyStats: manager.computeHistoryStats() });
      }

      if (pathname === '/api/history/cleanup' && method === 'POST') {
        const res = manager.cleanupHistory({ removeAnomalies: body?.removeAnomalies !== false });
        return jsonPayload({
          ok: true,
          removed: res.removed,
          history: res.history,
          historyStats: manager.computeHistoryStats(),
          snapshot: manager.getSnapshot(),
        });
      }

      if (pathname === '/api/topbar' && method === 'POST') {
        const enabled = Boolean(body?.enabled);
        const nextConfig = saveConfig({ showTopbar: enabled }, manager.getConfig(), configPath);
        manager.updateConfig(nextConfig);
        if (enabled) {
          const res = await syncTopbarNow({
            enabled: true,
            snapshot: manager.getSnapshot(),
            dispatchFn: dispatchApi,
          });
          startTopbarLoop(() => manager.getSnapshot(), dispatchApi);
          return jsonPayload({
            ok: true,
            showTopbar: true,
            mounted: Boolean(res.ok),
            warning: res.ok ? '' : res.error || '',
          });
        }
        stopTopbarLoop();
        await syncTopbarNow({ enabled: false });
        stopBridgeServer();
        return jsonPayload({ ok: true, showTopbar: false, mounted: false });
      }

      if (pathname === '/api/topbar-position' && method === 'POST') {
        const patch = {};
        const rawMode = String(body?.topbarMode || '');
        if (rawMode === 'auto-left' || rawMode === 'auto-right' || rawMode === 'custom') {
          patch.topbarMode = rawMode;
        }
        if (body?.topbarOffsetX !== undefined && Number.isFinite(Number(body.topbarOffsetX))) {
          patch.topbarOffsetX = Number(body.topbarOffsetX);
        }
        const nextConfig = saveConfig(patch, manager.getConfig(), configPath);
        manager.updateConfig(nextConfig);
        return jsonPayload({
          ok: true,
          topbarMode: nextConfig.topbarMode,
          topbarOffsetX: nextConfig.topbarOffsetX,
        });
      }

      if (pathname === '/api/hooks/recent' && method === 'GET') {
        return jsonPayload({ ok: true, events: recentHookEvents });
      }

      // --- Hook endpoints (strict protojson-compatible payloads) ---
      if (pathname === '/api/hook/session-start' && method === 'POST') {
        if (body?.conversationId) {
          manager.handlePreInvocation({ ...body, invocationNum: -1 });
          manager.handleStop(body);
        }
        logHookEvent('SessionStart', body, { action: 'proceed' });
        return jsonPayload({});
      }

      if (pathname === '/api/hook/pre' && method === 'POST') {
        const decision = manager.handlePreInvocation(body || {});
        logHookEvent('PreInvocation', body, decision);
        if (decision.action === 'wait') {
          const waited = await manager.waitForCompactingDone(
            body?.conversationId,
            decision.waitTimeoutMs
          );
          return jsonPayload({
            ok: true,
            action: 'proceed',
            waited: true,
            timedOut: waited.timedOut,
            hookResponse: {},
          });
        }
        if (decision.action === 'inject' && decision.command) {
          return jsonPayload({
            ok: true,
            action: 'inject',
            command: decision.command,
            hookResponse: {
              injectSteps: [{ userMessage: decision.command }],
            },
          });
        }
        return jsonPayload({ ok: true, action: 'proceed', hookResponse: {} });
      }

      if (pathname === '/api/hook/post' && method === 'POST') {
        // Avoid stale 300ms-debounced lastPlannerHasToolCalls when a compaction task is queued
        const postPayload = { ...(body || {}) };
        const convId = manager.resolveConversationId(postPayload.conversationId);
        const existing = convId ? manager.sessions.get(convId) : null;
        if (existing && existing.queue.length > 0) {
          const livePath = postPayload.transcriptPath || existing.transcriptPath;
          if (livePath) {
            const snap = readTranscriptSnapshot(livePath, { tailBytes: 16 * 1024 });
            if (snap && snap.lastPlannerHasToolCalls === false) {
              postPayload.turnEnding = true;
            }
          }
        }
        const decision = manager.handlePostInvocation(postPayload);
        logHookEvent('PostInvocation', postPayload, decision);
        if (useNativeDispatch()) {
          if (existing && existing.queue.length > 0 && decision.state === 'IDLE') {
            scheduleDispatchHead(convId, 350);
          }
          return jsonPayload({ ok: true, action: 'proceed', hookResponse: {} });
        }
        if (decision.action === 'inject' && decision.command) {
          return jsonPayload({
            ok: true,
            action: 'inject',
            command: decision.command,
            hookResponse: {
              injectSteps: [{ userMessage: decision.command }],
              terminationBehavior: 'force_continue',
            },
          });
        }
        return jsonPayload({ ok: true, action: 'proceed', hookResponse: {} });
      }

      if (pathname === '/api/hook/stop' && method === 'POST') {
        const decision = manager.handleStop(body || {});
        logHookEvent('Stop', body, decision);
        const convId = manager.resolveConversationId(body?.conversationId);
        const existing = convId ? manager.sessions.get(convId) : null;
        if (existing && existing.queue.length > 0 && useNativeDispatch()) {
          scheduleDispatchHead(convId, 350);
        }
        return jsonPayload({ ok: true, action: decision.action, hookResponse: {} });
      }

      return jsonPayload({ ok: false, error: '未知接口。' }, 404);
    } catch (err) {
      return jsonPayload(
        { ok: false, error: err?.message || '服务内部错误。' },
        500
      );
    }
  }

  function handleSse(req, res) {
    if (!isAllowedRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本地来源请求。' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: state\ndata: ${JSON.stringify(manager.getSnapshot())}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 15_000);
    keepAlive.unref?.();

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  }

  function createHttpServer() {
    return createServer(async (req, res) => {
      const host = req.headers.host || `127.0.0.1:${manager.getConfig().port}`;
      const url = new URL(req.url || '/', `http://${host}`);
      const pathname = url.pathname;

      if (pathname === '/api/events' && req.method === 'GET') {
        handleSse(req, res);
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(renderIndexHtml({ standalone: true }));
        return;
      }
      if (pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(readWebAsset('styles.css'));
        return;
      }
      if (pathname === '/shared.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(readWebAsset('shared.js'));
        return;
      }
      if (pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(readWebAsset('app.js'));
        return;
      }

      if (pathname.startsWith('/api/')) {
        let body = {};
        if (req.method === 'POST') {
          const chunks = [];
          let totalBytes = 0;
          let tooLarge = false;
          for await (const chunk of req) {
            totalBytes += chunk.length;
            if (totalBytes > MAX_BODY_BYTES) {
              tooLarge = true;
              break;
            }
            chunks.push(chunk);
          }
          if (tooLarge) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '请求体过大。' }));
            return;
          }
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw.trim()) {
            try {
              body = JSON.parse(raw);
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '无效的 JSON 请求体。' }));
              return;
            }
          }
        }
        const out = await dispatchApi(pathname, req.method || 'GET', body, req);
        res.writeHead(out.status, { 'Content-Type': out.contentType, ...out.headers });
        res.end(out.body);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });
  }

  return {
    manager,
    watcher,
    dispatchApi,
    createHttpServer,
    startBackground,
    stopBackground,
  };
}

const ROUTES = [
  { path: '/api/health', method: 'GET' },
  { path: '/api/state', method: 'GET' },
  { path: '/api/refresh', method: 'POST' },
  { path: '/api/config', method: 'GET' },
  { path: '/api/config', method: 'POST' },
  { path: '/api/queue', method: 'POST' },
  { path: '/api/queue/cancel', method: 'POST' },
  { path: '/api/session/reset', method: 'POST' },
  { path: '/api/session/override', method: 'POST' },
  { path: '/api/session/open', method: 'POST' },
  { path: '/api/history/clear', method: 'POST' },
  { path: '/api/history/cleanup', method: 'POST' },
  { path: '/api/topbar', method: 'POST' },
  { path: '/api/topbar-position', method: 'POST' },
  { path: '/api/reload', method: 'POST' },
  { path: '/api/dispatch/status', method: 'GET' },
];

async function startLoopbackControlServer(runtime, preferredPort) {
  const port = Number(process.env.PORT || preferredPort || 47890);
  const server = runtime.createHttpServer();
  await new Promise((resolveStart, rejectStart) => {
    const onError = (err) => rejectStart(err);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolveStart();
    });
  });
  return { server, port };
}

async function startWithSidecarSdk() {
  const runtime = createAgyFoldRuntime();
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => new Response(renderIndexHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));
  app.page('/styles.css', () => new Response(readWebAsset('styles.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));
  app.page('/shared.js', () => new Response(readWebAsset('shared.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));
  app.page('/app.js', () => new Response(readWebAsset('app.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));

  for (const route of ROUTES) {
    app.api(
      route.path,
      async (data, req) => {
        const out = await runtime.dispatchApi(route.path, route.method, data, req);
        return new Response(out.body, {
          status: out.status,
          contentType: out.contentType,
          headers: out.headers,
        });
      },
      route.method
    );
  }

  runtime.startBackground();
  try {
    const { port } = await startLoopbackControlServer(runtime, runtime.manager.getConfig().port);
    console.error(`[agyfold] Control API & SSE listening on http://127.0.0.1:${port}`);
  } catch (err) {
    console.error(`[agyfold] Control port unavailable (${err?.code || err?.message}); sidebar still active.`);
  }

  const cleanup = () => runtime.stopBackground();
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);

  app.run();
}

async function startStandalone() {
  const runtime = createAgyFoldRuntime({ isStandalone: true });
  runtime.startBackground();
  const { server, port } = await startLoopbackControlServer(
    runtime,
    runtime.manager.getConfig().port
  );
  console.log(`AgyFold running at http://127.0.0.1:${port}`);

  const shutdown = () => {
    runtime.stopBackground();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isMainModule = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
})();

if (isMainModule) {
  if (process.argv.includes('--standalone')) {
    startStandalone().catch((err) => {
      console.error('[agyfold] 启动失败:', err);
      process.exit(1);
    });
  } else {
    startWithSidecarSdk().catch((err) => {
      if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err.message).includes('sidecar_sdk')) {
        console.error('[agyfold] 未检测到 sidecar_sdk，切换为本地模式 (--standalone)');
        startStandalone().catch((standaloneErr) => {
          console.error('[agyfold] 启动失败:', standaloneErr);
          process.exit(1);
        });
      } else {
        console.error('[agyfold] 启动失败:', err);
        process.exit(1);
      }
    });
  }
}
