import { useTranslation } from 'react-i18next';
import { Mic, Loader2 } from 'lucide-react';

import { PromptInputButton } from '@/modules/chat/composer/PromptInput';
import { useHoldToTalk } from '@/shared/hooks/useHoldToTalk';
import type { VoiceInputState } from '@/shared/types';
import { cn } from '@/shared/utils';

type Props = {
  state: VoiceInputState;
  onPress: () => void;
  onRelease: () => void;
  errorMsg?: string | null;
};

// Rendered by chat's ChatComposer next to the voice chat button.
// Push-to-talk: records while held (pointer, or Space/Enter) and puts the transcript into the input box when let go.
export default function VoiceInputButton({ state, onPress, onRelease, errorMsg }: Props) {
  const { t } = useTranslation('chat');
  const hold = useHoldToTalk(onPress, onRelease);
  const recording = state === 'recording';
  const label = recording
    ? t('voice.releaseToTranscribe')
    : state === 'transcribing' ? t('voice.transcribing') : t('voice.input');
  const bubble = errorMsg || (recording ? label : null);

  return (
    <span className="relative inline-flex">
      {bubble && (
        <span
          className={cn(
            'pointer-events-none absolute bottom-full left-0 z-10 mb-1 w-max max-w-64 rounded px-2 py-1 text-xs shadow-lg',
            errorMsg ? 'bg-red-600 text-white' : 'bg-foreground text-background',
          )}
        >
          {bubble}
        </span>
      )}
      {/* A plain title, not the shared tooltip: that one opens on a long touch and stays open after it. */}
      <PromptInputButton
        title={label}
        aria-label={label}
        aria-pressed={recording}
        data-testid="voice-input"
        className={cn(recording && 'bg-red-500/15 text-red-500 hover:bg-red-500/15 hover:text-red-500')}
        {...hold}
      >
        {state === 'transcribing' ? <Loader2 className="animate-spin" /> : <Mic />}
      </PromptInputButton>
    </span>
  );
}
