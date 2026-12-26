import { useEffect, useMemo, useRef, useState } from 'react';

import { isOrchestrationChat, useRoutingState } from '@/modules/aidev-router/store';
import { roleCharacter } from '@/modules/aidev-router/utils/minimiSprites';
import type { MinimiCharacter } from '@/modules/aidev-router/utils/minimiSprites';
import { useSessionListStatus } from '@/shared/context/SessionProtectionContext';
import type { SessionListStatus } from '@/shared/types';

/** What a crew member is doing; told by motion only (no bubbles — they would be cut off by the composer). */
export type CrewPose = 'work' | 'idle' | 'alert' | 'cheer' | 'sleep';

/** One character in the crew strip: the conductor, or a sub-agent at work on a task. */
export type CrewMember = {
  key: string;
  conductor: boolean;
  character: MinimiCharacter;
  /** Which of the character's people draws it: members on the strip with the same look get different ones. */
  variant: number;
  role: string | null;
  engine: string | null;
  model: string | null;
  /** The sub-agent's sub-conversation (child session), once its engine named one. */
  sessionId: string | null;
  startedAt: number;
  pose: CrewPose;
  /** A sub-agent that finished its task: it cheers, then goes. */
  leaving: boolean;
};

/** A crew member as read from one poll, before it gets its person on the strip. */
type CrewDraft = Omit<CrewMember, 'variant'>;

/** No event from a sub-agent (or the whole turn, for the conductor) for this long: it stands idle instead of working. */
const QUIET_MS = 2 * 60_000;
/** How long a finished sub-agent cheers before it leaves the strip. */
export const CREW_LEAVE_MS = 1600;
/** The same sub-agent across polls: start times move a little with the client-clock shift of each poll. */
const SAME_START_MS = 3000;

/**
 * The crew of one chat from the chat list's 5-second poll: the conductor while an orchestration chat runs or is paused,
 * then the sub-agents running now, by start time. A role is on the strip only while it has a task (2026-12-27: roles
 * whose work was done stood there resting for the rest of the chat). The conductor sleeps while the chat is paused on a limit.
 */
export function crewFromStatus(status: SessionListStatus | null, orchestration: boolean, now: number): CrewDraft[] {
  const running = status?.running ?? null;
  const stop = status?.stop ?? null;
  const asleep = stop?.kind === 'paused' || stop?.kind === 'limit';
  const shown = running ? orchestration || running.workers.length > 0 : orchestration && (asleep || stop?.kind === 'resuming');
  if (!shown) return [];

  const conductorPose: CrewPose = asleep ? 'sleep'
    : running && running.approvals > 0 ? 'alert'
      : running && now - running.lastProgressAt < QUIET_MS ? 'work' : 'idle';
  const conductor: CrewDraft = {
    key: 'conductor', conductor: true, character: 'conductor', role: null, engine: running?.provider || null,
    model: running?.model ?? null, sessionId: null, startedAt: running?.startedAt ?? 0, pose: conductorPose, leaving: false,
  };
  const workers = [...(running?.workers ?? [])].sort((a, b) => a.startedAt - b.startedAt).map((worker): CrewDraft => ({
    key: `w${Math.round(worker.startedAt)}-${worker.role ?? ''}`, conductor: false, character: roleCharacter(worker.role),
    role: worker.role, engine: worker.engine, model: worker.model, sessionId: worker.sessionId, startedAt: worker.startedAt,
    pose: now - worker.lastProgressAt < QUIET_MS ? 'work' : 'idle', leaving: false,
  }));
  return [conductor, ...workers];
}

const sameWorker = (a: CrewDraft, b: CrewDraft) => (a.sessionId && b.sessionId
  ? a.sessionId === b.sessionId
  : a.role === b.role && Math.abs(a.startedAt - b.startedAt) < SAME_START_MS);

/**
 * Gives the next crew stable keys and people from the previous one and tells who is `gone`: the previous sub-agents no
 * longer listed. A sub-agent keeps its key when its sub-conversation id or engine arrives. A newcomer's person is the
 * first of its look no one on the strip has — the previous crew and `leaving`.
 */
export function reconcileCrew(previous: CrewMember[], next: CrewDraft[], leaving: CrewMember[] = []): { crew: CrewMember[]; gone: CrewMember[] } {
  const unmatched = previous.filter((member) => !member.conductor);
  const kept = next.map((member): CrewMember | null => {
    if (member.conductor) {
      const before = previous.find((other) => other.conductor);
      return before ? { ...member, variant: before.variant } : null;
    }
    const index = unmatched.findIndex((before) => sameWorker(before, member));
    if (index < 0) return null;
    const [before] = unmatched.splice(index, 1);
    return { ...member, key: before.key, variant: before.variant };
  });
  const onStrip: CrewMember[] = [...previous, ...leaving];
  const crew = next.map((member, index) => {
    const found = kept[index];
    if (found) return found;
    let variant = 0;
    while (onStrip.some((other) => other.character === member.character && other.variant === variant)) variant += 1;
    const placed = { ...member, variant };
    onStrip.push(placed);
    return placed;
  });
  return { crew, gone: unmatched };
}

/** What the crew strip draws: the members in order, and the clock their minutes and quiet checks were read at. */
type CrewView = { crew: CrewMember[]; now: number };

/** The crew as last drawn, kept to give the next poll stable keys and to tell who finished. */
type CrewTrack = {
  sessionId: string | null;
  status: SessionListStatus | null;
  orchestration: boolean;
  now: number;
  crew: CrewMember[];
  /** Sub-agents that finished, cheering on their way out. */
  leavers: CrewMember[];
};

/**
 * Used by OrchestrationCrew: the open chat's crew. A sub-agent that finishes while the chat still runs cheers for
 * CREW_LEAVE_MS, then leaves; given another task, it comes back. A chat that stops takes everyone along.
 */
export function useOrchestrationCrew(sessionId: string | null): CrewView {
  const status = useSessionListStatus(sessionId ?? '');
  const orchestration = isOrchestrationChat(useRoutingState(), sessionId);
  // the clock the quiet checks read; ticks only while the chat runs, the poll itself changes status every 5 s at most
  const [now, setNow] = useState(() => Date.now());
  const running = Boolean(status?.running);
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [running]);

  // the previous drawing, compared during render (React's "information from previous renders" pattern)
  const [track, setTrack] = useState<CrewTrack>(() => ({
    sessionId, status, orchestration, now, crew: reconcileCrew([], crewFromStatus(status, orchestration, now)).crew, leavers: [],
  }));
  let current = track;
  if (track.sessionId !== sessionId || track.status !== status || track.orchestration !== orchestration || track.now !== now) {
    const sameChat = track.sessionId === sessionId;
    const result = reconcileCrew(sameChat ? track.crew : [], crewFromStatus(status, orchestration, now), sameChat ? track.leavers : []);
    const gone = sameChat && running ? result.gone.map((member): CrewMember => ({ ...member, pose: 'cheer', leaving: true })) : [];
    const leavers = sameChat ? [...track.leavers.filter((left) => !gone.some((member) => member.key === left.key)), ...gone] : [];
    current = { sessionId, status, orchestration, now, crew: result.crew, leavers };
    setTrack(current);
  }

  // each cheer ends on its own timer, so a newer finish does not hold an older one
  const cheerTimers = useRef(new Map<string, number>());
  useEffect(() => {
    for (const { key } of track.leavers) {
      if (cheerTimers.current.has(key)) continue;
      cheerTimers.current.set(key, window.setTimeout(() => {
        cheerTimers.current.delete(key);
        setTrack((latest) => ({ ...latest, leavers: latest.leavers.filter((left) => left.key !== key) }));
      }, CREW_LEAVE_MS));
    }
  }, [track.leavers]);
  useEffect(() => {
    const timers = cheerTimers.current;
    return () => { timers.forEach((timer) => window.clearTimeout(timer)); timers.clear(); };
  }, []);

  // a leaver whose key came back is shown once, as the running one
  const crew = useMemo(() => [
    ...current.crew,
    ...current.leavers.filter((left) => !current.crew.some((member) => member.key === left.key)),
  ], [current.crew, current.leavers]);
  return { crew, now: current.now };
}
