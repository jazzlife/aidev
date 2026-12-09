import { aidevToolsService, callGateway } from '@/modules/aidev-tools/aidev-tools.service.js';
import { delegatePausesDb, sessionsDb } from '@/modules/database/index.js';
import type { DelegatePauseRow } from '@/modules/database/index.js';

/**
 * Work of an orchestration chat paused on a usage limit (docs/aidev/ORCHESTRATION-PLAN.md §7): notify → pause → check
 * every 5 minutes → resume. Every limit is met the same way — a sub-task (any role, named or not) or the conductor's own
 * turn, an account limit or one model's own share (Fable) — and the work never moves to another engine or model.
 *
 * Pauses live in the runtime database (`delegate_pauses`), so they outlast a restart. The timer runs only while there is
 * one. A lifted pause resumes the chat with one detached turn (no client needed, never interrupting a running turn: a
 * busy chat is tried again at the next check) that the gateway routes as the chat's own conductor (`/route {resume}`).
 * Used by delegate-task.service (sub-task pauses), server/index.ts (conductor pauses, start-up, shutdown) and the
 * aidev-tools routes (the apps' pause card).
 */

type ResumeTurn = (input: { sessionId: string; userId: string | number | null; content: string; options: Record<string, unknown> }) => Promise<{ started: boolean; error: string | null }>;
type Deps = { runDetachedTurn: ResumeTurn; isBusy: (sessionId: string) => boolean };

export type DelegatePauseRequest = {
  kind: 'subtask' | 'conductor';
  sessionId: string;
  userId: string | number | null;
  parentRunId: number | null;
  role: string | null;
  engine: string;
  model: string | null;
  effort: string | null;
  task: string | null;
  lastReport: string | null;
  resumeOptions: Record<string, unknown>;
  limitKind: 'account' | 'model';
  blockedUntil: number | null;
};

const CHECK_MS = 5 * 60_000;
/** A weekly window plus a day: a pause that never lifts by then is dropped (and the user told). */
const PAUSE_TTL_MS = 8 * 24 * 3600_000;
const ENGINE_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

let deps: Deps | null = null;
let timer: NodeJS.Timeout | null = null;
let checking = false;

const label = (row: { role: string | null; engine: string; model: string | null }) => `${row.role ? `'${row.role}'(` : ''}${ENGINE_LABEL[row.engine] ?? row.engine}${row.model ? ` ${row.model}` : ''}${row.role ? ')' : ''}`;
const clipText = (text: string | null, max: number) => (text && text.length > max ? `${text.slice(0, max)}…` : text ?? '');

function notify(code: 'delegate.paused' | 'delegate.resumed' | 'delegate.expired', row: DelegatePauseRow, detail: string): void {
  const sessionName = sessionsDb.getSessionById(row.session_id)?.custom_name ?? null;
  void aidevToolsService.reportNotification({ code, sessionId: row.session_id, provider: row.engine, meta: { message: detail } }, sessionName);
}

function ensureTimer(): void {
  if (timer || delegatePausesDb.count() === 0) return;
  timer = setInterval(() => { void delegatePauseService.check(); }, CHECK_MS);
  timer.unref?.();
}

function stopTimerWhenEmpty(): void {
  if (timer && delegatePausesDb.count() === 0) {
    clearInterval(timer);
    timer = null;
  }
}

/**
 * Pure part (exported for tests): whether a pause can be resumed now. Its own reset time must have passed; an account
 * limit also needs this runtime's usage picture to hold no block on the engine (it lifts at the window's reset, or five
 * hours after a refusal without one). One model's own share has no account picture: its reset time decides.
 */
export function pauseLifted(row: Pick<DelegatePauseRow, 'blocked_until' | 'limit_kind' | 'engine'>, limits: Partial<Record<string, { blockedUntil: number | null }>>, now = Date.now()): boolean {
  if (row.blocked_until && row.blocked_until > now) return false;
  if (row.limit_kind === 'model') return true;
  return (limits[row.engine]?.blockedUntil ?? null) === null;
}

/** Pure part (exported for tests): the message that resumes a chat's lifted pauses. */
export function resumeMessage(rows: DelegatePauseRow[]): string {
  const conductor = rows.find((row) => row.kind === 'conductor');
  const subtasks = rows.filter((row) => row.kind === 'subtask');
  const lines = ['[재개] 사용량 한도가 풀려 멈췄던 작업을 이어서 진행하세요.'];
  if (conductor) lines.push(`지휘자 턴이 ${label(conductor)} 한도로 멈췄습니다. 그 턴의 명령: ${clipText(conductor.task, 2000) || '(알 수 없음)'}`);
  if (subtasks.length) {
    lines.push('한도로 멈췄던 하위 작업 — 같은 역할로 다시 맡기세요(새 하위 대화이므로 아래 내용을 담아 맡긴다):');
    for (const row of subtasks) {
      lines.push(`- ${label(row)} 작업: ${clipText(row.task, 2000)}${row.last_report ? `\n  마지막 보고: ${clipText(row.last_report, 1500)}` : ''}`);
    }
  }
  return lines.join('\n');
}

type ResumeRoute = {
  agent: { id: number; name: string; version: number; description: string; definition: { prompt: string; tools: string[] | null; model: string | null; maxTurns: number | null; skills: string[] | null; mcpServers: Record<string, unknown> | null } };
  plan: { engine: string; model: string | null; effort: string | null; strict_model: boolean };
  scope: { depth: number; task_kind: string | null };
  orchestration: { roles: Record<string, unknown>; notes: string[] };
  lessons: Array<{ trigger: string; rule: string }>;
  knowledge_digest: string | null;
};

/** Resumes one chat's lifted pauses; true when the turn started (the rows are then removed). */
async function resumeSession(sessionId: string, rows: DelegatePauseRow[]): Promise<boolean> {
  if (!deps || deps.isBusy(sessionId)) return false;
  const content = resumeMessage(rows);
  const base = rows.find((row) => row.kind === 'conductor') ?? rows[0];
  const options = JSON.parse(base.resume_options || '{}') as Record<string, unknown>;
  let routed: ResumeRoute;
  try {
    routed = await callGateway('POST', '/route', { text: content.slice(0, 32000), sessionId, resume: true, projectPath: typeof options.projectPath === 'string' ? options.projectPath : null }) as unknown as ResumeRoute;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // the chat is no orchestration chat any more (the switch was turned off): nothing will resume it
    if (/not an orchestration chat|오케스트레이션/i.test(message)) {
      delegatePausesDb.delete(rows.map((row) => row.id));
      console.log(`[aidev-tools] delegate pause ${sessionId}: dropped — ${message}`);
    } else {
      console.warn(`[aidev-tools] delegate pause ${sessionId}: resume route failed: ${message}`);
    }
    return false;
  }
  if (deps.isBusy(sessionId)) return false;
  const created = await callGateway('POST', '/runs', { session_id: sessionId, agent_id: routed.agent.id, agent_version: routed.agent.version, engine: routed.plan.engine, model: routed.plan.model, effort: routed.plan.effort, depth: routed.scope.depth, task_kind: routed.scope.task_kind });
  const runId = Number(created.run_id);
  const aidev = {
    runId, decisionId: null,
    agent: { name: routed.agent.name, version: routed.agent.version, description: routed.agent.description, prompt: routed.agent.definition.prompt, tools: routed.agent.definition.tools, model: routed.agent.definition.model, maxTurns: routed.agent.definition.maxTurns, skills: routed.agent.definition.skills, mcpServers: routed.agent.definition.mcpServers },
    lessons: routed.lessons.map((lesson) => `${lesson.trigger} → ${lesson.rule}`),
    knowledgeDigest: routed.knowledge_digest,
    engine: routed.plan.engine, model: routed.plan.model, effort: routed.plan.effort, target: null, device: null,
    scope: { depth: routed.scope.depth, taskKind: routed.scope.task_kind, risk: null, remoteAction: null },
    delegation: true, roles: routed.orchestration.roles, roleNotes: [], strictModel: routed.plan.strict_model === true,
  };
  // the paused turn's own composer options (its model and effort as it ran), the gateway's plan where it had none
  const turnOptions = { ...options, model: options.model ?? routed.plan.model, effort: options.effort ?? routed.plan.effort, aidev };
  const pending = deps.runDetachedTurn({ sessionId, userId: base.user_id, content, options: turnOptions });
  // dispatch reserves the chat synchronously: busy right after the call means this turn is the chat's run
  const started = deps.isBusy(sessionId);
  void pending.then((result) => {
    if (!result.started) console.warn(`[aidev-tools] delegate resume ${sessionId}: not started — ${result.error ?? 'unknown'}`);
  }).catch((error: unknown) => console.warn(`[aidev-tools] delegate resume ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`));
  if (!started) {
    // the run was opened for a turn that never ran: closed as stopped, nothing to verify
    void aidevToolsService.reportRunEnd(runId, { sessionId, exitCode: 0, aborted: true, usageLimit: null });
    return false;
  }
  delegatePausesDb.delete(rows.map((row) => row.id));
  for (const row of rows) notify('delegate.resumed', row, `${label(row)} 작업을 이어 갑니다`);
  console.log(`[aidev-tools] delegate resume ${sessionId}: run ${runId} (${rows.length} paused)`);
  return true;
}

export const delegatePauseService = {
  /** Wires the detached chat turn (server/index.ts, which owns the chat runtime) and restarts the timer for pauses left from before. */
  configure(next: Deps): void {
    deps = next;
    // never in the way of the server's start: a database without the table (a failed migration) only logs
    try {
      ensureTimer();
    } catch (error) {
      console.warn(`[aidev-tools] delegate pauses unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  },

  /** Records a pause (the same work paused again updates its row), tells the user, and makes sure the check runs. */
  pause(request: DelegatePauseRequest): DelegatePauseRow {
    const userId = request.userId === null ? null : Number(request.userId);
    const row = delegatePausesDb.record({ ...request, userId: Number.isFinite(userId) ? userId : null, ttlMs: PAUSE_TTL_MS });
    const until = row.blocked_until ? ` — ${new Date(row.blocked_until).toLocaleString()} 이후 해제 예상` : '';
    notify('delegate.paused', row, `${label(row)} ${row.kind === 'conductor' ? '지휘자 턴' : '작업'}이 ${row.limit_kind === 'model' ? '모델 몫' : '사용량'} 한도로 멈췄습니다${until}`);
    console.log(`[aidev-tools] delegate pause ${row.session_id}: ${row.kind} ${label(row)} until ${row.blocked_until ? new Date(row.blocked_until).toISOString() : 'unknown'}`);
    ensureTimer();
    return row;
  },

  /** One pass: drops expired pauses, resumes each chat whose pauses lifted. Exported for tests. */
  async check(now = Date.now()): Promise<void> {
    if (checking) return;
    checking = true;
    try {
      const rows = delegatePausesDb.list();
      const expired = rows.filter((row) => row.expires_at <= now);
      if (expired.length) {
        delegatePausesDb.delete(expired.map((row) => row.id));
        for (const row of expired) notify('delegate.expired', row, `${label(row)} 작업의 한도가 풀리지 않아 일시정지를 끝냈습니다`);
      }
      // Lazy: the providers module imports this module's barrel (see lesson-curator.service.ts).
      const { providerUsageLimitsService } = await import('@/modules/providers/index.js');
      const limits = providerUsageLimitsService.snapshot(now);
      const bySession = new Map<string, DelegatePauseRow[]>();
      for (const row of rows) {
        if (row.expires_at <= now || !pauseLifted(row, limits, now)) continue;
        bySession.set(row.session_id, [...(bySession.get(row.session_id) ?? []), row]);
      }
      for (const [sessionId, lifted] of bySession) {
        await resumeSession(sessionId, lifted).catch((error: unknown) => {
          console.warn(`[aidev-tools] delegate resume ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } finally {
      checking = false;
      stopTimerWhenEmpty();
    }
  },

  /** The chat's pauses for the apps' card (`detail`: the line it shows). */
  list(sessionId: string) {
    return delegatePausesDb.listForSession(sessionId).map((row) => ({
      id: row.id, kind: row.kind, role: row.role, engine: row.engine, model: row.model, limitKind: row.limit_kind,
      blockedUntil: row.blocked_until, createdAt: row.created_at, expiresAt: row.expires_at, task: clipText(row.task, 300) || null,
      detail: `${row.kind === 'conductor' ? '지휘자 턴' : row.role ? `'${row.role}' 작업` : '하위 작업'}(${ENGINE_LABEL[row.engine] ?? row.engine}${row.model ? ` ${row.model}` : ''} ${row.limit_kind === 'model' ? '모델 몫' : '사용량'} 한도)`,
    }));
  },

  /** Cancels one pause of the chat (the card's cancel button); false when there was none. */
  cancel(id: string, sessionId: string): boolean {
    if (!delegatePausesDb.listForSession(sessionId).some((row) => row.id === id)) return false;
    const removed = delegatePausesDb.delete([id]) > 0;
    stopTimerWhenEmpty();
    return removed;
  },

  /** Stops the timer (server shutdown); the pauses stay for the next start. */
  close(): void {
    if (timer) clearInterval(timer);
    timer = null;
  },
};
