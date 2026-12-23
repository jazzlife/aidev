/**
 * OpenAI Codex SDK Integration
 * =============================
 *
 * This module provides integration with the OpenAI Codex SDK for non-interactive
 * chat sessions. It mirrors the Claude runtime adapter for consistency.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - codexRuntime.abort(sessionId) - Cancel an active session
 */

import { Codex } from '@openai/codex-sdk';
import type { ModelReasoningEffort, Thread, ThreadOptions } from '@openai/codex-sdk';

import { agentInstructionParts, aidevToolsService, composeAgentInstructions, sanitizeAidevOptions } from '@/modules/aidev-tools/index.js';
import {
  appendFilesInputTag,
  buildCodexInputItems,
  codexCheckSandboxMode,
  codexCliOptions,
  codexSandboxConfig,
  normalizeImageDescriptors,
  createCompleteMessage,
  createNormalizedMessage,
  noteCodexTurnError,
} from '@/shared/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { resolveCodexModel } from '@/modules/providers/list/codex/codex-models.provider.js';
import { providerUsageLimitsService } from '@/modules/providers/services/provider-usage-limits.service.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';

type ActiveCodexSession = {
  thread: Thread;
  codex: Codex;
  status: 'running' | 'aborted' | 'completed';
  abortController: AbortController;
  startedAt: string;
  /** Resolves once the run is over and its `codex exec` process has exited. */
  settled: Promise<void>;
};

/**
 * How long an abort waits for the aborted `codex exec` to exit. The process
 * holds the thread's writer lock until it exits, so a turn resumed on the same
 * thread before then fails with "thread ... already has an active writer".
 */
const ABORT_SETTLE_TIMEOUT_MS = 10_000;

const activeCodexSessions = new Map<string, ActiveCodexSession>();

/**
 * The instructions each thread was last told, part by part (agentInstructionParts). A thread reads the developer
 * instructions of its first turn only; when Codex compacts it, it reads those of the turn that did. In memory: after a
 * restart, or for a forked thread, all of them go in once more.
 */
const toldInstructions = new Map<string, string[]>();

/**
 * What a resumed thread has to be told before its next turn: the parts that are new or changed since `before`, and the
 * headings that no longer apply (the remote PC of an earlier command). Null when nothing changed.
 */
export function changedInstructions(before: string[] | undefined, now: string[]): string | null {
  const title = (part: string) => part.split('\n', 1)[0].replace(/^#+\s*/, '');
  const changed = now.filter((part) => !before?.includes(part));
  const titles = new Set(now.map(title));
  const dropped = (before ?? []).map(title).filter((entry) => !titles.has(entry));
  if (!changed.length && !dropped.length) return null;
  return [
    '# 지시문 갱신\n이번 명령부터 적용한다. 아래 지시문은 앞서 받은 같은 제목의 지시문을 대신한다(전문 agent도 하나뿐이다).',
    ...(dropped.length ? [`더는 적용하지 않는 지시문:\n${dropped.map((entry) => `- ${entry}`).join('\n')}`] : []),
    ...changed,
  ].join('\n\n');
}

// Codex CLI requires non-whitespace stdin even when --image arguments are
// present, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/**
 * Item types whose in-flight updates are worth showing. These are the ones a
 * user waits on — a shell command's output, an MCP call, and the running plan.
 */
const PROGRESSIVE_CODEX_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'todo_list']);

/**
 * Tells a usage-limit refusal from any other turn failure, for the text-only
 * signal Codex gives: the SDK has no structured rate-limit event (unlike
 * Claude's `rate_limit_event`), so this is read off `turn.failed`/the thrown
 * error message instead.
 */
export function isCodexUsageLimit(message: string) {
  return /rate[_ ]limit|usage limit|quota exceeded|too many requests/i.test(message);
}

function readUsageNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractCodexTokenBudget(event: AnyRecord) {
  const info = event?.info || event?.payload?.info || event?.usage?.info;
  const usage = info?.total_token_usage || event?.usage?.total_token_usage || event?.usage;
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const inputTokens = readUsageNumber(usage.input_tokens);
  const outputTokens = readUsageNumber(usage.output_tokens);
  const used = readUsageNumber(usage.total_tokens) || inputTokens + outputTokens;

  return {
    used,
    total: readUsageNumber(info?.model_context_window || event?.usage?.model_context_window) || 200000,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Transform Codex SDK event to WebSocket message format
 * @param {object} event - SDK event
 * @returns {object} - Transformed event for WebSocket
 */
function transformCodexEvent(event: AnyRecord): AnyRecord {
  // Map SDK event types to a consistent format
  switch (event.type) {
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      const item = event.item;
      if (!item) {
        return { type: event.type, item: null };
      }

      // `itemId` is the SDK's stable per-item id. Carrying it through means an
      // in-progress row and its later completion normalize to the same message
      // id, so the client updates one transcript entry instead of appending a
      // new one for every progress tick.
      switch (item.type) {
        case 'agent_message':
          return {
            type: 'item',
            itemType: 'agent_message',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text
            }
          };

        case 'reasoning':
          return {
            type: 'item',
            itemType: 'reasoning',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text,
              isReasoning: true
            }
          };

        case 'command_execution':
          return {
            type: 'item',
            itemType: 'command_execution',
            itemId: item.id,
            command: item.command,
            output: item.aggregated_output,
            exitCode: item.exit_code,
            status: item.status
          };

        case 'file_change':
          return {
            type: 'item',
            itemType: 'file_change',
            itemId: item.id,
            changes: item.changes,
            status: item.status
          };

        case 'mcp_tool_call':
          return {
            type: 'item',
            itemType: 'mcp_tool_call',
            itemId: item.id,
            server: item.server,
            tool: item.tool,
            arguments: item.arguments,
            result: item.result,
            error: item.error,
            status: item.status
          };

        case 'web_search':
          return {
            type: 'item',
            itemType: 'web_search',
            itemId: item.id,
            query: item.query
          };

        case 'todo_list':
          return {
            type: 'item',
            itemType: 'todo_list',
            itemId: item.id,
            items: item.items
          };

        case 'error':
          return {
            type: 'item',
            itemType: 'error',
            itemId: item.id,
            message: {
              role: 'error',
              content: item.message
            }
          };

        default:
          return {
            type: 'item',
            itemType: item.type,
            itemId: item.id,
            item: item
          };
      }

    case 'turn.started':
      return {
        type: 'turn_started'
      };

    case 'turn.completed':
      return {
        type: 'turn_complete',
        usage: event.usage
      };

    case 'turn.failed':
      return {
        type: 'turn_failed',
        error: event.error
      };

    case 'thread.started':
      return {
        type: 'thread_started',
        threadId: event.thread_id || event.id
      };

    case 'error':
      return {
        type: 'error',
        message: event.message
      };

    default:
      return {
        type: event.type,
        data: event
      };
  }
}

/**
 * Map permission mode to Codex SDK options
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 * @returns {object} - { sandboxMode, approvalPolicy }
 */
function mapPermissionModeToCodexOptions(permissionMode: string): Pick<ThreadOptions, 'sandboxMode' | 'approvalPolicy'> {
  const options = permissionModeOptions(permissionMode);
  // Where Landlock stands in for bubblewrap (the server's runtime containers) Codex cannot run workspace-write at all:
  // every command panics ("incompatible with --use-legacy-landlock", exit 101). There the user's own runtime container
  // is the isolation (user decision 2026-10-13), so those turns run without Codex's sandbox; so do they where the CLI
  // cannot start a sandbox at all (Codex 0.177 there, codexCheckSandboxMode). Elsewhere nothing changes.
  if (options.sandboxMode === 'workspace-write' && codexCheckSandboxMode() !== 'workspace-write') {
    return { ...options, sandboxMode: 'danger-full-access' };
  }
  return options;
}

function permissionModeOptions(permissionMode: string): Pick<ThreadOptions, 'sandboxMode' | 'approvalPolicy'> {
  switch (permissionMode) {
    case 'acceptEdits':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never'
      };
    case 'bypassPermissions':
      return {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never'
      };
    case 'default':
    default:
      return {
        sandboxMode: 'workspace-write',
        // Current Codex CLI versions reject the retired `untrusted` policy.
        // Keep sandboxing enabled; exec cannot grant interactive approval requests.
        approvalPolicy: 'on-request'
      };
  }
}

/**
 * Execute a Codex query with streaming
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
/**
 * Nado AI Dev routing (IMPLEMENTATION-PLAN §3.5): the specialist prompt, lessons and
 * knowledge go to the Codex CLI as `developer_instructions` (read by a new thread only, see toldInstructions); the platform's aidev-tools
 * MCP server (and any agent-specific servers) as `mcp_servers.*` config overrides.
 * Nothing is written to the user's config.toml — overrides live for this turn only.
 */
function buildCodexOptions(rawAidev: unknown): ConstructorParameters<typeof Codex>[0] {
  const config: Record<string, unknown> = codexSandboxConfig();
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const aidev = sanitizeAidevOptions(rawAidev);
  const platformMcp = aidevToolsService.getMcpServerConfig(aidev ? { runId: aidev.runId, targetId: aidev.target?.id ?? null, agent: aidev.agent.name, delegation: Boolean(aidev.delegation), memorySessionId: aidev.sessionMemory?.sessionId } : undefined);
  if (platformMcp) {
    // remote_exec may wait for the user's approval and a long build: well past Codex's 60 s tool default.
    // The platform's tools are gated server-side (remote_exec: risk + the PC's policy + the approval card), like
    // Claude's allowedTools `mcp__aidev-tools__*`: under approval_policy never (Accept edits) Codex otherwise
    // refused every call with "MCP tool call requires approval", and `exec` cannot answer an approval prompt.
    mcpServers['aidev-tools'] = { command: platformMcp.command, args: platformMcp.args, env: platformMcp.env, tool_timeout_sec: 2700, default_tools_approval_mode: 'approve' };
  }
  if (aidev) {
    config.developer_instructions = composeAgentInstructions(aidev);
    for (const [name, spec] of Object.entries(aidev.agent.mcpServers ?? {})) {
      mcpServers[name] = 'url' in spec ? { url: spec.url } : { command: spec.command, ...(spec.args ? { args: spec.args } : {}), ...(spec.env ? { env: spec.env } : {}) };
    }
    console.log(`[Codex SDK] aidev routing: agent=${aidev.agent.name} v${aidev.agent.version ?? '?'} lessons=${aidev.lessons.length} knowledge=${aidev.knowledgeDigest?.length ?? 0}ch target=${aidev.target?.name ?? '-'} run=${aidev.runId ?? '-'}`);
  }
  if (Object.keys(mcpServers).length) {
    config.mcp_servers = mcpServers;
  }
  return Object.keys(config).length ? { config: config as never } : undefined;
}

async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default'
  } = options;

  // Callers pass the stable app session id; the SDK resumes threads with the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);

  const resolvedModel = await context.resolveResumeModel(sessionId, model);

  const workingDirectory = cwd || projectPath || process.cwd();
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort as ModelReasoningEffort
    : undefined;
  // a family name (astra — what routing picks, or the picker's "latest" entry) runs the newest model the CLI lists
  const cliModel = await resolveCodexModel(resolvedModel);

  let codex: Codex;
  let thread: Thread;
  // Provider-native thread id (starts as the resume id, or is captured from
  // the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  let terminalFailure: { message: string } | null = null;
  // Set once a usage-limit refusal is recognised in the turn failure text. The
  // run cannot proceed on this engine until it resets, so the terminal `complete`
  // carries it and the client hands the work to the other engine (E-03).
  let blockingUsageLimit: { type: 'unknown'; resetsAt: null } | null = null;
  // Codex surfaces API failures as streamed error items/turn.failed events, and
  // then the SDK also throws "Codex Exec exited with code N: <stderr>" once the
  // process dies. Showing both means the rendered error is followed by a raw
  // stderr dump of unrelated CLI log lines, so the thrown wrapper is dropped
  // when the stream already reported the failure.
  let errorSurfaced = false;
  const abortController = new AbortController();
  // Session-map key: the app session id when the caller supplied one, else
  // the provider-native thread id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;
  let markSettled = () => {};
  const settled = new Promise<void>((resolve) => { markSettled = resolve; });

  try {
    const agentEnv = options.agentCliEnv && typeof options.agentCliEnv === 'object' ? options.agentCliEnv as Record<string, string> : {};
    codex = new Codex({
      ...codexCliOptions(),
      ...buildCodexOptions(options.aidev),
      // the SDK passes `env` instead of inheriting: the whole environment, plus this chat's CLI wrappers
      ...(Object.keys(agentEnv).length ? { env: { ...process.env, ...agentEnv } as Record<string, string> } : {}),
    });

    // D-05: an agent whose definition lists web tools (agent-architect sources current docs, knowledge-refresher)
    // gets Codex's live web search, as Claude gets WebSearch/WebFetch
    const aidev = sanitizeAidevOptions(options.aidev);
    const routedTools = aidev?.agent.tools ?? [];
    const wantsWeb = routedTools.some((tool) => tool === 'WebSearch' || tool === 'WebFetch');
    const threadOptions: ThreadOptions = {
      workingDirectory,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy,
      model: cliModel,
      modelReasoningEffort: resolvedEffort,
      ...(wantsWeb ? { webSearchMode: 'live' as const } : {}),
    };

    if (providerSessionId) {
      thread = codex.resumeThread(providerSessionId, threadOptions);
    } else {
      thread = codex.startThread(threadOptions);
    }

    const registerSession = (id: string | null) => {
      if (!id) {
        return;
      }
      activeCodexSessions.set(id, {
        thread,
        codex,
        status: 'running',
        abortController,
        startedAt: new Date().toISOString(),
        settled,
      });
    };

    if (sessionKey()) {
      registerSession(sessionKey());
    }

    const instructions = aidev ? agentInstructionParts(aidev) : null;
    const update = providerSessionId && instructions ? changedInstructions(toldInstructions.get(providerSessionId), instructions) : null;
    if (providerSessionId && instructions && update) {
      try {
        await codexAppServer.addInstructions({ threadId: providerSessionId, cwd: workingDirectory, text: update, signal: abortController.signal });
        toldInstructions.set(providerSessionId, instructions);
      } catch (error) {
        toldInstructions.delete(providerSessionId);
        if (abortController.signal.aborted) throw error;
        // the turn still runs, with what the thread was told before; the next one is told everything
        console.warn('[Codex] instructions not updated:', error instanceof Error ? error.message : error);
      }
    }

    // Execute with streaming. Turns with image attachments send structured
    // input items so Codex reads the images from their local asset paths.
    const promptWithFiles = appendFilesInputTag(command, files);
    const normalizedImages = normalizeImageDescriptors(images);
    const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
      ? CODEX_IMAGE_ONLY_PROMPT
      : promptWithFiles;
    const turnInput = normalizedImages.length > 0
      ? buildCodexInputItems(promptWithImageFallback, normalizedImages, workingDirectory)
      : promptWithFiles;
    const streamedTurn = await thread.runStreamed(turnInput, {
      signal: abortController.signal
    });

    for await (const event of streamedTurn.events) {
      // Capture thread/session id lazily from the stream (Codex emits this asynchronously).
      if (event.type === 'thread.started') {
        const discoveredSessionId = event.thread_id || null;
        if (discoveredSessionId && !capturedSessionId) {
          capturedSessionId = discoveredSessionId;
          if (instructions) toldInstructions.set(discoveredSessionId, instructions);
          registerSession(sessionKey());

          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }

          if (!providerSessionId && !sessionCreatedSent) {
            sessionCreatedSent = true;
            sendMessage(ws, createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'codex' }));
          }
        }
      }

      // An aborted run is drained, not left: breaking out kills `codex exec`
      // without waiting for it to exit, while draining lets the SDK wait on the
      // exit (abort already sent SIGTERM) — see ABORT_SETTLE_TIMEOUT_MS.
      if (abortController.signal.aborted || activeCodexSessions.get(sessionKey() || '')?.status === 'aborted') {
        continue;
      }

      // The Landlock switch (codexSandboxConfig) makes Codex report a deprecation notice as an error item on
      // every turn: it is not the turn's error, so it is neither shown nor allowed to mask a real one.
      if (event.type === 'item.completed' && event.item?.type === 'error' && String(event.item.message ?? '').includes('use_legacy_landlock')) {
        continue;
      }

      // Progress events used to be dropped, so a long shell command or a
      // growing plan showed nothing until it finished. They are forwarded now;
      // every item carries a stable id, so the client replaces the row it
      // already has rather than stacking a new one per tick. Text items are
      // still skipped mid-flight because assistant prose arrives through the
      // separate streaming path.
      if (
        (event.type === 'item.started' || event.type === 'item.updated')
        && !PROGRESSIVE_CODEX_ITEM_TYPES.has(event.item?.type)
      ) {
        continue;
      }

      const transformed = transformCodexEvent(event);
      if (transformed.type === 'error' || transformed.itemType === 'error') {
        errorSurfaced = true;
      }

      // Normalize the transformed event into NormalizedMessage(s) via adapter
      const normalizedMsgs = context.normalizeMessage(transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        // `turn.completed` normalizes to a bare `complete` (no exit code, no model): forwarded, it ended the run first
        // and the run was reported as exit 1 — every Codex chat run counted as failed (2026-12-13). The terminal
        // `complete` below is the run's one end.
        if (msg.kind === 'complete') continue;
        sendMessage(ws, msg);
      }

      if (event.type === 'turn.failed' && !terminalFailure) {
        terminalFailure = event.error || new Error('Turn failed');
        errorSurfaced = true;
        // a lapsed subscription or rejected login: Codex reports itself signed out until the next sign-in
        noteCodexTurnError(terminalFailure);
        if (isCodexUsageLimit(String(terminalFailure.message ?? ''))) {
          blockingUsageLimit = { type: 'unknown', resetsAt: null };
        }
        // Notifications are app-facing, so they carry the app session id.
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error: terminalFailure
        });
      }

      // Extract and send token usage if available (normalized to match Claude format)
      if (event.type === 'turn.completed') {
        const tokenBudget = extractCodexTokenBudget(event);
        if (tokenBudget) {
          sendMessage(ws, createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
        }
      }
    }

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session.
    const runSession = activeCodexSessions.get(sessionKey() || '');
    const runAborted = runSession?.status === 'aborted' || abortController.signal.aborted;
    if (!runAborted) {
      // the drawers' usage picture: a refusal is remembered, a turn that went through lifts it
      if (blockingUsageLimit) providerUsageLimitsService.recordBlock('codex', blockingUsageLimit); else if (!terminalFailure) providerUsageLimitsService.recordClear('codex');
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        actualSessionId: capturedSessionId || thread.id || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
        usageLimit: blockingUsageLimit,
        modelVersion: cliModel,
      }));
      if (!terminalFailure) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
      }
    }

  } catch (error) {
    const session = activeCodexSessions.get(sessionKey() || '');
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted =
      session?.status === 'aborted' ||
      runError.name === 'AbortError' ||
      runError.message.toLowerCase().includes('aborted');

    if (!wasAborted) {
      console.error('[Codex] Error:', error);

      if (!errorSurfaced) {
        // Check if Codex SDK is available for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        sendMessage(ws, createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
      }
      noteCodexTurnError(runError);
      // A limit reached this far as the thrown wrapper rather than a `turn.failed`
      // event, so the terminal `complete` still has to name it for the handoff to trigger.
      if (!blockingUsageLimit && isCodexUsageLimit(runError.message)) {
        blockingUsageLimit = { type: 'unknown', resetsAt: null };
      }
      if (blockingUsageLimit) providerUsageLimitsService.recordBlock('codex', blockingUsageLimit);
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        exitCode: 1,
        usageLimit: blockingUsageLimit,
        modelVersion: cliModel,
      }));
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
    }

  } finally {
    // Update session status
    if (sessionKey()) {
      const session = activeCodexSessions.get(sessionKey() || '');
      if (session) {
        session.status = session.status === 'aborted' ? 'aborted' : 'completed';
      }
    }
    markSettled();
  }
}

/**
 * Abort an active Codex session
 * @param {string} sessionId - Session ID to abort
 * @returns {boolean} - Whether abort was successful
 */
async function abortCodexSession(sessionId: string) {
  const session = activeCodexSessions.get(sessionId);

  if (!session) {
    return false;
  }

  session.status = 'aborted';
  try {
    session.abortController?.abort();
  } catch (error) {
    console.warn(`[Codex] Failed to abort session ${sessionId}:`, error);
  }

  // A turn that cuts in resumes this same thread right after the abort returns.
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    session.settled,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, ABORT_SETTLE_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);

  return true;
}

/** Used by the providers module's CodexProvider to run and abort SDK turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
};

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isSSEStreamWriter || ws.isWebSocketWriter) {
      // Writer handles stringification (SSEStreamWriter or WebSocketWriter)
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
