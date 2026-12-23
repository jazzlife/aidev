import type { IncomingMessage, ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import type { openStore } from './store.js';
import { EFFORT_LADDER, ENGINES, MODEL_LADDER, routingHint, type Engine, type RunRow } from './store-aidev.js';
import type { LayaClient } from './laya.js';
import type { Push } from './push.js';
import { createNotifier } from './notify.js';
import { EXEC_SHELLS, RpcError, screenOpts, type ExecShell, type RunnerHub } from './runner-hub.js';
import { parseUiCommand, type UiControl } from './ui-control.js';
import type { RemoteGate } from './remote-gate.js';
import { applyLessonOutcome, promote } from './lesson-loop.js';
import { downgradeEnabled, runTierPolicy, setTierPolicy } from './tier-policy.js';
import { runEngineWeights } from './engine-weights.js';
import { createKnowledgeRefresher, decideProposal } from './knowledge-refresh.js';
import { decideNext, type NextAction } from './escalation.js';
import { decide, listKinds } from './laya-questions.js';
import { API_KEY_SCOPES, type ApiKeyScope } from './api-keys.js';
import fs from 'node:fs';
import type { Preview } from './preview.js';
import { launchCommand, validateLaunch, type DebugHub } from './debug-hub.js';
import type { ConsoleHub } from './console-hub.js';
import { ShipError, type PlatformShip } from './platform-ship.js';
import { GithubOauthError, type GithubOauth } from './github-oauth.js';
import { applyEffortCap, applyModelFloor, ARCHITECT_MIN_DEPTH, evaluateJudge, evaluateRouting, prejudge, route, runTeachesAgent, splitTier, tierOf, TIER_TABLE, type EngineAvailability, type JudgeVerdict, type RouteInput, type SpecialistJudge } from './routing.js';
import { MODEL_CATALOG, policySteps, previewPolicy, stepKey } from './provider-policy.js';
/** The engines the runtime runs the specialist judge on. */
const JUDGE_ENGINES: Engine[] = ['claude', 'codex'];
/** How long an account's OpenCode model list is trusted before the runtime is asked again (as the sign-in probe). */
const ENGINE_MODELS_CACHE_MS = 60_000;
import { syncModelScores } from './model-scores.js';
import { adoptOnSessionAttached, adoptOrchestration, applyAssignment, asksConducting, decisionOrchestration, delegationAllowed, markDecision, MAX_CHILD_RUNS, nameDictionary, namesModels, routeResume, routeSubtask, runOrchestration, saveOrchestration, sessionOrchestration, strictModel, type Orchestration, type RoleAssign, type RoleAssignment } from './orchestration.js';
/** Hard limit of one judge call in the runtime; a send waits less (routing.ts AIDEV_JUDGE_WAIT_MS) and the rest is cached. */
const JUDGE_TIMEOUT_MS = Number(process.env.AIDEV_JUDGE_TIMEOUT_MS ?? 60_000);
/** How long an orchestration command waits for the role-assign turn (ORCHESTRATION-PLAN §4.1); past it the roles stay as they were. */
const ROLE_ASSIGN_TIMEOUT_MS = Number(process.env.AIDEV_ROLE_ASSIGN_TIMEOUT_MS ?? 15_000);

/**
 * /api/aidev/* — routing, decisions, agent catalog, runs, lessons, knowledge, engines, targets
 * (IMPLEMENTATION-PLAN §3.3). Everything requires a gateway session; admin-only routes check `role`.
 */
type Store = ReturnType<typeof openStore>;
type Session = { user: { id: number; username: string; runtime: string }; sid: string };
export type AidevDeps = {
  store: Store; laya: LayaClient;
  /** Authenticated fetch against the caller's CloudCLI runtime (path starts with /api/...). */
  runtimeFetch: (session: Session, path: string, init?: RequestInit, timeoutMs?: number) => Promise<Response>;
  json: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  /** Web push (mobile PWA): subscriptions and the Claude login reminders. */
  push: Push;
  /** Remote PC runners (stage F): live connections and JSON-RPC calls. */
  runners?: RunnerHub;
  /** Agent remote execution gate: risk, policy, approvals (F-05). */
  gate?: RemoteGate;
  /** Dev-server previews over runner tunnels (F-06). */
  preview?: Preview;
  /** Remote debugging sessions (F-09). */
  debug?: DebugHub;
  /** App control: agents asking the user's open pages to show something or apply a page setting. */
  ui?: UiControl;
  /** C-06: whether the user has one of the apps open right now (a live chat connection). */
  isOnline?: (userId: number) => boolean;
  /** Debugger consoles (F-09c): any CLI debugger/REPL in a pty, driven line by line. */
  console?: ConsoleHub;
  /** https://<host> the browser uses (preview URLs). */
  publicOrigin?: string;
  /** OPS-02: the platform ships itself (runtime-manager runs ship.sh); administrators only. */
  ship?: PlatformShip;
  /** "GitHub로 로그인": the OAuth App settings and the start of a login (the callback is the gateway's own route). */
  githubOauth?: GithubOauth;
};

/**
 * `~/x` and `$HOME/x` as agents write them: older runners (≤0.2.1) take them literally, so map them onto
 * the allowed root that has the same first folder (…/aidev-work for ~/aidev-work/app), else the home
 * folder above the first root. Anything else is passed through for the runner to check.
 */
export function normalizeCwd(cwd: string | null, roots: string[]): string | null {
  if (!cwd) return cwd;
  const m = cwd.trim().match(/^(~|\$HOME)(\/.*)?$/);
  if (!m || !roots.length) return cwd.trim();
  const rest = (m[2] ?? '').replace(/^\/+/, '');
  if (!rest) return roots[0];
  const [first, ...more] = rest.split('/');
  const root = roots.find((r) => r.replace(/\/+$/, '').split('/').pop() === first);
  if (root) return [root.replace(/\/+$/, ''), ...more].filter(Boolean).join('/');
  const home = roots[0].replace(/\/+$/, '').split('/').slice(0, -1).join('/');
  return home ? `${home}/${rest}` : cwd.trim();
}
/** Terminal output → plain text: no ANSI colour/cursor codes; a \r-redrawn line keeps its last state. */
export const plainText = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b[()][A-Z0-9]/g, '')
  .split('\n').map((line) => { const parts = line.replace(/\r$/, '').split('\r'); return parts[parts.length - 1]; }).join('\n');
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const num = (v: unknown, name: string) => { const n = Number(v); if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be a number`); return n; };
const str = (v: unknown, name: string, max = 20000) => { if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} required`); if (v.length > max) throw new HttpError(400, `${name} too long`); return v; };
const optStr = (v: unknown, max = 20000) => (typeof v === 'string' && v.length <= max ? v : undefined);
/**
 * A command as routing reads it: whole. A first command is often a long brief whose actual asks and role assignments come
 * last; above 32 000 characters it was refused (400 "text too long") and the app sent it unrouted, on the composer's
 * provider whatever the user pinned (2026-12-14: a 50 608-character brief pinned to Astra ran on Claude).
 */
const ROUTE_TEXT_MAX = 2_000_000;
const ROUTE_BODY_LIMIT = 8 * 1024 * 1024;
const routeText = (v: unknown) => str(v, 'text', ROUTE_TEXT_MAX);

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += Buffer.byteLength(chunk); if (size > limit) throw new HttpError(413, 'Body too large'); chunks.push(Buffer.from(chunk)); }
  if (!chunks.length) return {};
  try { const v = JSON.parse(Buffer.concat(chunks).toString()); return v && typeof v === 'object' ? v as Record<string, unknown> : {}; }
  catch { throw new HttpError(400, 'Invalid JSON'); }
}

export function createAidevApi(deps: AidevDeps) {
  const { store, laya, json } = deps;
  const notifier = createNotifier({ store, laya, push: deps.push, isOnline: deps.isOnline ?? (() => false) });
  const ENGINE_CACHE_MS = 60_000;
  const CURATE_TIMEOUT_MS = 180_000;
  // Independent verification of a finished run (2026-10-07): a headless turn on the user's runtime reads the
  // files and re-runs checks the worker claimed; reading a repo and running tests takes minutes. Since
  // 2026-10-09 it runs on the worker's other engine (or as another agent on the same one), and a failed
  // verdict sends the work back to the worker (escalation.ts retry_worker).
  const VERIFY_TIMEOUT_MS = 12 * 60_000;
  const VERIFY_MIN_DEPTH = 2;
  const verifying = new Set<number>();
  // runs whose end report is being settled: a second report of the same end waits for it (see the outcome PATCH)
  const endingRuns = new Map<number, Promise<void>>();
  // the latest captures (screen / device), by remote run id, for result cards; memory only, oldest dropped
  const SNAPSHOTS_KEPT = 30;
  const snapshots = new Map<number, Buffer>();
  const keepSnapshot = (remoteRunId: number, b64: string) => {
    snapshots.set(remoteRunId, Buffer.from(b64, 'base64'));
    while (snapshots.size > SNAPSHOTS_KEPT) snapshots.delete(snapshots.keys().next().value as number);
  };

  async function engineAvailability(session: Session, force = false): Promise<EngineAvailability> {
    const acct = store.accountEngines(session.user.id);
    const cached = Object.fromEntries(store.engineStatus(session.user.id).map((r) => [r.engine, r]));
    const out = Object.fromEntries(ENGINES.map((e) => [e, { allowed: false, authenticated: false, error: null, limited_until: null }])) as EngineAvailability;
    await Promise.all(ENGINES.map(async (engine) => {
      out[engine].allowed = acct.engines.includes(engine);
      if (!out[engine].allowed) return;
      // a usage-limit window still in force (from the last refused run); the apps show it and routing skips the engine
      out[engine].limited_until = store.engineLimitedUntil(session.user.id, engine);
      const c = cached[engine];
      if (c && !force && Date.now() - c.checked_at < ENGINE_CACHE_MS) { out[engine].authenticated = Boolean(c.authenticated); out[engine].error = c.last_error; return; }
      try {
        const r = await deps.runtimeFetch(session, `/api/providers/${engine}/auth/status`);
        const body = await r.json() as { data?: { authenticated?: boolean; installed?: boolean; error?: string } };
        const authenticated = Boolean(body.data?.authenticated);
        const error = authenticated ? null : (body.data?.error ?? (body.data?.installed === false ? 'not installed' : 'not signed in'));
        store.setEngineStatus(session.user.id, engine, authenticated, error);
        out[engine].authenticated = authenticated; out[engine].error = error;
        // not awaited: a route does not wait for OpenCode's model list (the settings read it fresh themselves)
        if (authenticated) void refreshEngineModels(session, engine, force);
      } catch (error) {
        // keep the last known value; surface the probe failure
        out[engine].authenticated = Boolean(c?.authenticated); out[engine].error = c?.last_error ?? (error instanceof Error ? error.message : 'status check failed');
      }
    }));
    return out;
  }

  /**
   * An engine without a fixed catalog (OpenCode): what its CLI can run for this account right now — the runtime's model
   * list with each model's efforts and its default — kept by the store for the routing code, which is synchronous.
   */
  async function refreshEngineModels(session: Session, engine: Engine, force = false) {
    if (MODEL_CATALOG[engine]) return;
    if (!force && Date.now() - store.userEngineModelsAt(session.user.id, engine) < ENGINE_MODELS_CACHE_MS) return;
    try {
      const r = await deps.runtimeFetch(session, `/api/providers/${engine}/models`);
      const body = await r.json() as { data?: { models?: { OPTIONS?: Array<{ value?: unknown; effort?: { values?: Array<{ value?: unknown }> } }>; DEFAULT?: unknown; FALLBACK?: unknown } } };
      const options = body.data?.models?.OPTIONS;
      if (!r.ok || !Array.isArray(options)) return;
      // the runtime's stand-in while its CLI cannot list the account's models (signed out): the last real list stays —
      // stored, it narrowed the account's Gemini models to that one stand-in model (2026-12-09)
      if (body.data?.models?.FALLBACK === true) return;
      const models = options.filter((o) => typeof o.value === 'string' && o.value.length <= 100).map((o) => ({ model: o.value as string, efforts: (o.effort?.values ?? []).map((v) => v.value).filter((v): v is string => typeof v === 'string') }));
      store.setUserEngineModels(session.user.id, engine, models, typeof body.data?.models?.DEFAULT === 'string' ? body.data.models.DEFAULT : null);
    } catch { /* keep the last list: a failed probe changes nothing */ }
  }

  /** D-05: engines the account may use and is signed in to — side turns (judge, curation) stay inside them. */
  const usableEngines = (engines: EngineAvailability) => ENGINES.filter((e) => engines[e]?.allowed && engines[e]?.authenticated);
  /** Per-engine values from a request body ({claude: …, codex: …}): every known engine, strings only. */
  const perEngine = (body: unknown, max: number, nullable = false) => {
    const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    return Object.fromEntries(ENGINES.map((e) => [e, nullable && (b[e] === null || b[e] === '') ? null : optStr(b[e], max)])) as Partial<Record<Engine, string | null>>;
  };

  /**
   * The provider policy as the settings read it (PROVIDER-ENGINE-PLAN §3.2): per engine the range (ladder: null = the
   * tier table), what D0..D4 run at under it (split or table), the models and efforts to choose from and their scores.
   */
  function policyView(uid: number) {
    const index = store.scoreIndex(uid);
    // which providers this account routes to: the settings offer the orders and ranges of those only
    const allowed = store.accountEngines(uid).engines;
    const providers = Object.fromEntries(ENGINES.map((engine) => {
      const policy = store.providerPolicy(uid, engine);
      const { scores, estimated } = store.stepScores(uid, engine, index);
      const hasTable = Boolean(TIER_TABLE[0][engine]);
      // the table's own D0..D4 when no ladder is set (model floor and effort ceiling applied, as routing does); an engine
      // without a table (OpenCode) always shows its split — over its default model until the user sets a ladder
      const preview = policy.ladder ? previewPolicy(policy, scores).map((p) => (p ? { model: p.model, effort: p.effort, score: p.score, q2: p.q2, mode: p.mode } : null))
        : hasTable ? [0, 1, 2, 3, 4].map((depth) => { const tier = tierOf(engine, depth); applyModelFloor(engine, tier, policy.floor); return { model: tier.model, effort: applyEffortCap(tier.effort, depth, engine, policy.effortCap ?? ''), score: null, q2: false, mode: 'tier' }; })
          : [];
      const catalog = policy.catalog.map((m) => ({ ...m, scores: (m.efforts.length ? m.efforts : [null]).map((effort) => ({ effort, score: scores.get(stepKey(m.model, effort)) ?? null, estimated: estimated.has(stepKey(m.model, effort)) })) }));
      return [engine, { allowed: allowed.includes(engine), mode: policy.ladder ? 'split' : 'tier', tier_table: hasTable, own_ladder: Boolean(store.modelLadder(uid)[engine]), ladder: policy.ladder, floor: policy.floor, ceiling: policy.ceiling, effort_floor: policy.effortFloor, effort_cap: policy.effortCap, effort_ladder: EFFORT_LADDER[engine], preview, catalog }];
    }));
    const synced = Number(store.kvGet('aa.synced_at') ?? 0);
    // an administrator may switch the account's providers on and off from the settings (the CLI's `engines`)
    return { providers, is_admin: store.accountEngines(uid).role === 'admin', work_priority: store.enginePriority(uid), verify_priority: store.verifyPriority(uid), score_index: index,
      scores_source: { name: 'Artificial Analysis', url: 'https://artificialanalysis.ai', version: store.kvGet('aa.index_version'), synced_at: synced || null } };
  }

  /**
   * The verifier's candidates (PROVIDER-ENGINE-PLAN §2.4), decided here for every account so the verification order
   * set in the settings is what runs: that order as set (none: the providers of the work order other than the
   * worker's, then the worker's), each at max(depth, 3) in its range — on the worker's own provider never below the
   * worker's step. A provider without a ladder sends no model (the runtime's verifierModel for Claude and Codex).
   */
  function verifyCandidates(uid: number, run: RunRow, engines: Engine[]) {
    const verifyOrder = store.verifyPriority(uid);
    const worker = ENGINES.includes(run.engine as Engine) ? run.engine as Engine : null;
    const workOrder = [...new Set([...store.enginePriority(uid), ...ENGINES])];
    const order = verifyOrder.length ? verifyOrder.filter((e) => engines.includes(e))
      : [...workOrder.filter((e) => e !== worker && engines.includes(e)), ...(worker && engines.includes(worker) ? [worker] : [])];
    const need = Math.max(Math.round(run.depth ?? 0), 3);
    return order.flatMap((engine) => {
      const step = splitTier(store, uid, engine, need, run.session_id);
      // a range whose ceiling is below the check's depth still checks, at its ceiling and highest effort (Q2): OpenCode's
      // models are unmeasured (D2) until levelled, and leaving them out sent every check back to the worker's own
      // provider (2026-10-16: runs #341–#347 were all checked by the Claude model that made them)
      if (!step) return [{ engine, model: null as string | null, effort: null as string | null }];
      let pick: { model: string; effort: string | null } = step;
      if (engine === worker) {
        const policy = store.providerPolicy(uid, engine, run.session_id);
        const steps = policySteps(policy, store.stepScores(uid, engine, store.scoreIndex(uid)).scores);
        const own = steps.findIndex((s) => s.model === run.model && (s.effort ?? null) === (run.effort ?? null));
        const stronger = own >= 0 && (steps[own].score !== null && step.score !== null ? steps[own].score! > step.score : own > step.index);
        if (stronger) pick = steps[own];
      }
      return [{ engine, model: pick.model, effort: pick.effort }];
    });
  }

  /** The specialist judge runs in the user's runtime (their Claude/Codex login); off when no engine is usable. */
  function judgeFor(session: Session, engines: EngineAvailability, only?: Engine): SpecialistJudge | undefined {
    // the judge answers every command, so it stays on Claude and Codex — OpenCode starts a CLI per turn (§9 Q4,
    // 2026-10-16: OpenCode is for verification and sub-agent work); between the two the work order decides who asks
    // first, and an OpenCode-only account routes without it
    const priority = store.enginePriority(session.user.id);
    const rank = (engine: Engine) => { const index = priority.indexOf(engine); return index < 0 ? priority.length : index; };
    const usable = usableEngines(engines).filter((engine) => JUDGE_ENGINES.includes(engine) && (!only || engine === only)).sort((a, b) => rank(a) - rank(b));
    if (!usable.length) return undefined;
    return async (payload) => {
      // D-05: the judge turn runs only on engines this account may use (a Codex-only account never gets Claude)
      const r = await deps.runtimeFetch(session, '/api/aidev-tools/specialist-judge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, engines: usable }) }, JUDGE_TIMEOUT_MS);
      const body = await r.json().catch(() => ({})) as { success?: boolean; data?: JudgeVerdict; error?: string };
      if (!r.ok || !body.data) { console.warn(`[aidev] specialist judge unavailable: ${body.error ?? r.status}`); return null; }
      return body.data;
    };
  }

  /** Orchestration §4.1 stage 2: reads the conductor and the roles from a command, on the judge's engines (a short turn, no tools). */
  function roleAssignFor(session: Session, engines: EngineAvailability): RoleAssign | undefined {
    const priority = store.enginePriority(session.user.id);
    const rank = (engine: Engine) => { const index = priority.indexOf(engine); return index < 0 ? priority.length : index; };
    const usable = usableEngines(engines).filter((engine) => JUDGE_ENGINES.includes(engine)).sort((a, b) => rank(a) - rank(b));
    if (!usable.length) return undefined;
    return async (text) => {
      const r = await deps.runtimeFetch(session, '/api/aidev-tools/role-assign', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, engines: usable }) }, ROLE_ASSIGN_TIMEOUT_MS);
      const body = await r.json().catch(() => ({})) as { success?: boolean; data?: RoleAssignment; error?: string };
      if (!r.ok || !body.data) { console.warn(`[aidev] role assign unavailable: ${body.error ?? r.status}`); return null; }
      return body.data;
    };
  }

  /**
   * Whether this send is an orchestration turn (§4.0) and, when it is, the conductor it runs as and what to store after
   * route(). Null — and nothing else runs — unless the operator switch allows the account and the chat is (or now starts
   * as) an orchestration chat. A command naming no model gets no role-assign turn (§4.1 stage 1).
   */
  function orchestrationTurn(session: Session, engines: EngineAvailability, input: RouteInput, requested: boolean, firstDecision: number | null) {
    const uid = session.user.id;
    if (!delegationAllowed(store, uid)) return null;
    const sid = input.sessionId ?? null;
    // a new chat whose first command asks for a conductor is one, toggle or not (an ongoing plain chat stays plain) — not when
    // the user pinned one model for it: that is a single-model chat (2026-12-14: a pinned Astra brief became orchestration)
    const pinned = Boolean(input.preferEngine || input.model);
    if (!sid && !requested && !pinned && asksConducting(input.text, nameDictionary(store, uid))) requested = true;
    let stored: Orchestration | null = sid ? sessionOrchestration(store, uid, sid) : null;
    // the chat's first run had no end report yet (cut in), or this is its first send with an id: written once, guarded, with
    // what its first command decided (the app names that decision)
    if (sid && !stored && requested && adoptOrchestration(store, uid, sid, decisionOrchestration(store, firstDecision, uid) ?? { conductor: null, roles: {} })) stored = sessionOrchestration(store, uid, sid);
    if (!stored && !(requested && !sid)) return null;
    const assign = roleAssignFor(session, engines);
    const reading: Promise<RoleAssignment | null> = assign && namesModels(input.text, nameDictionary(store, uid))
      ? Promise.race([assign(input.text).catch(() => null), new Promise<null>((resolve) => { setTimeout(() => resolve(null), ROLE_ASSIGN_TIMEOUT_MS).unref?.(); })])
      : Promise.resolve(null);
    const chatEngine = input.sessionEngine ?? null;
    const applied = reading.then((assignment) => applyAssignment(store, uid, engines, stored, assignment, chatEngine));
    return {
      conductor: applied.then((a) => a.conductor),
      async settle(decisionId: number) {
        const a = await applied;
        const data: Orchestration = { conductor: a.conductor, roles: a.roles };
        markDecision(store, decisionId, data);
        if (sid && stored) saveOrchestration(store, uid, sid, data);
        return { conductor: a.conductor, roles: a.roles, notes: a.notes, strict_model: strictModel(a.conductor) };
      },
    };
  }

  /** `{orchestration}` for an orchestration chat the switch still allows, else nothing (the response stays as it was). */
  /** A chat's last run as the router bar shows it before this page routes the chat (a reload, another device). */
  function lastRunView(uid: number, sid: string) {
    const run = store.lastRunForSession(uid, sid);
    return run ? { agent: run.agent_name, engine: run.engine, model: run.model, effort: run.effort, started_at: run.started_at, finished_at: run.finished_at } : null;
  }
  function orchestrationView(uid: number, sid: string) {
    const data = delegationAllowed(store, uid) ? sessionOrchestration(store, uid, sid) : null;
    return data ? { orchestration: { conductor: data.conductor, roles: data.roles } } : {};
  }

  // E-04: weekly knowledge re-check on the owner's runtime (and on demand from the catalog).
  const asSession = (account: { id: number; username: string; runtime: string }): Session => ({ user: { id: account.id, username: account.username, runtime: account.runtime }, sid: 'knowledge-refresh' });
  const knowledgeRefresher = createKnowledgeRefresher({
    store, laya,
    runtimeFetch: (account, path, init, timeoutMs) => deps.runtimeFetch(asSession(account), path, init, timeoutMs),
    engines: (account) => engineAvailability(asSession(account)),
    notify: (userId, payload) => deps.push.sendToUser(userId, payload),
  });

  /** Asks the user's runtime to curate a failed run, judges the candidate with Laya, stores it as a candidate lesson. */
  async function curateFailure(session: Session, run: { id: number; session_id: string | null; agent_id: number | null; engine: string | null; decision_id: number | null; exit_code: number | null; tool_errors: number; user_feedback: string | null; reverted: number; test_result: string | null }) {
    const agent = run.agent_id ? store.agentById(run.agent_id) : undefined;
    if (!agent || agent.domain === 'meta' || !run.session_id) return;
    const decisionRow = run.decision_id ? store.db.prepare('SELECT command FROM decision_log WHERE id=?').get(run.decision_id) as { command: string } | undefined : undefined;
    const signals = { exit_code: run.exit_code, tool_errors: run.tool_errors, user_feedback: run.user_feedback, reverted: run.reverted, test_result: run.test_result };
    const availability = await engineAvailability(session);
    const engines = usableEngines(availability);
    // the curator follows the work order (Q1; none set: the session's provider first, then the catalog order), a
    // provider on a usage limit passed over, each at D0 of its policy (no ladder: the runtime's light model)
    const priority = store.enginePriority(session.user.id);
    const sessionEngine = ENGINES.includes(run.engine as Engine) ? [run.engine as Engine] : [];
    const curateOrder = [...new Set(priority.length ? priority : [...sessionEngine, ...ENGINES])];
    const candidates = curateOrder.filter((e) => engines.includes(e) && !availability[e].limited_until).map((engine) => ({ engine, model: splitTier(store, session.user.id, engine, 0, run.session_id)?.model ?? null }));
    const response = await deps.runtimeFetch(session, '/api/aidev-tools/curate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: run.session_id, run_id: run.id, agent: agent.name, engine: run.engine, engines, ...(candidates ? { candidates } : {}), command: decisionRow?.command ?? null, signals }) }, CURATE_TIMEOUT_MS);   // a headless model turn: well beyond the 10 s status-probe budget
    const body = await response.json() as { data?: { candidate?: { trigger: string; rule: string; engine: string | null; generalizable: boolean } | null } };
    const candidate = body.data?.candidate;
    if (!candidate) return;
    const judged = await decide(laya, 'lesson.accept', { state: { command: decisionRow?.command ?? '', trigger: candidate.trigger, rule: candidate.rule } });
    store.logKindDecision({ userId: session.user.id, kind: judged.kind, command: `${candidate.trigger} → ${candidate.rule}`, answer: judged.answer, confidence: judged.confidence, probabilities: judged.probabilities, latencyMs: judged.latency_ms, device: judged.device, fallback: judged.fallback });
    const accepted = typeof judged.answer === 'number' ? judged.answer >= 0.6 : false;
    // Rejected-by-Laya candidates are still kept (status rejected) so the catalog can show what was learned and why.
    const id = store.addLesson({ agentId: agent.id, engine: candidate.engine, trigger: candidate.trigger, rule: candidate.rule, evidenceRunId: run.id, ownerId: session.user.id, status: accepted ? 'candidate' : 'rejected' });
    console.log(`[aidev] lesson ${id} for ${agent.name} (${accepted ? 'candidate' : 'rejected'} p=${typeof judged.answer === 'number' ? judged.answer.toFixed(2) : '-'}): ${candidate.trigger} → ${candidate.rule}`);
  }

  /** A run as the clients read it: JSON columns parsed. */
  function runView(run: RunRow) {
    const parse = (value: string | null) => { if (!value) return null; try { return JSON.parse(value) as unknown; } catch { return null; } };
    return { ...run, next_action: parse(run.next_action), verification: parse(run.verification) };
  }

  /**
   * What follows a run's outcome once it is known (§3.8): the decision is finalised, a fresh failure gets a
   * proposed next step (E-03) and a lesson candidate (E-01), carried lessons learn (E-02), a success with a
   * specialist becomes a routing example. Called from the outcome PATCH and again when a verifier's verdict
   * changes the outcome; `before` is the row before the change so each step runs once per transition.
   */
  async function settleOutcome(session: Session, before: RunRow, final: RunRow, outcome: string): Promise<NextAction | null> {
    const uid = session.user.id;
    if (final.decision_id) store.finalizeDecision(uid, final.decision_id, null, outcome);
    let next: NextAction | null = null;
    // an orchestration chat's limit pauses the work and resumes it on the same engine (§7.3): no proposal to move it elsewhere
    const pausesOnLimit = final.usage_limit_resets_at !== null && Boolean(runOrchestration(store, uid, final)) && delegationAllowed(store, uid);
    if (outcome === 'fail' && before.outcome !== 'fail' && final.agent_id && !pausesOnLimit) {
      try {
        next = await decideNext(store, laya, final, await engineAvailability(session));
        store.db.prepare('UPDATE runs SET next_action=? WHERE id=?').run(JSON.stringify(next), final.id);
        console.log(`[aidev] run ${final.id} failed → ${next.action}${next.model ? ` (${next.engine} ${next.model}/${next.effort})` : ''}: ${next.reason}`);
      } catch (error) { console.warn('[aidev] escalation failed:', error instanceof Error ? error.message : error); }
    }
    if (final.decision_id && (outcome === 'success' || outcome === 'fail') && before.outcome !== outcome) {
      for (const line of applyLessonOutcome(store, final.decision_id, outcome)) console.log(`[aidev] ${line}`);
    }
    // a usage-limit refusal teaches nothing about the work: no lesson is curated from it
    if (outcome === 'fail' && final.agent_id && before.outcome !== 'fail' && final.session_id && final.usage_limit_resets_at === null) {
      void curateFailure(session, final).catch((error) => console.warn('[aidev] lesson curation failed:', error instanceof Error ? error.message : error));
    }
    if (outcome === 'success' && final.agent_id && final.decision_id && before.outcome !== 'success') {
      const decisionRow = store.db.prepare('SELECT command, answer FROM decision_log WHERE id=?').get(final.decision_id) as { command: string; answer: string | null } | undefined;
      const agent = store.agentById(final.agent_id);
      if (decisionRow && agent && runTeachesAgent(decisionRow.answer) && agent.name !== 'generalist' && agent.domain !== 'meta') store.addExamples(agent.id, [{ text: decisionRow.command, source: 'run', taskKind: final.task_kind }]);   // a confirmed run also confirms its task kind
    }
    return next;
  }

  type Verification = { verdict: 'pass' | 'fail' | 'unclear'; summary: string; checked: Array<{ claim: string; result: string; evidence: string }>; issues: string[]; engine: string | null; model: string | null; at: number };

  /**
   * Whether a run is work the verifier can check from the project (2026-11-19, user decision): an explanation, an
   * answer or a reading of data has no claim to re-run, and ops work done on a user's PC (remote runs) cannot
   * be re-run from the runtime — 14 days before this rule, those runs were nearly all `unclear`, or `fail` for
   * "cannot confirm", and the fail sent the command back to the worker by itself.
   */
  function verifiableWork(run: RunRow): boolean {
    if (run.task_kind === 'explain' || run.task_kind === 'bulk_read') return false;
    if (run.task_kind !== 'ops') return true;
    // the run's own remote runs, not target_id: every run carries the account's default PC there
    return store.db.prepare('SELECT 1 FROM remote_runs WHERE run_id=? LIMIT 1').get(run.id) === undefined;
  }

  /**
   * Whether a finished run gets an independent verification, and starts it when so. Only clean exits of
   * D2+ work by a non-meta agent: a verifier re-reading a one-line answer costs more than it protects, and
   * a run that already failed goes to escalation instead. `run_verification=off` (app_kv) disables it.
   */
  function startVerification(session: Session, run: RunRow, outcome: string, eligible: boolean): boolean {
    if (!eligible || outcome === 'fail' || run.verification || verifying.has(run.id)) return false;
    if (!run.session_id || !run.agent_id || (run.depth ?? 0) < VERIFY_MIN_DEPTH) return false;
    if (!verifiableWork(run)) return false;
    if (store.kvGet('run_verification') === 'off') return false;
    const agent = store.agentById(run.agent_id);
    if (!agent || agent.domain === 'meta') return false;
    verifying.add(run.id);
    void verifyRun(session, run, agent).catch((error) => console.warn('[aidev] verification failed:', error instanceof Error ? error.message : error)).finally(() => verifying.delete(run.id));
    return true;
  }

  /**
   * The agent that checks a worker's run (cross-verification, 2026-10-09): never the worker itself — a
   * specialist of the same domain when there is another, else the testing agent, else the generalist. Its
   * prompt is the verifier's domain background; on the worker's own engine it is what makes the check a
   * different agent's.
   */
  function verifierAgentFor(uid: number, worker: { id: number; domain: string }): { name: string; prompt: string } | null {
    const candidates = store.agents(uid).filter((agent) => agent.id !== worker.id && agent.domain !== 'meta');
    const pick = candidates.find((agent) => agent.domain === worker.domain) ?? candidates.find((agent) => agent.name === 'testing') ?? candidates.find((agent) => agent.name === 'generalist') ?? candidates[0];
    return pick ? { name: pick.name, prompt: pick.prompt } : null;
  }

  /** Whether the run's chat has a newer run: the user sent its next command since. */
  function chatWentOn(uid: number, run: RunRow): boolean {
    return Boolean(run.session_id) && store.db.prepare('SELECT 1 FROM runs WHERE user_id=? AND session_id=? AND id>? LIMIT 1').get(uid, run.session_id, run.id) !== undefined;
  }

  /** Asks the user's runtime to verify the run; stores the verdict and settles the outcome it implies. */
  async function verifyRun(session: Session, run: RunRow, agent: { id: number; name: string; domain: string }) {
    const uid = session.user.id;
    const availability = await engineAvailability(session);
    // an engine refusing on a usage limit cannot check anything: the other one does (or none, when limited too)
    const engines = usableEngines(availability).filter((engine) => !availability[engine].limited_until);
    const unclear = (summary: string): Verification => ({ verdict: 'unclear', summary, checked: [], issues: [], engine: null, model: null, at: Date.now() });
    if (!engines.length) { store.setRunVerification(uid, run.id, unclear('검증에 쓸 수 있는 엔진이 없습니다 (로그인 필요 또는 사용량 한도)')); return; }
    const decisionRow = run.decision_id ? store.db.prepare('SELECT command FROM decision_log WHERE id=?').get(run.decision_id) as { command: string } | undefined : undefined;
    const floor = store.effectiveModelFloor(uid, run.session_id).floor;
    let verdict: Verification;
    try {
      const candidates = verifyCandidates(uid, run, engines);
      const response = await deps.runtimeFetch(session, '/api/aidev-tools/verify', { method: 'POST', headers: { 'content-type': 'application/json' },
        // started_at pins the check to this run's own turn: the chat may have gone on since
        body: JSON.stringify({ session_id: run.session_id, run_id: run.id, started_at: run.started_at, agent: agent.name, engine: run.engine, engines, command: decisionRow?.command ?? null, worker_model: run.model, depth: run.depth, model_floor: floor, verifier_agent: verifierAgentFor(uid, agent), ...(candidates ? { candidates } : {}) }) }, VERIFY_TIMEOUT_MS);
      const body = await response.json().catch(() => ({})) as { data?: Omit<Verification, 'at'> & { skipped?: string }; error?: string };
      // the runtime found nothing to check (the turn changed no project file, or the chat went on past it): no verdict
      // is stored, so the run keeps its outcome and the apps drop the pending card
      if (response.ok && body.data?.skipped) { console.log(`[aidev] run ${run.id} not verified: ${body.data.skipped}`); return; }
      verdict = response.ok && body.data ? { ...body.data, at: Date.now() } : unclear(`검증을 실행하지 못했습니다: ${body.error ?? response.status}`);
    } catch (error) {
      verdict = unclear(`검증을 실행하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    }
    const before = store.run(uid, run.id);
    if (!before) return;
    store.setRunVerification(uid, run.id, verdict);
    console.log(`[aidev] run ${run.id} verified (${verdict.engine ?? '-'} ${verdict.model ?? '-'}): ${verdict.verdict} — ${verdict.summary.slice(0, 160)}`);
    if (verdict.verdict !== 'pass' && verdict.verdict !== 'fail') return;
    // the user sent the chat's next command while the check ran (83 of 747 checks in the 14 days before 2026-11-19):
    // the verdict is kept on the run, but it no longer fails the run or sends the old command back over the new one
    if (chatWentOn(uid, run)) { console.log(`[aidev] run ${run.id}: the chat went on during the check — verdict kept, not acted on`); return; }
    // the verdict is the run's test result: fail → escalation + lesson, pass → success (a user 👎 still wins)
    const outcome = verdict.verdict === 'fail' || before.outcome === 'fail' ? 'fail' : 'success';
    const final = store.updateRun(uid, run.id, { testResult: verdict.verdict, outcome });
    if (outcome !== before.outcome) await settleOutcome(session, before, final, outcome);
    if (verdict.verdict === 'fail') {
      void notifier.handle(uid, { code: 'run.verify_failed', sessionId: run.session_id, sessionName: '검증 실패', provider: run.engine, detail: verdict.summary.slice(0, 300) }).catch(() => undefined);
    }
  }

  /** Stores a new agent with its routing examples and knowledge: the catalog's POST /agents and a background design. */
  function createAgentFrom(session: Session, b: Record<string, unknown>) {
    const uid = session.user.id;
    const id = store.addAgent({ name: str(b.name, 'name', 41), domain: optStr(b.domain, 40) ?? '', description: str(b.description, 'description', 600), hint: optStr(b.hint, 60) ?? null, prompt: str(b.prompt, 'prompt'), tools: Array.isArray(b.tools) ? (b.tools as unknown[]).map(String) : null,
      model: optStr(b.model, 100) ?? null, maxTurns: b.maxTurns === undefined ? null : num(b.maxTurns, 'maxTurns'), skills: Array.isArray(b.skills) ? (b.skills as unknown[]).map(String) : null, mcpServers: b.mcpServers && typeof b.mcpServers === 'object' ? b.mcpServers as Record<string, unknown> : null,
      ownerId: b.global === true ? (requireAdmin(session), null) : uid, source: optStr(b.source, 20) ?? 'user' });
    if (b.min_tier !== undefined && b.min_tier !== null) store.setAgentMinTier(id, num(b.min_tier, 'min_tier'));
    // D-04: the specialist of a queued domain now exists
    if (b.queue_id !== undefined && b.queue_id !== null) store.setCreateQueueStatus(uid, num(b.queue_id, 'queue_id'), 'created');
    if (Array.isArray(b.examples)) store.addExamples(id, (b.examples as unknown[]).filter((e): e is string => typeof e === 'string').slice(0, 200).map((text) => ({ text, source: 'generated' })));
    if (Array.isArray(b.knowledge)) for (const k of b.knowledge as Array<Record<string, unknown>>) {
      if (typeof k?.title === 'string' && typeof k?.body === 'string') store.addKnowledge({ agentId: id, title: k.title, body: k.body, sourceUrl: optStr(k.source_url, 2000) ?? null, sourceDate: optStr(k.source_date, 40) ?? null, ownerId: uid });
    }
    return store.agentById(id)!;
  }

  // Background agent design (2026-10-10): an ongoing chat's command that needs a specialist the catalog lacks runs on
  // the generalist (routing.ts), and the agent-architect designs that specialist here as a headless turn on the user's
  // runtime. The draft becomes the agent at once, so the next command of its domain is routed to it.
  const DESIGN_TIMEOUT_MS = 10 * 60_000;
  /** `${uid}|${proposal name}` being designed: a burst of commands in one domain designs it once */
  const designing = new Set<string>();
  /**
   * Where each design stands, by the same key (memory only): the apps hold a command for the specialist being designed
   * (GET /designs/:name) and release it to that agent once `created`, or to the generalist when the design ended
   * without one (`none`: the architect found the catalog enough or gave no block; `failed`: every engine failed).
   */
  type DesignStatus = { status: 'designing' | 'created' | 'none' | 'failed'; agent: string | null; at: number };
  const designs = new Map<string, DesignStatus>();
  const DESIGN_STATUS_KEPT_MS = 24 * 3600_000;
  const markDesign = (key: string, status: DesignStatus['status'], agent: string | null = null) => {
    const now = Date.now();
    for (const [k, v] of designs) if (now - v.at > DESIGN_STATUS_KEPT_MS) designs.delete(k);
    designs.set(key, { status, agent, at: now });
  };
  async function designAgent(session: Session, availability: EngineAvailability, create: { proposal: { name: string; domain: string; description: string; technologies: string[] }; catalog: string; /** D-04: the accepted create-queue entry, closed with the agent */ queueId?: number }, command: string, sessionId: string | null) {
    const uid = session.user.id;
    const key = `${uid}|${create.proposal.name}`;
    const architect = store.agent(uid, 'agent-architect');
    if (designing.has(key)) return;
    if (store.agent(uid, create.proposal.name)) { markDesign(key, 'created', create.proposal.name); return; }
    if (!architect) { markDesign(key, 'failed'); return; }
    // the account's engine order (none set: Claude first — its web tools), skipping signed-out and usage-limited engines (D-05)
    const usable = usableEngines(availability).filter((engine) => !availability[engine].limited_until);
    // with a work order only its providers design (Q1: the order is kept); without one the catalog order follows it
    const priority = store.enginePriority(uid);
    const order = (priority.length ? priority : ENGINES).filter((engine) => usable.includes(engine));
    if (!order.length) { console.warn(`[aidev] design ${create.proposal.name}: no usable engine`); markDesign(key, 'failed'); return; }
    const floor = store.effectiveModelFloor(uid, sessionId).floor;
    designing.add(key);
    markDesign(key, 'designing');
    try {
      for (const engine of order) {
        // agent design is D3 work (routing ARCHITECT_MIN_DEPTH): the provider policy's pick, else the table never below the floor
        const step = splitTier(store, uid, engine, ARCHITECT_MIN_DEPTH, sessionId);
        const tier = step ? { model: step.model, effort: step.effort } : tierOf(engine, ARCHITECT_MIN_DEPTH);
        if (!step) applyModelFloor(engine, tier, floor[engine]);
        if (!tier.model) continue;   // an engine with no model to name yet (OpenCode before its models are known)
        try {
          const response = await deps.runtimeFetch(session, '/api/aidev-tools/design-agent', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ command, proposal: create.proposal, catalog: create.catalog, prompt: architect.prompt, tools: architect.tools ? JSON.parse(architect.tools) as string[] : null, max_turns: architect.max_turns, engine, model: tier.model, session_id: sessionId }) }, DESIGN_TIMEOUT_MS);
          const body = await response.json().catch(() => ({})) as { data?: { draft: Record<string, unknown> | null; note: string | null }; error?: string };
          if (!response.ok || !body.data) { console.warn(`[aidev] design ${create.proposal.name} on ${engine} failed: ${body.error ?? response.status}`); continue; }
          const draft = body.data.draft;
          if (!draft) { console.log(`[aidev] design ${create.proposal.name} on ${engine}: no draft — ${body.data.note ?? ''}`); markDesign(key, 'none'); return; }
          if (typeof draft.name === 'string' && store.agent(uid, draft.name)) { console.log(`[aidev] design ${create.proposal.name}: ${draft.name} already exists`); markDesign(key, 'created', draft.name); return; }
          const agent = createAgentFrom(session, { ...draft, source: 'generated', ...(create.queueId ? { queue_id: create.queueId } : {}) });
          console.log(`[aidev] agent ${agent.name} (#${agent.id}) designed in the background on ${engine} ${tier.model} for "${command.slice(0, 60)}"`);
          markDesign(key, 'created', agent.name);
          void notifier.handle(uid, { code: 'agent.created', sessionId, sessionName: '전문 agent 생성', provider: engine,
            detail: `'${agent.domain || create.proposal.domain}' 전문 agent ${agent.name}을(를) 만들었습니다 — 다음 명령부터 이 분야는 ${agent.name}이(가) 맡습니다` }).catch(() => undefined);
          return;
        } catch (error) {
          console.warn(`[aidev] design ${create.proposal.name} on ${engine} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // every engine failed: the user hears it; a command held for this specialist goes to the generalist
      markDesign(key, 'failed');
      void notifier.handle(uid, { code: 'agent.design_failed', sessionId, sessionName: '전문 agent 생성', provider: null,
        detail: `'${create.proposal.domain}' 전문 agent(${create.proposal.name})를 만들지 못했습니다 — 같은 분야 명령에서 다시 시도합니다` }).catch(() => undefined);
    } finally {
      designing.delete(key);
    }
  }

  function requireAdmin(session: Session) { if (store.accountEngines(session.user.id).role !== 'admin') throw new HttpError(403, 'Administrator only'); }
  function ownAgent(session: Session, id: number, write = false) {
    const a = store.agentById(id);
    if (!a || (a.owner_id !== null && a.owner_id !== session.user.id)) throw new HttpError(404, 'Agent not found');
    if (write && a.owner_id === null && store.accountEngines(session.user.id).role !== 'admin') throw new HttpError(403, 'Global agents are edited by administrators; create a private copy instead');
    return a;
  }
  const agentView = (a: ReturnType<Store['agentById']> & object) => ({ id: a.id, name: a.name, domain: a.domain, description: a.description, hint: a.hint, verified: Boolean(a.verified), prompt: a.prompt, tools: a.tools ? JSON.parse(a.tools) : null, model: a.model, maxTurns: a.max_turns, skills: a.skills ? JSON.parse(a.skills) : null, mcpServers: a.mcp_servers ? JSON.parse(a.mcp_servers) : null, ownerId: a.owner_id, source: a.source, active: Boolean(a.active), uses: a.uses, version: a.version, minTier: a.min_tier ?? null, createdAt: a.created_at, updatedAt: a.updated_at });

  /** Returns true when the request was handled. */
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, session: Session | null): Promise<boolean> {
    const p = url.pathname;
    if (p !== '/api/aidev' && !p.startsWith('/api/aidev/')) return false;
    const rest = p.slice('/api/aidev'.length) || '/';
    const m = req.method ?? 'GET';
    try {
      if (rest === '/laya/health' && m === 'GET') {
        const health = await laya.health().catch((error) => ({ status: 'unreachable', error: error instanceof Error ? error.message : String(error) }));
        return json(res, health.status === 'ok' ? 200 : 503, { ...health, client: laya.status }), true;
      }
      if (!session) return json(res, 401, { error: 'Authentication required' }, { 'x-auth-error': 'invalid-token' }), true;
      const uid = session.user.id;

      // ---- routing --------------------------------------------------------------------------
      if (rest === '/kinds' && m === 'GET') return json(res, 200, { kinds: listKinds() }), true;

      // ---- scoped API keys ------------------------------------------------------------------
      // Minted by an administrator for a program that only needs Laya decisions (see api-keys.ts).
      // Only a real session reaches these routes: a key's own scope does not include them, so a key
      // can never mint or revoke another key.
      if (rest === '/keys' && m === 'GET') { requireAdmin(session); return json(res, 200, { keys: store.apiKeys(uid), scopes: API_KEY_SCOPES }), true; }
      if (rest === '/keys' && m === 'POST') {
        requireAdmin(session);
        const b = await readJson(req);
        const scope = (optStr(b.scope, 20) ?? 'decide') as ApiKeyScope;
        const days = b.days == null ? null : Number(b.days);
        try {
          const key = store.createApiKey({ userId: uid, name: optStr(b.name, 60) ?? 'game', scope, days });
          // the token is in this response and nowhere else — it is never stored, only its hash
          return json(res, 200, { ...key, warning: 'Copy the token now; it is not shown again.' }), true;
        } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid key'); }
      }
      const keyMatch = rest.match(/^\/keys\/(\d+)$/);
      if (keyMatch && m === 'DELETE') {
        requireAdmin(session);
        if (!store.revokeApiKey(uid, Number(keyMatch[1]))) throw new HttpError(404, 'Key not found');
        return json(res, 200, { success: true }), true;
      }
      // typing-time pre-judge: warm the specialist judge's cache while the user is still typing
      if (rest === '/route/prejudge' && m === 'POST') {
        const b = await readJson(req, ROUTE_BODY_LIMIT);
        const engines = await engineAvailability(session);
        return json(res, 202, prejudge(store, uid, { text: routeText(b.text), projectPath: optStr(b.projectPath, 1000) ?? null, sessionId: optStr(b.sessionId, 200) ?? null }, judgeFor(session, engines))), true;
      }
      if (rest === '/route' && m === 'POST') {
        const b = await readJson(req, ROUTE_BODY_LIMIT);
        const input: RouteInput = { text: routeText(b.text), sessionId: optStr(b.sessionId, 200), sessionEngine: ENGINES.includes(b.sessionEngine as Engine) ? b.sessionEngine as Engine : null,
          preferEngine: ENGINES.includes(b.preferEngine as Engine) ? b.preferEngine as Engine : null, targetId: b.targetId === undefined || b.targetId === null ? null : num(b.targetId, 'targetId'),
          forceAgent: optStr(b.forceAgent, 41) ?? null, createProposal: b.createProposal === undefined || b.createProposal === null ? null : num(b.createProposal, 'createProposal'), projectHint: optStr(b.projectHint, 400), projectPath: optStr(b.projectPath, 1000) ?? null, recentFiles: Array.isArray(b.recentFiles) ? (b.recentFiles as unknown[]).map(String).slice(0, 10) : null, model: optStr(b.model, 100), effort: optStr(b.effort, 20),
          effortCap: b.effortCap && typeof b.effortCap === 'object' ? perEngine(b.effortCap, 20) as Partial<Record<Engine, string>> : null,
          modelFloor: b.modelFloor && typeof b.modelFloor === 'object' ? perEngine(b.modelFloor, 100) as Partial<Record<Engine, string>> : null };
        const engines = await engineAvailability(session);
        const judge = judgeFor(session, engines);
        // orchestration (ORCHESTRATION-PLAN §6.1, §7.5): a conductor's sub-task, or a paused chat resuming — runtime calls only
        if (b.subtask && typeof b.subtask === 'object') {
          const sub = b.subtask as Record<string, unknown>;
          return json(res, 200, await routeSubtask(store, uid, engines, { text: input.text, sessionId: input.sessionId ?? null, projectPath: input.projectPath ?? null, parentRunId: num(sub.parent_run_id, 'subtask.parent_run_id'),
            role: optStr(sub.role, 40) ?? null, agent: optStr(sub.agent, 41) ?? null, depth: sub.depth === undefined || sub.depth === null ? null : num(sub.depth, 'subtask.depth') }, judge)), true;
        }
        if (b.resume === true) {
          const resumed = input.sessionId ? routeResume(store, uid, input.sessionId) : null;
          if (!resumed) throw new HttpError(409, 'not an orchestration chat');
          return json(res, 200, resumed), true;
        }
        const orchestration = orchestrationTurn(session, engines, input, b.orchestration === true, b.orchestrationDecision === undefined || b.orchestrationDecision === null ? null : num(b.orchestrationDecision, 'orchestrationDecision'));
        // the send waits for the judge (Codex alone answers in 12–28 s): no specialist is used without its verdict
        const result = await route(store, laya, uid, engines, input, { judge, ...(orchestration ? { orchestration: { conductor: orchestration.conductor } } : {}) });
        if (orchestration) Object.assign(result, { orchestration: await orchestration.settle(result.decision_id) });
        // an ongoing chat's command found no specialist: the generalist answers, the specialist is designed meanwhile
        if (result.create?.design && result.create.proposal) {
          void designAgent(session, engines, { proposal: result.create.proposal, catalog: result.create.catalog }, input.text, input.sessionId ?? null)
            .catch((error) => console.warn('[aidev] background design failed:', error instanceof Error ? error.message : error));
        }
        // D-04: the same quick domain came up often enough — offer its specialist (Laya notify.level decides how loudly)
        const queued = result.create?.queue;
        if (queued?.proposed_now && result.create?.proposal) {
          void notifier.handle(uid, { code: 'agent.proposal', sessionId: null, sessionName: '전문 agent 제안', provider: null, url: `/m/?proposal=${queued.id}`,
            detail: `'${result.create.proposal.domain}' 작업을 ${queued.count}번 했습니다 — ${queued.name} agent를 만들까요?` }).catch(() => undefined);
        }
        return json(res, 200, result), true;
      }
      // F-08: the PC a chat's remote work is pinned to (router chip); null unpins
      const sessTargetMatch = rest.match(/^\/session-settings\/([A-Za-z0-9._:-]{1,200})\/target$/);
      if (sessTargetMatch && m === 'PUT') {
        const b = await readJson(req);
        const id = b.target_id === null || b.target_id === undefined ? null : Number(b.target_id);
        if (id !== null && !Number.isInteger(id)) throw new HttpError(400, 'target_id must be an integer or null');
        try { return json(res, 200, { target_id: store.setSessionTarget(uid, sessTargetMatch[1], id) }), true; } catch (error) { throw new HttpError(404, error instanceof Error ? error.message : 'target not found'); }
      }
      // the engine a chat is pinned to by hand (routing never moves it away); DELETE or {engine:null} unpins
      const sessEngineMatch = rest.match(/^\/session-settings\/([A-Za-z0-9._:-]{1,200})\/engine$/);
      if (sessEngineMatch && (m === 'PUT' || m === 'DELETE')) {
        const b = m === 'PUT' ? await readJson(req) : {};
        const engine = m === 'DELETE' || b.engine === null || b.engine === undefined ? null : String(b.engine);
        if (engine !== null && !ENGINES.includes(engine as Engine)) throw new HttpError(400, `engine must be one of ${ENGINES.join('|')}`);
        return json(res, 200, { pinned_engine: store.setSessionPinnedEngine(uid, sessEngineMatch[1], engine as Engine | null) }), true;
      }
      // a chat's own model floor (the account default lives in /settings/model-floor); DELETE or an empty body clears it
      const sessFloorMatch = rest.match(/^\/session-settings\/([A-Za-z0-9._:-]{1,200})\/model-floor$/);
      if (sessFloorMatch && (m === 'PUT' || m === 'DELETE')) {
        const b = m === 'PUT' ? await readJson(req) : {};
        try {
          const floor = m === 'DELETE' ? null : Object.fromEntries(ENGINES.map((e) => [e, b[e] === null ? undefined : optStr(b[e], 100)])) as Partial<Record<Engine, string>>;
          const saved = store.setSessionModelFloor(uid, sessFloorMatch[1], floor);
          const info = store.effectiveModelFloor(uid, sessFloorMatch[1]);
          return json(res, 200, { model_floor: saved, default: info.account, effective: info.floor }), true;
        } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid model'); }
      }
      // a chat's own effort ceiling (the account default lives in /settings/effort-cap)
      const sessMatch = rest.match(/^\/session-settings\/([A-Za-z0-9._:-]{1,200})$/);
      if (sessMatch) {
        const sid = sessMatch[1];
        if (m === 'GET') { const info = store.effectiveEffortCap(uid, sid); const floor = store.effectiveModelFloor(uid, sid); return json(res, 200, { effort_cap: info.chat, default: info.account, effective: info.cap, model_floor: floor.chat, model_floor_default: floor.account, model_floor_effective: floor.floor, pinned_engine: store.sessionPinnedEngine(uid, sid), target_id: store.sessionTarget(uid, sid), last_run: lastRunView(uid, sid), ...orchestrationView(uid, sid) }), true; }
        if (m === 'PUT' || m === 'DELETE') {
          const b = m === 'PUT' ? await readJson(req) : {};
          try {
            const cap = m === 'DELETE' ? null : Object.fromEntries(ENGINES.map((e) => [e, b[e] === null ? undefined : optStr(b[e], 20)])) as Partial<Record<Engine, string>>;
            const saved = store.setSessionEffortCap(uid, sid, cap);
            const info = store.effectiveEffortCap(uid, sid);
            return json(res, 200, { effort_cap: saved, default: info.account, effective: info.cap }), true;
          } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid effort'); }
        }
      }
      // the real judge on its labelled set: comfortable model tier and chat handoff (verify-b.sh)
      if (rest === '/route/eval-judge' && m === 'POST') {
        requireAdmin(session);
        const b = await readJson(req, 1024 * 1024);
        let rows = Array.isArray(b.rows) ? b.rows as Array<{ text: string; level?: [number, number]; current?: string; handoff?: boolean }> : [];
        if (!rows.length) {
          const file = process.env.AIDEV_JUDGE_EVAL_FILE ?? new URL('../data/judge-eval.jsonl', import.meta.url).pathname;
          rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { text: string; level?: [number, number]; current?: string; handoff?: boolean });
        }
        // {"engine":"codex"} measures the Codex judge alone (Codex answers in 12–28 s: four at a time)
        const only = ENGINES.includes(b.engine as Engine) ? b.engine as Engine : undefined;
        const judge = judgeFor(session, await engineAvailability(session), only);
        if (!judge) throw new HttpError(409, only ? `${only} is not available for the judge` : 'no engine available for the judge');
        return json(res, 200, { engine: only ?? null, ...await evaluateJudge(store, uid, judge, rows.slice(0, 200), only === 'codex' ? 4 : 3) }), true;
      }
      if (rest === '/route/eval' && m === 'POST') {
        const b = await readJson(req, 4 * 1024 * 1024);
        let rows = Array.isArray(b.rows) ? (b.rows as Array<{ text: string; agent: string; lang?: string; task_kind?: string | null }>) : [];
        if (!rows.length) {
          const file = process.env.AIDEV_BENCH_FILE ?? '/srv/app/current/control/laya/bench/commands.jsonl';
          rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { text: string; agent: string; lang?: string; task_kind?: string | null });
        }
        // F-08: remote_action on its own held-out set (skip with {"remote":false})
        let remoteRows: Array<{ text: string; remote_action: string; lang?: string }> = Array.isArray(b.remote_rows) ? b.remote_rows as Array<{ text: string; remote_action: string; lang?: string }> : [];
        if (!remoteRows.length && b.remote !== false) {
          try {
            const file = process.env.AIDEV_REMOTE_BENCH_FILE ?? '/srv/app/current/control/laya/bench/remote-actions.jsonl';
            remoteRows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { text: string; remote_action: string; lang?: string });
          } catch { remoteRows = []; }
        }
        return json(res, 200, await evaluateRouting(store, laya, uid, rows.slice(0, 2000), remoteRows.slice(0, 1000))), true;
      }
      const decideMatch = rest.match(/^\/decide\/([a-z][a-z0-9_.]*)$/);
      if (decideMatch && m === 'POST') {
        const b = await readJson(req);
        const state = b.state && typeof b.state === 'object' ? b.state as Record<string, unknown> : {};
        const options = b.options && typeof b.options === 'object' ? Object.fromEntries(Object.entries(b.options as Record<string, unknown>).map(([k, v]) => [k, String(v).slice(0, 600)])) : undefined;
        const result = await decide(laya, decideMatch[1], { state, options, threshold: typeof b.threshold === 'number' ? b.threshold : undefined });
        const id = store.logKindDecision({ userId: uid, kind: result.kind, command: String(state.command ?? state.question ?? state.summary ?? ''), answer: result.answer, confidence: result.confidence, probabilities: result.probabilities, latencyMs: result.latency_ms, device: result.device, fallback: result.fallback, state: { ...state, options } });
        return json(res, 200, { decision_id: id, ...result, raw: undefined }), true;
      }
      if (rest === '/decide' && m === 'POST') { // raw predict, for benchmarks
        requireAdmin(session);
        const b = await readJson(req);
        return json(res, 200, await laya.predict((b.state ?? {}) as Record<string, unknown>, (b.questions ?? {}) as never)), true;
      }
      const decMatch = rest.match(/^\/decisions\/(\d+)$/);
      if (decMatch && m === 'PATCH') {
        const b = await readJson(req);
        const decisionId = Number(decMatch[1]);
        store.overrideDecision(uid, decisionId, { finalAgent: optStr(b.final_agent, 60) ?? null, finalEngine: optStr(b.final_engine, 20) ?? null, finalModel: optStr(b.final_model, 100) ?? null, finalTarget: optStr(b.final_target, 60) ?? null, finalAnswer: b.final_answer });
        // A user correction is the best routing example there is: feed it to the lexical prior.
        const finalAgent = optStr(b.final_agent, 60);
        if (finalAgent) {
          const decisionRow = store.db.prepare('SELECT command FROM decision_log WHERE id=? AND user_id=?').get(decisionId, uid) as { command: string } | undefined;
          const agent = store.agent(uid, finalAgent);
          if (decisionRow && agent) store.addExamples(agent.id, [{ text: decisionRow.command, source: 'override' }]);
        }
        return json(res, 200, { ok: true }), true;
      }
      if (rest === '/decisions' && m === 'GET') return json(res, 200, { decisions: store.decisions(uid, Number(url.searchParams.get('limit') ?? 100)) }), true;

      // ---- engines --------------------------------------------------------------------------
      // ---- web push (mobile PWA) -------------------------------------------------------------
      if (rest === '/push/key' && m === 'GET') return json(res, 200, { publicKey: deps.push.publicKey }), true;
      if (rest === '/push/subscribe' && m === 'POST') {
        const b = await readJson(req);
        const sub = (b.subscription && typeof b.subscription === 'object' ? b.subscription : {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
        const endpoint = str(sub.endpoint, 'subscription.endpoint', 2000);
        if (!/^https:\/\//.test(endpoint)) throw new HttpError(400, 'subscription.endpoint must be https');
        const keys = { p256dh: str(sub.keys?.p256dh, 'subscription.keys.p256dh', 200), auth: str(sub.keys?.auth, 'subscription.keys.auth', 100) };
        store.addPushSubscription(uid, endpoint, keys, optStr(req.headers['user-agent'], 400) ?? null);
        return json(res, 201, { ok: true }), true;
      }
      if (rest === '/push/unsubscribe' && m === 'POST') {
        const b = await readJson(req);
        return json(res, 200, { removed: store.removePushSubscription(uid, str(b.endpoint, 'endpoint', 2000)) }), true;
      }
      if (rest === '/push/test' && m === 'POST') {
        return json(res, 200, await deps.push.sendToUser(uid, { title: 'NadoVibe 알림 테스트', body: '이 기기로 알림이 도착합니다.', url: '/m/settings', tag: 'test' })), true;
      }
      // Reported by the user's runtime (runtime JWT via /internal/aidev) after an in-app Claude
      // login (expires_at) or when a turn was refused for authentication (failure_at).
      // C-06: a runtime notification event (runtime JWT): Laya notify.level → session badge and/or push
      if (rest === '/notify-event' && m === 'POST') {
        const b = await readJson(req);
        return json(res, 200, await notifier.handle(uid, { code: str(b.code, 'code', 60), sessionId: optStr(b.session_id, 200) ?? null, sessionName: optStr(b.session_name, 200) ?? null, provider: optStr(b.provider, 20) ?? null, detail: optStr(b.detail, 300) ?? null })), true;
      }
      // where a background design stands: an app holding a command for that specialist releases it on the answer
      const designMatch = rest.match(/^\/designs\/([a-z0-9-]{1,41})$/);
      if (designMatch && m === 'GET') {
        const known = designs.get(`${uid}|${designMatch[1]}`);
        if (known) return json(res, 200, { status: known.status, agent: known.agent }), true;
        // the gateway restarted since (statuses live in memory): an agent of that name is the design's result
        return json(res, 200, store.agent(uid, designMatch[1]) ? { status: 'created', agent: designMatch[1] } : { status: 'unknown', agent: null }), true;
      }
      // D-04 create queue: proposals to accept (designed out of band) or dismiss
      if (rest === '/create-queue' && m === 'GET') return json(res, 200, { entries: store.createQueue(uid, ['queued', 'proposed']) }), true;
      const cqDesign = rest.match(/^\/create-queue\/(\d+)\/design$/);
      if (cqDesign && m === 'POST') {
        const entry = store.createQueueEntry(uid, Number(cqDesign[1]));
        if (!entry) throw new HttpError(404, 'create-queue entry not found');
        const catalog = store.agents(uid).filter((a) => a.domain !== 'meta').map((a) => `${a.name}: ${routingHint(a)}`).join('\n');
        const proposal = { name: entry.name, domain: entry.domain, description: entry.description, technologies: entry.technologies };
        // the domain's recent commands are the architect's material — they already ran on the generalist
        void designAgent(session, await engineAvailability(session), { proposal, catalog, queueId: entry.id }, entry.commands.join('\n') || `${entry.domain} — ${entry.description}`, null)
          .catch((error) => console.warn('[aidev] queued design failed:', error instanceof Error ? error.message : error));
        return json(res, 202, { designing: true }), true;
      }
      const cqMatch = rest.match(/^\/create-queue\/(\d+)$/);
      if (cqMatch && m === 'PATCH') {
        const b = await readJson(req);
        const status = str(b.status, 'status', 20);
        if (status !== 'dismissed' && status !== 'queued') throw new HttpError(400, 'status must be dismissed or queued');
        return json(res, 200, { changed: store.setCreateQueueStatus(uid, Number(cqMatch[1]), status) }), true;
      }
      if (rest === '/notify/unread' && m === 'GET') return json(res, 200, { sessions: store.unread(uid) }), true;
      if (rest === '/notify/seen' && m === 'POST') {
        const b = await readJson(req);
        return json(res, 200, { cleared: store.markSeen(uid, optStr(b.session_id, 200) ?? null) }), true;
      }
      if (rest === '/claude-auth' && m === 'POST') {
        const b = await readJson(req);
        const report: { expiresAt?: number | null; failureAt?: number | null } = {};
        if (b.expires_at !== undefined) report.expiresAt = b.expires_at === null ? null : num(b.expires_at, 'expires_at');
        if (b.failure_at !== undefined) report.failureAt = b.failure_at === null ? null : num(b.failure_at, 'failure_at');
        store.setClaudeAuth(uid, report);
        // a refused turn is worth telling at once; expiry reminders follow their own schedule
        if (report.failureAt) void deps.push.claudeReminders().catch(() => undefined);
        return json(res, 200, { ok: true }), true;
      }
      // Chats compacted while idle (the runtime asks before each one): app_kv `idle_compaction` = off · admin (default) · on
      if (rest === '/idle-compaction' && m === 'GET') {
        const access = store.kvGet('idle_compaction') ?? 'admin';
        return json(res, 200, { enabled: access === 'on' || (access === 'admin' && store.accountEngines(uid).role === 'admin') }), true;
      }
      // ---- GitHub OAuth login (connect the account that cloning and the repository list use) -------------------
      if (rest === '/github/oauth' || rest === '/github/oauth/start') {
        if (!deps.githubOauth) throw new HttpError(503, 'GitHub login is not available');
        const isAdmin = store.accountEngines(uid).role === 'admin';
        try {
          if (rest === '/github/oauth' && m === 'GET') return json(res, 200, deps.githubOauth.publicConfig(isAdmin)), true;
          if (rest === '/github/oauth' && m === 'PUT') { requireAdmin(session); deps.githubOauth.setConfig(await readJson(req)); return json(res, 200, deps.githubOauth.publicConfig(true)), true; }
          if (rest === '/github/oauth/start' && m === 'GET') {
            res.writeHead(302, { location: deps.githubOauth.start(uid, url.searchParams.get('return')), 'cache-control': 'no-store' });
            return res.end(), true;
          }
        } catch (error) {
          if (error instanceof GithubOauthError) throw new HttpError(error.status, error.message);
          throw error;
        }
        throw new HttpError(404, 'Not found');
      }
      // ---- OPS-02: ship the platform from the AI-PC itself (administrators; an admin's agent through /internal/aidev) --
      if (rest === '/platform/ship' || rest === '/platform/ships' || rest.startsWith('/platform/ship/')) {
        requireAdmin(session);
        if (!deps.ship) throw new HttpError(503, 'Platform shipping is not configured');
        try {
          if (rest === '/platform/ship' && m === 'POST') {
            const b = await readJson(req);
            return json(res, 202, await deps.ship.start({ runtime: session.user.runtime, requester: session.user.username, from: optStr(b.from, 300) || undefined, ref: optStr(b.ref, 100) || undefined })), true;
          }
          if (rest === '/platform/ships' && m === 'GET') return json(res, 200, await deps.ship.list()), true;
          const shipMatch = /^\/platform\/ship\/([a-z0-9]{8,32})$/.exec(rest);
          if (shipMatch && m === 'GET') return json(res, 200, await deps.ship.status(shipMatch[1])), true;
        } catch (error) {
          if (error instanceof ShipError) throw new HttpError(error.status, error.message);
          throw error;
        }
        throw new HttpError(404, 'Not found');
      }
      // AI analysis contract v1 (ai-analyze.ts → the runtime asks here): the model an analysis runs on, from this account's
      // own settings. Claude only — analyses read PDFs, which only the Claude turn takes as content. Read-only: nothing
      // about routing, limits or the account is written here.
      if (rest === '/analyze/pick' && m === 'POST') {
        const b = await readJson(req, 4096);
        const depth = ({ low: 1, medium: 2, high: 3 } as Record<string, number>)[optStr(b.effort, 10) ?? ''] ?? 2;
        const claude = (await engineAvailability(session)).claude;
        const step = splitTier(store, uid, 'claude', depth);
        const tier = step ? { model: step.model, effort: step.effort } : tierOf('claude', depth);
        if (!step) {
          applyModelFloor('claude', tier, store.effectiveModelFloor(uid).floor.claude);
          tier.effort = applyEffortCap(tier.effort, depth, 'claude', store.effectiveEffortCap(uid).cap.claude);
        }
        return json(res, 200, { engine: 'claude', allowed: claude.allowed, authenticated: claude.authenticated, limited_until: claude.limited_until, model: tier.model, effort: tier.effort }), true;
      }
      if (rest === '/engines' && m === 'GET') {
        const acct = store.accountEngines(uid);
        // ?refresh=1 right after an in-app login, so the next route sees the engine at once
        return json(res, 200, { engines: await engineAvailability(session, url.searchParams.get('refresh') === '1'), default_engine: acct.defaultEngine, role: acct.role, weights: store.engineWeights(), effort_cap: store.effortCap(uid), effort_ladder: EFFORT_LADDER, model_floor: store.modelFloor(uid), model_ladder: MODEL_LADDER, engine_priority: store.enginePriority(uid), verification: store.kvGet('run_verification') !== 'off', policy: policyView(uid), ...(delegationAllowed(store, uid) ? { delegation_allowed: true } : {}) }), true;
      }
      // the order engines are used in (null / [] → the learned weights decide)
      if (rest === '/settings/engine-priority' && m === 'PUT') {
        const b = await readJson(req);
        if (b.order !== null && b.order !== undefined && !Array.isArray(b.order)) throw new HttpError(400, 'order must be an array of engines or null');
        const order = Array.isArray(b.order) ? (b.order as unknown[]).map(String) as Engine[] : null;
        try { return json(res, 200, { engine_priority: store.setEnginePriority(uid, order) }), true; }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid engines'); }
      }
      // the user's model floor per engine ("" or null clears that engine's floor)
      if (rest === '/settings/model-floor' && m === 'PUT') {
        const b = await readJson(req);
        const value = (v: unknown) => (v === null || v === '' ? null : optStr(v, 100));
        try { return json(res, 200, { model_floor: store.setModelFloor(uid, Object.fromEntries(ENGINES.map((e) => [e, value(b[e])])) as Partial<Record<Engine, string | null>>) }), true; }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid model'); }
      }
      // the user's effort ceiling per engine (own subscription usage, so every user sets their own)
      if (rest === '/settings/effort-cap' && m === 'PUT') {
        const b = await readJson(req);
        try { return json(res, 200, { effort_cap: store.setEffortCap(uid, perEngine(b, 20) as Partial<Record<Engine, string>>) }), true; }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid effort'); }
      }
      // ---- provider policy (PROVIDER-ENGINE-PLAN §3.2): one provider's range, the verification order, the score index
      if (rest === '/settings/provider-policy' && m === 'GET') {
        // OpenCode's models as its CLI lists them now, so the range card offers what the account can run — not the list of
        // up to a minute ago: a key saved a moment before brings its models (the runtime keeps its own list per sign-in)
        await Promise.all(ENGINES.map((engine) => refreshEngineModels(session, engine, true)));
        return json(res, 200, policyView(uid)), true;
      }
      if (rest === '/settings/provider-policy' && m === 'PUT') {
        const b = await readJson(req);
        const engine = str(b.engine, 'engine', 20) as Engine;
        const field = (v: unknown) => (v === undefined ? undefined : v === null || v === '' ? null : optStr(v, 100));
        try {
          // back to the tier table; OpenCode (no table) back to the model it starts on, so its model floor goes too
          if (b.reset === true) store.setProviderPolicy(uid, engine, { ladder: null, ceiling: null, effortFloor: null, ...(TIER_TABLE[0][engine] ? {} : { floor: null }) });
          else store.setProviderPolicy(uid, engine, { ladder: b.ladder === undefined ? undefined : b.ladder === null ? null : b.ladder as string[], floor: field(b.floor), ceiling: field(b.ceiling), effortFloor: field(b.effort_floor), effortCap: field(b.effort_cap) });
        } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid policy'); }
        return json(res, 200, policyView(uid)), true;
      }
      // which providers this account routes to (administrators, their own account): OpenCode is off until turned on
      if (rest === '/settings/account-engines' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        const engine = str(b.engine, 'engine', 20) as Engine;
        if (!ENGINES.includes(engine) || typeof b.enabled !== 'boolean') throw new HttpError(400, `engine must be one of ${ENGINES.join('|')} and enabled true|false`);
        const current = store.accountEngines(uid).engines;
        const next = b.enabled ? [...new Set([...current, engine])] : current.filter((e) => e !== engine);
        try { store.setAccountEngines(session.user.username, ENGINES.filter((e) => next.includes(e))); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid engines'); }
        // the next route sees the change: the availability cache is per account
        await engineAvailability(session, true).catch(() => undefined);
        return json(res, 200, policyView(uid)), true;
      }
      if (rest === '/settings/verify-priority' && m === 'PUT') {
        const b = await readJson(req);
        try { store.setVerifyPriority(uid, b.order === null || b.order === undefined ? null : b.order as Engine[]); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid engines'); }
        return json(res, 200, policyView(uid)), true;
      }
      if (rest === '/settings/score-index' && m === 'PUT') {
        const b = await readJson(req);
        try { store.setScoreIndex(uid, b.index === null || b.index === undefined ? null : String(b.index)); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid index'); }
        return json(res, 200, policyView(uid)), true;
      }
      // the score rows and their Artificial Analysis mapping (admin); the API key is never returned
      if (rest === '/model-scores' && m === 'GET') {
        requireAdmin(session);
        return json(res, 200, { rows: store.modelScoreRows(), version: store.kvGet('aa.index_version'), synced_at: Number(store.kvGet('aa.synced_at') ?? 0) || null, key_set: Boolean(store.kvGet('aa.api_key')) }), true;
      }
      if (rest === '/model-scores' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        const engine = str(b.engine, 'engine', 20) as Engine; const model = str(b.model, 'model', 100); const effort = b.effort === null || b.effort === undefined || b.effort === '' ? null : str(b.effort, 'effort', 20);
        // (for OpenCode: the administrator's own model list)
        if (!ENGINES.includes(engine) || !store.catalog(uid, engine).some((x) => x.model === model && (effort === null ? !x.efforts.length : x.efforts.includes(effort)))) throw new HttpError(400, 'unknown model/effort for that engine');
        try {
          if (b.aa_ref !== undefined) store.setModelScoreRef(engine, model, effort, b.aa_ref === null || b.aa_ref === '' ? null : str(b.aa_ref, 'aa_ref', 200));
          if (b.scores !== undefined) store.setModelScoreManual(engine, model, effort, b.scores === null ? null : b.scores as Record<string, number>);
        } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid scores'); }
        return json(res, 200, { rows: store.modelScoreRows() }), true;
      }
      // how hard a task an OpenCode model carries (0–4; null = unmeasured, routed as D2) — administrators
      if (rest === '/engine-models' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        const engine = str(b.engine, 'engine', 20) as Engine;
        if (!ENGINES.includes(engine) || MODEL_CATALOG[engine]) throw new HttpError(400, 'levels are set for engines without a fixed catalog (opencode)');
        try { store.setModelLevel(engine, str(b.model, 'model', 100), b.level === null || b.level === undefined ? null : num(b.level, 'level')); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid level'); }
        return json(res, 200, policyView(uid)), true;
      }
      if (rest === '/model-scores/sync' && m === 'POST') { requireAdmin(session); return json(res, 200, await syncModelScores(store)), true; }
      if (rest === '/engines/weights' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        try { store.setEngineWeight(str(b.task_kind, 'task_kind', 40), str(b.engine, 'engine', 20) as Engine, num(b.weight, 'weight'), { pinned: b.pinned === true, actor: session.user.username }); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid'); }
        return json(res, 200, { weights: store.engineWeights(), rows: store.engineWeightRows() }), true;
      }
      // E-06: learned weights with the statistics behind them and their change log (admin)
      if (rest === '/engines/weights' && m === 'GET') { requireAdmin(session); return json(res, 200, { rows: store.engineWeightRows(), log: store.engineWeightLog(50) }), true; }

      // ---- agents ---------------------------------------------------------------------------
      if (rest === '/agents' && m === 'GET') {
        const includeInactive = url.searchParams.get('all') === '1';
        return json(res, 200, { agents: store.agents(uid, includeInactive).map(agentView) }), true;
      }
      if (rest === '/agents' && m === 'POST') {
        return json(res, 201, { agent: agentView(createAgentFrom(session, await readJson(req))) }), true;
      }
      const exMatch = rest.match(/^\/agents\/(\d+)\/examples(?:\/(\d+))?$/);
      if (exMatch) {
        const id = Number(exMatch[1]); ownAgent(session, id);
        if (m === 'GET') return json(res, 200, { examples: store.examples(id) }), true;
        if (m === 'POST') { ownAgent(session, id, true); const b = await readJson(req); const items = Array.isArray(b.examples) ? (b.examples as unknown[]).filter((e): e is string => typeof e === 'string') : [str(b.text, 'text', 1000)]; return json(res, 201, { added: store.addExamples(id, items.map((text) => ({ text, source: 'user' }))) }), true; }
        if (m === 'DELETE' && exMatch[2]) { ownAgent(session, id, true); return json(res, 200, { removed: store.removeExample(Number(exMatch[2])) }), true; }
      }
      const agentMatch = rest.match(/^\/agents\/(\d+)(\/promote|\/versions)?$/);
      if (agentMatch) {
        const id = Number(agentMatch[1]);
        if (agentMatch[2] === '/promote' && m === 'POST') { requireAdmin(session); ownAgent(session, id); store.promoteAgent(id); return json(res, 200, { agent: agentView(store.agentById(id)!) }), true; }
        if (agentMatch[2] === '/versions' && m === 'GET') { ownAgent(session, id); return json(res, 200, { versions: store.agentVersions(id) }), true; }
        if (!agentMatch[2] && m === 'GET') {
          const a = ownAgent(session, id);
          return json(res, 200, { agent: agentView(a), knowledge: store.knowledge(id, ['verified', 'sourced', 'unverified', 'proposed'], uid), lessons: store.lessons(id, uid, ['verified', 'candidate']), stats: store.agentStats(id), versions: store.agentVersions(id).map((v) => ({ version: v.version, changelog: v.changelog, createdAt: v.created_at })) }), true;
        }
        if (!agentMatch[2] && m === 'PUT') {
          ownAgent(session, id, true);
          const b = await readJson(req);
          // only definition changes make a new version; flags (active, hint, verified, min_tier) do not
          const versioned = ['prompt', 'description', 'domain', 'tools', 'model', 'skills', 'mcpServers', 'maxTurns'].some((key) => b[key] !== undefined);
          const version = !versioned ? store.agentById(id)!.version : store.newAgentVersion(id, { prompt: optStr(b.prompt), description: optStr(b.description, 600), domain: optStr(b.domain, 40), tools: b.tools === undefined ? undefined : (Array.isArray(b.tools) ? (b.tools as unknown[]).map(String) : null), model: b.model === undefined ? undefined : (optStr(b.model, 100) ?? null),
            skills: b.skills === undefined ? undefined : (Array.isArray(b.skills) ? (b.skills as unknown[]).map(String) : null), mcpServers: b.mcpServers === undefined ? undefined : (b.mcpServers && typeof b.mcpServers === 'object' ? b.mcpServers as Record<string, unknown> : null), maxTurns: b.maxTurns === undefined ? undefined : (b.maxTurns === null ? null : num(b.maxTurns, 'maxTurns')) }, optStr(b.changelog, 2000) ?? 'edited');
          if (typeof b.active === 'boolean' || b.hint !== undefined) store.updateAgent(id, { ...(typeof b.active === 'boolean' ? { active: b.active ? 1 : 0 } : {}), ...(b.hint !== undefined ? { hint: optStr(b.hint, 60) ?? null } : {}) });
          if (typeof b.verified === 'boolean') store.setAgentVerified(id, b.verified);
          if (b.min_tier !== undefined) { try { store.setAgentMinTier(id, b.min_tier === null ? null : num(b.min_tier, 'min_tier')); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid min_tier'); } }
          return json(res, 200, { agent: agentView(store.agentById(id)!), version }), true;
        }
        if (!agentMatch[2] && m === 'DELETE') { ownAgent(session, id, true); store.updateAgent(id, { active: 0 }); return json(res, 200, { ok: true }), true; }
      }

      // ---- runs -----------------------------------------------------------------------------
      if (rest === '/runs' && m === 'POST') {
        const b = await readJson(req);
        // orchestration (§6.1 ③): a sub-task's run under its conductor's run — no chat of its own, so nothing that reads a
        // chat's runs (its agent, depth floor, verification, judge) ever sees it
        const parentId = b.parent_run_id === undefined || b.parent_run_id === null ? null : num(b.parent_run_id, 'parent_run_id');
        if (parentId !== null) {
          const parent = store.run(uid, parentId);
          if (!delegationAllowed(store, uid) || !parent || parent.parent_run_id || !runOrchestration(store, uid, parent)) throw new HttpError(400, 'parent_run_id is not an orchestration run of this account');
          if ((store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND parent_run_id=?').get(uid, parentId) as { n: number }).n >= MAX_CHILD_RUNS) throw new HttpError(409, `at most ${MAX_CHILD_RUNS} sub-tasks per conductor run`);
        }
        const id = store.addRun({ userId: uid, sessionId: parentId !== null ? null : optStr(b.session_id, 200) ?? null, decisionId: b.decision_id === undefined ? null : num(b.decision_id, 'decision_id'), agentId: b.agent_id === undefined ? null : num(b.agent_id, 'agent_id'), agentVersion: b.agent_version === undefined ? null : num(b.agent_version, 'agent_version'),
          engine: optStr(b.engine, 20) ?? null, model: optStr(b.model, 100) ?? null, effort: optStr(b.effort, 20) ?? null, depth: b.depth === undefined ? null : num(b.depth, 'depth'), taskKind: optStr(b.task_kind, 40) ?? null, risk: b.risk === undefined ? null : num(b.risk, 'risk'), targetId: b.target_id === undefined ? null : num(b.target_id, 'target_id'), escalatedFromRun: b.escalated_from_run === undefined ? null : num(b.escalated_from_run, 'escalated_from_run') });
        if (parentId !== null) store.db.prepare('UPDATE runs SET parent_run_id=? WHERE id=?').run(parentId, id);
        return json(res, 201, { run_id: id }), true;
      }
      if (rest === '/runs' && m === 'GET') return json(res, 200, { runs: store.runs(uid, { agentId: url.searchParams.has('agent') ? Number(url.searchParams.get('agent')) : undefined, sessionId: url.searchParams.get('session') ?? undefined, limit: Number(url.searchParams.get('limit') ?? 50) }) }), true;
      const runViewMatch = rest.match(/^\/runs\/(\d+)$/);
      if (runViewMatch && m === 'GET') {
        const run = store.run(uid, Number(runViewMatch[1]));
        if (!run) throw new HttpError(404, 'Run not found');
        return json(res, 200, { run: runView(run), verifying: verifying.has(run.id) }), true;
      }
      // A new chat's run gets its chat when its first turn starts (the runtime), not only when it ends: an orchestration
      // conductor turn runs for hours, and until it ended a reload showed neither its badge nor its run (2026-12-11).
      const runSessionMatch = rest.match(/^\/runs\/(\d+)\/session$/);
      if (runSessionMatch && m === 'PUT') {
        const sid = optStr((await readJson(req)).session_id, 200);
        if (!sid) throw new HttpError(400, 'session_id is required');
        const before = store.run(uid, Number(runSessionMatch[1]));
        if (!before) throw new HttpError(404, 'Run not found');
        if (before.parent_run_id) throw new HttpError(400, 'a sub-task run has no chat of its own');
        if (before.session_id && before.session_id !== sid) throw new HttpError(409, 'the run belongs to another chat');
        if (!before.session_id) adoptOnSessionAttached(store, uid, before, store.updateRun(uid, before.id, { sessionId: sid }));
        return json(res, 200, { run_id: before.id, session_id: sid }), true;
      }
      const runMatch = rest.match(/^\/runs\/(\d+)\/outcome$/);
      if (runMatch && m === 'PATCH') {
        const b = await readJson(req);
        const id = Number(runMatch[1]);
        // A report from another chat never touches the run: its end, outcome and check stay this chat's (2026-12-01: an
        // app pinned another chat's end on a new chat's run, which was then verified against the other conversation).
        const claimedSession = optStr(b.session_id, 200);
        const owner = store.run(uid, id);
        if (!owner) throw new HttpError(404, 'Run not found');
        if (claimedSession && owner.session_id && owner.session_id !== claimedSession) {
          console.warn(`[aidev] run ${id}: a report from chat ${claimedSession} refused — the run is chat ${owner.session_id}'s`);
          throw new HttpError(409, 'the run belongs to another chat');
        }
        // the runtime's end report names the concrete model the turn ran — stored even when an app's report came first
        const modelVersion = optStr(b.model_version, 100);
        if (modelVersion) store.setRunModelVersion(uid, id, modelVersion);
        const fb = b.user_feedback; if (fb !== undefined && fb !== null && fb !== 'up' && fb !== 'down') throw new HttpError(400, 'user_feedback must be up|down|null');
        const tr = b.test_result; if (tr !== undefined && tr !== null && tr !== 'pass' && tr !== 'fail') throw new HttpError(400, 'test_result must be pass|fail|null');
        // the engine refused the run on a usage limit: remembered with its reset time (0 = unknown) — see store.engineLimitedUntil
        const limit = b.usage_limit && typeof b.usage_limit === 'object' ? b.usage_limit as { resets_at?: unknown } : null;
        const usageLimitResetsAt = limit ? (typeof limit.resets_at === 'number' && Number.isFinite(limit.resets_at) ? limit.resets_at : 0) : undefined;
        // A run's end is reported by its runtime the moment the turn ends and again by every app that saw the `complete`
        // — late, when the chat was not open (2026-11-30: a check started only when the chat was opened). Only the first
        // report settles the outcome and starts the check; a later one answers where the run stands, so an app opening
        // the chat follows a check still running, and is shown a verdict or next step nobody has acted on yet (the chat
        // has no newer run — a rework already sent is not sent again).
        const ending = b.exit_code !== undefined;
        while (ending && endingRuns.has(id)) await endingRuns.get(id);
        const ended = ending ? store.run(uid, id) : undefined;
        if (ended && ended.exit_code !== null) {
          const view = runView(ended);
          const open = !chatWentOn(uid, ended);
          return json(res, 200, { run: view, classified: null, next: open && !ended.verification ? view.next_action : null, verifying: verifying.has(id) || (open && Boolean(ended.verification)) }), true;
        }
        let settled: () => void = () => {};
        if (ending) endingRuns.set(id, new Promise<void>((resolve) => { settled = resolve; }));
        try {
          const row = store.updateRun(uid, id, { usageLimitResetsAt, sessionId: owner.parent_run_id ? undefined : optStr(b.session_id, 200) ?? undefined, finishedAt: b.finished === false ? undefined : Date.now(), exitCode: b.exit_code === undefined ? undefined : (b.exit_code === null ? null : num(b.exit_code, 'exit_code')), toolErrors: b.tool_errors === undefined ? undefined : num(b.tool_errors, 'tool_errors'),
            userFeedback: fb as string | null | undefined, reverted: b.reverted === undefined ? undefined : (b.reverted ? 1 : 0), reasked: b.reasked === undefined ? undefined : (b.reasked ? 1 : 0), testResult: tr as string | null | undefined, costTokens: b.cost_tokens === undefined ? undefined : num(b.cost_tokens, 'cost_tokens') });
          // orchestration: a new chat's first run got its chat — a run routed as an orchestration turn makes it one (§4.0)
          adoptOnSessionAttached(store, uid, owner, row);
          // a sub-task's run is a record only (I-4): no lesson, next step, example or verification comes from it
          if (row.parent_run_id) {
            const final = store.updateRun(uid, id, { outcome: row.exit_code !== null && row.exit_code !== 0 ? 'fail' : 'unknown' });
            return json(res, 200, { run: runView(final), classified: null, next: null, verifying: false }), true;
          }
          // §3.8 outcome rule; explicit signals first, then Laya on a summary, else unknown
          let outcome: string = 'unknown'; let classified: unknown = null;
          if ((row.exit_code !== null && row.exit_code !== 0) || row.tool_errors >= 3 || row.user_feedback === 'down' || row.reverted || row.test_result === 'fail') outcome = 'fail';
          else if (row.user_feedback === 'up' || row.test_result === 'pass') outcome = 'success';
          else if (typeof b.summary === 'string' && b.summary.trim()) {
            const d = await decide(laya, 'outcome.classify', { state: { summary: b.summary.slice(0, 4000) } });
            store.logKindDecision({ userId: uid, kind: d.kind, command: b.summary.slice(0, 4000), answer: d.answer, confidence: d.confidence, probabilities: d.probabilities, latencyMs: d.latency_ms, device: d.device, fallback: d.fallback });
            outcome = typeof d.answer === 'string' ? d.answer : 'unknown'; classified = { confidence: d.confidence, fallback: d.fallback };
          }
          const final = store.updateRun(uid, id, { outcome });
          const next = await settleOutcome(session, row, final, outcome);
          // Worker ≠ verifier (2026-10-07): a run that ended cleanly on a D2+ task is checked by an independent turn
          // before it counts as a success — the client polls GET /runs/:id for the verdict.
          const verify = startVerification(session, final, outcome, b.exit_code === 0 && b.verify !== false);
          return json(res, 200, { run: runView(final), classified, next, verifying: verify }), true;
        } finally {
          if (ending) { endingRuns.delete(id); settled(); }
        }
      }

      // ---- lessons --------------------------------------------------------------------------
      if (rest === '/lessons' && m === 'GET') {
        const agentId = num(url.searchParams.get('agent'), 'agent'); ownAgent(session, agentId);
        return json(res, 200, { lessons: store.lessons(agentId, uid, (url.searchParams.get('status') ?? 'verified,candidate').split(',')) }), true;
      }
      if (rest === '/lessons' && m === 'POST') {
        const b = await readJson(req);
        const agentId = num(b.agent_id, 'agent_id'); ownAgent(session, agentId);
        const id = store.addLesson({ agentId, engine: optStr(b.engine, 20) ?? null, trigger: str(b.trigger, 'trigger', 1000), rule: str(b.rule, 'rule', 2000), evidenceRunId: b.evidence_run_id === undefined ? null : num(b.evidence_run_id, 'evidence_run_id'), ownerId: uid, status: b.status === 'verified' ? 'verified' : 'candidate' });
        return json(res, 201, { lesson: store.lessonById(id) }), true;
      }
      const lessonMatch = rest.match(/^\/lessons\/(\d+)$/);
      if (lessonMatch && m === 'PATCH') {
        const b = await readJson(req); const id = Number(lessonMatch[1]);
        const l = store.lessonById(id); if (!l || (l.owner_id !== null && l.owner_id !== uid)) throw new HttpError(404, 'Lesson not found');
        const status = optStr(b.status, 20);
        store.updateLesson(id, { status, rule: optStr(b.rule, 2000), trigger: optStr(b.trigger, 1000), ...(status === 'verified' && l.status !== 'verified' ? { verifiedBy: 'user' } : {}) });
        // manual promotion from the catalog (normally automatic after PROMOTE_HITS successes)
        let promoted: string | null = null;
        if (b.promote === true) {
          const cur = store.lessonById(id)!;
          if (cur.status !== 'verified' || cur.promoted_to_prompt) throw new HttpError(409, 'Only a verified, not yet promoted lesson can be promoted');
          promoted = promote(store, id);
          console.log(`[aidev] ${promoted} (manual)`);
        }
        return json(res, 200, { lesson: store.lessonById(id), promoted }), true;
      }

      // ---- knowledge ------------------------------------------------------------------------
      if (rest === '/knowledge' && m === 'GET') {
        const q = url.searchParams.get('q'); const agentId = url.searchParams.has('agent') ? Number(url.searchParams.get('agent')) : undefined;
        if (agentId) ownAgent(session, agentId);
        return json(res, 200, { knowledge: q ? store.searchKnowledge(q, agentId, uid) : (agentId ? store.knowledge(agentId, ['verified', 'sourced', 'unverified', 'proposed'], uid) : []) }), true;
      }
      if (rest === '/knowledge' && m === 'POST') {
        const b = await readJson(req);
        const agentId = num(b.agent_id, 'agent_id'); ownAgent(session, agentId);
        const id = store.addKnowledge({ agentId, title: str(b.title, 'title', 200), body: str(b.body, 'body', 60000), sourceUrl: optStr(b.source_url, 2000) ?? null, sourceDate: optStr(b.source_date, 40) ?? null, status: optStr(b.status, 20), ownerId: uid });
        return json(res, 201, { knowledge: store.knowledgeById(id) }), true;
      }
      // E-04: re-check against sources (runs in the background on the caller's runtime; poll GET)
      if (rest === '/knowledge/refresh' && m === 'POST') {
        const b = await readJson(req);
        const admin = store.accountEngines(uid).role === 'admin';
        try {
          const job = knowledgeRefresher.start(session.user, { itemId: b.id === undefined ? undefined : num(b.id, 'id'), includeGlobal: admin });
          return json(res, 202, { job }), true;
        } catch (error) { throw new HttpError(error instanceof Error && error.message === 'Knowledge not found' ? 404 : 400, error instanceof Error ? error.message : 'refresh failed'); }
      }
      if (rest === '/knowledge/refresh' && m === 'GET') return json(res, 200, { job: knowledgeRefresher.status(uid) }), true;
      if (rest === '/knowledge/proposals' && m === 'GET') return json(res, 200, { proposals: store.knowledgeProposals(uid, store.accountEngines(uid).role === 'admin').map((p) => ({ ...p, replaces_item: p.replaces ? store.knowledgeById(p.replaces) ?? null : null })) }), true;
      const proposalMatch = rest.match(/^\/knowledge\/(\d+)\/decide$/);
      if (proposalMatch && m === 'POST') {
        const b = await readJson(req); const id = Number(proposalMatch[1]);
        const k = store.knowledgeById(id);
        const mayDecide = k && (k.owner_id === uid || (k.owner_id === null && store.accountEngines(uid).role === 'admin'));
        if (!k || !mayDecide || k.status !== 'proposed') throw new HttpError(404, 'Proposal not found');
        const result = decideProposal(store, id, b.accept === true);
        console.log(`[aidev] knowledge proposal #${id} ${b.accept === true ? 'accepted' : 'rejected'} by ${session.user.username}`);
        return json(res, 200, result), true;
      }
      const knowledgeMatch = rest.match(/^\/knowledge\/(\d+)$/);
      if (knowledgeMatch && m === 'PATCH') {
        const b = await readJson(req); const id = Number(knowledgeMatch[1]);
        const k = store.knowledgeById(id); if (!k || (k.owner_id !== null && k.owner_id !== uid)) throw new HttpError(404, 'Knowledge not found');
        store.updateKnowledge(id, { status: optStr(b.status, 20), supersededBy: b.superseded_by === undefined ? undefined : (b.superseded_by === null ? null : num(b.superseded_by, 'superseded_by')), title: optStr(b.title, 200), body: optStr(b.body, 60000) });
        return json(res, 200, { knowledge: store.knowledgeById(id) }), true;
      }

      // ---- targets (remote PCs with aidev-runner; F-02) ----------------------------------------
      // a shared PC (2026-10-11) shows who shared it and never its pairing code (that would let a runner take its place)
      const targetView = (t: NonNullable<ReturnType<Store['target']>>) => ({
        ...t, token_hash: undefined, paired: Boolean(t.token_hash), owner: !t.shared_by, shared_by: t.shared_by ?? null,
        pairing_code: !t.shared_by && t.pairing_expires && t.pairing_expires > Date.now() ? t.pairing_code : null,
        pairing_expires: !t.shared_by && t.pairing_expires && t.pairing_expires > Date.now() ? t.pairing_expires : null,
        tags: t.tags ? JSON.parse(t.tags) : [], capabilities: t.capabilities ? JSON.parse(t.capabilities) : null,
        allowed_roots: t.allowed_roots ? JSON.parse(t.allowed_roots) : [],
        online: deps.runners?.online(t.id) ?? false, connection: deps.runners?.connection(t.id) ?? null,
        update: deps.runners?.updateState(t.id) ?? null,
      });
      if (rest === '/targets' && m === 'GET') return json(res, 200, { targets: store.targets(uid).map(targetView) }), true;
      if (rest === '/targets' && m === 'POST') {
        const b = await readJson(req);
        const code = crypto.randomBytes(4).toString('hex').toUpperCase();
        const id = store.addTarget({ userId: uid, name: str(b.name, 'name', 41), platform: optStr(b.platform, 20) ?? null, tags: Array.isArray(b.tags) ? (b.tags as unknown[]).map(String).slice(0, 20) : [], description: optStr(b.description, 600) ?? '', policy: optStr(b.policy, 10), pairingCode: code, pairingExpires: Date.now() + 10 * 60_000 });
        return json(res, 201, { target: { id, pairing_code: code, expires_in: 600, policy: store.target(uid, id)?.policy } }), true;
      }
      // last N bytes of a run: the live ring while the gateway holds the stream, else the log file
      const readRunTail = async (r: { id: number; target_id: number }, want: number): Promise<Buffer> => {
        const live = deps.runners?.streamByRun(r.id);
        const ring = live ? deps.runners!.tail(r.target_id, live.streamId) : null;
        if (ring) return ring.subarray(-want);
        const file = deps.runners?.logPath(r.id);
        const stat = file ? await fs.promises.stat(file).catch(() => null) : null;
        if (!file || !stat?.isFile()) return Buffer.alloc(0);
        const fh = await fs.promises.open(file, 'r');
        try { const len = Math.min(stat.size, want); const data = Buffer.alloc(len); await fh.read(data, 0, len, stat.size - len); return data; } finally { await fh.close(); }
      };
      // ---- remote runs (F-03): start a command on a target, list runs, read logs, stop ---------------
      const remoteRunView = (r: NonNullable<ReturnType<Store['remoteRunById']>>) => ({ ...r, artifacts: r.artifacts ? JSON.parse(r.artifacts) : null, live: deps.runners?.streamByRun(r.id) ?? null });
      // ---- project sync (F-04): the runtime drives sync.manifest/write/delete on the runner ----------
      const rpcMatch = rest.match(/^\/targets\/(\d+)\/(rpc|sync-report)$/);
      if (rpcMatch && m === 'POST') {
        const id = Number(rpcMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        if (rpcMatch[2] === 'sync-report') {
          const b = await readJson(req);
          const dest = optStr(b.dest, 1000) ?? null;
          const rr = store.addRemoteRun({ runId: typeof b.runId === 'number' && store.run(uid, b.runId) ? b.runId : null, targetId: id, userId: uid, kind: 'sync', cmd: `sync ${optStr(b.project, 200) ?? '?'} → ${dest ?? '?'}`, cwd: dest, approvedBy: session.sid.startsWith('runtime:') ? 'auto' : 'user' });
          const art = { uploaded: Number(b.uploaded) || 0, deleted: Number(b.deleted) || 0, unchanged: Number(b.unchanged) || 0, bytes: Number(b.bytes) || 0, duration_ms: Number(b.ms) || 0, skipped: Array.isArray(b.skipped) ? (b.skipped as unknown[]).slice(0, 50) : [], error: optStr(b.error, 500) ?? undefined };
          store.finishRemoteRun(rr, { exitCode: art.error ? 1 : 0, artifacts: art });
          console.log(`[runner] target #${id} sync run #${rr} ${dest}: +${art.uploaded} -${art.deleted} =${art.unchanged} ${art.bytes}B ${art.duration_ms}ms${art.error ? ` ERROR ${art.error}` : ''}`);
          return json(res, 200, { remoteRunId: rr }), true;
        }
        // file batches for sync.write reach 8 MB (base64 ~11 MB)
        const b = await readJson(req, 12 * 1024 * 1024);
        const method = str(b.method, 'method', 40);
        // fs.pull (runner ≥ 0.12): a file of the target copied to the runtime (remote_pull); refused under policy deny
        const allowed = ['sync.manifest', 'sync.write', 'sync.delete', 'runner.capabilities', 'fs.resolve', 'dap.list', 'fs.pull'];
        if (!allowed.includes(method)) throw new HttpError(403, `method not allowed: ${method}`);
        if (method !== 'sync.manifest' && method !== 'fs.resolve' && method !== 'runner.capabilities' && target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
        if (!deps.runners?.online(id)) throw new HttpError(409, `대상 ${target.name}이(가) 오프라인입니다`);
        const params = b.params && typeof b.params === 'object' ? b.params as Record<string, unknown> : {};
        if (typeof params.root === 'string') params.root = normalizeCwd(params.root, target.allowed_roots ? JSON.parse(target.allowed_roots) as string[] : []);
        try {
          if (method === 'fs.pull') deps.runners.requireFeature(id, 'pull', '파일 가져오기(remote_pull)', '0.12.0');
          return json(res, 200, { result: await deps.runners.call(id, method, params, method === 'sync.manifest' ? 180_000 : 120_000) }), true;
        }
        catch (error) { throw new HttpError(error instanceof RpcError && error.code === -32010 ? 409 : 400, error instanceof Error ? error.message : 'rpc failed'); }
      }
      // ---- screen (F-07/F-07c): program windows on the target (the PC owner's consent) ----------------------
      //   GET windows (alias: screens) · POST screenshot {window?|query?, maxWidth?, quality?} · GET screenshot.jpg?…
      const screenMatch = rest.match(/^\/targets\/(\d+)\/(screens|windows|screenshot|screenshot\.jpg)$/);
      if (screenMatch) {
        if (!deps.runners) throw new HttpError(503, 'runner hub unavailable');
        const id = Number(screenMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        const agentCall = session.sid.startsWith('runtime:');
        const status = (error: unknown) => (error instanceof RpcError ? (error.code === -32010 ? 409 : error.code === -32030 ? 403 : error.code === -32021 ? 501 : error.code === -32032 ? 404 : 503) : 503);
        try {
          if ((screenMatch[2] === 'screens' || screenMatch[2] === 'windows') && m === 'GET') return json(res, 200, await deps.runners.screenList(id)), true;
          if (agentCall && target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
          const q = screenMatch[2] === 'screenshot.jpg' ? Object.fromEntries(url.searchParams) : m === 'POST' ? await readJson(req) : null;
          if (!q || (screenMatch[2] === 'screenshot.jpg' ? m !== 'GET' : m !== 'POST')) throw new HttpError(405, 'Method not allowed');
          const o = screenOpts({ window: q.window, display: q.display, maxWidth: q.maxWidth ?? 1440 });
          const query = typeof q.query === 'string' && q.query.trim() ? q.query.trim().slice(0, 200) : undefined;
          const quality = Math.min(Math.max(Number(q.quality) || 70, 30), 90);
          const shot = await deps.runners.screenshot(id, { ...(o.window !== null ? { window: o.window } : {}), ...(query ? { query } : {}), display: o.display, maxWidth: o.maxWidth, quality });
          const w = shot.window as { id?: number; app?: string; title?: string } | undefined;
          const what = w ? `window #${w.id ?? '?'} ${String(w.app ?? '').slice(0, 60)} — ${String(w.title ?? '').slice(0, 120)}` : `display ${o.display}`;
          // every capture leaves a trace in the target's run history (who looked, which window, how big)
          const rr = store.addRemoteRun({ runId: typeof q.runId === 'number' && store.run(uid, q.runId) ? q.runId : null, targetId: id, userId: uid, kind: 'screenshot', cmd: `screen.shot ${what}`, cwd: null, risk: null, approvedBy: agentCall ? 'agent' : 'user' });
          store.finishRemoteRun(rr, { exitCode: 0, artifacts: { width: shot.width, height: shot.height, bytes: shot.bytes, ms: shot.ms, ...(w ? { window: { id: w.id, app: w.app, title: w.title } } : { display: o.display }) } });
          keepSnapshot(rr, shot.b64);
          if (screenMatch[2] === 'screenshot.jpg') {
            const bytes = Buffer.from(shot.b64, 'base64');
            res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(bytes.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            res.end(bytes);
            return true;
          }
          return json(res, 200, { image: shot.b64, mime: shot.mime, width: shot.width, height: shot.height, bytes: shot.bytes, ms: shot.ms, ...(w ? { window: shot.window } : { display: o.display }), remoteRunId: rr }), true;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(status(error), error instanceof Error ? error.message : 'screen failed');
        }
      }
      // ---- input (2026-10-01): mouse and keyboard on one program window — agents too (full permissions) ------
      //   POST input {window, actions:[{type:"click"|"move", x, y, button?, double?} | {type:"type", text} |
      //   {type:"key", key, mods?} | {type:"scroll", dy, x?, y?} | {type:"wait", ms}], imageWidth?, imageHeight?}
      //   x, y: pixels of a screenshot of that window (with its imageWidth/imageHeight) or fractions 0…1.
      //   The PC owner's `consent control on` is still required (the runner checks it too); every call is a run.
      const inputMatch = rest.match(/^\/targets\/(\d+)\/input$/);
      if (inputMatch && m === 'POST') {
        if (!deps.runners) throw new HttpError(503, 'runner hub unavailable');
        const id = Number(inputMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        if (target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
        if (!deps.runners.online(id)) throw new HttpError(409, 'target is offline');
        const caps = (() => { try { return JSON.parse(target.capabilities ?? '{}') as { control?: boolean; features?: string[]; runner?: string }; } catch { return {}; } })();
        if (!caps.features?.includes('input') || !caps.features?.includes('windows')) throw new HttpError(501, `이 PC의 러너(${caps.runner ?? '?'})는 창 제어를 지원하지 않습니다 — 0.7.0 이상으로 교체하세요`);
        if (!caps.control) throw new HttpError(403, '이 PC에서 원격 제어가 꺼져 있습니다 — 러너를 0.13.2 이상으로 업데이트하면 첫 실행에서 자동으로 켜집니다 (PC에서 직접 껐다면 `aidev-runner consent control on`)');
        // one person controls a PC at a time (2026-10-11): while someone else holds the screen control, input waits
        const holder = deps.runners.controlHolder(id);
        if (holder && holder.userId !== uid) throw new HttpError(409, `${holder.name} 님이 이 PC를 원격 제어 중입니다 — 제어가 끝난 뒤 다시 시도하세요`);
        const b = await readJson(req);
        const win = Number(b.window);
        if (!Number.isInteger(win) || win <= 0) throw new HttpError(400, 'window (id from the window list) is required');
        const actions = Array.isArray(b.actions) ? (b.actions as Array<Record<string, unknown>>).slice(0, 50) : [];
        if (!actions.length) throw new HttpError(400, 'actions are required');
        const iw = Number(b.imageWidth) || 0; const ih = Number(b.imageHeight) || 0;
        const point = (a: Record<string, unknown>) => {
          const x = Number(a.x); const y = Number(a.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
          const p = iw > 0 && ih > 0 ? { x: x / iw, y: y / ih } : x <= 1 && y <= 1 ? { x, y } : null;
          if (!p) throw new HttpError(400, 'x, y are pixels of a screenshot (give imageWidth / imageHeight) or fractions 0…1');
          return { x: Math.min(Math.max(p.x, 0), 1), y: Math.min(Math.max(p.y, 0), 1) };
        };
        const events: Array<Record<string, unknown> | number> = [];   // a number is a pause in ms
        for (const a of actions) {
          const p = point(a);
          const button = a.button === 'right' || a.button === 'middle' ? a.button : 'left';
          if (a.type === 'click' || a.type === 'move') {
            if (!p) throw new HttpError(400, `${String(a.type)} needs x, y`);
            events.push({ t: 'move', ...p });
            if (a.type === 'click') for (let n = 0; n < (a.double ? 2 : 1); n += 1) events.push({ t: 'button', b: button, down: true, ...p }, 40, { t: 'button', b: button, down: false, ...p });
          } else if (a.type === 'type' && typeof a.text === 'string') events.push({ t: 'text', text: a.text.slice(0, 1000) });
          else if (a.type === 'key' && typeof a.key === 'string') events.push({ t: 'key', key: a.key.slice(0, 40), code: '', mods: a.mods && typeof a.mods === 'object' ? a.mods : {} });
          else if (a.type === 'scroll') { if (p) events.push({ t: 'move', ...p }); events.push({ t: 'wheel', dx: (Number(a.dx) || 0) * 100, dy: (Number(a.dy) || 0) * 100 }); }
          else if (a.type === 'wait') events.push(Math.min(Math.max(Number(a.ms) || 0, 0), 3000));
          else throw new HttpError(400, `unknown action ${String(a.type)}`);
          events.push(60);
        }
        const agentCall = session.sid.startsWith('runtime:');
        const summary = actions.map((a) => (a.type === 'type' ? `type ${JSON.stringify(String(a.text).slice(0, 40))}` : a.type === 'key' ? `key ${String(a.key)}` : `${String(a.type)}${a.x !== undefined ? ` ${String(a.x)},${String(a.y)}` : ''}`)).join('; ');
        const rr = store.addRemoteRun({ runId: typeof b.runId === 'number' && store.run(uid, b.runId) ? b.runId : null, targetId: id, userId: uid, kind: 'control', cmd: `input window #${win}: ${summary}`.slice(0, 500), cwd: null, risk: null, approvedBy: agentCall ? 'agent' : 'user' });
        for (const ev of events) {
          if (typeof ev === 'number') { await new Promise((r) => setTimeout(r, ev)); continue; }
          if (!deps.runners.notifyRunner(id, 'input.event', { ...ev, win })) { store.finishRemoteRun(rr, { exitCode: 1, artifacts: { error: 'runner disconnected' } }); throw new HttpError(409, 'target went offline'); }
        }
        deps.runners.notifyRunner(id, 'input.end', {});
        store.finishRemoteRun(rr, { exitCode: 0, artifacts: { events: events.filter((e) => typeof e !== 'number').length, window: { id: win } } });
        return json(res, 200, { ok: true, window: win, events: events.filter((e) => typeof e !== 'number').length, remoteRunId: rr, hint: 'remote_screenshot{window} to see the result' }), true;
      }
      // ---- devices (F-10): phones, TVs and simulators attached to the target (adb / sdb / iOS simulator) ------
      //   GET devices · POST devices/shot {tool?, serial?, maxWidth?, quality?} · GET devices/shot.jpg?…
      const deviceMatch = rest.match(/^\/targets\/(\d+)\/devices(?:\/(shot|shot\.jpg))?$/);
      if (deviceMatch) {
        if (!deps.runners) throw new HttpError(503, 'runner hub unavailable');
        const id = Number(deviceMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        const agentCall = session.sid.startsWith('runtime:');
        const status = (error: unknown) => (error instanceof RpcError ? (error.code === -32010 ? 409 : error.code === -32030 ? 403 : error.code === -32021 ? 501 : error.code === -32033 ? 404 : error.code === -32034 || error.code === -32602 ? 400 : 503) : 503);
        try {
          if (!deviceMatch[2] && m === 'GET') return json(res, 200, await deps.runners.deviceList(id)), true;
          if (agentCall && target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
          const q = deviceMatch[2] === 'shot.jpg' && m === 'GET' ? Object.fromEntries(url.searchParams) : deviceMatch[2] === 'shot' && m === 'POST' ? await readJson(req) : null;
          if (!q) throw new HttpError(405, 'Method not allowed');
          const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
          const shot = await deps.runners.deviceShot(id, { tool: text(q.tool, 8), serial: text(q.serial, 120), maxWidth: Math.min(Math.max(Number(q.maxWidth) || 1080, 240), 2160), quality: Math.min(Math.max(Number(q.quality) || 70, 30), 90) });
          const d = shot.device;
          // every capture leaves a trace in the target's run history, like screen.shot
          const rr = store.addRemoteRun({ runId: typeof q.runId === 'number' && store.run(uid, q.runId) ? q.runId : null, targetId: id, userId: uid, kind: 'screenshot', cmd: `device.shot ${d.tool} ${d.serial} — ${String(d.name).slice(0, 120)}`, cwd: null, risk: null, approvedBy: agentCall ? 'agent' : 'user' });
          store.finishRemoteRun(rr, { exitCode: 0, artifacts: { width: shot.width, height: shot.height, bytes: shot.bytes, ms: shot.ms, device: d } });
          keepSnapshot(rr, shot.b64);
          if (deviceMatch[2] === 'shot.jpg') {
            const bytes = Buffer.from(shot.b64, 'base64');
            res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(bytes.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            res.end(bytes);
            return true;
          }
          return json(res, 200, { image: shot.b64, mime: shot.mime, width: shot.width, height: shot.height, bytes: shot.bytes, ms: shot.ms, device: d, remoteRunId: rr }), true;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(status(error), error instanceof Error ? error.message : 'device failed');
        }
      }
      // ---- previews (F-06): a dev server on the target's loopback, shown in the workbench -----------------
      if (rest === '/previews' && m === 'GET') {
        return json(res, 200, { previews: (deps.preview?.list(uid) ?? []).map((p) => ({ ...p, online: Boolean(deps.runners?.online(p.targetId)) })) }), true;
      }
      // ---- dev servers (F-06b): what is listening on the target and which projects can be started ----------
      const devMatch = rest.match(/^\/targets\/(\d+)\/dev$/);
      if (devMatch && m === 'GET') {
        if (!deps.runners || !deps.preview) throw new HttpError(503, 'runner hub unavailable');
        const id = Number(devMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        const port = Math.round(Number(url.searchParams.get('port')) || 5173);
        if (port < 1024 || port > 65535) throw new HttpError(400, 'port must be 1024-65535');
        try {
          const scan = await deps.runners.devScan(id);
          const base = deps.preview.baseFor(target, port);
          return json(res, 200, { ...scan, port, base, url: `${deps.publicOrigin ?? ''}${base}`, allowed_roots: target.allowed_roots ? JSON.parse(target.allowed_roots) : [] }), true;
        } catch (error) {
          throw new HttpError(error instanceof RpcError ? (error.code === -32010 ? 409 : error.code === -32021 ? 501 : 503) : 503, error instanceof Error ? error.message : 'scan failed');
        }
      }
      const previewMatch = rest.match(/^\/targets\/(\d+)\/preview(?:\/(\d{4,5}))?$/);
      if (previewMatch) {
        if (!deps.preview) throw new HttpError(503, 'preview unavailable');
        const id = Number(previewMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        if (m === 'DELETE' && previewMatch[2]) { deps.preview.forget(uid, id, Number(previewMatch[2])); return json(res, 200, { ok: true }), true; }
        if (m === 'POST' && !previewMatch[2]) {
          const b = await readJson(req);
          const port = Math.round(num(b.port, 'port'));
          if (port < 1024 || port > 65535) throw new HttpError(400, 'port must be 1024-65535');
          if (target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
          const agentCall = session.sid.startsWith('runtime:');
          const entry = await deps.preview.open(uid, target, port, agentCall ? 'agent' : 'user', optStr(b.label, 120) ?? null, deps.publicOrigin ?? '');
          const hint = entry.error
            ? /업데이트|오프라인/.test(entry.error)
              ? `미리보기 준비 실패: ${entry.error}`
              : `미리보기 준비 실패: ${entry.error}. 개발 서버를 base ${entry.base} 로 시작한 뒤 다시 호출하세요 (Vite: npm run dev -- --base ${entry.base} --port ${port}, Next.js: basePath).`
            : entry.mode === 'keep'
              ? `개발 서버가 base ${entry.base} 로 실행 중 — 그대로 동작합니다(HMR 포함).`
              : `개발 서버가 루트(/) 경로로 실행 중입니다. 정적 페이지는 보이지만 Vite·webpack 앱은 모듈 경로가 깨질 수 있습니다 — base를 ${entry.base} 로 두고 다시 실행하세요 (Vite: npm run dev -- --base ${entry.base} --port ${port}, Next.js: basePath).`;
          return json(res, 200, { preview: entry, hint }), true;
        }
      }
      const execMatch = rest.match(/^\/targets\/(\d+)\/(exec|runs)$/);
      if (execMatch) {
        const id = Number(execMatch[1]);
        const target = store.targetAccess(uid, id);
        if (!target) throw new HttpError(404, 'Target not found');
        if (execMatch[2] === 'runs' && m === 'GET') {
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 200);
          return json(res, 200, { runs: store.remoteRuns(uid, id, limit).map(remoteRunView), streams: deps.runners?.streams(id) ?? [] }), true;
        }
        if (execMatch[2] === 'exec' && m === 'POST') {
          // the user's own hand (workbench) runs directly; an agent (runtime session) goes through the gate (F-05)
          const agentCall = session.sid.startsWith('runtime:');
          if (!agentCall && target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "거부"입니다 — 원격 대상에서 정책을 바꾸세요');
          if (!deps.runners) throw new HttpError(503, 'runner hub unavailable');
          const b = await readJson(req);
          const cmd = str(b.cmd, 'cmd', 16000);
          let env: Record<string, string> | undefined;
          if (b.env !== undefined) {
            if (!b.env || typeof b.env !== 'object' || Array.isArray(b.env)) throw new HttpError(400, 'env must be an object');
            const entries = Object.entries(b.env as Record<string, unknown>);
            if (entries.length > 50 || entries.some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof v !== 'string' || v.length > 8192)) throw new HttpError(400, 'env: up to 50 NAME=string pairs');
            env = Object.fromEntries(entries) as Record<string, string>;
          }
          const int = (v: unknown, lo: number, hi: number) => (v === undefined || v === null ? undefined : Math.min(Math.max(Math.round(num(v, 'number')), lo), hi));
          if (b.stdin !== undefined && b.stdin !== null && (typeof b.stdin !== 'string' || Buffer.byteLength(b.stdin) > 256 * 1024)) throw new HttpError(400, 'stdin: text up to 256 KB');
          const stdin = typeof b.stdin === 'string' && b.stdin ? b.stdin : null;
          if (b.shell !== undefined && b.shell !== null && b.shell !== 'default' && !EXEC_SHELLS.includes(b.shell as ExecShell)) throw new HttpError(400, `shell: ${EXEC_SHELLS.join(' | ')}`);
          const shell = typeof b.shell === 'string' && b.shell !== 'default' ? b.shell as ExecShell : null;
          const exec = { cmd, cwd: normalizeCwd(optStr(b.cwd, 1000) || null, target.allowed_roots ? JSON.parse(target.allowed_roots) as string[] : []), pty: agentCall || stdin ? false : b.pty === true, cols: int(b.cols, 10, 500), rows: int(b.rows, 4, 300), env, timeoutSec: int(b.timeoutSec, 1, 86400), stdin, shell };
          try {
            if (agentCall) {
              if (!deps.gate) throw new HttpError(503, 'remote gate unavailable');
              if (!deps.runners.online(id)) return json(res, 200, { status: 'offline', error: `대상 ${target.name}이(가) 오프라인입니다 — 러너가 실행 중인지 확인하라고 사용자에게 알리세요` }), true;
              const runId = typeof b.runId === 'number' && store.run(uid, b.runId) ? b.runId : null;
              const result = await deps.gate.request(uid, target, exec, { runId, agent: optStr(b.agent, 41) ?? null });
              return json(res, 200, result), true;
            }
            const stream = await deps.runners.exec(id, uid, exec, { approvedBy: 'user' });
            return json(res, 201, { stream }), true;
          } catch (error) {
            if (error instanceof HttpError) throw error;
            // an agent gets the reason as a result it can act on (folder, roots), not a transport error
            if (agentCall) return json(res, 200, { status: 'error', error: error instanceof Error ? error.message : 'exec failed', allowed_roots: target.allowed_roots ? JSON.parse(target.allowed_roots) : [] }), true;
            throw new HttpError(error instanceof RpcError && error.code === -32010 ? 409 : 400, error instanceof Error ? error.message : 'exec failed');
          }
        }
      }
      // ---- remote debugging (F-09) -----------------------------------------------------------------
      const debugStart = rest.match(/^\/targets\/(\d+)\/debug$/);
      if (debugStart && m === 'POST') {
        const dbg = deps.debug;
        if (!dbg || !deps.runners) throw new HttpError(503, 'debugging unavailable');
        const target = store.targetAccess(uid, Number(debugStart[1]));
        if (!target) throw new HttpError(404, 'Target not found');
        const agentCall = session.sid.startsWith('runtime:');
        const b = await readJson(req);
        let launch;
        try { launch = validateLaunch(b); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid launch'); }
        launch = { ...launch, cwd: normalizeCwd(launch.cwd ?? null, target.allowed_roots ? JSON.parse(target.allowed_roots) as string[] : []) };
        const waitMs = Math.min(Math.max(Number(b.waitSec) || 0, 0), 120) * 1000;
        const runId = typeof b.runId === 'number' && store.run(uid, b.runId) ? b.runId : null;
        const settle = async (snap: { id: string; state: string }) => {
          if (waitMs && snap.state !== 'failed') { await dbg.waitForPause(uid, snap.id, waitMs); return dbg.snapshot(uid, snap.id); }
          return snap;
        };
        try {
          if (!agentCall) {
            if (target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
            return json(res, 201, { session: await settle(await dbg.start(uid, target, launch, { by: 'user', runId })) }), true;
          }
          if (!deps.gate) throw new HttpError(503, 'remote gate unavailable');
          if (!deps.runners.online(target.id)) return json(res, 200, { status: 'offline', error: `대상 ${target.name}이(가) 오프라인입니다 — 러너가 실행 중인지 확인하라고 사용자에게 알리세요` }), true;
          const l = launch;
          const result = await deps.gate.request(uid, target, { cmd: launchCommand(l), cwd: l.cwd ?? null }, { runId, agent: optStr(b.agent, 41) ?? null }, async (approvedBy) => {
            const snap = await dbg.start(uid, target, l, { by: approvedBy, origin: 'agent', runId });
            return { remoteRunId: snap.remoteRunId, debugSessionId: snap.id, result: snap };
          });
          if (result.status === 'started' && result.debug) return json(res, 200, { ...result, debug: await settle(result.debug as { id: string; state: string }) }), true;
          return json(res, 200, result), true;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (agentCall) return json(res, 200, { status: 'error', error: error instanceof Error ? error.message : 'debug failed', allowed_roots: target.allowed_roots ? JSON.parse(target.allowed_roots) : [] }), true;
          throw new HttpError(error instanceof RpcError && error.code === -32010 ? 409 : 400, error instanceof Error ? error.message : 'debug failed');
        }
      }
      if (rest === '/debug' && m === 'GET') return json(res, 200, { sessions: deps.debug?.list(uid) ?? [] }), true;
      const debugMatch = rest.match(/^\/debug\/([A-Za-z0-9]{4,40})(?:\/(events|control|breakpoints|evaluate|variables|scopes))?$/);
      if (debugMatch && deps.debug) {
        const dbg = deps.debug; const sid = debugMatch[1]; const op = debugMatch[2];
        const fail = (error: unknown): never => { throw new HttpError((error as { status?: number }).status ?? 400, error instanceof Error ? error.message : 'debug request failed'); };
        try {
          if (!op && m === 'GET') {
            // ?wait=<sec>: until the program pauses or ends (the agent's "run until the next stop")
            const waitMs = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), 120) * 1000;
            if (waitMs) await dbg.waitForPause(uid, sid, waitMs);
            return json(res, 200, { session: await dbg.snapshot(uid, sid) }), true;
          }
          if (!op && m === 'DELETE') return json(res, 200, { session: await dbg.stop(uid, sid) }), true;
          if (op === 'events' && m === 'GET') {
            const after = Math.max(Number(url.searchParams.get('after')) || 0, 0);
            const waitMs = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), 25) * 1000;
            return json(res, 200, await dbg.events(uid, sid, after, waitMs)), true;
          }
          if (op === 'control' && m === 'POST') {
            const b = await readJson(req);
            const action = String(b.action ?? '');
            if (!['continue', 'next', 'stepIn', 'stepOut', 'pause'].includes(action)) throw new HttpError(400, 'action: continue|next|stepIn|stepOut|pause');
            await dbg.control(uid, sid, action as 'continue');
            const waitMs = Math.min(Math.max(Number(b.waitSec) || 0, 0), 120) * 1000;
            if (waitMs) await dbg.waitForPause(uid, sid, waitMs);
            return json(res, 200, { session: await dbg.snapshot(uid, sid) }), true;
          }
          if (op === 'breakpoints' && m === 'POST') {
            const b = await readJson(req);
            const file = str(b.path ?? b.file, 'path', 2000);
            const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).map((x: unknown) => (typeof x === 'number' ? { line: x } : { line: Number((x as { line?: unknown }).line), condition: optStr((x as { condition?: unknown }).condition, 500) ?? null }));
            return json(res, 200, { breakpoints: await dbg.setBreakpoints(uid, sid, file, lines) }), true;
          }
          if (op === 'evaluate' && m === 'POST') {
            const b = await readJson(req);
            return json(res, 200, await dbg.evaluate(uid, sid, str(b.expression, 'expression', 4000), typeof b.frameId === 'number' ? b.frameId : null)), true;
          }
          if (op === 'variables' && m === 'GET') return json(res, 200, { variables: await dbg.variables(uid, sid, Number(url.searchParams.get('ref')) || 0) }), true;
          if (op === 'scopes' && m === 'GET') return json(res, 200, { scopes: await dbg.scopes(uid, sid, Number(url.searchParams.get('frame')) || 0) }), true;
        } catch (error) { if (error instanceof HttpError) throw error; fail(error); }
      }
      // ---- debugger consoles (F-09c) ------------------------------------------------------------------
      const consoleStart = rest.match(/^\/targets\/(\d+)\/console$/);
      if (consoleStart && m === 'POST') {
        const con = deps.console;
        if (!con || !deps.runners) throw new HttpError(503, 'consoles unavailable');
        const target = store.targetAccess(uid, Number(consoleStart[1]));
        if (!target) throw new HttpError(404, 'Target not found');
        const agentCall = session.sid.startsWith('runtime:');
        const b = await readJson(req);
        const cmd = str(b.cmd ?? b.command, 'cmd', 4000);
        const cwd = normalizeCwd(optStr(b.cwd, 1000) ?? null, target.allowed_roots ? JSON.parse(target.allowed_roots) as string[] : []);
        const env = b.env && typeof b.env === 'object' && !Array.isArray(b.env) ? Object.fromEntries(Object.entries(b.env as Record<string, unknown>).filter(([k, v]) => /^[A-Za-z_]\w{0,127}$/.test(k) && typeof v === 'string').slice(0, 50)) as Record<string, string> : undefined;
        const spec = { cmd, cwd, env, prompt: optStr(b.prompt, 300) ?? null, quietMs: typeof b.quietMs === 'number' ? b.quietMs : undefined };
        const waitMs = Math.min(Math.max(Number(b.waitSec ?? 30) || 0, 0), 120) * 1000;
        const runId = typeof b.runId === 'number' && store.run(uid, b.runId) ? b.runId : null;
        try {
          if (!agentCall) {
            if (target.policy === 'deny') throw new HttpError(403, '이 대상의 실행 정책이 "실행 금지"입니다');
            return json(res, 201, { console: await con.start(uid, target, spec, { by: 'user', runId, waitMs }) }), true;
          }
          if (!deps.gate) throw new HttpError(503, 'remote gate unavailable');
          if (!deps.runners.online(target.id)) return json(res, 200, { status: 'offline', error: `대상 ${target.name}이(가) 오프라인입니다 — 러너가 실행 중인지 확인하라고 사용자에게 알리세요` }), true;
          const result = await deps.gate.request(uid, target, { cmd, cwd }, { runId, agent: optStr(b.agent, 41) ?? null }, async (approvedBy) => {
            const r = await con.start(uid, target, spec, { by: approvedBy, origin: 'agent', runId, waitMs });
            return { remoteRunId: r.remoteRunId, debugSessionId: r.id, result: r };
          }, 'console');
          if (result.status === 'started') { const { debug, ...restResult } = result; return json(res, 200, { ...restResult, console: debug }), true; }
          return json(res, 200, result), true;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (agentCall) return json(res, 200, { status: 'error', error: error instanceof Error ? error.message : 'console failed', allowed_roots: target.allowed_roots ? JSON.parse(target.allowed_roots) : [] }), true;
          throw new HttpError((error as { status?: number }).status ?? (error instanceof RpcError && error.code === -32010 ? 409 : 400), error instanceof Error ? error.message : 'console failed');
        }
      }
      if (rest === '/console' && m === 'GET') return json(res, 200, { consoles: deps.console?.list(uid) ?? [] }), true;
      const consoleMatch = rest.match(/^\/console\/([A-Za-z0-9]{4,40})(?:\/(send|read|interrupt|transcript))?$/);
      if (consoleMatch && deps.console) {
        const con = deps.console; const cid = consoleMatch[1]; const op = consoleMatch[2];
        const sec = (v: unknown, d: number) => Math.min(Math.max(Number(v ?? d) || 0, 0), 120) * 1000;
        try {
          if (!op && m === 'GET') return json(res, 200, { console: con.get(uid, cid) }), true;
          if (!op && m === 'DELETE') return json(res, 200, { console: await con.stop(uid, cid) }), true;
          if (op === 'transcript' && m === 'GET') return json(res, 200, { console: con.transcript(uid, cid) }), true;
          if (op === 'read' && m === 'GET') return json(res, 200, { console: await con.read(uid, cid, sec(url.searchParams.get('wait'), 0)) }), true;
          if (op === 'interrupt' && m === 'POST') return json(res, 200, { console: await con.interrupt(uid, cid) }), true;
          if (op === 'send' && m === 'POST') {
            const b = await readJson(req);
            if (typeof b.input !== 'string' || b.input.length > 8000) throw new HttpError(400, 'input: a string (≤ 8000 chars)');
            return json(res, 200, { console: await con.send(uid, cid, b.input, { raw: b.raw === true, waitMs: sec(b.waitSec, 30), quietMs: typeof b.quietMs === 'number' ? Math.min(Math.max(b.quietMs, 300), 30_000) : undefined }) }), true;
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError((error as { status?: number }).status ?? (error instanceof RpcError && error.code === -32010 ? 409 : 400), error instanceof Error ? error.message : 'console request failed');
        }
      }
      // a text file on the PC (allowed folders only) — the debugger's source view (runner ≥ 0.8)
      const fileMatch = rest.match(/^\/targets\/(\d+)\/file$/);
      if (fileMatch && m === 'GET') {
        const target = store.targetAccess(uid, Number(fileMatch[1]));
        if (!target) throw new HttpError(404, 'Target not found');
        if (!deps.runners?.online(target.id)) throw new HttpError(409, `대상 ${target.name}이(가) 오프라인입니다`);
        try {
          deps.runners.requireFeature(target.id, 'dap', '파일 보기', '0.8.0');
          return json(res, 200, await deps.runners.call(target.id, 'fs.read', { path: str(url.searchParams.get('path'), 'path', 2000) }, 20_000)), true;
        } catch (error) { throw new HttpError(error instanceof RpcError && error.code === -32001 ? 403 : 400, error instanceof Error ? error.message : 'read failed'); }
      }
      // ---- approvals (F-05): agent commands waiting for the user --------------------------------
      // ---- app control (2026-10-02): an agent shows the user a screen or applies a page setting ------------------
      if (rest === '/ui/commands' && m === 'POST') {
        if (!deps.ui) throw new HttpError(503, 'app control unavailable');
        const b = await readJson(req);
        let cmd;
        try { cmd = parseUiCommand(b); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid command'); }
        const by = session.sid.startsWith('runtime:') ? optStr(b.agent, 41) ?? 'agent' : 'user';
        const r = deps.ui.push(uid, { ...cmd, by });
        console.log(`[ui] user #${uid} ${by} ${cmd.action} ${cmd.view ?? cmd.params.key ?? ''} ${JSON.stringify(cmd.params).slice(0, 120)} → ${r.viewers} page(s)`);
        return json(res, 200, r), true;
      }
      if (rest === '/ui/commands' && m === 'GET') {
        if (!deps.ui) return json(res, 200, { commands: [], last: 0 }), true;
        const after = Math.max(Number(url.searchParams.get('after')) || 0, 0);
        const timeoutMs = Math.min(Math.max(Number(url.searchParams.get('timeout')) || 0, 0), 25) * 1000;
        const client = (url.searchParams.get('client') ?? session.sid).slice(0, 64);
        return json(res, 200, await deps.ui.poll(uid, client, after, timeoutMs)), true;
      }
      if (rest === '/approvals' && m === 'GET') return json(res, 200, { approvals: deps.gate?.list(uid, url.searchParams.get('all') === '1') ?? [] }), true;
      const approvalMatch = rest.match(/^\/approvals\/([A-Za-z0-9_-]{8,40})(\/wait)?$/);
      if (approvalMatch && deps.gate) {
        if (approvalMatch[2] === '/wait' && m === 'GET') {
          const timeoutMs = Math.min(Math.max(Number(url.searchParams.get('timeout')) || 25, 1), 50) * 1000;
          const a = await deps.gate.wait(uid, approvalMatch[1], timeoutMs);
          if (!a) throw new HttpError(404, 'approval not found');
          return json(res, 200, { approval: a }), true;
        }
        if (!approvalMatch[2] && m === 'GET') { const a = deps.gate.get(uid, approvalMatch[1]); if (!a) throw new HttpError(404, 'approval not found'); return json(res, 200, { approval: a }), true; }
        if (!approvalMatch[2] && m === 'POST') {
          // only the person answers: an agent can never approve its own command
          if (session.sid.startsWith('runtime:')) throw new HttpError(403, 'approvals are answered by the user');
          const b = await readJson(req);
          try { return json(res, 200, { approval: await deps.gate.answer(uid, approvalMatch[1], b.allow === true, { auto: b.auto === true }) }), true; }
          catch (error) { throw new HttpError((error as { status?: number }).status ?? 400, error instanceof Error ? error.message : 'approval failed'); }
        }
      }
      if (rest === '/remote-runs' && m === 'GET') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 200);
        const sessionId = url.searchParams.get('session');
        const rows = sessionId ? store.sessionRemoteRuns(uid, sessionId.slice(0, 200), limit) : store.remoteRuns(uid, undefined, limit);
        return json(res, 200, { runs: rows.map((r) => ({ ...remoteRunView(r), snapshot: snapshots.has(r.id) })) }), true;
      }
      // the image of a recent capture (screen / device) — kept in memory for the result cards (mobile)
      const snapMatch = rest.match(/^\/remote-runs\/(\d+)\/image$/);
      if (snapMatch && m === 'GET') {
        const id = Number(snapMatch[1]);
        const bytes = store.remoteRunById(uid, id) ? snapshots.get(id) : undefined;
        if (!bytes) throw new HttpError(404, 'no image kept for this run');
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(bytes.length), 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
        res.end(bytes);
        return true;
      }
      const remoteRunMatch = rest.match(/^\/remote-runs\/(\d+)(\/log|\/signal|\/wait)?$/);
      if (remoteRunMatch) {
        const row = store.remoteRunById(uid, Number(remoteRunMatch[1]));
        if (!row) throw new HttpError(404, 'Remote run not found');
        if (!remoteRunMatch[2] && m === 'GET') return json(res, 200, { run: remoteRunView(row) }), true;
        if (remoteRunMatch[2] === '/log' && m === 'GET') {
          const want = Math.min(Math.max(Number(url.searchParams.get('bytes')) || 65536, 1024), 1024 * 1024);
          const live = deps.runners?.streamByRun(row.id);
          let text = (await readRunTail(row, want)).toString('utf8');
          if (url.searchParams.get('plain') === '1') text = plainText(text);
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-remote-run-running': live?.running ? '1' : '0' });
          res.end(text);
          return true;
        }
        if (remoteRunMatch[2] === '/wait' && m === 'GET') {
          // long-poll for agents (remote_exec / remote_logs): returns when the run ends or after ?timeout= seconds
          const rawTimeout = url.searchParams.get('timeout');
          const timeoutMs = Math.min(Math.max(rawTimeout === null ? 25 : Number(rawTimeout) || 0, 0), 50) * 1000;
          const bytes = Math.min(Math.max(Number(url.searchParams.get('bytes')) || 12000, 1024), 200_000);
          if (deps.runners && timeoutMs) await deps.runners.waitRun(row.id, timeoutMs);
          const fresh = store.remoteRunById(uid, row.id) ?? row;
          return json(res, 200, { run: remoteRunView(fresh), output: plainText((await readRunTail(fresh, bytes * 2)).toString('utf8')).slice(-bytes) }), true;
        }
        if (remoteRunMatch[2] === '/signal' && m === 'POST') {
          const b = await readJson(req);
          const signal = typeof b.signal === 'string' && /^(INT|TERM|KILL)$/.test(b.signal) ? b.signal : 'INT';
          const live = deps.runners?.streamByRun(row.id);
          if (!live?.running) throw new HttpError(409, '실행 중이 아닙니다');
          try { await deps.runners!.control(row.target_id, live.streamId, 'signal', { signal }); } catch (error) { throw new HttpError(409, error instanceof Error ? error.message : 'signal failed'); }
          return json(res, 200, { ok: true }), true;
        }
      }
      // ---- sharing (2026-10-11): the owner lets other accounts use the PC — GET / POST {username} / DELETE :userId ----
      const shareMatch = rest.match(/^\/targets\/(\d+)\/shares(?:\/(\d+))?$/);
      if (shareMatch) {
        const id = Number(shareMatch[1]);
        if (!store.target(uid, id)) throw store.targetAccess(uid, id) ? new HttpError(403, '공유는 이 PC의 소유자만 관리합니다') : new HttpError(404, 'Target not found');
        if (session.sid.startsWith('runtime:')) throw new HttpError(403, 'sharing is managed by the user');
        if (!shareMatch[2] && m === 'GET') return json(res, 200, { shares: store.targetShares(uid, id) }), true;
        if (!shareMatch[2] && m === 'POST') {
          const b = await readJson(req);
          try { store.shareTarget(uid, id, str(b.username, 'username', 64).trim().toLowerCase()); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'share failed'); }
          console.log(`[runner] target #${id} shared by user #${uid} with ${String(b.username).slice(0, 64)}`);
          return json(res, 200, { shares: store.targetShares(uid, id) }), true;
        }
        // their open screens and terminals close within 5 s (the sockets re-check access)
        if (shareMatch[2] && m === 'DELETE') { store.unshareTarget(uid, id, Number(shareMatch[2])); return json(res, 200, { shares: store.targetShares(uid, id) }), true; }
      }
      const targetMatch = rest.match(/^\/targets\/(\d+)(\/pair\/refresh|\/ping|\/refresh-caps|\/consent|\/update)?$/);
      if (targetMatch) {
        const id = Number(targetMatch[1]);
        const access = store.targetAccess(uid, id);
        if (!access) throw new HttpError(404, 'Target not found');
        // a guest's delete leaves the share: the PC drops off their list, the PC and its runner stay with the owner
        // (their open screens and terminals close within 5 s, like the owner's unshare)
        if (access.shared_by && !targetMatch[2] && m === 'DELETE') {
          if (session.sid.startsWith('runtime:')) throw new HttpError(403, 'sharing is managed by the user');
          store.unshareTarget(access.user_id, id, uid);
          console.log(`[runner] target #${id} share left by user #${uid}`);
          return json(res, 200, { ok: true, left: true }), true;
        }
        // pairing, consent, policy, name and deleting stay with the owner
        if (access.shared_by && targetMatch[2] !== '/ping' && targetMatch[2] !== '/refresh-caps') throw new HttpError(403, `이 PC는 ${access.shared_by} 님이 공유한 PC입니다 — 설정은 소유자만 바꿀 수 있습니다`);
        if (targetMatch[2] === '/ping' && m === 'POST') {
          const t0 = Date.now();
          try { const result = await deps.runners!.call(id, 'runner.ping', {}, 10_000); return json(res, 200, { ok: true, rtt_ms: Date.now() - t0, result }), true; }
          catch (error) { return json(res, 200, { ok: false, error: error instanceof Error ? error.message : 'ping failed' }), true; }
        }
        // screen / control on that PC, changed while it runs (runner ≥ 0.13.4: config.consent) — the workbench or an agent
        if (targetMatch[2] === '/consent' && m === 'POST') {
          const b = await readJson(req);
          const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
          try {
            deps.runners!.requireFeature(id, 'consent', '화면·제어 허용 변경', '0.13.4');
            const r = await deps.runners!.call<{ screen: boolean; control: boolean }>(id, 'config.consent', { screen: flag(b.screen), control: flag(b.control) }, 15_000);
            const caps = await deps.runners!.call<Record<string, unknown>>(id, 'runner.capabilities', {}, 20_000);
            store.updateTarget(uid, id, { capabilities: caps, lastSeen: Date.now() });
            console.log(`[runner] target #${id} consent by ${session.sid.startsWith('runtime:') ? 'agent' : 'user'}: screen=${r.screen} control=${r.control}`);
            return json(res, 200, { consent: r, target: targetView(store.target(uid, id)!) }), true;
          } catch (error) { throw new HttpError(error instanceof RpcError && error.code === -32021 ? 426 : 409, error instanceof Error ? error.message : 'runner unavailable'); }
        }
        // the PC's runner to another version, from here (2026-10-27): "latest" or x.y.z
        if (targetMatch[2] === '/update' && m === 'POST') {
          const b = await readJson(req);
          const version = typeof b.version === 'string' && /^\d+\.\d+\.\d+$/.test(b.version) ? b.version : 'latest';
          try { return json(res, 200, { update: await deps.runners!.update(id, uid, version) }), true; }
          catch (error) { throw new HttpError(error instanceof RpcError && error.code === -32021 ? 426 : 409, error instanceof Error ? error.message : 'update failed'); }
        }
        if (targetMatch[2] === '/refresh-caps' && m === 'POST') {
          try {
            const caps = await deps.runners!.call<Record<string, unknown>>(id, 'runner.capabilities', {}, 20_000);
            store.updateTarget(access.user_id, id, { capabilities: caps, lastSeen: Date.now(), allowedRoots: Array.isArray(caps.allowed_roots) ? (caps.allowed_roots as unknown[]).map(String) : null });
            return json(res, 200, { target: targetView(store.targetAccess(uid, id)!) }), true;
          } catch (error) { throw new HttpError(409, error instanceof Error ? error.message : 'runner unavailable'); }
        }
        if (targetMatch[2] && m === 'POST') { const code = crypto.randomBytes(4).toString('hex').toUpperCase(); store.updateTarget(uid, id, { pairingCode: code, pairingExpires: Date.now() + 10 * 60_000 }); return json(res, 200, { pairing_code: code, expires_in: 600 }), true; }
        if (!targetMatch[2] && m === 'PATCH') { const b = await readJson(req); if (typeof b.default === 'boolean') store.setDefaultTarget(uid, id, b.default); store.updateTarget(uid, id, { name: optStr(b.name, 200), description: optStr(b.description, 600), tags: Array.isArray(b.tags) ? (b.tags as unknown[]).map(String) : undefined, policy: optStr(b.policy, 10) }); return json(res, 200, { ok: true }), true; }
        if (!targetMatch[2] && m === 'DELETE') { const runs = store.deleteTarget(uid, id); deps.runners?.remove(id, runs); return json(res, 200, { ok: true }), true; }
      }

      // ---- admin / export ----------------------------------------------------------------------
      if (rest === '/export/decisions' && m === 'GET') {
        requireAdmin(session);
        const kind = url.searchParams.get('kind') ?? 'route';
        const rows = kind === 'route' ? store.decisionExport() : store.decisionExportKind(kind);
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
        for (const r of rows) res.write(`${JSON.stringify(r)}\n`);
        return res.end(), true;
      }
      // E-05: learned tier per (domain, depth, engine) + change log; run now / pin / reset (admin)
      if (rest === '/tier-policy' && m === 'GET') {
        requireAdmin(session);
        return json(res, 200, { cells: store.tierPolicyRows(), log: store.tierPolicyLog(50), last_run: Number(store.kvGet('tier_policy_at') ?? 0) || null, table: TIER_TABLE, downgrade: downgradeEnabled(store) }), true;
      }
      if (rest === '/tier-policy/settings' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        if (typeof b.downgrade === 'boolean') { store.kvSet('tier_policy_downgrade', b.downgrade ? 'on' : 'off'); console.log(`[aidev] tier policy downgrades ${b.downgrade ? 'on' : 'off'} (${session.user.username})`); }
        return json(res, 200, { downgrade: downgradeEnabled(store) }), true;
      }
      if (rest === '/tier-policy/run' && m === 'POST') { requireAdmin(session); const tiers = runTierPolicy(store, { actor: session.user.username }); return json(res, 200, { ...tiers, weights: runEngineWeights(store, { actor: session.user.username }) }), true; }
      if (rest === '/tier-policy' && m === 'PUT') {
        requireAdmin(session);
        const b = await readJson(req);
        const cell = { domain: str(b.domain, 'domain', 60), depth: num(b.depth, 'depth'), engine: str(b.engine, 'engine', 10) };
        try { return json(res, 200, { cell: setTierPolicy(store, cell, b.level === null || b.level === undefined ? null : num(b.level, 'level'), b.pinned === true, session.user.username) }), true; }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid'); }
      }
      if (rest === '/stats' && m === 'GET') { requireAdmin(session); return json(res, 200, { decisions_24h: store.decisionStats(86400_000), laya: laya.status }), true; }
      return json(res, 404, { error: 'Not found' }), true;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      return json(res, status, { error: error instanceof Error ? error.message : 'Request failed' }), true;
    }
  }
  return { handle, engineAvailability, knowledgeRefresher };
}
