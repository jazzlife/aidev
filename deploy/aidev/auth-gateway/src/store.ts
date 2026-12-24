import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { aidevMethods, migrateAidev, agentName, DEFAULT_ENGINES, type AgentRow } from './store-aidev.js';
import { API_KEY_SCOPES, hashApiKey, mintApiKey, type ApiKeyScope } from './api-keys.js';

/** Gateway server and offline administration share this persistent identity store. */
export function openStore(filename: string) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, runtime TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS gateway_sessions (
      sid TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL);
    -- Fingerprint / face sign-in (passkeys.ts): one row = one registered device's public key.
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, name TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_used_at INTEGER);
    -- Scoped API keys (api-keys.ts): a long-lived credential for a program that only needs Laya
    -- decisions. Never a session; only the routes in allows() there are reachable with one.
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES accounts(id),
      name TEXT NOT NULL, scope TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT UNIQUE NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER,
      uses INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER);
    CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id, revoked_at);
    -- Specialist agent catalog: one row = one Claude Agent SDK AgentDefinition.
    -- owner_id NULL = global (seeded or admin), otherwise private to that account.
    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, domain TEXT NOT NULL DEFAULT '', description TEXT NOT NULL, prompt TEXT NOT NULL,
      tools TEXT, model TEXT, max_turns INTEGER,
      owner_id INTEGER REFERENCES accounts(id), source TEXT NOT NULL DEFAULT 'user',
      active INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(name, owner_id));
    -- Every routing decision, for calibration/fine-tuning of Laya and for the UI history.
    CREATE TABLE IF NOT EXISTS decision_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES accounts(id),
      command TEXT NOT NULL, agent TEXT, probability REAL, confidence REAL, needs_new REAL, risk REAL,
      decision TEXT, probabilities TEXT, latency_ms REAL, device TEXT, final_agent TEXT, outcome TEXT,
      created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS decision_log_user ON decision_log(user_id, created_at);
  `);
  migrateAidev(db);
  type Account = { id: number; username: string; password_hash: string; runtime: string; active: number; engines: string; default_engine: string | null; role: string;
    /** set by the administrator (new account, password reset): the next sign-in must choose a new password first */ must_change_password: number };
  const hashPassword = async (password: string) => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${(await derive(password, salt)).toString('hex')}`; };
  const aidev = aidevMethods(db);
  return {
    db,
    ...aidev,
    // ---- specialist agents -------------------------------------------------
    agents(userId: number, includeInactive = false) {
      return db.prepare(`SELECT * FROM agents WHERE (owner_id IS NULL OR owner_id=?) ${includeInactive ? '' : 'AND active=1'} ORDER BY owner_id IS NOT NULL, domain, name`).all(userId) as AgentRow[];
    },
    agent(userId: number, name: string) {
      // a private agent shadows a global one with the same name
      return db.prepare('SELECT * FROM agents WHERE name=? AND (owner_id=? OR owner_id IS NULL) AND active=1 ORDER BY owner_id IS NULL LIMIT 1').get(name, userId) as AgentRow | undefined;
    },
    agentById(id: number) { return db.prepare('SELECT * FROM agents WHERE id=?').get(id) as AgentRow | undefined; },
    addAgent(a: { name: string; domain?: string; description: string; hint?: string | null; prompt: string; tools?: string[] | null; model?: string | null; maxTurns?: number | null; ownerId: number | null; source: string; skills?: string[] | null; mcpServers?: Record<string, unknown> | null }) {
      if (!agentName.test(a.name)) throw new Error('Agent name: lowercase letters, digits and dashes, 2-41 chars');
      if (a.description.length < 10 || a.description.length > 600) throw new Error('Description must be 10-600 characters (it is what the router sees)');
      if (a.prompt.length < 20 || a.prompt.length > 20000) throw new Error('Prompt must be 20-20000 characters');
      const now = Date.now();
      if (a.hint && a.hint.length > 60) throw new Error('hint must be at most 60 characters (4-7 English words)');
      const r = db.prepare('INSERT INTO agents(name,domain,description,prompt,tools,model,max_turns,owner_id,source,created_at,updated_at,skills,mcp_servers,hint) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(a.name, a.domain ?? '', a.description, a.prompt, a.tools ? JSON.stringify(a.tools) : null, a.model ?? null, a.maxTurns ?? null, a.ownerId, a.source, now, now, a.skills ? JSON.stringify(a.skills) : null, a.mcpServers ? JSON.stringify(a.mcpServers) : null, a.hint?.trim() || null);
      const id = Number(r.lastInsertRowid);
      aidev.bumpExamplesVersion();
      db.prepare('INSERT INTO agent_versions(agent_id,version,prompt,tools,model,skills,mcp_servers,changelog,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, 1, a.prompt, a.tools ? JSON.stringify(a.tools) : null, a.model ?? null, a.skills ? JSON.stringify(a.skills) : null, a.mcpServers ? JSON.stringify(a.mcpServers) : null, 'initial', now);
      return id;
    },
    updateAgent(id: number, patch: Partial<{ domain: string; description: string; hint: string | null; prompt: string; tools: string[] | null; model: string | null; maxTurns: number | null; active: number }>) {
      const cur = this.agentById(id); if (!cur) throw new Error('Agent not found');
      if (patch.hint && patch.hint.length > 60) throw new Error('hint must be at most 60 characters');
      const next = { domain: patch.domain ?? cur.domain, description: patch.description ?? cur.description, prompt: patch.prompt ?? cur.prompt,
        tools: patch.tools === undefined ? cur.tools : (patch.tools ? JSON.stringify(patch.tools) : null), model: patch.model === undefined ? cur.model : patch.model,
        max_turns: patch.maxTurns === undefined ? cur.max_turns : patch.maxTurns, active: patch.active ?? cur.active, hint: patch.hint === undefined ? cur.hint : (patch.hint?.trim() || null) };
      db.prepare('UPDATE agents SET domain=?,description=?,prompt=?,tools=?,model=?,max_turns=?,active=?,hint=?,updated_at=? WHERE id=?')
        .run(next.domain, next.description, next.prompt, next.tools, next.model, next.max_turns, next.active, next.hint, Date.now(), id);
      aidev.bumpExamplesVersion();
    },
    /** Seed routing examples for global agents (idempotent: (agent,text) unique). Returns rows added. */
    seedExamples(rows: Array<{ agent: string; text: string; lang?: string | null; task_kind?: string | null }>) {
      let added = 0;
      const byAgent = new Map<string, Array<{ text: string; lang?: string | null; source: string; taskKind?: string | null }>>();
      for (const row of rows) { const list = byAgent.get(row.agent) ?? []; list.push({ text: row.text, lang: row.lang ?? null, source: 'seed', taskKind: row.task_kind ?? null }); byAgent.set(row.agent, list); }
      for (const [name, items] of byAgent) {
        const agent = db.prepare('SELECT id FROM agents WHERE name=? AND owner_id IS NULL').get(name) as { id: number } | undefined;
        if (agent) added += aidev.addExamples(agent.id, items);
      }
      return added;
    },
    /** Insert every seed agent whose name is not yet a global agent (existing rows keep their prompt — except meta agents —; the routing hint, tier floor and turn cap follow the seed). */
    seedAgents(seed: Array<{ name: string; domain: string; description: string; hint?: string; prompt: string; tools?: string[]; model?: string; maxTurns?: number; skills?: string[]; minTier?: number }>) {
      let added = 0;
      db.transaction(() => {
        for (const a of seed) {
          const existing = db.prepare('SELECT id, hint, min_tier, max_turns, source, prompt FROM agents WHERE name=? AND owner_id IS NULL').get(a.name) as { id: number; hint: string | null; min_tier: number | null; max_turns: number | null; source: string; prompt: string } | undefined;
          if (existing) {
            // seeds may gain a routing hint / tier floor after the row was created (migration from older releases)
            if (!existing.hint && a.hint) db.prepare('UPDATE agents SET hint=? WHERE id=?').run(a.hint, existing.id);
            if (existing.min_tier === null && a.minTier !== undefined) db.prepare('UPDATE agents SET min_tier=? WHERE id=?').run(a.minTier, existing.id);
            // a seed row's turn cap follows the seed (2026-10-09: agent-architect 8 → 20); a user-made row of the same name is left alone
            if (existing.source === 'seed' && a.maxTurns !== undefined && existing.max_turns !== a.maxTurns) db.prepare('UPDATE agents SET max_turns=? WHERE id=?').run(a.maxTurns, existing.id);
            // a meta agent's prompt is the platform's contract (its output block is parsed), so a seed meta row follows the
            // seed as a new version (2026-10-10: the server's architect still had its 09-23 prompt — no hint, no examples,
            // no "design only" — and every generated agent came without a routing hint)
            if (existing.source === 'seed' && a.domain === 'meta' && existing.prompt !== a.prompt) this.newAgentVersion(existing.id, { prompt: a.prompt }, 'seed prompt updated');
            continue;
          }
          const id = this.addAgent({ ...a, ownerId: null, source: 'seed' }); added++;
          if (a.minTier !== undefined) db.prepare('UPDATE agents SET min_tier=? WHERE id=?').run(a.minTier, id);
        }
      })();
      return added;
    },
    // ---- routing decisions -------------------------------------------------
    logDecision(d: { userId: number; command: string; agent?: string; probability?: number; confidence?: number; needsNew?: number; risk?: number; decision?: string; probabilities?: unknown; latencyMs?: number; device?: string }) {
      const r = db.prepare('INSERT INTO decision_log(user_id,command,agent,probability,confidence,needs_new,risk,decision,probabilities,latency_ms,device,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(d.userId, d.command.slice(0, 4000), d.agent ?? null, d.probability ?? null, d.confidence ?? null, d.needsNew ?? null, d.risk ?? null, d.decision ?? null, d.probabilities ? JSON.stringify(d.probabilities) : null, d.latencyMs ?? null, d.device ?? null, Date.now());
      return Number(r.lastInsertRowid);
    },
    finalizeDecision(userId: number, id: number, finalAgent: string | null, outcome: string | null) {
      db.prepare('UPDATE decision_log SET final_agent=COALESCE(?,final_agent), outcome=COALESCE(?,outcome) WHERE id=? AND user_id=?').run(finalAgent, outcome, id, userId);
    },
    decisions(userId: number, limit = 100) {
      return db.prepare('SELECT id,command,agent,probability,confidence,needs_new,risk,decision,final_agent,outcome,latency_ms,created_at FROM decision_log WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, Math.min(limit, 1000));
    },
    // Training export: (command, final agent) pairs across all users, for Laya calibration/fine-tune.
    decisionExport() {
      return db.prepare('SELECT command, COALESCE(final_agent, agent) AS label, probability, confidence, decision, created_at FROM decision_log WHERE COALESCE(final_agent, agent) IS NOT NULL ORDER BY id').all();
    },
    account(username: string) { return db.prepare('SELECT * FROM accounts WHERE username=?').get(username) as Account | undefined; },
    accountByRuntime(runtime: string) { return db.prepare('SELECT * FROM accounts WHERE runtime=?').get(runtime) as Account | undefined; },
    session(sid: string) {
      return db.prepare(`SELECT a.* FROM accounts a JOIN gateway_sessions s ON s.user_id=a.id
        WHERE s.sid=? AND s.expires>? AND a.active=1`).get(sid, Date.now()) as Account | undefined;
    },
    issue(userId: number, expires: number) {
      const sid = crypto.randomBytes(32).toString('hex');
      db.prepare('DELETE FROM gateway_sessions WHERE expires<=?').run(Date.now());
      db.prepare('INSERT INTO gateway_sessions VALUES(?,?,?)').run(sid, userId, expires);
      return sid;
    },
    /** Pushes a live session's end out to `expires` (a session in use goes on). */
    extend(sid: string, expires: number) { db.prepare('UPDATE gateway_sessions SET expires=? WHERE sid=? AND expires>?').run(expires, sid, Date.now()); },
    revoke(sid: string) { db.prepare('DELETE FROM gateway_sessions WHERE sid=?').run(sid); },
    // ---- scoped API keys ---------------------------------------------------
    /** Mints a key for `userId`; the token is returned once and never stored. */
    createApiKey(a: { userId: number; name: string; scope: ApiKeyScope; days?: number | null }) {
      const name = a.name.trim();
      if (name.length < 1 || name.length > 60) throw new Error('Key name must be 1-60 characters');
      if (!API_KEY_SCOPES.includes(a.scope)) throw new Error(`Unknown scope (use: ${API_KEY_SCOPES.join(', ')})`);
      if (a.days != null && (!Number.isFinite(a.days) || a.days < 1 || a.days > 3650)) throw new Error('days must be 1-3650, or omitted for a key that does not expire');
      const { token, hash, prefix } = mintApiKey();
      const now = Date.now();
      const expiresAt = a.days == null ? null : now + a.days * 86400_000;
      const id = Number(db.prepare('INSERT INTO api_keys(user_id,name,scope,prefix,hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
        .run(a.userId, name, a.scope, prefix, hash, now, expiresAt).lastInsertRowid);
      return { id, token, prefix, scope: a.scope, name, createdAt: now, expiresAt };
    },
    apiKeys(userId: number) {
      return db.prepare(`SELECT id,name,scope,prefix,created_at,expires_at,last_used_at,uses,revoked_at
        FROM api_keys WHERE user_id=? ORDER BY id DESC`).all(userId) as Array<{ id: number; name: string; scope: string; prefix: string;
          created_at: number; expires_at: number | null; last_used_at: number | null; uses: number; revoked_at: number | null }>;
    },
    /** Revoking is immediate and permanent; the row stays so the key's history is still readable. */
    revokeApiKey(userId: number, id: number) {
      return db.prepare('UPDATE api_keys SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(Date.now(), id, userId).changes > 0;
    },
    /** Resolves a presented token to its owner, or undefined when it is unknown, revoked, expired or the
     *  account is disabled. `last_used_at` is written at most once a minute so a busy key is not a write per call. */
    useApiKey(token: string) {
      const now = Date.now();
      const row = db.prepare(`SELECT k.id AS key_id, k.scope AS scope, k.user_id AS user_id, k.last_used_at AS last_used
        FROM api_keys k JOIN accounts a ON a.id=k.user_id
        WHERE k.hash=? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>?) AND a.active=1`)
        .get(hashApiKey(token), now) as { key_id: number; scope: string; user_id: number; last_used: number | null } | undefined;
      if (!row) return undefined;
      const user = db.prepare('SELECT * FROM accounts WHERE id=?').get(row.user_id) as Account;
      if (row.last_used == null || now - row.last_used > 60_000) db.prepare('UPDATE api_keys SET last_used_at=?, uses=uses+1 WHERE id=?').run(now, row.key_id);
      else db.prepare('UPDATE api_keys SET uses=uses+1 WHERE id=?').run(row.key_id);
      return { keyId: row.key_id, scope: row.scope, user };
    },
    async check(password: string, encoded: string) {
      const [salt, hash] = encoded.split(':');
      const derived = await derive(password, salt);
      const expected = Buffer.from(hash, 'hex');
      return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
    },
    async add(username: string, password: string, runtime: string, active = 1, mustChange = false) {
      if (!/^[a-z0-9_.-]{3,64}$/.test(username) || password.length < 4 || password.length > 256) throw new Error('Use a lowercase username and a password of 4–256 characters');
      db.prepare('INSERT INTO accounts(username,password_hash,runtime,active,must_change_password,engines) VALUES(?,?,?,?,?,?)').run(username, await hashPassword(password), runtime, active, mustChange ? 1 : 0, DEFAULT_ENGINES.join(','));
    },
    /** A new password (the user's own change, or the administrator's reset with `mustChange`); every session ends
     *  and every registered device (passkeys) is forgotten — a reset must lock out whoever had the account. */
    async setPassword(userId: number, password: string, mustChange: boolean) {
      if (password.length < 4 || password.length > 256) throw new Error('password of 4–256 characters');
      const encoded = await hashPassword(password);
      db.transaction(() => {
        db.prepare('UPDATE accounts SET password_hash=?, must_change_password=? WHERE id=?').run(encoded, mustChange ? 1 : 0, userId);
        db.prepare('DELETE FROM gateway_sessions WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM passkeys WHERE user_id=?').run(userId);
      })();
    },
    /** The administrator page's sign-in (app_kv `admin.login`, never in the repository): username + scrypt hash. */
    async setAdminLogin(username: string, password: string) {
      if (!/^[a-z0-9_.-]{3,64}$/.test(username) || password.length < 4 || password.length > 256) throw new Error('admin login: a lowercase username and a password of 4–256 characters');
      db.prepare('INSERT INTO app_kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run('admin.login', JSON.stringify({ username, hash: await hashPassword(password) }));
    },
    remove(username: string) {
      db.transaction(() => {
        db.prepare('DELETE FROM gateway_sessions WHERE user_id IN (SELECT id FROM accounts WHERE username=?)').run(username);
        db.prepare('DELETE FROM accounts WHERE username=?').run(username);
      })();
    },
    disable(username: string) {
      db.transaction(() => {
        db.prepare('DELETE FROM gateway_sessions WHERE user_id IN (SELECT id FROM accounts WHERE username=?)').run(username);
        db.prepare('UPDATE accounts SET active=0 WHERE username=?').run(username);
      })();
    },
  };
}

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (error, hash) => error ? reject(error) : resolve(hash)));
}
