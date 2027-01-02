/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeImageDescriptors
} from '@/shared/image-attachments.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { aidevToolsService, composeAgentInstructions, sanitizeAidevOptions } from '@/modules/aidev-tools/index.js';
import { claudeAuthStore, isClaudeAuthFailure, isClaudeUsageLimit } from '@/modules/providers/services/claude-auth-store.service.js';
import { providerUsageLimitsService } from '@/modules/providers/services/provider-usage-limits.service.js';
import { claudeCliEnv, claudeCliModel, isModelScopedUsageLimit } from '@/shared/utils.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

const activeSessions = new Map();
const pendingToolApprovals = new Map();
// Sessions cancelled via abort-session. The abort handler already sent the
// terminal `complete` (aborted: true) to the client, so the run loop must not
// emit a second one when its generator winds down.
const abortedSessionIds = new Set();
// Query instances interrupted because a newer run took over their session id
// (see addSession). Their run loops must stay silent on wind-down: the map
// entry, the abort flag, and all client-facing events belong to the new run.
const supersededInstances = new WeakSet();

const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS, 10) || 55000;

// How long background work is allowed to keep running after a turn ends. This drives
// two halves of the same behaviour:
//
//  1. Passed to the spawned CLI as CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, which is how
//     long it waits for still-running background *agents* before killing them.
//  2. A backstop on how long we hold the SDK's stdin open after a turn's `result`.
//     The SDK closes stdin as soon as a turn ends, and the CLI reads that EOF as
//     "print wind-down" — killing background *shells* after a short grace period,
//     which the ceiling above does not cover. Holding stdin open also lets the CLI
//     push follow-up turns (background-task completions, Monitor notifications,
//     scheduled wake-ups).
//
// The hold normally ends long before this: a turn with nothing outstanding closes
// stdin immediately, background work releases it as soon as it reports back, and a
// new turn supersedes the previous hold. This ceiling only catches background work
// that never reports at all, so an abandoned session cannot leak a CLI process
// forever. The timer resets on every message, so it measures silence, not total time.
const BG_WAIT_CEILING_MS = 30 * 60 * 1000;
// The same hold once nothing is left running and no turn is: the CLI starts the turn that reports the finished work
// within a second, so a silence this long means none is coming (work that ends without a report of its own).
const BG_REPORT_WAIT_MS = 60 * 1000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

// A stop of a process held for background work: the background tasks are stopped first, and if the CLI is still up
// this long after its stdin closed (it waits on background agents up to the ceiling), it is closed.
const BACKGROUND_STOP_GRACE_MS = 10_000;
// How long a stop waits for the CLI to answer a control request (`stopTask`, `interrupt`). Once stdin is closed the SDK
// drops them silently and they settle only when the process exits, which held the user's next messages for 55 minutes
// (2026-12-26, blocker).
const CONTROL_ANSWER_TIMEOUT_MS = 5_000;
// Per query: what it has left running (see createBackgroundWork), so a stop can end it.
const backgroundWork = new WeakMap();

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

function resolveClaudeEffort(model, effort, modelsDefinition = CLAUDE_PREDEFINED_MODELS) {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model) || null;
  const allowedEfforts = selectedModel?.effort?.values
    ?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 * @param {Object} sdkOptions - SDK options being built
 * @param {string|undefined} resolvedEffort - Catalog-validated effort selection
 */
function applyClaudeEffort(sdkOptions, resolvedEffort) {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings || {}),
    ultracode: true,
    enableWorkflows: true
  };
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

function waitForToolApproval(requestId, options = {}) {
  const { timeoutMs = TOOL_APPROVAL_TIMEOUT_MS, signal, onCancel, metadata } = options;

  return new Promise(resolve => {
    let settled = false;

    const finalize = (decision) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver = (decision) => {
      finalize(decision);
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

function resolveToolApproval(requestId, decision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (resolver) {
    resolver(decision);
  }
}

// Match stored permission entries against a tool + input combo.
// This only supports exact tool names and the Bash(command:*) shorthand
// used by the UI; it intentionally does not implement full glob semantics,
// introduced to stay consistent with the UI's "Allow rule" format.
function matchesToolPermission(entry, toolName, input) {
  if (!entry || !toolName) {
    return false;
  }

  if (entry === toolName) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const allowedPrefix = bashMatch[1];
    let command = '';

    if (typeof input === 'string') {
      command = input.trim();
    } else if (input && typeof input === 'object' && typeof input.command === 'string') {
      command = input.command.trim();
    }

    if (!command) {
      return false;
    }

    return command.startsWith(allowedPrefix);
  }

  return false;
}

// The mode a turn that started in plan works in once its plan is approved: the user's own (2026-10-26, maptest01).
// The CLI drops to `default` on its own, so with skip-permissions on every command after Build waited 55 s for a
// prompt nobody expected and came back "Permission request timed out" — the agent could not run anything.
export function modeAfterPlan(toolsSettings) {
  const mode = toolsSettings?.defaultPermissionMode;
  if (toolsSettings?.skipPermissions || mode === 'bypassPermissions') {
    return 'bypassPermissions';
  }
  return mode === 'acceptEdits' || mode === 'auto' ? mode : 'default';
}

/**
 * Nado AI Dev routing (IMPLEMENTATION-PLAN §3.5): the specialist agent chosen for this turn
 * is applied as an *append* to the Claude Code preset system prompt (not `sdkOptions.agent`,
 * which would replace the preset and drop the CLI's own tool guidance), plus tool
 * restrictions, model pin, skills and MCP servers. The agent is also registered under
 * `agents` so the Agent tool can delegate to it. The aidev-tools MCP server is injected
 * whenever this runtime is part of the platform, even without a routed agent.
 */
function applyAidevRouting(sdkOptions, rawAidev) {
  const aidev = sanitizeAidevOptions(rawAidev);
  const platformMcp = aidevToolsService.getMcpServerConfig(aidev ? { runId: aidev.runId, targetId: aidev.target?.id ?? null, agent: aidev.agent.name, delegation: Boolean(aidev.delegation), memorySessionId: aidev.sessionMemory?.sessionId } : undefined);
  if (platformMcp) {
    sdkOptions.mcpServers = { ...(sdkOptions.mcpServers || {}), 'aidev-tools': platformMcp };
    // the platform's own tools are gated server-side (remote_exec: risk + policy + the user's approval
    // card), so Claude Code's generic permission prompt would only ask twice
    sdkOptions.allowedTools = [...new Set([...(sdkOptions.allowedTools || []), 'mcp__aidev-tools__*'])];
  }
  if (!aidev) {
    return;
  }
  const instructions = composeAgentInstructions(aidev);
  sdkOptions.systemPrompt = { type: 'preset', preset: 'claude_code', append: instructions };
  if (aidev.agent.mcpServers) {
    sdkOptions.mcpServers = { ...(sdkOptions.mcpServers || {}), ...aidev.agent.mcpServers };
  }
  if (aidev.agent.tools && aidev.agent.tools.length) {
    // Restrict to the agent's tools but keep the platform MCP tools reachable. `tools` is what limits the built-in
    // set; `allowedTools` only skips the permission prompt (the architect ran Bash with it alone — run #219).
    sdkOptions.tools = aidev.agent.tools;
    sdkOptions.allowedTools = [...new Set([...(sdkOptions.allowedTools || []), ...aidev.agent.tools, 'mcp__aidev-tools__*'])];
  }
  if (aidev.agent.maxTurns) {
    sdkOptions.maxTurns = aidev.agent.maxTurns;
  }
  sdkOptions.agents = {
    ...(sdkOptions.agents || {}),
    [aidev.agent.name]: {
      description: aidev.agent.description || `Specialist agent ${aidev.agent.name}`,
      prompt: instructions,
      ...(aidev.agent.tools && aidev.agent.tools.length ? { tools: aidev.agent.tools } : {}),
      ...(aidev.agent.model ? { model: claudeCliModel(aidev.agent.model) } : {}),
      ...(aidev.agent.skills && aidev.agent.skills.length ? { skills: aidev.agent.skills } : {}),
      ...(aidev.agent.maxTurns ? { maxTurns: aidev.agent.maxTurns } : {}),
    },
  };
  console.log(`[Claude SDK] aidev routing: agent=${aidev.agent.name} v${aidev.agent.version ?? '?'} model=${sdkOptions.model} lessons=${aidev.lessons.length} knowledge=${aidev.knowledgeDigest ? aidev.knowledgeDigest.length : 0}ch target=${aidev.target ? aidev.target.name : '-'} run=${aidev.runId ?? '-'}`);
}

function mapCliOptionsToSDK(options = {}) {
  const { providerSessionId, cwd, toolsSettings, permissionMode, effort, resumeAnchorId, resumeFromScratch } = options;

  const sdkOptions = {};

  // Forward all host env vars (e.g. ANTHROPIC_BASE_URL) to the subprocess.
  // Since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
  sdkOptions.env = claudeCliEnv({ ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BG_WAIT_CEILING_MS), ...(options.agentCliEnv ?? {}) });

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  if (permissionMode && permissionMode !== 'default') {
    sdkOptions.permissionMode = permissionMode;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  if (settings.skipPermissions && permissionMode !== 'plan') {
    sdkOptions.permissionMode = 'bypassPermissions';
  }

  let allowedTools = [...(settings.allowedTools || [])];

  if (permissionMode === 'plan') {
    const planModeTools = ['Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch'];
    for (const tool of planModeTools) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  sdkOptions.model = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;

  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    sdkOptions.model,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code'
  };

  sdkOptions.settingSources = ['project', 'user', 'local'];

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  return sdkOptions;
}

/** Closes a CLI that is still up a while after its stdin closed: it waits on its background work up to the ceiling. */
function closeAfterGrace(instance) {
  setTimeout(() => {
    try {
      instance.close();
    } catch {
      // already gone
    }
  }, BACKGROUND_STOP_GRACE_MS).unref?.();
}

/** Whether the CLI answered a control request in time; a refusal rejects. */
async function isAnswered(request, timeoutMs) {
  let timer;
  const unanswered = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([request.then(() => true), unanswered]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops a query: its background tasks, then the turn, then its stdin. A CLI that does not answer is closed at once.
 * Used by abortClaudeSDKSession; exported for its test.
 *
 * @param {Object} instance - SDK query instance
 * @param {{ tasks?: Iterable<string>, releaseInput?: Function | null, answerTimeoutMs?: number }} options
 */
export async function stopQuery(instance, { tasks = [], releaseInput = null, answerTimeoutMs = CONTROL_ANSWER_TIMEOUT_MS } = {}) {
  let answering = true;
  for (const taskId of tasks) {
    answering = await isAnswered(instance.stopTask(taskId), answerTimeoutMs).catch((error) => {
      console.warn(`[Claude SDK] background task ${taskId} not stopped: ${error?.message || error}`);
      return true;
    });
    if (!answering) break;
  }
  if (answering) answering = await isAnswered(instance.interrupt(), answerTimeoutMs);
  // Without this the CLI stays up for the rest of the post-turn hold even though the user cancelled.
  releaseInput?.();
  if (!answering) {
    console.warn('[Claude SDK] the CLI does not answer a stop; closing it');
    instance.close();
  }
}

/**
 * Adds a session to the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {Object} queryInstance - SDK query instance
 * @param {Object} writer - WebSocket writer for reconnect support
 * @param {Function} releaseInput - Closes the held stdin stream so the CLI can exit
 */
function addSession(sessionId, queryInstance, writer = null, releaseInput = null) {
  const existing = activeSessions.get(sessionId);
  // A different live instance under the same key means an earlier run was
  // superseded without being stopped (e.g. an abort that raced run setup and
  // found nothing to interrupt). Overwriting it here would strand its
  // generator forever — this map entry is the only handle for interrupting
  // it. Stop it directly rather than via abortClaudeSDKSession, whose
  // session-keyed abortedSessionIds flag would be consumed by the new run
  // and suppress its terminal `complete`.
  const superseding = Boolean(
    existing && existing.status === 'active' && existing.instance && existing.instance !== queryInstance
  );
  if (superseding) {
    supersededInstances.add(existing.instance);
    Promise.resolve()
      .then(() => existing.instance.interrupt())
      .catch((error) => {
        console.error(`Error interrupting superseded run for session ${sessionId}:`, error?.message || error);
      });
    existing.releaseInput?.();
    // One held for background work goes on with it after its stdin closed, then runs a turn of its own beside the new
    // one, in the same transcript and on the same machines — while the new one was told that work had stopped.
    closeAfterGrace(existing.instance);
  }
  const carried = superseding ? null : existing;
  activeSessions.set(sessionId, {
    instance: queryInstance,
    startTime: carried?.startTime || Date.now(),
    status: 'active',
    writer,
    // Re-registered mid-run once the provider session id lands; keep the closer.
    releaseInput: releaseInput || carried?.releaseInput || null
  });
}

/**
 * Removes a session from the active sessions map
 * @param {string} sessionId - Session identifier
 */
function removeSession(sessionId) {
  activeSessions.delete(sessionId);
}

/**
 * Gets a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @returns {Object|undefined} Session data or undefined
 */
function getSession(sessionId) {
  return activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getAllSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage) {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPromptEcho(message) {
  return Boolean(message?.parentToolUseId) && message.role === 'user' && message.kind === 'text';
}

function readNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * @typedef {Object} TokenBudget
 * @property {number} used
 * @property {number} total
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} [cacheReadTokens]
 * @property {number} [cacheCreationTokens]
 * @property {number} [cacheTokens]
 * @property {{ input: number, output: number }} breakdown
 */

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment.
 * @param {Object} messageUsage - Anthropic usage payload
 * @returns {TokenBudget} Token budget object
 */
function buildTokenBudget(messageUsage) {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  const contextWindow = parseInt(process.env.CONTEXT_WINDOW, 10) || 160000;

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Only assistant messages describe the context window: each one reports the
 * prompt its own request carried. The turn-ending `result` is deliberately not
 * a source here — see `extractCumulativeTokenBudget`.
 * @param {Object} sdkMessage - SDK stream message
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage) {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  if (sdkMessage.parent_tool_use_id) {
    return null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (sdkMessage.type !== 'assistant') {
    return null;
  }

  const messageUsage = sdkMessage.message?.usage;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all.
 * @param {Object} sdkMessage - SDK stream message
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractCumulativeTokenBudget(sdkMessage) {
  if (!sdkMessage || typeof sdkMessage !== 'object' || sdkMessage.type !== 'result') {
    return null;
  }

  if (sdkMessage.usage && typeof sdkMessage.usage === 'object') {
    return buildTokenBudget(sdkMessage.usage);
  }

  if (!sdkMessage.modelUsage || typeof sdkMessage.modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(sdkMessage.modelUsage)[0];
  const modelData = sdkMessage.modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  const contextWindow = parseInt(process.env.CONTEXT_WINDOW, 10) || 160000;

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * The marker older CLI builds put in the assistant reply instead of emitting a
 * `rate_limit_event`: `Claude AI usage limit reached|<epoch>`.
 *
 * Matched strictly rather than with `isClaudeUsageLimit`, because this runs over
 * model output — prose that merely discusses rate limits must not be mistaken for
 * the account actually being refused.
 *
 * @param {string} text - normalized assistant content
 * @returns {{ type: string, resetsAt: number | null } | null}
 */
export function parseLegacyUsageLimit(text) {
  const match = /Claude AI usage limit reached\|(\d{10,13})/i.exec(text);
  if (!match) return null;
  const raw = Number(match[1]);
  const resetsAt = Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : null;
  return { type: 'unknown', resetsAt };
}

/** Human-readable labels for the usage window that refused the run. */
const USAGE_LIMIT_LABELS = {
  five_hour: '5시간',
  seven_day: '주간',
  seven_day_opus: '주간(Opus)',
  seven_day_sonnet: '주간(Sonnet)',
  seven_day_fable: '주간(Fable)',
  overage: '추가 사용량',
};

/**
 * The error text shown in the transcript when a usage window refuses the turn.
 * Says which window and when it resets, because the user has to decide whether
 * to wait or let the work continue on another engine.
 *
 * @param {{ type: string, resetsAt: number | null }} limit
 * @returns {string}
 */
export function usageLimitMessage(limit) {
  const label = USAGE_LIMIT_LABELS[limit?.type] || '사용량';
  const resetsAt = limit?.resetsAt ? new Date(limit.resetsAt).toLocaleString() : null;
  return resetsAt
    ? `Claude ${label} 사용량 한도에 도달했습니다. ${resetsAt}에 초기화됩니다.`
    : `Claude ${label} 사용량 한도에 도달했습니다.`;
}

/**
 * The error text when one model's own window refuses the turn (2026-10-09): the account is not out,
 * so the message says to continue on another Claude model rather than offering the other engine.
 *
 * @param {{ type: string, resetsAt: number | null }} limit
 * @returns {string}
 */
export function modelLimitMessage(limit) {
  const label = USAGE_LIMIT_LABELS[limit?.type] || limit?.type || '모델';
  const resetsAt = limit?.resetsAt ? ` ${new Date(limit.resetsAt).toLocaleString()}에 초기화됩니다.` : '';
  return `Claude ${label} 한도에 도달했습니다.${resetsAt} 이 모델만의 한도이고 계정 전체 한도가 아니므로, 다른 Claude 모델로 다시 보내세요.`;
}

/** Windows the SDK can refuse on; anything else it reports is recorded as `unknown`. */
const USAGE_LIMIT_TYPES = new Set(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_fable', 'overage']);

/**
 * Normalizes the SDK rate-limit payload into the shape the terminal `complete`
 * carries. `resetsAt` is reported in seconds or milliseconds depending on the
 * field, so it is widened to epoch milliseconds for every consumer.
 *
 * @param {Object} info - SDK `rate_limit_info`
 * @returns {{ type: string, resetsAt: number | null }}
 */
export function normalizeUsageLimit(info) {
  const raw = Number(info?.resetsAt ?? info?.overageResetsAt);
  const resetsAt = Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : null;
  return {
    type: USAGE_LIMIT_TYPES.has(info?.rateLimitType) || isModelScopedUsageLimit(info?.rateLimitType) ? info.rateLimitType : 'unknown',
    resetsAt,
  };
}

/**
 * Whether a `rate_limit_event` means the account cannot run at all.
 *
 * Only the window status decides this. `overageStatus: 'rejected'` arrives on
 * every response for a subscription with no overage provisioned while the window
 * itself is `allowed`, and a `rejected` window with overage `allowed` keeps
 * running on overage — neither is a block. The CLI applies the same rule. A window that limits one
 * model only (`seven_day_fable`, `seven_day_opus`, …) is not a block either: the account still runs on
 * its other models, so the work must not be handed to the other engine (2026-10-09).
 *
 * @param {Object | null | undefined} info - SDK `rate_limit_info`
 * @returns {boolean}
 */
export function isBlockingRateLimit(info) {
  if (info?.status !== 'rejected' || isModelScopedUsageLimit(info.rateLimitType)) return false;
  return info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning';
}

/** The model that takes over a turn Fable refused on its own weekly share (2026-10-09). */
const FABLE_FALLBACK_MODEL = 'opus';
/** Fable's weekly share is a slice of the weekly pool: a refusal is remembered until that pool resets. */
let fableLimitedUntil = 0;

/**
 * Whether a refusal on a Fable turn was Fable's own weekly share rather than the account. The SDK does
 * not name that window (no `seven_day_fable` in `rate_limit_event`, the CLI only shows it in /usage),
 * so it is told apart by the refusal not naming an account window while the account's weekly window and
 * its five-hour one (a plan without it — Ultra, 2026-11-01 — has none to check), as last reported, still
 * have room. An account window named in the refusal, or no knowledge of the weekly window, reads as the
 * account being out — the handoff as before.
 *
 * Used by the turn below and the providers module's tests.
 *
 * @param {{ type: string, resetsAt?: number | null } | null | undefined} limit - the refusal as normalized
 * @param {{ windows?: Array<{ type: string, utilization: number | null, blocked: boolean }> } | null | undefined} claude - the account picture
 * @returns {boolean}
 */
export function isFableOnlyRefusal(limit, claude) {
  if (!limit || limit.type === 'five_hour' || limit.type === 'seven_day' || limit.type === 'overage') return false;
  if (isModelScopedUsageLimit(limit.type)) return true;
  const windows = claude?.windows ?? [];
  const hasRoom = (type) => {
    const window = windows.find((entry) => entry.type === type);
    return Boolean(window) && !window.blocked && window.utilization !== null && window.utilization < 1;
  };
  const fiveHourOnPlan = windows.some((entry) => entry.type === 'five_hour');
  return (!fiveHourOnPlan || hasRoom('five_hour')) && hasRoom('seven_day');
}

/**
 * Remembers Fable's share as spent until the weekly pool resets: the refusal's own time when it has
 * one, else the account's weekly window reset, else five hours.
 * @param {{ resetsAt: number | null }} limit
 * @param {{ windows?: Array<{ type: string, resetsAt: number | null }> } | null | undefined} claude
 */
function rememberFableLimit(limit, claude) {
  const weekly = claude?.windows?.find((entry) => entry.type === 'seven_day')?.resetsAt ?? null;
  fableLimitedUntil = limit.resetsAt ?? weekly ?? Date.now() + 5 * 3600_000;
}

// Tools that only set a later turn: the CLI opens no task for them, so the call itself is what says work is outstanding.
const SCHEDULING_TOOLS = new Set(['ScheduleWakeup', 'CronCreate']);

/**
 * What a query has left running: `held` — its process is kept open for it after the turn; `tasks` — the CLI tasks
 * (shells, agents, workflows, monitors) that have not ended; `reportDue` — one ended and the model has not been told
 * yet, so the CLI runs a turn of its own for it; `scheduled` — a wake-up or cron turn is still to come.
 *
 * Used by queryClaudeSDK below and its test.
 */
export function createBackgroundWork() {
  return { held: false, tasks: new Set(), reportDue: false, scheduled: false };
}

/**
 * Follows the CLI's own account of its work, message by message. The tool call is no measure of it: an agent can run in
 * the foreground without being asked to, and a background shell can end within its turn — counted by their calls, both
 * left a finished chat "working" for the full ceiling (2027-01-02, None). Used by queryClaudeSDK below and its test.
 *
 * @param {ReturnType<typeof createBackgroundWork>} work - The query's state, updated in place
 * @param {Object} message - SDK stream message
 */
export function trackBackgroundWork(work, message) {
  const content = Array.isArray(message.message?.content) ? message.message.content : [];
  if (message.type === 'system') {
    if (message.subtype === 'init') {
      // a turn starts: it carries the reports due, and is what a schedule was waiting for
      work.reportDue = false;
      work.scheduled = false;
    } else if (message.subtype === 'task_started' && !message.skip_transcript) {
      work.tasks.add(message.task_id);
    } else if (message.subtype === 'task_notification' && work.tasks.delete(message.task_id) && !message.owned_by_subagent) {
      work.reportDue = true;
    }
  } else if (message.type === 'user' && !message.parent_tool_use_id && content.some((block) => block?.type === 'tool_result')) {
    // the model is asked again within the turn, and reads the reports then
    work.reportDue = false;
  } else if (message.type === 'assistant' && content.some((block) => block?.type === 'tool_use'
    && SCHEDULING_TOOLS.has(block.name) && block.input?.stop !== true)) {
    work.scheduled = true;
  }
}

/** Whether a query still has work to wait for once its turn is over. Used by queryClaudeSDK below and its test. */
export function hasBackgroundWork(work) {
  return work.tasks.size > 0 || work.reportDue || work.scheduled;
}

/**
 * Whether a `result` closes a turn the CLI ran for a task notification rather than for a prompt we sent
 * (`origin.kind === 'task-notification'`, e.g. the "N background tasks didn't finish before the previous
 * session ended" report the CLI queues ahead of the prompt on resume). Used by queryClaudeSDK below and its test.
 *
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean} True for a task-notification turn's `result`
 */
export function isTaskNotificationResult(sdkMessage) {
  return sdkMessage?.type === 'result' && sdkMessage.origin?.kind === 'task-notification';
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 *
 * @param {string} command - User prompt
 * @param {Array} images - Image descriptors ({ path, name?, mimeType? })
 * @param {Array} files - Non-image attachment descriptors
 * @param {string} cwd - Project working directory attachment paths resolve against
 * @returns {Promise<Array<Object>>} SDKUserMessage records for the turn
 */
async function buildPromptMessages(command, images, files, cwd) {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      content
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * Wraps prompt messages in an async iterable that yields them and then parks.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone.
 *
 * @param {Array<Object>} messages - SDKUserMessage records to send
 * @returns {{ stream: AsyncIterable, release: () => void }} Stream plus its closer
 */
function createHeldPromptStream(messages) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });

  const stream = (async function* () {
    for (const message of messages) {
      yield message;
    }
    // Keeps stdin open — the CLI stays alive until release() is called.
    await held;
  })();

  return { stream, release };
}

/**
 * Loads MCP server configurations from ~/.claude.json
 * @param {string} cwd - Current working directory for project-specific configs
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd) {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', error.message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', error.message);
    return null;
  }
}

/**
 * Executes a Claude query using the SDK
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @param {Object} context - Provider-scoped model, session, and auth lookups
 * @returns {Promise<void>}
 */
async function queryClaudeSDK(command, options = {}, ws, context) {
  const { sessionId, sessionSummary } = options;
  // Callers pass the stable app session id; the SDK only understands the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  // Provider-native id as the SDK reports it (starts as the resume id, or is
  // captured from the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  // Process-map key: the app session id when the caller supplied one, else
  // the provider-native id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;

  const emitNotification = (event) => {
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      writer: ws,
      event
    });
  };

  // Closes the held stdin stream so the CLI can wind down. Replaced once the
  // stream exists; the finally block calls it no matter how the run ends.
  let releasePromptStream = () => {};
  let idleReleaseTimer = null;
  // The client is told the turn is over as soon as `result` lands, even though
  // the process lingers, so the UI never waits out the idle hold.
  let turnCompleteSent = false;
  // the concrete model the CLI runs this turn (`opus` → claude-opus-5-5, from its init message), reported with the end
  let ranModel = null;
  // What this query has left running — only turns with work still outstanding hold their process open.
  const work = createBackgroundWork();
  // True while the process is being held open for background work, so a later
  // `result` can be recognised as that work reporting back.
  let heldForBackgroundWork = false;
  // Between a turn's `init` and its `result`; the turns the CLI runs on its own for a report count too.
  let turnRunning = true;
  // Set once a turn publishes a budget read from an assistant message, so the
  // turn-ending `result` is only mined for usage when nothing better arrived.
  let assistantBudgetSent = false;
  // Set when the SDK reports the account is out of usage for a window. The run
  // cannot proceed on this engine until it resets, so the terminal `complete`
  // carries it and the client hands the work to another engine (E-03).
  let blockingUsageLimit = null;
  // One model's own window refused this turn (Fable weekly etc.): named in the error, never a handoff.
  let modelLimitHit = null;
  // This turn runs on Fable; a refusal that is Fable's own weekly share re-runs the turn on Opus below.
  let fableTurn = false;
  let retryOnOpus = false;
  // An orchestration turn (ORCHESTRATION-PLAN §7.4): one model's own share running out pauses it — the runtime resumes the
  // chat once it is back. Every other turn: null, and nothing below pauses.
  const delegation = sanitizeAidevOptions(options.aidev)?.delegation ?? null;
  // ... whose user named Fable: Fable's own share pauses the turn instead of re-running it on Opus.
  const strictFable = delegation?.strictModel === true;
  // Ends the turn as stopped (exit 0: nothing to learn or verify), naming the model whose share ran out. No usage limit:
  // the account has room, and naming one would block Claude for every chat of the account.
  const sendModelPause = (model, resetsAt) => {
    turnCompleteSent = true;
    const name = model.charAt(0).toUpperCase() + model.slice(1);
    ws.send(createNormalizedMessage({ kind: 'status', text: `${name} 주간 한도 도달 — 일시정지합니다. 한도가 풀리면 자동으로 이어 갑니다${resetsAt ? ` (${new Date(resetsAt).toLocaleString()} 이후)` : ''}`, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
    ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0, aborted: true, modelLimit: { model, resetsAt } }));
    console.log(`[Claude SDK] ${name} share spent until ${resetsAt ? new Date(resetsAt).toISOString() : 'unknown'}: orchestration turn paused`);
  };
  const sendFablePause = () => sendModelPause('fable', fableLimitedUntil || null);
  // An orchestration turn refused on its own model's window (Opus weekly …, named in `rate_limit_event`): paused as that
  // model, its reset time else five hours (a pause with none would retry every five minutes).
  const sendRefusedModelPause = () => sendModelPause(modelLimitHit.type.replace(/^seven_day_/, ''), modelLimitHit.resetsAt ?? Date.now() + 5 * 3600_000);

  // A new turn supersedes any earlier one still holding this session's process
  // open, so held runs cannot stack up across a conversation.
  if (sessionKey()) {
    getSession(sessionKey())?.releaseInput?.();
  }

  // Arms (or re-arms) the idle countdown that eventually closes stdin.
  const scheduleRelease = () => {
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = null;
      releasePromptStream();
    }, turnRunning || work.tasks.size > 0 || work.scheduled ? BG_WAIT_CEILING_MS : BG_REPORT_WAIT_MS);
    // Never let the hold keep the server process alive on its own.
    idleReleaseTimer.unref?.();
  };

  // Hoisted above the try so the catch's cleanup can tell whether this run
  // still owns the activeSessions entry (or was superseded by a newer run).
  let queryInstance = null;

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
    let effortModels = CLAUDE_PREDEFINED_MODELS;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
    }

    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      providerSessionId,
      model: resolvedModel || options.model,
      effortModels,
    });

    const mcpServers = await loadMcpConfig(options.cwd);
    if (mcpServers) {
      sdkOptions.mcpServers = mcpServers;
    }
    applyAidevRouting(sdkOptions, options.aidev);

    // Fable's weekly share (2026-10-09): a turn re-run after Fable refused, or started while that share
    // is known to be spent, goes to Opus — the account's own windows still have room, so handing the
    // work to the other engine would be wrong. The platform's `best` runs as `fable` (claudeCliModel), so a
    // D4 turn is a Fable turn here too.
    sdkOptions.model = claudeCliModel(sdkOptions.model);
    fableTurn = /^fable/i.test(String(sdkOptions.model || ''));
    if (fableTurn && strictFable && fableLimitedUntil > Date.now()) {
      sendFablePause();
      return;
    }
    if (fableTurn && (options.fallbackFromFable || fableLimitedUntil > Date.now())) {
      sdkOptions.model = FABLE_FALLBACK_MODEL;
      fableTurn = false;
      ws.send(createNormalizedMessage({ kind: 'status', text: `Fable 주간 한도 도달 — ${FABLE_FALLBACK_MODEL}로 전환해 이어갑니다`, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      console.log(`[Claude SDK] Fable weekly share spent until ${new Date(fableLimitedUntil).toISOString()}: running on ${FABLE_FALLBACK_MODEL}`);
    }

    // Every turn uses streaming input so stdin stays open past the turn's
    // `result`. The message list is reusable, but each query attempt needs its
    // own stream because an async generator cannot be replayed once consumed.
    const promptMessages = await buildPromptMessages(command, options.images, options.files, options.cwd);

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          // Notifications are app-facing, so they carry the app session id.
          emitNotification(createNotificationEvent({
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: sessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sessionId || capturedSessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    // Caveat: in 'auto' and 'bypassPermissions' modes the SDK resolves approval
    // at the permission-mode step and skips this callback, so interactive tools
    // (AskUserQuestion, ExitPlanMode) won't reach the UI — the classifier/bypass
    // auto-approves them and the model acts on a generated answer. Move these
    // tools to a PreToolUse hook (runs before the mode check) if we need them
    // to work in those modes.
    sdkOptions.canUseTool = async (toolName, input, context) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        const isAllowed = (sdkOptions.allowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const requestId = createRequestId();
      ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      emitNotification(createNotificationEvent({
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${sessionId || capturedSessionId || 'none'}:${requestId}`
      }));

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: requiresInteraction ? 0 : undefined,
        signal: context?.signal,
        metadata: {
          // Keyed by the app session id so `chat.subscribe` can look pending
          // approvals up directly; provider id only for legacy callers.
          _sessionId: sessionId || capturedSessionId || null,
          _toolName: toolName,
          _input: input,
          _receivedAt: new Date(),
        },
        onCancel: (reason) => {
          ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      });
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      // A client answered. Announce it on the run stream so the replay buffer
      // and every other attached tab drop the prompt — resolving happens over
      // the inbound socket only, so without this a mid-run page refresh
      // replays the `permission_request` with nothing to retract it and the
      // already-answered prompt resurrects.
      ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter(entry => entry !== decision.rememberEntry);
          }
        }
        if (toolName === 'ExitPlanMode' && sdkOptions.permissionMode === 'plan') {
          sdkOptions.permissionMode = modeAfterPlan(options.toolsSettings);
          // bypass is this callback's own answer from here on (the check at its top): the CLI was started in plan,
          // without allowDangerouslySkipPermissions, so it cannot be switched into bypassPermissions itself
          if (sdkOptions.permissionMode !== 'bypassPermissions') {
            return {
              behavior: 'allow',
              updatedInput: decision.updatedInput ?? input,
              updatedPermissions: [{ type: 'setMode', mode: sdkOptions.permissionMode, destination: 'session' }],
            };
          }
        }
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    let heldPrompt = createHeldPromptStream(promptMessages);
    releasePromptStream = heldPrompt.release;
    try {
      queryInstance = query({
        prompt: heldPrompt.stream,
        options: sdkOptions
      });
    } catch (hookError) {
      // Older/newer SDK versions may not accept hook shapes yet.
      // Keep notification behavior operational via runtime events even if hook registration fails.
      console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', hookError?.message || hookError);
      delete sdkOptions.hooks;
      // Discard the abandoned stream and build a fresh one for the retry.
      heldPrompt.release();
      heldPrompt = createHeldPromptStream(promptMessages);
      releasePromptStream = heldPrompt.release;
      queryInstance = query({
        prompt: heldPrompt.stream,
        options: sdkOptions
      });
    }

    // Track the query instance for abort capability
    if (sessionKey()) {
      addSession(sessionKey(), queryInstance, ws, releasePromptStream);
    }

    backgroundWork.set(queryInstance, work);

    // Process streaming messages
    console.log('Starting async generator loop for session:', capturedSessionId || 'NEW');
    for await (const message of queryInstance) {
      if (message.type === 'system' && message.subtype === 'init' && typeof message.model === 'string') ranModel = message.model;
      // Capture session ID from first message
      if (message.session_id && !capturedSessionId) {

        capturedSessionId = message.session_id;
        addSession(sessionKey(), queryInstance, ws, releasePromptStream);

        // Set session ID on writer
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId);
        }

        // Send session-created event only once for sessions with nothing to resume
        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'claude' }));
        }
      } else {
        // session_id already captured
      }

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = context.normalizeMessage(transformedMessage, sid);
      for (const msg of normalized) {
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        if (isSubagentPromptEcho(msg)) {
          continue;
        }
        if (!blockingUsageLimit && typeof msg.content === 'string') {
          blockingUsageLimit = parseLegacyUsageLimit(msg.content);
        }
        ws.send(msg);
      }

      // A turn the CLI ran on its own for a task notification before our prompt's turn ended — not its end.
      const notificationTurnResult = !turnCompleteSent && isTaskNotificationResult(message);

      // Extract and send token budget updates from assistant usage payloads,
      // falling back to the turn's cumulative bill only for SDK builds that
      // report no per-assistant usage at all.
      const tokenBudgetData = extractTokenBudget(message)
        || (assistantBudgetSent || notificationTurnResult ? null : extractCumulativeTokenBudget(message));
      if (tokenBudgetData) {
        if (message.type === 'assistant') {
          assistantBudgetSent = true;
        }
        ws.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: tokenBudgetData, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }

      trackBackgroundWork(work, message);
      if (message.type === 'system' && message.subtype === 'init') turnRunning = true;

      // The SDK reports subscription usage windows out of band. A 'rejected' status
      // means this account cannot run on Claude until the window resets, so the turn
      // that follows is a refusal, not an answer.
      if (message.type === 'rate_limit_event') {
        const info = message.rate_limit_info || {};
        // the drawers show the account's windows (utilization, reset) from this same event
        providerUsageLimitsService.recordClaude(info);
        if (isBlockingRateLimit(info)) {
          blockingUsageLimit = normalizeUsageLimit(info);
        } else if (info.status === 'rejected' && isModelScopedUsageLimit(info.rateLimitType)) {
          modelLimitHit = normalizeUsageLimit(info);
        } else if (info.status === 'allowed' || info.status === 'allowed_warning') {
          // The window opened again (or a later event corrected an earlier read),
          // so an older block must not fail a turn that then went through.
          blockingUsageLimit = null;
        }
      }

      if (notificationTurnResult) {
        // Resuming a chat whose previous process left background tasks behind, the CLI first runs a turn of its
        // own reporting them stopped, and its `result` lands before our prompt is even read (2026-11-12: a Modules
        // turn was shown finished, notified and verified 1s in while it went on for minutes). Our prompt's own
        // `result` is still to come, so nothing is reported here; the idle countdown only guards against it never
        // coming, so the CLI cannot be held open forever.
        scheduleRelease();
      } else if (message.type === 'result') {
        // The turn is done as far as the client is concerned.
        turnRunning = false;
        const abortPending = sessionKey() ? abortedSessionIds.has(sessionKey()) : false;
        // `terminal_reason: 'blocking_limit'` is deliberately not read as a usage
        // limit: in the CLI it is the context-window block (prompt too long), and
        // treating it as one handed a merely oversized session to the other engine.
        let usageLimit = blockingUsageLimit;
        if (usageLimit && fableTurn && !abortPending && isFableOnlyRefusal(usageLimit, providerUsageLimitsService.snapshot().claude)) {
          // Fable's own share, not the account: no limit on the complete (no handoff), the turn re-runs on Opus
          rememberFableLimit(usageLimit, providerUsageLimitsService.snapshot().claude);
          usageLimit = null;
          blockingUsageLimit = null;
          if (strictFable) {
            if (!turnCompleteSent) sendFablePause();
          } else {
            retryOnOpus = true;
          }
        }
        if (delegation && !usageLimit && modelLimitHit && message.is_error && !abortPending && !turnCompleteSent && !retryOnOpus) sendRefusedModelPause();
        if (usageLimit) providerUsageLimitsService.recordBlock('claude', usageLimit); else providerUsageLimitsService.recordClear('claude');
        if (!turnCompleteSent && !abortPending && !retryOnOpus) {
          turnCompleteSent = true;
          if (usageLimit) {
            ws.send(createNormalizedMessage({ kind: 'error', content: usageLimitMessage(usageLimit), sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
          ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: usageLimit ? 1 : 0, usageLimit, modelVersion: ranModel }));
          if (usageLimit) {
            notifyRunFailed({
              userId: ws?.userId || null,
              provider: 'claude',
              sessionId: sessionId || capturedSessionId || null,
              sessionName: sessionSummary,
              error: usageLimitMessage(usageLimit)
            });
          } else {
            notifyRunStopped({
              userId: ws?.userId || null,
              provider: 'claude',
              sessionId: sessionId || capturedSessionId || null,
              sessionName: sessionSummary,
              stopReason: 'completed'
            });
          }
        } else if (heldForBackgroundWork && !abortPending && !hasBackgroundWork(work)) {
          // A result after the turn already reported complete means the work we
          // held the process open for has finished and pushed a follow-up turn
          // (one of several reporting is not the end of it: the last one is).
          notifyBackgroundWorkCompleted({
            userId: ws?.userId || null,
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            sessionName: sessionSummary
          });
        }
        if (hasBackgroundWork(work)) {
          // Work this query started is still running. Hold the process open so
          // it can finish and report back in a follow-up turn; the ceiling is
          // only a backstop for work that never reports.
          heldForBackgroundWork = true;
          scheduleRelease();
          // the chat is still working (list, chat view, stop button) until this work ends
          if (!abortPending) {
            work.held = true;
            ws.setBackgroundWork?.(true);
          }
        } else {
          // Either nothing was backgrounded, or the background work just
          // reported in — let the CLI exit now, as it always has.
          heldForBackgroundWork = false;
          work.held = false;
          ws.setBackgroundWork?.(false);
          releasePromptStream();
        }
      } else if (idleReleaseTimer) {
        // Background activity after the turn — push the countdown back out.
        scheduleRelease();
      }
    }

    // Clean up session on completion — only while this run still owns the map
    // entry. A superseding run may have replaced it, and deleting here would
    // strand that run.
    if (sessionKey() && getSession(sessionKey())?.instance === queryInstance) {
      removeSession(sessionKey());
    }

    // A superseded run winds down silently: the map entry, the abort flag,
    // and all client-facing events belong to the run that replaced it.
    const superseded = supersededInstances.has(queryInstance);

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session, and
    // for runs that already reported completion when their `result` arrived.
    const wasAborted = !superseded && sessionKey() ? abortedSessionIds.delete(sessionKey()) : false;
    if (!turnCompleteSent && !superseded && !retryOnOpus) {
      turnCompleteSent = true;
      if (!wasAborted) {
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0, modelVersion: ranModel }));
      }
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        stopReason: wasAborted ? 'aborted' : 'completed'
      });
    }
    // Complete

  } catch (error) {
    console.error('SDK query error:', error);

    // Clean up session on error — only while this run still owns the map entry
    // (a superseding run may have replaced it).
    if (sessionKey() && getSession(sessionKey())?.instance === queryInstance) {
      removeSession(sessionKey());
    }

    if (supersededInstances.has(queryInstance)) {
      // Interrupted because a newer run took over this session id; that run
      // owns the abort flag and all further client-facing events.
      return;
    }

    const wasAborted = sessionKey() ? abortedSessionIds.delete(sessionKey()) : false;
    if (wasAborted) {
      // The abort already produced the terminal complete; a generator throw
      // caused by interrupt() is expected noise, not a user-facing error.
      return;
    }

    // Check if Claude CLI is installed for a clearer error message
    const installed = await context.isProviderInstalled();
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : modelLimitHit ? modelLimitMessage(modelLimitHit) : error.message;
    // Nado AI Dev: an auth refusal flips the engine to "expired" so routing and the UI offer re-login.
    if (installed && isClaudeAuthFailure(String(error?.message ?? ''))) {
      claudeAuthStore.recordFailure(String(error.message));
      void aidevToolsService.reportClaudeAuth({ failure_at: Date.now() });
    }
    // A limit reached this far as a thrown error rather than a `rate_limit_event`,
    // so the terminal `complete` still has to name it for the handoff to trigger.
    // (not when one model's window was what refused: that text would read as an account limit)
    if (installed && !blockingUsageLimit && !modelLimitHit && isClaudeUsageLimit(String(error?.message ?? ''))) {
      blockingUsageLimit = { type: 'unknown', resetsAt: null };
    }
    if (delegation && modelLimitHit && !blockingUsageLimit && !turnCompleteSent) {
      sendRefusedModelPause();
    } else if (blockingUsageLimit && fableTurn && !turnCompleteSent && isFableOnlyRefusal(blockingUsageLimit, providerUsageLimitsService.snapshot().claude)) {
      // Fable's own share refused (the account has room): the turn re-runs on Opus below instead of failing
      rememberFableLimit(blockingUsageLimit, providerUsageLimitsService.snapshot().claude);
      providerUsageLimitsService.recordClear('claude');
      blockingUsageLimit = null;
      if (strictFable) sendFablePause(); else retryOnOpus = true;
    } else {
      if (blockingUsageLimit) providerUsageLimitsService.recordBlock('claude', blockingUsageLimit);

      // Send error to WebSocket, then the terminal complete. A run that already
      // reported completion and then failed during its post-turn hold still
      // surfaces the error, but must not emit a second terminal complete.
      ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      if (!turnCompleteSent) {
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 1, usageLimit: blockingUsageLimit, modelVersion: ranModel }));
      }
      notifyRunFailed({
        userId: ws?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        error
      });
    }
  } finally {
    // Always close stdin — otherwise an aborted or failed run leaves the CLI
    // process (and its MCP servers) alive until the server exits.
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    releasePromptStream();
  }

  // the same turn again on Opus (once: the re-run cannot itself fall back)
  if (retryOnOpus) {
    console.log(`[Claude SDK] Fable refused on its own weekly share; re-running the turn on ${FABLE_FALLBACK_MODEL}`);
    await queryClaudeSDK(command, { ...options, fallbackFromFable: true }, ws, context);
  }
}

/**
 * Aborts an active SDK session
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session was aborted, false if not found
 */
async function abortClaudeSDKSession(sessionId) {
  const session = getSession(sessionId);

  if (!session) {
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  try {
    console.log(`Aborting SDK session: ${sessionId}`);

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedSessionIds.add(sessionId);

    // A process held for background work (the turn already completed): its background tasks are what runs — stop
    // them, so the worker shells and agents end with the stop instead of being left to the ceiling.
    const work = backgroundWork.get(session.instance);
    const held = work?.held === true;
    if (held) work.held = false;

    await stopQuery(session.instance, { tasks: held ? [...work.tasks] : [], releaseInput: session.releaseInput });
    if (held) closeAfterGrace(session.instance);

    // Update session status
    session.status = 'aborted';

    // Clean up session — unless a newer run took the entry over while this stop waited
    if (getSession(sessionId) === session) removeSession(sessionId);

    return true;
  } catch (error) {
    console.error(`Error aborting session ${sessionId}:`, error);
    // The run keeps going; let it emit its own terminal complete.
    abortedSessionIds.delete(sessionId);
    return false;
  }
}

/**
 * Checks if an SDK session is currently active
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId) {
  const session = getSession(sessionId);
  return session && session.status === 'active';
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return getAllSessions();
}

/**
 * Get pending tool approvals for a specific session.
 * @param {string} sessionId - The session ID
 * @returns {Array} Array of pending permission request objects
 */
function getPendingApprovalsForSession(sessionId) {
  const pending = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      pending.push({
        requestId,
        toolName: resolver._toolName || 'UnknownTool',
        input: resolver._input,
        context: resolver._context,
        sessionId,
        receivedAt: resolver._receivedAt || new Date(),
      });
    }
  }
  return pending;
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId, newRawWs) {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

export const claudeRuntime = {
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
};

// Export public API
export {
  queryClaudeSDK,
  abortClaudeSDKSession,
  isClaudeSDKSessionActive,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  reconnectSessionWriter,
  extractTokenBudget,
  extractCumulativeTokenBudget
};
