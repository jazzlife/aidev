import assert from 'node:assert/strict';
import { access, appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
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

test('provider session id returns the mapped native id', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-id', 'codex', '/tmp/session-id-copy-project');
    sessionsDb.assignProviderSessionId('app-session-id', 'codex-native-session-id');

    assert.equal(sessionsService.getProviderSessionId('app-session-id'), 'codex-native-session-id');
  });
});

test('app session names use at most four whole words from the initial message', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession(
      'codex',
      '/tmp/session-name-project',
      '  supercalifragilisticexpialidocious\nsecond   third fourth fifth  ',
    );

    assert.equal(result.sessionName, 'supercalifragilisticexpialidocious second third fourth');
    assert.equal(
      sessionsDb.getSessionById(result.sessionId)?.custom_name,
      'supercalifragilisticexpialidocious second third fourth',
    );
  });
});

test('app sessions without message text receive a stable fallback name', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession('claude', '/tmp/attachment-only-project', '  \n ');

    assert.equal(result.sessionName, 'Untitled Session');
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.custom_name, 'Untitled Session');
  });
});

test('provider session id is unavailable until the provider assigns one', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('pending-app-session', 'claude', '/tmp/session-id-copy-project');

    assert.throws(
      () => sessionsService.getProviderSessionId('pending-app-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE' && typedError.statusCode === 409;
      },
    );
  });
});

test('provider session id reports a missing app session', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    assert.throws(
      () => sessionsService.getProviderSessionId('missing-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('recent sessions map project metadata and preserve database pagination', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'older-session',
      'claude',
      '/workspace/recent-project',
      'Older conversation',
      '2026-08-01T08:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    );
    sessionsDb.createSession(
      'newer-session',
      'codex',
      '/workspace/recent-project',
      'Newer conversation',
      '2026-08-01T10:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
    );
    projectsDb.updateCustomProjectName('/workspace/recent-project', 'Recent Project');

    const project = projectsDb.getProjectPath('/workspace/recent-project');
    const page = sessionsService.listRecentSessions(1, 0);

    assert.deepEqual(page, {
      conversations: [{
        sessionId: 'newer-session',
        provider: 'codex',
        projectId: project?.project_id ?? null,
        projectDisplayName: 'Recent Project',
        sessionTitle: 'Newer conversation',
        lastActivity: '2026-08-01T11:00:00.000Z',
        childCount: 0,
      }],
      total: 2,
      hasMore: true,
    });
  });
});

/** One Claude transcript row of user or assistant text, linked by uuid chain. */
function claudeTextRow(
  sessionId: string,
  role: 'user' | 'assistant',
  text: string,
  ordinal: number,
): Record<string, unknown> {
  return {
    type: role,
    uuid: `row-${ordinal}`,
    parentUuid: ordinal === 0 ? null : `row-${ordinal - 1}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
    sessionId,
    message: { role, content: [{ type: 'text', text }] },
  };
}

test('history pages are sliced from the cached full transcript and see appended rows', { concurrency: false }, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-history-'));
  const sessionId = 'claude-history-cache-session';
  const transcriptPath = path.join(transcriptDirectory, `${sessionId}.jsonl`);

  try {
    await withIsolatedDatabase(async () => {
      const rows = [
        claudeTextRow(sessionId, 'user', 'one', 0),
        claudeTextRow(sessionId, 'assistant', 'reply one', 1),
        claudeTextRow(sessionId, 'user', 'two', 2),
        claudeTextRow(sessionId, 'assistant', 'reply two', 3),
      ];
      await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      sessionsDb.createSession(
        sessionId,
        'claude',
        '/workspace/history-cache-project',
        'History cache conversation',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:10.000Z',
        transcriptPath,
      );

      const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(page.total, 4);
      assert.equal(page.hasMore, true);
      assert.deepEqual(page.messages.map((message) => message.content), ['two', 'reply two']);

      // A row appended after the page was cached must appear on the next read.
      await appendFile(
        transcriptPath,
        `${JSON.stringify(claudeTextRow(sessionId, 'user', 'three', 4))}\n`,
        'utf8',
      );
      const refreshed = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(refreshed.total, 5);
      assert.deepEqual(refreshed.messages.map((message) => message.content), ['reply two', 'three']);

      // An older page keeps the tail-offset contract while served from cache.
      const older = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
      assert.deepEqual(older.messages.map((message) => message.content), ['reply one', 'two']);
      assert.equal(older.hasMore, true);
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});

test('running sessions carry their project so lists can mark the project', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    projectsDb.createProjectPath('/tmp/running-project');
    const projectId = projectsDb.getProjectPath('/tmp/running-project')?.project_id;
    assert.ok(projectId);
    sessionsDb.createAppSession('running-session', 'claude', '/tmp/running-project');
    const run = chatRunRegistry.startRun({ appSessionId: 'running-session', provider: 'claude', providerSessionId: null, connection: null, userId: null });
    assert.ok(run);
    try {
      const listed = sessionsService.listRunningSessions().find((entry) => entry.sessionId === 'running-session');
      assert.ok(listed);
      assert.equal(listed.projectPath, '/tmp/running-project');
      assert.equal(listed.projectId, projectId);
    } finally {
      chatRunRegistry.completeRun('running-session', { exitCode: 0 });
    }
  });
});

test('a chat\'s sub-conversations are listed under it and go with it: archived, restored, deleted with their transcripts', { concurrency: false }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sessions-children-'));
  try {
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('chat-1', 'claude', '/workspace/main', 'Main chat');
      const transcript = path.join(dir, 'sub-1.jsonl');
      await writeFile(transcript, '{}\n');
      sessionsDb.upsertChildSession({ sessionId: 'sub-1', provider: 'claude', parentSessionId: 'chat-1', customName: '코드작업 · 구현', model: 'opus', effort: null });
      sessionsDb.createSession('sub-1', 'claude', '/workspace/main', 'ignored', undefined, undefined, transcript);

      const recent = sessionsService.listRecentSessions(20, 0);
      assert.deepEqual(recent.conversations.map((row) => [row.sessionId, row.childCount]), [['chat-1', 1]]);
      assert.deepEqual(sessionsService.listChildSessions('chat-1').map((row) => [row.id, row.provider, row.summary, row.model]), [['sub-1', 'claude', '코드작업 · 구현', 'opus']]);
      assert.equal(sessionsService.getSessionDetailsById('sub-1').parentSessionId, 'chat-1');

      await sessionsService.deleteOrArchiveSessionById('chat-1');
      assert.equal(sessionsDb.getSessionById('sub-1')?.isArchived, 1);
      sessionsService.restoreSessionById('chat-1');
      assert.equal(sessionsDb.getSessionById('sub-1')?.isArchived, 0);

      await sessionsService.deleteOrArchiveSessionById('chat-1', { force: true, deletedFromDisk: true });
      assert.equal(sessionsDb.getSessionById('sub-1'), null);
      await assert.rejects(() => import('node:fs/promises').then((fs) => fs.access(transcript)), 'the child\'s transcript is deleted too');
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deleting a chat stops its run first, and the lines the stopped CLI still writes do not bring the transcript back', { concurrency: false }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sessions-delete-running-'));
  const runtime = providerRegistry.resolveProvider('claude').runtime;
  const realAbort = runtime.abort;
  try {
    await withIsolatedDatabase(async () => {
      const transcript = path.join(dir, 'waiting.jsonl');
      await writeFile(transcript, '{}\n');
      sessionsDb.createAppSession('waiting', 'claude', '/workspace/main', 'Waits for an answer');
      sessionsDb.createSession('waiting', 'claude', '/workspace/main', 'ignored', undefined, undefined, transcript);
      const userId = Number(userDb.createUser('owner', 'hash').id);
      sessionDraftsDb.saveDraft(userId, 'waiting', { text: '', queuedMessage: [{ id: 'q1', content: 'next' }] });

      // a turn waiting for a plan approval: it ends only when aborted, and writes once more on its way out
      let stop = () => {};
      let started = () => {};
      const running = new Promise<void>((resolve) => { started = resolve; });
      const aborted: string[] = [];
      runtime.abort = async (sessionId: string) => { aborted.push(sessionId); stop(); return true; };
      const turn = runDetachedChatTurn({ sessionId: 'waiting', userId, content: 'plan it' }, {
        runtime: {
          hasRuntime: () => true,
          run: async () => {
            await new Promise<void>((resolve) => { stop = resolve; started(); });
            await new Promise((resolve) => { setTimeout(resolve, 50); });
            await appendFile(transcript, '{"last":true}\n');
            throw new Error('aborted');
          },
          abort: async () => false,
          resolveToolApproval: () => {},
          getPendingApprovalsForSession: () => [],
        },
      });
      await running;
      assert.equal(sessionsService.listRunningSessions().length, 1);

      await sessionsService.deleteOrArchiveSessionById('waiting', { force: true, deletedFromDisk: true });
      await turn;

      assert.deepEqual(aborted, ['waiting']);
      assert.deepEqual(sessionsService.listRunningSessions(), [], 'nothing left to keep a deploy waiting');
      assert.equal(sessionsDb.getSessionById('waiting'), null);
      assert.deepEqual(sessionDraftsDb.listQueuedMessages(), []);
      await assert.rejects(() => access(transcript));
    });
  } finally {
    runtime.abort = realAbort;
    chatRunRegistry.clearAll();
    await rm(dir, { recursive: true, force: true });
  }
});
