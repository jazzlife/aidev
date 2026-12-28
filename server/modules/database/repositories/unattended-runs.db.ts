import { getConnection } from '@/modules/database/connection.js';

export type UnattendedRunRow = {
  provider_session_id: string;
  provider: string;
  /** The folder the engine ran in. */
  run_folder: string;
  jsonl_path: string;
  /** The project whose program ran it; NULL while unknown. */
  project_path: string | null;
};

const COLUMNS = 'provider_session_id, provider, run_folder, jsonl_path, project_path';

/** Conversations programs ran on their own (see UNATTENDED_RUNS_TABLE_SCHEMA_SQL). Used by providers (unattended-runs.service). */
export const unattendedRunsDb = {
  /** Records one run, or updates it: a project once known stays. */
  record(run: UnattendedRunRow): void {
    getConnection().prepare(`
      INSERT INTO unattended_runs (${COLUMNS}) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(provider_session_id, provider) DO UPDATE SET
        run_folder = excluded.run_folder,
        jsonl_path = excluded.jsonl_path,
        project_path = COALESCE(unattended_runs.project_path, excluded.project_path)
    `).run(run.provider_session_id, run.provider, run.run_folder, run.jsonl_path, run.project_path);
  },

  get(providerSessionId: string, provider: string): UnattendedRunRow | null {
    return (getConnection()
      .prepare(`SELECT ${COLUMNS} FROM unattended_runs WHERE provider_session_id = ? AND provider = ?`)
      .get(providerSessionId, provider) as UnattendedRunRow | undefined) ?? null;
  },

  list(): UnattendedRunRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM unattended_runs`).all() as UnattendedRunRow[];
  },

  listByProject(projectPath: string): UnattendedRunRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM unattended_runs WHERE project_path = ?`).all(projectPath) as UnattendedRunRow[];
  },

  remove(providerSessionId: string, provider: string): void {
    getConnection().prepare('DELETE FROM unattended_runs WHERE provider_session_id = ? AND provider = ?').run(providerSessionId, provider);
  },
};
