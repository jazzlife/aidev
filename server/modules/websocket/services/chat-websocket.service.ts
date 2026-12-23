import path from 'node:path';

import type { WebSocket } from 'ws';

import { sessionMemoryService } from '@/modules/aidev-tools/index.js';
import { chatLiveRunsDb, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { BACKGROUND_WORK_STATUS_TEXT, chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { idleCompactionService } from '@/modules/websocket/services/idle-compaction.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Cancels the session's running turn, if any, and emits the terminal
 * `complete` on its behalf (runtimes skip their own complete for aborted runs,
 * and the registry drops any duplicate). Shared by `chat.abort`, an
 * interrupting `chat.send`, and a scheduled message landing mid-run.
 *
 * `superseded` marks the frame as "another turn follows at once", so clients
 * keep the session busy instead of flashing idle between the two runs.
 *
 * Returns false when nothing was running.
 */
async function abortActiveRun(
  sessionId: string,
  dependencies: { runtime: Pick<ProviderRuntimeGateway, 'abort'> },
  opts: { superseded?: boolean } = {},
): Promise<boolean> {
  const run = chatRunRegistry.getRun(sessionId);
  if (run && run.status === 'completed' && run.background) {
    // The turn already completed; its background work (agents, shells, worker CLIs) is what runs. Stopping it ends
    // the held provider process — no second `complete`; the watchers learn it from `background_work`.
    await dependencies.runtime.abort(run.provider, sessionId);
    run.writer.setBackgroundWork(false);
    return true;
  }
  if (!run || run.status !== 'running') {
    return false;
  }

  // The provider can take a while to stop, and the run may end on its own
  // meanwhile; marked first, that end is not an idle moment the queue could
  // fill before the turn cutting in starts (see ChatRun.superseding).
  if (opts.superseded) {
    run.superseding = true;
  }
  try {
    const success = await dependencies.runtime.abort(run.provider, sessionId);
    // Scoped to this run: never ends a run that has replaced it meanwhile.
    chatRunRegistry.completeRunIfCurrent(run, {
      exitCode: success ? 0 : 1,
      aborted: true,
      superseded: opts.superseded,
    });
  } catch (error) {
    run.superseding = false;
    throw error;
  }
  return true;
}

/** How long a deletion waits for the provider process: past the grace a stopped Claude background run gets (10s). */
const STOP_FOR_DELETION_TIMEOUT_MS = 15_000;

/**
 * Ends whatever a chat that is being deleted still runs, and waits until its provider process is gone.
 *
 * Used by the providers module's session deletion. Without it the run outlived its chat: one waiting for an answer
 * waited forever, with no screen left to answer it on, and kept its runtime "busy" for every deploy (2026-12-16, 5
 * days). The wait matters as much as the abort: a stopped CLI still writes its last lines, which would bring a
 * transcript deleted before that back. Never throws, and bounded, so an engine that does not answer cannot keep a chat
 * from being deleted.
 */
export async function stopRunForDeletion(sessionId: string, runtime: Pick<ProviderRuntimeGateway, 'abort'>): Promise<void> {
  await idleCompactionService.stop(sessionId);
  const run = chatRunRegistry.getRun(sessionId);
  if (!run) {
    return;
  }

  const stop = async () => {
    if (await abortActiveRun(sessionId, { runtime })) {
      await run.processEnded;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the provider did not stop in time')), STOP_FOR_DELETION_TIMEOUT_MS);
  });
  try {
    await Promise.race([stop(), timeout]);
  } catch (error) {
    // also where a stopped run's own rejection lands, which is how some providers end an aborted turn
    console.warn('[Chat] Run of a deleted chat', { sessionId, error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(timer);
  }
  chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1, aborted: true });
  run.writer.setBackgroundWork(false);
}

/**
 * Aborts for a turn cutting in until nothing runs. A provider can take seconds
 * to stop (Codex and OpenCode wait up to 10s for the turn to settle), and
 * another cut-in or the queue may start a run in the meantime; aborting only
 * once refused this turn with RUN_IN_PROGRESS. Each pass ends a different run,
 * so the loop stops as soon as nobody starts another.
 */
async function abortUntilIdle(sessionId: string, dependencies: ChatWebSocketDependencies): Promise<void> {
  while (await abortActiveRun(sessionId, dependencies, { superseded: true })) {
    // a run started while the previous abort was in flight is cut as well
  }
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 *
 * `interrupt: true` is the user cutting in: the turn in progress is aborted
 * first and this message starts right behind it. Without the flag a busy
 * session refuses the send (RUN_IN_PROGRESS) — the composer queues instead.
 *
 * `queuedId` names the queued turn this send takes out of the command queue
 * (a queued card sent early); the server drops it from the stored queue.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  const draftOwner = Number(userId);
  if (typeof data.queuedId === 'string' && data.queuedId && Number.isInteger(draftOwner)) {
    sessionDraftsDb.takeQueuedTurn(draftOwner, resolved.sessionId, data.queuedId);
  }

  if (data.interrupt === true) {
    await abortUntilIdle(resolved.sessionId, dependencies);
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;
  const clientOptions = (data.options ?? {}) as AnyRecord;
  // A routed turn's end is reported to the gateway by this server (server/index.ts), not only by an app that saw it.
  const aidevRunId = Number((clientOptions.aidev as AnyRecord | undefined)?.runId);

  // An orchestration chat's turn (docs/aidev/ORCHESTRATION-PLAN.md §6.3): what it runs with, for its sub-tasks and a
  // usage-limit pause. Every other turn records nothing.
  const aidevOptions = clientOptions.aidev as AnyRecord | undefined;
  const conductor = aidevOptions?.delegation === true && Number.isInteger(aidevRunId) && aidevRunId > 0 ? {
    userId,
    provider,
    cwd: typeof clientOptions.cwd === 'string' ? clientOptions.cwd : session.project_path ?? null,
    permissionMode: typeof clientOptions.permissionMode === 'string' ? clientOptions.permissionMode : null,
    skipPermissions: (clientOptions.toolsSettings as AnyRecord | undefined)?.skipPermissions === true,
    model: typeof clientOptions.model === 'string' ? clientOptions.model : null,
    effort: typeof clientOptions.effort === 'string' ? clientOptions.effort : null,
    options: Object.fromEntries(Object.entries(clientOptions).filter(([key]) => !['aidev', 'attachments', 'images', 'files'].includes(key))),
    command: typeof data.content === 'string' ? data.content.slice(0, 4000) : '',
  } : null;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
    aidevRunId: Number.isInteger(aidevRunId) && aidevRunId > 0 ? aidevRunId : null,
    conductor,
    model: typeof clientOptions.model === 'string' && clientOptions.model ? clientOptions.model : null,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const command = typeof data.content === 'string' ? data.content : '';

  // Record what this turn runs with so reopening the session later restores the
  // same model and reasoning effort, and so the resume path has a
  // session-scoped model answer to use.
  if (typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
    providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
  }
  if (typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
    providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
  }

  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  const uniqueAttachments = verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    ...extraRuntimeOptions,
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images: uniqueAttachments.filter(isImageAttachmentDescriptor),
    files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
  };

  // The chat's provider process is alive from here until runtime.run settles — which, for a turn that left background
  // work running (a Claude process held open for it), is long after the turn's own `complete`. A restart that cuts it
  // leaves this row behind and the user is told at start-up (2026-12-11 Lakmon: background work died silently).
  const liveRunId = recordLiveRun(sessionId, userId, provider);
  let failure: string | null = null;
  let prompt = command;
  try {
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    // the session is reserved, so no new compaction can start behind this
    await idleCompactionService.stop(sessionId);
    await beforeRun?.(run);
    // stopped while waiting: there was no provider process to abort yet, and none may start now
    if (run.status !== 'running') return { started: true, error: null };
    if (runtimeOptions.aidev && typeof runtimeOptions.aidev === 'object') {
      const text = sessionMemoryService.textFor(sessionId, command);
      runtimeOptions.aidev = { ...runtimeOptions.aidev, sessionMemory: text ? { sessionId, text } : undefined };
      prompt += sessionMemoryService.recalledFor(sessionId, command);
    }
    run.processEnded = dependencies.runtime.run(provider, prompt, runtimeOptions, run.writer);
    await run.processEnded;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
    // the provider process ended: whatever background work it held is over
    run.writer.setBackgroundWork(false);
    if (liveRunId) {
      try {
        chatLiveRunsDb.finish(liveRunId);
      } catch {
        // the row stays: at worst the next start-up reports a chat whose work had in fact ended
      }
    }
  }

  // a queued message can have started the next run already; that run's end decides then
  if (!failure && chatRunRegistry.getRun(sessionId) === run) {
    void idleCompactionService.afterTurn({ sessionId, provider, options: runtimeOptions, events: run.events, runtime: dependencies.runtime });
  }

  return { started: true, error: failure };
}

/** Records a chat's live provider process (see dispatchRun); null when it could not be written — never fails a send. */
function recordLiveRun(sessionId: string, userId: string | number | null, provider: LLMProvider): string | null {
  try {
    const owner = Number(userId);
    return chatLiveRunsDb.start({ sessionId, userId: Number.isInteger(owner) ? owner : null, provider });
  } catch (error) {
    console.warn('[Chat] live run not recorded:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      sessionMemoryService.clear(sessionId);
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });
      // before the rewind, while the transcript still has the message; the edit matters more than these rows
      await sessionsService.dropVoiceMessagesFrom(sessionId, anchorId).catch((error) => console.warn('[voice] could not drop replaced messages:', error));

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const aborted = await abortActiveRun(sessionId, dependencies);
  if (!aborted) {
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
  }
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const turnRunning = chatRunRegistry.isProcessing(sessionId);
    // a completed turn whose background work still runs is working too: the chat shows it and can stop it
    const background = !turnRunning && run?.background === true;
    const isProcessing = turnRunning || background;

    // Runs started later for this session — from another device or a
    // schedule — stream to this socket too, not only to the one that sent them.
    chatRunRegistry.watchSession(sessionId, ws);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    if (isProcessing) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      ...(background ? { background: true, statusText: BACKGROUND_WORK_STATUS_TEXT } : {}),
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (turnRunning) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options?, interrupt?, queuedId? }
 * - `chat.abort`               { sessionId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 * - `ping`                     { id } — answered with `pong` { id } at once
 * Any frame may carry `frameId`; a second frame with the same id is dropped.
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`, `pong`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  if (chatRunRegistry.isProcessing(input.sessionId)) {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Every watching client sees the interrupted run end before this turn's
    // stream begins. The interrupted run's own dispatch settles later through
    // completeRunIfCurrent, which is scoped to that run and cannot touch the
    // one started here.
    await abortUntilIdle(input.sessionId, dependencies);
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
  );
}

/**
 * Frame ids (`frameId`) already received, oldest first. The client sends a
 * command again after a reconnect when it could not confirm delivery, so one
 * that did arrive just before the connection died comes twice; the second copy
 * is dropped here instead of starting the same turn again. Bounded: a resend
 * only ever follows within seconds of the original.
 */
const receivedFrameIds = new Set<string>();
const RECEIVED_FRAME_ID_LIMIT = 2000;

/** Records a frame id; false when it was already received. */
function acceptFrameId(frameId: unknown): boolean {
  if (typeof frameId !== 'string' || frameId.length === 0) {
    return true;
  }
  if (receivedFrameIds.has(frameId)) {
    return false;
  }
  receivedFrameIds.add(frameId);
  if (receivedFrameIds.size > RECEIVED_FRAME_ID_LIMIT) {
    const oldest = receivedFrameIds.values().next().value;
    if (oldest !== undefined) {
      receivedFrameIds.delete(oldest);
    }
  }
  return true;
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      // Browsers cannot answer protocol pings themselves or see a dead
      // connection, so the client asks with its own ping and treats a missing
      // pong as a dead socket. Frames arrive in order, so the pong also
      // confirms every frame the client sent before this ping.
      if (messageType === 'ping') {
        sendJson(ws, { kind: 'pong', id: data.id ?? null });
        return;
      }

      if (!acceptFrameId(data.frameId)) {
        console.log(`[INFO] Chat WebSocket dropped a resent ${messageType} (already received)`);
        return;
      }

      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
    chatRunRegistry.forgetConnection(ws);
  });
}
