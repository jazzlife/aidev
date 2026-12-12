import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

const SESSION_ID = 'background-session';
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

/**
 * A completed turn that left background work running (2026-12-12 Lakmon: a conductor's Gemini worker CLIs) is still
 * working: listed as running, told to the chat, reported processing on subscribe, and a stop ends that work.
 */
test('background work after a turn completes keeps the chat working until it ends or is stopped', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const endProcess: Array<() => void> = [];
  const aborts: string[] = [];
  type RunWriter = { send: (message: unknown) => void; setBackgroundWork: (active: boolean) => void };
  const held: { writer: RunWriter | null } = { writer: null };
  const socket = new EventEmitter() as EventEmitter & { readyState: number; frames: Array<Record<string, unknown>>; send: (data: string) => void };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  const frames = (kind: string) => socket.frames.filter((frame) => frame.kind === kind);

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    handleChatConnection(socket as never, { user: { id: 1 } } as never, {
      runtime: {
        hasRuntime: () => true,
        run: (_provider: string, _command: string, _options: unknown, runWriter: unknown) => {
          held.writer = runWriter as RunWriter;
          return new Promise<void>((resolve) => { endProcess.push(resolve); });
        },
        abort: async (_provider: string, sessionId: string) => { aborts.push(sessionId); endProcess.shift()?.(); return true; },
        resolveToolApproval: () => {},
        getPendingApprovalsForSession: () => [],
      },
    } as never);
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'start the workers' }));
    await settle();
    assert.ok(held.writer);

    // the turn completes, the process is held for the work it left running
    held.writer!.send({ kind: 'complete', sessionId: SESSION_ID, exitCode: 0, provider: 'claude' });
    held.writer!.setBackgroundWork(true);
    await settle();
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
    assert.deepEqual(frames('background_work').map((frame) => frame.active), [true]);
    const listed = chatRunRegistry.listRunningRuns();
    assert.deepEqual(listed.map((run) => [run.sessionId, run.background, run.statusText]), [[SESSION_ID, true, '백그라운드 작업 진행 중']]);

    socket.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();
    const ack = frames('chat_subscribed').at(-1);
    assert.equal(ack?.isProcessing, true);
    assert.equal(ack?.background, true);

    // the user stops it: the held process is stopped, the chat is told, no second `complete`
    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
    await settle();
    assert.deepEqual(aborts, [SESSION_ID]);
    assert.deepEqual(frames('background_work').map((frame) => frame.active), [true, false]);
    assert.equal(frames('complete').length, 1);
    assert.deepEqual(chatRunRegistry.listRunningRuns(), []);
    assert.equal(frames('protocol_error').length, 0);
  } finally {
    for (const end of endProcess) end();
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('the process ending ends the background work, without the runtime saying so', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  const endProcess: Array<() => void> = [];
  type RunWriter = { send: (message: unknown) => void; setBackgroundWork: (active: boolean) => void };
  const held: { writer: RunWriter | null } = { writer: null };
  const socket = new EventEmitter() as EventEmitter & { readyState: number; frames: Array<Record<string, unknown>>; send: (data: string) => void };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    handleChatConnection(socket as never, { user: { id: 1 } } as never, {
      runtime: {
        hasRuntime: () => true,
        run: (_provider: string, _command: string, _options: unknown, runWriter: unknown) => {
          held.writer = runWriter as RunWriter;
          return new Promise<void>((resolve) => { endProcess.push(resolve); });
        },
        abort: async () => true,
        resolveToolApproval: () => {},
        getPendingApprovalsForSession: () => [],
      },
    } as never);
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'go' }));
    await settle();
    held.writer!.send({ kind: 'complete', sessionId: SESSION_ID, exitCode: 0, provider: 'claude' });
    held.writer!.setBackgroundWork(true);
    endProcess.shift()?.();
    await settle();
    assert.deepEqual(socket.frames.filter((frame) => frame.kind === 'background_work').map((frame) => frame.active), [true, false]);
    assert.deepEqual(chatRunRegistry.listRunningRuns(), []);
  } finally {
    for (const end of endProcess) end();
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
