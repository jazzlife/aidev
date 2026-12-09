import { randomUUID } from 'node:crypto';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from '@openai/codex-sdk';

import { callGateway } from '@/modules/aidev-tools/aidev-tools.service.js';
import { delegatePauseService } from '@/modules/aidev-tools/delegate-pause.service.js';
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
 * - A sub-task runs as one headless turn on its engine, saved nowhere (Claude persistSession:false, Codex a subagent
 *   thread, Gemini's side turn deletes its conversation): the user's chat list never shows it. It has no platform tools.
 * - Its lifetime is the conductor's run: when that run is no longer the chat's running turn (stopped, cut in on, ended
 *   without waiting) the sub-task is stopped — checked every 10 s, and at once on the run's settled report.
 * - A usage limit pauses it (delegate-pause.service): the conductor is told `paused` and the chat resumes by itself
 *   once the limit lifts. The work never moves to another engine or model.
 * - Continuing a sub-conversation (`sessionId`) re-sends its earlier tasks and reports: no engine process is kept
 *   between calls, so nothing can be left running after the conductor's turn.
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
type EngineOutcome = { text: string; limit: EngineLimit | null; error: string | null };
type EngineTurn = { cwd: string; model: string | null; effort: string | null; instructions: string; prompt: string; access: Access; permissionMode: string | null; strictModel: boolean; signal: AbortSignal };

type Task = {
  id: string;
  conductorRunId: number;
  cwd: string;
  mode: DelegateMode;
  abort: AbortController;
  timedOut: boolean;
  startedAt: number;
  finishedAt: number;
  /** The longest one delegate_task / delegate_result call waits, by the conductor's engine (MAX_WAIT_SEC_BY_ENGINE). */
  maxWaitSec: number;
  base: Pick<DelegateResult, 'role' | 'agent' | 'engine' | 'model' | 'effort' | 'runId' | 'sessionId'>;
  result: DelegateResult | null;
  done: Promise<DelegateResult>;
};
type SubSession = { id: string; conductorRunId: number; role: string | null; agent: string | null; history: Array<{ task: string; report: string }>; lastUsed: number };

/** Sub-turns running at once in this runtime (I-9). */
const MAX_RUNNING = 3;
/** Sub-conversations kept (I-9): the oldest goes first. */
const MAX_SESSIONS = 4;
const SESSION_IDLE_MS = 20 * 60_000;
const WATCH_MS = 10_000;
/** The longest one sub-turn may run. */
const TURN_LIMIT_MS = 60 * 60_000;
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
const sessions = new Map<string, SubSession>();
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
      '- 마지막 메시지가 보고다: 한 일, 바꾼 파일(경로), 확인한 것(실행한 명령과 결과), 확인하지 못한 것과 남은 문제를 사실대로 적는다. 하지 않은 일을 했다고 쓰지 않는다.',
    ].join('\n'),
    `## 전문가 지침\n${input.agent.prompt.trim()}`,
    input.lessons.length ? `## 이전 실행에서 얻은 교훈 (반드시 지킬 것)\n${input.lessons.map((lesson) => `- ${lesson}`).join('\n')}` : null,
    input.knowledgeDigest ? `## 검증된 최신 지식\n${input.knowledgeDigest.trim()}` : null,
  ];
  return parts.filter((part): part is string => part !== null).join('\n\n');
}

/** Pure part (exported for tests): the prompt — a continued sub-conversation re-reads its earlier tasks and reports first. */
export function subTaskPrompt(task: string, history: Array<{ task: string; report: string }>): string {
  if (!history.length) return task;
  const earlier = history.slice(-6).map((entry, index) => `### 작업 ${index + 1}\n${entry.task.slice(0, 4000)}\n### 보고 ${index + 1}\n${entry.report.slice(-6000)}`).join('\n\n');
  return `## 이 하위 대화의 앞선 작업과 네 보고 (이어서 하는 작업이다)\n${earlier}\n\n## 이번 작업\n${task}`;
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
  try {
    const stream = query({
      prompt: turn.prompt,
      options: {
        cwd: turn.cwd, ...(model ? { model } : {}), ...(turn.effort ? { effort: turn.effort as 'high' } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: turn.instructions },
        ...access,
        // a side turn: no transcript (never a conversation in the user's project), no user or project settings
        settingSources: [], persistSession: false, abortController,
      } as NonNullable<Parameters<typeof query>[0]['options']>,
    });
    for await (const message of stream) {
      const record = message as { type?: string; rate_limit_info?: Record<string, unknown>; message?: { content?: Array<{ type?: string; text?: string }> }; result?: string; is_error?: boolean; subtype?: string };
      if (record.type === 'rate_limit_event') {
        const info = record.rate_limit_info ?? {};
        providerUsageLimitsService.recordClaude(info);
        if (isBlockingRateLimit(info)) blocking = normalizeUsageLimit(info);
        else if (info.status === 'rejected' && isModelScopedUsageLimit(info.rateLimitType)) modelScoped = normalizeUsageLimit(info);
        else if (info.status === 'allowed' || info.status === 'allowed_warning') blocking = null;
      } else if (record.type === 'assistant') {
        const text = (record.message?.content ?? []).filter((block) => block.type === 'text' && block.text).map((block) => block.text).join('\n');
        if (text.trim()) lastText = text;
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
      return runClaude({ ...turn, model: 'opus' });
    }
    providerUsageLimitsService.recordBlock('claude', blocking);
    return { text, limit: { kind: 'account', type: blocking.type, resetsAt: blocking.resetsAt }, error: null };
  }
  if (!error) providerUsageLimitsService.recordClear('claude');
  return { text, limit: null, error };
}

async function runCodex(turn: EngineTurn): Promise<EngineOutcome> {
  const { providerUsageLimitsService, isCodexUsageLimit } = await import('@/modules/providers/index.js');
  const codex = new Codex({ config: { ...codexSandboxConfig(), developer_instructions: turn.instructions } as never });
  // where Landlock stands in for bubblewrap (the server's runtime containers) workspace-write cannot run a command at
  // all; there the user's own container is the isolation, as for the chat's own Codex turns (2026-10-13)
  const sandboxMode = turn.access === 'read' ? 'read-only' : turn.access === 'bypass' || codexCheckSandboxMode() === 'read-only' ? 'danger-full-access' : 'workspace-write';
  // a subagent thread: the session indexer skips it, so it never shows as one of the user's chats
  const thread = codex.startThread({ threadSource: 'subagent', workingDirectory: turn.cwd, skipGitRepoCheck: true, sandboxMode, approvalPolicy: 'never', ...(turn.model ? { model: turn.model } : {}), ...(turn.effort ? { modelReasoningEffort: turn.effort as 'high' } : {}) });
  try {
    const result = await thread.run(turn.prompt, { signal: turn.signal });
    providerUsageLimitsService.recordClear('codex');
    return { text: result.finalResponse ?? '', limit: null, error: null };
  } catch (caught) {
    noteCodexTurnError(caught);
    const message = errorText(caught);
    if (!turn.signal.aborted && isCodexUsageLimit(message)) {
      providerUsageLimitsService.recordBlock('codex', { type: 'unknown', resetsAt: null });
      return { text: '', limit: { kind: 'account', type: 'unknown', resetsAt: null }, error: null };
    }
    return { text: '', limit: null, error: message };
  }
}

async function runGemini(turn: EngineTurn): Promise<EngineOutcome> {
  const { askGeminiSideTurn, isGeminiUsageLimit } = await import('@/modules/providers/index.js');
  try {
    const text = await askGeminiSideTurn({ label: 'delegate', instructions: turn.instructions, prompt: turn.prompt, cwd: turn.cwd, model: turn.model, effort: turn.effort,
      access: turn.access === 'read' ? 'read' : turn.access === 'bypass' ? 'check' : 'edit', timeoutMs: TURN_LIMIT_MS, signal: turn.signal });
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
async function execute(task: Task, input: DelegateInput & { mode: DelegateMode }, ctx: { appSessionId: string; conductor: ConductorTurn; access: Access; session: SubSession | null }): Promise<DelegateResult> {
  const seconds = () => Math.round((Date.now() - task.startedAt) / 1000);
  const finish = (result: Omit<DelegateResult, 'taskId'>): DelegateResult => ({ ...task.base, ...result, taskId: task.id, seconds: seconds() });
  const pause = (engine: string, model: string | null, effort: string | null, limitKind: 'account' | 'model', blockedUntil: number | null) => {
    delegatePauseService.pause({
      kind: 'subtask', sessionId: ctx.appSessionId, userId: ctx.conductor.userId, parentRunId: task.conductorRunId, role: task.base.role ?? null,
      engine, model, effort, task: input.task, lastReport: ctx.session?.history.at(-1)?.report.slice(-4000) ?? null,
      resumeOptions: ctx.conductor.options, limitKind, blockedUntil,
    });
    if (ctx.session) sessions.delete(ctx.session.id);
    const who = `${task.base.role ? `'${task.base.role}'(` : ''}${ENGINE_LABEL[engine] ?? engine}${model ? ` ${model}` : ''}${task.base.role ? ')' : ''}`;
    return finish({ status: 'paused', engine, model, blockedUntil, sessionId: undefined,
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
  const timer = setTimeout(() => { task.timedOut = true; task.abort.abort(); }, TURN_LIMIT_MS);
  timer.unref?.();
  let outcome: EngineOutcome;
  try {
    outcome = await runEngine(engine, { cwd: task.cwd, model, effort, instructions, prompt: subTaskPrompt(input.task, ctx.session?.history ?? []), access: ctx.access,
      permissionMode: ctx.conductor.permissionMode, strictModel: routed.plan.strict_model === true, signal: task.abort.signal });
  } catch (error) {
    outcome = { text: '', limit: null, error: errorText(error) };
  } finally {
    clearTimeout(timer);
  }
  const stopped = task.abort.signal.aborted;
  // the sub-run's end, record-only at the gateway (I-4): an account limit is named (it is the engine's real state);
  // one model's own share is not (it would block the whole engine for every chat) and ends as stopped, like the chat's
  const accountLimit = outcome.limit?.kind === 'account' ? outcome.limit : null;
  if (runId) {
    void callGateway('PATCH', `/runs/${runId}/outcome`, {
      exit_code: stopped ? 130 : outcome.limit?.kind === 'model' ? 0 : outcome.error || accountLimit ? 1 : 0, verify: false,
      ...(accountLimit ? { usage_limit: { type: accountLimit.type, resets_at: accountLimit.resetsAt } } : {}),
    }).catch((error: unknown) => console.warn(`[aidev-tools] delegate run ${runId} end report failed: ${errorText(error)}`));
  }
  if (stopped) return finish({ status: task.timedOut ? 'failed' : 'cancelled', report: outcome.text.slice(-REPORT_CHARS) || undefined, message: task.timedOut ? '하위 작업이 시간 상한(60분)을 넘겨 중단했습니다' : '지휘자 턴이 끝나 하위 작업을 중단했습니다' });
  if (outcome.limit) return pause(engine, outcome.limit.kind === 'model' ? outcome.limit.model : model, effort, outcome.limit.kind, outcome.limit.resetsAt);
  if (outcome.error) return finish({ status: 'failed', report: outcome.text.slice(-REPORT_CHARS) || undefined, message: outcome.error.slice(0, 1000) });

  const report = outcome.text.trim() ? outcome.text.slice(-REPORT_CHARS) : '(보고 없음)';
  // the sub-conversation this call continues, or a new one (the oldest goes when there are too many)
  let session = ctx.session && sessions.has(ctx.session.id) ? ctx.session : null;
  if (!session) {
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (oldest) sessions.delete(oldest.id);
    }
    session = { id: randomUUID(), conductorRunId: task.conductorRunId, role: task.base.role ?? null, agent: routed.agent.name, history: [], lastUsed: Date.now() };
    sessions.set(session.id, session);
  }
  session.history.push({ task: input.task, report });
  session.history = session.history.slice(-6);
  session.lastUsed = Date.now();
  console.log(`[aidev-tools] delegate run=${runId ?? '-'} conductor=${task.conductorRunId} ${task.base.role ?? '-'} ${engine} ${model ?? ''}: done in ${seconds()}s`);
  return finish({ status: 'done', report, sessionId: session.id });
}

function ensureWatch(): void {
  if (watch) return;
  watch = setInterval(() => {
    const now = Date.now();
    for (const task of tasks.values()) {
      // the conductor's run is no longer the chat's running turn (stopped, cut in on, ended without waiting)
      if (!task.result && !activeConductor?.(task.conductorRunId)) task.abort.abort();
      if (task.result && now - task.finishedAt > FINISHED_KEEP_MS) tasks.delete(task.id);
    }
    for (const session of sessions.values()) {
      if (now - session.lastUsed > SESSION_IDLE_MS || !activeConductor?.(session.conductorRunId)) sessions.delete(session.id);
    }
    if (!tasks.size && !sessions.size && watch) {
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
    let session: SubSession | null = null;
    if (input.sessionId) {
      session = sessions.get(input.sessionId) ?? null;
      if (!session || session.conductorRunId !== conductorRunId) {
        return { status: 'expired', sessionId: input.sessionId, message: '하위 대화가 사라졌습니다(지휘자 턴 종료·20분 미사용) — 지금까지의 내용을 담아 새로 맡기세요' };
      }
      session.lastUsed = Date.now();
    }
    const task: Task = {
      id: randomUUID(), conductorRunId, cwd: conductor.cwd, mode, abort: new AbortController(), timedOut: false, startedAt: Date.now(), finishedAt: 0,
      maxWaitSec: MAX_WAIT_SEC_BY_ENGINE[conductor.provider] ?? MAX_WAIT_SEC,
      base: { role: input.role?.trim() || session?.role || null, agent: input.agent?.trim() || session?.agent || null, engine: null, model: null, effort: null, runId: null, sessionId: session?.id },
      result: null, done: Promise.resolve(null as never),
    };
    // registered before anything is awaited: the concurrency and edit-lock checks above see it at once
    tasks.set(task.id, task);
    task.done = execute(task, { ...input, mode }, { appSessionId, conductor, access, session }).then((result) => {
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

  /** The conductor's run settled (server/index.ts): its sub-tasks stop and its sub-conversations close. */
  conductorSettled(conductorRunId: number): void {
    for (const task of tasks.values()) {
      if (task.conductorRunId !== conductorRunId) continue;
      if (!task.result) task.abort.abort();
      tasks.delete(task.id);
    }
    for (const session of sessions.values()) if (session.conductorRunId === conductorRunId) sessions.delete(session.id);
  },

  /** Server shutdown: every running sub-task stops. */
  closeAll(): void {
    for (const task of tasks.values()) if (!task.result) task.abort.abort();
    tasks.clear();
    sessions.clear();
    if (watch) clearInterval(watch);
    watch = null;
  },
};
