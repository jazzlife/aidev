import { randomUUID } from 'node:crypto';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from '@openai/codex-sdk';

import { callGateway } from '@/modules/aidev-tools/aidev-tools.service.js';
import { delegatePauseService } from '@/modules/aidev-tools/delegate-pause.service.js';
import { sessionsDb } from '@/modules/database/index.js';
import { claudeCliModel, codexCheckSandboxMode, codexSandboxConfig, noteCodexTurnError } from '@/shared/index.js';
import { isModelScopedUsageLimit } from '@/shared/utils.js';
import type { ConductorTurn } from '@/shared/types.js';

/**
 * `delegate_task` / `delegate_result` (docs/aidev/ORCHESTRATION-PLAN.md §5–§6): the conductor of an orchestration chat
 * hands a piece of work to a specialist sub-agent — the role's engine and model the user named, else the conductor's
 * engine at the tier the piece needs — and gets its report back.
 *
 * - Only an orchestration chat's running turn can delegate: the conductor is found by the turn's aidev run id among the
 *   chat runs (chatRunRegistry.activeConductor, wired by server/index.ts), and the gateway checks the operator switch,
 *   the chat and the parent run on every call (`/route {subtask}`, side-effect free; the sub-run is record-only).
 * - A sub-task runs as one headless turn on its engine, and its conversation is kept as a child session of the chat
 *   (§18.2): recorded the moment the engine names it, listed under the chat instead of beside it, archived and deleted
 *   with the chat or its project. It has no platform tools; the engine CLIs it runs are filed under the chat too.
 * - Continuing a sub-conversation (`sessionId`) resumes that saved conversation on its engine (Claude resume, Codex
 *   resumeThread, Gemini session/resume) — in a later turn of the chat or after a restart as well. No engine process is
 *   kept between calls, so nothing can be left running after the conductor's turn.
 * - Its lifetime is the conductor's run: when that run is no longer the chat's running turn (stopped, cut in on, ended
 *   without waiting) the sub-task is stopped — checked every 10 s, and at once on the run's settled report. One that
 *   shows no progress for 30 minutes, or runs past 4 hours, is stopped as well (§18.3 L2).
 * - A usage limit pauses it (delegate-pause.service): the conductor is told `paused` and the chat resumes by itself
 *   once the limit lifts. The work never moves to another engine or model.
 * Used by the aidev-tools MCP routes and server/index.ts.
 */

export type DelegateMode = 'read' | 'edit';
export type DelegateStatus = 'running' | 'done' | 'paused' | 'expired' | 'busy' | 'unavailable' | 'refused' | 'failed' | 'cancelled';
export type DelegateResult = {
  status: DelegateStatus;
  taskId?: string;
  role?: string | null;
  agent?: string | null;
  engine?: string | null;
  model?: string | null;
  effort?: string | null;
  seconds?: number;
  report?: string;
  sessionId?: string;
  runId?: number | null;
  blockedUntil?: number | null;
  message?: string;
};
export type DelegateInput = { task: string; mode?: DelegateMode; role?: string | null; agent?: string | null; depth?: number | null; sessionId?: string | null; waitSec?: number | null };

type ActiveConductor = (aidevRunId: number) => { appSessionId: string; conductor: ConductorTurn } | null;
/** The access a sub-task gets: read only; edits as the conductor's mode auto-accepts them; or everything (bypass). */
type Access = 'read' | 'accept' | 'bypass';
type EngineLimit = { kind: 'account'; type: string; resetsAt: number | null } | { kind: 'model'; model: string; resetsAt: number | null };
/** `contextTokens`: the conversation's size at its last model call, where the engine reports it (Claude). */
type EngineOutcome = { text: string; limit: EngineLimit | null; error: string | null; contextTokens?: number };
type EngineTurn = {
  cwd: string; model: string | null; effort: string | null; instructions: string; prompt: string; access: Access; permissionMode: string | null; strictModel: boolean; signal: AbortSignal;
  /** The saved conversation to continue (the engine's own id), or null for a new one. */
  resumeId: string | null;
  /** The engine named a new conversation: it becomes the chat's child session at once. */
  onConversation: (conversationId: string) => void;
  /** Any event from the engine: the progress watchdog's heartbeat. */
  onProgress: () => void;
  /** The chat's CLI wrappers (agent-cli-launches): a CLI the sub-agent runs is filed under the chat too. */
  env: Record<string, string>;
};

type Task = {
  id: string;
  conductorRunId: number;
  /** The orchestration chat the sub-task works for. */
  appSessionId: string;
  cwd: string;
  mode: DelegateMode;
  abort: AbortController;
  /** Why the watchdog stopped it: no progress for IDLE_LIMIT_MS, or past TURN_LIMIT_MS. */
  stopReason: 'idle' | 'limit' | null;
  startedAt: number;
  /** The engine's last event. */
  lastProgress: number;
  finishedAt: number;
  /** The longest one delegate_task / delegate_result call waits, by the conductor's engine (MAX_WAIT_SEC_BY_ENGINE). */
  maxWaitSec: number;
  base: Pick<DelegateResult, 'role' | 'agent' | 'engine' | 'model' | 'effort' | 'runId' | 'sessionId'>;
  result: DelegateResult | null;
  done: Promise<DelegateResult>;
};
/** A running sub-task as the chat list shows it (engine and model are null until the gateway assigned them). */
export type SubTaskWorker = { role: string | null; engine: string | null; model: string | null; sessionId: string | null; startedAt: number; lastProgressAt: number };
/** A sub-conversation being continued: its child session, engine and the engine's own conversation id. */
type ChildConversation = { id: string; provider: string; resumeId: string };

/** Sub-turns running at once in this runtime (I-9). */
const MAX_RUNNING = 3;
const WATCH_MS = 10_000;
/** A sub-turn whose engine sent nothing for this long is stopped (stuck, not slow) … */
const IDLE_LIMIT_MS = 30 * 60_000;
/** … and none runs longer than this, progress or not. */
const TURN_LIMIT_MS = 4 * 3600_000;
/** Role and agent of the sub-conversations started here, for a continuation that names neither (lost on restart: the conductor names them again). */
const CHILD_META_MAX = 200;
/**
 * A sub-conversation this large is not continued: every model call of a continued conversation reads all of it again
 * (StepTicker 12-12: one worker conversation carried through every stage reached ~1M tokens, ~440M input tokens).
 * The next piece goes to a new one with only what it needs.
 */
const CONTINUE_CONTEXT_MAX = 200_000;
/** A finished result the conductor did not collect is kept this long (its run usually settles first). */
const FINISHED_KEEP_MS = 30 * 60_000;
const REPORT_CHARS = 20_000;
const DEFAULT_WAIT_SEC = 240;
const MAX_WAIT_SEC = 600;
/** agy cuts an MCP tool call at 3 minutes ("timed out after 3m0s", measured 12-09): a Gemini conductor waits less per call. */
const MAX_WAIT_SEC_BY_ENGINE: Record<string, number> = { gemini: 150 };
const EDIT_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions']);
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const ENGINE_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

let activeConductor: ActiveConductor | null = null;
const tasks = new Map<string, Task>();
const childMeta = new Map<string, { role: string | null; agent: string | null; contextTokens?: number }>();
let watch: NodeJS.Timeout | null = null;
/** Fable's own weekly share as last refused to a sub-task: a later Fable sub-task does not try it before then. */
let fableSpentUntil = 0;

/**
 * Pure part (exported for tests): whether the conductor's turn lets a sub-task edit — its permission mode accepts edits
 * by itself (acceptEdits, auto, bypassPermissions), or the tools setting skips prompts outside plan mode.
 */
export function editAccess(conductor: Pick<ConductorTurn, 'permissionMode' | 'skipPermissions'>): Access | null {
  if (conductor.permissionMode === 'plan') return null;
  if (conductor.skipPermissions || conductor.permissionMode === 'bypassPermissions') return 'bypass';
  return EDIT_MODES.has(conductor.permissionMode ?? '') ? 'accept' : null;
}

/** Pure part (exported for tests): the sub-agent's instructions — its rules first, then the specialist's prompt, lessons and knowledge. */
export function subAgentInstructions(input: { role: string | null; mode: DelegateMode; agent: { name: string; prompt: string }; lessons: string[]; knowledgeDigest: string | null }): string {
  const parts = [
    `# 하위 에이전트${input.role ? ` — 역할: ${input.role}` : ''} (전문가 ${input.agent.name})`,
    '너는 지휘자 에이전트가 맡긴 작업 하나를 수행하는 하위 에이전트다. 사용자와 직접 대화하지 않는다. 지휘자의 작업 지시만 보고 수행하고, 끝나면 지휘자에게 보고한다.',
    [
      '## 규칙',
      '- 맡은 작업 범위 밖의 일은 하지 않는다. 지시가 모호하면 가장 보수적으로 해석하고 그 가정을 보고에 적는다.',
      input.mode === 'read'
        ? '- 파일을 수정·생성·삭제하지 않는다. 읽고 분석만 한다.'
        : '- 이 프로젝트 안에서만 수정한다. 파일 삭제·git push·reset·배포·패키지 설치·시스템 설정 변경은 하지 않는다 — 필요하면 보고에 적어 지휘자에게 맡긴다. 승인이 필요한 도구가 거부되면 반복하지 말고 보고한다.',
      '- 다른 엔진의 CLI(agy·codex·claude·opencode 등)를 직접 실행하지 않고, 작업 폴더 밖에 새 폴더를 만들지 않는다.',
      '- 비밀번호·토큰·API 키를 추측하거나 대화·파일에서 찾은 값으로 로그인을 시도하지 않는다. 인증이 필요하면 멈추고 보고한다.',
      '- 마지막 메시지가 보고다: 한 일, 바꾼 파일(경로), 확인한 것(실행한 명령과 결과), 확인하지 못한 것과 남은 문제를 사실대로 적는다. 하지 않은 일을 했다고 쓰지 않는다.',
      '- 보고는 지휘자가 다음 판단에 쓸 사실만 간결하게 적는다 — 로그·출력 원문이나 전체 diff를 붙이지 않고, 필요한 줄과 파일 경로만 인용한다.',
    ].join('\n'),
    `## 전문가 지침\n${input.agent.prompt.trim()}`,
    input.lessons.length ? `## 이전 실행에서 얻은 교훈 (반드시 지킬 것)\n${input.lessons.map((lesson) => `- ${lesson}`).join('\n')}` : null,
    input.knowledgeDigest ? `## 검증된 최신 지식\n${input.knowledgeDigest.trim()}` : null,
  ];
  return parts.filter((part): part is string => part !== null).join('\n\n');
}

/** Pure part (exported for tests): why a sub-conversation of this size (its last measured context) is not continued, or null. */
export function continueRefusal(contextTokens: number | undefined): string | null {
  if (!contextTokens || contextTokens <= CONTINUE_CONTEXT_MAX) return null;
  return `이 하위 대화는 이미 약 ${Math.round(contextTokens / 1000)}K 토큰입니다 — 이어 가면 호출마다 그 전체를 다시 읽습니다. 이 일에 필요한 것만 담아 sessionId 없이 새로 맡기세요`;
}

/** Pure part (exported for tests): the child session's title — who does it and the task's first line. */
export function childSessionName(who: string, task: string): string {
  const firstLine = task.split('\n').map((line) => line.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '';
  return `${who} · ${firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine || '하위 작업'}`;
}

const clampWait = (value: number | null | undefined, max: number) => Math.max(0, Math.min(max, typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_WAIT_SEC));
const errorText = (error: unknown) => (typeof (error as { message?: unknown } | null)?.message === 'string' ? (error as { message: string }).message : String(error));

async function runClaude(turn: EngineTurn): Promise<EngineOutcome> {
  // Lazy: the providers module imports this module's barrel (see lesson-curator.service.ts).
  const { providerUsageLimitsService, isBlockingRateLimit, normalizeUsageLimit, isFableOnlyRefusal, isClaudeUsageLimit } = await import('@/modules/providers/index.js');
  let model = claudeCliModel(turn.model);
  const fable = () => /^fable/i.test(model ?? '');
  // Fable's own share known to be spent: a named Fable pauses at once, any other turn runs on Opus (as the chat does)
  if (fable() && fableSpentUntil > Date.now()) {
    if (turn.strictModel) return { text: '', limit: { kind: 'model', model: 'fable', resetsAt: fableSpentUntil }, error: null };
    model = 'opus';
  }
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  turn.signal.addEventListener('abort', stop, { once: true });
  let blocking: { type: string; resetsAt: number | null } | null = null;
  // one model's own window refused (Opus weekly …): never the account — named as that model's pause, as the chat names it
  let modelScoped: { type: string; resetsAt: number | null } | null = null;
  let lastText = '';
  let contextTokens = 0;
  let result = '';
  let error: string | null = null;
  // the turn ended in an error (a thrown query or an error result): what decides that a model-scoped rejection refused it
  let failed = false;
  const access = turn.access === 'read'
    ? { tools: READ_TOOLS, allowedTools: READ_TOOLS, permissionMode: 'bypassPermissions' }
    : turn.access === 'bypass'
      ? { permissionMode: 'bypassPermissions' }
      // edits as the conductor's mode accepts them; anything that would ask the user is refused (nobody can answer)
      : { permissionMode: turn.permissionMode ?? 'acceptEdits', canUseTool: async () => ({ behavior: 'deny' as const, message: '하위 작업에서는 사용자 승인이 필요한 도구를 쓸 수 없습니다 — 필요하면 보고에 적어 지휘자에게 맡기세요.' }) };
  // a new conversation's id is chosen here, so its child session exists before the transcript does
  let conversationId = turn.resumeId ?? randomUUID();
  if (!turn.resumeId) turn.onConversation(conversationId);
  try {
    const stream = query({
      prompt: turn.prompt,
      options: {
        cwd: turn.cwd, ...(model ? { model } : {}), ...(turn.effort ? { effort: turn.effort as 'high' } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: turn.instructions },
        ...access,
        // the transcript is kept (the chat's child session); no user or project settings
        settingSources: [], persistSession: true, abortController,
        ...(turn.resumeId ? { resume: turn.resumeId } : { sessionId: conversationId }),
        // options.env replaces the environment: the server's own, plus the chat's CLI wrappers
        env: { ...process.env, ...turn.env },
      } as NonNullable<Parameters<typeof query>[0]['options']>,
    });
    for await (const message of stream) {
      turn.onProgress();
      const record = message as { type?: string; session_id?: string; rate_limit_info?: Record<string, unknown>; message?: { content?: Array<{ type?: string; text?: string }>; usage?: Record<string, unknown> }; result?: string; is_error?: boolean; subtype?: string };
      // a resumed conversation that continues under a new id is that child from now on
      if (record.type === 'system' && typeof record.session_id === 'string' && record.session_id !== conversationId) {
        conversationId = record.session_id;
        turn.onConversation(conversationId);
      }
      if (record.type === 'rate_limit_event') {
        const info = record.rate_limit_info ?? {};
        providerUsageLimitsService.recordClaude(info);
        if (isBlockingRateLimit(info)) blocking = normalizeUsageLimit(info);
        else if (info.status === 'rejected' && isModelScopedUsageLimit(info.rateLimitType)) modelScoped = normalizeUsageLimit(info);
        else if (info.status === 'allowed' || info.status === 'allowed_warning') blocking = null;
      } else if (record.type === 'assistant') {
        const text = (record.message?.content ?? []).filter((block) => block.type === 'text' && block.text).map((block) => block.text).join('\n');
        if (text.trim()) lastText = text;
        const usage = record.message?.usage ?? {};
        const size = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => sum + (Number(usage[key]) || 0), 0);
        if (size) contextTokens = size;
      } else if (record.type === 'result') {
        if (typeof record.result === 'string') result = record.result;
        if (record.is_error) failed = true;
        if (record.is_error && !result) error = `Claude 턴 오류 (${record.subtype ?? 'error'})`;
      }
    }
  } catch (caught) {
    error = errorText(caught);
    failed = true;
    if (!blocking && !modelScoped && isClaudeUsageLimit(error)) blocking = { type: 'unknown', resetsAt: null };
  } finally {
    turn.signal.removeEventListener('abort', stop);
  }
  const text = result || lastText;
  if (modelScoped && !blocking && failed) return { text, limit: { kind: 'model', model: modelScoped.type.replace(/^seven_day_/, ''), resetsAt: modelScoped.resetsAt ?? Date.now() + 5 * 3600_000 }, error: null };
  if (blocking) {
    const claude = providerUsageLimitsService.snapshot().claude;
    if (fable() && isFableOnlyRefusal(blocking, claude)) {
      // Fable's own weekly share, not the account (the chat runtime's rule): never an engine block
      providerUsageLimitsService.recordClear('claude');
      fableSpentUntil = blocking.resetsAt ?? claude?.windows?.find((window) => window.type === 'seven_day')?.resetsAt ?? Date.now() + 5 * 3600_000;
      if (turn.strictModel) return { text, limit: { kind: 'model', model: 'fable', resetsAt: fableSpentUntil }, error: null };
      // the refused attempt's conversation is continued on Opus
      return runClaude({ ...turn, model: 'opus', resumeId: conversationId });
    }
    providerUsageLimitsService.recordBlock('claude', blocking);
    return { text, limit: { kind: 'account', type: blocking.type, resetsAt: blocking.resetsAt }, error: null };
  }
  if (!error) providerUsageLimitsService.recordClear('claude');
  return { text, limit: null, error, ...(contextTokens ? { contextTokens } : {}) };
}

async function runCodex(turn: EngineTurn): Promise<EngineOutcome> {
  const { providerUsageLimitsService, isCodexUsageLimit } = await import('@/modules/providers/index.js');
  const codex = new Codex({ config: { ...codexSandboxConfig(), developer_instructions: turn.instructions } as never, env: { ...process.env, ...turn.env } as Record<string, string> });
  // where Landlock stands in for bubblewrap (the server's runtime containers) workspace-write cannot run a command at
  // all; there the user's own container is the isolation, as for the chat's own Codex turns (2026-10-13)
  const sandboxMode = turn.access === 'read' ? 'read-only' : turn.access === 'bypass' || codexCheckSandboxMode() === 'read-only' ? 'danger-full-access' : 'workspace-write';
  // an ordinary thread (indexed like any rollout, filed under the chat as its child session)
  const threadOptions = { workingDirectory: turn.cwd, skipGitRepoCheck: true, sandboxMode, approvalPolicy: 'never', ...(turn.model ? { model: turn.model } : {}), ...(turn.effort ? { modelReasoningEffort: turn.effort as 'high' } : {}) } as const;
  const thread = turn.resumeId ? codex.resumeThread(turn.resumeId, threadOptions) : codex.startThread(threadOptions);
  let conversationId = turn.resumeId;
  let text = '';
  try {
    const { events } = await thread.runStreamed(turn.prompt, { signal: turn.signal });
    for await (const event of events) {
      turn.onProgress();
      if (event.type === 'thread.started' && event.thread_id !== conversationId) {
        conversationId = event.thread_id;
        turn.onConversation(conversationId);
      } else if (event.type === 'item.completed' && event.item.type === 'agent_message') {
        text = event.item.text;
      } else if (event.type === 'turn.failed') {
        throw new Error(event.error.message);
      } else if (event.type === 'error') {
        throw new Error(event.message);
      }
    }
    providerUsageLimitsService.recordClear('codex');
    return { text, limit: null, error: null };
  } catch (caught) {
    noteCodexTurnError(caught);
    const message = errorText(caught);
    if (!turn.signal.aborted && isCodexUsageLimit(message)) {
      providerUsageLimitsService.recordBlock('codex', { type: 'unknown', resetsAt: null });
      return { text, limit: { kind: 'account', type: 'unknown', resetsAt: null }, error: null };
    }
    return { text, limit: null, error: message };
  }
}

async function runGemini(turn: EngineTurn): Promise<EngineOutcome> {
  const { askGeminiSideTurn, isGeminiUsageLimit } = await import('@/modules/providers/index.js');
  try {
    const text = await askGeminiSideTurn({ label: 'delegate', instructions: turn.instructions, prompt: turn.prompt, cwd: turn.cwd, model: turn.model, effort: turn.effort,
      access: turn.access === 'read' ? 'read' : turn.access === 'bypass' ? 'check' : 'edit', timeoutMs: TURN_LIMIT_MS, signal: turn.signal,
      conversation: { resumeId: turn.resumeId, onCreated: (id) => { if (id !== turn.resumeId) turn.onConversation(id); } }, onProgress: turn.onProgress, env: turn.env });
    return { text, limit: null, error: null };
  } catch (caught) {
    const message = errorText(caught);
    // the side turn already recorded the block for the drawers and the next turn
    if (!turn.signal.aborted && isGeminiUsageLimit(message)) return { text: '', limit: { kind: 'account', type: 'unknown', resetsAt: null }, error: null };
    return { text: '', limit: null, error: message };
  }
}

function runEngine(engine: string, turn: EngineTurn): Promise<EngineOutcome> {
  if (engine === 'claude') return runClaude(turn);
  if (engine === 'codex') return runCodex(turn);
  if (engine === 'gemini') return runGemini(turn);
  return Promise.resolve({ text: '', limit: null, error: `${ENGINE_LABEL[engine] ?? engine}에서는 하위 작업을 실행하지 않습니다` });
}

type SubtaskRoute = {
  status: 'ok' | 'unavailable' | 'refused' | 'limited';
  message?: string;
  engine?: string;
  model?: string | null;
  limited_until?: number;
  role?: string | null;
  agent?: { id: number; name: string; version: number; definition: { prompt: string } };
  plan?: { engine: string; model: string | null; effort: string | null; strict_model: boolean };
  scope?: { depth: number };
  lessons?: Array<{ trigger: string; rule: string }>;
  knowledge_digest?: string | null;
};

/** Runs one sub-task to its end; never throws. */
async function execute(task: Task, input: DelegateInput & { mode: DelegateMode }, ctx: { appSessionId: string; conductor: ConductorTurn; access: Access; child: ChildConversation | null }): Promise<DelegateResult> {
  const seconds = () => Math.round((Date.now() - task.startedAt) / 1000);
  const finish = (result: Omit<DelegateResult, 'taskId'>): DelegateResult => ({ ...task.base, ...result, taskId: task.id, seconds: seconds() });
  const pause = (engine: string, model: string | null, effort: string | null, limitKind: 'account' | 'model', blockedUntil: number | null) => {
    const sessionId = task.base.sessionId;
    delegatePauseService.pause({
      kind: 'subtask', sessionId: ctx.appSessionId, userId: ctx.conductor.userId, parentRunId: task.conductorRunId, role: task.base.role ?? null,
      engine, model, effort, task: input.task, lastReport: sessionId ? `(하위 대화 sessionId ${sessionId} — 이 sessionId로 맡기면 그 대화를 이어 간다)` : null,
      resumeOptions: ctx.conductor.options, limitKind, blockedUntil,
    });
    const who = `${task.base.role ? `'${task.base.role}'(` : ''}${ENGINE_LABEL[engine] ?? engine}${model ? ` ${model}` : ''}${task.base.role ? ')' : ''}`;
    return finish({ status: 'paused', engine, model, blockedUntil,
      message: `${who} 작업이 ${limitKind === 'model' ? '모델 몫' : '사용량'} 한도로 일시정지됐습니다${blockedUntil ? ` (${new Date(blockedUntil).toLocaleString()} 이후 해제 예상)` : ''}. 한도가 풀리면 플랫폼이 이 채팅을 자동으로 재개합니다 — 받은 결과까지 정리하고 사용자에게 알린 뒤 턴을 마치세요. 다른 엔진·모델로 대신 맡기지 마세요.` });
  };

  let routed: SubtaskRoute;
  try {
    routed = await callGateway('POST', '/route', {
      text: input.task.slice(0, 32000), sessionId: ctx.appSessionId, projectPath: task.cwd,
      subtask: { parent_run_id: task.conductorRunId, role: task.base.role ?? null, agent: task.base.agent ?? null, depth: input.depth ?? null },
    }) as unknown as SubtaskRoute;
  } catch (error) {
    return finish({ status: 'failed', message: `하위 작업을 배정하지 못했습니다: ${errorText(error)}` });
  }
  if (routed.status === 'unavailable' || routed.status === 'refused') return finish({ status: routed.status, message: routed.message });
  if (routed.status === 'limited') return pause(routed.engine ?? 'unknown', routed.model ?? null, null, 'account', routed.limited_until ?? null);
  if (!routed.agent || !routed.plan) return finish({ status: 'failed', message: '하위 작업 배정 응답이 올바르지 않습니다' });
  const { engine, model, effort } = routed.plan;
  task.base = { ...task.base, agent: routed.agent.name, engine, model, effort };
  if (task.abort.signal.aborted) return finish({ status: 'cancelled', message: '지휘자 턴이 끝나 하위 작업을 시작하지 않았습니다' });

  let runId: number | null = null;
  try {
    const created = await callGateway('POST', '/runs', { parent_run_id: task.conductorRunId, agent_id: routed.agent.id, agent_version: routed.agent.version, engine, model, effort, depth: routed.scope?.depth ?? null });
    runId = Number(created.run_id) || null;
  } catch (error) {
    return finish({ status: 'refused', message: errorText(error) });
  }
  task.base.runId = runId;

  const lessons = (routed.lessons ?? []).map((lesson) => `${lesson.trigger} → ${lesson.rule}`);
  const instructions = subAgentInstructions({ role: task.base.role ?? null, mode: input.mode, agent: { name: routed.agent.name, prompt: routed.agent.definition.prompt }, lessons, knowledgeDigest: routed.knowledge_digest ?? null });
  // a saved conversation continues on its own engine only; routed elsewhere, the work starts a new one there
  const resumeId = ctx.child && ctx.child.provider === engine ? ctx.child.resumeId : null;
  const who = task.base.role ?? routed.agent.name;
  const onConversation = (conversationId: string) => {
    task.base.sessionId = conversationId;
    childMeta.delete(conversationId);
    childMeta.set(conversationId, { role: task.base.role ?? null, agent: task.base.agent ?? null });
    if (childMeta.size > CHILD_META_MAX) childMeta.delete(childMeta.keys().next().value as string);
    try {
      sessionsDb.upsertChildSession({ sessionId: conversationId, provider: engine, parentSessionId: ctx.appSessionId, customName: childSessionName(who, input.task), model, effort });
    } catch (error) {
      console.warn(`[aidev-tools] delegate child session ${conversationId} not recorded: ${errorText(error)}`);
    }
  };
  if (resumeId) onConversation(resumeId);
  else task.base.sessionId = undefined;
  task.lastProgress = Date.now();
  const { agentCliEnv } = await import('@/modules/providers/index.js');
  let outcome: EngineOutcome;
  try {
    outcome = await runEngine(engine, { cwd: task.cwd, model, effort, instructions, prompt: input.task, access: ctx.access,
      permissionMode: ctx.conductor.permissionMode, strictModel: routed.plan.strict_model === true, signal: task.abort.signal,
      resumeId, onConversation, onProgress: () => { task.lastProgress = Date.now(); }, env: agentCliEnv(ctx.appSessionId) });
  } catch (error) {
    outcome = { text: '', limit: null, error: errorText(error) };
  }
  const stopped = task.abort.signal.aborted;
  const meta = task.base.sessionId ? childMeta.get(task.base.sessionId) : undefined;
  if (meta && outcome.contextTokens) meta.contextTokens = outcome.contextTokens;
  // the sub-run's end, record-only at the gateway (I-4): an account limit is named (it is the engine's real state);
  // one model's own share is not (it would block the whole engine for every chat) and ends as stopped, like the chat's
  const accountLimit = outcome.limit?.kind === 'account' ? outcome.limit : null;
  if (runId) {
    void callGateway('PATCH', `/runs/${runId}/outcome`, {
      exit_code: stopped ? 130 : outcome.limit?.kind === 'model' ? 0 : outcome.error || accountLimit ? 1 : 0, verify: false,
      ...(accountLimit ? { usage_limit: { type: accountLimit.type, resets_at: accountLimit.resetsAt } } : {}),
    }).catch((error: unknown) => console.warn(`[aidev-tools] delegate run ${runId} end report failed: ${errorText(error)}`));
  }
  if (stopped) {
    const message = task.stopReason === 'idle' ? '하위 작업이 30분 동안 진행이 없어 중단했습니다'
      : task.stopReason === 'limit' ? '하위 작업이 시간 상한(4시간)을 넘겨 중단했습니다' : '지휘자 턴이 끝나 하위 작업을 중단했습니다';
    return finish({ status: task.stopReason ? 'failed' : 'cancelled', report: outcome.text.slice(-REPORT_CHARS) || undefined,
      message: task.base.sessionId ? `${message} — sessionId로 맡기면 이 하위 대화를 이어 갑니다` : message });
  }
  if (outcome.limit) return pause(engine, outcome.limit.kind === 'model' ? outcome.limit.model : model, effort, outcome.limit.kind, outcome.limit.resetsAt);
  if (outcome.error) return finish({ status: 'failed', report: outcome.text.slice(-REPORT_CHARS) || undefined, message: outcome.error.slice(0, 1000) });

  const report = outcome.text.trim() ? outcome.text.slice(-REPORT_CHARS) : '(보고 없음)';
  const restarted = ctx.child && !resumeId ? ' (이전 하위 대화와 엔진이 달라 새 하위 대화로 시작했습니다)' : '';
  console.log(`[aidev-tools] delegate run=${runId ?? '-'} conductor=${task.conductorRunId} ${task.base.role ?? '-'} ${engine} ${model ?? ''}: done in ${seconds()}s${resumeId ? ' (continued)' : ''}`);
  return finish({ status: 'done', report, ...(restarted ? { message: restarted.trim() } : {}) });
}

function ensureWatch(): void {
  if (watch) return;
  watch = setInterval(() => {
    const now = Date.now();
    for (const task of tasks.values()) {
      if (!task.result && !task.abort.signal.aborted) {
        // stuck (nothing from the engine for 30 minutes) or past the absolute cap: stopped, reported as failed
        if (task.lastProgress && now - task.lastProgress > IDLE_LIMIT_MS) task.stopReason = 'idle';
        else if (now - task.startedAt > TURN_LIMIT_MS) task.stopReason = 'limit';
        // the conductor's run is no longer the chat's running turn (stopped, cut in on, ended without waiting)
        if (task.stopReason || !activeConductor?.(task.conductorRunId)) task.abort.abort();
      }
      if (task.result && now - task.finishedAt > FINISHED_KEEP_MS) tasks.delete(task.id);
    }
    if (!tasks.size && watch) {
      clearInterval(watch);
      watch = null;
    }
  }, WATCH_MS);
  watch.unref?.();
}

async function waitFor(task: Task, waitSec: number | null | undefined): Promise<DelegateResult> {
  if (task.result) return task.result;
  let timer: NodeJS.Timeout | null = null;
  const result = await Promise.race([task.done, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), clampWait(waitSec, task.maxWaitSec) * 1000); })]);
  if (timer) clearTimeout(timer);
  return result ?? { ...task.base, status: 'running', taskId: task.id, seconds: Math.round((Date.now() - task.startedAt) / 1000), message: '진행 중 — delegate_result{taskId}로 이어서 기다리세요. 결과를 받기 전에 턴을 끝내면 중단됩니다.' };
}

export const delegateTaskService = {
  /** Wires the chat runs (server/index.ts): how a turn's aidev run id finds its orchestration chat's running turn. */
  configure(deps: { activeConductor: ActiveConductor }): void {
    activeConductor = deps.activeConductor;
  },

  /** `delegate_task` from the conductor turn routed as aidev run `conductorRunId` (the MCP process's AIDEV_RUN_ID). */
  async start(conductorRunId: number | null, input: DelegateInput): Promise<DelegateResult> {
    const found = conductorRunId && activeConductor ? activeConductor(conductorRunId) : null;
    if (!conductorRunId || !found) return { status: 'unavailable', message: '오케스트레이션 채팅의 진행 중인 턴에서만 하위 작업을 맡길 수 있습니다' };
    const { appSessionId, conductor } = found;
    if (!conductor.cwd) return { status: 'unavailable', message: '이 채팅의 작업 폴더를 알 수 없습니다' };
    const mode: DelegateMode = input.mode === 'edit' ? 'edit' : 'read';
    const access = mode === 'read' ? 'read' : editAccess(conductor);
    if (!access) return { status: 'refused', message: '수정 위임은 권한 모드가 수정을 자동 허용할 때만(편집 자동 승인·자동·권한 우회) 됩니다 — 읽기로 맡기거나 직접 수정하세요' };
    const running = [...tasks.values()].filter((task) => !task.result);
    if (running.length >= MAX_RUNNING) return { status: 'busy', message: `하위 작업은 동시에 ${MAX_RUNNING}개까지입니다 — delegate_result로 진행 중인 것을 먼저 받으세요` };
    if (mode === 'edit' && running.some((task) => task.mode === 'edit' && task.cwd === conductor.cwd)) return { status: 'busy', message: '이 프로젝트에서 다른 수정 작업이 진행 중입니다 — 끝난 뒤 맡기세요' };
    // a sub-conversation of this chat, saved as its child session: continued from where it ended
    let child: ChildConversation | null = null;
    if (input.sessionId) {
      const row = sessionsDb.getSessionById(input.sessionId);
      if (!row || row.parent_session_id !== appSessionId || !row.provider_session_id) {
        return { status: 'expired', sessionId: input.sessionId, message: '이 채팅의 하위 대화를 찾지 못했습니다(삭제됐거나 다른 채팅의 것) — 지금까지의 내용을 담아 새로 맡기세요' };
      }
      if (running.some((task) => task.base.sessionId === row.session_id)) {
        return { status: 'busy', sessionId: row.session_id, message: '이 하위 대화는 아직 진행 중입니다 — delegate_result로 먼저 받으세요' };
      }
      child = { id: row.session_id, provider: row.provider, resumeId: row.provider_session_id };
    }
    const meta = child ? childMeta.get(child.id) : undefined;
    const tooLarge = child ? continueRefusal(meta?.contextTokens) : null;
    if (child && tooLarge) return { status: 'expired', sessionId: child.id, message: tooLarge };
    const task: Task = {
      id: randomUUID(), conductorRunId, appSessionId, cwd: conductor.cwd, mode, abort: new AbortController(), stopReason: null, startedAt: Date.now(), lastProgress: 0, finishedAt: 0,
      maxWaitSec: MAX_WAIT_SEC_BY_ENGINE[conductor.provider] ?? MAX_WAIT_SEC,
      base: { role: input.role?.trim() || meta?.role || null, agent: input.agent?.trim() || meta?.agent || null, engine: null, model: null, effort: null, runId: null, sessionId: child?.id },
      result: null, done: Promise.resolve(null as never),
    };
    // registered before anything is awaited: the concurrency and edit-lock checks above see it at once
    tasks.set(task.id, task);
    task.done = execute(task, { ...input, mode }, { appSessionId, conductor, access, child }).then((result) => {
      task.result = result;
      task.finishedAt = Date.now();
      return result;
    });
    ensureWatch();
    return waitFor(task, input.waitSec);
  },

  /** `delegate_result`: waits on a sub-task of the same conductor turn. */
  async result(conductorRunId: number | null, taskId: string, waitSec?: number | null): Promise<DelegateResult> {
    const task = tasks.get(taskId);
    if (!task || task.conductorRunId !== conductorRunId) return { status: 'expired', taskId, message: '이 하위 작업을 찾지 못했습니다(다른 턴의 작업이거나 지휘자 턴이 끝나 정리됨)' };
    return waitFor(task, waitSec);
  },

  /**
   * The sub-tasks still running, by chat: who works (role, engine, model), its sub-conversation, and the engine's last
   * event. Read by providers' /sessions/running so the chat list shows who is working.
   */
  runningWorkers(): Map<string, SubTaskWorker[]> {
    const byChat = new Map<string, SubTaskWorker[]>();
    for (const task of tasks.values()) {
      if (task.result) continue;
      const worker: SubTaskWorker = { role: task.base.role ?? null, engine: task.base.engine ?? null, model: task.base.model ?? null,
        sessionId: task.base.sessionId ?? null, startedAt: task.startedAt, lastProgressAt: task.lastProgress || task.startedAt };
      byChat.set(task.appSessionId, [...(byChat.get(task.appSessionId) ?? []), worker]);
    }
    return byChat;
  },

  /** The conductor's run settled (server/index.ts): its sub-tasks stop (their conversations stay, as child sessions). */
  conductorSettled(conductorRunId: number): void {
    for (const task of tasks.values()) {
      if (task.conductorRunId !== conductorRunId) continue;
      if (!task.result) task.abort.abort();
      tasks.delete(task.id);
    }
  },

  /** Server shutdown: every running sub-task stops. */
  closeAll(): void {
    for (const task of tasks.values()) if (!task.result) task.abort.abort();
    tasks.clear();
    if (watch) clearInterval(watch);
    watch = null;
  },
};
