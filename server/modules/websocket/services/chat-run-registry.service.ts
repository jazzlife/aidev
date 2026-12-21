import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import type {
  ConductorTurn,
  LLMProvider,
  NormalizedMessage,
  ProviderModelLimit,
  ProviderUsageLimit,
  RealtimeClientConnection,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 */
type ChatRun = {
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
  /**
   * A turn the user cut in with is replacing this run (set before the abort).
   * However the run then ends — the abort, or its own `complete` racing it —
   * its `complete` is flagged `superseded` and does not count as the session
   * going idle, so the queue cannot take the session before that turn starts.
   */
  superseding?: boolean;
  /** The Nado AI Dev run this turn was routed as (`options.aidev.runId`), or null for an unrouted turn. */
  aidevRunId: number | null;
  /** An orchestration chat's turn (aidev payload `delegation: true`): what it ran with; null for every other turn. */
  conductor: ConductorTurn | null;
  /** The model the turn runs on as the composer sent it (null: the provider's default) — the chat list's "who works". */
  model: string | null;
  /** The provider's last event: the chat list tells a turn that went quiet for long. */
  lastEventAt: number;
  /**
   * The turn completed but its provider process is held open for background work it left running (a Claude turn's
   * background agents and shells, e.g. an orchestration conductor's worker CLIs). The chat is still working: listed as
   * running, reported processing on subscribe, and a stop ends that work.
   */
  background: boolean;
  /**
   * Settles once the provider process is gone, which can be after the run's `complete` (an abort reports it at once).
   * Until then the CLI may still write the transcript. Unset while the run has not reached its runtime yet.
   */
  processEnded?: Promise<unknown>;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * The activity line a chat shows while its completed turn's background work runs (the chat view, the list). Also used
 * by the chat handler's subscribe ack.
 */
export const BACKGROUND_WORK_STATUS_TEXT = '백그라운드 작업 진행 중';

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();

/**
 * The sockets that have each session open (they sent `chat.subscribe` for it),
 * by app session id. A run used to stream only to the socket that sent its
 * turn, so a conversation open on the phone stayed silent while the desktop
 * asked and got answered in it; every new run now starts with these sockets
 * in its audience too. Closed sockets are dropped when they disconnect.
 */
const sessionWatchers = new Map<string, Set<RealtimeClientConnection>>();

/**
 * How a settled run ended: its terminal `complete`, plus the routed aidev run
 * it was (null when unrouted).
 */
type RunEnd = {
  aidevRunId: number | null;
  exitCode: number;
  aborted: boolean;
  usageLimit: ProviderUsageLimit | null;
  /** orchestration turns only (ORCHESTRATION-PLAN §7.3–7.4): what the turn ran with, and one model's own share refusing it */
  conductor: ConductorTurn | null;
  modelLimit: ProviderModelLimit | null;
  /** the concrete model the turn ran (the provider's `complete`), for the gateway's per-version tier learning */
  modelVersion: string | null;
};

/**
 * Told the moment a run flips to `completed`, with the app session id and how
 * it ended. The scheduled-messages dispatcher listens so the next queued turn
 * for that session starts right away instead of on its 30-second poll; the
 * server entry reports a routed run's end to the aidev gateway from here.
 */
type RunSettledListener = (appSessionId: string, end: RunEnd) => void;
const runSettledListeners = new Set<RunSettledListener>();
/** A run started: what it was routed as, and whether it is the chat's first turn (no provider session yet). */
type RunStartedListener = (appSessionId: string, start: { aidevRunId: number | null; conductor: ConductorTurn | null; firstTurn: boolean }) => void;
const runStartedListeners = new Set<RunStartedListener>();

function notifyRunSettled(appSessionId: string, end: RunEnd): void {
  // Deferred so the terminal `complete` frame is on the wire before a
  // listener starts the session's next run and that run's events follow it.
  setImmediate(() => {
    for (const listener of runSettledListeners) {
      try {
        listener(appSessionId, end);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ChatRunRegistry] Run-settled listener failed', { appSessionId, error: message });
      }
    }
  });
}

function evictRunLater(appSessionId: string): void {
  const timer = setTimeout(() => {
    const run = runs.get(appSessionId);
    if (run && run.status === 'completed') {
      // still working in the background: kept (and listed) until that ends
      if (run.background) return;
      runs.delete(appSessionId);
    }
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Marks a completed run's background work as started or ended and tells the chat's watchers. Only the chat's current
 * run speaks for it: a run a newer turn replaced is not announced (the newer run is what the chat shows).
 */
function setRunBackground(run: ChatRun, active: boolean): void {
  // background work only follows a completed turn; a running turn is already "working"
  const next = active && run.status === 'completed';
  if (run.background === next) return;
  run.background = next;
  if (runs.get(run.appSessionId) !== run) return;
  run.writer.announceBackgroundWork(run.appSessionId, next, BACKGROUND_WORK_STATUS_TEXT);
  // ended long after the turn: the retention window has passed, so the run goes now
  if (!next && run.completedAt && Date.now() - run.completedAt >= COMPLETED_RUN_RETENTION_MS) runs.delete(run.appSessionId);
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;
  run.lastEventAt = Date.now();

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    seq: run.lastSeq,
  };

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    evictRunLater(run.appSessionId);
    if (run.superseding) {
      outbound.superseded = true;
    } else {
      notifyRunSettled(run.appSessionId, {
        aidevRunId: run.aidevRunId,
        exitCode: typeof message.exitCode === 'number' ? message.exitCode : 1,
        aborted: message.aborted === true,
        usageLimit: message.usageLimit ?? null,
        conductor: run.conductor,
        modelLimit: run.conductor ? message.modelLimit ?? null : null,
        modelVersion: typeof message.modelVersion === 'string' ? message.modelVersion : null,
      });
    }
  }

  run.events.push(outbound);
  if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
    run.events.splice(0, run.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
  }

  return outbound;
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one nobody is watching
     * — a scheduled message fires with no browser attached. The writer's event
     * buffer still records everything, so a client that subscribes later
     * replays the run from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
    /** The aidev run this turn was routed as, when it was. */
    aidevRunId?: number | null;
    /** An orchestration chat's turn: what it runs with (ORCHESTRATION-PLAN §6.3). */
    conductor?: ConductorTurn | null;
    model?: string | null;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    const run: ChatRun = {
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: 'running',
      lastSeq: 0,
      events: [],
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
      aidevRunId: input.aidevRunId ?? null,
      conductor: input.conductor ?? null,
      model: input.model ?? null,
      lastEventAt: Date.now(),
      background: false,
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
      onBackgroundWork: (active) => setRunBackground(run, active),
    });

    // Every other client with this conversation open sees the run live as well.
    for (const watcher of sessionWatchers.get(input.appSessionId) ?? []) {
      run.writer.updateWebSocket(watcher);
    }

    runs.set(input.appSessionId, run);
    for (const listener of runStartedListeners) {
      try {
        listener(input.appSessionId, { aidevRunId: run.aidevRunId, conductor: run.conductor, firstTurn: !input.providerSessionId });
      } catch (error) {
        console.warn('[ChatRuns] run-started listener failed:', error instanceof Error ? error.message : error);
      }
    }
    // A run its watchers did not send themselves (the queue, a schedule,
    // another device) used to stream into a composer that still believed the
    // session idle, so the user's cut-in went out as a plain send and was
    // refused with RUN_IN_PROGRESS.
    run.writer.announceRunStarted(input.appSessionId);
    return run;
  },

  /**
   * Records that a socket has a session open, so runs started later — from
   * another device, or a scheduled message — stream to it too. Called for
   * every `chat.subscribe`, running or not.
   */
  watchSession(appSessionId: string, connection: RealtimeClientConnection): void {
    let watchers = sessionWatchers.get(appSessionId);
    if (!watchers) {
      watchers = new Set();
      sessionWatchers.set(appSessionId, watchers);
    }
    watchers.add(connection);
  },

  /** Forgets a socket that disconnected, for every session it was watching. */
  forgetConnection(connection: RealtimeClientConnection): void {
    for (const [appSessionId, watchers] of sessionWatchers) {
      watchers.delete(connection);
      if (watchers.size === 0) {
        sessionWatchers.delete(appSessionId);
      }
    }
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  /** True while a run is going, or while a turn that cut in is about to replace it. */
  isProcessing(appSessionId: string): boolean {
    const run = runs.get(appSessionId);
    return run?.status === 'running' || run?.superseding === true;
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
    model: string | null;
    lastEventAt: number;
    /** working on background work its completed turn left running (see ChatRun.background) */
    background: boolean;
    /** the activity line for background work (a running turn's own comes from its stream) */
    statusText?: string;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running' || run.background)
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
        model: run.model,
        lastEventAt: run.lastEventAt,
        background: run.background,
        ...(run.background ? { statusText: BACKGROUND_WORK_STATUS_TEXT } : {}),
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` for replay.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    return run.events.filter((event) => typeof event.seq === 'number' && event.seq > afterSeq);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean; superseded?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * The orchestration turn routed as aidev run `aidevRunId`, while it is its chat's current run: its chat and what it runs
   * with. Null once the run ended, was replaced (a turn the user cut in with) or was no orchestration turn. Used by
   * aidev-tools' delegate_task (through server/index.ts) to find the conductor of a sub-task and to stop the sub-task
   * when the conductor's run is over.
   */
  activeConductor(aidevRunId: number): { appSessionId: string; conductor: ConductorTurn } | null {
    for (const run of runs.values()) {
      if (run.aidevRunId === aidevRunId && run.conductor && run.status === 'running' && !run.superseding) {
        return { appSessionId: run.appSessionId, conductor: run.conductor };
      }
    }
    return null;
  },

  /**
   * Subscribes to run completions (every provider, every session); returns the
   * unsubscribe function. Used by the scheduled-messages dispatcher to send
   * the next queued turn as soon as the session is idle.
   */
  /**
   * Subscribes to run starts (every provider, every session); returns the unsubscribe function. Used by server/index.ts
   * to record an orchestration chat's running conductor turn, so a restart that cuts it resumes the chat (§18.3 L8).
   */
  onRunStarted(listener: RunStartedListener): () => void {
    runStartedListeners.add(listener);
    return () => {
      runStartedListeners.delete(listener);
    };
  },

  onRunSettled(listener: RunSettledListener): () => void {
    runSettledListeners.add(listener);
    return () => {
      runSettledListeners.delete(listener);
    };
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean; superseded?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    runs.clear();
    sessionWatchers.clear();
  },
};
