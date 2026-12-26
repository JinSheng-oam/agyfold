import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  port: 47890,
  softThreshold: 180000,
  hardThreshold: 220000,
  backoffRatio: 1.15,
  cacheTtlSec: 300,
  cacheWarnAheadSec: 60,
  minCachedTokens: 50000,
  cacheExpireAction: 'notify', // 'notify' | 'compact'
  compactingTimeoutSec: 90,
  hookWaitTimeoutMs: 20000,
  enableDesktopNotify: true,
  autoInjectCompact: true,
  injectMode: 'userMessage', // 'userMessage' | 'notify'
  dispatchMode: 'auto', // 'auto' | 'lsRpc' | 'agentapi' | 'hook' | 'notify'
  showTopbar: false,
  topbarMode: 'auto-left', // 'auto-left' | 'auto-right' | 'custom'
  topbarOffsetX: 0,
  sessionOverrides: {},
});

const MAX_HISTORY_ENTRIES = 200;
const MAX_SESSION_OVERRIDES = 100;

export function getConfigDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  const envDir = String(process.env.AGYFOLD_CONFIG_DIR || '').trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), '.config', 'agyfold');
}

export function getConfigFilePath(overridePath) {
  if (overridePath) return resolve(overridePath);
  const envPath = String(process.env.AGYFOLD_CONFIG_PATH || '').trim();
  if (envPath) return resolve(envPath);
  return join(getConfigDir(), 'config.json');
}

export function getHistoryFilePath(overrideDir) {
  return join(getConfigDir(overrideDir), 'history.json');
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampFloat(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.max(min, Math.min(max, num)) * 100) / 100;
}

export function normalizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const port = clampInt(src.port ?? base.port, 1024, 65535, DEFAULT_CONFIG.port);
  const softThreshold = clampInt(
    src.softThreshold ?? base.softThreshold,
    1000,
    5_000_000,
    DEFAULT_CONFIG.softThreshold
  );
  const rawHard = clampInt(
    src.hardThreshold ?? base.hardThreshold,
    1000,
    5_000_000,
    DEFAULT_CONFIG.hardThreshold
  );
  const hardThreshold = Math.max(softThreshold, rawHard);
  const backoffRatio = clampFloat(
    src.backoffRatio ?? base.backoffRatio,
    1.05,
    2.5,
    DEFAULT_CONFIG.backoffRatio
  );
  const cacheTtlSec = clampInt(
    src.cacheTtlSec ?? base.cacheTtlSec,
    30,
    7200,
    DEFAULT_CONFIG.cacheTtlSec
  );
  const cacheWarnAheadSec = clampInt(
    src.cacheWarnAheadSec ?? base.cacheWarnAheadSec,
    5,
    Math.max(5, cacheTtlSec - 1),
    Math.min(DEFAULT_CONFIG.cacheWarnAheadSec, cacheTtlSec - 1)
  );
  const minCachedTokens = clampInt(
    src.minCachedTokens ?? base.minCachedTokens,
    0,
    5_000_000,
    DEFAULT_CONFIG.minCachedTokens
  );
  const cacheExpireAction =
    src.cacheExpireAction === 'compact' || src.cacheExpireAction === 'notify'
      ? src.cacheExpireAction
      : base.cacheExpireAction === 'compact'
        ? 'compact'
        : 'notify';
  const compactingTimeoutSec = clampInt(
    src.compactingTimeoutSec ?? base.compactingTimeoutSec,
    15,
    600,
    DEFAULT_CONFIG.compactingTimeoutSec
  );
  const hookWaitTimeoutMs = clampInt(
    src.hookWaitTimeoutMs ?? base.hookWaitTimeoutMs,
    1000,
    23000,
    DEFAULT_CONFIG.hookWaitTimeoutMs
  );
  const enableDesktopNotify =
    typeof src.enableDesktopNotify === 'boolean'
      ? src.enableDesktopNotify
      : Boolean(base.enableDesktopNotify);
  const autoInjectCompact =
    typeof src.autoInjectCompact === 'boolean'
      ? src.autoInjectCompact
      : Boolean(base.autoInjectCompact);
  const injectMode =
    src.injectMode === 'notify' || src.injectMode === 'userMessage'
      ? src.injectMode
      : base.injectMode === 'notify'
        ? 'notify'
        : 'userMessage';
  const rawDispatch = String(src.dispatchMode ?? base.dispatchMode ?? 'auto');
  const dispatchMode =
    rawDispatch === 'auto' ||
    rawDispatch === 'lsRpc' ||
    rawDispatch === 'agentapi' ||
    rawDispatch === 'hook' ||
    rawDispatch === 'notify'
      ? rawDispatch
      : 'auto';
  const showTopbar =
    typeof src.showTopbar === 'boolean' ? src.showTopbar : Boolean(base.showTopbar);
  const rawTopbarMode = String(src.topbarMode ?? base.topbarMode ?? 'auto-left');
  const topbarMode =
    rawTopbarMode === 'auto-left' || rawTopbarMode === 'auto-right' || rawTopbarMode === 'custom'
      ? rawTopbarMode
      : 'auto-left';
  const topbarOffsetX = clampInt(
    src.topbarOffsetX ?? base.topbarOffsetX,
    -2000,
    4000,
    DEFAULT_CONFIG.topbarOffsetX
  );
  const rawOverrides =
    src.sessionOverrides !== undefined ? src.sessionOverrides : base.sessionOverrides;
  const sessionOverrides = normalizeSessionOverrides(rawOverrides);

  return {
    port,
    softThreshold,
    hardThreshold,
    backoffRatio,
    cacheTtlSec,
    cacheWarnAheadSec,
    minCachedTokens,
    cacheExpireAction,
    compactingTimeoutSec,
    hookWaitTimeoutMs,
    enableDesktopNotify,
    autoInjectCompact,
    injectMode,
    dispatchMode,
    showTopbar,
    topbarMode,
    topbarOffsetX,
    sessionOverrides,
  };
}

export function normalizeSessionOverrideEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  if (raw.softThreshold !== undefined && raw.softThreshold !== null && raw.softThreshold !== '') {
    out.softThreshold = clampInt(raw.softThreshold, 1000, 5_000_000, DEFAULT_CONFIG.softThreshold);
  }
  if (raw.hardThreshold !== undefined && raw.hardThreshold !== null && raw.hardThreshold !== '') {
    out.hardThreshold = clampInt(raw.hardThreshold, 1000, 5_000_000, DEFAULT_CONFIG.hardThreshold);
  }
  if (out.softThreshold !== undefined && out.hardThreshold !== undefined && out.hardThreshold < out.softThreshold) {
    out.hardThreshold = out.softThreshold;
  }
  if (typeof raw.autoCompact === 'boolean') {
    out.autoCompact = raw.autoCompact;
  }
  if (raw.cacheExpireAction === 'compact' || raw.cacheExpireAction === 'notify') {
    out.cacheExpireAction = raw.cacheExpireAction;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeSessionOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  const entries = Object.entries(raw);
  for (const [rawId, val] of entries) {
    const id = String(rawId || '').trim();
    if (!id || id.length > 100) continue;
    const normalized = normalizeSessionOverrideEntry(val);
    if (!normalized) continue;
    result[id] = normalized;
    if (Object.keys(result).length >= MAX_SESSION_OVERRIDES) break;
  }
  return result;
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    renameSync(tmpPath, filePath);
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    writeFileSync(filePath, payload, 'utf8');
  }
}

export function loadConfig(configPath) {
  const path = getConfigFilePath(configPath);
  if (!existsSync(path)) {
    return { ...DEFAULT_CONFIG };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return normalizeConfig(parsed, DEFAULT_CONFIG);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(partial, current = DEFAULT_CONFIG, configPath) {
  const path = getConfigFilePath(configPath);
  const next = normalizeConfig(partial, current);
  atomicWriteJson(path, next);
  return next;
}

function normalizeHistoryItem(item) {
  if (!item || typeof item !== 'object') return null;
  const conversationId = String(item.conversationId || '').trim();
  if (!conversationId) return null;
  const beforeTokens = clampInt(item.beforeTokens, 0, 100_000_000, 0);
  const afterTokens =
    item.afterTokens === null || item.afterTokens === undefined
      ? null
      : clampInt(item.afterTokens, 0, 100_000_000, 0);
  const savedTokens =
    afterTokens !== null && beforeTokens > 0 ? Math.max(0, beforeTokens - afterTokens) : null;
  const savedRatio =
    savedTokens !== null && beforeTokens > 0
      ? Math.round((savedTokens / beforeTokens) * 1000) / 10
      : null;

  return {
    id: String(item.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    conversationId,
    title: String(item.title || '').slice(0, 80),
    projectName: String(item.projectName || '').slice(0, 80),
    source: ['manual', 'auto', 'cache', 'skill', 'detected'].includes(item.source)
      ? item.source
      : 'manual',
    status: ['completed', 'timeout', 'backoff', 'reset', 'notified'].includes(item.status)
      ? item.status
      : 'completed',
    focus: String(item.focus || '').slice(0, 300),
    startedAt: clampInt(item.startedAt, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    finishedAt: clampInt(item.finishedAt, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    beforeTokens,
    afterTokens,
    savedTokens,
    savedRatio,
    backoffLevel: clampInt(item.backoffLevel, 0, 50, 0),
  };
}

export function dedupeHistory(entries, { removeAnomalies = false } = {}) {
  const seenDetected = new Set();
  const out = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const item = normalizeHistoryItem(raw);
    if (!item) continue;
    if (removeAnomalies && item.source === 'detected' && item.beforeTokens === 0 && !item.title) {
      continue;
    }
    if (item.source === 'detected') {
      const key = `${item.conversationId.toLowerCase()}::${item.startedAt}`;
      if (seenDetected.has(key)) continue;
      seenDetected.add(key);
    }
    out.push(item);
  }
  return out.slice(0, MAX_HISTORY_ENTRIES);
}

export function loadHistory(configDir) {
  const path = getHistoryFilePath(configDir);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.history) ? parsed.history : [];
    return list.map(normalizeHistoryItem).filter(Boolean).slice(0, MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

export function saveHistory(entries, configDir) {
  const path = getHistoryFilePath(configDir);
  const normalized = (Array.isArray(entries) ? entries : [])
    .map(normalizeHistoryItem)
    .filter(Boolean)
    .slice(0, MAX_HISTORY_ENTRIES);
  atomicWriteJson(path, normalized);
  return normalized;
}
