import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  /** The run's events, without the unsequenced `run_started` every run opens with. */
  get events(): Array<Record<string, unknown>> {
    return this.frames.filter((frame) => frame.kind !== 'run_started');
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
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
}

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 3);
    // The run announces itself first, outside the event log.
    assert.equal(connection.frames[0]?.kind, 'run_started');
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, undefined);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 1);
    assert.equal(connection.frames[2]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[2]?.seq, 2);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The upsert is broadcast without blocking the run: resolving the owning
    // project's display name is async, so let that settle before asserting.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('attachConnection adds a socket without cutting off the ones already watching', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    // A second tab on the same session subscribes mid-run.
    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    assert.deepEqual(firstConnection.events.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('a refreshed tab stops receiving once its old socket is closed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5b', 'opencode', '/workspace/demo');
    const staleConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5b',
      provider: 'opencode',
      providerSessionId: null,
      connection: staleConnection,
      userId: null,
    });
    assert.ok(run);

    // The page reloads: the original socket closes and the fresh one subscribes.
    staleConnection.readyState = 3;
    staleConnection.frames.length = 0;
    const reloadedConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5b', reloadedConnection), true);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'later' });

    assert.deepEqual(staleConnection.frames, []);
    assert.deepEqual(reloadedConnection.frames.map((frame) => frame.content), ['after', 'later']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});

const nextTick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test('a run that completes tells run-settled listeners, after the complete frame', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-10', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const settled: string[] = [];
    const stop = chatRunRegistry.onRunSettled((sessionId) => settled.push(sessionId));

    try {
      const run = chatRunRegistry.startRun({
        appSessionId: 'app-run-10',
        provider: 'claude',
        providerSessionId: null,
        connection,
        userId: null,
      });
      assert.ok(run);
      chatRunRegistry.completeRun('app-run-10', { exitCode: 0 });

      // The listener runs on the next turn of the event loop, once the
      // complete frame has been forwarded.
      assert.deepEqual(settled, []);
      assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
      await nextTick();
      assert.deepEqual(settled, ['app-run-10']);

      // A dropped duplicate complete does not notify twice.
      chatRunRegistry.completeRun('app-run-10', { exitCode: 0 });
      await nextTick();
      assert.deepEqual(settled, ['app-run-10']);
    } finally {
      stop();
    }

    // An unsubscribed listener is not told.
    const again = chatRunRegistry.startRun({
      appSessionId: 'app-run-10',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(again);
    chatRunRegistry.completeRun('app-run-10', { exitCode: 0 });
    await nextTick();
    assert.deepEqual(settled, ['app-run-10']);
  });
});

test('a started run tells its listeners whether it is the chat\'s first turn (no provider session yet)', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-first', 'claude', '/workspace/demo');
    const starts: Array<{ aidevRunId: number | null; firstTurn: boolean }> = [];
    const stop = chatRunRegistry.onRunStarted((_sessionId, start) => starts.push({ aidevRunId: start.aidevRunId, firstTurn: start.firstTurn }));
    try {
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-first', provider: 'claude', providerSessionId: null, connection: null, userId: null, aidevRunId: 51 }));
      chatRunRegistry.completeRun('app-run-first', { exitCode: 0 });
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-first', provider: 'claude', providerSessionId: 'provider-1', connection: null, userId: null, aidevRunId: 52 }));
      assert.deepEqual(starts, [{ aidevRunId: 51, firstTurn: true }, { aidevRunId: 52, firstTurn: false }]);
    } finally {
      stop();
    }
  });
});

test('a settled routed run tells its listeners which aidev run ended and how, with no app watching', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-aidev', 'claude', '/workspace/demo');
    const ends: Array<{ sessionId: string; aidevRunId: number | null; exitCode: number; aborted: boolean }> = [];
    const stop = chatRunRegistry.onRunSettled((sessionId, end) => ends.push({ sessionId, aidevRunId: end.aidevRunId, exitCode: end.exitCode, aborted: end.aborted }));
    try {
      // no socket: the chat is not open anywhere when the turn ends
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-aidev', provider: 'claude', providerSessionId: null, connection: null, userId: null, aidevRunId: 3420 }));
      chatRunRegistry.completeRun('app-run-aidev', { exitCode: 0 });
      // a stopped run, then an unrouted one
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-aidev', provider: 'claude', providerSessionId: null, connection: null, userId: null, aidevRunId: 3421 }));
      chatRunRegistry.completeRun('app-run-aidev', { exitCode: 0, aborted: true });
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-aidev', provider: 'claude', providerSessionId: null, connection: null, userId: null }));
      chatRunRegistry.completeRun('app-run-aidev', { exitCode: 1 });
      // a run cut by the user's next turn is not settled (marked first, as abortActiveRun does)
      const cut = chatRunRegistry.startRun({ appSessionId: 'app-run-aidev', provider: 'claude', providerSessionId: null, connection: null, userId: null, aidevRunId: 3422 });
      assert.ok(cut);
      cut.superseding = true;
      chatRunRegistry.completeRun('app-run-aidev', { exitCode: 0, aborted: true, superseded: true });
      await nextTick();
      assert.deepEqual(ends, [
        { sessionId: 'app-run-aidev', aidevRunId: 3420, exitCode: 0, aborted: false },
        { sessionId: 'app-run-aidev', aidevRunId: 3421, exitCode: 0, aborted: true },
        { sessionId: 'app-run-aidev', aidevRunId: null, exitCode: 1, aborted: false },
      ]);
    } finally {
      stop();
    }
  });
});

test('an interrupting send ends the old run with a superseded complete; a plain abort does not', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-11', 'claude', '/workspace/demo');
    const connection = new FakeConnection();

    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-11',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);
    chatRunRegistry.completeRun('app-run-11', { exitCode: 0, aborted: true, superseded: true });

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-11',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(second);
    chatRunRegistry.completeRun('app-run-11', { exitCode: 0, aborted: true });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 2);
    assert.equal(completes[0]?.aborted, true);
    assert.equal(completes[0]?.superseded, true);
    assert.equal(completes[0]?.success, false);
    assert.equal(completes[1]?.aborted, true);
    assert.equal('superseded' in (completes[1] ?? {}), false);
  });
});

test('a run started from one device streams to another device that has the session open', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-watch', 'claude', '/workspace/demo');
    const desktop = new FakeConnection();
    const phone = new FakeConnection();
    const gone = new FakeConnection();
    chatRunRegistry.watchSession('app-run-watch', phone);
    chatRunRegistry.watchSession('app-run-watch', gone);
    chatRunRegistry.forgetConnection(gone);

    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-watch',
      provider: 'claude',
      providerSessionId: null,
      connection: desktop,
      userId: 'user-1',
    });
    assert.ok(run);
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id', content: 'hi' });

    assert.equal(desktop.frames.length, 2);
    // The phone learns the session is busy before anything streams, so its composer cuts in rather than sending
    // into the run (which the gateway refused with RUN_IN_PROGRESS).
    assert.deepEqual(phone.frames.map((frame) => frame.kind), ['run_started', 'stream_delta']);
    assert.equal(phone.frames[0]?.sessionId, 'app-run-watch');
    assert.equal(gone.frames.length, 0);
  });
});

test('an orchestration turn is found by its aidev run while it runs, and its end carries what it ran with', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-orch', 'claude', '/workspace/demo');
    const conductor = { userId: 1, provider: 'claude', cwd: '/workspace/demo', permissionMode: 'acceptEdits', skipPermissions: false, model: 'fable', effort: 'high', options: { model: 'fable' }, command: 'build it' };
    const ends: Array<{ conductor: unknown; modelLimit: unknown }> = [];
    const stop = chatRunRegistry.onRunSettled((_sessionId, end) => ends.push({ conductor: end.conductor, modelLimit: end.modelLimit }));
    try {
      const run = chatRunRegistry.startRun({ appSessionId: 'app-run-orch', provider: 'claude', providerSessionId: null, connection: null, userId: 1, aidevRunId: 900, conductor });
      assert.ok(run);
      assert.deepEqual(chatRunRegistry.activeConductor(900), { appSessionId: 'app-run-orch', conductor });
      assert.equal(chatRunRegistry.activeConductor(901), null);
      run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-orch', exitCode: 0, aborted: true, modelLimit: { model: 'fable', resetsAt: 123 } });
      assert.equal(chatRunRegistry.activeConductor(900), null);
      // a plain turn records no conductor, and a model limit on its complete is not carried
      assert.ok(chatRunRegistry.startRun({ appSessionId: 'app-run-orch', provider: 'claude', providerSessionId: null, connection: null, userId: 1, aidevRunId: 902 }));
      assert.equal(chatRunRegistry.activeConductor(902), null);
      chatRunRegistry.completeRun('app-run-orch', { exitCode: 0 });
      await nextTick();
      assert.deepEqual(ends, [{ conductor, modelLimit: { model: 'fable', resetsAt: 123 } }, { conductor: null, modelLimit: null }]);
    } finally {
      stop();
    }
  });
});
