import { aidevToolsService, sessionMemoryService } from '@/modules/aidev-tools/index.js';
import { codexAppServer, providerTokenUsageService, resolveCodexModel } from '@/modules/providers/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import type { AnyRecord, LLMProvider, NormalizedMessage, ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * Compacts a large chat while its user reads the answer (docs/aidev/VOICE-GROUP-PLAN.md §4.3).
 *
 * An engine that fills up in the middle of a turn makes the user wait for its compaction (median 87 s, Claude), and a
 * large context slows every answer before that. Here the same conversation is compacted after a turn, in the background;
 * a new command stops it at once and leaves the conversation as it was. Never without the chat's memory
 * (session-memory.service): compacting earlier than the engine would must not lose the user's instructions.
 */

type CompactionRuntime = {
  run(provider: LLMProvider, command: string, options: AnyRecord, writer: ProviderRuntimeWriter): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
};
type FinishedTurn = { sessionId: string; provider: LLMProvider; command: string; options: AnyRecord; events: NormalizedMessage[]; runtime: CompactionRuntime };
type Job = { controller: AbortController; done: Promise<void>; provider: LLMProvider; runtime: CompactionRuntime; runtimeTurn: boolean };
type ContextUse = { tokens: number; window: number };

/** The user may be about to answer: nothing starts before this. */
const START_DELAY_MS = 20_000;
/** From this share of the limit on, the memory is read ahead, so a compaction later starts at once. */
const MEMORY_AHEAD = 0.6;
const STOP_TIMEOUT_MS = 15_000;
const STOP_RETRY_MS = 500;

/**
 * The context size a chat is compacted at, measured 2026-12-23. Claude: short answers take 2.7 s under 200K tokens, 3.6 s
 * past 300K, 5 s past 600K. Codex: 21 s at 242K of its 258K window, 4 s after; it compacts on its own from ~204K. Gemini:
 * no slower at 325K than at 35K, so only what its own compaction would interrupt.
 */
function compactAt(provider: LLMProvider, window: number): number {
  if (provider === 'claude') return 300_000;
  if (provider === 'codex') return (window || 258_400) * 0.7;
  if (provider === 'gemini') return (window || 1_048_576) * 0.6;
  return Infinity;
}

const defaultDependencies = {
  startDelayMs: START_DELAY_MS,
  compactAt,
  // read when called: this module and the providers it imports load each other
  memory: {
    collect: (sessionId: string, signal: AbortSignal): Promise<boolean> => sessionMemoryService.collect(sessionId, signal),
    activate: (sessionId: string): void => sessionMemoryService.activate(sessionId),
    pick: (sessionId: string, command: string): string => sessionMemoryService.pick(sessionId, command),
  },
  allowed: () => aidevToolsService.idleCompactionAllowed(),
  codexContextUse: (sessionId: string): Promise<ContextUse | null> => providerTokenUsageService.getCodexContextUse(sessionId),
  compactCodex: async (sessionId: string, options: AnyRecord, memory: string, signal: AbortSignal): Promise<void> => {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.provider_session_id) throw new Error('the chat has no Codex thread');
    const model = typeof options.model === 'string' && options.model ? options.model : session.model;
    await codexAppServer.compactThread({
      threadId: session.provider_session_id,
      cwd: String(options.cwd || session.project_path || process.cwd()),
      model: await resolveCodexModel(model ?? undefined),
      memory,
      signal,
    });
  },
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Creates the service; tests pass their own dependencies. */
export function createIdleCompactionService(overrides: Partial<typeof defaultDependencies> = {}) {
  const dependencies = { ...defaultDependencies, ...overrides };
  const jobs = new Map<string, Job>();
  // one chat at a time: reading the memory and compacting are model turns of their own
  let previous: Promise<void> = Promise.resolve();

  async function contextUse(turn: FinishedTurn): Promise<ContextUse | null> {
    if (turn.provider === 'codex') return dependencies.codexContextUse(turn.sessionId);
    const budget = turn.events.filter((event) => event.text === 'token_budget').at(-1)?.tokenBudget as { used?: number; total?: number } | undefined;
    return budget?.used ? { tokens: budget.used, window: budget.total ?? 0 } : null;
  }

  /** `/compact` as a turn of the chat with the options of its last one (same model, instructions and tools: a warm cache). */
  async function compactAsTurn(turn: FinishedTurn, job: Job): Promise<void> {
    let failure: string | null = 'ended without a result';
    job.runtimeTurn = true;
    try {
      await turn.runtime.run(turn.provider, '/compact', { ...turn.options, attachments: [], images: [], files: [], resumeAnchorId: undefined, resumeFromScratch: undefined }, {
        // nobody watches this turn: no user, so no notification either
        userId: null,
        // the runtimes send objects only to a writer that says it is one of the app's own (else JSON text)
        isWebSocketWriter: true,
        send(data) {
          const message = data as NormalizedMessage;
          if (message.kind === 'error') failure = String(message.content ?? 'error');
          else if (message.kind === 'complete' && message.exitCode === 0 && failure === 'ended without a result') failure = null;
        },
      });
    } finally {
      job.runtimeTurn = false;
    }
    if (failure) throw new Error(failure);
  }

  async function work(turn: FinishedTurn, job: Job): Promise<void> {
    const { signal } = job.controller;
    await sleep(dependencies.startDelayMs, signal);
    if (signal.aborted) return;
    const use = await contextUse(turn);
    const limit = dependencies.compactAt(turn.provider, use?.window ?? 0);
    if (!use || use.tokens < limit * MEMORY_AHEAD || signal.aborted || !(await dependencies.allowed())) return;

    const before = previous;
    let release = () => {};
    previous = new Promise((resolve) => { release = resolve; });
    try {
      await Promise.race([before, new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); })]);
      if (signal.aborted) return;
      const remembered = await dependencies.memory.collect(turn.sessionId, signal);
      if (!remembered || signal.aborted || use.tokens < limit) return;

      const started = Date.now();
      if (turn.provider === 'codex') {
        await dependencies.compactCodex(turn.sessionId, turn.options, dependencies.memory.pick(turn.sessionId, turn.command), signal);
      } else {
        // before, not after: a stop can land just after the engine wrote its summary, and that chat needs its memory too
        dependencies.memory.activate(turn.sessionId);
        await compactAsTurn(turn, job);
      }
      console.log(`[compaction] ${turn.provider} chat ${turn.sessionId} compacted while idle: ${use.tokens} tokens, ${Date.now() - started} ms`);
    } finally {
      // the next chat waits for the one before this too, when a stop made this one leave the line early
      void before.then(release);
    }
  }

  return {
    /** A turn ended and its provider process is gone: compacts the chat if it is large and stays idle. Never rejects; nobody has to wait for it. */
    afterTurn(turn: FinishedTurn): Promise<void> {
      const end = turn.events.filter((event) => event.kind === 'complete').at(-1);
      // only a routed turn carries the memory (AidevTurnOptions.sessionMemory); one that failed or was stopped goes on
      if (!turn.options.aidev || !end || end.exitCode !== 0 || end.aborted || end.usageLimit || compactAt(turn.provider, 0) === Infinity || jobs.has(turn.sessionId)) return Promise.resolve();
      const job: Job = { controller: new AbortController(), done: Promise.resolve(), provider: turn.provider, runtime: turn.runtime, runtimeTurn: false };
      jobs.set(turn.sessionId, job);
      job.done = work(turn, job).catch((error: unknown) => {
        if (!job.controller.signal.aborted) console.warn('[compaction] not compacted', { sessionId: turn.sessionId, error: error instanceof Error ? error.message : String(error) });
      }).finally(() => { jobs.delete(turn.sessionId); });
      return job.done;
    },

    /** The chat is needed (a new turn, a fork, its deletion): resolves once nothing of it runs any more. */
    async stop(sessionId: string): Promise<void> {
      const job = jobs.get(sessionId);
      if (!job) return;
      job.controller.abort();
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      while (jobs.get(sessionId) === job && Date.now() < deadline) {
        // repeated: an engine still starting up has nothing to stop yet
        if (job.runtimeTurn) await job.runtime.abort(job.provider, sessionId).catch(() => false);
        await Promise.race([job.done, sleep(STOP_RETRY_MS)]);
      }
      if (jobs.get(sessionId) === job) console.warn('[compaction] did not stop in time', { sessionId });
    },
  };
}

/** Used by the chat gateway (every turn, a deleted chat) and by providers (a forked chat). */
export const idleCompactionService = createIdleCompactionService();
