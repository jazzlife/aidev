/**
 * Gemini runtime — the Antigravity CLI (`agy`) on the user's Google subscription,
 * driven over the Agent Client Protocol (`agy acp`).
 *
 * One `agy acp` process per turn, like Codex and OpenCode: each turn can carry a
 * different specialist prompt and aidev-tools MCP context, and both are session
 * settings in ACP. A new conversation is `session/new`; a later turn is
 * `session/resume` (restores without replaying the transcript). Model, thinking
 * level and mode are `session/set_config_option`. Tool approvals come in as
 * `session/request_permission` and go through the same permission gateway as
 * Claude's (`permission_request` → the user's answer, 55 s).
 */

import crypto from 'node:crypto';

import { aidevToolsService, composeAgentInstructions, sanitizeAidevOptions } from '@/modules/aidev-tools/index.js';
import { createNotificationEvent, notifyRunFailed, notifyRunStopped, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import { AcpClient, initializeAcp } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import { resolveGeminiModel } from '@/modules/providers/list/gemini/gemini-models.provider.js';
import { GeminiTranscriptFolder, mapGeminiTool } from '@/modules/providers/list/gemini/gemini-transcript.js';
import { providerUsageLimitsService } from '@/modules/providers/services/provider-usage-limits.service.js';
import { appendFilesInputTag, appendImagesInputTag, buildClaudeUserContent } from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  ProviderUsageLimit,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

const PROVIDER = 'gemini' as const;

/** How long a tool approval waits for the user before it is refused (same as Claude's). */
const TOOL_APPROVAL_TIMEOUT_MS = Number.parseInt(process.env.GEMINI_TOOL_APPROVAL_TIMEOUT_MS || '', 10) || 55_000;

/** How long an abort waits for agy to wind the cancelled turn down before the process is killed. */
const ABORT_SETTLE_TIMEOUT_MS = 10_000;

/** agy needs some text in a prompt; an attachment-only turn gets this. */
const IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/** App permission modes → agy session modes. Bypass is the `--dangerously-skip-permissions` flag, not a mode. */
const MODE_BY_PERMISSION: Record<string, string> = {
  default: 'default',
  acceptEdits: 'accept-edits',
  auto: 'auto',
  plan: 'plan',
};

/**
 * Tells a usage-limit refusal from any other failure. agy reports it as text
 * ("5-hour usage limit reached", "quota exhausted", RESOURCE_EXHAUSTED).
 * Used by this runtime and the Gemini side-turn client.
 */
export function isGeminiUsageLimit(message: string): boolean {
  return /usage limit|limit reached|quota|rate[_ ]limit|resource[_ ]exhausted|too many requests/i.test(message);
}

/**
 * A quota notice agy sends as the turn's answer instead of an error (2026-12-07, a None-project chat:
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h7m57s."):
 * the run ended as a success, so neither the usage-limit hold nor the handoff happened. Matched against the whole
 * last text of the turn, strictly — an answer that merely talks about quotas is not one. Exported for its test.
 */
export function parseGeminiQuotaReply(text: string, now = Date.now()): ProviderUsageLimit | null {
  const match = /^\s*(?:⚠\uFE0F?\s*)?Individual quota reached\.[^\n]*?(?:Resets in\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?\.?)?\s*$/i.exec(text);
  if (!match) return null;
  const [hours, minutes, seconds] = [match[1], match[2], match[3]].map((part) => Number(part) || 0);
  const wait = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return { type: 'unknown', resetsAt: wait > 0 ? now + wait : null };
}

/** The limit window a refusal names, for the drawer and the handoff. */
function readUsageLimit(message: string): ProviderUsageLimit {
  if (/5-hour|five[- ]hour/i.test(message)) return { type: 'five_hour', resetsAt: null };
  if (/weekly|7-day|seven[- ]day/i.test(message)) return { type: 'seven_day', resetsAt: null };
  return { type: 'unknown', resetsAt: null };
}

/** A sign-in that no longer works (the turn cannot run until the user signs in again). */
function isGeminiAuthFailure(message: string): boolean {
  return /sign in|log ?in|unauthenticated|not authenticated|authentication required|invalid_grant|credentials/i.test(message);
}

type PendingApproval = {
  resolve: (decision: (ProviderPermissionDecision & { cancelled?: boolean }) | null) => void;
  sessionId: string | null;
  toolName: string;
  input: unknown;
  receivedAt: Date;
};

type ActiveGeminiSession = {
  client: AcpClient;
  providerSessionId: string | null;
  status: 'running' | 'aborted' | 'completed';
  abortController: AbortController;
  startedAt: string;
  /** Resolves once the run is over and its process has exited. */
  settled: Promise<void>;
};

const activeGeminiSessions = new Map<string, ActiveGeminiSession>();
const pendingApprovals = new Map<string, PendingApproval>();

function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isSSEStreamWriter || ws.isWebSocketWriter) {
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Gemini] Error sending message:', error);
  }
}

/**
 * Matches one stored allow/deny entry (`Bash`, `Bash(git status:*)`, `mcp__x__y`)
 * against a mapped tool call — the same rule format the Claude runtime and the
 * permission UI use.
 */
function matchesToolPermission(entry: unknown, toolName: string, input: unknown): boolean {
  if (typeof entry !== 'string' || !entry) {
    return false;
  }
  if (entry === toolName) {
    return true;
  }
  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const command = typeof (input as AnyRecord)?.command === 'string' ? String((input as AnyRecord).command).trim() : '';
    return Boolean(command) && command.startsWith(bashMatch[1]);
  }
  return false;
}

/** Waits for the user's answer to one approval card; null on timeout, `{cancelled}` when the turn is aborted. */
function waitForToolApproval(
  requestId: string,
  metadata: Omit<PendingApproval, 'resolve'>,
  signal: AbortSignal,
  onCancel: (reason: string) => void,
): Promise<(ProviderPermissionDecision & { cancelled?: boolean }) | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (decision: (ProviderPermissionDecision & { cancelled?: boolean }) | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      pendingApprovals.delete(requestId);
      resolve(decision);
    };
    const timer = setTimeout(() => {
      onCancel('timeout');
      finish(null);
    }, TOOL_APPROVAL_TIMEOUT_MS);
    const onAbort = () => {
      onCancel('cancelled');
      finish({ allow: false, cancelled: true });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    pendingApprovals.set(requestId, { ...metadata, resolve: finish });
  });
}

type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] };

const toEnvList = (env: Record<string, string> | undefined) => Object.entries(env ?? {}).map(([name, value]) => ({ name, value: String(value) }));

/**
 * The turn's MCP servers in ACP form: the platform's aidev-tools server (its tools
 * are gated server-side, so they are approved here without a card) plus the
 * routed agent's own servers. Session-scoped — nothing is written to the user's
 * mcp_config.json.
 */
function buildMcpServers(aidev: ReturnType<typeof sanitizeAidevOptions>): AcpMcpServer[] {
  const servers: AcpMcpServer[] = [];
  const platformMcp = aidevToolsService.getMcpServerConfig(aidev ? { runId: aidev.runId, targetId: aidev.target?.id ?? null, agent: aidev.agent.name, delegation: Boolean(aidev.delegation), memorySessionId: aidev.sessionMemory?.sessionId } : undefined);
  if (platformMcp) {
    servers.push({ name: 'aidev-tools', command: platformMcp.command, args: platformMcp.args, env: toEnvList({ ...platformMcp.env, AIDEV_ENGINE: PROVIDER }) });
  }
  for (const [name, spec] of Object.entries(aidev?.agent.mcpServers ?? {})) {
    servers.push('url' in spec
      ? { type: 'http', name, url: spec.url, headers: [] }
      : { name, command: spec.command, args: spec.args ?? [], env: toEnvList(spec.env) });
  }
  return servers;
}

/** What the `<images_input>` block tells agy: the images came with the message, the paths are only for history. */
const INLINE_IMAGES_NOTE = 'The images listed below are already attached to this message. Do not read these files again, and do not mention this block or the file paths unless the user asks about them.';

/**
 * The prompt as ACP content blocks: text, plus each image as a base64 block. agy replays a conversation without its
 * image blocks, so the accepted images' paths also ride in an `<images_input>` block the history folds back.
 */
async function buildPromptBlocks(command: string, options: AnyRecord, workingDirectory: string): Promise<AnyRecord[]> {
  const filesText = appendFilesInputTag(command, options.files);
  const accepted: AnyRecord[] = [];
  const images = Array.isArray(options.images) ? options.images as AnyRecord[] : [];
  const out: AnyRecord[] = [];
  // one image at a time: a refused one is skipped without shifting the next one's `uri`
  for (const descriptor of images) {
    const block = (await buildClaudeUserContent('', [descriptor], workingDirectory)).find((item) => item.type === 'image');
    if (!block || block.type !== 'image') {
      continue;
    }
    accepted.push(descriptor);
    const imagePath = typeof descriptor?.path === 'string' ? descriptor.path : null;
    out.push({
      type: 'image',
      data: block.source.data,
      mimeType: block.source.media_type,
      ...(imagePath ? { uri: `file://${encodeURI(imagePath)}` } : {}),
    });
  }
  const promptText = appendImagesInputTag(!filesText.trim() && out.length ? IMAGE_ONLY_PROMPT : filesText, accepted, INLINE_IMAGES_NOTE);
  return [{ type: 'text', text: promptText }, ...out];
}

async function queryGemini(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const { sessionId, sessionSummary, cwd, projectPath, model, effort, toolsSettings } = options;
  const permissionMode: string = options.permissionMode || 'default';
  const workingDirectory = cwd || projectPath || process.cwd();
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  const resolvedModel = await context.resolveResumeModel(sessionId, model);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && allowedEfforts.includes(effort) ? effort : null;
  // a family (gemini-hydrogen) runs its newest listed version (2026-12-13); a listed version runs as named
  const agyModel = await resolveGeminiModel(resolvedModel);

  const aidev = sanitizeAidevOptions(options.aidev);
  const mcpServers = buildMcpServers(aidev);
  const skipPermissions = permissionMode === 'bypassPermissions' || Boolean(toolsSettings?.skipPermissions);
  const allowedTools: unknown[] = Array.isArray(toolsSettings?.allowedTools) ? [...toolsSettings.allowedTools] : [];
  const disallowedTools: unknown[] = Array.isArray(toolsSettings?.disallowedTools) ? toolsSettings.disallowedTools : [];

  const abortController = new AbortController();
  let capturedSessionId: string | null = providerSessionId;
  const sessionKey = () => sessionId || capturedSessionId || null;
  let markSettled = () => {};
  const settled = new Promise<void>((resolve) => { markSettled = resolve; });
  let blockingUsageLimit: ProviderUsageLimit | null = null;
  let failure: Error | null = null;

  const folder = new GeminiTranscriptFolder({
    mode: 'live',
    sessionId: sessionId || capturedSessionId || null,
    mcpServerNames: mcpServers.map((server) => server.name),
  });
  // the turn's last streamed answer, for a quota notice sent as the answer (parseGeminiQuotaReply)
  let lastReply = '';
  let replyOpen = false;
  const emit = (messages: ReturnType<GeminiTranscriptFolder['apply']>) => {
    for (const message of messages) {
      if (message.kind === 'stream_delta') {
        lastReply = replyOpen ? lastReply + (message.content ?? '') : message.content ?? '';
        replyOpen = true;
      } else if (message.kind !== 'stream_end') {
        replyOpen = false;
      }
      sendMessage(ws, message);
    }
  };
  const emitNotification = (event: ReturnType<typeof createNotificationEvent>) => {
    notifyUserIfEnabled({ userId: ws?.userId || null, writer: ws, event } as never);
  };

  const agentEnv = options.agentCliEnv && typeof options.agentCliEnv === 'object' ? options.agentCliEnv as Record<string, string> : undefined;
  const client = new AcpClient({ cwd: workingDirectory, args: skipPermissions ? ['--dangerously-skip-permissions'] : [], env: agentEnv });
  // A cancelled turn normally ends with `stopReason: cancelled`; one that does not
  // within the grace period is killed, which also ends the pending `session/prompt`.
  abortController.signal.addEventListener('abort', () => {
    setTimeout(() => { void client.close(500); }, ABORT_SETTLE_TIMEOUT_MS).unref?.();
  }, { once: true });

  const registerSession = () => {
    const key = sessionKey();
    if (!key) return;
    activeGeminiSessions.set(key, {
      client,
      providerSessionId: capturedSessionId,
      status: 'running',
      abortController,
      startedAt: new Date().toISOString(),
      settled,
    });
  };

  client.onNotification((method, params) => {
    if (method !== 'session/update' || abortController.signal.aborted) {
      return;
    }
    emit(folder.apply((params as AnyRecord)?.update));
  });

  client.onRequest(async (method, params) => {
    if (method !== 'session/request_permission') {
      throw Object.assign(new Error(`Method not supported: ${method}`), { code: -32601 });
    }
    const request = (params ?? {}) as AnyRecord;
    const toolCall = (request.toolCall ?? {}) as AnyRecord;
    const permissionOptions = Array.isArray(request.options) ? request.options as AnyRecord[] : [];
    const pick = (kinds: string[]) => permissionOptions.find((option) => kinds.includes(String(option.kind)))?.optionId;
    const allowOnce = pick(['allow_once']) ?? pick(['allow_always']) ?? 'allow';
    const allowAlways = pick(['allow_always']);
    const reject = pick(['reject_once']) ?? pick(['reject_always']) ?? 'deny';
    const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } });

    // A tool row the stream has not shown yet is shown before its approval card.
    emit(folder.apply({ ...toolCall, sessionUpdate: 'tool_call' }));
    const { toolName, toolInput } = mapGeminiTool(toolCall, mcpServers.map((server) => server.name));

    if (abortController.signal.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (skipPermissions || toolName.startsWith('mcp__aidev-tools__')) {
      return selected(allowOnce);
    }
    if (disallowedTools.some((entry) => matchesToolPermission(entry, toolName, toolInput))) {
      return selected(reject);
    }
    if (allowedTools.some((entry) => matchesToolPermission(entry, toolName, toolInput))) {
      return selected(allowOnce);
    }

    const requestId = crypto.randomUUID();
    const appSessionId = sessionId || capturedSessionId || null;
    sendMessage(ws, createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input: toolInput, sessionId: appSessionId, provider: PROVIDER }));
    emitNotification(createNotificationEvent({
      provider: PROVIDER,
      sessionId: appSessionId,
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName, sessionName: sessionSummary },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `gemini:permission:${appSessionId || 'none'}:${requestId}`,
    } as never));

    const decision = await waitForToolApproval(
      requestId,
      { sessionId: appSessionId, toolName, input: toolInput, receivedAt: new Date() },
      abortController.signal,
      (reason) => sendMessage(ws, createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: appSessionId, provider: PROVIDER })),
    );
    if (!decision) {
      return selected(reject);
    }
    if (decision.cancelled) {
      return { outcome: { outcome: 'cancelled' } };
    }
    // Announced on the run stream so a replay after a refresh does not bring the answered card back.
    sendMessage(ws, createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: appSessionId, provider: PROVIDER }));
    if (!decision.allow) {
      return selected(reject);
    }
    if (typeof decision.rememberEntry === 'string' && !allowedTools.includes(decision.rememberEntry)) {
      allowedTools.push(decision.rememberEntry);
    }
    return selected(decision.rememberEntry && allowAlways ? allowAlways : allowOnce);
  });

  try {
    await initializeAcp(client);
    const meta = aidev ? { antigravity: { systemPrompt: { append: composeAgentInstructions(aidev) } } } : undefined;
    if (aidev) {
      console.log(`[Gemini] aidev routing: agent=${aidev.agent.name} v${aidev.agent.version ?? '?'} lessons=${aidev.lessons.length} knowledge=${aidev.knowledgeDigest?.length ?? 0}ch target=${aidev.target?.name ?? '-'} run=${aidev.runId ?? '-'}`);
    }

    if (providerSessionId) {
      await client.request('session/resume', { sessionId: providerSessionId, cwd: workingDirectory, mcpServers, ...(meta ? { _meta: meta } : {}) });
      registerSession();
    } else {
      const created = await client.request<AnyRecord>('session/new', { cwd: workingDirectory, mcpServers, ...(meta ? { _meta: meta } : {}) });
      capturedSessionId = typeof created?.sessionId === 'string' ? created.sessionId : null;
      if (!capturedSessionId) {
        throw new Error('Gemini did not return a session id.');
      }
      registerSession();
      if (!sessionId) {
        folder.sessionId = capturedSessionId;
      }
      ws.setSessionId?.(capturedSessionId);
      sendMessage(ws, createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: PROVIDER }));
    }

    const acpSessionId = capturedSessionId as string;
    if (agyModel) {
      await client.request('session/set_config_option', { sessionId: acpSessionId, configId: 'model', value: agyModel })
        .catch((error: unknown) => console.warn(`[Gemini] model ${agyModel} not applied:`, error instanceof Error ? error.message : error));
    }
    if (resolvedEffort) {
      await client.request('session/set_config_option', { sessionId: acpSessionId, configId: 'thought_level', value: resolvedEffort })
        .catch((error: unknown) => console.warn(`[Gemini] thinking level ${resolvedEffort} not applied:`, error instanceof Error ? error.message : error));
    }
    await client.request('session/set_mode', { sessionId: acpSessionId, modeId: MODE_BY_PERMISSION[permissionMode] ?? 'default' })
      .catch((error: unknown) => console.warn('[Gemini] mode not applied:', error instanceof Error ? error.message : error));

    const prompt = await buildPromptBlocks(command, options, workingDirectory);
    const result = await client.request<AnyRecord>('session/prompt', { sessionId: acpSessionId, prompt }, 0);
    emit(folder.flush());

    const usage = (result?.usage ?? {}) as AnyRecord;
    const contextUsage = folder.contextUsage;
    if (contextUsage && !abortController.signal.aborted) {
      sendMessage(ws, createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget: {
          used: contextUsage.used,
          total: contextUsage.size,
          inputTokens: Number(usage.inputTokens) || 0,
          outputTokens: Number(usage.outputTokens) || 0,
          breakdown: { input: Number(usage.inputTokens) || 0, output: Number(usage.outputTokens) || 0 },
        },
        sessionId: sessionId || capturedSessionId || null,
        provider: PROVIDER,
      }));
    }

    if (result?.stopReason === 'refusal') {
      failure = new Error('Gemini refused to continue this turn.');
    }
  } catch (error) {
    if (!abortController.signal.aborted) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
  } finally {
    const aborted = abortController.signal.aborted || activeGeminiSessions.get(sessionKey() || '')?.status === 'aborted';
    if (!aborted) {
      emit(folder.flush());
    }
    await client.close(aborted ? ABORT_SETTLE_TIMEOUT_MS : 3_000);

    // An aborted run's terminal `complete` (aborted: true) is sent by the abort handler.
    if (!aborted) {
      const appSessionId = sessionId || capturedSessionId || null;
      if (failure) {
        const message = failure.message;
        console.error('[Gemini] Error:', message);
        const installed = await context.isProviderInstalled().catch(() => true);
        const content = !installed
          ? 'Gemini (Antigravity CLI) is not installed on this runtime.'
          : isGeminiAuthFailure(message) && !isGeminiUsageLimit(message)
            ? `Gemini sign-in is required: ${message}`
            : message;
        sendMessage(ws, createNormalizedMessage({ kind: 'error', content, sessionId: appSessionId, provider: PROVIDER }));
        if (isGeminiUsageLimit(message)) {
          blockingUsageLimit = readUsageLimit(message);
          providerUsageLimitsService.recordBlock(PROVIDER, blockingUsageLimit);
        }
        notifyRunFailed({ userId: ws?.userId || null, provider: PROVIDER, sessionId: appSessionId, sessionName: sessionSummary, error: failure });
      } else if (parseGeminiQuotaReply(lastReply)) {
        // the answer is agy's quota notice: held and handed over like a refusal
        blockingUsageLimit = parseGeminiQuotaReply(lastReply);
        providerUsageLimitsService.recordBlock(PROVIDER, blockingUsageLimit!);
        notifyRunFailed({ userId: ws?.userId || null, provider: PROVIDER, sessionId: appSessionId, sessionName: sessionSummary, error: new Error(lastReply.trim()) });
      } else {
        providerUsageLimitsService.recordClear(PROVIDER);
        notifyRunStopped({ userId: ws?.userId || null, provider: PROVIDER, sessionId: appSessionId, sessionName: sessionSummary, stopReason: 'completed' });
      }
      sendMessage(ws, createCompleteMessage({
        provider: PROVIDER,
        sessionId: appSessionId,
        actualSessionId: capturedSessionId || appSessionId,
        exitCode: failure ? 1 : 0,
        usageLimit: blockingUsageLimit,
        modelVersion: agyModel,
      }));
    }

    const session = activeGeminiSessions.get(sessionKey() || '');
    if (session) {
      session.status = session.status === 'aborted' ? 'aborted' : 'completed';
    }
    markSettled();
  }
}

/**
 * Stops a running turn: `session/cancel` lets agy end the turn cleanly (the
 * conversation keeps what was done), and the process is closed after it — or
 * killed if it does not wind down within the grace period.
 */
async function abortGeminiSession(sessionId: string): Promise<boolean> {
  const session = activeGeminiSessions.get(sessionId);
  if (!session || session.status !== 'running') {
    return false;
  }
  session.status = 'aborted';
  if (session.providerSessionId) {
    session.client.notify('session/cancel', { sessionId: session.providerSessionId });
  }
  session.abortController.abort();

  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    session.settled,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, ABORT_SETTLE_TIMEOUT_MS + 2_000); }),
  ]);
  clearTimeout(timer);
  return true;
}

function resolveToolApproval(requestId: string, decision: ProviderPermissionDecision): void {
  pendingApprovals.get(requestId)?.resolve(decision);
}

function listPendingApprovals(sessionId: string): unknown[] {
  const pending: unknown[] = [];
  for (const [requestId, approval] of pendingApprovals.entries()) {
    if (approval.sessionId === sessionId) {
      pending.push({ requestId, toolName: approval.toolName, input: approval.input, sessionId, receivedAt: approval.receivedAt });
    }
  }
  return pending;
}

/** Used by the providers module's GeminiProvider to run, abort and answer approvals for agy turns. */
export const geminiRuntime = {
  run: queryGemini,
  abort: abortGeminiSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: listPendingApprovals,
  },
};

// Drop finished runs after half an hour; the timer must not keep tests or scripts alive.
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of activeGeminiSessions.entries()) {
    if (session.status !== 'running' && now - new Date(session.startedAt).getTime() > 30 * 60_000) {
      activeGeminiSessions.delete(id);
    }
  }
}, 5 * 60_000);
completedSessionCleanupTimer.unref?.();
