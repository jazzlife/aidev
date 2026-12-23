import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon } from 'lucide-react';

import { useTasksSettings } from '@/modules/task-master';
import { describeWaiting, spokenRow, useVoiceChat, useVoiceChatAvailable, VoiceChatButton, VoiceChatPanel } from '@/modules/voice-live';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { api } from '@/shared/api';
import type {
  ChatMessage,
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionEstablishedOptions,
  SessionNavigationOptions,
  VoiceChatRow,
} from '@/shared/types';
import type { AidevEngine, LLMProvider } from '@/shared/types';
import { AIDEV_ENGINES, ENGINE_LABELS, PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { getSessionTitle, isAidevEngine, parseProviderUsageLimit } from '@/shared/utils';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useEscapeToAbort } from '@/modules/chat/hooks/useEscapeToAbort';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { AidevRouterBar, aidevApi, chatRouteOf, isPolicyProvider, ClarifyPrompt, announceRunComplete, changedFilesSince, DelegatePauseCard, EscalationCard, isOrchestrationChat, OrchestrationCrew, routingStore, sessionKey, useAidevRouting, useAllowedModels, useDelegatePauses, useEffortCap, useEscalation, useReturnFromHandoff, useRoutingState, ReturnCard, VerificationCard } from '@/modules/aidev-router';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
};

/** The end of the transcript as voice chat reads it. */
function voiceChatRows(messages: ChatMessage[]): VoiceChatRow[] {
  return messages.slice(-60).flatMap((message): VoiceChatRow[] => {
    if (message.voice) return [];
    if (message.type === 'user') return [{ kind: 'user' }];
    if (message.isToolUse) return [{ kind: 'tool', toolName: message.toolName, toolInput: message.toolInput }];
    return message.type === 'assistant' && !message.isThinking ? [{ kind: 'agent', text: message.content }] : [];
  });
}

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe, isConnected } = useWebSocket();
  // Nado AI Dev: a provider `complete` event ends the routed run started by the last send (§3.8). A missing specialist
  // is designed by the gateway out of band (§3.7), never as a turn of this chat.
  const { reportOutcome: reportAidevOutcome } = useAidevRouting();
  const chatMessagesRef = useRef<ChatMessage[]>([]);
  // the app's own re-sends (a verifier's rework, a handoff brief): sent alone, never mixed into what the user is typing
  const sendAppTextRef = useRef<((text: string) => void) | null>(null);
  // Assigned from useEscalation below; the composer hook that calls it is created before it exists.
  const switchBackRef = useRef<((args: { sessionId: string; engine: AidevEngine; fromEngine: AidevEngine; text: string; reason: string }) => Promise<boolean>) | null>(null);
  // Assigned from useEscalation below; the complete subscriber is installed before it exists.
  const handoffOnUsageLimitRef = useRef<((args: { sessionId: string; blockedEngine: AidevEngine; reason: string }) => Promise<unknown>) | null>(null);
  // OR-32: bumped when a run of the open orchestration chat ends, so its paused turns are read again (a plain chat never bumps it)
  const [pausesCheck, setPausesCheck] = useState(0);
  // C-06: the chat on show here has no unread news on the phone either — on open, on coming back to the window,
  // on leaving, and shortly after a run here ends (the runtime's event reaches the gateway around the `complete`)
  const seenSessionId = isActive ? selectedSession?.id ?? null : null;
  const seenSessionIdRef = useRef(seenSessionId);
  useEffect(() => { seenSessionIdRef.current = seenSessionId; });
  useEffect(() => {
    if (!seenSessionId) return undefined;
    const seen = () => { if (document.visibilityState === 'visible') void aidevApi.notifySeen(seenSessionId).catch(() => undefined); };
    seen();
    document.addEventListener('visibilitychange', seen);
    return () => { document.removeEventListener('visibilitychange', seen); seen(); };
  }, [seenSessionId]);
  useEffect(() => subscribe((event) => {
    if (event.kind !== 'complete') return;
    const exitCode = typeof event.exitCode === 'number' ? event.exitCode : (event.isError ? 1 : 0);
    const usageLimit = parseProviderUsageLimit(event.usageLimit);
    // Any chat's routed run is reported, matched to that chat's own run (a chat left mid-run still gets its outcome,
    // verdict and follow-up, kept for when it is opened again). A `superseded` end is the user cutting in: the next
    // turn is already routed, so it is not this run's end to report.
    // a limit refusal is reported as such: the gateway skips the engine until the reset, and holds nothing else against it
    // A run the user stopped ends with exit 0 too: it is not work to verify (a check would fail it and send it back).
    if (!event.superseded) void reportAidevOutcome({ exit_code: exitCode, session_id: event.sessionId ?? selectedSession?.id ?? null, ...(event.aborted ? { verify: false } : {}), ...(usageLimit ? { usage_limit: { type: usageLimit.type, resets_at: usageLimit.resetsAt ?? null } } : {}) });
    if (event.sessionId && selectedSession?.id && event.sessionId !== selectedSession.id) return;
    const finishedId = event.sessionId ?? selectedSession?.id ?? null;
    if (finishedId && finishedId === seenSessionIdRef.current) {
      setTimeout(() => {
        if (seenSessionIdRef.current === finishedId && document.visibilityState === 'visible') void aidevApi.notifySeen(finishedId).catch(() => undefined);
      }, 3000);
    }
    // A usage limit refused this run, so the work continues on the next provider of
    // the work order instead of stopping — this engine cannot answer again until
    // the window resets (E-03, no tap). handoffOnUsageLimit blocks instead if no
    // other provider is usable, rather than attempting a handoff that cannot work.
    // An orchestration chat is never handed off (OR-31): the runtime pauses it and resumes it once the limit lifts.
    const limitedSessionId = event.sessionId ?? selectedSession?.id ?? null;
    const orchestrationChat = isOrchestrationChat(routingStore.get(), limitedSessionId);
    if (usageLimit && limitedSessionId && isAidevEngine(event.provider) && !orchestrationChat) {
      void handoffOnUsageLimitRef.current?.({ sessionId: limitedSessionId, blockedEngine: event.provider, reason: `${event.provider}_usage_limit:${usageLimit.type}` });
    }
    if (orchestrationChat) setPausesCheck((count) => count + 1);
    // the workbench opens a changed file and brings the right pane forward (C-10)
    announceRunComplete({ sessionId: event.sessionId ?? selectedSession?.id ?? null, exitCode, changedFiles: changedFilesSince(chatMessagesRef.current) });
  }), [reportAidevOutcome, selectedSession?.id, subscribe]);
  const { t } = useTranslation('chat');
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
  } = useSessionProtectionActions();

  const sessionStore = useSessionStore();
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  const {
    provider,
    setProvider,
    providerModels,
    setStoredProviderModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
  });

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    requestLatestMessages,
  } = useChatSessionState({
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  // A user who moved to another chat meanwhile is not pulled back to it: the
  // session is only registered (it shows in the sidebar) and runs there.
  const handleSessionEstablished = useCallback((sessionId: string, context: SessionEstablishedContext, options?: SessionEstablishedOptions) => {
    // the conversation goes on there, so the model/effort/agent picked for it go along
    routingStore.adoptSession(sessionId, options?.open !== false);
    onSessionEstablished?.(sessionId, context);
    if (options?.open === false) {
      return;
    }
    setCurrentSessionId(sessionId);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const {
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    fileErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    handleInterruptSubmit,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    moveQueuedDraft,
    sendQueuedDraftNow,
    runHeldDraftNow,
    handleVoiceTranscript,
    sendAppText,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    clarify,
    releaseClarify,
    dismissClarify,
    sending,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    sendByCtrlEnter,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
    // engine priority: assigned from useEscalation below (the composer hook is created before it)
    onEngineSwitchBack: (args) => switchBackRef.current?.(args) ?? Promise.resolve(false),
  });
  useEffect(() => { chatMessagesRef.current = chatMessages; sendAppTextRef.current = sendAppText; });

  // E-03: one-tap follow-up for a failed run. A handoff opens a new session on the other engine in
  // this project; its brief is sent once that session is selected and the composer's provider has
  // caught up with it (so routing sees the right engine).
  const escalation = useEscalation({
    sessionId: currentSessionId || selectedSession?.id || null,
    resend: (text) => { sendAppTextRef.current?.(text); },
    busy: isProcessing,
    openSession: (sessionId, engine, title) => {
      if (!selectedProject) return;
      handleSessionEstablished(sessionId, { provider: engine, project: selectedProject, summary: title });
    },
    getProjectPath: () => selectedProject?.fullPath || selectedProject?.path || null,
  });
  const takeHandoffRef = useRef(escalation.takeHandoff);
  useEffect(() => { takeHandoffRef.current = escalation.takeHandoff; });
  useEffect(() => { handoffOnUsageLimitRef.current = escalation.handoffOnUsageLimit; switchBackRef.current = escalation.switchBack; });
  // a chat handed off on a usage limit offers the way back once the engine it left is usable again
  const returnFromHandoff = useReturnFromHandoff(selectedSession?.id ?? null, (sessionId, engine, title) => {
    if (!selectedProject) return;
    handleSessionEstablished(sessionId, { provider: engine, project: selectedProject, summary: title });
  });
  useEffect(() => {
    const id = selectedSession?.id;
    if (!id || (selectedSession?.__provider && selectedSession.__provider !== provider)) return;
    const brief = takeHandoffRef.current(id);
    if (brief) setTimeout(() => { sendAppTextRef.current?.(brief); }, 0);
  }, [provider, selectedSession?.id, selectedSession?.__provider]);

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    await requestLatestMessages(selectedSession.id, isActive);
    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
      }],
    });
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, sendMessage]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  });

  useEscapeToAbort(canAbortSession, handleAbortSession, textareaRef);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
    }
  }, [onNavigateToSession, selectedSession?.id]);

  const { scheduledMessages, schedule: scheduleMessage, cancel: cancelScheduledMessage } =
    useScheduledMessages(currentSessionId || selectedSession?.id || null);

  /**
   * Hands the composer's current text to the server to send later, and clears
   * the box as a send would — the message has left the composer either way.
   */
  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    const content = input.trim();
    if (!content) return;

    const scheduled = await scheduleMessage({
      content,
      scheduledFor,
      options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    });
    if (scheduled) {
      setInput('');
    }
  }, [currentProviderEffort, currentProviderModel, input, permissionMode, scheduleMessage, setInput]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectProviderModel(provider, model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, provider, selectProviderModel, selectedSession?.id]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession?.id]);

  // Nado AI Dev: while routing is on, the router picks model/effort for every command, so the composer
  // shows that (last plan, or "자동") instead of the provider default it would ignore; picking a model or
  // effort there pins it for the router (engine = this composer's provider) until reset to 자동.
  const routingState = useRoutingState();
  // this chat's own verdict; a verification of a run in another chat waits there
  const openChatId = currentSessionId || selectedSession?.id || null;
  // a sub-agent in the composer's minimi crew opens its sub-conversation (resolved by id like any deep link)
  const openChildSession = useCallback((childSessionId: string) => onNavigateToSession?.(childSessionId), [onNavigateToSession]);
  // whether the minimi crew stands on the composer: the transcript keeps room under its last message for it
  const [crewShown, setCrewShown] = useState(false);
  const openVerification = routingState.verifications[sessionKey(openChatId)] ?? null;
  // OR-32: an orchestration chat's turns paused on a usage limit; any other chat reads nothing
  const delegatePauses = useDelegatePauses(isOrchestrationChat(routingState, openChatId) ? openChatId : null, pausesCheck);
  // a model, effort, engine or agent picked by hand holds for its chat only: another chat is routed afresh
  useEffect(() => { routingStore.followSession(selectedSession?.id ?? null); }, [selectedSession?.id]);
  // the router's effort levels are the pinned engine's (the session's last model may accept none, e.g. haiku); the
  // ladder lists the engines this account routes to
  const { ladder: effortLadder } = useEffortCap();
  // Routing covers chats on the engines the account routes to. A chat on another provider (an old Cursor or OpenCode
  // session) is sent unrouted and keeps its own model picker. Until the engines are known, the offered providers
  // (Claude, Codex, Gemini — on for every account) count as routed.
  const isRoutedProvider = useCallback((target: string): target is AidevEngine => isPolicyProvider(target) && (effortLadder ? Boolean(effortLadder[target]) : target !== 'opencode'), [effortLadder]);
  const routingOn = routingState.mode !== 'off' && isRoutedProvider(provider);
  // A new chat's provider card (ProviderSelectionEmptyState) stores the provider's default, which routing ignores: while
  // routing, the pick also pins the router to that engine and model — "Codex · Astra" there ran on Claude by priority.
  const selectNewChatModel = useCallback((target: LLMProvider, model: string) => {
    setStoredProviderModel(target, model);
    if (routingStore.get().mode !== 'off' && isRoutedProvider(target)) routingStore.setOverrides({ model, engine: target });
  }, [isRoutedProvider, setStoredProviderModel]);
  // The provider policy's allowed models (Settings → 프로바이더 → 범위): a stored default off them — Claude's `default`,
  // which runs Sonnet — moves to the strongest allowed model, and the new-chat card lists only those (2026-12-14).
  const { isAllowed: isModelAllowed, allowedDefault } = useAllowedModels();
  useEffect(() => {
    for (const engine of AIDEV_ENGINES) {
      const options = providerModelCatalog[engine]?.OPTIONS;
      const next = options?.length ? allowedDefault(engine, providerModels[engine], options) : null;
      if (next) setStoredProviderModel(engine, next);
    }
  }, [allowedDefault, providerModelCatalog, providerModels, setStoredProviderModel]);
  const pinnedModel = routingState.overrides.model;
  const pinnedEffort = routingState.overrides.effort;
  // this chat's own last plan: a chat not routed yet on this page shows "자동"
  const lastPlan = chatRouteOf(routingState, selectedSession?.id)?.route.plan;
  const composerEngine: AidevEngine = isAidevEngine(provider) ? provider : 'claude';
  const routedEngine = routingState.overrides.engine ?? composerEngine;
  const routedEffortOptions = useMemo(() => (effortLadder?.[routedEngine] ?? []).map((value) => ({ value })), [effortLadder, routedEngine]);
  // A model of another engine pins the chat there; a chat already bound to this engine is then handed off on its next
  // send. One group per engine the account routes to (the effort ladder lists those).
  const otherEngineModels = useMemo(() => (routingOn ? AIDEV_ENGINES
    .filter((engine) => engine !== composerEngine && effortLadder?.[engine] && providerModelCatalog[engine]?.OPTIONS?.length)
    .map((engine) => ({
      heading: `${ENGINE_LABELS[engine]} 모델${currentSessionId || selectedSession?.id ? ' · 다음 명령부터 새 채팅으로 인계' : ''}`,
      options: providerModelCatalog[engine]!.OPTIONS,
      onSelectModel: (model: string) => routingStore.setOverrides({ model, engine }),
    })) : []), [composerEngine, currentSessionId, effortLadder, providerModelCatalog, routingOn, selectedSession?.id]);
  // the concrete model a routed or pinned name runs today (`astra` → GPT-6.3-Astra, `opus` → Opus 5.5), else the name
  const modelVersion = (engine: AidevEngine | null | undefined, model: string) => providerModelCatalog[engine ?? routedEngine]?.OPTIONS?.find((option) => option.value === model)?.version ?? model;
  const modelRouting = routingOn ? {
    label: pinnedModel || pinnedEffort ? ['고정', pinnedModel ? modelVersion(routedEngine, pinnedModel) : null, pinnedEffort ? `강도 ${pinnedEffort}` : null].filter(Boolean).join(' · ') : lastPlan?.model ? `자동 · ${modelVersion(lastPlan.engine, lastPlan.model)}${lastPlan.effort ? `/${lastPlan.effort}` : ''}` : '자동',
    detail: pinnedModel || pinnedEffort ? '선택한 모델·강도로 고정됨 (라우터 바에서 해제 가능)' : '라우터가 명령마다 작업에 맞는 모델·강도를 고릅니다',
    pinned: Boolean(pinnedModel || pinnedEffort),
    onReset: () => { const { model: _model, effort: _effort, ...rest } = routingStore.get().overrides; routingStore.patch({ overrides: rest }); },
  } : null;
  const selectComposerModel = useCallback((model: string) => {
    if (!routingOn) { void handleSelectComposerModel(model); return; }
    routingStore.setOverrides({ model, engine: composerEngine });
  }, [composerEngine, handleSelectComposerModel, routingOn]);
  const selectComposerEffort = useCallback((effort: string) => {
    if (!routingOn) { void handleSelectComposerEffort(effort); return; }
    if (effort === 'default') { const { effort: _effort, ...rest } = routingStore.get().overrides; routingStore.patch({ overrides: rest }); return; }
    routingStore.setOverrides({ effort });
  }, [handleSelectComposerEffort, routingOn]);

  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  const selectedProviderLabel =
    provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
            ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
          : provider === 'gemini'
            ? t('messageTypes.gemini', { defaultValue: 'Gemini' })
          : t('messageTypes.claude');

  const voiceChatOffered = useVoiceChatAvailable(useUiPreferences().voiceEnabled);
  const voiceChatId = selectedSession?.id || currentSessionId || null;
  const voiceChat = useVoiceChat({
    chatId: voiceChatId,
    title: selectedSession ? getSessionTitle(selectedSession) : '새 채팅',
    engine: selectedProviderLabel,
    busy: isProcessing,
    sending: Boolean(sending),
    blocked: !selectedProject ? '프로젝트를 먼저 골라야 합니다' : !isConnected ? '서버 연결이 끊겼습니다' : null,
    waiting: clarify ? `명령에 빠진 내용이 있습니다. ${clarify.question ?? ''}`.trim() : describeWaiting(pendingPermissionRequests[0]),
    rows: () => voiceChatRows(chatMessages),
    // while the agent answers, a send that does not interrupt joins the queue by itself
    send: (text, how) => sendAppText(text, { interrupt: how === 'interrupt' }),
    stop: handleAbortSession,
    holdInComposer: (text) => handleVoiceTranscript(text),
    showSpoken: (message) => { if (voiceChatId) sessionStore.showVoiceMessage(voiceChatId, spokenRow(message, voiceChatId, provider)); },
    hideSpoken: (id) => { if (voiceChatId) sessionStore.hideVoiceMessage(voiceChatId, id); },
  });

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <div className="flex h-full min-h-0 flex-col">
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <ChatMessagesPane
            scrollContainerRef={scrollContainerRef}
            // Not redundant with the `scroll` listener. A first page is 20 rows,
            // tool results fold into their calls, and the "load earlier" link is
            // hidden while more pages exist — so a short transcript is often not
            // scrollable at all and never emits `scroll`. Wheel and touch are
            // then the only way to reach the top pager or the "load all" overlay.
            onWheel={handleScroll}
            onTouchMove={handleScroll}
            isLoadingSessionMessages={isLoadingSessionMessages}
            isProcessing={isProcessing}
            hasActivityIndicator={hasActivityIndicator}
            hasCrew={crewShown}
            chatMessages={chatMessages}
            selectedSession={selectedSession}
            currentSessionId={currentSessionId}
            provider={provider}
            setProvider={setProvider}
            textareaRef={textareaRef}
            providerModels={providerModels}
            setProviderModel={selectNewChatModel}
            isModelAllowed={isModelAllowed}
            providerModelCatalog={providerModelCatalog}
            providerModelActions={providerModelActions}
            providerModelsLoading={providerModelsLoading}
            tasksEnabled={tasksEnabled}
            isTaskMasterInstalled={isTaskMasterInstalled}
            onShowAllTasks={onShowAllTasks}
            setInput={setInput}
            isLoadingMoreMessages={isLoadingMoreMessages}
            hasMoreMessages={hasMoreMessages}
            totalMessages={totalMessages}
            sessionMessagesCount={chatMessages.length}
            visibleMessageCount={visibleMessageCount}
            visibleMessages={visibleMessages}
            loadEarlierMessages={loadEarlierMessages}
            loadAllMessages={loadAllMessages}
            allMessagesLoaded={allMessagesLoaded}
            isLoadingAllMessages={isLoadingAllMessages}
            loadAllJustFinished={loadAllJustFinished}
            showLoadAllOverlay={showLoadAllOverlay}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            onShowSettings={onShowSettings}
            onGrantToolPermission={handleGrantToolPermission}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            selectedProject={selectedProject}
            // Editing replaces the turn and everything after it, so it is only
            // offered when the session is idle — a half-truncated transcript with
            // a live stream writing into it is not recoverable.
            onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
            onForkFromMessage={supportsSessionForking ? handleForkFromMessage : undefined}
            onLoadFullTranscript={loadFullTranscript}
          />
        </MarkdownWorkspaceContext.Provider>

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            // at the input's right edge, above the activity tabs: the middle belongs to an orchestration chat's crew
            <div className="pointer-events-none absolute -top-[4.75rem] left-0 right-0 z-20 px-2 sm:px-4">
              <div className="mx-auto flex max-w-[54.25rem] justify-end">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
              </div>
            </div>
          )}

          <ChatComposer
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          toolRulesKey={PROVIDER_PERMISSION_PREFERENCE_KEYS[provider]}
          activity={sessionActivity}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          providerLabel={selectedProviderLabel}
          effort={modelRouting ? (pinnedEffort ?? 'default') : currentProviderEffort}
          availableEffortOptions={modelRouting ? routedEffortOptions : currentProviderEffortOptions}
          onSelectEffort={selectComposerEffort}
          model={modelRouting ? (pinnedModel ?? '') : currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          otherEngineModels={otherEngineModels}
          onSelectModel={selectComposerModel}
          modelRouting={modelRouting}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onScheduleMessage={handleScheduleMessage}
          onCancelScheduledMessage={cancelScheduledMessage}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          hasInput={Boolean(input.trim())}
          onClearInput={handleClearInput}
          onSubmit={handleSubmit}
          onInterruptSubmit={handleInterruptSubmit}
          isDragActive={isDragActive}
          queuedDrafts={queuedDrafts}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          onMoveQueuedDraft={moveQueuedDraft}
          onSendQueuedDraftNow={sendQueuedDraftNow}
          onRunHeldDraftNow={runHeldDraftNow}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          fileErrors={fileErrors}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          // one microphone at a time: dictation steps back while voice chat listens
          onVoiceTranscript={voiceChat.on ? undefined : handleVoiceTranscript}
          voiceChatButton={voiceChatOffered || voiceChat.on ? <VoiceChatButton /> : null}
          voiceChatPanel={<VoiceChatPanel />}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          crew={<OrchestrationCrew sessionId={openChatId} onOpenSession={openChildSession} onShownChange={setCrewShown} />}
        />
          {sending ? (
            <div className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm" role="status" data-testid="chat-sending">
              <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-primary/30 border-t-primary" aria-hidden />
              <span className="shrink-0 text-muted-foreground">보내는 중 · agent 고르는 중…</span>
              <span className="min-w-0 flex-1 truncate">{sending}</span>
            </div>
          ) : null}
          {clarify ? <ClarifyPrompt key={clarify.decisionId} question={clarify.question} onAnswer={(answer) => releaseClarify(answer)} onProceed={() => releaseClarify(null)} onDismiss={dismissClarify} /> : null}
          <ReturnCard back={returnFromHandoff} />
          <DelegatePauseCard pauses={delegatePauses.pauses} error={delegatePauses.error} onCancel={(id) => { void delegatePauses.cancel(id); }} />
          {openVerification ? <VerificationCard status={openVerification.status} result={openVerification.result} onDismiss={() => routingStore.setFor('verifications', openChatId, null)} /> : null}
          {escalation.escalation ? <EscalationCard next={escalation.escalation.next} label={escalation.label} busy={escalation.busy} error={escalation.error} onRun={() => { void escalation.run(); }} onDismiss={escalation.dismiss} /> : null}
          <AidevRouterBar sessionId={selectedSession?.id ?? null} />
        </div>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        onSelectProviderModel={selectProviderModel}
      />
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
