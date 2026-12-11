import { getConnection } from '@/modules/database/connection.js';

export type ChatStopKind = 'cut' | 'failed' | 'limit';

export type ChatStopRow = {
  session_id: string;
  kind: ChatStopKind;
  detail: string | null;
  until: number | null;
  at: number;
};

/** A stop older than this is no longer shown: the user has moved on. */
const SHOWN_FOR_MS = 3 * 24 * 3600_000;

/** Why chats stopped without finishing (see CHAT_STOPS_TABLE_SCHEMA_SQL): one row per chat, the latest stop. */
export const chatStopsDb = {
  set(sessionId: string, stop: { kind: ChatStopKind; detail: string | null; until?: number | null }): void {
    getConnection().prepare(`
      INSERT INTO chat_stops (session_id, kind, detail, until, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET kind = excluded.kind, detail = excluded.detail, until = excluded.until, at = excluded.at
    `).run(sessionId, stop.kind, stop.detail, stop.until ?? null, Date.now());
  },

  /** The chat runs again: whatever stopped it is behind it. */
  clear(sessionId: string): void {
    getConnection().prepare('DELETE FROM chat_stops WHERE session_id = ?').run(sessionId);
  },

  /** Stops still shown, newest first. */
  listRecent(now = Date.now()): ChatStopRow[] {
    return getConnection().prepare('SELECT session_id, kind, detail, until, at FROM chat_stops WHERE at > ? ORDER BY at DESC').all(now - SHOWN_FOR_MS) as ChatStopRow[];
  },
};
