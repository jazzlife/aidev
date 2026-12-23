import { getConnection } from '@/modules/database/connection.js';

/** One remembered sentence: `imp` 5 (the user's instruction or decision) … 1; `old` when a later turn made it untrue. */
export type MemoryFact = { t: string; imp: number; old?: boolean };
export type MemoryTurn = { key: string; position: number; title: string; facts: MemoryFact[] };

type TurnRow = { turn_key: string; position: number; title: string; facts: string };

/** A chat's scored facts per turn and the memory text it carries after a compaction (see SESSION_MEMORY_*_SCHEMA_SQL). */
export const sessionMemoryDb = {
  turns(sessionId: string): MemoryTurn[] {
    const rows = getConnection().prepare('SELECT turn_key, position, title, facts FROM session_memory_turns WHERE session_id = ? ORDER BY position').all(sessionId) as TurnRow[];
    return rows.map((row) => ({ key: row.turn_key, position: row.position, title: row.title, facts: JSON.parse(row.facts) as MemoryFact[] }));
  },

  saveTurn(sessionId: string, turn: MemoryTurn): void {
    getConnection().prepare(`
      INSERT INTO session_memory_turns (session_id, turn_key, position, title, facts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, turn_key) DO UPDATE SET position = excluded.position, title = excluded.title, facts = excluded.facts
    `).run(sessionId, turn.key, turn.position, turn.title, JSON.stringify(turn.facts));
  },

  /** The compaction is about to run: the next turn picks the memory it carries. */
  markPending(sessionId: string): void {
    getConnection().prepare(`
      INSERT INTO session_memory (session_id, pending, text) VALUES (?, 1, NULL)
      ON CONFLICT(session_id) DO UPDATE SET pending = 1
    `).run(sessionId);
  },

  state(sessionId: string): { pending: boolean; text: string | null; through: number; recalled: string } | null {
    const row = getConnection().prepare('SELECT pending, text, through, recalled FROM session_memory WHERE session_id = ?').get(sessionId) as { pending: number; text: string | null; through: number; recalled: string } | undefined;
    return row ? { ...row, pending: row.pending === 1 } : null;
  },

  saveText(sessionId: string, text: string, through: number): void {
    getConnection().prepare("UPDATE session_memory SET pending = 0, text = ?, through = ?, recalled = '' WHERE session_id = ?").run(text, through, sessionId);
  },

  addRecalled(sessionId: string, facts: string): void {
    getConnection().prepare("UPDATE session_memory SET recalled = recalled || ? || char(10) WHERE session_id = ?").run(facts, sessionId);
  },

  clear(sessionId: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM session_memory_turns WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM session_memory WHERE session_id = ?').run(sessionId);
  },

  /** A whole-conversation fork starts from the same compacted transcript, so it needs the same memory. */
  copy(fromSessionId: string, toSessionId: string): void {
    const db = getConnection();
    db.prepare('INSERT OR IGNORE INTO session_memory_turns SELECT ?, turn_key, position, title, facts FROM session_memory_turns WHERE session_id = ?').run(toSessionId, fromSessionId);
    db.prepare('INSERT OR IGNORE INTO session_memory SELECT ?, pending, text, through, recalled FROM session_memory WHERE session_id = ?').run(toSessionId, fromSessionId);
  },
};
