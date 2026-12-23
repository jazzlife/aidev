import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('a session written into an archived project leaves the project archived', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-before', 'claude', '/workspace/hidden-project', 'Before');
    projectsDb.updateProjectIsArchived('/workspace/hidden-project', true);

    sessionsDb.createSession('session-after', 'claude', '/workspace/hidden-project', 'After');

    assert.equal(projectsDb.getProjectPath('/workspace/hidden-project')?.isArchived, 1);
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('a child session lives in its parent\'s project: the synchronizer never moves it nor makes a project for its folder', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('chat-1', 'claude', '/workspace/main', 'Main chat');
    // an engine CLI an agent of chat-1 ran in a folder it made
    sessionsDb.createSession('agy-1', 'gemini', '/workspace/assets/review', 'agy prompt', undefined, undefined, null, 'chat-1');
    let child = sessionsDb.getSessionById('agy-1');
    assert.equal(child?.parent_session_id, 'chat-1');
    assert.equal(child?.project_path, '/workspace/main');
    assert.equal(projectsDb.getProjectPath('/workspace/assets/review'), null, 'no project for the agent\'s folder');

    // a later scan of the same conversation: still the child, still in the main project, its name kept
    sessionsDb.createSession('agy-1', 'gemini', '/workspace/assets/review', 'renamed by the indexer');
    child = sessionsDb.getSessionById('agy-1');
    assert.equal(child?.parent_session_id, 'chat-1');
    assert.equal(child?.project_path, '/workspace/main');
    assert.equal(child?.custom_name, 'agy prompt');

    // an app-created chat never becomes anyone's child
    sessionsDb.assignProviderSessionId('chat-1', 'claude-native-1');
    sessionsDb.createSession('claude-native-1', 'claude', '/workspace/main', 'x', undefined, undefined, null, 'agy-1');
    assert.equal(sessionsDb.getSessionById('chat-1')?.parent_session_id, null);
  });
});

test('a sub-task\'s child row is upserted over a row the synchronizer made first', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('chat-1', 'claude', '/workspace/main', 'Main chat');
    sessionsDb.createSession('sub-1', 'codex', '/workspace/main', '## the whole delegated prompt …');
    sessionsDb.upsertChildSession({ sessionId: 'sub-1', provider: 'codex', parentSessionId: 'chat-1', customName: '코드작업 · 구현', model: 'gpt-5', effort: 'high' });
    const child = sessionsDb.getSessionById('sub-1');
    assert.equal(child?.parent_session_id, 'chat-1');
    assert.equal(child?.custom_name, '코드작업 · 구현');
    assert.equal(child?.model, 'gpt-5');
    // continuing it later keeps a name the user gave it
    sessionsDb.updateSessionCustomName('sub-1', 'my name');
    sessionsDb.upsertChildSession({ sessionId: 'sub-1', provider: 'codex', parentSessionId: 'chat-1', customName: '코드작업 · 다음', model: null, effort: null });
    assert.equal(sessionsDb.getSessionById('sub-1')?.custom_name, 'my name');
    assert.equal(sessionsDb.getSessionById('sub-1')?.model, 'gpt-5');
  });
});

test('a platform side turn\'s conversation is never indexed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.hideProviderSession('side-1', 'gemini');
    sessionsDb.createSession('side-1', 'gemini', '/workspace/main', 'verify');
    assert.equal(sessionsDb.getSessionById('side-1'), null);
    assert.equal(projectsDb.getProjectPath('/workspace/main'), null);
    assert.equal(sessionsDb.isProviderSessionHidden('side-1', 'claude'), false, 'per provider');
  });
});

test('lists show children under their chat: hidden at the top, counted on the parent, archived and restored with it', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('chat-1', 'claude', '/workspace/main', 'Main chat');
    sessionsDb.createAppSession('chat-2', 'claude', '/workspace/main', 'Other chat');
    sessionsDb.upsertChildSession({ sessionId: 'sub-1', provider: 'claude', parentSessionId: 'chat-1', customName: 'a', model: null, effort: null });
    sessionsDb.upsertChildSession({ sessionId: 'sub-2', provider: 'gemini', parentSessionId: 'chat-1', customName: 'b', model: null, effort: null });

    const top = () => sessionsDb.getSessionsByProjectPathPage('/workspace/main', 20, 0).map((row) => row.session_id).sort();
    assert.deepEqual(top(), ['chat-1', 'chat-2']);
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/main'), 2);
    assert.equal(sessionsDb.getRecentSessionsPage(20, 0).total, 2);
    assert.deepEqual([...sessionsDb.countChildSessions(['chat-1', 'chat-2']).entries()], [['chat-1', 2]]);
    assert.deepEqual(sessionsDb.getChildSessions('chat-1').map((row) => row.session_id).sort(), ['sub-1', 'sub-2']);

    sessionsDb.updateSessionIsArchived('chat-1', true);
    sessionsDb.setChildSessionsArchived('chat-1', true);
    assert.deepEqual(top(), ['chat-2']);
    assert.deepEqual(sessionsDb.getArchivedSessions().map((row) => row.session_id), ['chat-1'], 'the archive lists the parent only');
    assert.equal(sessionsDb.getChildSessions('chat-1').length, 0);
    assert.equal(sessionsDb.getChildSessions('chat-1', true).length, 2);

    sessionsDb.updateSessionIsArchived('chat-1', false);
    sessionsDb.setChildSessionsArchived('chat-1', false);
    assert.deepEqual(top(), ['chat-1', 'chat-2']);

    // a child whose parent is gone is reachable at the top again
    sessionsDb.deleteSessionById('chat-1');
    assert.deepEqual(top(), ['chat-2', 'sub-1', 'sub-2']);
  });
});

test('an engine run in the temp folder adds neither a chat nor a project', async () => {
  await withIsolatedDatabase(() => {
    const nested = path.join(tmpdir(), 'probe', 'ws');
    sessionsDb.createSession('probe-1', 'claude', tmpdir(), 'OK');
    sessionsDb.createSession('probe-2', 'codex', nested, 'OK');
    assert.deepEqual(sessionsDb.getAllSessions(), []);
    assert.deepEqual(projectsDb.getProjectPaths(), []);

    // a temp folder somebody registered as a project keeps listing its chats
    projectsDb.createProjectPath(nested);
    sessionsDb.createSession('chat-1', 'codex', nested, 'Real chat');
    assert.deepEqual(sessionsDb.getAllSessions().map((session) => session.session_id), ['chat-1']);
  });
});
