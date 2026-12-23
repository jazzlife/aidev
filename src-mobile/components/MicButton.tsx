import { useEffect } from 'react';
import { Loader2, Mic } from 'lucide-react';

import { useDictation, useVoiceStatus } from '@m/lib/voice';
import { useHoldToTalk } from '@/shared/hooks/useHoldToTalk';

/**
 * Used by ChatScreen in the composer row: 🎤 records while it is held, and the words land in the input when it is let go.
 * Shown only when voice is on and a backend answers (the workbench's judgement); errors surface through `onError`.
 */
export function MicButton({ onText, onError, disabled }: { onText: (text: string) => void; onError: (message: string | null) => void; disabled?: boolean }) {
  const voice = useVoiceStatus();
  const dictation = useDictation(onText);
  const hold = useHoldToTalk(() => { if (!disabled) dictation.press(); }, dictation.release);
  useEffect(() => { onError(dictation.error); }, [dictation.error, onError]);
  if (!voice.enabled || (voice.backend !== 'own' && voice.backend !== 'server')) return null;
  const recording = dictation.state === 'recording';
  const busy = dictation.state === 'transcribing';
  const off = busy || (disabled && !recording);
  return (
    <span className="relative inline-flex">
      {recording ? (
        <span role="status" className="pointer-events-none absolute bottom-full left-0 z-10 mb-2 w-max rounded-lg bg-ink px-2.5 py-1.5 text-[13px] text-bg shadow-lg">듣고 있습니다. 떼면 글로 바꿉니다</span>
      ) : null}
      {/* not `disabled`: a connection that drops while held would swallow the release */}
      <button type="button" aria-disabled={off} aria-label={busy ? '받아쓰는 중' : '누르고 말하기'} aria-pressed={recording} data-testid="voice-input" {...hold}
        className={`m-touch flex items-center justify-center rounded-full ${off ? 'opacity-60' : ''} ${recording ? 'bg-danger/15 text-danger' : 'text-muted'}`}>
        {busy ? <Loader2 size={19} className="animate-spin" /> : <Mic size={19} className={recording ? 'm-pulse' : ''} />}
      </button>
    </span>
  );
}
