import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONNECT_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const CONVERSATION_SERVICE_PREFIX = '/product.v1.ConversationService/';
const MAX_TITLE_PAGES = 5;

function isLsRunStatusBusy(rawStatus) {
  const s = String(rawStatus || '').trim().toUpperCase();
  return (
    s === 'CASCADE_RUN_STATUS_RUNNING' ||
    s === 'CASCADE_RUN_STATUS_CANCELING' ||
    s === 'RUN_STATE_RUNNING' ||
    s === 'RUN_STATE_CANCELLING'
  );
}

function isStepWaitingOrRunning(step) {
  const st = String(step?.status || '').trim().toUpperCase();
  return st.includes('RUNNING') || st.includes('WAITING') || st.includes('PENDING');
}

function isCompactUserInputStep(step) {
  const ui = step?.userInput;
  if (!ui || typeof ui !== 'object') return false;
  const items = Array.isArray(ui.items) ? ui.items : [];
  for (const entry of items) {
    const sc = entry?.item?.slashCommand?.info || entry?.slashCommand?.info;
    if (String(sc?.name || '').trim().toLowerCase() === 'compact') return true;
    if (/^\s*\/compact\b/i.test(String(entry?.text || ''))) return true;
  }
  return /^\s*\/compact\b/i.test(String(ui.userResponse || ''));
}

function findSummaryParentId(summary) {
  return String(
    summary?.rootConversationId ||
      summary?.parentConversationId ||
      summary?.trajectoryMetadata?.rootConversationId ||
      summary?.trajectoryMetadata?.parentConversationId ||
      ''
  ).trim();
}

export function resolveLsEndpoint(env = process.env) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim().replace(/^https?:\/\//i, '');
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return null;
  // Strictly allow loopback LS addresses only
  const hostOnly = addr.split('/')[0];
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(hostOnly)) {
    return null;
  }
  return {
    baseUrl: `http://${hostOnly}`,
    csrfToken: csrf,
  };
}

export function resolveAgentApiPath() {
  const binName = process.platform === 'win32' ? 'agentapi.bat' : 'agentapi';
  const candidate = join(homedir(), '.gemini', 'antigravity', 'bin', binName);
  return existsSync(candidate) ? candidate : '';
}

export function getDispatcherStatus(env = process.env) {
  const ls = resolveLsEndpoint(env);
  const agentApi = resolveAgentApiPath();
  return {
    hasLsEnv: Boolean(ls),
    hasAgentApi: Boolean(agentApi),
  };
}

export async function callLocalLsRpc(method, body = {}, timeoutMs = 5000, env = process.env) {
  const ep = resolveLsEndpoint(env);
  if (!ep) {
    const err = new Error('ls_unavailable');
    err.code = 'LS_UNAVAILABLE';
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const res = await fetch(`${ep.baseUrl}${CONNECT_SERVICE_PREFIX}${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': ep.csrfToken,
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 120)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads user-visible project names from `<geminiDir>/config/projects/*.json`.
 * Strictly read-only; returns a lowercased-projectId -> name Map.
 */
export function loadProjectNames({ geminiDir = '' } = {}) {
  const base = geminiDir
    ? String(geminiDir).trim()
    : String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  const projectsDir = join(base, 'config', 'projects');
  const names = new Map();
  if (!existsSync(projectsDir)) return names;

  let entries;
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return names;
  }

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    try {
      const raw = readFileSync(join(projectsDir, ent.name), 'utf8');
      const data = JSON.parse(raw);
      const id = String(data?.id || '').trim().toLowerCase();
      const name = String(data?.name || '').trim().slice(0, 80);
      if (id && name) names.set(id, name);
    } catch {
      // ignore unreadable or malformed project definition
    }
  }
  return names;
}

/**
 * Fetches authoritative conversation metadata (title & project mapping) from
 * Antigravity's local `ConversationService/ListConversations` endpoint.
 * Returns a lowercased-id -> `{ title, projectId, projectName, isArchived }` Map,
 * or `null` if the local LS endpoint is unavailable or unreachable.
 */
export async function fetchConversationMeta({
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = 4000,
  pageSize = 100,
  geminiDir = '',
} = {}) {
  const ep = resolveLsEndpoint(env);
  if (!ep || typeof fetchFn !== 'function') return null;

  const projectNames = loadProjectNames({ geminiDir });
  const metaMap = new Map();
  let pageToken = '';
  const clampedPageSize = Math.max(1, Math.min(100, Math.round(Number(pageSize) || 100)));

  try {
    for (let page = 0; page < MAX_TITLE_PAGES; page += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
      let data;
      try {
        const body = { pageSize: clampedPageSize, includeArchived: true };
        if (pageToken) body.pageToken = pageToken;
        const res = await fetchFn(`${ep.baseUrl}${CONVERSATION_SERVICE_PREFIX}ListConversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': ep.csrfToken,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!res?.ok) return metaMap.size > 0 ? metaMap : null;
        data = await res.json();
      } finally {
        clearTimeout(timer);
      }

      const list = Array.isArray(data?.conversations) ? data.conversations : [];
      for (const conv of list) {
        const id = String(conv?.id || '').trim().toLowerCase();
        if (!id) continue;
        const title = (
          String(conv?.annotations?.title || '').trim() ||
          String(conv?.state?.summary || '').trim()
        ).slice(0, 120);
        const projectId = String(conv?.metadata?.projectId || '').trim();
        const projectName =
          projectId === 'outside-of-project'
            ? '未归属项目'
            : projectId
              ? projectNames.get(projectId.toLowerCase()) || projectId.slice(0, 8)
              : '';
        metaMap.set(id, {
          title,
          projectId,
          projectName,
          isArchived: Boolean(conv?.annotations?.archived),
        });
      }

      const nextToken = String(data?.nextPageToken || '').trim();
      if (!nextToken || list.length === 0) break;
      pageToken = nextToken;
    }
    return metaMap;
  } catch {
    return metaMap.size > 0 ? metaMap : null;
  }
}

/**
 * Returns true when conversation metadata identifies a child/subagent conversation.
 */
export function isSubagentMetadata(meta) {
  const parent = String(meta?.parentConversationId || '').trim().toLowerCase();
  const id = String(meta?.id || '').trim().toLowerCase();
  return Boolean(parent && parent !== id);
}

/**
 * Fetches a single conversation's metadata via `ConversationService/GetConversation`
 * so unknown sessions (omitted from `ListConversations`) can be reliably identified
 * as child/subagent conversations. Returns `null` when unavailable or not found.
 */
export async function fetchConversationDetail(
  conversationId,
  { env = process.env, fetchFn = globalThis.fetch, timeoutMs = 4000 } = {}
) {
  const cleanId = String(conversationId || '').trim();
  const ep = resolveLsEndpoint(env);
  if (!cleanId || !ep || typeof fetchFn !== 'function') return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const res = await fetchFn(`${ep.baseUrl}${CONVERSATION_SERVICE_PREFIX}GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ep.csrfToken,
      },
      body: JSON.stringify({ conversationId: cleanId }),
      signal: controller.signal,
    });
    if (!res?.ok) return null;
    const conv = await res.json();
    const id = String(conv?.id || cleanId).trim();
    const md = conv?.metadata || {};
    return {
      id,
      parentConversationId: String(md.parentConversationId || '').trim(),
      rootConversationId: String(md.rootConversationId || '').trim(),
      projectId: String(md.projectId || '').trim(),
      title: (
        String(conv?.annotations?.title || '').trim() ||
        String(conv?.state?.summary || '').trim()
      ).slice(0, 120),
      isArchived: Boolean(conv?.annotations?.archived),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches authoritative user-visible conversation titles from Antigravity's local
 * `ConversationService/ListConversations` endpoint (`annotations.title`, falling
 * back to `state.summary` when empty). Returns a lowercased-id -> title Map,
 * or `null` if the local LS endpoint is unavailable or unreachable.
 */
export async function fetchConversationTitles(options = {}) {
  const metaMap = await fetchConversationMeta(options);
  if (!metaMap) return null;
  const titles = new Map();
  for (const [id, info] of metaMap.entries()) {
    if (info?.title) titles.set(id, info.title);
  }
  return titles;
}

/**
 * Dispatches native `/compact` via local Language Server Connect RPC using host-injected
 * `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN`.
 *
 * Atomic pre-flight checks:
 * 1. Target exists, is a main conversation, is IDLE, and has no running subagents;
 * 2. Last live step isn't running/waiting/already compacted/already queued for /compact;
 * 3. Preserves `userConfig` and `userAgentSpec` to keep Prompt Cache prefix intact;
 * 4. Confirms system `compact` slash command exists before sending `SendUserCascadeMessage`.
 */
export async function dispatchNativeCompactViaLsRpc({
  conversationId,
  focus = '',
  env = process.env,
  callLsRpcFn = null,
  timeoutMs = 8000,
} = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) {
    return { ok: false, status: 'skipped', reason: 'missing_conversation_id' };
  }
  const rpc = callLsRpcFn || ((m, b, t) => callLocalLsRpc(m, b, t, env));
  if (!callLsRpcFn && !resolveLsEndpoint(env)) {
    return { ok: false, status: 'unsupported', reason: 'ls_unavailable' };
  }

  let allTraj;
  try {
    allTraj = await rpc('GetAllCascadeTrajectories', {}, 4000);
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      reason: `list_failed:${String(err?.message || err).slice(0, 100)}`,
    };
  }

  const summaries =
    allTraj?.trajectorySummaries && typeof allTraj.trajectorySummaries === 'object'
      ? allTraj.trajectorySummaries
      : {};
  const targetLower = cleanId.toLowerCase();
  let matchedId = '';
  let targetSummary = null;
  for (const [id, sum] of Object.entries(summaries)) {
    if (String(id).toLowerCase() === targetLower) {
      matchedId = id;
      targetSummary = sum;
      break;
    }
  }
  if (!matchedId || !targetSummary) {
    return { ok: false, status: 'skipped', reason: 'conversation_not_found' };
  }

  const ownParent = findSummaryParentId(targetSummary).toLowerCase();
  if (ownParent && ownParent !== targetLower) {
    return { ok: false, status: 'skipped', reason: 'not_main_conversation' };
  }
  if (isLsRunStatusBusy(targetSummary.status)) {
    return { ok: false, status: 'skipped', reason: 'main_running' };
  }
  for (const [id, sum] of Object.entries(summaries)) {
    if (String(id).toLowerCase() === targetLower) continue;
    if (findSummaryParentId(sum).toLowerCase() === targetLower && isLsRunStatusBusy(sum?.status)) {
      return { ok: false, status: 'skipped', reason: 'subagent_running' };
    }
  }

  let cascadeConfig = null;
  let customAgentSpec = null;
  const stepCount = Math.max(0, Number(targetSummary.stepCount || 0));
  const rawLastUiIdx = Number(targetSummary.lastUserInputStepIndex);
  const stepOffset =
    Number.isFinite(rawLastUiIdx) && rawLastUiIdx >= 0
      ? Math.floor(rawLastUiIdx)
      : Math.max(0, stepCount - 30);

  if (stepCount > 0) {
    try {
      const stepsRes = await rpc(
        'GetCascadeTrajectorySteps',
        {
          cascadeId: matchedId,
          stepOffset,
          verbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
        },
        5000
      );
      const steps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
      let lastLiveStep = null;
      let lastUserInputStep = null;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const st = steps[i];
        if (!st || String(st.status || '').toUpperCase().includes('REVERTED')) continue;
        if (isStepWaitingOrRunning(st)) {
          return { ok: false, status: 'skipped', reason: 'step_busy_or_waiting' };
        }
        if (!lastLiveStep) lastLiveStep = st;
        if (!lastUserInputStep && st.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
          lastUserInputStep = st;
        }
      }
      if (lastLiveStep?.type === 'CORTEX_STEP_TYPE_CHECKPOINT') {
        return { ok: false, status: 'skipped', reason: 'already_compacted' };
      }
      if (lastUserInputStep) {
        if (isCompactUserInputStep(lastUserInputStep) && lastLiveStep === lastUserInputStep) {
          return { ok: false, status: 'skipped', reason: 'compact_already_queued' };
        }
        cascadeConfig =
          lastUserInputStep.userInput?.userConfig ||
          lastUserInputStep.userInput?.lastUserConfig ||
          null;
        customAgentSpec = lastUserInputStep.userInput?.userAgentSpec || null;
      }
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        reason: `steps_failed:${String(err?.message || err).slice(0, 100)}`,
      };
    }
  }

  let compactCmd = null;
  try {
    const slashRes = await rpc('GetSlashCommands', { cascadeId: matchedId }, 4000);
    const commands = Array.isArray(slashRes?.commands) ? slashRes.commands : [];
    compactCmd =
      commands.find((cmd) => {
        const info = cmd?.info || cmd;
        const name = String(info?.name || '').trim().toLowerCase();
        const type = info?.type;
        const isSystem =
          type === undefined ||
          type === null ||
          type === 1 ||
          String(type).toUpperCase() === 'SLASH_COMMAND_TYPE_SYSTEM';
        return name === 'compact' && isSystem;
      }) || null;
  } catch {
    return { ok: false, status: 'unsupported', reason: 'slash_commands_unavailable' };
  }
  if (!compactCmd) {
    return { ok: false, status: 'unsupported', reason: 'compact_command_unavailable' };
  }

  const slashInfo =
    compactCmd.info && typeof compactCmd.info === 'object'
      ? compactCmd.info
      : { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' };

  const cleanFocus = String(focus || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  const items = [{ item: { slashCommand: { info: slashInfo } } }];
  if (cleanFocus) {
    items.push({ text: cleanFocus });
  }

  const sendBody = {
    cascadeId: matchedId,
    items,
    ...(cascadeConfig ? { cascadeConfig } : {}),
    ...(customAgentSpec ? { customAgentSpec } : {}),
  };

  try {
    await rpc('SendUserCascadeMessage', sendBody, Math.max(2000, timeoutMs));
    return {
      ok: true,
      status: 'triggered',
      reason: 'dispatched',
      method: 'lsRpc',
      cascadeId: matchedId,
      hasPreservedConfig: Boolean(cascadeConfig),
    };
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      reason: String(err?.message || err || 'rpc_failed').slice(0, 160),
    };
  }
}

/**
 * Fallback via official Antigravity `agentapi send-message --as-user` CLI (sidecar-only).
 */
export function dispatchCompactViaAgentApi({ conversationId, focus = '', timeoutMs = 8000 } = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId || !/^[A-Za-z0-9._-]+$/.test(cleanId)) {
    return Promise.resolve({ ok: false, status: 'skipped', reason: 'invalid_conversation_id' });
  }
  const bin = resolveAgentApiPath();
  if (!bin) {
    return Promise.resolve({ ok: false, status: 'unsupported', reason: 'agentapi_unavailable' });
  }
  const cleanFocus = String(focus || '')
    .replace(/[\r\n&|<>^%`"$]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
  const message = cleanFocus ? `/compact ${cleanFocus}` : '/compact';

  return new Promise((resolve) => {
    const args = ['send-message', '--as-user', cleanId, message];
    const isWinBat = process.platform === 'win32' && /\.bat$/i.test(bin);
    const cmd = isWinBat ? 'cmd.exe' : bin;
    const finalArgs = isWinBat ? ['/d', '/s', '/c', bin, ...args] : args;

    execFile(cmd, finalArgs, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          status: 'failed',
          reason: String(stderr || err.message || 'agentapi_failed').trim().slice(0, 160),
        });
        return;
      }
      resolve({
        ok: true,
        status: 'triggered',
        reason: 'dispatched',
        method: 'agentapi',
        cascadeId: cleanId,
      });
    });
  });
}
