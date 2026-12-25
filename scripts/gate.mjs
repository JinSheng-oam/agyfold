#!/usr/bin/env node
/**
 * AgyFold Hook Gate — zero heavy imports, strict protojson output, millisecond Fail-Open.
 *
 * Usage (from hooks.json at plugin root):
 *   node scripts/gate.mjs pre | post | stop | session-start
 */
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = 47890;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const STDIN_TIMEOUT_MS = 400;

function resolvePort() {
  const envPort = Number(process.env.AGYFOLD_PORT || '');
  if (Number.isFinite(envPort) && envPort >= 1024 && envPort <= 65535) {
    return Math.round(envPort);
  }
  const configPath =
    String(process.env.AGYFOLD_CONFIG_PATH || '').trim() ||
    join(homedir(), '.config', 'agyfold', 'config.json');
  try {
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
      const p = Number(cfg?.port);
      if (Number.isFinite(p) && p >= 1024 && p <= 65535) {
        return Math.round(p);
      }
    }
  } catch {
    // ignore malformed config; fall back to default port
  }
  return DEFAULT_PORT;
}

function readStdinJson(stream = process.stdin, maxBytes = MAX_STDIN_BYTES, timeoutMs = STDIN_TIMEOUT_MS) {
  if (!stream || stream.isTTY) {
    return Promise.resolve(null);
  }
  return new Promise((resolveDone) => {
    const chunks = [];
    let total = 0;
    let overflowed = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off?.('data', onData);
      stream.off?.('end', finish);
      stream.off?.('error', finish);
      try {
        stream.pause?.();
      } catch {
        // ignore
      }
      if (overflowed || chunks.length === 0) {
        resolveDone(null);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!raw) {
        resolveDone(null);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolveDone(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      } catch {
        resolveDone(null);
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    const onData = (chunk) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        overflowed = true;
        finish();
        return;
      }
      chunks.push(buf);
    };

    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('error', finish);
    stream.resume?.();
  });
}

function postJson({ port, path, body, timeoutMs }) {
  return new Promise((resolveDone) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolveDone(val);
    };

    let payload;
    try {
      payload = JSON.stringify(body || {});
    } catch {
      done(null);
      return;
    }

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
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes <= 128 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            done(null);
            return;
          }
          try {
            done(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
    req.on('error', () => done(null));
    req.write(payload);
    req.end();
  });
}

function resolveRoute(argEvent, payloadEvent) {
  const raw = String(argEvent || payloadEvent || '').toLowerCase();
  if (raw === 'pre' || raw === 'preinvocation') {
    return { path: '/api/hook/pre', timeoutMs: 23_000 };
  }
  if (raw === 'post' || raw === 'postinvocation') {
    return { path: '/api/hook/post', timeoutMs: 1500 };
  }
  if (raw === 'stop') {
    return { path: '/api/hook/stop', timeoutMs: 1500 };
  }
  if (raw === 'session-start' || raw === 'sessionstart') {
    return { path: '/api/hook/session-start', timeoutMs: 1200 };
  }
  return null;
}

/**
 * Validates and sanitizes hookResponse so stdout is always strict protojson.
 */
export function sanitizeHookResponse(raw, routePath) {
  const hr = raw?.hookResponse;
  if (!hr || typeof hr !== 'object' || Array.isArray(hr)) return {};

  if (routePath === '/api/hook/stop') {
    if (hr.decision === 'continue') {
      const out = { decision: 'continue' };
      if (typeof hr.reason === 'string' && hr.reason) out.reason = hr.reason;
      return out;
    }
    return {};
  }

  // PreInvocation / PostInvocation / SessionStart
  const out = {};
  if (Array.isArray(hr.injectSteps) && hr.injectSteps.length > 0) {
    const cleanSteps = [];
    for (const step of hr.injectSteps) {
      if (!step || typeof step !== 'object') continue;
      if (typeof step.userMessage === 'string' && step.userMessage) {
        cleanSteps.push({ userMessage: step.userMessage });
      } else if (step.systemMessage && typeof step.systemMessage.systemMessage === 'string') {
        cleanSteps.push({ systemMessage: { systemMessage: step.systemMessage.systemMessage } });
      }
    }
    if (cleanSteps.length > 0) out.injectSteps = cleanSteps;
  }
  if (hr.terminationBehavior === 'terminate' || hr.terminationBehavior === 'force_continue') {
    out.terminationBehavior = hr.terminationBehavior;
  }
  return out;
}

export async function runGate({ argEvent = '', payload, port = resolvePort() } = {}) {
  const route = resolveRoute(argEvent, payload?.hookEventName);
  if (!route || !payload || typeof payload !== 'object') {
    return {};
  }
  const res = await postJson({
    port,
    path: route.path,
    body: payload,
    timeoutMs: route.timeoutMs,
  });
  return sanitizeHookResponse(res, route.path);
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
})();

if (isMain) {
  (async () => {
    const payload = await readStdinJson(process.stdin);
    const response = await runGate({
      argEvent: process.argv[2] || '',
      payload,
    });
    process.stdout.write(`${JSON.stringify(response)}\n`);
  })().catch(() => {
    process.stdout.write('{}\n');
    process.exitCode = 0;
  });
}
