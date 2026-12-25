#!/usr/bin/env node
/**
 * Lightweight CLI helper used by the `/fold` skill and terminal workflows.
 *
 * Usage:
 *   node scripts/fold-cli.mjs enqueue [focus text...] [--id <conversationId>] [--source skill|cache|manual]
 *   node scripts/fold-cli.mjs status [--id <conversationId>]
 *   node scripts/fold-cli.mjs cancel [--id <conversationId>] [--task <taskId>]
 *   node scripts/fold-cli.mjs reset [--id <conversationId>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

function resolvePort() {
  const envPort = Number(process.env.AGYFOLD_PORT || '');
  if (Number.isFinite(envPort) && envPort >= 1024 && envPort <= 65535) {
    return Math.round(envPort);
  }
  const cfgPath =
    String(process.env.AGYFOLD_CONFIG_PATH || '').trim() ||
    join(homedir(), '.config', 'agyfold', 'config.json');
  try {
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const p = Number(cfg?.port);
      if (Number.isFinite(p) && p >= 1024 && p <= 65535) return Math.round(p);
    }
  } catch {
    // ignore
  }
  return 47890;
}

function callApi(port, method, path, body) {
  return new Promise((resolveDone, rejectDone) => {
    const payload = body !== undefined ? JSON.stringify(body) : '';
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
        timeout: 2500,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolveDone({ status: res.statusCode, data: parsed });
          } catch {
            rejectDone(new Error('Invalid JSON response from AgyFold Sidecar.'));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('AgyFold Sidecar request timed out.'));
    });
    req.on('error', rejectDone);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] || 'enqueue';
  const rest = args.slice(1);
  let conversationId = process.env.AGYFOLD_CONVERSATION_ID || '';
  let source = 'skill';
  let taskId = '';
  const focusParts = [];

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--id' && rest[i + 1]) {
      conversationId = rest[++i];
    } else if (token === '--source' && rest[i + 1]) {
      source = rest[++i];
    } else if (token === '--task' && rest[i + 1]) {
      taskId = rest[++i];
    } else {
      focusParts.push(token);
    }
  }

  return { cmd, conversationId, source, taskId, focus: focusParts.join(' ').trim() };
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  return v >= 1000 ? `${(v / 1000).toFixed(v >= 100000 ? 0 : 1)}K` : `${v}`;
}

async function main() {
  const { cmd, conversationId, source, taskId, focus } = parseArgs(process.argv);
  const port = resolvePort();

  try {
    if (cmd === 'status') {
      const { data } = await callApi(port, 'GET', '/api/state');
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      const target = conversationId
        ? list.filter((s) => s.conversationId === conversationId || s.conversationId.startsWith(conversationId))
        : list.slice(0, 5);
      if (target.length === 0) {
        console.log('AgyFold: 暂无匹配会话');
        return;
      }
      for (const s of target) {
        const cacheInfo =
          s.cachedTokens > 0 ? `cache ${fmtTokens(s.cachedTokens)} (${s.cacheRemainingSec}s)` : 'no cache';
        const qInfo = s.queue?.length ? ` · 队列 ${s.queue.length}` : '';
        console.log(
          `[${s.state}] ${s.shortId} · ${fmtTokens(s.totalInputTokens)} / ${fmtTokens(s.effectiveHardThreshold)} · ${cacheInfo}${qInfo}`
        );
      }
      return;
    }

    if (cmd === 'cancel') {
      const { data } = await callApi(port, 'POST', '/api/queue/cancel', { conversationId, taskId });
      console.log(data?.ok ? 'AgyFold: 已取消队列任务' : `AgyFold: ${data?.error || '取消失败'}`);
      return;
    }

    if (cmd === 'reset') {
      const { data } = await callApi(port, 'POST', '/api/session/reset', { conversationId });
      console.log(data?.ok ? 'AgyFold: 已重置会话状态' : `AgyFold: ${data?.error || '重置失败'}`);
      return;
    }

    // Default: enqueue
    const { data } = await callApi(port, 'POST', '/api/queue', {
      conversationId,
      source,
      focus,
    });
    if (!data?.ok) {
      console.log(`AgyFold: 入队失败 (${data?.error || 'unknown'})`);
      process.exitCode = 1;
      return;
    }
    const cmdText = data.task?.command || '/compact';
    if (data.immediate) {
      console.log(`AgyFold: 当前会话空闲，已入队并可立即执行：${cmdText}`);
    } else {
      console.log(`AgyFold: 已加入压缩队列（第 ${data.queueLength} 位），本轮结束后触发：${cmdText}`);
    }
  } catch {
    // Fail-Open graceful fallback message
    const fallback = focus ? `/compact ${focus}` : '/compact';
    console.log(`AgyFold Sidecar 未运行（已放行）。可直接执行：${fallback}`);
  }
}

main();
