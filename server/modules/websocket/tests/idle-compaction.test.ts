import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdleCompactionService } from '@/modules/websocket/services/idle-compaction.service.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';

// the service's own timers do not keep a process alive
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

type Overrides = Parameters<typeof createIdleCompactionService>[0];

function setup(opts: { tokens?: number; provider?: LLMProvider; remembered?: boolean; run?: (send: (m: unknown) => void) => Promise<void>; overrides?: Overrides } = {}) {
  const log: string[] = [];
  let endRun = () => {};
  const runtime = {
    run: async (_provider: LLMProvider, command: string, options: Record<string, unknown>, writer: { userId?: unknown; send(data: unknown): void }) => {
      log.push(`run ${command} user=${String(writer.userId)} model=${String(options.model)} attachments=${(options.attachments as unknown[]).length}`);
      if (opts.run) return opts.run((message) => writer.send(message));
      writer.send({ kind: 'complete', exitCode: 0 });
    },
    abort: async () => { log.push('abort'); endRun(); return true; },
  };
  const service = createIdleCompactionService({
    startDelayMs: 0,
    allowed: async () => true,
    memory: {
      collect: async () => { log.push('collect'); return opts.remembered ?? true; },
      activate: () => { log.push('activate'); },
      pick: () => '기억',
    },
    codexContextUse: async () => ({ tokens: opts.tokens ?? 400_000, window: 258_400 }),
    compactCodex: async (_id, _options, memory) => { log.push(`codex ${memory}`); },
    ...opts.overrides,
  });
  const turn = (extra: Partial<NormalizedMessage> = {}, options: Record<string, unknown> = { aidev: {}, model: 'opus', attachments: ['a'] }) => ({
    sessionId: 'chat', provider: opts.provider ?? 'claude' as LLMProvider, command: '다음', options, runtime,
    events: [
      { kind: 'status', text: 'token_budget', tokenBudget: { used: opts.tokens ?? 400_000, total: 1_000_000 } },
      { kind: 'complete', exitCode: 0, ...extra },
    ] as unknown as NormalizedMessage[],
  });
  return { log, service, turn, onAbort: (end: () => void) => { endRun = end; } };
}

test('a large idle chat: its memory is read, then it is compacted with the options of its last turn and no user to notify', async () => {
  const { log, service, turn } = setup();
  await service.afterTurn(turn());
  assert.deepEqual(log, ['collect', 'activate', 'run /compact user=null model=opus attachments=0']);
});

test('Codex: compacted through its own call, with the memory written into the thread', async () => {
  const { log, service, turn } = setup({ provider: 'codex', tokens: 200_000 });
  await service.afterTurn(turn());
  assert.deepEqual(log, ['collect', 'codex 기억']);
});

test('no compaction without the memory, below the limit, or when switched off', async () => {
  const unread = setup({ remembered: false });
  await unread.service.afterTurn(unread.turn());
  assert.deepEqual(unread.log, ['collect']);
  const ahead = setup({ tokens: 200_000 });
  await ahead.service.afterTurn(ahead.turn());
  assert.deepEqual(ahead.log, ['collect'], 'the memory is read ahead of the limit');
  const small = setup({ tokens: 50_000 });
  await small.service.afterTurn(small.turn());
  assert.deepEqual(small.log, []);
  const off = setup({ overrides: { allowed: async () => false } });
  await off.service.afterTurn(off.turn());
  assert.deepEqual(off.log, []);
});

test('a turn that failed, was stopped, hit a limit or was not routed is left alone', async () => {
  for (const end of [{ exitCode: 1 }, { aborted: true }, { usageLimit: { type: 'five_hour', resetsAt: null } }] as Array<Partial<NormalizedMessage>>) {
    const { log, service, turn } = setup();
    await service.afterTurn(turn(end));
    assert.deepEqual(log, []);
  }
  const { log, service, turn } = setup();
  await service.afterTurn(turn({}, { model: 'opus' }));
  assert.deepEqual(log, []);
});

test('stop ends a running compaction and resolves only when it is gone', async () => {
  let started = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  let ended = false;
  const { log, service, turn, onAbort } = setup({
    run: () => new Promise<void>((resolve) => {
      onAbort(() => setTimeout(() => { ended = true; resolve(); }, 30));
      started();
    }),
  });
  void service.afterTurn(turn());
  await running;
  await service.stop('chat');
  assert.equal(ended, true);
  assert.deepEqual(log.slice(-1), ['abort']);
  await service.stop('chat');
});

test('stop before anything started: nothing runs, and a chat waiting in line does not hold up the next', async () => {
  const waiting = setup({ overrides: { startDelayMs: 10_000 } });
  const done = waiting.service.afterTurn(waiting.turn());
  await waiting.service.stop('chat');
  await done;
  assert.deepEqual(waiting.log, []);

  const order: string[] = [];
  let release = () => {};
  const first = new Promise<boolean>((resolve) => { release = () => resolve(true); });
  const { service, turn } = setup({ overrides: { memory: { collect: async (id) => { order.push(id); return id === 'one' ? first : true; }, activate: () => {}, pick: () => '' } } });
  const jobs = ['one', 'two', 'three'].map((sessionId) => service.afterTurn({ ...turn(), sessionId }));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  await service.stop('two');
  assert.deepEqual(order, ['one'], 'one chat at a time');
  release();
  await Promise.all(jobs);
  assert.deepEqual(order, ['one', 'three']);
});
