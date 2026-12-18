import { useEffect, useMemo, useRef, useState } from 'react';

import { aidevApi } from '@/modules/aidev-router/api';
import { isOrchestrationChat, useRoutingState } from '@/modules/aidev-router/store';
import { roleCharacter } from '@/modules/aidev-router/utils/minimiSprites';
import type { MinimiCharacter } from '@/modules/aidev-router/utils/minimiSprites';
import { useSessionListStatus } from '@/shared/context/SessionProtectionContext';
import type { SessionListStatus } from '@/shared/types';

/**
 * What a crew member is doing; told by motion only (no bubbles — they would be cut off by the composer). `off`: a role
 * the user named that has no task right now — the strip lets it rest or play.
 */
export type CrewPose = 'work' | 'idle' | 'alert' | 'cheer' | 'sleep' | 'off';

/** One character in the crew strip: the conductor, a named role (on duty or off), or a sub-agent with no named role. */
export type CrewMember = {
  key: string;
  conductor: boolean;
  /** A role the user named for this chat: it stays on the strip, resting between its tasks. */
  stationed: boolean;
  character: MinimiCharacter;
  /** Which of the character's people draws it: members on the strip with the same look get different ones. */
  variant: number;
  role: string | null;
  engine: string | null;
  model: string | null;
  /** The sub-agent's sub-conversation (child session) while it works, once its engine named one. */
  sessionId: string | null;
  startedAt: number;
  pose: CrewPose;
  /** A sub-agent with no named role that finished: it cheers, then goes. */
  leaving: boolean;
};

/** The roles the user named for an orchestration chat, by role name (the gateway's role table). */
export type CrewRoles = Record<string, { engine: string; model?: string | null }>;

/** A crew member as read from one poll, before it gets its person on the strip. */
type CrewDraft = Omit<CrewMember, 'variant'>;

/** No event from a sub-agent (or the whole turn, for the conductor) for this long: it stands idle instead of working. */
const QUIET_MS = 2 * 60_000;
/** How long a finished sub-agent cheers: a named role then rests again, any other one leaves the strip. */
export const CREW_LEAVE_MS = 1600;
/** The same sub-agent across polls: start times move a little with the client-clock shift of each poll. */
const SAME_START_MS = 3000;

/**
 * The crew of one chat from the chat list's 5-second poll and the chat's role table: the conductor while an orchestration
 * chat runs or is paused, then every named role (working when one of the running sub-agents has that role, off duty
 * otherwise), then the sub-agents no named role took, by start time. Everyone sleeps while the chat is paused on a limit.
 */
export function crewFromStatus(status: SessionListStatus | null, orchestration: boolean, now: number, roles: CrewRoles | null = null): CrewDraft[] {
  const running = status?.running ?? null;
  const stop = status?.stop ?? null;
  const asleep = stop?.kind === 'paused' || stop?.kind === 'limit';
  const shown = running ? orchestration || running.workers.length > 0 : orchestration && (asleep || stop?.kind === 'resuming');
  if (!shown) return [];

  const conductorPose: CrewPose = asleep ? 'sleep'
    : running && running.approvals > 0 ? 'alert'
      : running && now - running.lastProgressAt < QUIET_MS ? 'work' : 'idle';
  const conductor: CrewDraft = {
    key: 'conductor', conductor: true, stationed: false, character: 'conductor', role: null, engine: running?.provider || null,
    model: running?.model ?? null, sessionId: null, startedAt: running?.startedAt ?? 0, pose: conductorPose, leaving: false,
  };
  const workers = [...(running?.workers ?? [])].sort((a, b) => a.startedAt - b.startedAt);
  const workPose = (lastProgressAt: number): CrewPose => (asleep ? 'sleep' : now - lastProgressAt < QUIET_MS ? 'work' : 'idle');
  // a named role takes the first running sub-agent of its name (the gateway matches role names case-insensitively)
  const stationed = Object.entries(roles ?? {}).map(([role, spec]): CrewDraft => {
    const index = workers.findIndex((worker) => worker.role?.trim().toLowerCase() === role.trim().toLowerCase());
    const worker = index >= 0 ? workers.splice(index, 1)[0] : null;
    return {
      key: `role:${role.trim().toLowerCase()}`, conductor: false, stationed: true, character: roleCharacter(role), role,
      engine: worker?.engine ?? spec.engine, model: worker?.model ?? spec.model ?? null, sessionId: worker?.sessionId ?? null,
      startedAt: worker?.startedAt ?? 0, pose: worker ? workPose(worker.lastProgressAt) : asleep ? 'sleep' : 'off', leaving: false,
    };
  });
  const extras = workers.map((worker): CrewDraft => ({
    key: `w${Math.round(worker.startedAt)}-${worker.role ?? ''}`, conductor: false, stationed: false, character: roleCharacter(worker.role),
    role: worker.role, engine: worker.engine, model: worker.model, sessionId: worker.sessionId, startedAt: worker.startedAt,
    pose: workPose(worker.lastProgressAt), leaving: false,
  }));
  return [conductor, ...stationed, ...extras];
}

const sameWorker = (a: CrewDraft, b: CrewDraft) => (a.sessionId && b.sessionId
  ? a.sessionId === b.sessionId
  : a.role === b.role && Math.abs(a.startedAt - b.startedAt) < SAME_START_MS);
const onDuty = (member: CrewDraft) => !member.conductor && (member.pose === 'work' || member.pose === 'idle');

/**
 * Gives the next crew stable keys and people from the previous one and tells what changed: `gone`, the previous
 * sub-agents without a named role that are no longer listed; `finished`, the named roles whose task just ended. The
 * conductor and a named role keep their key; any other sub-agent keeps its key when its sub-conversation id or engine
 * arrives. A newcomer's person is the first of its look no one on the strip has — the previous crew and `leaving`.
 */
export function reconcileCrew(previous: CrewMember[], next: CrewDraft[], leaving: CrewMember[] = []): { crew: CrewMember[]; gone: CrewMember[]; finished: string[] } {
  const unmatched = previous.filter((member) => !member.conductor && !member.stationed);
  const kept = next.map((member): CrewMember | null => {
    if (member.conductor || member.stationed) {
      const before = previous.find((other) => other.key === member.key);
      if (before) return { ...member, variant: before.variant };
      // a sub-agent drawn on its own until the role table arrived is the same one, now at its role's place
      const index = member.sessionId || member.startedAt ? unmatched.findIndex((other) => sameWorker(other, member)) : -1;
      return index >= 0 ? { ...member, variant: unmatched.splice(index, 1)[0].variant } : null;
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
  const finished = crew.filter((member) => member.stationed && member.pose === 'off'
    && previous.some((before) => before.key === member.key && onDuty(before))).map((member) => member.key);
  return { crew, gone: unmatched, finished };
}

/** The open chat's role table: the latest route on this page, else what the gateway stored for the chat. */
function useCrewRoles(sessionId: string | null): CrewRoles | null {
  const routed = useRoutingState().routes[sessionId ?? '']?.route.orchestration?.roles ?? null;
  // the stored table, read once per chat (a later send's route carries any change)
  const [stored, setStored] = useState<{ sessionId: string; roles: CrewRoles | null } | null>(null);
  useEffect(() => {
    if (!sessionId) return undefined;
    let alive = true;
    aidevApi.sessionSettings(sessionId)
      .then((settings) => { if (alive) setStored({ sessionId, roles: settings.orchestration?.roles ?? null }); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [sessionId]);
  return routed ?? (stored?.sessionId === sessionId ? stored.roles : null);
}

/** What the crew strip draws: the members in order, and the clock their minutes and quiet checks were read at. */
type CrewView = { crew: CrewMember[]; now: number };

/** The crew as last drawn, kept to give the next poll stable keys and to tell who finished. */
type CrewTrack = {
  sessionId: string | null;
  status: SessionListStatus | null;
  orchestration: boolean;
  roles: CrewRoles | null;
  now: number;
  crew: CrewMember[];
  /** Sub-agents without a named role that finished, cheering on their way out. */
  leavers: CrewMember[];
  /** Named roles whose task just ended, cheering before they rest again. */
  cheering: string[];
};

/**
 * Used by OrchestrationCrew: the open chat's crew. A sub-agent that finishes while the chat still runs cheers for
 * CREW_LEAVE_MS — a named role then goes back to resting, any other one leaves. A chat that stops takes everyone along.
 */
export function useOrchestrationCrew(sessionId: string | null): CrewView {
  const status = useSessionListStatus(sessionId ?? '');
  const roles = useCrewRoles(sessionId);
  // a chat with a role table is an orchestration chat even before this page confirmed it
  const orchestration = isOrchestrationChat(useRoutingState(), sessionId) || roles !== null;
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
    sessionId, status, orchestration, roles, now, crew: reconcileCrew([], crewFromStatus(status, orchestration, now, roles)).crew, leavers: [], cheering: [],
  }));
  let current = track;
  if (track.sessionId !== sessionId || track.status !== status || track.orchestration !== orchestration || track.roles !== roles || track.now !== now) {
    const sameChat = track.sessionId === sessionId;
    const result = reconcileCrew(sameChat ? track.crew : [], crewFromStatus(status, orchestration, now, roles), sameChat ? track.leavers : []);
    const gone = sameChat && running ? result.gone.map((member): CrewMember => ({ ...member, pose: 'cheer', leaving: true })) : [];
    const leavers = sameChat ? [...track.leavers.filter((left) => !gone.some((member) => member.key === left.key)), ...gone] : [];
    const cheering = sameChat && running ? [...track.cheering.filter((key) => !result.finished.includes(key)), ...result.finished] : [];
    current = { sessionId, status, orchestration, roles, now, crew: result.crew, leavers, cheering };
    setTrack(current);
  }

  // each cheer ends on its own timer, so a newer finish does not hold an older one
  const cheerTimers = useRef(new Map<string, number>());
  useEffect(() => {
    const ending = [...track.leavers.map((left) => left.key), ...track.cheering];
    for (const key of ending) {
      if (cheerTimers.current.has(key)) continue;
      cheerTimers.current.set(key, window.setTimeout(() => {
        cheerTimers.current.delete(key);
        setTrack((latest) => ({ ...latest, leavers: latest.leavers.filter((left) => left.key !== key), cheering: latest.cheering.filter((done) => done !== key) }));
      }, CREW_LEAVE_MS));
    }
  }, [track.leavers, track.cheering]);
  useEffect(() => {
    const timers = cheerTimers.current;
    return () => { timers.forEach((timer) => window.clearTimeout(timer)); timers.clear(); };
  }, []);

  // a named role cheers only while it is still off duty; a leaver whose key came back is shown once, as the running one
  const crew = useMemo(() => [
    ...current.crew.map((member) => (member.pose === 'off' && current.cheering.includes(member.key) ? { ...member, pose: 'cheer' as const } : member)),
    ...current.leavers.filter((left) => !current.crew.some((member) => member.key === left.key)),
  ], [current.crew, current.leavers, current.cheering]);
  return { crew, now: current.now };
}
