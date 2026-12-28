import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { projectsDb, sessionsDb, unattendedRunsDb } from '@/modules/database/index.js';
import type { UnattendedRunRow } from '@/modules/database/index.js';
import { findAgentCliParent } from '@/modules/providers/services/agent-cli-launches.service.js';
import type { LLMProvider } from '@/shared/types.js';
import { normalizeProjectPath, PROJECTS_HOME, WORKSPACES_ROOT } from '@/shared/utils.js';

/**
 * Engine runs nobody started from a chat (docs/aidev/ORCHESTRATION-PLAN.md §18.6): a program the user's agents built —
 * a scheduled job, a service — runs `claude -p` or `codex exec` in a folder of its own, often a new one each time.
 * Every such folder used to become a project ("app", "app", …). A run in a folder that is no project is now kept out of
 * the lists and filed (unattended_runs) under the project whose program ran it, and its transcript goes when that
 * project is deleted or when the folder it ran in is gone.
 *
 * A run in a registered project's own folder stays a chat of that project, a CLI a chat's agent ran stays that chat's
 * child (agent-cli-launches), and a CLI the user opened in a terminal is listed as before.
 */

/** What a transcript says about who ran the engine: 'sdk' is also how this server runs its own turns. */
export type EngineEntry = 'program' | 'sdk' | 'person';

type Launcher = { ownTurn: boolean; paths: string[] };

const isInside = (target: string, folder: string) => target === folder || target.startsWith(`${folder}${path.sep}`);

/** Parent process id, from /proc/<pid>/stat: "pid (name) state ppid …", where the name may hold spaces and brackets. */
function parentPid(pid: number): number {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}

/**
 * The processes above the engine now running in `folder`: the folders and files they run from, nearest first. Null when
 * none runs there any more, or without /proc (macOS, Windows). `ownTurn`: this server started the engine itself.
 */
function findLauncher(folder: string): Launcher | null {
  let own: Launcher | null = null;
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
  for (const start of pids) {
    try {
      if (fs.readlinkSync(`/proc/${start}/cwd`) !== folder) continue;
      const launcher: Launcher = { ownTurn: false, paths: [] };
      for (let pid = Number(start); pid > 1 && pid !== process.pid;) {
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((arg) => path.isAbsolute(arg));
        launcher.paths.push(cwd, ...args.map((arg) => path.normalize(arg)));
        const parent = parentPid(pid);
        if (parent === process.pid && cwd === folder) launcher.ownTurn = true;
        pid = parent;
      }
      if (!launcher.ownTurn) return launcher;
      own = launcher;
    } catch {
      // the process ended meanwhile, or is another user's
    }
  }
  return own;
}

/** Pure part (exported for tests): the project a run belongs to — the one around its folder, else its launcher's. */
export function owningProject(projectPaths: string[], folder: string, launcherPaths: string[]): string | null {
  // a project that is the whole home or workspace folder is around everything: it owns nothing by that alone
  const roots = [os.homedir(), WORKSPACES_ROOT, PROJECTS_HOME].map(normalizeProjectPath);
  const nearestFirst = projectPaths.filter((project) => !roots.includes(project)).sort((a, b) => b.length - a.length);
  for (const target of [folder, ...launcherPaths]) {
    const project = nearestFirst.find((candidate) => isInside(target, candidate));
    if (project) return project;
  }
  return null;
}

/**
 * Files a conversation found on disk as an unattended run; false when it is a chat to index as usual.
 * Used by the Claude and Codex session synchronizers, whose transcripts say how the engine was started.
 */
export function fileUnattendedRun(run: {
  provider: LLMProvider;
  providerSessionId: string;
  folder: string;
  jsonlPath: string;
  entry: EngineEntry;
  createdAt?: string;
  updatedAt?: string;
}): boolean {
  const { provider, providerSessionId } = run;
  const folder = normalizeProjectPath(run.folder);
  if (run.entry === 'person' || !folder) return false;

  const filed = unattendedRunsDb.get(providerSessionId, provider);
  if (sessionsDb.getSessionByProviderSessionId(providerSessionId) || projectsDb.getProjectPath(folder)) {
    // a chat, or its folder was made a project since: from now on it goes with that
    if (filed) unattendedRunsDb.remove(providerSessionId, provider);
    return false;
  }
  if (sessionsDb.isProviderSessionHidden(providerSessionId, provider)) return false;

  let project = filed?.project_path ?? null;
  if (!project) {
    const parent = findAgentCliParent(provider, folder, run.createdAt, run.updatedAt);
    if (parent && sessionsDb.getSessionById(parent)) return false;
    const launcher = findLauncher(folder);
    // an SDK run is a program's only when another program is seen running it: else it may be one of this server's own
    if (run.entry === 'sdk' && !filed && (!launcher || launcher.ownTurn)) return false;
    const projects = [...projectsDb.getProjectPaths(), ...projectsDb.getArchivedProjectPaths()].map((row) => row.project_path);
    project = owningProject(projects, folder, launcher?.paths ?? []);
  }
  unattendedRunsDb.record({ provider_session_id: providerSessionId, provider, run_folder: folder, jsonl_path: run.jsonlPath, project_path: project });
  return true;
}

/** Deletes a run's transcript with what the engine keeps beside it, then its record; a failed deletion keeps the record. */
async function deleteRun(run: UnattendedRunRow): Promise<boolean> {
  try {
    await fs.promises.rm(run.jsonl_path, { force: true });
    if (run.provider === 'claude' && run.jsonl_path.endsWith('.jsonl')) {
      // Claude: <folder of the cwd>/<id>.jsonl, and <id>/ for the run's tool results and subagents
      await fs.promises.rm(run.jsonl_path.slice(0, -'.jsonl'.length), { recursive: true, force: true });
      await fs.promises.rmdir(path.dirname(run.jsonl_path)).catch(() => undefined); // only when empty
    }
  } catch (error) {
    console.warn(`[unattended-runs] ${run.jsonl_path} not deleted: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  unattendedRunsDb.remove(run.provider_session_id, run.provider);
  return true;
}

/** Deletes what a project's programs left. Used by Projects (project-delete.service) when a project is deleted for good. */
export async function deleteUnattendedRunsOfProject(projectPath: string): Promise<void> {
  for (const run of unattendedRunsDb.listByProject(normalizeProjectPath(projectPath))) await deleteRun(run);
}

/** Deletes the runs whose folder is gone: nothing can continue them. Used by session-synchronizer.service after a scan. */
export async function deleteUnattendedRunsWithoutFolder(): Promise<number> {
  let deleted = 0;
  for (const run of unattendedRunsDb.list()) {
    const gone = await fs.promises.stat(run.run_folder).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    if (gone && await deleteRun(run)) deleted += 1;
  }
  return deleted;
}
