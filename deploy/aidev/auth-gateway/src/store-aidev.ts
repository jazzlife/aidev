import type Database from 'better-sqlite3';
import { EFFORT_ORDER, MODEL_CATALOG, UNMEASURED_LEVEL, effortRank, estimateScores, policyLadder, stepKey, cleanLadder, cleanOrder, type CatalogModel, type ProviderPolicy, type StepScores } from './provider-policy.js';

/**
 * Routing / learning / remote-target tables (IMPLEMENTATION-PLAN §3.2). Everything that is
 * not account identity lives here. Only the gateway process writes; runtimes and runners
 * go through the gateway API. Migrations are idempotent: re-running on an existing DB is a no-op.
 */
export type Engine = 'claude' | 'codex' | 'gemini' | 'opencode';
/**
 * Every engine routing knows, in the order used when nothing else decides. 2026-12-06: Gemini (the Antigravity CLI,
 * a Google subscription sign-in) takes OpenCode's place in the apps; OpenCode stays here, off unless an administrator names it.
 */
export const ENGINES: Engine[] = ['claude', 'codex', 'gemini', 'opencode'];
/** The engines an account routes to when nothing else is set (a new account, an empty column). */
export const DEFAULT_ENGINES: Engine[] = ['claude', 'codex', 'gemini'];
export const TASK_KINDS = ['bulk_read', 'implement', 'debug', 'refactor', 'design', 'ops', 'explain'] as const;
export type TaskKind = typeof TASK_KINDS[number];

export type AgentRow = { id: number; name: string; domain: string; description: string; hint: string | null; verified: number; prompt: string; tools: string | null; model: string | null; max_turns: number | null; owner_id: number | null; source: string; active: number; uses: number; created_at: number; updated_at: number; version: number; skills: string | null; mcp_servers: string | null; min_tier: number | null };
export type AgentVersionRow = { id: number; agent_id: number; version: number; prompt: string; tools: string | null; model: string | null; skills: string | null; mcp_servers: string | null; changelog: string | null; created_at: number };
/** Default life of a sourced knowledge item before it is re-checked against its source (§3.8). */
export const KNOWLEDGE_TTL_MS = 90 * 86400_000;
export type KnowledgeRow = { id: number; agent_id: number; title: string; body: string; source_url: string | null; source_date: string | null; status: string; superseded_by: number | null; expires_at: number | null; owner_id: number | null; created_at: number; updated_at: number; checked_at: number | null; check_fails: number; check_note: string | null; replaces: number | null };
/** Reasoning-effort levels each engine accepts, weakest first (the runtime model catalogs; Claude's
 * 'ultracode' is a session mode, not a level). The user's ceiling is one of these. */
export const EFFORT_LADDER: Record<Engine, string[]> = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  // Gemini's thinking levels (agy's `<model>-<level>` ids)
  gemini: ['low', 'medium', 'high', 'xhigh'],
  // OpenCode's variants differ per model (GLM: low, high, max): every level a model of its may offer
  opencode: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] };
export const DEFAULT_EFFORT_CAP: Record<Engine, string> = { claude: 'xhigh', codex: 'xhigh', gemini: 'xhigh', opencode: 'xhigh' };
/**
 * The models each engine's tier ladder runs on, weakest first — the same names as TIER_TABLE in
 * routing.ts (D0..D4; sonnet serves D1 and D2). A model floor (account or chat) is one of these:
 * routing never runs below it, whatever depth Laya scored (2026-10-07 — "high-level work landed on sonnet").
 */
export const MODEL_LADDER: Record<Engine, string[]> = { claude: ['haiku', 'sonnet', 'opus', 'best'], codex: ['luna', 'terra', 'sol', 'astra'],
  // Gemini and OpenCode have no fixed ladder: their models are the account's own (store.catalog), checked when a floor is set
  gemini: [], opencode: [] };
/**
 * Codex routes on its model families (2026-12-13, docs/aidev/AGENT-AUTO-UPDATE.md): luna, terra, sol, astra each run
 * the newest model of that family the runtime's Codex CLI lists (the runtime's resolveCodexModel), as Claude's 'best'
 * runs the newest Fable — so a new release is used the moment the CLI offers it. A concrete Codex name (gpt-6-astra,
 * gpt-6.3-astra) stands for its family wherever a rung is compared or stored; any other name is unchanged.
 */
export const codexFamily = (model: string) => /^gpt-[\d.]+-(luna|terra|sol|astra)$/.exec(model)?.[1] ?? model;
/**
 * A concrete Claude model's alias (claude-opus-5-5 → opus, claude-fable-5-2 → best, the ladder's name for Fable): a
 * version the user picked (2026-12-13) ranks, and meets floors, as its alias. Any other name is returned unchanged.
 */
export const claudeAlias = (model: string) => { const family = /^claude-(haiku|sonnet|opus|fable)-\d/.exec(model)?.[1]; return family ? (family === 'fable' ? 'best' : family) : model; };
/**
 * A versioned agy model's family (gemini-4-hydrogen → gemini-hydrogen, claude-opus-5-5 → claude-opus; the runtime's
 * gemini-models.provider geminiFamily): Gemini settings and routing follow each family's newest version (2026-12-13).
 * Any other name is returned unchanged.
 */
export const geminiFamily = (model: string) => {
  const gemini = /^gemini-\d+(?:\.\d+)*-([a-z][a-z-]*)$/.exec(model);
  if (gemini) return `gemini-${gemini[1]}`;
  const claude = /^claude-([a-z]+)-\d+(?:-\d+)*$/.exec(model);
  return claude ? `claude-${claude[1]}` : model;
};
/** The ladder rung a model name is on its engine (codexFamily for Codex, claudeAlias for Claude, geminiFamily for Gemini). */
export const ladderName = (engine: Engine, model: string) => (engine === 'codex' ? codexFamily(model) : engine === 'claude' ? claudeAlias(model) : engine === 'gemini' ? geminiFamily(model) : model);
/** Whether a stored model name can be one of the engine's (an engine without a fixed ladder: any name). */
const onLadder = (engine: Engine, model: unknown): model is string => typeof model === 'string' && model.length > 0 && model.length <= 100 && (!MODEL_LADDER[engine].length || MODEL_LADDER[engine].includes(ladderName(engine, model)));
const cleanFloor = (floor: Partial<Record<Engine, string>>) => Object.fromEntries(ENGINES.filter((e) => onLadder(e, floor[e])).map((e) => [e, ladderName(e, floor[e]!)])) as Partial<Record<Engine, string>>;
/** Keeps only engines with a level on their ladder (quietly: stored data). */
const cleanCap = (cap: Partial<Record<Engine, string>>) => Object.fromEntries(ENGINES.filter((e) => typeof cap[e] === 'string' && EFFORT_LADDER[e].includes(cap[e]!)).map((e) => [e, cap[e]!])) as Partial<Record<Engine, string>>;
/** Same, but a wrong level is an error (user input). */
const validCap = (cap: Partial<Record<Engine, string>>) => {
  for (const e of ENGINES) if (cap[e] !== undefined && cap[e] !== null && !EFFORT_LADDER[e].includes(cap[e]!)) throw new Error(`${e} effort must be one of ${EFFORT_LADDER[e].join('|')}`);
  return cleanCap(cap);
};
/** Scores the split runs on (PROVIDER-ENGINE-PLAN §2.1): Artificial Analysis indexes, Coding by default. */
export const SCORE_INDEXES = ['coding', 'intelligence', 'agentic'] as const;
export type ScoreIndex = typeof SCORE_INDEXES[number];
export type ModelScoreRow = { engine: string; model: string; effort: string; aa_ref: string | null; coding: number | null; intelligence: number | null; agentic: number | null; source: string; index_version: string | null; fetched_at: number | null; updated_at: number | null };
export type TierPolicyRow = { domain: string; depth: number; engine: string; model: string | null; effort: string | null; success_n: number; fail_n: number; avg_ms: number | null; level: number | null; pinned: number; updated_at: number | null };
export type LessonRow = { id: number; agent_id: number; engine: string | null; trigger: string; rule: string; evidence_run_id: number | null; status: string; hits: number; owner_id: number | null; promoted_to_prompt: number; fails: number; verified_by: string | null; promoted_version: number | null; created_at: number };
export type CreateQueueRow = { id: number; user_id: number; name: string; domain: string; description: string; technologies: string; count: number; commands: string; status: string; created_at: number; updated_at: number };
export type RunRow = { id: number; user_id: number; session_id: string | null; decision_id: number | null; agent_id: number | null; agent_version: number | null; engine: string | null; model: string | null; effort: string | null; depth: number | null; task_kind: string | null; risk: number | null; target_id: number | null; started_at: number; finished_at: number | null; exit_code: number | null; tool_errors: number; user_feedback: string | null; reverted: number; reasked: number; test_result: string | null; cost_tokens: number | null; escalated_from_run: number | null; outcome: string | null; next_action: string | null; verification: string | null; usage_limit_resets_at: number | null; model_version?: string | null;
  /** orchestration: the conductor's run this sub-task ran under (null for every chat run) */ parent_run_id?: number | null };
export type RemoteRunRow = { id: number; run_id: number | null; target_id: number; user_id: number; kind: string; cmd: string | null; cwd: string | null; risk: number | null; approved_by: string | null; started_at: number; finished_at: number | null; exit_code: number | null; artifacts: string | null; target_name?: string | null };
export type TargetRow = { id: number; user_id: number; name: string; platform: string | null; arch: string | null; tags: string | null; description: string; token_hash: string | null; pairing_code: string | null; pairing_expires: number | null; policy: string; allowed_roots: string | null; capabilities: string | null; status: string; last_seen: number | null; created_at: number; /** the account's default PC for remote work (F-08) */ is_default: number;
  /** set when the PC is another account's, shared with this one: the owner's username (targetAccess / targets) */ shared_by?: string | null };

const agentName = /^[a-z0-9][a-z0-9-]{1,40}$/;
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** Remote run policies: full = agents never wait for approval (recorded, notified, stoppable); auto = ask for risky;
 *  ask = only read/build/test run without asking; deny = agents cannot run anything. */
export const POLICIES = ['full', 'auto', 'ask', 'deny'];

function addColumn(db: Database.Database, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function migrateAidev(db: Database.Database) {
  addColumn(db, 'accounts', 'engines', "TEXT NOT NULL DEFAULT 'claude,codex'");
  addColumn(db, 'accounts', 'default_engine', 'TEXT');
  addColumn(db, 'accounts', 'role', "TEXT NOT NULL DEFAULT 'user'");
  addColumn(db, 'accounts', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');   // 2026-10-12: new / reset by the administrator
  addColumn(db, 'decision_log', 'kind', "TEXT NOT NULL DEFAULT 'route'");
  addColumn(db, 'decision_log', 'fallback', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'decision_log', 'answer', 'TEXT');
  addColumn(db, 'decision_log', 'final_engine', 'TEXT');
  addColumn(db, 'decision_log', 'final_model', 'TEXT');
  addColumn(db, 'decision_log', 'final_target', 'TEXT');
  addColumn(db, 'decision_log', 'state', 'TEXT');
  addColumn(db, 'agents', 'version', 'INTEGER NOT NULL DEFAULT 1');
  addColumn(db, 'agents', 'skills', 'TEXT');
  addColumn(db, 'agents', 'mcp_servers', 'TEXT');
  addColumn(db, 'agents', 'hint', 'TEXT');   // short routing label Laya reads (4-7 English words)
  addColumn(db, 'agents', 'verified', 'INTEGER NOT NULL DEFAULT 0');   // generated agents: self-check passed
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, prompt TEXT NOT NULL, tools TEXT, model TEXT, skills TEXT, mcp_servers TEXT,
      changelog TEXT, created_at INTEGER NOT NULL, UNIQUE(agent_id, version));
    CREATE TABLE IF NOT EXISTS knowledge (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      title TEXT NOT NULL, body TEXT NOT NULL, source_url TEXT, source_date TEXT,
      status TEXT NOT NULL DEFAULT 'unverified', superseded_by INTEGER, expires_at INTEGER,
      owner_id INTEGER REFERENCES accounts(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS knowledge_agent ON knowledge(agent_id, status);
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(title, body, content='knowledge', content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge BEGIN
      INSERT INTO knowledge_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END;
    CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge BEGIN
      INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body); END;
    CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE OF title, body ON knowledge BEGIN
      INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
      INSERT INTO knowledge_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END;
    CREATE TABLE IF NOT EXISTS lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      engine TEXT, trigger TEXT NOT NULL, rule TEXT NOT NULL, evidence_run_id INTEGER,
      status TEXT NOT NULL DEFAULT 'candidate', hits INTEGER NOT NULL DEFAULT 0,
      owner_id INTEGER REFERENCES accounts(id), promoted_to_prompt INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS lessons_agent ON lessons(agent_id, status);
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES accounts(id), session_id TEXT,
      decision_id INTEGER REFERENCES decision_log(id), agent_id INTEGER, agent_version INTEGER,
      engine TEXT, model TEXT, effort TEXT, depth REAL, task_kind TEXT, risk REAL, target_id INTEGER,
      started_at INTEGER NOT NULL, finished_at INTEGER, exit_code INTEGER, tool_errors INTEGER NOT NULL DEFAULT 0,
      user_feedback TEXT, reverted INTEGER NOT NULL DEFAULT 0, reasked INTEGER NOT NULL DEFAULT 0, test_result TEXT,
      cost_tokens INTEGER, escalated_from_run INTEGER, outcome TEXT);
    CREATE INDEX IF NOT EXISTS runs_user ON runs(user_id, started_at);
    CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_id, outcome);
    -- a chat's runs: every route of a chat reads its last one (lastRunForSession)
    CREATE INDEX IF NOT EXISTS runs_session ON runs(user_id, session_id);
    CREATE TABLE IF NOT EXISTS agent_examples (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      text TEXT NOT NULL, lang TEXT, source TEXT NOT NULL DEFAULT 'seed', task_kind TEXT, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS agent_examples_agent ON agent_examples(agent_id);
    CREATE UNIQUE INDEX IF NOT EXISTS agent_examples_unique ON agent_examples(agent_id, text);
    CREATE TABLE IF NOT EXISTS engine_status (
      user_id INTEGER NOT NULL, engine TEXT NOT NULL, authenticated INTEGER NOT NULL, checked_at INTEGER NOT NULL,
      last_error TEXT, PRIMARY KEY(user_id, engine));
    CREATE TABLE IF NOT EXISTS engine_weights (task_kind TEXT NOT NULL, engine TEXT NOT NULL, weight REAL NOT NULL, PRIMARY KEY(task_kind, engine));
    CREATE TABLE IF NOT EXISTS tier_policy (
      domain TEXT NOT NULL, depth INTEGER NOT NULL, engine TEXT NOT NULL, model TEXT, effort TEXT,
      success_n INTEGER NOT NULL DEFAULT 0, fail_n INTEGER NOT NULL DEFAULT 0, avg_ms INTEGER, PRIMARY KEY(domain, depth, engine));
    CREATE TABLE IF NOT EXISTS targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES accounts(id), name TEXT NOT NULL,
      platform TEXT, arch TEXT, tags TEXT, description TEXT NOT NULL DEFAULT '', token_hash TEXT,
      pairing_code TEXT, pairing_expires INTEGER, policy TEXT NOT NULL DEFAULT 'full', allowed_roots TEXT,
      capabilities TEXT, status TEXT NOT NULL DEFAULT 'offline', last_seen INTEGER, created_at INTEGER NOT NULL,
      UNIQUE(user_id, name));
    CREATE TABLE IF NOT EXISTS judge_cache (
      user_id INTEGER NOT NULL, text_norm TEXT NOT NULL, catalog_sig TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, text_norm, catalog_sig));
    CREATE TABLE IF NOT EXISTS session_settings (
      user_id INTEGER NOT NULL, session_id TEXT NOT NULL, effort_cap TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, session_id));
    CREATE TABLE IF NOT EXISTS remote_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER, target_id INTEGER NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL, kind TEXT NOT NULL, cmd TEXT, cwd TEXT, risk REAL, approved_by TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, exit_code INTEGER, artifacts TEXT);
    CREATE INDEX IF NOT EXISTS remote_runs_target ON remote_runs(target_id, started_at);
  `);
  addColumn(db, 'agent_examples', 'task_kind', 'TEXT');
  addColumn(db, 'session_settings', 'target_id', 'INTEGER');   // F-08: the PC this chat's remote work goes to (router chip)
  addColumn(db, 'targets', 'is_default', 'INTEGER NOT NULL DEFAULT 0');   // F-08: the account's default PC
  addColumn(db, 'agents', 'min_tier', 'INTEGER');   // lowest depth this specialist runs at (§3.4 floors); null = no floor   // label for the task-kind lexical prior (databases created before the column)
  // Web push (mobile PWA) and the Claude subscription-login reminders that use it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE, keys TEXT NOT NULL, user_agent TEXT, created_at INTEGER NOT NULL, last_ok INTEGER, failures INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id);
    -- a PC shared with other accounts (2026-10-11): they watch, run and control it as the owner does; only the owner
    -- manages it (pairing, policy, consent, sharing). Access stops with the owner's account (accounts.active).
    CREATE TABLE IF NOT EXISTS target_shares (
      target_id INTEGER NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, PRIMARY KEY(target_id, user_id));
    CREATE INDEX IF NOT EXISTS target_shares_user ON target_shares(user_id);
    -- a deleted PC's token (runner 0.20.0+): its runner, away when the PC was deleted, learns at its next connect that
    -- it is to remove itself from the PC
    CREATE TABLE IF NOT EXISTS removed_runner_tokens (token_hash TEXT PRIMARY KEY, removed_at INTEGER NOT NULL);
  `);
  // 2026-10-01 (user decision): agents get full permissions — every PC registered so far moves to policy
  // `full` once; new PCs start there (the user can still pick ask / auto / deny per PC).
  if (!db.prepare("SELECT 1 FROM app_kv WHERE k='targets.policy-full'").get()) {
    db.transaction(() => {
      db.prepare("UPDATE targets SET policy='full' WHERE policy IN ('ask','auto')").run();
      db.prepare("INSERT INTO app_kv(k,v) VALUES('targets.policy-full', ?)").run(String(Date.now()));
    })();
  }
  // 2026-12-06 (user decision): Gemini takes OpenCode's place — every account gets Gemini once and loses OpenCode,
  // which the apps no longer show (a route to it could not be followed there). Gemini is routed to only after the user
  // signs in (the engine probe); an administrator can still change either per account (manage-users `engines`).
  if (!db.prepare("SELECT 1 FROM app_kv WHERE k='engines.gemini-on'").get()) {
    const update = db.prepare('UPDATE accounts SET engines=? WHERE id=?');
    db.transaction(() => {
      for (const row of db.prepare('SELECT id, engines FROM accounts').all() as Array<{ id: number; engines: string }>) {
        const kept = row.engines.split(',').map((s) => s.trim()).filter((s) => s && s !== 'opencode' && s !== 'gemini');
        update.run([...kept, 'gemini'].join(','), row.id);
      }
      db.prepare("UPDATE accounts SET default_engine=NULL WHERE default_engine='opencode'").run();
      db.prepare("INSERT INTO app_kv(k,v) VALUES('engines.gemini-on', ?)").run(String(Date.now()));
    })();
  }
  // Lesson verification loop (§3.8 / E-02): which lessons each routed command carried, and how
  // the runs that carried them ended.
  addColumn(db, 'runs', 'next_action', 'TEXT');   // E-03: what the gateway proposed after this run failed (JSON)
  addColumn(db, 'lessons', 'fails', 'INTEGER NOT NULL DEFAULT 0');          // failed runs that carried the lesson
  addColumn(db, 'lessons', 'verified_by', 'TEXT');                          // 'auto' (a trial run succeeded) | 'user'
  addColumn(db, 'lessons', 'promoted_version', 'INTEGER');                  // agent version the rule was merged into
  db.exec(`CREATE TABLE IF NOT EXISTS decision_lessons (
    decision_id INTEGER NOT NULL, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE, trial INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(decision_id, lesson_id));`);
  addColumn(db, 'accounts', 'claude_token_expires_at', 'INTEGER');   // reported by the runtime after an in-app login
  addColumn(db, 'accounts', 'claude_auth_failure_at', 'INTEGER');    // reported by the runtime when a turn is refused
  addColumn(db, 'accounts', 'claude_notice', 'TEXT');
  addColumn(db, 'accounts', 'effort_cap', 'TEXT');
  // Model floor (2026-10-07): the weakest model routing may pick per engine — account default and per chat.
  addColumn(db, 'accounts', 'model_floor', 'TEXT');
  addColumn(db, 'session_settings', 'model_floor', 'TEXT');
  // Engine priority (2026-10-09): the order engines are used in when more than one is usable (JSON array; null =
  // the learned task-kind weights). A chat may pin one engine; without a pin, routing follows the priority and
  // asks the apps to move a chat back to a higher engine once that engine is usable again.
  addColumn(db, 'accounts', 'engine_priority', 'TEXT');
  addColumn(db, 'session_settings', 'pinned_engine', 'TEXT');
  // Provider policy (2026-10-13, PROVIDER-ENGINE-PLAN §3.1): per engine the model ceiling, the effort floor, the model
  // ladder (set = the split decides, unset = the tier table), the verification order and the score index — JSON
  // keyed by engine. The work order is engine_priority, the model floor model_floor, the effort ceiling effort_cap.
  addColumn(db, 'accounts', 'model_ceiling', 'TEXT');
  addColumn(db, 'accounts', 'effort_floor', 'TEXT');
  addColumn(db, 'accounts', 'model_ladder', 'TEXT');
  addColumn(db, 'accounts', 'verify_priority', 'TEXT');
  addColumn(db, 'accounts', 'score_index', 'TEXT');
  // Intelligence scores of (model, effort) combinations: Artificial Analysis (aa_ref = its model id or slug, synced
  // daily) or an administrator's value (source 'admin', never overwritten by the sync).
  db.exec(`CREATE TABLE IF NOT EXISTS model_scores (engine TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '', aa_ref TEXT,
    coding REAL, intelligence REAL, agentic REAL, source TEXT NOT NULL DEFAULT 'aa', index_version TEXT, fetched_at INTEGER, updated_at INTEGER,
    PRIMARY KEY (engine, model, effort));`);
  // Independent verification of a finished run (worker ≠ verifier): the verifier's verdict (JSON).
  addColumn(db, 'runs', 'verification', 'TEXT');
  // 2026-12-13 (AGENT-AUTO-UPDATE.md): Codex rungs became its model families (codexFamily). Stored Codex names move to
  // their family once — a floor, ceiling or ladder set on gpt-5.6-sol now follows the newest Sol — in the account and
  // chat settings, the learned tier overrides, the score mappings (an administrator re-maps aa_ref to the new model)
  // and agent pins. Run history keeps the names it ran with.
  if (!db.prepare("SELECT 1 FROM app_kv WHERE k='codex.family-names'").get()) {
    const remap = (text: string | null) => {
      if (!text) return text;
      let saved: Record<string, unknown>;
      try { saved = JSON.parse(text) as Record<string, unknown>; } catch { return text; }
      const value = saved.codex;
      if (typeof value === 'string') saved.codex = codexFamily(value);
      else if (Array.isArray(value)) saved.codex = [...new Set(value.map((m) => (typeof m === 'string' ? codexFamily(m) : m)))];
      else return text;
      return JSON.stringify(saved);
    };
    db.transaction(() => {
      for (const column of ['model_floor', 'model_ceiling', 'model_ladder']) {
        const update = db.prepare(`UPDATE accounts SET ${column}=? WHERE id=?`);
        for (const row of db.prepare(`SELECT id, ${column} AS v FROM accounts WHERE ${column} IS NOT NULL`).all() as Array<{ id: number; v: string }>) update.run(remap(row.v), row.id);
      }
      const chat = db.prepare('UPDATE session_settings SET model_floor=? WHERE user_id=? AND session_id=?');
      for (const row of db.prepare('SELECT user_id, session_id, model_floor AS v FROM session_settings WHERE model_floor IS NOT NULL').all() as Array<{ user_id: number; session_id: string; v: string }>) chat.run(remap(row.v), row.user_id, row.session_id);
      const tier = db.prepare("UPDATE tier_policy SET model=? WHERE domain=? AND depth=? AND engine='codex'");
      for (const row of db.prepare("SELECT domain, depth, model FROM tier_policy WHERE engine='codex' AND model IS NOT NULL").all() as Array<{ domain: string; depth: number; model: string }>) tier.run(codexFamily(row.model), row.domain, row.depth);
      // two old models of one family (gpt-5.6-sol, gpt-6-sol): the first keeps the family's row, the rest go
      const score = db.prepare("UPDATE OR IGNORE model_scores SET model=? WHERE engine='codex' AND model=? AND effort=?");
      const scoreRows = db.prepare("SELECT model, effort FROM model_scores WHERE engine='codex'").all() as Array<{ model: string; effort: string }>;
      for (const row of scoreRows) if (codexFamily(row.model) !== row.model) score.run(codexFamily(row.model), row.model, row.effort);
      for (const row of scoreRows) if (codexFamily(row.model) !== row.model) db.prepare("DELETE FROM model_scores WHERE engine='codex' AND model=? AND effort=?").run(row.model, row.effort);
      const pin = db.prepare('UPDATE agents SET model=? WHERE id=?');
      for (const row of db.prepare("SELECT id, model FROM agents WHERE model LIKE 'gpt-%'").all() as Array<{ id: number; model: string }>) if (codexFamily(row.model) !== row.model) pin.run(codexFamily(row.model), row.id);
      db.prepare("INSERT INTO app_kv(k,v) VALUES('codex.family-names', ?)").run(String(Date.now()));
    })();
  }
  // A run the engine refused on a usage limit (2026-10-09): when the window resets (epoch ms; 0 = unknown).
  // Such a run is a temporary refusal, not an engine failure — routing skips the engine only until then.
  addColumn(db, 'runs', 'usage_limit_resets_at', 'INTEGER');                  // per-engine effort ceiling chosen by the user (JSON), see routing EFFORT_LADDER                // last reminder sent ("<expiresAt>:<days>" or "fail:<at>")
  // Knowledge refresh (§3.8 / E-04): last check, consecutive unreachable checks, the check's note,
  // and — for a replacement Laya was not sure about — the item a 'proposed' row would replace.
  addColumn(db, 'knowledge', 'checked_at', 'INTEGER');
  addColumn(db, 'knowledge', 'check_fails', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'knowledge', 'check_note', 'TEXT');
  addColumn(db, 'knowledge', 'replaces', 'INTEGER');
  // Tier policy learning (§3.8 / E-05): the cell's effective tier level (null = the table's depth),
  // an administrator pin, when it last changed (stats count from then), and the change log.
  addColumn(db, 'tier_policy', 'level', 'INTEGER');
  addColumn(db, 'tier_policy', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'tier_policy', 'updated_at', 'INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS tier_policy_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, domain TEXT NOT NULL, depth INTEGER NOT NULL, engine TEXT NOT NULL,
    from_level INTEGER, to_level INTEGER, from_model TEXT, to_model TEXT, success_n INTEGER, fail_n INTEGER, reason TEXT NOT NULL, actor TEXT NOT NULL);`);
  // engine_weights seed: bulk reading/analysis prefers Codex, everything else neutral (§0 decisions)
  // (per engine and kind, so an engine added later — OpenCode, Gemini — gets its neutral rows on existing databases too)
  const seedWeight = db.prepare('INSERT OR IGNORE INTO engine_weights(task_kind, engine, weight) VALUES(?,?,?)');
  db.transaction(() => {
    for (const kind of TASK_KINDS) for (const engine of ENGINES) seedWeight.run(kind, engine, kind === 'bulk_read' ? (engine === 'codex' ? 0.7 : engine === 'claude' ? 0.3 : 0.5) : 0.5);
  })();
  // OpenCode's models (stage G3): what each account's sign-ins reach (the runtime's `opencode models`, refreshed with
  // the engine probe) and — global, set by an administrator — the difficulty a model carries (null: unmeasured).
  db.exec(`CREATE TABLE IF NOT EXISTS user_engine_models (user_id INTEGER NOT NULL, engine TEXT NOT NULL, models TEXT NOT NULL, default_model TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY(user_id, engine));
    CREATE TABLE IF NOT EXISTS engine_models (engine TEXT NOT NULL, model TEXT NOT NULL, level INTEGER, updated_at INTEGER, PRIMARY KEY(engine, model));`);
  // 2026-12-13: Gemini settings follow each model family's newest version (geminiFamily). Stored Gemini models move to
  // their family once — a floor or ladder set on gemini-4-hydrogen now follows the newest Gemini Hydrogen — in the
  // account and chat settings, the measured levels, the score mappings and agent pins. Run history keeps its names.
  if (!db.prepare("SELECT 1 FROM app_kv WHERE k='gemini.family-names'").get()) {
    const remap = (text: string | null) => {
      if (!text) return text;
      let saved: Record<string, unknown>;
      try { saved = JSON.parse(text) as Record<string, unknown>; } catch { return text; }
      const value = saved.gemini;
      if (typeof value === 'string') saved.gemini = geminiFamily(value);
      else if (Array.isArray(value)) saved.gemini = [...new Set(value.map((m) => (typeof m === 'string' ? geminiFamily(m) : m)))];
      else return text;
      return JSON.stringify(saved);
    };
    db.transaction(() => {
      for (const column of ['model_floor', 'model_ceiling', 'model_ladder']) {
        const update = db.prepare(`UPDATE accounts SET ${column}=? WHERE id=?`);
        for (const row of db.prepare(`SELECT id, ${column} AS v FROM accounts WHERE ${column} IS NOT NULL`).all() as Array<{ id: number; v: string }>) update.run(remap(row.v), row.id);
      }
      const chat = db.prepare('UPDATE session_settings SET model_floor=? WHERE user_id=? AND session_id=?');
      for (const row of db.prepare('SELECT user_id, session_id, model_floor AS v FROM session_settings WHERE model_floor IS NOT NULL').all() as Array<{ user_id: number; session_id: string; v: string }>) chat.run(remap(row.v), row.user_id, row.session_id);
      // two versions of one family: the first keeps the family's row, the rest go
      for (const table of ['engine_models', 'model_scores']) {
        const keys = table === 'model_scores' ? 'model, effort' : 'model';
        const rows = db.prepare(`SELECT ${keys} FROM ${table} WHERE engine='gemini'`).all() as Array<{ model: string; effort?: string }>;
        for (const row of rows) {
          if (geminiFamily(row.model) === row.model) continue;
          const where = table === 'model_scores' ? 'AND effort=?' : '';
          const args = table === 'model_scores' ? [row.effort] : [];
          db.prepare(`UPDATE OR IGNORE ${table} SET model=? WHERE engine='gemini' AND model=? ${where}`).run(geminiFamily(row.model), row.model, ...args);
          db.prepare(`DELETE FROM ${table} WHERE engine='gemini' AND model=? ${where}`).run(row.model, ...args);
        }
      }
      const pin = db.prepare('UPDATE agents SET model=? WHERE id=?');
      for (const row of db.prepare("SELECT id, model FROM agents WHERE model LIKE 'gemini-%'").all() as Array<{ id: number; model: string }>) if (geminiFamily(row.model) !== row.model) pin.run(geminiFamily(row.model), row.id);
      db.prepare("INSERT INTO app_kv(k,v) VALUES('gemini.family-names', ?)").run(String(Date.now()));
    })();
  }
  // Orchestration (docs/aidev/ORCHESTRATION-PLAN.md §11, additions only): a sub-task's run names its conductor's run, a
  // route decision made as an orchestration turn says so, and a chat started with the toggle on has its own row (never in
  // session_settings: that table's clean-up deletes a row once its own four columns are empty).
  addColumn(db, 'runs', 'parent_run_id', 'INTEGER');
  // the concrete model the run ran (gpt-6.3-astra, claude-opus-5-5) — `model` is the routed alias or family; tier learning
  // judges a cell on its newest version's runs (tier-policy.ts, 2026-12-13)
  addColumn(db, 'runs', 'model_version', 'TEXT');
  addColumn(db, 'decision_log', 'orchestration', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS session_orchestration (user_id INTEGER NOT NULL, session_id TEXT NOT NULL, conductor TEXT, roles TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(user_id, session_id));`);
  // Engine weight learning (§3.4 / E-06): the seed/admin prior the learned weight is smoothed toward,
  // an admin pin, and the statistics behind the current weight; changes go to engine_weight_log.
  addColumn(db, 'engine_weights', 'prior', 'REAL');
  addColumn(db, 'engine_weights', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'engine_weights', 'success_n', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'engine_weights', 'fail_n', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'engine_weights', 'avg_ms', 'INTEGER');
  addColumn(db, 'engine_weights', 'updated_at', 'INTEGER');
  db.exec(`UPDATE engine_weights SET prior=weight WHERE prior IS NULL;
    CREATE TABLE IF NOT EXISTS engine_weight_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, task_kind TEXT NOT NULL, engine TEXT NOT NULL,
      from_weight REAL, to_weight REAL, success_n INTEGER, fail_n INTEGER, reason TEXT NOT NULL, actor TEXT NOT NULL);`);
  // D-04 create queue: domains the judge found no specialist for while the work was quick (D0–1); offered for
  // creation once the same domain has come up often enough (status queued → proposed → created | dismissed)
  db.exec(`CREATE TABLE IF NOT EXISTS create_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT NOT NULL,
    domain TEXT NOT NULL, description TEXT NOT NULL, technologies TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1, commands TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS create_queue_user ON create_queue(user_id, status);`);
  // C-06 notify.level: sessions with news the user has not looked at yet (badge level ≥ 1), one row per session
  db.exec(`CREATE TABLE IF NOT EXISTS notify_unread (user_id INTEGER NOT NULL, session_id TEXT NOT NULL, level INTEGER NOT NULL,
    code TEXT NOT NULL, title TEXT, body TEXT, at INTEGER NOT NULL, PRIMARY KEY (user_id, session_id));`);
  // 2026-10-01: `uses` counted every routing pick (verify scripts, test routes, sends held for clarify) — the
  // catalog showed frontend-react "used 29×" with no run. It now counts runs; recount once from the runs table.
  if (!db.prepare("SELECT 1 FROM app_kv WHERE k='agents.uses-from-runs'").get()) {
    db.transaction(() => {
      db.prepare('UPDATE agents SET uses=(SELECT COUNT(*) FROM runs WHERE runs.agent_id=agents.id)').run();
      db.prepare("INSERT INTO app_kv(k,v) VALUES('agents.uses-from-runs', ?)").run(String(Date.now()));
    })();
  }
}

export function aidevMethods(db: Database.Database) {
  let exampleVersion = 1;
  /** A per-engine JSON column of accounts, keeping only valid entries (quietly: stored data). */
  const readEngineJson = (userId: number, column: string, valid: (engine: Engine, value: unknown) => boolean) => {
    const row = db.prepare(`SELECT ${column} AS v FROM accounts WHERE id=?`).get(userId) as { v: string | null } | undefined;
    let saved: Record<string, unknown> = {};
    try { saved = row?.v ? JSON.parse(row.v) as Record<string, unknown> : {}; } catch { saved = {}; }
    return Object.fromEntries(ENGINES.filter((e) => saved[e] !== undefined && valid(e, saved[e])).map((e) => [e, saved[e]]));
  };
  const writeEngineJson = <T extends Record<string, unknown>>(userId: number, column: string, value: T) => {
    db.prepare(`UPDATE accounts SET ${column}=? WHERE id=?`).run(Object.keys(value).length ? JSON.stringify(value) : null, userId);
    return value;
  };
  /** Floor and ceiling must be on the ladder (the catalog when none is set), the floor not above the ceiling. */
  /** A model the user names must be one the engine has for this account. */
  const knownModel = (userId: number, engine: Engine, model: string) => {
    const known = m.catalog(userId, engine).map((c) => c.model);
    if (!known.includes(model)) throw new Error(`${engine} model must be one of ${known.slice(0, 30).join('|') || '(no models reported yet)'}`);
  };
  const checkRange = (userId: number, engine: Engine, ladder: string[] | null, floor: string | null, ceiling: string | null) => {
    const order = policyLadder({ ladder, catalog: m.catalog(userId, engine) });
    if (floor && !order.includes(floor)) throw new Error(`${engine} floor ${floor} is not on the ladder (${order.join(',')})`);
    if (ceiling && !order.includes(ceiling)) throw new Error(`${engine} ceiling ${ceiling} is not on the ladder (${order.join(',')})`);
    if (floor && ceiling && order.indexOf(floor) > order.indexOf(ceiling)) throw new Error(`${engine} floor ${floor} is above the ceiling ${ceiling}`);
  };
  const m = {
    // ---- key/value + web push ---------------------------------------------
    kvGet(k: string) { return (db.prepare('SELECT v FROM app_kv WHERE k=?').get(k) as { v: string } | undefined)?.v ?? null; },
    kvSet(k: string, v: string) { db.prepare('INSERT INTO app_kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v); },
    addPushSubscription(userId: number, endpoint: string, keys: { p256dh: string; auth: string }, userAgent: string | null) {
      db.prepare(`INSERT INTO push_subscriptions(user_id,endpoint,keys,user_agent,created_at) VALUES(?,?,?,?,?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, keys=excluded.keys, user_agent=excluded.user_agent, failures=0`).run(userId, endpoint, JSON.stringify(keys), userAgent, Date.now());
    },
    removePushSubscription(userId: number, endpoint: string) { return db.prepare('DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?').run(userId, endpoint).changes; },
    dropPushSubscription(id: number) { db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(id); },
    pushSubscriptions(userId: number) {
      return (db.prepare('SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id=?').all(userId) as Array<{ id: number; endpoint: string; keys: string }>)
        .map((row) => ({ id: row.id, endpoint: row.endpoint, keys: JSON.parse(row.keys) as { p256dh: string; auth: string } }));
    },
    markPush(id: number, ok: boolean) {
      if (ok) db.prepare('UPDATE push_subscriptions SET last_ok=?, failures=0 WHERE id=?').run(Date.now(), id);
      else db.prepare('UPDATE push_subscriptions SET failures=failures+1 WHERE id=?').run(id);
    },
    // ---- Claude subscription login state (reported by the user's runtime) ---
    setClaudeAuth(userId: number, report: { expiresAt?: number | null; failureAt?: number | null }) {
      if (report.expiresAt !== undefined) db.prepare('UPDATE accounts SET claude_token_expires_at=?, claude_auth_failure_at=NULL WHERE id=?').run(report.expiresAt, userId);
      if (report.failureAt !== undefined) db.prepare('UPDATE accounts SET claude_auth_failure_at=? WHERE id=?').run(report.failureAt, userId);
    },
    claudeAuthAccounts() {
      return db.prepare('SELECT id, username, claude_token_expires_at AS expiresAt, claude_auth_failure_at AS failureAt, claude_notice AS notice FROM accounts WHERE active=1 AND (claude_token_expires_at IS NOT NULL OR claude_auth_failure_at IS NOT NULL)')
        .all() as Array<{ id: number; username: string; expiresAt: number | null; failureAt: number | null; notice: string | null }>;
    },
    setClaudeNotice(userId: number, notice: string) { db.prepare('UPDATE accounts SET claude_notice=? WHERE id=?').run(notice, userId); },
    // ---- account engines --------------------------------------------------
    accountEngines(userId: number): { engines: Engine[]; defaultEngine: Engine | null; role: string } {
      const row = db.prepare('SELECT engines, default_engine, role FROM accounts WHERE id=?').get(userId) as { engines: string; default_engine: string | null; role: string } | undefined;
      const engines = (row?.engines ?? '').split(',').map((s) => s.trim()).filter((s): s is Engine => ENGINES.includes(s as Engine));
      // nothing usable in the column: the default — OpenCode is on only where an administrator named it
      return { engines: engines.length ? engines : DEFAULT_ENGINES, defaultEngine: (row?.default_engine as Engine | null) ?? null, role: row?.role ?? 'user' };
    },
    setAccountEngines(username: string, engines: Engine[]) {
      const list = engines.filter((e) => ENGINES.includes(e));
      if (!list.length) throw new Error(`engines must be one or more of ${ENGINES.join(',')}`);
      const r = db.prepare('UPDATE accounts SET engines=? WHERE username=?').run(list.join(','), username);
      if (!r.changes) throw new Error('User not found');
    },
    /** The user's effort ceiling per engine (routing uses it for the top tier and never goes above it). */
    effortCap(userId: number): Record<Engine, string> {
      const row = db.prepare('SELECT effort_cap FROM accounts WHERE id=?').get(userId) as { effort_cap: string | null } | undefined;
      let saved: Partial<Record<Engine, string>> = {};
      try { saved = row?.effort_cap ? JSON.parse(row.effort_cap) as Partial<Record<Engine, string>> : {}; } catch { saved = {}; }
      return Object.fromEntries(ENGINES.map((e) => [e, EFFORT_LADDER[e].includes(saved[e] ?? '') ? saved[e]! : DEFAULT_EFFORT_CAP[e]])) as Record<Engine, string>;
    },
    setEffortCap(userId: number, cap: Partial<Record<Engine, string>>) {
      const next = { ...m.effortCap(userId) };
      for (const engine of ENGINES) {
        const value = cap[engine];
        if (value === undefined) continue;
        if (!EFFORT_LADDER[engine].includes(value)) throw new Error(`${engine} effort must be one of ${EFFORT_LADDER[engine].join('|')}`);
        const floor = m.effortFloor(userId)[engine];
        if (floor && effortRank(value) < effortRank(floor)) throw new Error(`${engine} effort ceiling ${value} is below its floor ${floor}`);
        next[engine] = value;
      }
      db.prepare('UPDATE accounts SET effort_cap=? WHERE id=?').run(JSON.stringify(next), userId);
      return next;
    },
    /** Specialist-judge verdicts per exact command (30 days, invalidated when the catalog changes). */
    judgeCached(userId: number, textNorm: string, catalogSig: string) {
      const row = db.prepare('SELECT result, created_at FROM judge_cache WHERE user_id=? AND text_norm=? AND catalog_sig=?').get(userId, textNorm, catalogSig) as { result: string; created_at: number } | undefined;
      if (!row || row.created_at < Date.now() - 30 * 86_400_000) return null;
      try { return JSON.parse(row.result) as Record<string, unknown>; } catch { return null; }
    },
    /** Verdicts judged against this catalog since `since` (newest first): the drafts a sent command may match. */
    recentJudged(userId: number, catalogSig: string, since: number) {
      return (db.prepare('SELECT text_norm, result FROM judge_cache WHERE user_id=? AND catalog_sig=? AND created_at>=? ORDER BY created_at DESC LIMIT 30').all(userId, catalogSig, since) as Array<{ text_norm: string; result: string }>)
        .flatMap((row) => { try { return [{ text_norm: row.text_norm, result: JSON.parse(row.result) as Record<string, unknown> }]; } catch { return []; } });
    },
    cacheJudge(userId: number, textNorm: string, catalogSig: string, result: unknown) {
      db.prepare('INSERT OR REPLACE INTO judge_cache(user_id,text_norm,catalog_sig,result,created_at) VALUES(?,?,?,?,?)').run(userId, textNorm, catalogSig, JSON.stringify(result), Date.now());
    },
    /** A chat's own ceiling (set from the chat); engines it leaves out follow the account default. */
    sessionEffortCap(userId: number, sessionId: string): Partial<Record<Engine, string>> | null {
      const row = db.prepare('SELECT effort_cap FROM session_settings WHERE user_id=? AND session_id=?').get(userId, sessionId) as { effort_cap: string | null } | undefined;
      if (!row?.effort_cap) return null;
      try { return cleanCap(JSON.parse(row.effort_cap) as Partial<Record<Engine, string>>); } catch { return null; }
    },
    /** Replaces the chat's ceiling; an empty/null cap goes back to the account default. */
    setSessionEffortCap(userId: number, sessionId: string, cap: Partial<Record<Engine, string>> | null) {
      const clean = cap ? validCap(cap) : null;
      if (!clean || !Object.keys(clean).length) {
        db.prepare('UPDATE session_settings SET effort_cap=NULL, updated_at=? WHERE user_id=? AND session_id=?').run(Date.now(), userId, sessionId);
        db.prepare('DELETE FROM session_settings WHERE user_id=? AND session_id=? AND effort_cap IS NULL AND target_id IS NULL AND model_floor IS NULL AND pinned_engine IS NULL').run(userId, sessionId);
        return null;
      }
      db.prepare('INSERT INTO session_settings(user_id,session_id,effort_cap,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET effort_cap=excluded.effort_cap, updated_at=excluded.updated_at')
        .run(userId, sessionId, JSON.stringify(clean), Date.now());
      return clean;
    },
    /** The PC this chat's remote work is pinned to (router chip), or null. */
    sessionTarget(userId: number, sessionId: string): number | null {
      const row = db.prepare('SELECT target_id FROM session_settings WHERE user_id=? AND session_id=?').get(userId, sessionId) as { target_id: number | null } | undefined;
      return row?.target_id ?? null;
    },
    /** Pins (or with null unpins) this chat's PC; the user must be able to use it (own or shared). */
    setSessionTarget(userId: number, sessionId: string, targetId: number | null) {
      if (targetId !== null && !m.targetAccess(userId, targetId)) throw new Error('Target not found');
      db.prepare('INSERT INTO session_settings(user_id,session_id,target_id,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET target_id=excluded.target_id, updated_at=excluded.updated_at')
        .run(userId, sessionId, targetId, Date.now());
      db.prepare('DELETE FROM session_settings WHERE user_id=? AND session_id=? AND effort_cap IS NULL AND target_id IS NULL AND model_floor IS NULL AND pinned_engine IS NULL').run(userId, sessionId);
      return targetId;
    },
    /** What routing uses: chat ceiling (stored, or sent with a new chat's first message) over the account default. */
    effectiveEffortCap(userId: number, sessionId?: string | null, inline?: Partial<Record<Engine, string>> | null) {
      const account = m.effortCap(userId);
      const chat = { ...(sessionId ? m.sessionEffortCap(userId, sessionId) ?? {} : {}), ...(inline ? cleanCap(inline) : {}) };
      return { cap: { ...account, ...chat } as Record<Engine, string>, chat: Object.keys(chat).length ? chat : null, account };
    },
    /** The order engines are used in ([] = none set: the learned weights decide). */
    enginePriority(userId: number): Engine[] {
      const row = db.prepare('SELECT engine_priority FROM accounts WHERE id=?').get(userId) as { engine_priority: string | null } | undefined;
      try {
        const parsed = row?.engine_priority ? JSON.parse(row.engine_priority) as unknown : [];
        return Array.isArray(parsed) ? [...new Set(parsed.filter((e): e is Engine => ENGINES.includes(e as Engine)))] : [];
      } catch { return []; }
    },
    /** Sets the order (null / [] clears it: back to the learned weights). */
    setEnginePriority(userId: number, order: Engine[] | null) {
      const clean = [...new Set((order ?? []).filter((e) => ENGINES.includes(e)))];
      if (order && order.length && clean.length !== order.length) throw new Error(`engines must be among ${ENGINES.join(',')}`);
      db.prepare('UPDATE accounts SET engine_priority=? WHERE id=?').run(clean.length ? JSON.stringify(clean) : null, userId);
      return clean;
    },
    /** The engine a chat is pinned to by hand (routing never moves the chat away from it), or null. */
    sessionPinnedEngine(userId: number, sessionId: string): Engine | null {
      const row = db.prepare('SELECT pinned_engine FROM session_settings WHERE user_id=? AND session_id=?').get(userId, sessionId) as { pinned_engine: string | null } | undefined;
      return row?.pinned_engine && ENGINES.includes(row.pinned_engine as Engine) ? row.pinned_engine as Engine : null;
    },
    setSessionPinnedEngine(userId: number, sessionId: string, engine: Engine | null) {
      if (engine !== null && !ENGINES.includes(engine)) throw new Error(`engine must be one of ${ENGINES.join('|')}`);
      db.prepare('INSERT INTO session_settings(user_id,session_id,pinned_engine,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET pinned_engine=excluded.pinned_engine, updated_at=excluded.updated_at')
        .run(userId, sessionId, engine, Date.now());
      if (engine === null) db.prepare('DELETE FROM session_settings WHERE user_id=? AND session_id=? AND effort_cap IS NULL AND target_id IS NULL AND model_floor IS NULL AND pinned_engine IS NULL').run(userId, sessionId);
      return engine;
    },
    /** The account's model floor per engine (none by default): routing never picks a weaker model. */
    modelFloor(userId: number): Partial<Record<Engine, string>> {
      const row = db.prepare('SELECT model_floor FROM accounts WHERE id=?').get(userId) as { model_floor: string | null } | undefined;
      try { return row?.model_floor ? cleanFloor(JSON.parse(row.model_floor) as Partial<Record<Engine, string>>) : {}; } catch { return {}; }
    },
    /** Sets or clears (null / '') the floor of each engine given; other engines keep theirs. */
    setModelFloor(userId: number, floor: Partial<Record<Engine, string | null>>) {
      const next = { ...m.modelFloor(userId) };
      for (const engine of ENGINES) {
        const value = floor[engine];
        if (value === undefined) continue;
        if (value === null || value === '') { delete next[engine]; continue; }
        const model = ladderName(engine, value);
        knownModel(userId, engine, model);
        checkRange(userId, engine, m.modelLadder(userId)[engine] ?? null, model, m.modelCeiling(userId)[engine] ?? null);
        next[engine] = model;
      }
      db.prepare('UPDATE accounts SET model_floor=? WHERE id=?').run(Object.keys(next).length ? JSON.stringify(next) : null, userId);
      return next;
    },
    /** A chat's own floor; engines it leaves out follow the account default. */
    sessionModelFloor(userId: number, sessionId: string): Partial<Record<Engine, string>> | null {
      const row = db.prepare('SELECT model_floor FROM session_settings WHERE user_id=? AND session_id=?').get(userId, sessionId) as { model_floor: string | null } | undefined;
      if (!row?.model_floor) return null;
      try { return cleanFloor(JSON.parse(row.model_floor) as Partial<Record<Engine, string>>); } catch { return null; }
    },
    setSessionModelFloor(userId: number, sessionId: string, floor: Partial<Record<Engine, string>> | null) {
      if (floor) for (const engine of ENGINES) if (floor[engine] !== undefined) knownModel(userId, engine, ladderName(engine, floor[engine]!));
      const clean = floor ? cleanFloor(floor) : null;
      if (!clean || !Object.keys(clean).length) {
        db.prepare('UPDATE session_settings SET model_floor=NULL, updated_at=? WHERE user_id=? AND session_id=?').run(Date.now(), userId, sessionId);
        db.prepare('DELETE FROM session_settings WHERE user_id=? AND session_id=? AND effort_cap IS NULL AND target_id IS NULL AND model_floor IS NULL AND pinned_engine IS NULL').run(userId, sessionId);
        return null;
      }
      db.prepare('INSERT INTO session_settings(user_id,session_id,model_floor,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET model_floor=excluded.model_floor, updated_at=excluded.updated_at')
        .run(userId, sessionId, JSON.stringify(clean), Date.now());
      return clean;
    },
    /** What routing uses: the chat's floor (stored, or sent with a new chat's first message) over the account's. */
    effectiveModelFloor(userId: number, sessionId?: string | null, inline?: Partial<Record<Engine, string>> | null) {
      const account = m.modelFloor(userId);
      const chat = { ...(sessionId ? m.sessionModelFloor(userId, sessionId) ?? {} : {}), ...(inline ? cleanFloor(inline) : {}) };
      return { floor: { ...account, ...chat } as Partial<Record<Engine, string>>, chat: Object.keys(chat).length ? chat : null, account };
    },
    // ---- model catalog per engine (PROVIDER-ENGINE-PLAN §2.1) ---------------------------
    /**
     * The engine's models with the difficulty each carries and its efforts: the fixed catalog (Claude, Codex), or the
     * account's own list as its runtime last reported it (OpenCode) with the administrator's levels — unmeasured: D2.
     */
    catalog(userId: number, engine: Engine): CatalogModel[] {
      const fixed = MODEL_CATALOG[engine];
      if (fixed) return fixed;
      const row = db.prepare('SELECT models FROM user_engine_models WHERE user_id=? AND engine=?').get(userId, engine) as { models: string } | undefined;
      let listed: Array<{ model: string; efforts: string[] }> = [];
      try { listed = row ? JSON.parse(row.models) as Array<{ model: string; efforts: string[] }> : []; } catch { listed = []; }
      const levels = new Map((db.prepare('SELECT model, level FROM engine_models WHERE engine=?').all(engine) as Array<{ model: string; level: number | null }>).map((r) => [r.model, r.level]));
      // one entry per family (Gemini: gemini-hydrogen for every Gemini N Hydrogen): the runtime lists the families first,
      // with their newest version's efforts; a level measured on a version counts for its family
      const byName = new Map<string, CatalogModel>();
      for (const entry of listed) {
        const name = ladderName(engine, entry.model);
        const level = levels.get(name) ?? levels.get(entry.model);
        const known = byName.get(name);
        if (!known) byName.set(name, { model: name, efforts: entry.efforts, level: level ?? UNMEASURED_LEVEL });
        else if (known.level === UNMEASURED_LEVEL && level !== undefined && level !== null) known.level = level;
      }
      return [...byName.values()];
    },
    /** The model the engine starts on for this account when no ladder is set (OpenCode's own default), or null. */
    defaultModel(userId: number, engine: Engine): string | null {
      const row = db.prepare('SELECT default_model, models FROM user_engine_models WHERE user_id=? AND engine=?').get(userId, engine) as { default_model: string | null; models: string } | undefined;
      if (!row) return null;
      const listed = m.catalog(userId, engine).map((c) => c.model);
      const preferred = row.default_model ? ladderName(engine, row.default_model) : null;
      return preferred && listed.includes(preferred) ? preferred : listed[0] ?? null;
    },
    /** What the account's runtime says the engine can run now (the engine probe stores it; sync code reads it). */
    setUserEngineModels(userId: number, engine: Engine, models: Array<{ model: string; efforts: string[] }>, defaultModel: string | null) {
      db.prepare('INSERT INTO user_engine_models(user_id,engine,models,default_model,fetched_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,engine) DO UPDATE SET models=excluded.models, default_model=excluded.default_model, fetched_at=excluded.fetched_at')
        .run(userId, engine, JSON.stringify(models.slice(0, 400)), defaultModel, Date.now());
    },
    userEngineModelsAt(userId: number, engine: Engine): number {
      return (db.prepare('SELECT fetched_at FROM user_engine_models WHERE user_id=? AND engine=?').get(userId, engine) as { fetched_at: number } | undefined)?.fetched_at ?? 0;
    },
    /** An administrator's measure of how hard a task a model carries (0–4; null: back to unmeasured). */
    setModelLevel(engine: Engine, model: string, level: number | null) {
      if (level !== null && (!Number.isInteger(level) || level < 0 || level > 4)) throw new Error('level must be 0-4 or null');
      // measured for the family: the level is the newest version's (2026-12-13)
      db.prepare('INSERT INTO engine_models(engine,model,level,updated_at) VALUES(?,?,?,?) ON CONFLICT(engine,model) DO UPDATE SET level=excluded.level, updated_at=excluded.updated_at').run(engine, ladderName(engine, model), level, Date.now());
    },
    // ---- provider policy (PROVIDER-ENGINE-PLAN §2.1) -------------------------------------
    /** The account's model ceiling per engine (none = the ladder's strongest). */
    modelCeiling(userId: number): Partial<Record<Engine, string>> { return readEngineJson(userId, 'model_ceiling', (e, v) => onLadder(e, v)) as Partial<Record<Engine, string>>; },
    /** The account's effort floor per engine (none = each model's lowest). */
    effortFloor(userId: number): Partial<Record<Engine, string>> { return readEngineJson(userId, 'effort_floor', (_e, v) => typeof v === 'string' && effortRank(v) >= 0) as Partial<Record<Engine, string>>; },
    /** The account's model ladder per engine: set = the split picks inside it, unset = the tier table. */
    modelLadder(userId: number): Partial<Record<Engine, string[]>> { return readEngineJson(userId, 'model_ladder', (_e, v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) as Partial<Record<Engine, string[]>>; },
    setModelCeiling(userId: number, patch: Partial<Record<Engine, string | null>>) {
      const next = { ...m.modelCeiling(userId) };
      for (const engine of ENGINES) {
        const value = patch[engine];
        if (value === undefined) continue;
        if (value === null || value === '') { delete next[engine]; continue; }
        const model = ladderName(engine, value);
        knownModel(userId, engine, model);
        checkRange(userId, engine, m.modelLadder(userId)[engine] ?? null, m.modelFloor(userId)[engine] ?? null, model);
        next[engine] = model;
      }
      return writeEngineJson(userId, 'model_ceiling', next);
    },
    setEffortFloor(userId: number, patch: Partial<Record<Engine, string | null>>) {
      const next = { ...m.effortFloor(userId) };
      const cap = m.effortCap(userId);
      for (const engine of ENGINES) {
        const value = patch[engine];
        if (value === undefined) continue;
        if (value === null || value === '') { delete next[engine]; continue; }
        if (effortRank(value) < 0) throw new Error(`${engine} effort must be one of ${EFFORT_ORDER.join('|')}`);
        if (effortRank(value) > effortRank(cap[engine])) throw new Error(`${engine} effort floor ${value} is above its ceiling ${cap[engine]}`);
        next[engine] = value;
      }
      return writeEngineJson(userId, 'effort_floor', next);
    },
    /** Sets (or with null clears: back to the tier table) the ladder of each engine given. */
    setModelLadder(userId: number, patch: Partial<Record<Engine, string[] | null>>) {
      const next = { ...m.modelLadder(userId) };
      for (const engine of ENGINES) {
        const value = patch[engine];
        if (value === undefined) continue;
        if (value === null) { delete next[engine]; continue; }
        const ladder = cleanLadder(engine, m.catalog(userId, engine), value.map((model) => ladderName(engine, String(model))));
        checkRange(userId, engine, ladder, m.modelFloor(userId)[engine] ?? null, m.modelCeiling(userId)[engine] ?? null);
        next[engine] = ladder;
      }
      return writeEngineJson(userId, 'model_ladder', next);
    },
    /**
     * One provider's range in one step (the settings card): ladder, model floor/ceiling, effort floor/ceiling, checked
     * as a whole so a new ladder can come with the floor and ceiling that fit it. undefined keeps a value, null clears it.
     */
    setProviderPolicy(userId: number, engine: Engine, patch: { ladder?: string[] | null; floor?: string | null; ceiling?: string | null; effortFloor?: string | null; effortCap?: string | null }) {
      if (!ENGINES.includes(engine)) throw new Error(`engine must be one of ${ENGINES.join('|')}`);
      const pick = <T>(value: T | null | undefined, current: T | null) => (value === undefined ? current : value === '' ? null : value);
      const named = (model: string | null) => (model ? ladderName(engine, model) : model);
      const ladder = patch.ladder === undefined ? m.modelLadder(userId)[engine] ?? null : patch.ladder === null ? null
        : cleanLadder(engine, m.catalog(userId, engine), Array.isArray(patch.ladder) ? patch.ladder.map((model) => ladderName(engine, String(model))) : patch.ladder);
      const floor = named(pick(patch.floor, m.modelFloor(userId)[engine] ?? null));
      const ceiling = named(pick(patch.ceiling, m.modelCeiling(userId)[engine] ?? null));
      const effortFloor = pick(patch.effortFloor, m.effortFloor(userId)[engine] ?? null);
      const effortCap = patch.effortCap === undefined || patch.effortCap === null || patch.effortCap === '' ? m.effortCap(userId)[engine] : patch.effortCap;
      for (const model of [floor, ceiling]) if (model) knownModel(userId, engine, model);
      checkRange(userId, engine, ladder, floor, ceiling);
      if (!EFFORT_LADDER[engine].includes(effortCap)) throw new Error(`${engine} effort must be one of ${EFFORT_LADDER[engine].join('|')}`);
      if (effortFloor && effortRank(effortFloor) < 0) throw new Error(`${engine} effort must be one of ${EFFORT_ORDER.join('|')}`);
      if (effortFloor && effortRank(effortFloor) > effortRank(effortCap)) throw new Error(`${engine} effort floor ${effortFloor} is above its ceiling ${effortCap}`);
      const put = <T>(record: Partial<Record<Engine, T>>, value: T | null) => { const next = { ...record }; if (value === null) delete next[engine]; else next[engine] = value; return next; };
      db.transaction(() => {
        writeEngineJson(userId, 'model_ladder', put(m.modelLadder(userId), ladder));
        writeEngineJson(userId, 'model_floor', put(m.modelFloor(userId), floor));
        writeEngineJson(userId, 'model_ceiling', put(m.modelCeiling(userId), ceiling));
        writeEngineJson(userId, 'effort_floor', put(m.effortFloor(userId), effortFloor));
        db.prepare('UPDATE accounts SET effort_cap=? WHERE id=?').run(JSON.stringify({ ...m.effortCap(userId), [engine]: effortCap }), userId);
      })();
      return m.providerPolicy(userId, engine);
    },
    /** The order providers verify in ([] = none set: the worker's other provider first). */
    verifyPriority(userId: number): Engine[] {
      const row = db.prepare('SELECT verify_priority FROM accounts WHERE id=?').get(userId) as { verify_priority: string | null } | undefined;
      try { return row?.verify_priority ? cleanOrder(JSON.parse(row.verify_priority)) : []; } catch { return []; }
    },
    setVerifyPriority(userId: number, order: Engine[] | null) {
      const clean = order && order.length ? cleanOrder(order) : [];
      db.prepare('UPDATE accounts SET verify_priority=? WHERE id=?').run(clean.length ? JSON.stringify(clean) : null, userId);
      return clean;
    },
    /** The score index the split uses (Artificial Analysis; Coding by default). */
    scoreIndex(userId: number): ScoreIndex {
      const row = db.prepare('SELECT score_index FROM accounts WHERE id=?').get(userId) as { score_index: string | null } | undefined;
      return SCORE_INDEXES.includes(row?.score_index as ScoreIndex) ? row!.score_index as ScoreIndex : 'coding';
    },
    setScoreIndex(userId: number, index: string | null) {
      if (index !== null && !SCORE_INDEXES.includes(index as ScoreIndex)) throw new Error(`index must be one of ${SCORE_INDEXES.join('|')}`);
      db.prepare('UPDATE accounts SET score_index=? WHERE id=?').run(index === 'coding' ? null : index, userId);
      return m.scoreIndex(userId);
    },
    /**
     * The range routing picks a provider's model and effort in: the ladder (null = tier table), the floor (chat over
     * account), the account ceiling, the effort floor and the effort ceiling (chat over account). A chat floor above
     * the account ceiling lifts the ceiling with it; an effort floor above a chat's effort ceiling drops to it.
     */
    providerPolicy(userId: number, engine: Engine, sessionId?: string | null, inline?: { modelFloor?: Partial<Record<Engine, string>> | null; effortCap?: Partial<Record<Engine, string>> | null }): ProviderPolicy {
      const catalog = m.catalog(userId, engine);
      // An engine without a tier table (OpenCode) always runs on its policy: with no ladder set, the ladder is the one
      // model OpenCode itself starts on, so D0..D4 spread over that model's efforts.
      const own = (m.modelLadder(userId)[engine] ?? null)?.filter((model) => catalog.some((c) => c.model === model)) ?? null;
      const fallback = MODEL_CATALOG[engine] ? null : (() => { const start = m.defaultModel(userId, engine); return start ? [start] : null; })();
      const ladder = own && own.length ? own : fallback;
      const floor = m.effectiveModelFloor(userId, sessionId, inline?.modelFloor).floor[engine] ?? null;
      let ceiling = m.modelCeiling(userId)[engine] ?? null;
      const effortCap = m.effectiveEffortCap(userId, sessionId, inline?.effortCap).cap[engine] ?? null;
      let effortFloor = m.effortFloor(userId)[engine] ?? null;
      const order = policyLadder({ ladder, catalog });
      if (floor && ceiling && order.indexOf(floor) > order.indexOf(ceiling)) ceiling = floor;
      if (effortFloor && effortCap && effortRank(effortFloor) > effortRank(effortCap)) effortFloor = effortCap;
      return { catalog, ladder, floor, ceiling, effortFloor, effortCap };
    },
    // ---- intelligence scores (Artificial Analysis) ---------------------------------------
    modelScoreRows(): ModelScoreRow[] { return db.prepare('SELECT * FROM model_scores ORDER BY engine, model, effort').all() as ModelScoreRow[]; },
    /** Which Artificial Analysis model (id or slug) a combination is (null clears the mapping). */
    setModelScoreRef(engine: Engine, model: string, effort: string | null, aaRef: string | null) {
      db.prepare(`INSERT INTO model_scores(engine,model,effort,aa_ref,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(engine,model,effort) DO UPDATE SET aa_ref=excluded.aa_ref, updated_at=excluded.updated_at`)
        .run(engine, model, effort ?? '', aaRef, Date.now());
    },
    /** An administrator's scores for a combination (never overwritten by the sync); null hands it back to the sync. */
    setModelScoreManual(engine: Engine, model: string, effort: string | null, scores: Partial<Record<ScoreIndex, number>> | null) {
      const now = Date.now();
      if (!scores) { db.prepare("UPDATE model_scores SET source='aa', coding=NULL, intelligence=NULL, agentic=NULL, updated_at=? WHERE engine=? AND model=? AND effort=?").run(now, engine, model, effort ?? ''); return; }
      for (const value of Object.values(scores)) if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error('scores must be 0-100');
      db.prepare(`INSERT INTO model_scores(engine,model,effort,coding,intelligence,agentic,source,updated_at) VALUES(?,?,?,?,?,?,'admin',?) ON CONFLICT(engine,model,effort)
        DO UPDATE SET coding=excluded.coding, intelligence=excluded.intelligence, agentic=excluded.agentic, source='admin', updated_at=excluded.updated_at`)
        .run(engine, model, effort ?? '', scores.coding ?? null, scores.intelligence ?? null, scores.agentic ?? null, now);
    },
    /** One sync's results, written together (a version change never leaves old and new scores mixed). */
    applySyncedScores(rows: Array<{ engine: string; model: string; effort: string; coding: number | null; intelligence: number | null; agentic: number | null }>, version: string) {
      const now = Date.now();
      const up = db.prepare("UPDATE model_scores SET coding=?, intelligence=?, agentic=?, index_version=?, fetched_at=? WHERE engine=? AND model=? AND effort=? AND source='aa'");
      db.transaction(() => {
        for (const r of rows) up.run(r.coding, r.intelligence, r.agentic, version, now, r.engine, r.model, r.effort);
        m.kvSet('aa.index_version', version); m.kvSet('aa.synced_at', String(now));
      })();
    },
    /**
     * The scores the split uses for an engine on an index: administrator values, and synced values of the current index
     * version; the gaps between a model's efforts are estimated (provider-policy estimateScores).
     */
    stepScores(userId: number, engine: Engine, index: ScoreIndex): { scores: StepScores; estimated: Set<string> } {
      const version = m.kvGet('aa.index_version');
      const known: StepScores = new Map();
      for (const row of db.prepare('SELECT * FROM model_scores WHERE engine=?').all(engine) as ModelScoreRow[]) {
        const value = row[index];
        if (value === null || (row.source === 'aa' && row.index_version !== version)) continue;
        known.set(stepKey(row.model, row.effort || null), value);
      }
      return estimateScores(m.catalog(userId, engine), known);
    },
    setDefaultEngine(username: string, engine: Engine | null) {
      if (engine && !ENGINES.includes(engine)) throw new Error(`engine must be one of ${ENGINES.join(',')}`);
      const r = db.prepare('UPDATE accounts SET default_engine=? WHERE username=?').run(engine, username);
      if (!r.changes) throw new Error('User not found');
    },
    setRole(username: string, role: 'user' | 'admin') {
      const r = db.prepare('UPDATE accounts SET role=? WHERE username=?').run(role, username);
      if (!r.changes) throw new Error('User not found');
    },
    engineStatus(userId: number) {
      return db.prepare('SELECT engine, authenticated, checked_at, last_error FROM engine_status WHERE user_id=?').all(userId) as Array<{ engine: Engine; authenticated: number; checked_at: number; last_error: string | null }>;
    },
    setEngineStatus(userId: number, engine: Engine, authenticated: boolean, error?: string | null) {
      db.prepare('INSERT INTO engine_status(user_id,engine,authenticated,checked_at,last_error) VALUES(?,?,?,?,?) ON CONFLICT(user_id,engine) DO UPDATE SET authenticated=excluded.authenticated, checked_at=excluded.checked_at, last_error=excluded.last_error')
        .run(userId, engine, authenticated ? 1 : 0, Date.now(), error ?? null);
    },
    engineWeights() {
      const out: Record<string, Record<Engine, number>> = {};
      for (const r of db.prepare('SELECT * FROM engine_weights').all() as Array<{ task_kind: string; engine: Engine; weight: number }>) (out[r.task_kind] ??= Object.fromEntries(ENGINES.map((e) => [e, 0.5])) as Record<Engine, number>)[r.engine] = r.weight;
      return out;
    },
    /** Administrator edit: the value becomes the prior too (learning is smoothed toward it); `pinned` stops learning. */
    setEngineWeight(taskKind: string, engine: Engine, weight: number, opts: { pinned?: boolean; actor?: string } = {}) {
      if (!ENGINES.includes(engine)) throw new Error(`engine must be ${ENGINES.join('|')}`);
      const w = Math.max(0, Math.min(1, weight));
      const cur = db.prepare('SELECT weight FROM engine_weights WHERE task_kind=? AND engine=?').get(taskKind, engine) as { weight: number } | undefined;
      db.prepare(`INSERT INTO engine_weights(task_kind,engine,weight,prior,pinned,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(task_kind,engine)
        DO UPDATE SET weight=excluded.weight, prior=excluded.prior, pinned=excluded.pinned, updated_at=excluded.updated_at`).run(taskKind, engine, w, w, opts.pinned ? 1 : 0, Date.now());
      m.logEngineWeight({ taskKind, engine, from: cur?.weight ?? null, to: w, successN: 0, failN: 0, reason: `관리자 지정${opts.pinned ? ' (고정)' : ''}`, actor: opts.actor ?? 'admin' });
    },
    engineWeightRows() {
      return db.prepare('SELECT * FROM engine_weights ORDER BY task_kind, engine').all() as Array<{ task_kind: string; engine: Engine; weight: number; prior: number | null; pinned: number; success_n: number; fail_n: number; avg_ms: number | null; updated_at: number | null }>;
    },
    updateLearnedWeight(taskKind: string, engine: Engine, r: { weight: number; successN: number; failN: number; avgMs: number | null }) {
      db.prepare(`INSERT INTO engine_weights(task_kind,engine,weight,prior,success_n,fail_n,avg_ms,updated_at) VALUES(?,?,?,0.5,?,?,?,?) ON CONFLICT(task_kind,engine)
        DO UPDATE SET weight=excluded.weight, success_n=excluded.success_n, fail_n=excluded.fail_n, avg_ms=excluded.avg_ms, updated_at=excluded.updated_at`).run(taskKind, engine, r.weight, r.successN, r.failN, r.avgMs, Date.now());
    },
    logEngineWeight(e: { taskKind: string; engine: string; from: number | null; to: number; successN: number; failN: number; reason: string; actor: string }) {
      db.prepare('INSERT INTO engine_weight_log(at,task_kind,engine,from_weight,to_weight,success_n,fail_n,reason,actor) VALUES(?,?,?,?,?,?,?,?,?)').run(Date.now(), e.taskKind, e.engine, e.from, e.to, e.successN, e.failN, e.reason, e.actor);
    },
    engineWeightLog(limit = 50) { return db.prepare('SELECT * FROM engine_weight_log ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>; },
    /** Finished runs with a clear outcome since `since`, per task kind and engine (weight learning input). */
    engineRuns(since: number) {
      return db.prepare(`SELECT task_kind, engine, outcome, started_at, finished_at FROM runs WHERE started_at >= ? AND outcome IN ('success','fail') AND task_kind IS NOT NULL AND engine IN (${ENGINES.map(() => '?').join(',')})`).all(since, ...ENGINES) as Array<{ task_kind: string; engine: Engine; outcome: string; started_at: number; finished_at: number | null }>;
    },
    tierPolicy(domain: string, depth: number, engine: Engine) {
      return db.prepare('SELECT * FROM tier_policy WHERE domain IN (?, \'*\') AND depth=? AND engine=? ORDER BY domain=\'*\' LIMIT 1').get(domain, depth, engine) as { model: string | null; effort: string | null; success_n: number; fail_n: number; avg_ms: number | null; level: number | null } | undefined;
    },
    setAgentMinTier(id: number, minTier: number | null) {
      if (minTier !== null && (!Number.isInteger(minTier) || minTier < 0 || minTier > 4)) throw new Error('min_tier must be 0-4 or null');
      db.prepare('UPDATE agents SET min_tier=? WHERE id=?').run(minTier, id);
    },
    tierPolicyRows() {
      return db.prepare('SELECT * FROM tier_policy ORDER BY domain, depth, engine').all() as TierPolicyRow[];
    },
    tierPolicyRow(domain: string, depth: number, engine: string) {
      return db.prepare('SELECT * FROM tier_policy WHERE domain=? AND depth=? AND engine=?').get(domain, depth, engine) as TierPolicyRow | undefined;
    },
    upsertTierPolicy(r: { domain: string; depth: number; engine: string; level: number | null; model: string | null; effort: string | null; successN: number; failN: number; avgMs: number | null; pinned?: number; updatedAt?: number }) {
      const cur = m.tierPolicyRow(r.domain, r.depth, r.engine);
      db.prepare(`INSERT INTO tier_policy(domain,depth,engine,model,effort,success_n,fail_n,avg_ms,level,pinned,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(domain,depth,engine) DO UPDATE SET model=excluded.model, effort=excluded.effort, success_n=excluded.success_n, fail_n=excluded.fail_n, avg_ms=excluded.avg_ms, level=excluded.level, pinned=excluded.pinned, updated_at=excluded.updated_at`)
        .run(r.domain, r.depth, r.engine, r.model, r.effort, r.successN, r.failN, r.avgMs, r.level, r.pinned ?? cur?.pinned ?? 0, r.updatedAt ?? cur?.updated_at ?? null);
    },
    logTierChange(e: { domain: string; depth: number; engine: string; fromLevel: number; toLevel: number; fromModel: string; toModel: string; successN: number; failN: number; reason: string; actor: string }) {
      db.prepare('INSERT INTO tier_policy_log(at,domain,depth,engine,from_level,to_level,from_model,to_model,success_n,fail_n,reason,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(Date.now(), e.domain, e.depth, e.engine, e.fromLevel, e.toLevel, e.fromModel, e.toModel, e.successN, e.failN, e.reason, e.actor);
    },
    tierPolicyLog(limit = 50) { return db.prepare('SELECT * FROM tier_policy_log ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>; },
    /** Finished runs with a clear outcome since `since`, with their agent's domain (policy aggregation input). */
    /** The concrete model a run ran, from its runtime's end report (kept once known: the first report may be an app's). */
    setRunModelVersion(userId: number, id: number, version: string) {
      db.prepare('UPDATE runs SET model_version=? WHERE id=? AND user_id=? AND model_version IS NULL').run(version, id, userId);
    },
    policyRuns(since: number) {
      return db.prepare(`SELECT r.depth, r.engine, r.model, r.model_version, r.effort, r.outcome, r.started_at, r.finished_at, r.user_feedback, r.reasked, a.domain FROM runs r JOIN agents a ON a.id=r.agent_id
        WHERE r.started_at >= ? AND r.outcome IN ('success','fail') AND r.usage_limit_resets_at IS NULL AND r.engine IS NOT NULL AND r.depth IS NOT NULL AND a.domain != 'meta'`).all(since) as Array<{ depth: number; engine: string; model: string | null; model_version: string | null; effort: string | null; outcome: string; started_at: number; finished_at: number | null; user_feedback: string | null; reasked: number; domain: string }>;
    },
    tierStats(engine: Engine) {
      return db.prepare('SELECT domain, depth, success_n, fail_n FROM tier_policy WHERE engine=?').all(engine) as Array<{ domain: string; depth: number; success_n: number; fail_n: number }>;
    },
    // ---- agents (versions, skills, mcp) -----------------------------------
    agentVersions(agentId: number) { return db.prepare('SELECT * FROM agent_versions WHERE agent_id=? ORDER BY version DESC').all(agentId) as AgentVersionRow[]; },
    /** Snapshot the current definition as a new version row, then apply the patch to the agent. */
    newAgentVersion(agentId: number, patch: Partial<{ prompt: string; tools: string[] | null; model: string | null; skills: string[] | null; mcpServers: Record<string, unknown> | null; description: string; domain: string; maxTurns: number | null }>, changelog: string) {
      const cur = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId) as AgentRow | undefined;
      if (!cur) throw new Error('Agent not found');
      if (patch.prompt !== undefined && (patch.prompt.length < 20 || patch.prompt.length > 20000)) throw new Error('Prompt must be 20-20000 characters');
      if (patch.description !== undefined && (patch.description.length < 10 || patch.description.length > 600)) throw new Error('Description must be 10-600 characters');
      const now = Date.now();
      const version = cur.version + 1;
      db.transaction(() => {
        if (!db.prepare('SELECT 1 FROM agent_versions WHERE agent_id=? AND version=?').get(agentId, cur.version))
          db.prepare('INSERT INTO agent_versions(agent_id,version,prompt,tools,model,skills,mcp_servers,changelog,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(agentId, cur.version, cur.prompt, cur.tools, cur.model, cur.skills, cur.mcp_servers, 'initial', cur.created_at);
        const next = {
          prompt: patch.prompt ?? cur.prompt, tools: patch.tools === undefined ? cur.tools : json(patch.tools), model: patch.model === undefined ? cur.model : patch.model,
          skills: patch.skills === undefined ? cur.skills : json(patch.skills), mcp: patch.mcpServers === undefined ? cur.mcp_servers : json(patch.mcpServers),
          description: patch.description ?? cur.description, domain: patch.domain ?? cur.domain, maxTurns: patch.maxTurns === undefined ? cur.max_turns : patch.maxTurns,
        };
        db.prepare('INSERT INTO agent_versions(agent_id,version,prompt,tools,model,skills,mcp_servers,changelog,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(agentId, version, next.prompt, next.tools, next.model, next.skills, next.mcp, changelog.slice(0, 2000), now);
        db.prepare('UPDATE agents SET prompt=?,tools=?,model=?,skills=?,mcp_servers=?,description=?,domain=?,max_turns=?,version=?,updated_at=? WHERE id=?')
          .run(next.prompt, next.tools, next.model, next.skills, next.mcp, next.description, next.domain, next.maxTurns, version, now, agentId);
      })();
      return version;
    },
    bumpExamplesVersion() { exampleVersion++; },
    setAgentVerified(agentId: number, verified: boolean) { db.prepare('UPDATE agents SET verified=?, updated_at=? WHERE id=?').run(verified ? 1 : 0, Date.now(), agentId); },
    promoteAgent(agentId: number) {
      const cur = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId) as AgentRow | undefined;
      if (!cur) throw new Error('Agent not found');
      if (cur.owner_id === null) return;
      if (db.prepare('SELECT 1 FROM agents WHERE name=? AND owner_id IS NULL').get(cur.name)) throw new Error('A global agent with this name already exists');
      db.prepare('UPDATE agents SET owner_id=NULL, source=?, updated_at=? WHERE id=?').run('promoted', Date.now(), agentId);
    },
    // ---- routing examples (lexical prior) ---------------------------------
    /** Bumped whenever examples or agents change; the lexical prior retrains lazily on change. */
    examplesVersion() { return exampleVersion; },
    /** Examples plus one pseudo-example per active agent (name + hint + description) so agents without examples still have a lexical footprint. */
    /**
     * Training rows for the lexical agent prior. The generalist is a fallback, not a domain: its
     * examples are generic phrasing ("간단한 앱 만들어봐") that swamps weak domain signals, so they are
     * left out and "generalist" is reached through low confidence instead (bench: same accuracy,
     * "react로 간단한 todo 앱" moves from generalist 0.82 to frontend-react 0.76).
     */
    allExamples() {
      const rows = db.prepare("SELECT e.text, a.name AS agent FROM agent_examples e JOIN agents a ON a.id=e.agent_id WHERE a.active=1 AND a.name!='generalist' AND a.domain!='meta'").all() as Array<{ text: string; agent: string }>;
      const pseudo = (db.prepare("SELECT name, hint, description FROM agents WHERE active=1 AND domain!='meta' AND name!='generalist'").all() as Array<{ name: string; hint: string | null; description: string }>)
        .map((a) => ({ text: `${a.name.replace(/-/g, ' ')} ${a.hint ?? ''} ${a.description}`, agent: a.name }));
      return [...rows, ...pseudo];
    },
    /** Examples labelled with a task kind, for the task-kind lexical prior (label in the `agent` slot). */
    kindExamples() {
      return db.prepare('SELECT text, task_kind AS agent FROM agent_examples WHERE task_kind IS NOT NULL').all() as Array<{ text: string; agent: string }>;
    },
    examples(agentId: number, limit = 200) { return db.prepare('SELECT id, text, lang, source, task_kind, created_at FROM agent_examples WHERE agent_id=? ORDER BY id DESC LIMIT ?').all(agentId, limit) as Array<{ id: number; text: string; lang: string | null; source: string; task_kind: string | null; created_at: number }>; },
    addExamples(agentId: number, items: Array<{ text: string; lang?: string | null; source?: string; taskKind?: string | null }>) {
      const ins = db.prepare('INSERT OR IGNORE INTO agent_examples(agent_id,text,lang,source,task_kind,created_at) VALUES(?,?,?,?,?,?)');
      // an example already present without a label (seeded before the column existed) takes the label now
      const label = db.prepare('UPDATE agent_examples SET task_kind=? WHERE agent_id=? AND text=? AND task_kind IS NULL');
      let added = 0; let labelled = 0;
      db.transaction(() => {
        for (const item of items) {
          const text = item.text.trim().slice(0, 1000);
          if (text.length < 3) continue;
          const lang = item.lang ?? (/[가-힣]/.test(text) ? 'ko' : 'en');
          const kind = item.taskKind && (TASK_KINDS as readonly string[]).includes(item.taskKind) ? item.taskKind : null;
          const inserted = ins.run(agentId, text, lang, item.source ?? 'user', kind, Date.now()).changes;
          added += inserted;
          if (!inserted && kind) labelled += label.run(kind, agentId, text).changes;
        }
      })();
      if (added || labelled) exampleVersion++;
      return added;
    },
    removeExample(id: number) { const r = db.prepare('DELETE FROM agent_examples WHERE id=?').run(id); if (r.changes) exampleVersion++; return r.changes; },
    exampleCount() { return (db.prepare('SELECT COUNT(*) AS n FROM agent_examples').get() as { n: number }).n; },
    agentStats(agentId: number) {
      return db.prepare(`SELECT COUNT(*) AS runs, SUM(outcome='success') AS success, SUM(outcome='fail') AS fail,
        AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at-started_at END) AS avg_ms FROM runs WHERE agent_id=?`).get(agentId) as { runs: number; success: number | null; fail: number | null; avg_ms: number | null };
    },
    // ---- knowledge ----------------------------------------------------------
    /** Items of an agent visible to `userId` (global + their own); without a user, only global items. */
    knowledge(agentId: number, status?: string[], userId?: number | null) {
      const st = status?.length ? status : ['verified', 'sourced'];
      return db.prepare(`SELECT * FROM knowledge WHERE agent_id=? AND status IN (${st.map(() => '?').join(',')}) AND (owner_id IS NULL OR owner_id=?) ORDER BY status='verified' DESC, updated_at DESC`).all(agentId, ...st, userId ?? -1) as KnowledgeRow[];
    },
    knowledgeById(id: number) { return db.prepare('SELECT * FROM knowledge WHERE id=?').get(id) as KnowledgeRow | undefined; },
    searchKnowledge(query: string, agentId: number | undefined, userId: number, limit = 20) {
      const q = query.replace(/["*^]/g, ' ').trim().split(/\s+/).filter(Boolean).map((t) => `"${t}"`).join(' OR ');
      if (!q) return [] as KnowledgeRow[];
      return db.prepare(`SELECT k.* FROM knowledge_fts f JOIN knowledge k ON k.id=f.rowid WHERE knowledge_fts MATCH ? ${agentId ? 'AND k.agent_id=?' : ''} AND k.status NOT IN ('superseded','proposed') AND (k.owner_id IS NULL OR k.owner_id=?) ORDER BY bm25(knowledge_fts) LIMIT ?`)
        .all(...(agentId ? [q, agentId, userId, limit] : [q, userId, limit])) as KnowledgeRow[];
    },
    addKnowledge(k: { agentId: number; title: string; body: string; sourceUrl?: string | null; sourceDate?: string | null; status?: string; ownerId: number | null; expiresAt?: number | null; replaces?: number | null; checkNote?: string | null }) {
      if (k.title.length < 3 || k.title.length > 200) throw new Error('title must be 3-200 characters');
      if (k.body.length < 10 || k.body.length > 60000) throw new Error('body must be 10-60000 characters');
      const status = k.status ?? (k.sourceUrl ? 'sourced' : 'unverified');
      if (!['verified', 'sourced', 'unverified', 'proposed'].includes(status)) throw new Error('invalid status');
      const now = Date.now();
      const r = db.prepare('INSERT INTO knowledge(agent_id,title,body,source_url,source_date,status,expires_at,owner_id,created_at,updated_at,replaces,check_note,checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(k.agentId, k.title, k.body, k.sourceUrl ?? null, k.sourceDate ?? null, status, k.expiresAt === undefined ? now + KNOWLEDGE_TTL_MS : k.expiresAt, k.ownerId, now, now, k.replaces ?? null, k.checkNote ?? null, k.replaces ? now : null);
      return Number(r.lastInsertRowid);
    },
    updateKnowledge(id: number, patch: Partial<{ status: string; supersededBy: number | null; title: string; body: string; expiresAt: number | null; checkedAt: number | null; checkFails: number; checkNote: string | null }>) {
      const cur = m.knowledgeById(id); if (!cur) throw new Error('Knowledge not found');
      if (patch.status && !['verified', 'sourced', 'unverified', 'superseded', 'proposed'].includes(patch.status)) throw new Error('invalid status');
      db.prepare('UPDATE knowledge SET status=?, superseded_by=?, title=?, body=?, expires_at=?, checked_at=?, check_fails=?, check_note=?, updated_at=? WHERE id=?')
        .run(patch.status ?? cur.status, patch.supersededBy === undefined ? cur.superseded_by : patch.supersededBy, patch.title ?? cur.title, patch.body ?? cur.body, patch.expiresAt === undefined ? cur.expires_at : patch.expiresAt,
          patch.checkedAt === undefined ? cur.checked_at : patch.checkedAt, patch.checkFails ?? cur.check_fails, patch.checkNote === undefined ? cur.check_note : patch.checkNote, Date.now(), id);
    },
    deleteKnowledge(id: number) { db.prepare('DELETE FROM knowledge WHERE id=?').run(id); },
    /**
     * Items whose re-check is due: sourced/verified with a source URL, past `expires_at`, and no
     * replacement already waiting for review. `ownerId` narrows to one owner (null = global items).
     */
    dueKnowledge(limit = 50, ownerId?: number | null) {
      const owner = ownerId === undefined ? '' : ownerId === null ? 'AND k.owner_id IS NULL' : 'AND k.owner_id=?';
      return db.prepare(`SELECT k.* FROM knowledge k WHERE k.status IN ('sourced','verified') AND k.source_url IS NOT NULL AND k.expires_at IS NOT NULL AND k.expires_at < ? ${owner}
        AND NOT EXISTS (SELECT 1 FROM knowledge p WHERE p.replaces=k.id AND p.status='proposed') ORDER BY k.expires_at LIMIT ?`)
        .all(...(ownerId === undefined || ownerId === null ? [Date.now(), limit] : [Date.now(), ownerId, limit])) as KnowledgeRow[];
    },
    /** Replacements waiting for a person (Laya was unsure): the user's own, plus global ones for admins. */
    knowledgeProposals(userId: number, includeGlobal: boolean) {
      return db.prepare(`SELECT p.*, a.name AS agent_name FROM knowledge p JOIN agents a ON a.id=p.agent_id WHERE p.status='proposed' AND (p.owner_id=? ${includeGlobal ? 'OR p.owner_id IS NULL' : ''}) ORDER BY p.created_at DESC`)
        .all(userId) as Array<KnowledgeRow & { agent_name: string }>;
    },
    /** Owners with due items (null = global items), for the scheduled refresh. */
    dueKnowledgeOwners() {
      return (db.prepare(`SELECT DISTINCT k.owner_id AS owner FROM knowledge k WHERE k.status IN ('sourced','verified') AND k.source_url IS NOT NULL AND k.expires_at IS NOT NULL AND k.expires_at < ?
        AND NOT EXISTS (SELECT 1 FROM knowledge p WHERE p.replaces=k.id AND p.status='proposed')`).all(Date.now()) as Array<{ owner: number | null }>).map((r) => r.owner);
    },
    firstAdmin() { return db.prepare("SELECT id, username, runtime FROM accounts WHERE role='admin' AND active=1 ORDER BY id LIMIT 1").get() as { id: number; username: string; runtime: string } | undefined; },
    accountById(id: number) { return db.prepare('SELECT id, username, runtime, active FROM accounts WHERE id=?').get(id) as { id: number; username: string; runtime: string; active: number } | undefined; },
    // ---- lessons --------------------------------------------------------------
    lessons(agentId: number, userId: number, status: string[] = ['verified']) {
      return db.prepare(`SELECT * FROM lessons WHERE agent_id=? AND (owner_id IS NULL OR owner_id=?) AND status IN (${status.map(() => '?').join(',')}) ORDER BY hits DESC, created_at DESC`).all(agentId, userId, ...status) as LessonRow[];
    },
    lessonById(id: number) { return db.prepare('SELECT * FROM lessons WHERE id=?').get(id) as LessonRow | undefined; },
    addLesson(l: { agentId: number; engine?: string | null; trigger: string; rule: string; evidenceRunId?: number | null; ownerId: number | null; status?: string }) {
      if (l.trigger.length < 5 || l.trigger.length > 1000) throw new Error('trigger must be 5-1000 characters');
      if (l.rule.length < 5 || l.rule.length > 2000) throw new Error('rule must be 5-2000 characters');
      const r = db.prepare('INSERT INTO lessons(agent_id,engine,trigger,rule,evidence_run_id,status,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(l.agentId, l.engine ?? null, l.trigger, l.rule, l.evidenceRunId ?? null, l.status ?? 'candidate', l.ownerId, Date.now());
      return Number(r.lastInsertRowid);
    },
    updateLesson(id: number, patch: Partial<{ status: string; hits: number; fails: number; promotedToPrompt: number; promotedVersion: number | null; verifiedBy: string | null; rule: string; trigger: string }>) {
      const cur = m.lessonById(id); if (!cur) throw new Error('Lesson not found');
      if (patch.status && !['verified', 'candidate', 'rejected'].includes(patch.status)) throw new Error('invalid status');
      db.prepare('UPDATE lessons SET status=?, hits=?, fails=?, promoted_to_prompt=?, promoted_version=?, verified_by=?, rule=?, trigger=? WHERE id=?')
        .run(patch.status ?? cur.status, patch.hits ?? cur.hits, patch.fails ?? cur.fails, patch.promotedToPrompt ?? cur.promoted_to_prompt,
          patch.promotedVersion === undefined ? cur.promoted_version : patch.promotedVersion, patch.verifiedBy === undefined ? cur.verified_by : patch.verifiedBy,
          patch.rule ?? cur.rule, patch.trigger ?? cur.trigger, id);
    },
    /** Route time: the lessons a command carried (trial = a candidate on probation). */
    recordInjectedLessons(decisionId: number, items: Array<{ id: number; trial: boolean }>) {
      const ins = db.prepare('INSERT OR IGNORE INTO decision_lessons(decision_id, lesson_id, trial) VALUES(?,?,?)');
      db.transaction(() => { for (const item of items) ins.run(decisionId, item.id, item.trial ? 1 : 0); })();
    },
    injectedLessons(decisionId: number) {
      return db.prepare('SELECT l.*, d.trial FROM decision_lessons d JOIN lessons l ON l.id=d.lesson_id WHERE d.decision_id=?').all(decisionId) as Array<LessonRow & { trial: number }>;
    },
    // ---- runs -------------------------------------------------------------------
    addRun(r: { userId: number; sessionId?: string | null; decisionId?: number | null; agentId?: number | null; agentVersion?: number | null; engine?: string | null; model?: string | null; effort?: string | null; depth?: number | null; taskKind?: string | null; risk?: number | null; targetId?: number | null; escalatedFromRun?: number | null }) {
      const res = db.prepare('INSERT INTO runs(user_id,session_id,decision_id,agent_id,agent_version,engine,model,effort,depth,task_kind,risk,target_id,started_at,escalated_from_run) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(r.userId, r.sessionId ?? null, r.decisionId ?? null, r.agentId ?? null, r.agentVersion ?? null, r.engine ?? null, r.model ?? null, r.effort ?? null, r.depth ?? null, r.taskKind ?? null, r.risk ?? null, r.targetId ?? null, Date.now(), r.escalatedFromRun ?? null);
      // an agent is "used" when a run starts with it, not whenever the router picks it
      if (r.agentId) db.prepare('UPDATE agents SET uses=uses+1 WHERE id=?').run(r.agentId);
      return Number(res.lastInsertRowid);
    },
    run(userId: number, id: number) { return db.prepare('SELECT * FROM runs WHERE id=? AND user_id=?').get(id, userId) as RunRow | undefined; },
    /** The newest run of a chat with its agent — a follow-up message keeps that agent and never drops below its depth. */
    lastRunForSession(userId: number, sessionId: string) {
      return db.prepare('SELECT r.*, a.name AS agent_name, a.domain AS agent_domain FROM runs r LEFT JOIN agents a ON a.id=r.agent_id WHERE r.user_id=? AND r.session_id=? ORDER BY r.id DESC LIMIT 1')
        .get(userId, sessionId) as (RunRow & { agent_name: string | null; agent_domain: string | null }) | undefined;
    },
    setRunVerification(userId: number, id: number, verification: unknown) {
      db.prepare('UPDATE runs SET verification=? WHERE id=? AND user_id=?').run(JSON.stringify(verification), id, userId);
      return m.run(userId, id)!;
    },
    runs(userId: number, opts: { agentId?: number; limit?: number; sessionId?: string } = {}) {
      const where = ['user_id=?']; const args: unknown[] = [userId];
      if (opts.agentId) { where.push('agent_id=?'); args.push(opts.agentId); }
      if (opts.sessionId) { where.push('session_id=?'); args.push(opts.sessionId); }
      args.push(Math.min(opts.limit ?? 50, 500));
      return db.prepare(`SELECT * FROM runs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args) as RunRow[];
    },
    /** Merge outcome signals; returns the row after the update so the caller can classify. */
    updateRun(userId: number, id: number, p: Partial<{ sessionId: string | null; finishedAt: number; exitCode: number | null; toolErrors: number; userFeedback: string | null; reverted: number; reasked: number; testResult: string | null; costTokens: number | null; outcome: string | null; usageLimitResetsAt: number | null }>) {
      const cur = m.run(userId, id); if (!cur) throw new Error('Run not found');
      if (p.usageLimitResetsAt !== undefined) db.prepare('UPDATE runs SET usage_limit_resets_at=? WHERE id=?').run(p.usageLimitResetsAt, id);
      // session_id is only filled in later for runs routed before their session existed (first message of a new chat)
      db.prepare('UPDATE runs SET session_id=?, finished_at=?, exit_code=?, tool_errors=?, user_feedback=?, reverted=?, reasked=?, test_result=?, cost_tokens=?, outcome=? WHERE id=?')
        .run(cur.session_id ?? p.sessionId ?? null, p.finishedAt ?? cur.finished_at, p.exitCode === undefined ? cur.exit_code : p.exitCode, p.toolErrors ?? cur.tool_errors, p.userFeedback === undefined ? cur.user_feedback : p.userFeedback,
          p.reverted ?? cur.reverted, p.reasked ?? cur.reasked, p.testResult === undefined ? cur.test_result : p.testResult, p.costTokens === undefined ? cur.cost_tokens : p.costTokens, p.outcome === undefined ? cur.outcome : p.outcome, id);
      return m.run(userId, id)!;
    },
    /** Failed runs on the engine recently — a usage-limit refusal is not one (it is a window, see engineLimitedUntil). */
    recentEngineErrors(userId: number, engine: Engine, sinceMs: number) {
      return (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND engine=? AND outcome=\'fail\' AND usage_limit_resets_at IS NULL AND started_at>?').get(userId, engine, Date.now() - sinceMs) as { n: number }).n;
    },
    /**
     * When the engine's latest usage-limit refusal says the window resets (epoch ms), or null when there is no
     * refusal still in force. A refusal without a reset time is assumed to hold for five hours (the shortest window).
     */
    engineLimitedUntil(userId: number, engine: Engine, now = Date.now()): number | null {
      const row = db.prepare('SELECT started_at, usage_limit_resets_at FROM runs WHERE user_id=? AND engine=? AND usage_limit_resets_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(userId, engine) as { started_at: number; usage_limit_resets_at: number } | undefined;
      if (!row) return null;
      const until = row.usage_limit_resets_at > 0 ? row.usage_limit_resets_at : row.started_at + 5 * 3600_000;
      return until > now ? until : null;
    },
    // ---- decisions (all kinds) ------------------------------------------------
    // ---- D-04 create queue ----------------------------------------------------------------
    createQueue(userId: number, statuses: string[] = ['queued', 'proposed', 'dismissed']) {
      return (db.prepare(`SELECT * FROM create_queue WHERE user_id=? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT 100`).all(userId, ...statuses) as CreateQueueRow[])
        .map((r) => ({ ...r, technologies: JSON.parse(r.technologies) as string[], commands: JSON.parse(r.commands) as string[] }));
    },
    createQueueEntry(userId: number, id: number) {
      return this.createQueue(userId, ['queued', 'proposed', 'dismissed', 'created']).find((r) => r.id === id) ?? null;
    },
    addCreateQueue(userId: number, p: { name: string; domain: string; description: string; technologies: string[] }, command: string) {
      const now = Date.now();
      return Number(db.prepare('INSERT INTO create_queue(user_id,name,domain,description,technologies,commands,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(userId, p.name, p.domain, p.description, JSON.stringify(p.technologies), JSON.stringify([command.slice(0, 300)]), now, now).lastInsertRowid);
    },
    /** One more command in an existing domain (the newest five commands are kept as context for the architect). */
    bumpCreateQueue(userId: number, id: number, command: string) {
      const row = this.createQueueEntry(userId, id);
      if (!row) return null;
      const commands = [command.slice(0, 300), ...row.commands].slice(0, 5);
      db.prepare('UPDATE create_queue SET count=count+1, commands=?, updated_at=? WHERE id=? AND user_id=?').run(JSON.stringify(commands), Date.now(), id, userId);
      return this.createQueueEntry(userId, id);
    },
    setCreateQueueStatus(userId: number, id: number, status: 'queued' | 'proposed' | 'created' | 'dismissed') {
      return db.prepare('UPDATE create_queue SET status=?, updated_at=? WHERE id=? AND user_id=?').run(status, Date.now(), id, userId).changes;
    },
    /** C-06: a session has news (the newest event wins; the level never drops while it is unread). */
    markUnread(userId: number, u: { sessionId: string; level: number; code: string; title: string | null; body: string | null }) {
      db.prepare(`INSERT INTO notify_unread(user_id,session_id,level,code,title,body,at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(user_id, session_id) DO UPDATE SET level=MAX(level, excluded.level), code=excluded.code, title=excluded.title, body=excluded.body, at=excluded.at`)
        .run(userId, u.sessionId, u.level, u.code, u.title, u.body, Date.now());
    },
    unread(userId: number) {
      return db.prepare('SELECT session_id, level, code, title, body, at FROM notify_unread WHERE user_id=? ORDER BY at DESC LIMIT 200').all(userId) as Array<{ session_id: string; level: number; code: string; title: string | null; body: string | null; at: number }>;
    },
    /** Seen: one session, or everything when `sessionId` is null. */
    markSeen(userId: number, sessionId: string | null) {
      return (sessionId ? db.prepare('DELETE FROM notify_unread WHERE user_id=? AND session_id=?').run(userId, sessionId) : db.prepare('DELETE FROM notify_unread WHERE user_id=?').run(userId)).changes;
    },
    logKindDecision(d: { userId: number; kind: string; command: string; answer: unknown; confidence?: number | null; probabilities?: unknown; latencyMs?: number | null; device?: string | null; fallback: boolean; state?: unknown }) {
      const r = db.prepare('INSERT INTO decision_log(user_id,kind,command,answer,confidence,probabilities,latency_ms,device,fallback,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(d.userId, d.kind, d.command.slice(0, 4000), json(d.answer), d.confidence ?? null, json(d.probabilities), d.latencyMs ?? null, d.device ?? null, d.fallback ? 1 : 0, d.state === undefined ? null : JSON.stringify(d.state).slice(0, 8000), Date.now());
      return Number(r.lastInsertRowid);
    },
    overrideDecision(userId: number, id: number, p: { finalAgent?: string | null; finalEngine?: string | null; finalModel?: string | null; finalTarget?: string | null; finalAnswer?: unknown }) {
      const r = db.prepare('UPDATE decision_log SET final_agent=COALESCE(?,final_agent), final_engine=COALESCE(?,final_engine), final_model=COALESCE(?,final_model), final_target=COALESCE(?,final_target), outcome=COALESCE(?,outcome) WHERE id=? AND user_id=?')
        .run(p.finalAgent ?? null, p.finalEngine ?? null, p.finalModel ?? null, p.finalTarget ?? null, p.finalAnswer === undefined ? null : JSON.stringify(p.finalAnswer), id, userId);
      if (!r.changes) throw new Error('Decision not found');
    },
    decisionStats(sinceMs: number) {
      return db.prepare('SELECT kind, COUNT(*) AS n, SUM(fallback) AS fallbacks, AVG(latency_ms) AS avg_ms FROM decision_log WHERE created_at>? GROUP BY kind').all(Date.now() - sinceMs) as Array<{ kind: string; n: number; fallbacks: number; avg_ms: number | null }>;
    },
    decisionExportKind(kind: string) {
      return db.prepare('SELECT command, state, answer, COALESCE(final_agent, agent) AS label, final_engine, final_model, probabilities, confidence, fallback, created_at FROM decision_log WHERE kind=? ORDER BY id').all(kind);
    },
    // ---- remote targets ---------------------------------------------------------
    /** The PCs this user may use: their own, then the ones shared with them (`shared_by`; never their default PC). */
    targets(userId: number) {
      const own = db.prepare('SELECT * FROM targets WHERE user_id=? ORDER BY name').all(userId) as TargetRow[];
      const shared = db.prepare(`SELECT t.*, a.username AS shared_by FROM target_shares s JOIN targets t ON t.id=s.target_id JOIN accounts a ON a.id=t.user_id
        WHERE s.user_id=? AND a.active=1 ORDER BY t.name`).all(userId) as TargetRow[];
      return [...own, ...shared.map((t) => ({ ...t, is_default: 0 }))];
    },
    /** The user's own PC (managing it: pairing, policy, consent, sharing, deleting). */
    target(userId: number, id: number) { return db.prepare('SELECT * FROM targets WHERE id=? AND user_id=?').get(id, userId) as TargetRow | undefined; },
    /** A PC the user may use — their own, or one shared with them while the owner's account is active (`shared_by`). */
    targetAccess(userId: number, id: number) {
      const own = m.target(userId, id);
      if (own) return own;
      const shared = db.prepare(`SELECT t.*, a.username AS shared_by FROM target_shares s JOIN targets t ON t.id=s.target_id JOIN accounts a ON a.id=t.user_id
        WHERE s.user_id=? AND s.target_id=? AND a.active=1`).get(userId, id) as TargetRow | undefined;
      return shared ? { ...shared, is_default: 0 } : undefined;
    },
    /** Who the owner shared the PC with. */
    targetShares(ownerId: number, id: number) {
      if (!m.target(ownerId, id)) throw new Error('Target not found');
      return db.prepare('SELECT s.user_id, a.username, s.created_at FROM target_shares s JOIN accounts a ON a.id=s.user_id WHERE s.target_id=? ORDER BY a.username').all(id) as Array<{ user_id: number; username: string; created_at: number }>;
    },
    /** Shares the owner's PC with another account (by username); returns that account's id. */
    shareTarget(ownerId: number, id: number, username: string) {
      if (!m.target(ownerId, id)) throw new Error('Target not found');
      const account = db.prepare('SELECT id FROM accounts WHERE username=? AND active=1').get(username) as { id: number } | undefined;
      if (!account) throw new Error(`사용자 ${username}이(가) 없습니다`);
      if (account.id === ownerId) throw new Error('자기 자신에게는 공유할 수 없습니다');
      db.prepare('INSERT OR IGNORE INTO target_shares(target_id,user_id,created_at) VALUES(?,?,?)').run(id, account.id, Date.now());
      return account.id;
    },
    /** Ends one account's share of the owner's PC (the owner's unshare, or the guest leaving); their chats pinned to it lose the pin. */
    unshareTarget(ownerId: number, id: number, userId: number) {
      if (!m.target(ownerId, id)) throw new Error('Target not found');
      return db.transaction(() => {
        db.prepare('UPDATE session_settings SET target_id=NULL WHERE user_id=? AND target_id=?').run(userId, id);
        return db.prepare('DELETE FROM target_shares WHERE target_id=? AND user_id=?').run(id, userId).changes;
      })();
    },
    /** A pairing code used on a PC another account already owns (2026-12-11): the owner keeps the PC and the code's account
     *  gets it as a share instead. The code's target goes when it was never paired (made for this PC); a re-pair code of
     *  a paired PC only loses its code. Returns the owner's username, or null when the owner's account is not active. */
    shareByPairing(owned: TargetRow, code: TargetRow) {
      const owner = db.prepare('SELECT username FROM accounts WHERE id=? AND active=1').get(owned.user_id) as { username: string } | undefined;
      if (!owner) return null;
      db.transaction(() => {
        db.prepare('INSERT OR IGNORE INTO target_shares(target_id,user_id,created_at) VALUES(?,?,?)').run(owned.id, code.user_id, Date.now());
        if (code.token_hash) {
          db.prepare('UPDATE targets SET pairing_code=NULL,pairing_expires=NULL WHERE id=?').run(code.id);
        } else {
          db.prepare('UPDATE session_settings SET target_id=NULL WHERE target_id=?').run(code.id);
          db.prepare('DELETE FROM targets WHERE id=?').run(code.id);
        }
      })();
      return owner.username;
    },
    targetById(id: number) { return db.prepare('SELECT * FROM targets WHERE id=?').get(id) as TargetRow | undefined; },
    targetByTokenHash(hash: string) { return db.prepare('SELECT * FROM targets WHERE token_hash=?').get(hash) as TargetRow | undefined; },
    targetByPairingCode(code: string) { return db.prepare('SELECT * FROM targets WHERE pairing_code=? AND pairing_expires>?').get(code, Date.now()) as TargetRow | undefined; },
    /** A PC's name as agents write it (`target`): its format, and unique among the owner's PCs (`exceptId`: the PC being renamed). */
    checkTargetName(userId: number, name: string, exceptId?: number) {
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name)) throw new Error('Target name: lowercase letters, digits and dashes, 2-41 chars');
      if (db.prepare('SELECT 1 FROM targets WHERE user_id=? AND name=? AND id!=?').get(userId, name, exceptId ?? -1)) throw new Error(`이미 ${name} 이름의 PC가 있습니다`);
    },
    addTarget(t: { userId: number; name: string; platform?: string | null; tags?: string[]; description?: string; policy?: string; pairingCode: string; pairingExpires: number }) {
      m.checkTargetName(t.userId, t.name);
      if (t.policy && !POLICIES.includes(t.policy)) throw new Error('policy must be full|auto|ask|deny');
      const r = db.prepare('INSERT INTO targets(user_id,name,platform,tags,description,pairing_code,pairing_expires,policy,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(t.userId, t.name, t.platform ?? null, json(t.tags ?? []), (t.description ?? '').slice(0, 600), t.pairingCode, t.pairingExpires, t.policy ?? 'full', Date.now());
      return Number(r.lastInsertRowid);
    },
    updateTarget(userId: number, id: number, p: Partial<{ name: string; description: string; tags: string[]; policy: string; allowedRoots: string[] | null; pairingCode: string | null; pairingExpires: number | null; tokenHash: string | null; platform: string | null; arch: string | null; capabilities: unknown; status: string; lastSeen: number | null }>) {
      const cur = m.target(userId, id); if (!cur) throw new Error('Target not found');
      if (p.policy && !POLICIES.includes(p.policy)) throw new Error('policy must be full|auto|ask|deny');
      // a rename (2026-11-12): agents find the PC by its new name at their next call; the runner keeps the name it paired with for its tray
      if (p.name !== undefined && p.name !== cur.name) m.checkTargetName(userId, p.name, id);
      db.prepare('UPDATE targets SET name=?,description=?,tags=?,policy=?,allowed_roots=?,pairing_code=?,pairing_expires=?,token_hash=?,platform=?,arch=?,capabilities=?,status=?,last_seen=? WHERE id=?')
        .run(p.name ?? cur.name, p.description === undefined ? cur.description : p.description.slice(0, 600), p.tags === undefined ? cur.tags : json(p.tags), p.policy ?? cur.policy,
          p.allowedRoots === undefined ? cur.allowed_roots : json(p.allowedRoots), p.pairingCode === undefined ? cur.pairing_code : p.pairingCode, p.pairingExpires === undefined ? cur.pairing_expires : p.pairingExpires,
          p.tokenHash === undefined ? cur.token_hash : p.tokenHash, p.platform === undefined ? cur.platform : p.platform, p.arch === undefined ? cur.arch : p.arch,
          p.capabilities === undefined ? cur.capabilities : json(p.capabilities), p.status ?? cur.status, p.lastSeen === undefined ? cur.last_seen : p.lastSeen, id);
    },
    /** Makes one PC the account's default for remote work (false: no default). */
    setDefaultTarget(userId: number, id: number, on: boolean) {
      if (!m.target(userId, id)) throw new Error('Target not found');
      db.transaction(() => {
        if (on) db.prepare('UPDATE targets SET is_default=0 WHERE user_id=? AND id!=?').run(userId, id);
        db.prepare('UPDATE targets SET is_default=? WHERE id=? AND user_id=?').run(on ? 1 : 0, id, userId);
      })();
    },
    /** Deletes the owner's PC with what belongs to it (its remote runs and shares; chats pinned to it lose the pin) and
     *  keeps its token's hash for runnerRemoved. Returns the ids of its remote runs (their log files go too). */
    deleteTarget(userId: number, id: number) {
      const t = m.target(userId, id);
      if (!t) return [];
      const runs = (db.prepare('SELECT id FROM remote_runs WHERE target_id=?').all(id) as Array<{ id: number }>).map((r) => r.id);
      db.transaction(() => {
        if (t.token_hash) db.prepare('INSERT OR REPLACE INTO removed_runner_tokens(token_hash,removed_at) VALUES(?,?)').run(t.token_hash, Date.now());
        db.prepare('UPDATE session_settings SET target_id=NULL WHERE target_id=?').run(id);
        db.prepare('DELETE FROM targets WHERE id=? AND user_id=?').run(id, userId);
      })();
      return runs;
    },
    /** This token belonged to a PC that was deleted. */
    runnerRemoved(tokenHash: string) { return Boolean(db.prepare('SELECT 1 FROM removed_runner_tokens WHERE token_hash=?').get(tokenHash)); },
    addRemoteRun(r: { runId?: number | null; targetId: number; userId: number; kind: string; cmd?: string | null; cwd?: string | null; risk?: number | null; approvedBy?: string | null }) {
      const res = db.prepare('INSERT INTO remote_runs(run_id,target_id,user_id,kind,cmd,cwd,risk,approved_by,started_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(r.runId ?? null, r.targetId, r.userId, r.kind, r.cmd?.slice(0, 4000) ?? null, r.cwd ?? null, r.risk ?? null, r.approvedBy ?? null, Date.now());
      return Number(res.lastInsertRowid);
    },
    finishRemoteRun(id: number, p: { exitCode?: number | null; artifacts?: unknown; approvedBy?: string | null }) {
      db.prepare('UPDATE remote_runs SET finished_at=?, exit_code=COALESCE(?,exit_code), artifacts=COALESCE(?,artifacts), approved_by=COALESCE(?,approved_by) WHERE id=?').run(Date.now(), p.exitCode ?? null, json(p.artifacts), p.approvedBy ?? null, id);
    },
    remoteRuns(userId: number, targetId?: number, limit = 50) {
      return db.prepare(`SELECT r.*, t.name AS target_name FROM remote_runs r LEFT JOIN targets t ON t.id=r.target_id WHERE r.user_id=? ${targetId ? 'AND r.target_id=?' : ''} ORDER BY r.id DESC LIMIT ?`).all(...(targetId ? [userId, targetId, limit] : [userId, limit])) as RemoteRunRow[];
    },
    /** Remote runs started during one chat session (through its routed runs) — the mobile result cards. */
    sessionRemoteRuns(userId: number, sessionId: string, limit = 30) {
      return db.prepare('SELECT r.*, t.name AS target_name FROM remote_runs r LEFT JOIN targets t ON t.id=r.target_id JOIN runs u ON u.id=r.run_id WHERE r.user_id=? AND u.user_id=? AND u.session_id=? ORDER BY r.id DESC LIMIT ?').all(userId, userId, sessionId, limit) as RemoteRunRow[];
    },
    remoteRunById(userId: number, id: number) {
      return db.prepare('SELECT r.*, t.name AS target_name FROM remote_runs r LEFT JOIN targets t ON t.id=r.target_id WHERE r.id=? AND r.user_id=?').get(id, userId) as RemoteRunRow | undefined;
    },
    /** exec runs the gateway has not seen finish (a restart in between) — reconciled when the runner says hello. */
    unfinishedRemoteRuns(targetId: number) {
      return db.prepare("SELECT * FROM remote_runs WHERE target_id=? AND kind='exec' AND finished_at IS NULL ORDER BY id").all(targetId) as RemoteRunRow[];
    },
  };
  return m;
}

/** Laya sees "name: hint" per option in a ~192-token head shared by all options; keep hints short. */
export function routingHint(agent: { name: string; hint?: string | null; description: string }) {
  if (agent.hint && agent.hint.trim()) return agent.hint.trim().slice(0, 60);
  const english = agent.description.split(/[.。]/)[0].replace(/[^A-Za-z0-9 /+-]/g, ' ').replace(/\s+/g, ' ').trim();
  return english.split(' ').slice(0, 7).join(' ') || agent.name;
}

export { agentName };
