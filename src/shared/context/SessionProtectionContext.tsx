import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { ReactNode } from 'react';

import {
  useSessionProtection,
} from '@/shared/hooks/useSessionProtection';
import type { IsSessionProcessing, MarkSessionIdle, MarkSessionProcessing, SessionActivityMap, SessionListStatus, SessionStop, SessionWorker, SyncProcessingSessions } from '@/shared/types';
import { api } from '@/shared/api';

type RunningSessionApiItem = {
  sessionId?: unknown;
  startedAt?: unknown;
  statusText?: unknown;
  canInterrupt?: unknown;
  provider?: unknown;
  model?: unknown;
  lastEventAt?: unknown;
  workers?: unknown;
  approvals?: unknown;
  background?: unknown;
};

type StoppedSessionApiItem = {
  sessionId?: unknown;
  kind?: unknown;
  detail?: unknown;
  until?: unknown;
};

type RunningSessionsApiPayload = {
  data?: {
    sessions?: RunningSessionApiItem[];
    stopped?: StoppedSessionApiItem[];
    now?: unknown;
  };
};

const STOP_KINDS: ReadonlySet<string> = new Set(['paused', 'resuming', 'cut', 'failed', 'limit']);
const finiteNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const optionalText = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * The chat list's status of every chat that is running or stopped, from one poll payload. Server times are moved to
 * the client clock (`now` is the server's), so elapsed and quiet times read right on a device whose clock is off.
 */
function parseSessionListStatuses(payload: RunningSessionsApiPayload['data']): Map<string, SessionListStatus> {
  const serverNow = finiteNumber(payload?.now);
  const shift = serverNow === null ? 0 : Date.now() - serverNow;
  const toClient = (value: unknown): number | null => {
    const time = finiteNumber(value);
    return time === null ? null : time + shift;
  };
  const statuses = new Map<string, SessionListStatus>();

  for (const item of Array.isArray(payload?.stopped) ? payload.stopped : []) {
    if (typeof item.sessionId !== 'string' || !item.sessionId || typeof item.kind !== 'string' || !STOP_KINDS.has(item.kind)) continue;
    const stop: SessionStop = { kind: item.kind as SessionStop['kind'], detail: optionalText(item.detail), until: toClient(item.until) };
    statuses.set(item.sessionId, { running: null, stop });
  }

  for (const item of Array.isArray(payload?.sessions) ? payload.sessions : []) {
    if (typeof item.sessionId !== 'string' || !item.sessionId) continue;
    const startedAt = toClient(item.startedAt) ?? Date.now();
    const workers: SessionWorker[] = (Array.isArray(item.workers) ? item.workers as Record<string, unknown>[] : []).map((worker) => ({
      role: optionalText(worker.role),
      engine: optionalText(worker.engine),
      model: optionalText(worker.model),
      sessionId: optionalText(worker.sessionId),
      startedAt: toClient(worker.startedAt) ?? startedAt,
      lastProgressAt: toClient(worker.lastProgressAt) ?? startedAt,
    }));
    // quiet means neither the turn nor any of its sub-agents sent anything
    const lastProgressAt = Math.max(toClient(item.lastEventAt) ?? startedAt, ...workers.map((worker) => worker.lastProgressAt));
    statuses.set(item.sessionId, {
      running: {
        provider: optionalText(item.provider) ?? '',
        model: optionalText(item.model),
        startedAt,
        lastProgressAt,
        workers,
        approvals: finiteNumber(item.approvals) ?? 0,
        background: item.background === true,
      },
      stop: null,
    });
  }

  return statuses;
}

/**
 * Keeps each chat's previous status object while it reads the same, so a row re-renders only when its own line
 * changes. Progress times count by the minute here: the list shows quiet time in minutes.
 */
function reuseUnchangedStatuses(previous: ReadonlyMap<string, SessionListStatus>, next: Map<string, SessionListStatus>): ReadonlyMap<string, SessionListStatus> {
  const signature = (status: SessionListStatus) => JSON.stringify(status, (key, value: unknown) => (
    (key === 'lastProgressAt' || key === 'startedAt' || key === 'until') && typeof value === 'number' ? Math.floor(value / 60_000) : value
  ));
  let changed = previous.size !== next.size;
  for (const [sessionId, status] of next) {
    const before = previous.get(sessionId);
    if (before && signature(before) === signature(status)) {
      next.set(sessionId, before);
    } else {
      changed = true;
    }
  }
  return changed ? next : previous;
}

type SessionProtectionActions = {
  markSessionProcessing: MarkSessionProcessing;
  markSessionIdle: MarkSessionIdle;
  syncProcessingSessions: SyncProcessingSessions;
  isSessionProcessing: IsSessionProcessing;
};

const SessionProtectionStateContext = createContext<SessionActivityMap | null>(null);
const SessionProtectionActionsContext = createContext<SessionProtectionActions | null>(null);
const BusySessionIdsContext = createContext<ReadonlySet<string> | null>(null);
const SessionListStatusContext = createContext<ReadonlyMap<string, SessionListStatus>>(new Map());

/**
 * The set of session ids currently producing a response, with a stable identity
 * while membership is unchanged.
 *
 * Every provider `status` frame rewrites an entry's `statusText`, which
 * allocates a new activity map several times a second during a run. Consumers
 * that only need membership — the sidebar renders a dot per row and a running
 * count — would re-render on all of it.
 */
function useBusySessionIds(processingSessions: SessionActivityMap): ReadonlySet<string> {
  // Deriving the set from a membership key, rather than from the map, keeps its
  // identity stable across the `statusText` rewrites without reading a ref
  // during render. Session ids never contain a NUL, so it is a safe separator.
  const membershipKey = [...processingSessions.keys()].sort().join('\u0000');

  return useMemo(
    () => new Set(membershipKey ? membershipKey.split('\u0000') : []),
    [membershipKey],
  );
}

const parseStartedAt = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** Mounted by the project-workspace route; tracks which sessions are producing a response so chat, sidebar and project-workspace agree on session activity. */
export function SessionProtectionProvider({ children }: { children: ReactNode }) {
  const {
    processingSessions,
    markSessionProcessing,
    markSessionIdle,
    syncProcessingSessions,
    isSessionProcessing,
  } = useSessionProtection();

  const [sessionListStatuses, setSessionListStatuses] = useState<ReadonlyMap<string, SessionListStatus>>(() => new Map());

  const refreshRunningSessions = useCallback(async () => {
    try {
      const response = await api.runningSessions();
      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as RunningSessionsApiPayload;
      const sessions = Array.isArray(payload.data?.sessions) ? payload.data.sessions : [];
      const statuses = parseSessionListStatuses(payload.data);
      setSessionListStatuses((previous) => reuseUnchangedStatuses(previous, statuses));

      syncProcessingSessions(
        sessions
          .map((session) => {
            if (typeof session.sessionId !== 'string' || !session.sessionId) {
              return null;
            }

            return {
              sessionId: session.sessionId,
              startedAt: parseStartedAt(session.startedAt),
              statusText: typeof session.statusText === 'string' ? session.statusText : undefined,
              canInterrupt: typeof session.canInterrupt === 'boolean' ? session.canInterrupt : undefined,
            };
          })
          .filter((session): session is NonNullable<typeof session> => Boolean(session)),
      );
    } catch (error) {
      console.error('[SessionProtection] Failed to sync running sessions:', error);
    }
  }, [syncProcessingSessions]);

  useEffect(() => {
    void refreshRunningSessions();
  }, [refreshRunningSessions]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void refreshRunningSessions();
    }, 5000);

    return () => window.clearInterval(interval);
  }, [refreshRunningSessions]);

  const actions = useMemo<SessionProtectionActions>(
    () => ({
      markSessionProcessing,
      markSessionIdle,
      syncProcessingSessions,
      isSessionProcessing,
    }),
    [
      isSessionProcessing,
      markSessionIdle,
      markSessionProcessing,
      syncProcessingSessions,
    ],
  );

  const busySessionIds = useBusySessionIds(processingSessions);

  return (
    <SessionProtectionActionsContext.Provider value={actions}>
      <BusySessionIdsContext.Provider value={busySessionIds}>
        <SessionProtectionStateContext.Provider value={processingSessions}>
          <SessionListStatusContext.Provider value={sessionListStatuses}>
            {children}
          </SessionListStatusContext.Provider>
        </SessionProtectionStateContext.Provider>
      </BusySessionIdsContext.Provider>
    </SessionProtectionActionsContext.Provider>
  );
}

/**
 * Membership-only view of the running sessions. Prefer this over
 * useProcessingSessions wherever the activity details are not rendered.
 */
export function useBusySessionIdSet(): ReadonlySet<string> {
  const busySessionIds = useContext(BusySessionIdsContext);
  if (!busySessionIds) {
    throw new Error('useBusySessionIdSet must be used within SessionProtectionProvider');
  }
  return busySessionIds;
}

/**
 * Used by the sidebar's chat rows: one chat's status from the server's poll (who works, approvals, quiet time, or why
 * it stopped); null when it is neither running nor stopped. A chat whose run started a moment ago may be processing
 * before the next poll lists it.
 */
export function useSessionListStatus(sessionId: string): SessionListStatus | null {
  return useContext(SessionListStatusContext).get(sessionId) ?? null;
}

export function useProcessingSessions(): SessionActivityMap {
  const processingSessions = useContext(SessionProtectionStateContext);
  if (!processingSessions) {
    throw new Error('useProcessingSessions must be used within SessionProtectionProvider');
  }
  return processingSessions;
}

export function useSessionProtectionActions(): SessionProtectionActions {
  const actions = useContext(SessionProtectionActionsContext);
  if (!actions) {
    throw new Error('useSessionProtectionActions must be used within SessionProtectionProvider');
  }
  return actions;
}
