import type { openStore } from './store.js';
import { EFFORT_LADDER, ENGINES, geminiFamily, type Engine, type RunRow } from './store-aidev.js';
import { JUDGE_USE_FIT, KNOWLEDGE_DIGEST_CHARS, LESSON_TOPK, PROMPT_BUDGET_CHARS, tierFor, type EngineAvailability, type OrchestrationConductor, type SpecialistJudge } from './routing.js';

/**
 * Orchestration (docs/aidev/ORCHESTRATION-PLAN.md): a chat started with the orchestration toggle on lets its worker — the
 * conductor — hand sub-tasks to specialists (`delegate_task` in the runtime). Every branch here starts from two switches:
 * the operator's `app_kv.delegation` (off | admin | on; absent = off) and the chat's own row in `session_orchestration`
 * (written once, §4.0). A chat without that row, or an account the switch leaves out, never reaches any of it (I-1).
 */
type Store = ReturnType<typeof openStore>;

/** What the user named for a role: an engine, and the model/effort when they named one. */
export type RoleSpec = { engine: Engine; model?: string | null; effort?: string | null };
export type Orchestration = { conductor: OrchestrationConductor | null; roles: Record<string, RoleSpec> };
/** What the role-assign turn read from a command (names as the user wrote them). */
export type RoleAssignment = { conductor: { name: string; engine?: string | null; effort?: string | null } | null; roles: Array<{ role: string; name: string; engine?: string | null; effort?: string | null }>; clear?: string[]; clear_all?: boolean };
export type RoleAssign = (text: string) => Promise<RoleAssignment | null>;

/** Sub-runs one conductor run may open (I-9): a guard against a runaway loop, not a budget — a long run used 12 by its 6th hour (ORCHESTRATION-PLAN §18.3 L3). */
export const MAX_CHILD_RUNS = 60;

export function delegationMode(store: Store): 'off' | 'admin' | 'on' {
  const value = store.kvGet('delegation');
  return value === 'on' || value === 'admin' ? value : 'off';
}
/** Whether this account may start orchestration chats (and its existing ones still work): the operator switch. */
export function delegationAllowed(store: Store, userId: number): boolean {
  const mode = delegationMode(store);
  return mode === 'on' || (mode === 'admin' && store.accountEngines(userId).role === 'admin');
}

const parse = <T>(value: string | null | undefined): T | null => { if (!value) return null; try { return JSON.parse(value) as T; } catch { return null; } };

/** The chat's orchestration (null for every other chat). */
export function sessionOrchestration(store: Store, userId: number, sessionId: string): Orchestration | null {
  const row = store.db.prepare('SELECT conductor, roles FROM session_orchestration WHERE user_id=? AND session_id=?').get(userId, sessionId) as { conductor: string | null; roles: string | null } | undefined;
  return row ? { conductor: parse<OrchestrationConductor>(row.conductor), roles: parse<Record<string, RoleSpec>>(row.roles) ?? {} } : null;
}

/**
 * Writes the chat's row once (§4.0) — only while the chat has no top-level run that was routed without orchestration, so a
 * chat that started without the toggle can never become one. Returns whether the chat is an orchestration chat now.
 */
export function adoptOrchestration(store: Store, userId: number, sessionId: string, data: Orchestration): boolean {
  if (sessionOrchestration(store, userId, sessionId)) return true;
  const plain = store.db.prepare(`SELECT 1 FROM runs r LEFT JOIN decision_log d ON d.id = r.decision_id
    WHERE r.user_id=? AND r.session_id=? AND r.parent_run_id IS NULL AND d.orchestration IS NULL LIMIT 1`).get(userId, sessionId);
  if (plain) return false;
  const now = Date.now();
  store.db.prepare('INSERT OR IGNORE INTO session_orchestration(user_id,session_id,conductor,roles,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(userId, sessionId, data.conductor ? JSON.stringify(data.conductor) : null, JSON.stringify(data.roles), now, now);
  return true;
}

export function saveOrchestration(store: Store, userId: number, sessionId: string, data: Orchestration) {
  store.db.prepare('UPDATE session_orchestration SET conductor=?, roles=?, updated_at=? WHERE user_id=? AND session_id=?')
    .run(data.conductor ? JSON.stringify(data.conductor) : null, JSON.stringify(data.roles), Date.now(), userId, sessionId);
}

/** Marks a route decision as an orchestration turn, with what it decided (moved into the chat's row when the chat gets its id). */
export function markDecision(store: Store, decisionId: number, data: Orchestration) {
  store.db.prepare('UPDATE decision_log SET orchestration=? WHERE id=?').run(JSON.stringify(data), decisionId);
}
export function decisionOrchestration(store: Store, decisionId: number | null, userId?: number): Orchestration | null {
  if (!decisionId) return null;
  const row = (userId === undefined ? store.db.prepare('SELECT orchestration FROM decision_log WHERE id=?').get(decisionId)
    : store.db.prepare('SELECT orchestration FROM decision_log WHERE id=? AND user_id=?').get(decisionId, userId)) as { orchestration: string | null } | undefined;
  return parse<Orchestration>(row?.orchestration);
}

/**
 * A run's end report gave it its chat (a new chat's first run): a run routed as an orchestration turn makes the chat one
 * (§4.0 ①). Never throws — the outcome report it rides on must not fail for it.
 */
export function adoptOnSessionAttached(store: Store, userId: number, before: RunRow, after: RunRow) {
  try {
    if (before.session_id || !after.session_id || !after.decision_id || !delegationAllowed(store, userId)) return;
    const data = decisionOrchestration(store, after.decision_id);
    if (data) adoptOrchestration(store, userId, after.session_id, data);
  } catch (error) { console.warn('[orchestration] adopt failed:', error instanceof Error ? error.message : error); }
}

/**
 * A new chat's first command that asks one model to conduct others ("opus의 지휘하에 gemini가 …") starts it as an
 * orchestration chat even without the toggle (2026-12-12: Lakmon started that way as a plain chat, and its Claude ran agy
 * itself on a model it picked). It must name a model or an engine near that word, so a word alone ("지휘자 화면") is not enough.
 */
export function asksConducting(text: string, dictionary: string[]): boolean {
  // the name must stand next to the word: a long brief's "Restrained orchestration" with "neon strips" far below is no ask
  return [...text.matchAll(/지휘|오케스트레이션|orchestrat/gi)].some((m) => namesModels(text.slice(Math.max(0, m.index - CONDUCT_REACH), m.index + m[0].length + CONDUCT_REACH), dictionary));
}
const CONDUCT_REACH = 60;

// ---- names the user may give (§4.2, §4.3) ----------------------------------------------------------
const FIXED_NAMES: Array<{ names: string[]; engine: Engine; model: string }> = [
  { names: ['haiku', '하이쿠'], engine: 'claude', model: 'haiku' },
  { names: ['sonnet', '소넷'], engine: 'claude', model: 'sonnet' },
  { names: ['opus', '오퍼스', '오푸스'], engine: 'claude', model: 'opus' },
  { names: ['fable', '페이블', 'best'], engine: 'claude', model: 'best' },
  // Codex families: each runs the newest model of its family the runtime's CLI lists (store-aidev codexFamily)
  { names: ['luna', '루나'], engine: 'codex', model: 'luna' },
  { names: ['terra', '테라'], engine: 'codex', model: 'terra' },
  { names: ['sol', '솔'], engine: 'codex', model: 'sol' },
  { names: ['astra', '아스트라'], engine: 'codex', model: 'astra' },
];
/** A concrete Codex model name (gpt-6.3-astra): one the family names do not cover when the user wants that exact model. */
const CODEX_MODEL_NAME = /gpt-\d+(?:\.\d+)*-(?:luna|terra|sol|astra)/;
/** A concrete Claude model name (claude-opus-5-5): that exact version, not the alias that moves to the next one (2026-12-13). */
const CLAUDE_MODEL_NAME = /claude-(?:haiku|sonnet|opus|fable)-\d+(?:-\d+)*/;
/** A concrete Gemini version (gemini-4-hydrogen): that version, not the family (gemini-hydrogen) that moves to the next one. */
const GEMINI_MODEL_NAME = /gemini-\d+(?:\.\d+)*-[a-z][a-z-]*/;
const ENGINE_NAMES: Array<{ names: string[]; engine: Engine }> = [
  { names: ['claude', '클로드'], engine: 'claude' }, { names: ['codex', '코덱스'], engine: 'codex' }, { names: ['gemini', '제미나이', '제미니'], engine: 'gemini' },
];
const ENGINE_LABEL: Record<Engine, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

/** The short name of an account model id: its last word (`gemini-4-neon` → neon, `claude-opus-5-5` → opus). */
const shortName = (id: string) => id.toLowerCase().split(/[-_.]/).filter((part) => /^[a-z]+$/.test(part)).pop() ?? id.toLowerCase();

/** Every name the user may write for this account: the fixed ladders, the engines, and the account's own Gemini models. */
export function nameDictionary(store: Store, userId: number): string[] {
  const gemini = store.catalog(userId, 'gemini').map((c) => c.model);
  return [...new Set([...FIXED_NAMES.flatMap((n) => n.names), ...ENGINE_NAMES.flatMap((n) => n.names), ...gemini, ...gemini.map(shortName)])].filter((n) => n.length >= 3 || /[가-힣]/.test(n));
}

/**
 * Stage 1 (§4.1): whether the command names a model or an engine at all. A Latin name is a whole word; a Korean one may not
 * follow another syllable ("콘솔" is no "솔"). No name → no role-assign turn.
 */
export function namesModels(text: string, dictionary: string[]): boolean {
  const lower = text.toLowerCase();
  if (CODEX_MODEL_NAME.test(lower) || CLAUDE_MODEL_NAME.test(lower) || GEMINI_MODEL_NAME.test(lower)) return true;
  return dictionary.some((name) => {
    const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return /[가-힣]/.test(name) ? new RegExp(`(^|[^가-힣])${escaped}`).test(lower) : new RegExp(`(^|[^a-z0-9.-])${escaped}($|[^a-z0-9.-])`).test(lower);
  });
}

/**
 * A name as the user wrote it → engine and model (§4.3): a model's own engine first (opus is Claude's unless the user said
 * Gemini), a Gemini family before its orchestrator variants, then the account's default; still more than one → a question.
 */
export function resolveName(store: Store, userId: number, name: string, engineHint?: string | null): { spec: RoleSpec } | { note: string } {
  const raw = name.trim().toLowerCase();
  const hinted = ENGINE_NAMES.find((e) => e.names.includes((engineHint ?? '').toLowerCase()))?.engine ?? (ENGINES.includes(engineHint as Engine) ? engineHint as Engine : null);
  const engineOnly = ENGINE_NAMES.find((e) => e.names.includes(raw));
  if (engineOnly) return { spec: { engine: engineOnly.engine, model: null } };
  const fixed = FIXED_NAMES.find((n) => n.names.includes(raw));
  if (fixed && (!hinted || hinted === fixed.engine)) return { spec: { engine: fixed.engine, model: fixed.model } };
  // a Codex or Claude model named exactly (gpt-6.3-astra, claude-opus-5-5) runs that model
  if (new RegExp(`^${CODEX_MODEL_NAME.source}$`).test(raw) && (!hinted || hinted === 'codex')) return { spec: { engine: 'codex', model: raw } };
  if (new RegExp(`^${CLAUDE_MODEL_NAME.source}$`).test(raw) && (!hinted || hinted === 'claude')) return { spec: { engine: 'claude', model: raw } };
  if (!hinted || hinted === 'gemini') {
    const models = store.catalog(userId, 'gemini').map((c) => c.model);
    // the account lists Gemini by family (gemini-hydrogen, 2026-12-13): a version of one named exactly runs that version
    if (geminiFamily(raw) !== raw && models.includes(geminiFamily(raw))) return { spec: { engine: 'gemini', model: raw } };
    let candidates = models.filter((id) => id.toLowerCase() === raw);
    if (!candidates.length) candidates = models.filter((id) => shortName(id) === raw);
    if (candidates.length > 1 && !raw.includes('orchestrator')) { const plain = candidates.filter((id) => !id.toLowerCase().includes('orchestrator')); if (plain.length) candidates = plain; }
    if (candidates.length > 1) { const fallback = store.defaultModel(userId, 'gemini'); if (fallback && candidates.includes(fallback)) candidates = [fallback]; }
    if (candidates.length === 1) return { spec: { engine: 'gemini', model: candidates[0] } };
    if (candidates.length > 1) return { note: `'${name}'에 맞는 Gemini 모델이 여럿입니다(${candidates.join(', ')}) — 어느 것인지 정확한 이름으로 알려 주세요` };
  }
  return { note: `'${name}'이라는 모델을 찾지 못했습니다${hinted ? ` (${ENGINE_LABEL[hinted]})` : ''}` };
}

/** A resolved spec the account can actually use; a signed-out engine stays assigned (its sub-task says so when it runs, §7.6). */
function usable(engines: EngineAvailability, spec: RoleSpec, label: string, notes: string[]): RoleSpec | null {
  const state = engines[spec.engine];
  if (!state?.allowed) { notes.push(`${label}: 이 계정에서 ${ENGINE_LABEL[spec.engine]} 사용이 꺼져 있어 지정하지 않았습니다`); return null; }
  if (!state.authenticated) notes.push(`${label}: ${ENGINE_LABEL[spec.engine]} 로그인이 풀려 있습니다 — 다시 로그인해야 이 역할이 돕니다`);
  return spec;
}
const effortOf = (engine: Engine, effort: string | null | undefined) => (effort && EFFORT_LADDER[engine].includes(effort) ? effort : null);

/** The model part of a per-model role (`계획(opus)` → `(opus)`), '' for any other role. */
const modelPart = (role: string) => /\([^()]+\)$/.exec(role)?.[0] ?? '';
/**
 * One job per group of models: of the jobs the same two or more models share, only the first is kept. "기능과 UI 등 모든
 * 부분을 opus와 astra가 상의해" was read as four jobs, so every agent stood there twice, four times over (2026-12-27).
 */
function onePerGroup(roles: Record<string, RoleSpec>): Record<string, RoleSpec> {
  const groups = new Map<string, string[]>();
  for (const role of Object.keys(roles)) if (modelPart(role)) { const job = role.slice(0, -modelPart(role).length); groups.set(job, [...(groups.get(job) ?? []), role]); }
  const kept = { ...roles };
  const seen = new Set<string>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const models = members.map((role) => `${roles[role].engine}:${roles[role].model ?? ''}`).sort().join(' ');
    if (seen.has(models)) for (const role of members) delete kept[role];
    seen.add(models);
  }
  return kept;
}

/**
 * Stage 3 (§4.1): the role-assign turn's reading → the chat's conductor and roles. Roles accumulate within the chat (a role
 * named again is replaced, `clear` drops it); a conductor on another engine than an ongoing chat's is left out (§4.0).
 * One role several models were named for ("opus, astra, neon이 상의해서 계획") is one role per model — `계획(opus)`,
 * `계획(astra)`, `계획(neon)` — so every named model works on it (12-21: one key per role kept only the last, neon). The
 * same models sharing several jobs share one (onePerGroup): the job this command names, before an earlier one's.
 */
export function applyAssignment(store: Store, userId: number, engines: EngineAvailability, before: Orchestration | null, assignment: RoleAssignment | null, chatEngine: Engine | null): Orchestration & { notes: string[] } {
  const notes: string[] = [];
  const roles: Record<string, RoleSpec> = assignment?.clear_all ? {} : { ...(before?.roles ?? {}) };
  // a role and its per-model entries go together: named again or cleared, all of them. A per-model key stays within the
  // 40 characters the runtime keeps of a role name: 22 for the role, 16 for the model.
  const dropRole = (role: string) => { for (const key of Object.keys(roles)) if (key === role || key.startsWith(`${role.slice(0, 22)}(`)) delete roles[key]; };
  for (const role of assignment?.clear ?? []) dropRole(role.trim());
  const models = new Map<string, number>();
  for (const item of assignment?.roles ?? []) {
    const role = item.role.trim().slice(0, 40);
    if (role && item.name) models.set(role, (models.get(role) ?? 0) + 1);
  }
  for (const role of models.keys()) dropRole(role);
  let conductor = before?.conductor ?? null;
  if (assignment?.conductor?.name) {
    const resolved = resolveName(store, userId, assignment.conductor.name, assignment.conductor.engine);
    if ('note' in resolved) notes.push(`지휘자: ${resolved.note}`);
    else if (chatEngine && resolved.spec.engine !== chatEngine) notes.push(`지휘자: 진행 중인 채팅의 엔진(${ENGINE_LABEL[chatEngine]})은 바꿀 수 없습니다 — 다른 엔진으로 지휘하려면 새 채팅에서 시작하세요`);
    else {
      const spec = usable(engines, resolved.spec, '지휘자', notes);
      if (spec) conductor = { engine: spec.engine, model: spec.model ?? null, effort: effortOf(spec.engine, assignment.conductor.effort) };
    }
  }
  const assigned: Record<string, RoleSpec> = {};
  for (const item of assignment?.roles ?? []) {
    const base = item.role.trim().slice(0, 40);
    if (!base || !item.name) continue;
    const role = (models.get(base) ?? 0) > 1 ? `${base.slice(0, 22)}(${item.name.trim().slice(0, 16)})` : base;
    const resolved = resolveName(store, userId, item.name, item.engine);
    if ('note' in resolved) { notes.push(`${role}: ${resolved.note}`); continue; }
    const spec = usable(engines, resolved.spec, role, notes);
    if (spec) assigned[role] = { engine: spec.engine, model: spec.model ?? null, effort: effortOf(spec.engine, item.effort) };
  }
  return { conductor, roles: onePerGroup({ ...assigned, ...roles }), notes };
}

/** Fable named by the user: its weekly share running out pauses the turn instead of falling back to Opus (§7.4). */
export const strictModel = (spec: { engine: Engine; model?: string | null } | null | undefined) => Boolean(spec && spec.engine === 'claude' && (spec.model === 'best' || spec.model === 'fable'));

// ---- the sub-task and resume routes (§6.1, §7.5) --------------------------------------------------------
function definition(agent: NonNullable<ReturnType<Store['agent']>>, depth: number) {
  const budget = PROMPT_BUDGET_CHARS[depth];
  return {
    id: agent.id, name: agent.name, version: agent.version, domain: agent.domain, description: agent.description,
    definition: { prompt: agent.prompt.length > budget ? `${agent.prompt.slice(0, budget)}…` : agent.prompt, tools: agent.tools ? JSON.parse(agent.tools) as string[] : null, model: agent.model, maxTurns: agent.max_turns,
      skills: agent.skills ? JSON.parse(agent.skills) as string[] : null, mcpServers: agent.mcp_servers ? JSON.parse(agent.mcp_servers) as Record<string, unknown> : null },
  };
}
/** The agent's verified lessons and knowledge at this depth — no trial lesson: a sub-run's outcome verifies nothing (I-4). */
function injection(store: Store, userId: number, agentId: number, depth: number) {
  const verified = store.lessons(agentId, userId, ['verified']).filter((l) => !l.promoted_version);
  const topk = LESSON_TOPK[depth];
  const lessons = [...verified.filter((l) => l.promoted_to_prompt), ...verified.filter((l) => !l.promoted_to_prompt).slice(0, Number.isFinite(topk) ? topk : undefined)];
  const parts: string[] = []; let used = 0;
  for (const k of KNOWLEDGE_DIGEST_CHARS[depth] > 0 ? store.knowledge(agentId, undefined, userId) : []) {
    const chunk = `### ${k.title}${k.source_url ? ` (${k.source_url}${k.source_date ? `, ${k.source_date}` : ''})` : ''}\n${depth >= 3 ? k.body : k.body.slice(0, 300)}`;
    if (used + chunk.length > KNOWLEDGE_DIGEST_CHARS[depth]) break;
    parts.push(chunk); used += chunk.length;
  }
  return { lessons: lessons.map((l) => ({ id: l.id, trigger: l.trigger, rule: l.rule, trial: false })), knowledge_digest: parts.join('\n\n') || null };
}

/** The orchestration a run belongs to: its chat's row, else (a new chat's first run, no id attached yet) its decision's mark. */
export function runOrchestration(store: Store, userId: number, run: RunRow): Orchestration | null {
  return (run.session_id ? sessionOrchestration(store, userId, run.session_id) : null) ?? decisionOrchestration(store, run.decision_id);
}

export type SubtaskInput = { text: string; sessionId: string | null; projectPath: string | null; parentRunId: number; role?: string | null; agent?: string | null; depth?: number | null };

/**
 * `/route {subtask}` (§6.1 ②): the specialist, engine and model of one sub-task, with none of route()'s side effects — no
 * decision row, no routing example, no create queue, no background design, no judge cache (I-3, I-4). The engine is the
 * role's (named by the user) or the conductor's, and never another one: a limit answers `limited` and the runtime pauses.
 */
export async function routeSubtask(store: Store, userId: number, engines: EngineAvailability, input: SubtaskInput, judge?: SpecialistJudge) {
  const refuse = (status: 'unavailable' | 'refused', message: string) => ({ subtask: true as const, status, message });
  if (!delegationAllowed(store, userId)) return refuse('unavailable', '오케스트레이션이 꺼져 있습니다');
  const parent = store.run(userId, input.parentRunId);
  if (!parent || parent.parent_run_id) return refuse('refused', '지휘자 run을 찾지 못했습니다');
  if (input.sessionId && parent.session_id && parent.session_id !== input.sessionId) return refuse('refused', '다른 채팅의 run입니다');
  const orchestration = (input.sessionId ? sessionOrchestration(store, userId, input.sessionId) : null) ?? runOrchestration(store, userId, parent);
  if (!orchestration) return refuse('unavailable', '오케스트레이션 세션이 아닙니다 — 오케스트레이션 토글을 켜고 새 채팅을 시작해야 합니다');
  const children = (store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND parent_run_id=?').get(userId, parent.id) as { n: number }).n;
  if (children >= MAX_CHILD_RUNS) return refuse('refused', `한 번의 지휘에서 맡길 수 있는 하위 작업(${MAX_CHILD_RUNS}개)을 모두 썼습니다`);

  const reason: string[] = [];
  const roleName = input.role?.trim() || null;
  // a per-model role of a job since merged into another one (`기능 설계(astra)`) still runs on its model
  const entries = Object.entries(orchestration.roles).map(([key, spec]) => ({ key: key.toLowerCase(), spec }));
  const asked = roleName?.toLowerCase() ?? '';
  const named = (entries.find(({ key }) => key === asked) ?? entries.find(({ key }) => modelPart(asked) && modelPart(key) === modelPart(asked)))?.spec ?? null;
  const engine = (named?.engine ?? (ENGINES.includes(parent.engine as Engine) ? parent.engine as Engine : null));
  if (!engine) return refuse('unavailable', '지휘자의 엔진을 알 수 없습니다');
  reason.push(named ? `role ${roleName}: ${engine}${named.model ? ` ${named.model}` : ''} (named by the user)` : `conductor's engine ${engine}`);
  const state = engines[engine];
  if (!state?.allowed) return refuse('unavailable', `이 계정에서 ${ENGINE_LABEL[engine]} 사용이 꺼져 있습니다`);
  if (!state.authenticated) return refuse('unavailable', `${ENGINE_LABEL[engine]} 로그인이 풀려 있습니다 — 다시 로그인한 뒤 이어서 지시하세요`);
  if (state.limited_until && state.limited_until > Date.now()) return { subtask: true as const, status: 'limited' as const, engine, model: named?.model ?? null, limited_until: state.limited_until, message: `${ENGINE_LABEL[engine]} 사용량 한도` };

  // the specialist: the conductor's pick, else the judge (asked afresh, nothing cached), else the generalist
  const specialists = store.agents(userId).filter((a) => a.domain !== 'meta' && a.name !== 'generalist');
  let agent = input.agent ? store.agent(userId, input.agent) : undefined;
  if (agent && agent.domain === 'meta') agent = undefined;
  let level: number | null = null;
  if (agent) reason.push(`conductor picked ${agent.name}`);
  else if (judge && specialists.length) {
    const verdict = await judge({ command: input.text, candidates: specialists.map((a) => ({ name: a.name, description: a.description })), current: null, ask: false, sessionId: null, projectPath: input.projectPath }).catch(() => null);
    const judged = verdict?.agent && verdict.agent !== 'generalist' && verdict.fit >= JUDGE_USE_FIT ? store.agent(userId, verdict.agent) : undefined;
    if (judged && judged.domain !== 'meta') { agent = judged; reason.push(`specialist judge: ${judged.name} (fit ${verdict!.fit.toFixed(2)})`); }
    level = typeof verdict?.level === 'number' && Number.isFinite(verdict.level) ? verdict.level : null;
  }
  agent ??= store.agent(userId, 'generalist');
  if (!agent) return refuse('unavailable', '전문가 목록이 비어 있습니다');
  const depth = Math.max(0, Math.min(4, Math.round(input.depth ?? level ?? 2)));
  const agentFloor = agent.name === 'generalist' ? 0 : (agent.min_tier ?? 0);
  const runDepth = Math.max(depth, agentFloor);

  const { tier } = tierFor(store, userId, engine, runDepth, agent, { sessionId: input.sessionId }, reason);
  // a model the user named outranks the floor and the ceiling (§4.5)
  if (named?.model) { tier.model = named.model; reason.push(`user named ${named.model}`); }
  if (named?.effort) { tier.effort = named.effort; reason.push(`user named effort ${named.effort}`); }
  return {
    subtask: true as const, status: 'ok' as const, role: roleName,
    agent: definition(agent, runDepth),
    plan: { engine, model: tier.model, effort: tier.effort, strict_model: strictModel(named), reason },
    scope: { depth: runDepth, task_kind: null },
    ...injection(store, userId, agent.id, runDepth),
  };
}

/**
 * `/route {resume}` (§7.5): the paused chat's next turn, sent by the runtime when the limit has lifted — the chat's own
 * agent, engine and model, no judge and nothing learned. Null when the chat is no orchestration chat (the runtime drops the pause).
 */
export function routeResume(store: Store, userId: number, sessionId: string) {
  if (!delegationAllowed(store, userId)) return null;
  const orchestration = sessionOrchestration(store, userId, sessionId);
  const last = store.lastRunForSession(userId, sessionId);
  if (!orchestration || !last || !ENGINES.includes(last.engine as Engine)) return null;
  const engine = last.engine as Engine;
  const agent = (last.agent_id ? store.agentById(last.agent_id) : undefined) ?? store.agent(userId, 'generalist');
  if (!agent || agent.domain === 'meta') return null;
  const depth = Math.max(0, Math.min(4, Math.round(last.depth ?? 2)));
  const conductor = orchestration.conductor?.engine === engine ? orchestration.conductor : null;
  return {
    resume: true as const, decision_id: null,
    agent: definition(agent, depth),
    plan: { engine, model: conductor?.model ?? last.model, effort: conductor?.effort ?? last.effort, strict_model: strictModel(conductor) },
    scope: { depth, task_kind: last.task_kind },
    orchestration: { conductor: orchestration.conductor, roles: orchestration.roles, notes: [] as string[], strict_model: strictModel(conductor) },
    ...injection(store, userId, agent.id, depth),
  };
}
