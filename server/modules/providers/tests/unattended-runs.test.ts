import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, unattendedRunsDb } from '@/modules/database/index.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import {
  deleteUnattendedRunsOfProject,
  deleteUnattendedRunsWithoutFolder,
  owningProject,
} from '@/modules/providers/services/unattended-runs.service.js';

/** A home of its own, with the project "study" registered. Not in the temp folder, whose runs are never listed. */
async function withHome(run: (home: string, project: string) => Promise<void>): Promise<void> {
  const home = await realpath(await mkdtemp(path.join(process.cwd(), '.unattended-test-')));
  const previous = { database: process.env.DATABASE_PATH, homedir: os.homedir };
  closeConnection();
  process.env.DATABASE_PATH = path.join(home, 'auth.db');
  (os as { homedir: () => string }).homedir = () => home;
  await initializeDatabase();
  try {
    const project = path.join(home, 'workspaces', 'study');
    await mkdir(project, { recursive: true });
    projectsDb.createProjectPath(project);
    await run(home, project);
  } finally {
    closeConnection();
    (os as { homedir: () => string }).homedir = previous.homedir;
    if (previous.database === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous.database;
    await rm(home, { recursive: true, force: true });
  }
}

async function claudeRun(home: string, id: string, cwd: string, entrypoint: string): Promise<string> {
  const file = path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
  await mkdir(path.join(path.dirname(file), id, 'tool-results'), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(file, `${JSON.stringify({ type: 'user', sessionId: id, cwd, entrypoint, message: { role: 'user', content: 'hi' } })}\n`);
  return file;
}

const projectPaths = () => projectsDb.getProjectPaths().map((row) => row.project_path);

test('a run inside a project makes no project of its own and is deleted with that project', async () => {
  await withHome(async (home, project) => {
    const folder = path.join(project, '.check', 'runs', 'r1', 'app');
    const file = await claudeRun(home, 'run-1', folder, 'sdk-cli');

    assert.equal(await new ClaudeSessionSynchronizer().synchronizeFile(file), null);
    assert.deepEqual(projectPaths(), [project]);
    assert.equal(sessionsDb.getSessionById('run-1'), null);
    assert.equal(unattendedRunsDb.get('run-1', 'claude')?.project_path, project);

    await deleteUnattendedRunsOfProject(project);
    assert.ok(!existsSync(path.dirname(file)), 'transcript, side files and their folder are gone');
    assert.deepEqual(unattendedRunsDb.list(), []);
  });
});

test('a run whose folder is gone is deleted; one whose folder is there stays', async () => {
  await withHome(async (home) => {
    const gone = path.join(home, '.live', 'runs', 'r1', 'app');
    const kept = path.join(home, '.live', 'runs', 'r2', 'app');
    const goneFile = await claudeRun(home, 'run-1', gone, 'sdk-cli');
    const keptFile = await claudeRun(home, 'run-2', kept, 'sdk-cli');
    assert.equal(await new ClaudeSessionSynchronizer().synchronize(), 0);
    assert.equal(unattendedRunsDb.list().length, 2);

    await rm(path.dirname(gone), { recursive: true });
    assert.equal(await deleteUnattendedRunsWithoutFolder(), 1);
    assert.ok(!existsSync(goneFile));
    assert.ok(existsSync(keptFile));
    assert.deepEqual(unattendedRunsDb.list().map((run) => run.provider_session_id), ['run-2']);
  });
});

test('codex exec is filed the same way', async () => {
  await withHome(async (home, project) => {
    const file = path.join(home, '.codex', 'sessions', 'rollout-1.jsonl');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1', cwd: path.join(project, 'runs', 'app'), originator: 'codex_exec', source: 'exec' } })}\n`);

    assert.equal(await new CodexSessionSynchronizer().synchronizeFile(file), null);
    assert.deepEqual(projectPaths(), [project]);
    assert.equal(unattendedRunsDb.get('thread-1', 'codex')?.project_path, project);
  });
});

test('what was listed before still is: a terminal chat, an SDK chat no program explains, a run in a project folder', async () => {
  await withHome(async (home, project) => {
    const other = path.join(home, 'other');
    const restored = path.join(home, 'restored');
    const claude = new ClaudeSessionSynchronizer();
    assert.equal(await claude.synchronizeFile(await claudeRun(home, 'person', other, 'cli')), 'person');
    assert.equal(await claude.synchronizeFile(await claudeRun(home, 'sdk', restored, 'sdk-ts')), 'sdk');
    assert.equal(await claude.synchronizeFile(await claudeRun(home, 'job', project, 'sdk-cli')), 'job');
    assert.deepEqual(projectPaths().sort(), [other, restored, project].map(String).sort());
    assert.deepEqual(unattendedRunsDb.list(), []);
  });
});

test('a run folder registered as a project later takes its run as a chat', async () => {
  await withHome(async (home, project) => {
    const folder = path.join(project, 'runs', 'app');
    const file = await claudeRun(home, 'run-1', folder, 'sdk-cli');
    const claude = new ClaudeSessionSynchronizer();
    assert.equal(await claude.synchronizeFile(file), null);

    projectsDb.createProjectPath(folder);
    assert.equal(await claude.synchronizeFile(file), 'run-1');
    assert.deepEqual(unattendedRunsDb.list(), []);
  });
});

test('the owner is the nearest project around the folder, else the launcher\'s; a home folder owns nothing', () => {
  const home = os.homedir();
  const study = path.join(home, 'work', 'Study');
  const nested = path.join(study, 'nested');
  const projects = [home, study, nested];
  assert.equal(owningProject(projects, path.join(nested, 'run'), []), nested);
  assert.equal(owningProject(projects, path.join(home, '.live', 'app'), ['/tmp', path.join(study, 'worker.mjs')]), study);
  assert.equal(owningProject(projects, path.join(home, '.live', 'app'), [`${study}-other/worker.mjs`]), null);
});

test('a program running outside its project is traced to it', { skip: process.platform !== 'linux' }, async () => {
  await withHome(async (home, project) => {
    const folder = path.join(home, '.live', 'runs', 'r1', 'app');
    const cliFile = await claudeRun(home, 'cli-run', folder, 'sdk-cli');
    const sdkFile = await claudeRun(home, 'sdk-run', folder, 'sdk-ts');
    const worker = path.join(project, 'worker.cjs');
    await writeFile(worker, `
      const child = require('node:child_process').spawn('sleep', ['30'], { cwd: process.argv[2] });
      child.on('spawn', () => console.log('up'));
      process.on('SIGTERM', () => { child.kill(); process.exit(); });
    `);
    const launcher = spawn(process.execPath, [worker, folder], { cwd: '/', stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve) => { launcher.stdout.once('data', resolve); });
      const claude = new ClaudeSessionSynchronizer();
      assert.equal(await claude.synchronizeFile(cliFile), null);
      assert.equal(await claude.synchronizeFile(sdkFile), null);
      assert.deepEqual(unattendedRunsDb.list().map((run) => run.project_path), [project, project]);
    } finally {
      launcher.kill();
    }
  });
});
