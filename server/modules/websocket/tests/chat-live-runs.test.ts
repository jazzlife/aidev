import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatLiveRunsDb, closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

const SESSION_ID = 'live-run-session';
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

test('a chat run is recorded live until its provider process ends, so a restart in between is reported', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-live-runs-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const endRun: Array<() => void> = [];
  const socket = new EventEmitter() as EventEmitter & { readyState: number; send: (data: string) => void };
  socket.readyState = 1;
  socket.send = () => {};

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    handleChatConnection(socket as never, { user: { id: 3 } } as never, {
      runtime: {
        hasRuntime: () => true,
        // settles only when the provider process ends — after background work, long past the turn's `complete`
        run: () => new Promise<void>((resolve) => { endRun.push(resolve); }),
        abort: async () => true,
        resolveToolApproval: () => {},
        getPendingApprovalsForSession: () => [],
      },
    });
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'long work' }));
    await settle();

    const live = chatLiveRunsDb.takeStartedBefore(Date.now() + 1);
    assert.deepEqual(live.map((row) => [row.session_id, row.user_id, row.provider]), [[SESSION_ID, 3, 'claude']]);

    // the process ends (here after the row was taken): a later run's row goes with its own process end
    endRun.shift()?.();
    await settle();
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'next' }));
    await settle();
    assert.equal(endRun.length, 1);
    endRun.shift()?.();
    await settle();
    assert.deepEqual(chatLiveRunsDb.takeStartedBefore(Date.now() + 1), []);
  } finally {
    for (const end of endRun) end();
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
