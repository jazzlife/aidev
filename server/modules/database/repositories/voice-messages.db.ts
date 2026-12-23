import { getConnection } from '@/modules/database/connection.js';

/** One thing said in a chat's voice chat: the user's words, or the voice's reply. `at` is epoch milliseconds. */
export type VoiceMessageRow = { id: string; role: 'user' | 'assistant'; content: string; at: number };

/** What was said by voice in a chat and is in no engine transcript (see VOICE_MESSAGES_TABLE_SCHEMA_SQL). */
export const voiceMessagesDb = {
  list(sessionId: string): VoiceMessageRow[] {
    return getConnection().prepare('SELECT id, role, content, at FROM voice_messages WHERE session_id = ? ORDER BY at, rowid').all(sessionId) as VoiceMessageRow[];
  },

  /** Saving the same id again replaces its text. */
  save(sessionId: string, messages: VoiceMessageRow[]): void {
    const db = getConnection();
    const statement = db.prepare(`
      INSERT INTO voice_messages (session_id, id, role, content, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, id) DO UPDATE SET content = excluded.content
    `);
    db.transaction(() => { for (const message of messages) statement.run(sessionId, message.id, message.role, message.content, message.at); })();
  },

  /** The conversation is cut at `at`: what was said from then on belonged to the part that is gone. */
  deleteFrom(sessionId: string, at: number): void {
    getConnection().prepare('DELETE FROM voice_messages WHERE session_id = ? AND at >= ?').run(sessionId, at);
  },

  /** A whole-conversation fork shows the same conversation. */
  copy(fromSessionId: string, toSessionId: string): void {
    getConnection().prepare('INSERT OR IGNORE INTO voice_messages (session_id, id, role, content, at) SELECT ?, id, role, content, at FROM voice_messages WHERE session_id = ?').run(toSessionId, fromSessionId);
  },
};
