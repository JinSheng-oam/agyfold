import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export const DEFAULT_TAIL_BYTES = 256 * 1024;
const TITLE_HEAD_BYTES = 16 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extracts `{ conversationId, product }` from an Antigravity transcript path.
 * Supports Windows and POSIX separators:
 *   ~/.gemini/<product>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 */
export function extractConversationMeta(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const match = normalized.match(
    /\/(antigravity(?:-cli|-ide)?)\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i
  );
  if (!match) return null;
  const productRaw = match[1].toLowerCase();
  const conversationId = match[2];
  if (!conversationId || conversationId.includes('..')) return null;
  if (!UUID_RE.test(conversationId) && !/^[A-Za-z0-9._-]{4,100}$/.test(conversationId)) {
    return null;
  }
  const product =
    productRaw === 'antigravity-cli'
      ? 'cli'
      : productRaw === 'antigravity-ide'
        ? 'ide'
        : 'desktop';
  return { conversationId, product };
}

function toSafeInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Extracts normalized token usage from a single parsed transcript JSON object.
 *
 * Verified live Antigravity transcript schema (PLANNER_RESPONSE / CHECKPOINT):
 *   input_tokens        -> UNCACHED input tokens
 *   cache_read_tokens   -> cached input tokens
 *   output_tokens       -> generated output tokens
 *   totalInputTokens    -> input_tokens + cache_read_tokens (+ cache_creation_tokens)
 *
 * Also supports Gemini `usageMetadata` and Anthropic Claude `usage` formats.
 */
export function extractUsageFromEntry(obj) {
  if (!obj || typeof obj !== 'object') return null;

  // 1. Native Antigravity flat fields (verified on local desktop & CLI transcripts)
  const hasNative =
    obj.input_tokens !== undefined ||
    obj.cache_read_tokens !== undefined ||
    obj.cache_creation_tokens !== undefined;
  if (hasNative) {
    const uncachedInput = toSafeInt(obj.input_tokens);
    const cachedTokens = toSafeInt(obj.cache_read_tokens);
    const cacheCreationTokens = toSafeInt(obj.cache_creation_tokens);
    const outputTokens = toSafeInt(obj.output_tokens);
    const totalInputTokens = uncachedInput + cachedTokens + cacheCreationTokens;
    if (totalInputTokens > 0 || outputTokens > 0) {
      return {
        format: 'antigravity',
        totalInputTokens,
        uncachedInputTokens: uncachedInput,
        cachedTokens,
        cacheCreationTokens,
        outputTokens,
        model: typeof obj.model === 'string' ? obj.model : '',
        timestampMs: parseTimestampMs(obj.created_at || obj.timestamp),
        stepIndex: Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : -1,
        type: String(obj.type || ''),
      };
    }
  }

  // 2. Gemini usageMetadata (promptTokenCount already includes cachedContentTokenCount)
  const meta = obj.usageMetadata || obj.usage_metadata;
  if (meta && typeof meta === 'object') {
    const promptTokens = toSafeInt(meta.promptTokenCount ?? meta.prompt_token_count);
    const cachedTokens = toSafeInt(meta.cachedContentTokenCount ?? meta.cached_content_token_count);
    const outputTokens = toSafeInt(meta.candidatesTokenCount ?? meta.candidates_token_count);
    const totalInputTokens = Math.max(promptTokens, cachedTokens);
    if (totalInputTokens > 0 || outputTokens > 0) {
      return {
        format: 'gemini',
        totalInputTokens,
        uncachedInputTokens: Math.max(0, totalInputTokens - cachedTokens),
        cachedTokens,
        cacheCreationTokens: 0,
        outputTokens,
        model: typeof obj.model === 'string' ? obj.model : '',
        timestampMs: parseTimestampMs(obj.created_at || obj.timestamp),
        stepIndex: Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : -1,
        type: String(obj.type || ''),
      };
    }
  }

  // 3. Claude / Anthropic usage object (input_tokens is uncached)
  const usage = obj.usage;
  if (usage && typeof usage === 'object') {
    const uncachedInput = toSafeInt(usage.input_tokens ?? usage.prompt_tokens);
    const cachedTokens = toSafeInt(
      usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.prompt_tokens_details?.cached_tokens
    );
    const cacheCreationTokens = toSafeInt(
      usage.cache_creation_input_tokens ?? usage.cache_creation_tokens
    );
    const outputTokens = toSafeInt(usage.output_tokens ?? usage.completion_tokens);
    // OpenAI prompt_tokens includes cached_tokens; Anthropic input_tokens does not
    const isOpenAiShape = usage.prompt_tokens !== undefined && usage.input_tokens === undefined;
    const totalInputTokens = isOpenAiShape
      ? Math.max(uncachedInput, cachedTokens)
      : uncachedInput + cachedTokens + cacheCreationTokens;
    if (totalInputTokens > 0 || outputTokens > 0) {
      return {
        format: isOpenAiShape ? 'openai' : 'claude',
        totalInputTokens,
        uncachedInputTokens: isOpenAiShape ? Math.max(0, totalInputTokens - cachedTokens) : uncachedInput,
        cachedTokens,
        cacheCreationTokens,
        outputTokens,
        model: typeof obj.model === 'string' ? obj.model : '',
        timestampMs: parseTimestampMs(obj.created_at || obj.timestamp),
        stepIndex: Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : -1,
        type: String(obj.type || ''),
      };
    }
  }

  return null;
}

/**
 * Regex fallback for partially written / corrupted JSONL lines.
 */
function extractUsageByRegex(line) {
  const inputMatch = line.match(/"input_tokens"\s*:\s*(\d+)/);
  const cacheMatch = line.match(/"cache_read(?:_input)?_tokens"\s*:\s*(\d+)/);
  const promptMatch = line.match(/"promptTokenCount"\s*:\s*(\d+)/);
  const geminiCacheMatch = line.match(/"cachedContentTokenCount"\s*:\s*(\d+)/);

  if (inputMatch || cacheMatch) {
    const uncached = inputMatch ? toSafeInt(inputMatch[1]) : 0;
    const cached = cacheMatch ? toSafeInt(cacheMatch[1]) : 0;
    const total = uncached + cached;
    if (total <= 0) return null;
    const outMatch = line.match(/"output_tokens"\s*:\s*(\d+)/);
    const tsMatch = line.match(/"created_at"\s*:\s*"([^"]+)"/);
    const stepMatch = line.match(/"step_index"\s*:\s*(\d+)/);
    const typeMatch = line.match(/"type"\s*:\s*"([^"]+)"/);
    return {
      format: 'regex',
      totalInputTokens: total,
      uncachedInputTokens: uncached,
      cachedTokens: cached,
      cacheCreationTokens: 0,
      outputTokens: outMatch ? toSafeInt(outMatch[1]) : 0,
      model: '',
      timestampMs: tsMatch ? parseTimestampMs(tsMatch[1]) : 0,
      stepIndex: stepMatch ? Number(stepMatch[1]) : -1,
      type: typeMatch ? typeMatch[1] : '',
    };
  }

  if (promptMatch) {
    const prompt = toSafeInt(promptMatch[1]);
    const cached = geminiCacheMatch ? toSafeInt(geminiCacheMatch[1]) : 0;
    const total = Math.max(prompt, cached);
    if (total <= 0) return null;
    const tsMatch = line.match(/"created_at"\s*:\s*"([^"]+)"/);
    return {
      format: 'regex-gemini',
      totalInputTokens: total,
      uncachedInputTokens: Math.max(0, total - cached),
      cachedTokens: cached,
      cacheCreationTokens: 0,
      outputTokens: 0,
      model: '',
      timestampMs: tsMatch ? parseTimestampMs(tsMatch[1]) : 0,
      stepIndex: -1,
      type: '',
    };
  }

  return null;
}

/**
 * Parses transcript text (typically the trailing 256KB slice) and returns the latest
 * usage snapshot, checkpoint signal, and whether the last planner step requested tools.
 */
export function parseTranscriptTail(text, { truncated = false } = {}) {
  const raw = String(text || '');
  if (!raw) return null;

  const lines = raw.split(/\r?\n/);
  // When tail-sliced, the very first line is usually cut mid-JSON — skip it.
  const startIdx = truncated && lines.length > 1 ? 1 : 0;

  let latestUsage = null;
  let latestCheckpoint = null;
  let latestPlannerStep = -1;
  let lastTimestampMs = 0;
  let lastStepIndex = -1;
  let lastPlannerHasToolCalls = null;
  let lastEntryType = '';

  for (let i = lines.length - 1; i >= startIdx; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;

    let obj = null;
    try {
      obj = JSON.parse(line);
    } catch {
      // Tolerate incomplete trailing line; try regex only if we still need usage
      if (!latestUsage) {
        const fallback = extractUsageByRegex(line);
        if (fallback) {
          latestUsage = fallback;
          if (!lastTimestampMs && fallback.timestampMs) {
            lastTimestampMs = fallback.timestampMs;
          }
        }
      }
      continue;
    }

    if (!obj || typeof obj !== 'object') continue;

    const ts = parseTimestampMs(obj.created_at || obj.timestamp);
    if (!lastTimestampMs && ts) lastTimestampMs = ts;

    const stepIdx = Number(obj.step_index);
    if (lastStepIndex < 0 && Number.isFinite(stepIdx)) {
      lastStepIndex = stepIdx;
    }

    const type = String(obj.type || '');
    if (!lastEntryType && type) {
      lastEntryType = type;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (Number.isFinite(stepIdx) && stepIdx > latestPlannerStep) {
        latestPlannerStep = stepIdx;
      }
      if (lastPlannerHasToolCalls === null) {
        lastPlannerHasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      }
    }

    if (!latestCheckpoint && type === 'CHECKPOINT') {
      latestCheckpoint = {
        stepIndex: Number.isFinite(stepIdx) ? stepIdx : -1,
        timestampMs: ts,
        usage: extractUsageFromEntry(obj),
      };
    }

    if (!latestUsage) {
      const usage = extractUsageFromEntry(obj);
      if (usage) {
        latestUsage = usage;
      }
    }

    if (latestUsage && latestCheckpoint && lastPlannerHasToolCalls !== null && lastTimestampMs) {
      break;
    }
  }

  if (!latestUsage && !latestCheckpoint && !lastTimestampMs) {
    return null;
  }

  const isPostCheckpoint = Boolean(
    latestCheckpoint &&
      latestCheckpoint.stepIndex >= 0 &&
      latestCheckpoint.stepIndex > latestPlannerStep
  );

  return {
    usage: latestUsage,
    checkpoint: latestCheckpoint,
    isPostCheckpoint,
    lastTimestampMs,
    lastStepIndex,
    lastEntryType,
    lastPlannerHasToolCalls,
  };
}

function cleanTitleText(raw) {
  let text = String(raw || '');
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 42) {
    return `${text.slice(0, 41)}…`;
  }
  return text;
}

/**
 * Reads up to `tailBytes` (default 256KB) from the end of a transcript file safely.
 * Never loads large multi-MB transcripts fully into memory.
 */
export function readTranscriptSnapshot(filePath, { tailBytes = DEFAULT_TAIL_BYTES, includeTitle = false } = {}) {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const stat = fstatSync(fd);
    const size = stat.size;
    if (size <= 0) return null;

    const readLen = Math.min(size, Math.max(4096, tailBytes));
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, offset);
    const tailText = buf.subarray(0, bytesRead).toString('utf8');
    const parsed = parseTranscriptTail(tailText, { truncated: offset > 0 });
    if (!parsed) return null;

    let title = '';
    if (includeTitle) {
      const headLen = Math.min(size, TITLE_HEAD_BYTES);
      const headBuf = offset === 0 && readLen >= headLen ? buf.subarray(0, headLen) : Buffer.allocUnsafe(headLen);
      const headBytes = offset === 0 && readLen >= headLen ? headLen : readSync(fd, headBuf, 0, headLen, 0);
      const headText = headBuf.subarray(0, headBytes).toString('utf8');
      const lines = headText.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj?.type === 'USER_INPUT' && obj?.content) {
            title = cleanTitleText(obj.content);
            if (title) break;
          }
        } catch {
          // first user line might exceed head buffer — fallback regex
          const match = trimmed.match(/<USER_REQUEST>\\n?([\s\S]*?)\\n?<\/USER_REQUEST>/i);
          if (match) {
            title = cleanTitleText(match[1].replace(/\\n/g, ' '));
            if (title) break;
          }
        }
      }
    }

    return {
      ...parsed,
      title,
      fileSize: size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    // Windows file lock / transient missing file: silently skip until next watch tick
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
