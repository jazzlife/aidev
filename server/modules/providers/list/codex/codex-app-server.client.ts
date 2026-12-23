import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import readline from 'node:readline';

import type { CodexListedModel } from '@/shared/types.js';
import { AppError, codexCliPath } from '@/shared/utils.js';

/**
 * Minimal JSON-RPC client for `codex app-server`.
 *
 * Codex ships two entry points and they expose different things. The
 * `@openai/codex-sdk` this app runs conversations through is a wrapper around
 * `codex exec`, and its whole surface is `startThread` and `resumeThread` —
 * there is no way to branch a thread or to resume one partway. The same
 * binary's `app-server` subcommand speaks JSON-RPC and does have that
 * primitive, `thread/fork`, which is what the Codex IDE clients build their
 * own "fork" and "edit an earlier message" on top of.
 *
 * So this is a second transport to the same CLI, opened only for the
 * operations the SDK cannot express. Everything else still goes through the
 * SDK.
 */

/** How long a single request may take before the child is killed. */
const REQUEST_TIMEOUT_MS = 30_000;

type JsonRpcResponse = {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
  /** Set on a notification, which has no id. */
  method?: string;
  params?: unknown;
};

/**
 * One fork of a Codex thread.
 *
 * `path` is returned by the server rather than reconstructed: the rollout
 * lands in today's date directory, not next to the file it was copied from,
 * so deriving it from the source path would be wrong roughly every day.
 */
export type CodexThreadFork = {
  threadId: string;
  path: string;
};

/**
 * Resolves the `codex` launcher: the newest CLI the platform keeps (codexCliPath — the same one the SDK turns
 * start, so a fork reads the rollouts they wrote), else the one shipped in node_modules.
 *
 * Deliberately not the `codex` on PATH: a machine can have a second, older
 * install of unknown provenance.
 */
function resolveCodexLauncher(): string {
  const managed = codexCliPath();
  if (managed) return managed;
  const require_ = createRequire(import.meta.url);
  try {
    return require_.resolve('@openai/codex/bin/codex.js');
  } catch {
    throw new AppError('The Codex CLI package is not installed, so Codex conversations cannot be branched.', {
      code: 'CODEX_APP_SERVER_UNAVAILABLE',
      statusCode: 501,
    });
  }
}

/**
 * Runs one exchange against a freshly spawned `codex app-server`.
 *
 * A process per operation rather than a pooled long-lived one: the handshake
 * costs a fraction of a second, forking happens at most once per user action,
 * and a shared child would need lifecycle handling — restarts, back-pressure,
 * a crash taking every pending fork with it — for no measurable gain next to
 * the model turn that follows.
 */
async function withAppServer<T>(
  run: (
    call: (method: string, params: unknown) => Promise<unknown>,
    onNotification: (listener: (method: string, params: unknown) => void) => void,
  ) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const launcher = resolveCodexLauncher();
  const child = spawn(process.execPath, [launcher, 'app-server'], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  // The server logs sandbox and skill warnings to stderr on every start. They
  // are not failures and drowning the app log in them helps nobody, so stderr
  // is only kept around to explain a spawn that dies.
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-2000);
  });

  let nextRequestId = 1;
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let exitReason: string | null = null;
  let notify: (method: string, params: unknown) => void = () => {};

  const reader = readline.createInterface({ input: child.stdout });
  reader.on('line', (line) => {
    if (!line.trim()) {
      return;
    }
    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      // A non-JSON banner is not a reply to anything this client asked for.
      return;
    }
    if (typeof message.id !== 'number') {
      if (message.method) notify(message.method, message.params);
      return;
    }
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });

  const failPending = (reason: string) => {
    exitReason = reason;
    for (const resolve of pending.values()) {
      resolve({ error: { message: reason } });
    }
    pending.clear();
  };

  child.on('error', (error) => failPending(error.message));
  const exited = new Promise<void>((resolve) => { child.on('exit', () => resolve()); child.on('error', () => resolve()); });
  child.on('exit', (code, signal) => {
    failPending(`codex app-server exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
  });
  // A child that dies mid-request leaves its pipes broken, and the next write
  // raises EPIPE on the stream rather than at the call site. Without a
  // listener that is an unhandled 'error' event, which takes the whole server
  // down over one failed fork.
  child.stdin?.on('error', (error) => failPending(error.message));
  child.stdout?.on('error', (error) => failPending(error.message));
  child.stderr?.on('error', () => {});

  const call = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (exitReason) {
        reject(new AppError(`Codex app-server is not running: ${exitReason}`, {
          code: 'CODEX_APP_SERVER_UNAVAILABLE',
          statusCode: 502,
        }));
        return;
      }

      const id = nextRequestId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new AppError(`Codex app-server did not answer "${method}" within ${REQUEST_TIMEOUT_MS}ms.`, {
          code: 'CODEX_APP_SERVER_TIMEOUT',
          statusCode: 504,
        }));
      }, REQUEST_TIMEOUT_MS);

      pending.set(id, (response) => {
        clearTimeout(timer);
        if (response.error) {
          reject(new AppError(response.error.message || `Codex app-server rejected "${method}".`, {
            code: 'CODEX_APP_SERVER_ERROR',
            statusCode: 502,
            details: { method, rpcCode: response.error.code },
          }));
          return;
        }
        resolve(response.result);
      });

      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const stopped = new Promise<never>((_, reject) => {
    const stop = () => reject(new Error('Codex app-server call stopped'));
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
  });

  try {
    return await Promise.race([stopped, (async () => {
      // `capabilities` is deliberately empty. `thread/fork` with `lastTurnId` is
      // in the stable protocol; only `beforeTurnId` and the turn-listing methods
      // are gated behind `experimentalApi`, and neither is needed here.
      await call('initialize', {
        clientInfo: { name: 'cloudcli', title: 'CloudCLI', version: '1' },
        capabilities: {},
      });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);

      return run(call, (listener) => { notify = listener; });
    })()]);
  } catch (error) {
    if (error instanceof AppError && exitReason) {
      throw new AppError(`${error.message}${stderr ? ` — ${stderr.trim().split('\n').slice(-1)[0]}` : ''}`, {
        code: error.code,
        statusCode: error.statusCode,
      });
    }
    throw error;
  } finally {
    reader.close();
    child.kill();
    // Codex lets one process write a thread at a time: a turn started before this one is gone is refused.
    await exited;
  }
}

export const codexAppServer = {
  /**
   * The models this CLI offers the signed-in account (`model/list`, every page): what OpenAI serves to this CLI
   * version, so a release that adds a model lists it here first. Used by CodexProviderModels (codex-models.provider.ts).
   */
  async listModels(): Promise<CodexListedModel[]> {
    return withAppServer(async (call) => {
      const models: CodexListedModel[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const result = await call('model/list', cursor ? { cursor } : {}) as { data?: unknown[]; nextCursor?: unknown } | undefined;
        for (const raw of result?.data ?? []) {
          const m = raw as Record<string, unknown>;
          const model = typeof m.model === 'string' ? m.model : typeof m.id === 'string' ? m.id : '';
          if (!model) continue;
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : (e as { reasoningEffort?: unknown })?.reasoningEffort)).filter((e): e is string => typeof e === 'string')
            : [];
          models.push({
            model,
            displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : model,
            description: typeof m.description === 'string' ? m.description : '',
            hidden: m.hidden === true,
            efforts,
            defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
          });
        }
        cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
        if (!cursor) break;
      }
      return models;
    });
  },

  /**
   * Summarizes a thread's earlier turns in place (`/compact`), keeping its id. Resolves once the summary is written;
   * rejects when Codex reports a failure or `signal` stops it — the thread then stays as it was (measured 2026-12-23).
   * Codex rebuilds the thread's opening context from the instructions of the process that compacts it, so
   * `instructions` has to be what the thread was last told: without it the summary would be all that is left.
   * Used by the WebSocket module's idle compaction; the SDK has no call for it.
   */
  async compactThread(input: { threadId: string; cwd: string; model?: string; instructions: string; signal: AbortSignal }): Promise<void> {
    await withAppServer(async (call, onNotification) => {
      const finished = new Promise<void>((resolve, reject) => {
        onNotification((method, params) => {
          if (method !== 'turn/completed') return;
          const turn = (params as { threadId?: string; turn?: { status?: string; error?: { message?: string } } } | undefined);
          if (turn?.threadId !== input.threadId) return;
          if (turn.turn?.status === 'completed') resolve();
          else reject(new Error(turn.turn?.error?.message || `Codex compaction ended as ${turn.turn?.status ?? 'unknown'}`));
        });
      });
      // it can fail before anything below waits for it
      finished.catch(() => {});
      await call('thread/resume', { threadId: input.threadId, cwd: input.cwd, excludeTurns: true, developerInstructions: input.instructions, ...(input.model ? { model: input.model } : {}) });
      await call('thread/compact/start', { threadId: input.threadId });
      await finished;
    }, input.signal);
  },

  /**
   * Adds a developer message to a thread, read by its next turn. A resumed thread keeps the developer instructions it
   * was started with — later ones never reach the model (codex 0.180, measured 2026-12-23) — so this is how the Codex
   * runtime provider tells it what changed. Rejects when `signal` stops it.
   */
  async addInstructions(input: { threadId: string; cwd: string; text: string; signal: AbortSignal }): Promise<void> {
    await withAppServer(async (call) => {
      await call('thread/resume', { threadId: input.threadId, cwd: input.cwd, excludeTurns: true });
      await call('thread/inject_items', {
        threadId: input.threadId,
        items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: input.text }] }],
      });
    }, input.signal);
  },

  /**
   * Copies a thread into a new one that ends at `lastTurnId`, or copies the
   * whole thread when it is omitted.
   *
   * `lastTurnId` is inclusive of the turn it names, which is the same
   * convention the app's edit anchor uses ("the last row to keep").
   *
   * `cwd` decides the working directory recorded in the copy's `session_meta`,
   * and that field is what the session indexer keys a session's project off —
   * omitting it would file every fork under whatever directory this server
   * happens to be running from.
   */
  async forkThread(input: {
    threadId: string;
    lastTurnId?: string;
    cwd: string;
  }): Promise<CodexThreadFork> {
    return withAppServer(async (call) => {
      const result = await call('thread/fork', {
        threadId: input.threadId,
        ...(input.lastTurnId ? { lastTurnId: input.lastTurnId } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      }) as { thread?: { id?: unknown; path?: unknown } } | undefined;

      const threadId = typeof result?.thread?.id === 'string' ? result.thread.id : '';
      const path = typeof result?.thread?.path === 'string' ? result.thread.path : '';
      if (!threadId || !path) {
        throw new AppError('Codex reported a fork without a thread id or transcript path.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      // Confirmed rather than trusted: both callers are about to point a
      // database row at this file, and a row naming a transcript that is not
      // there is a session that can never be opened.
      try {
        await stat(path);
      } catch {
        throw new AppError('Codex reported a fork but wrote no transcript for it.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      return { threadId, path };
    });
  },
};
