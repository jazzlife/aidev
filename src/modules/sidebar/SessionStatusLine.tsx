import { CirclePause, Loader2, OctagonAlert, RotateCw, ShieldAlert, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';

import { useSessionListStatus } from '@/shared/context/SessionProtectionContext';
import { cn } from '@/shared/utils';
import type { SessionListStatus, SessionWorker } from '@/shared/types';

/** A running turn with no event from it or any of its sub-agents for this long reads as stuck, not busy. */
const QUIET_AFTER_MS = 10 * 60_000;
const ENGINE_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' };

type Tone = 'working' | 'waiting' | 'stopped';
type StatusLine = { tone: Tone; icon: LucideIcon; spin?: boolean; text: string };

const TONE_CLASSES: Record<Tone, string> = {
  working: 'text-blue-600 dark:text-blue-400',
  waiting: 'text-amber-600 dark:text-amber-400',
  stopped: 'text-red-600 dark:text-red-400',
};

const engineLabel = (engine: string | null, model: string | null) =>
  [engine ? ENGINE_LABELS[engine] ?? engine : null, model].filter(Boolean).join(' ');

const workerLabel = (worker: SessionWorker) =>
  [worker.role, engineLabel(worker.engine, worker.model)].filter(Boolean).join(' · ');

const minutesSince = (time: number, now: number) => Math.max(0, Math.floor((now - time) / 60_000));

const clockTime = (time: number) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The line a chat's row shows, by priority: approvals, quiet, who works — or why it stopped. Null: nothing to say. */
function describeStatus(status: SessionListStatus | null, isProcessing: boolean, provider: string, now: number, t: TFunction): StatusLine | null {
  const running = status?.running ?? null;
  if (running || isProcessing) {
    if (running && running.approvals > 0) {
      return { tone: 'waiting', icon: ShieldAlert, text: t('sessionStatus.approval', { count: running.approvals, defaultValue: 'Waiting for approval ({{count}})' }) };
    }
    const workers = running?.workers ?? [];
    // an orchestration chat names its sub-agents at work; any other turn, its own engine and model
    const who = workers.length > 0
      ? workers.length > 1
        ? t('sessionStatus.workersMore', { who: workerLabel(workers[0]), count: workers.length - 1, defaultValue: '{{who}} +{{count}}' })
        : workerLabel(workers[0])
      : engineLabel(running?.provider || provider, running?.model ?? null);
    if (running && now - running.lastProgressAt >= QUIET_AFTER_MS) {
      return { tone: 'waiting', icon: TriangleAlert, text: t('sessionStatus.quiet', { who, minutes: minutesSince(running.lastProgressAt, now), defaultValue: '{{who}} · no response for {{minutes}} min' }) };
    }
    const minutes = running ? minutesSince(running.startedAt, now) : 0;
    return {
      tone: 'working',
      icon: Loader2,
      spin: true,
      text: minutes > 0
        ? t('sessionStatus.workingFor', { who, minutes, defaultValue: '{{who}} working · {{minutes}} min' })
        : t('sessionStatus.working', { who, defaultValue: '{{who}} working' }),
    };
  }

  const stop = status?.stop;
  if (!stop) return null;
  const until = stop.until ? clockTime(stop.until) : null;
  switch (stop.kind) {
    case 'paused':
      return { tone: 'waiting', icon: CirclePause, text: until
        ? t('sessionStatus.pausedUntil', { detail: stop.detail ?? '', until, defaultValue: 'Paused ({{detail}}) · resumes {{until}}' })
        : t('sessionStatus.paused', { detail: stop.detail ?? '', defaultValue: 'Paused ({{detail}})' }) };
    case 'limit':
      return { tone: 'waiting', icon: CirclePause, text: until
        ? t('sessionStatus.limitUntil', { until, defaultValue: 'Stopped on a usage limit · resets {{until}}' })
        : t('sessionStatus.limit', { defaultValue: 'Stopped on a usage limit' }) };
    case 'resuming':
      return { tone: 'working', icon: RotateCw, text: t('sessionStatus.resuming', { defaultValue: 'Resuming after a restart' }) };
    case 'cut':
      return { tone: 'stopped', icon: OctagonAlert, text: stop.detail
        ? t('sessionStatus.cutDetail', { detail: stop.detail, defaultValue: 'Stopped · {{detail}}' })
        : t('sessionStatus.cut', { defaultValue: 'Stopped · cut by a server restart' }) };
    case 'failed':
      return { tone: 'stopped', icon: OctagonAlert, text: t('sessionStatus.failed', { defaultValue: 'Stopped on an error' }) };
    default:
      return null;
  }
}

type SessionStatusLineProps = {
  sessionId: string;
  provider: string;
  /** The client's own view, so a turn just sent shows before the next poll lists it. */
  isProcessing: boolean;
  currentTime: Date;
  t: TFunction;
  className?: string;
};

/**
 * Used by SidebarSessionItem and SidebarRecentConversations: the line under a chat's title that tells, from the list
 * alone, who is working on it and that it moves, that it waits on an approval or went quiet, or why it stopped.
 */
export default function SessionStatusLine({ sessionId, provider, isProcessing, currentTime, t, className }: SessionStatusLineProps) {
  const status = useSessionListStatus(sessionId);
  const line = describeStatus(status, isProcessing, provider, currentTime.getTime(), t);
  if (!line) return null;
  const Icon = line.icon;
  return (
    <span
      role="status"
      data-testid="session-status-line"
      data-tone={line.tone}
      title={line.text}
      className={cn('flex min-w-0 items-center gap-1 text-[11px] leading-4', TONE_CLASSES[line.tone], className)}
    >
      <Icon className={cn('h-3 w-3 flex-shrink-0', line.spin && 'animate-spin')} aria-hidden />
      <span className="min-w-0 truncate">{line.text}</span>
    </span>
  );
}

type WorkingChildMarkProps = {
  parentSessionId: string;
  childSessionId: string;
  t: TFunction;
};

/** Used by SidebarChildSessions: marks the sub-conversation a sub-agent is working in right now. */
export function WorkingChildMark({ parentSessionId, childSessionId, t }: WorkingChildMarkProps) {
  const status = useSessionListStatus(parentSessionId);
  if (!status?.running?.workers.some((worker) => worker.sessionId === childSessionId)) return null;
  const label = t('sessionStatus.childWorking', { defaultValue: 'Working' });
  return <Loader2 className="h-3 w-3 flex-shrink-0 animate-spin text-blue-500" aria-label={label} data-testid="child-session-working" />;
}
