import { Loader2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { useSessionListStatus } from '@/shared/context/SessionProtectionContext';
import { Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { SessionListStatus, SessionWorker } from '@/shared/types';

/** A running turn with no event from it or any of its sub-agents for this long reads as stuck, not busy. */
const QUIET_AFTER_MS = 10 * 60_000;
const ENGINE_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' };

type Tone = 'working' | 'waiting' | 'stopped';
type StatusLine = { tone: Tone; text: string };

const engineLabel = (engine: string | null, model: string | null) =>
  [engine ? ENGINE_LABELS[engine] ?? engine : null, model].filter(Boolean).join(' ');

const workerLabel = (worker: SessionWorker) =>
  [worker.role, engineLabel(worker.engine, worker.model)].filter(Boolean).join(' · ');

const minutesSince = (time: number, now: number) => Math.max(0, Math.floor((now - time) / 60_000));

const clockTime = (time: number) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** What a chat's row tells, by priority: approvals, quiet, who works — or why it stopped. Null: nothing to say. */
function describeStatus(status: SessionListStatus | null, isProcessing: boolean, provider: string, now: number, t: TFunction): StatusLine | null {
  const running = status?.running ?? null;
  if (running || isProcessing) {
    if (running && running.approvals > 0) {
      return { tone: 'waiting', text: t('sessionStatus.approval', { count: running.approvals, defaultValue: 'Waiting for approval ({{count}})' }) };
    }
    const workers = running?.workers ?? [];
    // an orchestration chat names its sub-agents at work; any other turn, its own engine and model
    const who = workers.length > 0
      ? workers.length > 1
        ? t('sessionStatus.workersMore', { who: workerLabel(workers[0]), count: workers.length - 1, defaultValue: '{{who}} +{{count}}' })
        : workerLabel(workers[0])
      : engineLabel(running?.provider || provider, running?.model ?? null);
    if (running?.background) {
      // work the turn left running in the background (worker CLIs, agents) reports only when it ends: never "quiet"
      return { tone: 'working', text: t('sessionStatus.background', { who, minutes: minutesSince(running.startedAt, now), defaultValue: '{{who}} · background work running · {{minutes}} min' }) };
    }
    // sub-agents at work keep an orchestration chat blue: one can run a long command without a word, and a stuck one is
    // stopped by the runtime's own watchdog (30 min) and reported — amber would read as the work being neglected
    if (running && workers.length === 0 && now - running.lastProgressAt >= QUIET_AFTER_MS) {
      return { tone: 'waiting', text: t('sessionStatus.quiet', { who, minutes: minutesSince(running.lastProgressAt, now), defaultValue: '{{who}} · no response for {{minutes}} min' }) };
    }
    const minutes = running ? minutesSince(running.startedAt, now) : 0;
    return {
      tone: 'working',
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
      return { tone: 'waiting', text: until
        ? t('sessionStatus.pausedUntil', { detail: stop.detail ?? '', until, defaultValue: 'Paused ({{detail}}) · resumes {{until}}' })
        : t('sessionStatus.paused', { detail: stop.detail ?? '', defaultValue: 'Paused ({{detail}})' }) };
    case 'limit':
      return { tone: 'waiting', text: until
        ? t('sessionStatus.limitUntil', { until, defaultValue: 'Stopped on a usage limit · resets {{until}}' })
        : t('sessionStatus.limit', { defaultValue: 'Stopped on a usage limit' }) };
    case 'resuming':
      return { tone: 'working', text: t('sessionStatus.resuming', { defaultValue: 'Resuming after a restart' }) };
    case 'cut':
      return { tone: 'stopped', text: stop.detail
        ? t('sessionStatus.cutDetail', { detail: stop.detail, defaultValue: 'Stopped · {{detail}}' })
        : t('sessionStatus.cut', { defaultValue: 'Stopped · cut by a server restart' }) };
    case 'failed':
      return { tone: 'stopped', text: t('sessionStatus.failed', { defaultValue: 'Stopped on an error' }) };
    default:
      return null;
  }
}

type SessionStatusDotProps = {
  sessionId: string;
  provider: string;
  /** The client's own view, so a turn just sent shows before the next poll lists it. */
  isProcessing: boolean;
  /** Something happened in the chat while it was not open (and it is not the selected one). */
  needsAttention: boolean;
  /** Touched recently (the Projects rows only; the Conversations list is ordered by recency). */
  isRecent?: boolean;
  currentTime: Date;
  t: TFunction;
};

// amber is kept for what waits on the user or went wrong; a turn that simply finished (news unseen) is green
const DOT_CLASSES: Record<Tone | 'attention' | 'recent', string> = {
  stopped: 'bg-red-500',
  waiting: 'bg-amber-500',
  attention: 'bg-green-500',
  working: 'bg-blue-500',
  recent: 'bg-green-500',
};

/**
 * Used by SidebarSessionItem and SidebarRecentConversations: the pulsing dot at a chat row's left edge. Its colour tells
 * the chat's state from the list alone — red stopped, amber waiting on an approval / quiet / on a limit, blue working
 * (its turn, or the background work the turn left running), green finished with a new response or touched recently —
 * and its tooltip says which, and who works on it for how long.
 */
export default function SessionStatusDot({ sessionId, provider, isProcessing, needsAttention, isRecent = false, currentTime, t }: SessionStatusDotProps) {
  const status = useSessionListStatus(sessionId);
  const line = status ? describeStatus(status, isProcessing, provider, currentTime.getTime(), t) : null;
  // a stop or a wait first, then working — a running chat's own stream counts as unseen news too, so news must not
  // hide that it still works — then a finished turn's unseen response, then recent activity
  const dot: { tone: keyof typeof DOT_CLASSES; label: string } | null = line && line.tone !== 'working'
    ? { tone: line.tone, label: line.text }
    : line || isProcessing
      ? { tone: 'working', label: line?.text ?? t('tooltips.processingSessionIndicator', 'Processing session') }
      : needsAttention
        ? { tone: 'attention', label: t('tooltips.newActivityIndicator', { defaultValue: 'New response' }) }
        : isRecent
          ? { tone: 'recent', label: t('tooltips.activeSessionIndicator') }
          : null;
  if (!dot) return null;
  return (
    <div className="absolute left-0 top-1/2 -translate-x-1 -translate-y-1/2 transform">
      <Tooltip content={dot.label} position="right">
        <div role="status" aria-label={dot.label} data-tone={dot.tone} className={cn('h-2 w-2 animate-pulse rounded-full', DOT_CLASSES[dot.tone])} />
      </Tooltip>
    </div>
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
