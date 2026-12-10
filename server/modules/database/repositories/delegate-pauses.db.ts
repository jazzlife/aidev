import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

/** subtask | conductor: paused on a usage limit; interrupted: a conductor turn still running, resumed when a restart cut it. */
export type DelegatePauseKind = 'subtask' | 'conductor' | 'interrupted';

export type DelegatePauseRow = {
  id: string;
  user_id: number | null;
  session_id: string;
  parent_run_id: number | null;
  kind: DelegatePauseKind;
  role: string | null;
  engine: string;
  model: string | null;
  effort: string | null;
  task: string | null;
  last_report: string | null;
  resume_options: string;
  limit_kind: 'account' | 'model';
  blocked_until: number | null;
  created_at: number;
  expires_at: number;
};

export type DelegatePauseInput = {
  userId: number | null;
  sessionId: string;
  parentRunId: number | null;
  kind: DelegatePauseKind;
  role: string | null;
  engine: string;
  model: string | null;
  effort: string | null;
  task: string | null;
  lastReport: string | null;
  resumeOptions: Record<string, unknown>;
  limitKind: 'account' | 'model';
  blockedUntil: number | null;
  /** how long the pause is kept when the limit never lifts (ms) */
  ttlMs: number;
};

const COLUMNS = 'id, user_id, session_id, parent_run_id, kind, role, engine, model, effort, task, last_report, resume_options, limit_kind, blocked_until, created_at, expires_at';

/**
 * Paused work of orchestration chats (docs/aidev/ORCHESTRATION-PLAN.md §7). Used only by the aidev-tools pause service.
 */
export const delegatePausesDb = {
  /**
   * Records a pause. The same work paused again — the conductor of a chat, or one sub-task (chat, engine, role, task) —
   * updates its row instead of adding another, keeping its first creation and expiry.
   */
  record(input: DelegatePauseInput): DelegatePauseRow {
    const db = getConnection();
    const now = Date.now();
    const existing = (input.kind !== 'subtask'
      ? db.prepare(`SELECT id FROM delegate_pauses WHERE session_id = ? AND kind = ?`).get(input.sessionId, input.kind)
      : db.prepare(`SELECT id FROM delegate_pauses WHERE session_id = ? AND kind = 'subtask' AND engine = ? AND IFNULL(role, '') = IFNULL(?, '') AND IFNULL(task, '') = IFNULL(?, '')`)
        .get(input.sessionId, input.engine, input.role, input.task)) as { id: string } | undefined;
    const options = JSON.stringify(input.resumeOptions ?? {});
    if (existing) {
      db.prepare(`UPDATE delegate_pauses SET parent_run_id = ?, model = ?, effort = ?, task = ?, last_report = ?, resume_options = ?, limit_kind = ?, blocked_until = ? WHERE id = ?`)
        .run(input.parentRunId, input.model, input.effort, input.task, input.lastReport, options, input.limitKind, input.blockedUntil, existing.id);
      return db.prepare(`SELECT ${COLUMNS} FROM delegate_pauses WHERE id = ?`).get(existing.id) as DelegatePauseRow;
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO delegate_pauses (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.userId, input.sessionId, input.parentRunId, input.kind, input.role, input.engine, input.model, input.effort, input.task, input.lastReport, options, input.limitKind, input.blockedUntil, now, now + input.ttlMs);
    return db.prepare(`SELECT ${COLUMNS} FROM delegate_pauses WHERE id = ?`).get(id) as DelegatePauseRow;
  },

  /** Every pause, oldest first. */
  list(): DelegatePauseRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM delegate_pauses ORDER BY created_at ASC`).all() as DelegatePauseRow[];
  },

  listForSession(sessionId: string): DelegatePauseRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM delegate_pauses WHERE session_id = ? ORDER BY created_at ASC`).all(sessionId) as DelegatePauseRow[];
  },

  count(): number {
    return (getConnection().prepare('SELECT COUNT(*) AS n FROM delegate_pauses').get() as { n: number }).n;
  },

  /** Removes a chat's running-conductor record (its turn settled); true when there was one. */
  deleteInterrupted(sessionId: string): boolean {
    return getConnection().prepare(`DELETE FROM delegate_pauses WHERE session_id = ? AND kind = 'interrupted'`).run(sessionId).changes > 0;
  },

  /** Removes pauses by id; returns how many were removed. */
  delete(ids: string[]): number {
    const db = getConnection();
    const remove = db.prepare('DELETE FROM delegate_pauses WHERE id = ?');
    return db.transaction((list: string[]) => list.reduce((removed, id) => removed + remove.run(id).changes, 0))(ids);
  },
};
