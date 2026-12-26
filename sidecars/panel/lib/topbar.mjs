import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, '..', 'web');
const HOST_ELEMENT_ID = 'agyfold-topbar-pill';
const PORTAL_ELEMENT_ID = 'agyfold-topbar-portal';
const MAX_BRIDGE_BODY_BYTES = 64 * 1024;
const TOPBAR_POLL_INTERVAL_MS = 3_000;
const MAX_POPOVER_SESSIONS = 20;
const TARGET_BACKOFF_BASE_MS = 5_000;
const TARGET_BACKOFF_MAX_MS = 60_000;

const LOOPBACK_WS_RE = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//i;
const LOOPBACK_HTTPS_RE = /^https:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const LOOPBACK_HTTP_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:\/|$)/i;
const APP_TITLE_RE = /(?:\bantigravity\b|\[SSH:\s*[^\]\r\n]+\])/i;

function readWidgetAsset(filename) {
  return readFileSync(join(WEB_DIR, filename), 'utf8');
}

function getDevToolsPortCandidates() {
  const explicit = String(process.env.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicit) return [explicit];

  const home = homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      candidates.push(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
    );
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config');
    candidates.push(join(xdg, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(xdg, 'antigravity', 'DevToolsActivePort'));
  }
  return candidates;
}

export function discoverDevToolsPort() {
  for (const filePath of getDevToolsPortCandidates()) {
    if (!existsSync(filePath)) continue;
    try {
      const firstLine = readFileSync(filePath, 'utf8').split(/\r?\n/)[0]?.trim() || '';
      if (!/^\d+$/.test(firstLine)) continue;
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, filePath };
      }
    } catch {
      // continue scanning candidates
    }
  }
  return null;
}

/**
 * Strict CDP main-window target filter: excludes devtools://, hidden data:text/html
 * blank/splash pages, child frames, and extension iframe views.
 */
export function isMainPageTarget(target, localHubPorts = null) {
  if (!target || target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!LOOPBACK_WS_RE.test(wsUrl)) return false;
  if (/^vscode-file:\/\/.*workbench/i.test(url)) return true;
  if (target.parentId || /[?&]extension(?:View|Variant)=/i.test(url)) return false;
  if (LOOPBACK_HTTPS_RE.test(url)) return true;
  const httpMatch = LOOPBACK_HTTP_RE.exec(url);
  if (!httpMatch) return false;
  const port = Number(httpMatch[1] || 0);
  return Boolean(
    (port > 0 && localHubPorts?.has(port)) || APP_TITLE_RE.test(String(target.title || ''))
  );
}

async function listPageTargets(port, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.filter((t) => isMainPageTarget(t));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.WebSocket !== 'function') {
      reject(new Error('当前 Node 运行时不支持 WebSocket。'));
      return;
    }
    let settled = false;
    const ws = new globalThis.WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('CDP 请求超时。'));
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        })
      );
    });

    ws.addEventListener('message', (event) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== 1) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // ignore
        }
        resolve(msg.result);
      } catch {
        // ignore unrelated frames
      }
    });

    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('CDP 连接失败。'));
    });
  });
}

// ---------------------------------------------------------------------------
// Localhost-only token-protected bridge server for the topbar popover
// ---------------------------------------------------------------------------

let bridgeServer = null;
let bridgePort = 0;
let bridgeToken = '';
let bridgeDispatchFn = null;

export function isLoopbackBridgeHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return true;
  return (
    raw === '127.0.0.1' ||
    raw.startsWith('127.0.0.1:') ||
    raw === 'localhost' ||
    raw.startsWith('localhost:') ||
    raw === '[::1]' ||
    raw.startsWith('[::1]:')
  );
}

export function isAllowedBridgeOrigin(originHeader) {
  const origin = String(originHeader || '').trim();
  if (!origin) return true;
  const lower = origin.toLowerCase();
  if (lower === 'null') return true;
  if (/^(vscode-webview|vscode-file|file|app|antigravity):\/\//.test(lower)) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '::1')
    );
  } catch {
    return false;
  }
}

export function verifyBridgeToken(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedBridgeOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AgyFold-Token');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Cache-Control', 'no-store');
}

export async function ensureBridgeServer(dispatchFn) {
  if (dispatchFn) bridgeDispatchFn = dispatchFn;
  if (bridgeServer && bridgePort > 0) {
    return { port: bridgePort, token: bridgeToken };
  }

  bridgeToken = randomBytes(32).toString('hex');
  bridgeServer = createServer(async (req, res) => {
    if (!isLoopbackBridgeHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本地 Host 请求。' }));
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedBridgeOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非可信来源请求。' }));
      return;
    }

    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const token = String(req.headers['x-agyfold-token'] || '');
    if (!verifyBridgeToken(token, bridgeToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效的桥接令牌。' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未知接口。' }));
      return;
    }

    let body = {};
    if (req.method === 'POST') {
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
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
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '无效的 JSON 请求体。' }));
          return;
        }
      }
    }

    if (!bridgeDispatchFn) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '桥接未初始化。' }));
      return;
    }

    try {
      const out = await bridgeDispatchFn(url.pathname, req.method || 'GET', body, null);
      res.writeHead(out.status || 200, {
        'Content-Type': out.contentType || 'application/json; charset=utf-8',
      });
      res.end(out.body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || '内部错误。' }));
    }
  });

  await new Promise((resolve, reject) => {
    bridgeServer.once('error', reject);
    bridgeServer.listen(0, '127.0.0.1', () => {
      const addr = bridgeServer.address();
      bridgePort = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });

  bridgeServer.unref?.();
  return { port: bridgePort, token: bridgeToken };
}

export function stopBridgeServer() {
  if (bridgeServer) {
    try {
      bridgeServer.close();
    } catch {
      // ignore
    }
    bridgeServer = null;
    bridgePort = 0;
    bridgeToken = '';
  }
}

// ---------------------------------------------------------------------------
// In-page dual Shadow DOM capsule (flow-docked) + portal popover
// ---------------------------------------------------------------------------

export function normalizeTopbarPayload(snapshot, bridge = {}) {
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  const history = Array.isArray(snapshot?.history) ? snapshot.history : [];
  const cfg = snapshot?.config || {};
  return {
    config: {
      softThreshold: Number(cfg.softThreshold || 180000),
      hardThreshold: Number(cfg.hardThreshold || 220000),
      backoffRatio: Number(cfg.backoffRatio || 1.15),
      cacheTtlSec: Number(cfg.cacheTtlSec || 300),
      cacheWarnAheadSec: Number(cfg.cacheWarnAheadSec || 60),
      minCachedTokens: Number(cfg.minCachedTokens ?? 50000),
      cacheExpireAction: cfg.cacheExpireAction === 'compact' ? 'compact' : 'notify',
      compactingTimeoutSec: Number(cfg.compactingTimeoutSec || 90),
      hookWaitTimeoutMs: Number(cfg.hookWaitTimeoutMs || 20000),
      enableDesktopNotify: cfg.enableDesktopNotify !== false,
      injectMode: cfg.injectMode === 'notify' ? 'notify' : 'userMessage',
      dispatchMode: String(cfg.dispatchMode || 'auto'),
    },
    softThreshold: Number(cfg.softThreshold || 180000),
    hardThreshold: Number(cfg.hardThreshold || 220000),
    bridgePort: Number(bridge?.port || 0),
    bridgeToken: String(bridge?.token || ''),
    history: history.slice(0, 50).map((h) => ({
      id: String(h.id || ''),
      conversationId: String(h.conversationId || ''),
      title: String(h.title || ''),
      projectName: String(h.projectName || ''),
      source: String(h.source || 'manual'),
      status: String(h.status || 'completed'),
      focus: String(h.focus || ''),
      finishedAt: Number(h.finishedAt || 0),
      beforeTokens: Number(h.beforeTokens || 0),
      afterTokens: h.afterTokens === null || h.afterTokens === undefined ? null : Number(h.afterTokens),
      savedTokens: h.savedTokens === null || h.savedTokens === undefined ? null : Number(h.savedTokens),
      savedRatio: h.savedRatio === null || h.savedRatio === undefined ? null : Number(h.savedRatio),
    })),
    historyStats: snapshot?.historyStats || {
      totalCompactions: history.length,
      measuredCount: 0,
      totalSavedTokens: 0,
      avgSavedRatio: 0,
    },
    sessions: sessions.slice(0, MAX_POPOVER_SESSIONS).map((s) => ({
      conversationId: String(s.conversationId || ''),
      shortId: String(s.shortId || String(s.conversationId || '').slice(0, 8)),
      product: String(s.product || 'desktop'),
      title: String(s.title || ''),
      projectId: String(s.projectId || ''),
      projectName: String(s.projectName || ''),
      state: String(s.state || 'IDLE'),
      compacted: Boolean(s.compacted),
      preCompactTokens: Number(s.preCompactTokens || 0),
      totalInputTokens: Number(s.totalInputTokens || 0),
      cachedTokens: Number(s.cachedTokens || 0),
      softThreshold: Number(s.softThreshold || cfg.softThreshold || 180000),
      hardThreshold: Number(s.hardThreshold || cfg.hardThreshold || 220000),
      effectiveHardThreshold: Number(s.effectiveHardThreshold || cfg.hardThreshold || 220000),
      autoCompact: s.autoCompact !== false,
      cacheExpireAction: s.cacheExpireAction === 'compact' ? 'compact' : s.cacheExpireAction === 'notify' ? 'notify' : (cfg.cacheExpireAction === 'compact' ? 'compact' : 'notify'),
      hasOverride: Boolean(s.hasOverride),
      override: s.override && typeof s.override === 'object' ? { ...s.override } : null,
      usagePct: Number(s.usagePct || 0),
      softTickPct: Number(s.softTickPct || 80),
      thresholdLevel: String(s.thresholdLevel || 'ok'),
      backoffActive: Boolean(s.backoffActive),
      backoffLevel: Number(s.backoffLevel || 0),
      cacheRemainingSec: Number(s.cacheRemainingSec || 0),
      cacheStatus: String(s.cacheStatus || 'none'),
      cacheAlertActive: Boolean(s.cacheAlertActive),
      lastCompactCommand: String(s.lastCompactCommand || '/compact'),
      lastDispatch: s.lastDispatch && typeof s.lastDispatch === 'object' ? { ...s.lastDispatch } : null,
      lastRequestAt: Number(s.lastRequestAt || 0),
      updatedAt: Number(s.updatedAt || 0),
      queue: Array.isArray(s.queue)
        ? s.queue.map((q) => ({
            id: String(q.id || ''),
            source: String(q.source || 'manual'),
            focus: String(q.focus || ''),
            command: String(q.command || '/compact'),
          }))
        : [],
    })),
  };
}

function getWidgetAssets() {
  const cssText = readWidgetAsset('topbar-widget.css');
  const sharedJs = readWidgetAsset('shared.js');
  const jsSource = readWidgetAsset('topbar-widget.js');
  const widgetHash = createHash('sha1')
    .update(cssText)
    .update('\0')
    .update(sharedJs)
    .update('\0')
    .update(jsSource)
    .digest('hex')
    .slice(0, 12);
  return { cssText, sharedJs, jsSource, widgetHash };
}

function buildProbeExpression() {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (!host || typeof host.__agyfoldProbe !== 'function') {
      return { alive: false };
    }
    return host.__agyfoldProbe();
  })()`;
}

function buildRebindAndSyncExpression(normalizedPayload) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (!host || typeof host.__agyfoldUpdateBridge !== 'function' || typeof host.__agyfoldSync !== 'function') {
      return { needMount: true };
    }
    host.__agyfoldUpdateBridge({ port: ${JSON.stringify(normalizedPayload.bridgePort)}, token: ${JSON.stringify(normalizedPayload.bridgeToken)} });
    return host.__agyfoldSync(${JSON.stringify(normalizedPayload)});
  })()`;
}

function buildIncrementalSyncExpression(normalizedPayload, widgetHash) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (!host || typeof host.__agyfoldSync !== 'function' || host.dataset.widgetHash !== ${JSON.stringify(widgetHash)}) {
      return { needMount: true };
    }
    return host.__agyfoldSync(${JSON.stringify(normalizedPayload)});
  })()`;
}

function buildFullMountExpression(normalizedPayload, assets) {
  const configJson = JSON.stringify({
    hostId: HOST_ELEMENT_ID,
    portalId: PORTAL_ELEMENT_ID,
    widgetHash: assets.widgetHash,
    cssText: assets.cssText,
    payload: normalizedPayload,
  });
  return `(() => {
${assets.sharedJs}
${assets.jsSource}
return mountAgyFoldTopbar(${configJson});
})()`;
}

function buildUnmountExpression() {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (host) {
      try { host.__agyfoldCleanup?.(); } catch {}
      host.remove();
    }
    const portal = document.getElementById(${JSON.stringify(PORTAL_ELEMENT_ID)});
    if (portal) portal.remove();
    return { removed: Boolean(host || portal) };
  })()`;
}

let syncTimer = null;
let cachedSnapshot = { sessions: [], config: {} };
let lastPayloadFingerprint = '';
const targetBackoff = new Map();

function canAttemptTarget(targetId, force) {
  if (force) return true;
  const entry = targetBackoff.get(targetId);
  if (!entry) return true;
  return Date.now() >= entry.nextAt;
}

function recordTargetSuccess(targetId) {
  targetBackoff.delete(targetId);
}

function recordTargetFailure(targetId) {
  const prev = targetBackoff.get(targetId);
  const failures = (prev?.failures || 0) + 1;
  const delay = Math.min(TARGET_BACKOFF_MAX_MS, TARGET_BACKOFF_BASE_MS * Math.pow(2, failures - 1));
  targetBackoff.set(targetId, { failures, nextAt: Date.now() + delay });
}

export async function syncTopbarNow({ enabled, snapshot, dispatchFn, force = false } = {}) {
  if (snapshot) cachedSnapshot = snapshot;

  const found = discoverDevToolsPort();
  if (!found) {
    return {
      ok: false,
      available: false,
      error: '未检测到 Antigravity DevToolsActivePort，暂无法在顶栏挂载。',
    };
  }

  const targets = await listPageTargets(found.port);
  if (!targets.length) {
    return { ok: false, available: true, error: '未找到可用的主窗口页面。' };
  }

  if (!enabled) {
    lastPayloadFingerprint = '';
    targetBackoff.clear();
    const unmountExpr = buildUnmountExpression();
    let successCount = 0;
    for (const target of targets) {
      try {
        await cdpEvaluate(target.webSocketDebuggerUrl, unmountExpr);
        successCount++;
      } catch {
        // ignore closed/reloading targets
      }
    }
    return { ok: successCount > 0, available: true, mountedTargets: successCount };
  }

  const bridge = await ensureBridgeServer(dispatchFn);
  const assets = getWidgetAssets();
  const normalized = normalizeTopbarPayload(cachedSnapshot, bridge);
  const fingerprint = JSON.stringify({ widgetHash: assets.widgetHash, normalized });
  const unchanged = !force && fingerprint === lastPayloadFingerprint;

  let fullMountExpr = '';
  const probeExpr = buildProbeExpression();

  let successCount = 0;
  for (const target of targets) {
    const tid = target.id || target.webSocketDebuggerUrl;
    if (!canAttemptTarget(tid, force)) continue;
    try {
      const probeRes = await cdpEvaluate(target.webSocketDebuggerUrl, probeExpr);
      const probe = probeRes?.result?.value;

      if (!force && probe?.alive && probe.widgetHash === assets.widgetHash) {
        if (probe.bridgePort !== bridge.port || !probe.hasToken) {
          // Hot rebind bridge credentials without tearing down DOM
          await cdpEvaluate(target.webSocketDebuggerUrl, buildRebindAndSyncExpression(normalized));
          recordTargetSuccess(tid);
          successCount++;
          continue;
        }
        if (unchanged) {
          recordTargetSuccess(tid);
          successCount++;
          continue;
        }
        const incRes = await cdpEvaluate(
          target.webSocketDebuggerUrl,
          buildIncrementalSyncExpression(normalized, assets.widgetHash)
        );
        if (incRes?.result?.value?.synced) {
          recordTargetSuccess(tid);
          successCount++;
          continue;
        }
      }

      if (!fullMountExpr) {
        fullMountExpr = buildFullMountExpression(normalized, assets);
      }
      await cdpEvaluate(target.webSocketDebuggerUrl, fullMountExpr);
      recordTargetSuccess(tid);
      successCount++;
    } catch {
      recordTargetFailure(tid);
    }
  }

  if (successCount > 0) {
    lastPayloadFingerprint = fingerprint;
  }

  return {
    ok: successCount > 0,
    available: true,
    mountedTargets: successCount,
  };
}

export function startTopbarLoop(getSnapshotFn, dispatchFn, { forceFirst = false } = {}) {
  stopTopbarLoop();
  if (dispatchFn) bridgeDispatchFn = dispatchFn;
  let pendingForce = Boolean(forceFirst);
  const run = async () => {
    const force = pendingForce;
    pendingForce = false;
    try {
      const snapshot = await getSnapshotFn();
      await syncTopbarNow({ enabled: true, snapshot, dispatchFn: bridgeDispatchFn, force });
    } catch {
      // ignore transient errors
    }
  };
  void run();
  syncTimer = setInterval(run, TOPBAR_POLL_INTERVAL_MS);
  syncTimer.unref?.();
}

export async function focusConversationInDesktop(conversationId) {
  const cleanId = String(conversationId || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId)) {
    return { ok: false, reason: 'invalid_conversation_id' };
  }
  const found = discoverDevToolsPort();
  if (!found) return { ok: false, reason: 'devtools_unavailable' };
  const targets = await listPageTargets(found.port);
  if (!targets.length) return { ok: false, reason: 'no_target' };

  const expr = `(() => {
    const id = ${JSON.stringify(cleanId)};
    const nextPath = '/c/' + id;
    if (window.location.pathname === nextPath) return { ok: true, same: true };
    const link = document.querySelector('a[href*="/c/' + id + '"]');
    if (link) {
      link.click();
      return { ok: true, via: 'link' };
    }
    const url = new URL(window.location.href);
    url.pathname = nextPath;
    window.history.pushState({}, '', url.toString());
    window.dispatchEvent(new PopStateEvent('popstate'));
    return { ok: true, via: 'pushState' };
  })()`;

  for (const target of targets) {
    try {
      const res = await cdpEvaluate(target.webSocketDebuggerUrl, expr);
      if (res?.result?.value?.ok) return { ok: true, ...res.result.value };
    } catch {
      // try next target
    }
  }
  return { ok: false, reason: 'navigation_failed' };
}

export function stopTopbarLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
