import { CirclePause } from 'lucide-react';

import { formatTimeLeft } from '@/modules/aidev-router';
import type { DelegatePause } from '@/shared/types';

/**
 * Used by ChatScreen (OR-32): in an orchestration chat, one line per turn paused on a usage limit. The runtime resumes it by
 * itself once the limit lifts; "취소" drops it.
 */
export function DelegatePausePrompt({ pauses, error, onCancel }: { pauses: DelegatePause[]; error: string | null; onCancel: (id: string) => void }) {
  if (!pauses.length) return null;
  return (
    <div className="mx-3 mb-2 rounded-xl border border-warn/40 bg-warn/10 p-3 space-y-2" role="status" data-testid="delegate-pause-card">
      {pauses.map((pause) => (
        <div key={pause.id} className="flex items-start gap-2">
          <CirclePause size={16} className="mt-0.5 shrink-0 text-warn" />
          <div className="flex-1 min-w-0 text-[13px]">
            일시정지됨 — {pause.detail}. 한도가 풀리면 자동으로 이어 갑니다
            {pause.blockedUntil ? <div className="text-[12px] text-muted mt-0.5">해제까지 {formatTimeLeft(pause.blockedUntil)}</div> : null}
          </div>
          <button type="button" onClick={() => onCancel(pause.id)} className="shrink-0 h-9 px-3 rounded-lg border border-line text-[13px]">취소</button>
        </div>
      ))}
      {error ? <div className="text-[12px] text-danger">{error}</div> : null}
    </div>
  );
}
