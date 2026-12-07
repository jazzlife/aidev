import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { aidevApi, type Engine, type EnginesResult } from '@/modules/aidev-router/api';
import { chatRouteOf, routingStore, sessionKey, useRoutingState } from '@/modules/aidev-router/store';
import { rememberHandoff } from '@/modules/aidev-router/hooks/useReturnFromHandoff';
import { AIDEV_ENGINES, ENGINE_LABELS } from '@/shared/constants';

type UseEscalationArgs = {
  /** The chat on screen: only its own proposal is shown and run here, so a retry never lands in another chat. */
  sessionId: string | null;
  /** Sends text as a new user turn in the open session (routing runs again); what the user is typing stays as it is. */
  resend: (text: string) => void;
  /** The open chat is running a turn: a verifier's rework is then not sent by itself. */
  busy: boolean;
  /** Opens another session (the handoff target, bound to `engine`) in the host UI. */
  openSession: (sessionId: string, engine: Engine, title: string) => void;
  /**
   * Project path shown on screen. The handoff session is created in the old session's own project (the server's
   * record), and only when that is this one: `openSession` registers it under the project on screen.
   */
  getProjectPath: () => string | null;
};

type HandoffArgs = {
  engine: Engine;
  /** The engine the chat is leaving — the session's own, never read off the routing store (its last plan may belong to another chat). */
  fromEngine: Engine;
  sessionId: string;
  /** The command to continue with; the brief is sent instead when there is none. */
  text: string;
  reason: string | null;
  plan: Record<string, unknown>;
  oneShotAgent: string | null;
  title: string;
  /** a request typed now, sent in the new session after the brief (engine switch-back) */
  appendText?: string;
};

/** Whether two project paths name the same folder (a trailing slash aside). */
function samePath(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/**
 * The provider a usage-limited chat continues on: the first of the user's work order (then the rest) that is not the
 * blocked one, is allowed, signed in and not on a usage limit itself; null when there is none. Used by
 * handoffOnUsageLimit and its test.
 */
export function nextUsableEngine(blocked: Engine, available: Pick<EnginesResult, 'engines' | 'engine_priority'>, now = Date.now()): Engine | null {
  const order = [...new Set([...(available.engine_priority ?? []), ...AIDEV_ENGINES])];
  return order.find((engine) => {
    const info = available.engines[engine];
    return engine !== blocked && Boolean(info?.allowed && info.authenticated) && (info?.limited_until ?? 0) <= now;
  }) ?? null;
}

/**
 * One-tap follow-up for a failed routed run (IMPLEMENTATION-PLAN §3.8, E-03). The gateway's
 * proposal for the open chat (`routingStore.escalations`, set by useAidevRouting.reportOutcome) is executed here:
 *   retry_same / escalate_tier → the same command re-sent once with the proposed model/effort,
 *                                 linked to the failed run (escalated_from_run);
 *   retry_worker               → the verifier failed the run: the command plus the verifier's findings goes
 *                                 back to the same worker without a tap (cross-verification loop; the gateway
 *                                 caps the chain), and the new run is verified again;
 *   switch_engine              → a handoff brief is built from the transcript, a session on the other
 *                                 engine is created in the same project and the brief is sent there;
 *   ask_user                   → nothing to run; the card only explains why.
 * The original specialist agent is kept for the follow-up turn. Used by ChatInterface (workbench)
 * and the mobile ChatScreen; nothing runs without the user's tap (each attempt spends usage) —
 * except retry_worker and a usage-limit block, which `handoffOnUsageLimit` carries over on its own.
 */
export function useEscalation({ sessionId: openSessionId, resend, busy: chatBusy, openSession, getProjectPath }: UseEscalationArgs) {
  const routingState = useRoutingState();
  const escalation = routingState.escalations[sessionKey(openSessionId)] ?? null;
  // the open chat's own last route (another chat's may be the page's latest)
  const last = chatRouteOf(routingState, openSessionId)?.route ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Sessions already carried over, so a repeated limit on the same chat cannot
  // spawn a second handoff session.
  const handedOffSessions = useRef<Set<string>>(new Set());

  const dismiss = useCallback(() => { routingStore.setFor('escalations', openSessionId, null); setError(null); }, [openSessionId]);

  /**
   * Builds the brief, opens a session on `engine` in the old session's project, and queues the brief for it. False
   * when nothing was opened — among others when that chat belongs to another project than the one on screen
   * (2026-12-07: a chat left running in one project was handed off into the project the user had moved to).
   */
  const handoff = useCallback(async ({ engine, fromEngine, sessionId, text, reason, plan, oneShotAgent, title, appendText }: HandoffArgs): Promise<boolean> => {
    const screenPath = getProjectPath();
    setBusy(true);
    try {
      const brief = await aidevApi.handoffBrief(sessionId, { from_engine: fromEngine, to_engine: engine, reason });
      const projectPath = brief.projectPath || screenPath;
      if (!projectPath) { setError('인계할 프로젝트 경로를 찾지 못했습니다'); return false; }
      if (screenPath && !samePath(projectPath, screenPath)) {
        setError(`이 채팅은 다른 프로젝트(${projectPath})의 채팅입니다 — 그 프로젝트에서 채팅을 열고 다시 인계해주세요`);
        return false;
      }
      const response = await api.providers.createSession({ provider: engine, projectPath, initialMessage: text || brief.text });
      const body = await response.json() as { data?: { sessionId?: string } };
      const newId = body.data?.sessionId;
      if (!response.ok || !newId) throw new Error(`세션을 만들지 못했습니다 (${response.status})`);
      handedOffSessions.current.add(sessionId);
      // the new chat remembers where it came from, so it can offer the way back once that engine is usable again
      rememberHandoff(newId, { fromSessionId: sessionId, fromEngine, toEngine: engine, reason, at: Date.now() });
      routingStore.patch({ pendingHandoff: { sessionId: newId, text: appendText ? `${brief.text}\n\n## 이어서 할 요청\n${appendText}` : brief.text }, oneShotPlan: plan, oneShotAgent });
      routingStore.setFor('escalations', sessionId, null);
      openSession(newId, engine, title);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '인계 실패');
      return false;
    } finally {
      setBusy(false);
    }
  }, [getProjectPath, openSession]);

  const run = useCallback(async () => {
    // the open chat's own proposal: `resend` types into this chat's composer
    const current = routingStore.get().escalations[sessionKey(openSessionId)];
    if (!current || busy) return;
    const { next, text } = current;
    const agentName = current.agent;
    const oneShotAgent = agentName && agentName !== 'agent-architect' ? agentName : null;
    const plan = { engine: next.engine ?? undefined, model: next.model, effort: next.effort, depth: next.depth, escalatedFromRun: next.from_run };
    setError(null);
    if (next.action === 'retry_same' || next.action === 'retry_worker' || next.action === 'escalate_tier') {
      if (!text.trim()) { setError('다시 보낼 명령을 찾지 못했습니다'); return; }
      routingStore.patch({ oneShotPlan: { ...plan, forText: text }, oneShotAgent });
      routingStore.setFor('escalations', openSessionId, null);
      resend(text);
      return;
    }
    if (next.action !== 'switch_engine' || !next.engine) { dismiss(); return; }
    if (!current.sessionId) { setError('인계할 세션 정보가 없습니다'); return; }
    await handoff({
      engine: next.engine,
      // the engine the failed run ran on, as the gateway names it (an older gateway: the last route's engine, else the other of the pair)
      fromEngine: next.from_engine ?? (last?.plan.engine && last.plan.engine !== next.engine ? last.plan.engine : next.engine === 'claude' ? 'codex' : 'claude'),
      sessionId: current.sessionId,
      text,
      reason: next.reason,
      plan,
      oneShotAgent,
      title: `[인계] ${(text || '이어서 작업').slice(0, 60)}`,
    });
  }, [busy, dismiss, handoff, last, openSessionId, resend]);

  // Runs already sent back to their worker, so a re-render (or the card reappearing) never sends twice.
  const reworkedRuns = useRef<Set<number>>(new Set());
  // retry_worker is the one proposal that goes out by itself: the worker gets the verifier's findings right away —
  // but only while the chat is idle and its last routed command is still the failed run. A command the user sent or
  // queued since is never followed by the old one (2026-11-19: reworks landed over the user's next command); the card
  // stays for a tap instead, and it is not sent by itself later either.
  useEffect(() => {
    const current = escalation;
    if (!current || current.next.action !== 'retry_worker' || reworkedRuns.current.has(current.next.from_run)) return;
    reworkedRuns.current.add(current.next.from_run);
    const lastRun = routingStore.get().sent[sessionKey(openSessionId)]?.runId ?? null;
    if (chatBusy || lastRun !== current.next.from_run) return;
    void run();
  }, [chatBusy, escalation, openSessionId, run]);

  /**
   * Carries the work to the next provider without waiting for a tap, for a run the
   * provider refused on a usage limit (the next usable one in the user's work order).
   *
   * This is the one failure where asking first only stalls: the limit is not a bad
   * plan the user could choose differently about, and the same engine cannot succeed
   * until the window resets. The gateway is not consulted either — its proposal may
   * never arrive (it only escalates runs it routed), so the limit decides locally.
   *
   * The other engine has to actually be usable first: with only one engine logged
   * in, a limit is a dead end, not a handoff, so this reports `blocked` instead of
   * silently trying (and failing) to open a session nothing is signed into.
   */
  const handoffOnUsageLimit = useCallback(async (args: { sessionId: string; blockedEngine: Engine; reason: string }): Promise<{ status: 'handed-off' | 'blocked' | 'skipped'; otherEngine: Engine | null }> => {
    if (busy || handedOffSessions.current.has(args.sessionId)) return { status: 'skipped', otherEngine: null };
    // the limited chat's own last command and agent, not the page's last send
    // never a new chat's '' entry: that is another conversation's command
    const sent = routingStore.get().sent[args.sessionId] ?? null;

    // the next provider of the user's work order that can run now; with the gateway out of reach nobody knows that
    // order, so nothing is handed over by guess (the card below says why)
    let otherEngine: Engine | null = null;
    try {
      otherEngine = nextUsableEngine(args.blockedEngine, await aidevApi.engines());
    } catch {
      otherEngine = null;
    }
    if (!otherEngine) {
      // No other provider is usable, so this is a dead end rather than a handoff —
      // surfaced through the same ask_user card other failures use, so the user
      // is not left staring at a transcript that just stopped.
      routingStore.setFor('escalations', args.sessionId, {
        next: { action: 'ask_user', engine: null, model: null, effort: null, depth: null, from_run: 0, chain: 0, reason: `${ENGINE_LABELS[args.blockedEngine]} 사용량 한도에 걸렸는데, 지금 쓸 수 있는 다른 공급자가 없어 자동으로 전환할 수 없습니다. 한도가 초기화될 때까지 기다리거나 다른 공급자에 로그인해주세요.` },
        text: sent?.text ?? '',
        sessionId: args.sessionId,
        agent: sent?.agent ?? null,
      });
      return { status: 'blocked', otherEngine };
    }

    const text = sent?.text ?? '';
    const agentName = sent?.agent ?? null;
    setError(null);
    const handedOff = await handoff({
      engine: otherEngine,
      fromEngine: args.blockedEngine,
      sessionId: args.sessionId,
      text,
      reason: args.reason,
      plan: { engine: otherEngine },
      oneShotAgent: agentName && agentName !== 'agent-architect' ? agentName : null,
      title: `[${ENGINE_LABELS[otherEngine]} 인계] ${(text || '이어서 작업').slice(0, 60)}`,
    });
    if (handedOff) return { status: 'handed-off', otherEngine };
    // Not carried over from here (the chat belongs to another project than the screen's, or the move failed): the
    // chat keeps a one-tap handoff for when it is opened in its own project, instead of stopping without a word. The
    // card names the move; an error left here would show on it later, in the chat's own project, where it is untrue.
    setError(null);
    routingStore.setFor('escalations', args.sessionId, {
      next: { action: 'switch_engine', engine: otherEngine, from_engine: args.blockedEngine, model: null, effort: null, depth: null, from_run: 0, chain: 0, reason: args.reason },
      text,
      sessionId: args.sessionId,
      agent: agentName,
    });
    return { status: 'blocked', otherEngine };
  }, [busy, handoff]);

  /**
   * Routing said this chat continues on another engine — a higher-priority one is usable again for an unpinned chat
   * (engine priority, 2026-10-09), or the user pinned the chat to the other engine — so the request typed now goes
   * to a new session on that engine, with a brief of this chat, instead of being sent here. Returns false when the
   * move could not be made (the host then sends here).
   */
  const switchBack = useCallback(async (args: { sessionId: string; engine: Engine; fromEngine: Engine; text: string; reason: string }): Promise<boolean> => {
    if (busy) return false;
    // the agent this chat's command was just routed to
    const agentName = chatRouteOf(routingStore.get(), args.sessionId)?.route.agent.name ?? null;
    setError(null);
    await handoff({
      engine: args.engine,
      fromEngine: args.fromEngine,
      sessionId: args.sessionId,
      text: '',
      appendText: args.text,
      reason: args.reason,
      plan: { engine: args.engine },
      oneShotAgent: agentName && agentName !== 'agent-architect' ? agentName : null,
      title: `[${ENGINE_LABELS[args.engine]} ${routingStore.get().overrides.engine === args.engine ? '인계' : '복귀'}] ${args.text.slice(0, 60)}`,
    });
    return routingStore.get().pendingHandoff !== null;
  }, [busy, handoff]);

  /** Host calls this once the handoff session is open; returns the brief to send there (once). */
  const takeHandoff = useCallback((sessionId: string | null | undefined): string | null => {
    const pending = routingStore.get().pendingHandoff;
    if (!pending || !sessionId || pending.sessionId !== sessionId) return null;
    routingStore.patch({ pendingHandoff: null });
    return pending.text;
  }, []);

  const next = escalation?.next ?? null;
  const label = !next ? null
    : next.action === 'retry_same' ? '같은 설정으로 다시 시도'
      : next.action === 'retry_worker' ? '지적된 문제를 작업자에게 다시 맡기기'
        : next.action === 'escalate_tier' ? `더 강한 모델로 다시 시도 (${next.model}${next.effort ? ` · ${next.effort}` : ''})`
          : next.action === 'switch_engine' && next.engine ? `${ENGINE_LABELS[next.engine]}로 인계${next.model ? ` (${next.model})` : ''}`
            : null;
  return { escalation, agentName: last?.agent.name ?? null, label, busy, error, run, dismiss, takeHandoff, handoffOnUsageLimit, switchBack };
}
