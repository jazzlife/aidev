import assert from 'node:assert/strict';
import test from 'node:test';

import { stopQuery } from '@/modules/providers/list/claude/claude-runtime.provider.js';

/** A query whose CLI answers its control requests with `answer`, recording what it was asked. */
function fakeQuery(answer: () => Promise<void>) {
  const calls: string[] = [];
  return {
    calls,
    releaseInput: () => { calls.push('release'); },
    instance: {
      stopTask: (id: string) => { calls.push(`stopTask ${id}`); return answer(); },
      interrupt: () => { calls.push('interrupt'); return answer(); },
      close: () => { calls.push('close'); },
    },
  };
}

test('a CLI that answers is stopped by its own means, background tasks first', async () => {
  const { calls, instance, releaseInput } = fakeQuery(() => Promise.resolve());
  await stopQuery(instance, { tasks: ['t1', 't2'], releaseInput });
  assert.deepEqual(calls, ['stopTask t1', 'stopTask t2', 'interrupt', 'release']);
});

// Its stdin was closed after the hold: the SDK drops the request and the promise waits for the process to exit.
test('a CLI that never answers is closed instead of being waited for', async () => {
  const held = fakeQuery(() => new Promise(() => {}));
  await stopQuery(held.instance, { tasks: ['t1', 't2'], releaseInput: held.releaseInput, answerTimeoutMs: 10 });
  assert.deepEqual(held.calls, ['stopTask t1', 'release', 'close']);

  const running = fakeQuery(() => new Promise(() => {}));
  await stopQuery(running.instance, { releaseInput: running.releaseInput, answerTimeoutMs: 10 });
  assert.deepEqual(running.calls, ['interrupt', 'release', 'close']);
});

test('a task that cannot be stopped does not keep the turn from being stopped', async () => {
  const { calls, instance, releaseInput } = fakeQuery(() => Promise.resolve());
  instance.stopTask = (id) => { calls.push(`stopTask ${id}`); return Promise.reject(new Error('no such task')); };
  await stopQuery(instance, { tasks: ['t1'], releaseInput });
  assert.deepEqual(calls, ['stopTask t1', 'interrupt', 'release']);
});
