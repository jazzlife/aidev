import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionMemoryDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { idleCompactionService } from '@/modules/websocket/services/idle-compaction.service.js';

test('every turn ends a running compaction first, carries the memory, and hands the chat over when it is done', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'chat-idle-compaction-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  const { stop, afterTurn } = idleCompactionService;
  const log: string[] = [];
  try {
    sessionsDb.createAppSession('chat', 'claude', directory, 'chat');
    sessionMemoryDb.saveTurn('chat', { key: 'k', position: 0, title: '규칙', facts: [{ t: '커밋은 한글로 쓴다.', imp: 5 }] });
    sessionMemoryDb.markPending('chat');
    idleCompactionService.stop = async (sessionId) => { log.push(`stop ${sessionId}`); };
    idleCompactionService.afterTurn = async (turn) => { log.push(`after ${turn.sessionId} ${turn.events.some((event) => event.kind === 'complete')}`); };
    let exitCode = 0;
    const memories: unknown[] = [];
    const runtime = {
      hasRuntime: () => true,
      run: async (_provider: unknown, command: string, options: { aidev?: { sessionMemory?: unknown } }, writer: { send(data: unknown): void }) => {
        log.push(`run ${command}`);
        memories.push(options.aidev?.sessionMemory);
        writer.send({ kind: 'complete', provider: 'claude', exitCode });
        if (exitCode) throw new Error('failed');
      },
      abort: async () => true,
      resolveToolApproval: () => {},
      getPendingApprovalsForSession: () => [],
    };
    // what a client sends as its memory is replaced by the server's
    const send = (content: string) => runDetachedChatTurn({ sessionId: 'chat', userId: 1, content, options: { aidev: { sessionMemory: '클라이언트가 보낸 것' } } }, { runtime } as never);
    await send('다음');
    exitCode = 1;
    await send('또');
    assert.deepEqual(log, ['stop chat', 'run 다음', 'after chat true', 'stop chat', 'run 또'], 'a failed turn is not followed by a compaction');
    assert.match(JSON.stringify(memories[0]), /커밋은 한글로 쓴다/);
    assert.deepEqual(memories[1], memories[0]);
  } finally {
    Object.assign(idleCompactionService, { stop, afterTurn });
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
});
