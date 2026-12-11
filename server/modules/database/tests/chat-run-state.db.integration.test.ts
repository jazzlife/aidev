import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { chatLiveRunsDb } from '@/modules/database/repositories/chat-live-runs.db.js';
import { chatStopsDb } from '@/modules/database/repositories/chat-stops.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-live-runs-db-'));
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

test('a later run replaces the chat row, so the earlier run winding down removes nothing', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('chat-a', 'claude', '/workspace/demo', 'A');
    const first = chatLiveRunsDb.start({ sessionId: 'chat-a', userId: 3, provider: 'claude' });
    const second = chatLiveRunsDb.start({ sessionId: 'chat-a', userId: 3, provider: 'claude' });

    chatLiveRunsDb.finish(first);
    assert.deepEqual(chatLiveRunsDb.takeStartedBefore(Date.now() + 1).map((row) => row.id), [second]);
  });
});

test('a finished run leaves nothing; rows from before the given time are taken once', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('chat-done', 'claude', '/workspace/demo', 'Done');
    sessionsDb.createSession('chat-cut', 'codex', '/workspace/demo', 'Cut');
    sessionsDb.createSession('chat-new', 'claude', '/workspace/demo', 'New');
    chatLiveRunsDb.finish(chatLiveRunsDb.start({ sessionId: 'chat-done', userId: 3, provider: 'claude' }));
    chatLiveRunsDb.start({ sessionId: 'chat-cut', userId: null, provider: 'codex' });
    chatLiveRunsDb.start({ sessionId: 'chat-new', userId: 3, provider: 'claude' });
    // chat-new started after the restart: it is the new process's own run
    getConnection().prepare('UPDATE chat_live_runs SET started_at = ? WHERE session_id = ?').run(Date.now() + 60_000, 'chat-new');

    const cut = chatLiveRunsDb.takeStartedBefore(Date.now() + 1);
    assert.deepEqual(cut.map((row) => [row.session_id, row.provider, row.user_id]), [['chat-cut', 'codex', null]]);
    assert.deepEqual(chatLiveRunsDb.takeStartedBefore(Date.now() + 1), []);
    assert.equal(chatLiveRunsDb.takeStartedBefore(Date.now() + 120_000).length, 1);
  });
});

test('deleting the chat removes its row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('chat-gone', 'claude', '/workspace/demo', 'Gone');
    chatLiveRunsDb.start({ sessionId: 'chat-gone', userId: 3, provider: 'claude' });
    getConnection().prepare('DELETE FROM sessions WHERE session_id = ?').run('chat-gone');
    assert.deepEqual(chatLiveRunsDb.takeStartedBefore(Date.now() + 1), []);
  });
});

test('a chat stop is kept until the chat runs again, and an old one is no longer shown', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('chat-stopped', 'claude', '/workspace/demo', 'Stopped');
    sessionsDb.createSession('chat-old', 'claude', '/workspace/demo', 'Old');
    chatStopsDb.set('chat-stopped', { kind: 'failed', detail: 'exit 1' });
    chatStopsDb.set('chat-stopped', { kind: 'limit', detail: null, until: 123 });
    chatStopsDb.set('chat-old', { kind: 'cut', detail: null });
    getConnection().prepare('UPDATE chat_stops SET at = ? WHERE session_id = ?').run(Date.now() - 4 * 24 * 3600_000, 'chat-old');

    assert.deepEqual(chatStopsDb.listRecent().map((row) => [row.session_id, row.kind, row.until]), [['chat-stopped', 'limit', 123]]);
    chatStopsDb.clear('chat-stopped');
    assert.deepEqual(chatStopsDb.listRecent(), []);
  });
});
