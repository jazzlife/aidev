import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadOptions } from '@openai/codex-sdk';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';
import { codexCheckSandboxMode } from '@/shared/index.js';

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'unknown', 'acceptEdits', 'bypassPermissions']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with supported permissions (${permissionMode ?? 'omitted'})`, async (t) => {
      let capturedOptions: ThreadOptions | undefined;
      let capturedPrompt: unknown;
      const messages: unknown[] = [];
      const thread = {
        id: 'native-thread',
        async runStreamed(prompt: unknown) {
          capturedPrompt = prompt;
          return { events: (async function* () {
            yield { type: 'thread.started', thread_id: 'native-thread' };
          })() };
        },
      } as unknown as Thread;

      const start = t.mock.method(Codex.prototype, 'startThread', (options?: ThreadOptions) => {
        capturedOptions = options;
        return thread;
      });
      const resume = t.mock.method(Codex.prototype, 'resumeThread', (id: string, options?: ThreadOptions) => {
        assert.equal(id, 'native-thread');
        capturedOptions = options;
        return thread;
      });
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => resumed ? 'native-thread' : null,
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session' : undefined,
        permissionMode,
        cwd: process.cwd(),
      }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

      assert.equal(start.mock.callCount(), resumed ? 0 : 1);
      assert.equal(resume.mock.callCount(), resumed ? 1 : 0);
      assert.equal(capturedPrompt, 'hey there');
      // where Landlock stands in for bubblewrap (the server's containers) workspace-write cannot run, so it is full access
      const workspaceWrite = codexCheckSandboxMode() !== 'workspace-write' ? 'danger-full-access' : 'workspace-write';
      assert.equal(capturedOptions?.sandboxMode, permissionMode === 'bypassPermissions' ? 'danger-full-access' : workspaceWrite);
      assert.equal(capturedOptions?.approvalPolicy, permissionMode === 'acceptEdits' || permissionMode === 'bypassPermissions' ? 'never' : 'on-request');
      assert.ok(messages.some((message: any) => message.kind === 'complete' && message.exitCode === 0));
      assert.ok(!messages.some((message: any) => message.kind === 'error'));
    });
  }
}

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async (t) => {
    let capturedPrompt: unknown;
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    const thread = {
      id: 'native-thread',
      async runStreamed(prompt: unknown) {
        capturedPrompt = prompt;
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: 'native-thread' };
        })() };
      },
    } as unknown as Thread;

    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, { isWebSocketWriter: true, send: () => {} }, context);

    assert.deepEqual(capturedPrompt, [
      { type: 'text', text: 'Please analyze the attached image(s).' },
      { type: 'local_image', path: imagePath },
    ]);
  });
}

test('Codex abort waits for the aborted exec to exit, so a turn cutting in can resume the thread', async (t) => {
  let execExited = false;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const thread = {
    id: 'native-thread',
    async runStreamed(_prompt: unknown, { signal }: { signal: AbortSignal }) {
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'native-thread' };
        started();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        // the process still prints a line and takes a moment to exit after SIGTERM
        yield { type: 'item.completed', item: { id: 'late', type: 'agent_message', text: 'late' } };
        await new Promise((resolve) => setTimeout(resolve, 50));
        execExited = true;
        throw new Error('Codex Exec exited with signal SIGTERM: ');
      })() };
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'resumeThread', () => thread);
  const forwarded: unknown[] = [];
  const messages: unknown[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => 'native-thread',
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (event) => { forwarded.push(event); return []; },
    isProviderInstalled: async () => true,
  };

  const run = codexRuntime.run('hey', { sessionId: 'app-session-abort', cwd: process.cwd() }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);
  await running;

  assert.equal(await codexRuntime.abort('app-session-abort'), true);
  assert.equal(execExited, true);
  await run;
  assert.ok(!forwarded.some((event: any) => event.itemId === 'late'));
  assert.ok(!messages.some((message: any) => message.kind === 'error' || message.kind === 'complete'));
});

test('Codex drops the Landlock deprecation notice instead of showing it as the turn error', async (t) => {
  const thread = {
    id: 'native-thread',
    async runStreamed() {
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'native-thread' };
        yield { type: 'item.completed', item: { id: 'item_0', type: 'error', message: '`[features].use_legacy_landlock` is deprecated and will be removed soon.' } };
        yield { type: 'item.completed', item: { id: 'item_1', type: 'error', message: 'real problem' } };
      })() };
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'startThread', () => thread);
  const forwarded: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (event) => { forwarded.push(event); return []; },
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey', { cwd: process.cwd() }, { isWebSocketWriter: true, send: () => {} }, context);

  assert.deepEqual(forwarded.filter((event) => event.itemType === 'error').map((event) => event.message.content), ['real problem']);
});

test('a finished Codex turn ends once, with its exit code and the model it ran — not as a bare mid-stream complete', async (t) => {
  const thread = {
    id: 'native-thread',
    async runStreamed() {
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'native-thread' };
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      })() };
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'startThread', () => thread);
  const messages: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    // what the Codex normalizer makes of `turn.completed`
    normalizeMessage: (event: any) => event.type === 'turn_complete' ? [{ kind: 'complete', provider: 'codex' } as any] : [],
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey', { cwd: process.cwd() }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

  const completes = messages.filter((message) => message.kind === 'complete');
  assert.equal(completes.length, 1);
  assert.equal(completes[0].exitCode, 0);
  assert.equal(completes[0].modelVersion, 'test-model');
});
