import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

export type ChatLiveRunRow = {
  id: string;
  session_id: string;
  user_id: number | null;
  provider: string;
  started_at: number;
};

/**
 * Chats whose provider process is alive (see CHAT_LIVE_RUNS_TABLE_SCHEMA_SQL). One row per chat: a new run replaces the
 * chat's row, so the end of an earlier run (its process winding down after the new one took over) removes nothing.
 */
export const chatLiveRunsDb = {
  /** A run of the chat started; returns the id its end removes. */
  start(input: { sessionId: string; userId: number | null; provider: string }): string {
    const id = randomUUID();
    getConnection().prepare(`
      INSERT INTO chat_live_runs (id, session_id, user_id, provider, started_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET id = excluded.id, user_id = excluded.user_id, provider = excluded.provider, started_at = excluded.started_at
    `).run(id, input.sessionId, input.userId, input.provider, Date.now());
    return id;
  },

  /** That run's provider process ended; a no-op once a later run of the chat replaced the row. */
  finish(id: string): void {
    getConnection().prepare('DELETE FROM chat_live_runs WHERE id = ?').run(id);
  },

  /** Removes and returns the rows written before `time`: at start-up, the chats whose work the restart cut. */
  takeStartedBefore(time: number): ChatLiveRunRow[] {
    const db = getConnection();
    return db.transaction(() => {
      const rows = db.prepare('SELECT id, session_id, user_id, provider, started_at FROM chat_live_runs WHERE started_at < ? ORDER BY started_at').all(time) as ChatLiveRunRow[];
      db.prepare('DELETE FROM chat_live_runs WHERE started_at < ?').run(time);
      return rows;
    })();
  },
};
