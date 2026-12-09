import { CirclePause } from 'lucide-react';

import { formatTimeLeft } from '@/modules/aidev-router/hooks/useUsageLimits';
import type { DelegatePause } from '@/shared/types';

type DelegatePauseCardProps = {
  pauses: DelegatePause[];
  error: string | null;
  onCancel: (id: string) => void;
};

/**
 * Used by ChatInterface (workbench; the mobile app draws its own with its tokens) — OR-32: in an orchestration chat, one
 * line per turn paused on a usage limit (the conductor's own or a sub-task's). The runtime resumes it by itself once the
 * limit lifts; "취소" drops it.
 */
export function DelegatePauseCard({ pauses, error, onCancel }: DelegatePauseCardProps) {
  if (!pauses.length) return null;
  return (
    <div className="space-y-1.5 border-t border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-[12px] text-amber-900 dark:text-amber-100" role="status" data-testid="delegate-pause-card">
      {pauses.map((pause) => (
        <div key={pause.id} className="flex items-start gap-2">
          <CirclePause size={13} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            일시정지됨 — {pause.detail}. 한도가 풀리면 자동으로 이어 갑니다
            {pause.blockedUntil ? <span className="text-muted-foreground"> · 해제까지 {formatTimeLeft(pause.blockedUntil)}</span> : null}
          </div>
          <button type="button" onClick={() => onCancel(pause.id)} className="h-6 shrink-0 rounded-md border border-border bg-background px-2 text-foreground hover:bg-accent">취소</button>
        </div>
      ))}
      {error ? <div className="text-red-600">{error}</div> : null}
    </div>
  );
}
