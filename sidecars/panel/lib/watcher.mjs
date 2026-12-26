import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractConversationMeta, readTranscriptSnapshot } from './transcript-parser.mjs';

const DEBOUNCE_MS = 300;
const SEED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SEED_MAX_SESSIONS = 10;
const FALLBACK_POLL_MS = 4000;

export function getDefaultGeminiDir() {
  const fromEnv = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.gemini');
}

export function getBrainRoots(geminiDir = getDefaultGeminiDir()) {
  return [
    join(geminiDir, 'antigravity', 'brain'),
    join(geminiDir, 'antigravity-cli', 'brain'),
    join(geminiDir, 'antigravity-ide', 'brain'),
  ];
}

function listRecentTranscripts(brainRoot, maxAgeMs = SEED_MAX_AGE_MS) {
  if (!existsSync(brainRoot)) return [];
  const results = [];
  const cutoff = Date.now() - maxAgeMs;
  let entries;
  try {
    entries = readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const candidate = join(brainRoot, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      if (st.mtimeMs >= cutoff) {
        results.push({ path: candidate, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore transient stat failures
    }
  }
  return results;
}

export class SessionTranscriptWatcher {
  /**
   * @param {object} options
   * @param {import('./queue-manager.mjs').SessionQueueManager} options.manager
   * @param {string} [options.geminiDir]
   * @param {number} [options.debounceMs]
   * @param {number} [options.pollIntervalMs]
   */
  constructor({
    manager,
    geminiDir = getDefaultGeminiDir(),
    debounceMs = DEBOUNCE_MS,
    pollIntervalMs = FALLBACK_POLL_MS,
  }) {
    this.manager = manager;
    this.geminiDir = geminiDir;
    this.debounceMs = debounceMs;
    this.pollIntervalMs = pollIntervalMs;
    /** @type {Array<import('node:fs').FSWatcher>} */
    this.watchers = [];
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.timers = new Map();
    /** @type {Map<string, { mtimeMs: number, size: number, hasTitle: boolean }>} */
    this.seen = new Map();
    this.pollTimer = null;
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    const roots = getBrainRoots(this.geminiDir);

    // Initial seed of recent conversations (within 24h)
    this.seedRecent(roots);

    // Watch each existing brain root recursively
    for (const root of roots) {
      if (!existsSync(root)) continue;
      try {
        const w = watch(root, { recursive: true }, (_eventType, filename) => {
          if (!filename) return;
          const rel = String(filename).replace(/\\/g, '/');
          if (!rel.endsWith('/transcript.jsonl') && rel !== 'transcript.jsonl') return;
          const fullPath = join(root, rel);
          this._scheduleRead(fullPath);
        });
        w.on('error', () => {
          // non-fatal; fallback polling keeps coverage active
        });
        this.watchers.push(w);
      } catch {
        // fs.watch recursive may fail on unsupported filesystems — polling still works
      }
    }

    // Light safety poll to catch newly created brain roots or missed watch events
    this.pollTimer = setInterval(() => {
      this._pollActiveFiles();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  seedRecent(roots = getBrainRoots(this.geminiDir)) {
    const all = [];
    for (const root of roots) {
      all.push(...listRecentTranscripts(root));
    }
    all.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of all.slice(0, SEED_MAX_SESSIONS)) {
      this._readFile(item.path, { isInitialSeed: true });
    }
  }

  _pollActiveFiles() {
    for (const root of getBrainRoots(this.geminiDir)) {
      for (const item of listRecentTranscripts(root, 30 * 60 * 1000)) {
        const prev = this.seen.get(item.path);
        if (!prev || item.mtimeMs > prev.mtimeMs) {
          this._readFile(item.path, { isInitialSeed: !prev });
        }
      }
    }
  }

  _scheduleRead(filePath) {
    const existing = this.timers.get(filePath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(filePath);
      this._readFile(filePath, { isInitialSeed: false });
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(filePath, timer);
  }

  _readFile(filePath, { isInitialSeed = false } = {}) {
    const meta = extractConversationMeta(filePath);
    if (!meta) return;

    const prev = this.seen.get(filePath);
    const includeTitle = !prev?.hasTitle;
    const snap = readTranscriptSnapshot(filePath, { includeTitle });
    if (!snap) return;

    // Ignore stale transcripts (>24h old) picked up for the first time by Windows fs.watch metadata events
    const isFirstSight = !prev;
    if (isFirstSight && !isInitialSeed && snap.mtimeMs < Date.now() - SEED_MAX_AGE_MS) {
      this.seen.set(filePath, {
        mtimeMs: snap.mtimeMs,
        size: snap.fileSize,
        hasTitle: true,
      });
      return;
    }

    if (prev && snap.mtimeMs === prev.mtimeMs && snap.fileSize === prev.size) {
      return;
    }
    this.seen.set(filePath, {
      mtimeMs: snap.mtimeMs,
      size: snap.fileSize,
      hasTitle: Boolean(prev?.hasTitle || snap.title),
    });

    this.manager.ingestTranscriptUpdate(meta.conversationId, snap, {
      product: meta.product,
      transcriptPath: filePath,
      isInitialSeed,
      isFirstSight,
    });
  }

  refreshNow() {
    const roots = getBrainRoots(this.geminiDir);
    const all = [];
    for (const root of roots) {
      all.push(...listRecentTranscripts(root));
    }
    all.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of all.slice(0, SEED_MAX_SESSIONS)) {
      this._readFile(item.path, { isInitialSeed: false });
    }
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
    this.started = false;
  }
}
