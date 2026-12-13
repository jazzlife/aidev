/**
 * The pure parts of runtime-manager's agent CLI updates (docs/aidev/AGENT-AUTO-UPDATE.md): which agents-update.sh
 * command a request asks for, and what its log and state say. Kept apart from runtime-manager.ts so they can be tested
 * without its secrets and Docker socket.
 */
export const AGENT_ENGINES = ['claude', 'codex', 'agy'] as const;
export type AgentsOp = 'update' | 'rollback' | 'pin';

/** The agents-update.sh arguments for one request: update [engine], rollback engine, pin engine version|none. */
export function agentsArgs(op: string, body: { engine?: unknown; version?: unknown }): string[] {
  const engine = body.engine === undefined || body.engine === null ? null : String(body.engine);
  if (engine !== null && !(AGENT_ENGINES as readonly string[]).includes(engine)) throw new Error(`bad engine (${AGENT_ENGINES.join('|')})`);
  if (op === 'update') return engine ? ['update', engine] : ['update'];
  if (!engine) throw new Error(`bad engine: ${op} needs one of ${AGENT_ENGINES.join('|')}`);
  if (op === 'rollback') return ['rollback', engine];
  if (op === 'pin') {
    const version = String(body.version ?? '');
    if (version !== 'none' && !/^[0-9][0-9A-Za-z.+-]{0,39}$/.test(version)) throw new Error('bad version (a release number or none)');
    return ['pin', engine, version];
  }
  throw new Error('bad operation');
}

/** The state the script printed last (`AGENTS_STATE {json}`), when its log has one. */
export function readAgentsLog(log: string): unknown {
  const line = log.replace(/\r/g, '').split('\n').reverse().find((l) => l.startsWith('AGENTS_STATE '));
  if (!line) return null;
  try { return JSON.parse(line.slice('AGENTS_STATE '.length)); } catch { return null; }
}
