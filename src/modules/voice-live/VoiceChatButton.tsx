import { AudioLines } from 'lucide-react';

import { useVoiceChatControls } from '@/modules/voice-live/hooks/useVoiceChat';
import { Button, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

/** Used by the chat module's composer, next to dictation: turns voice chat with the open chat on and off. */
export function VoiceChatButton() {
  const { phase, start, end } = useVoiceChatControls();
  const on = phase !== 'off';
  const label = on ? '음성 채팅 끄기' : '음성 채팅 켜기';
  return (
    <Tooltip content={label} position="top">
      <Button type="button" variant="ghost" size="icon" aria-label={label} aria-pressed={on} data-testid="voice-chat-toggle"
        className={cn('h-8 w-8 [&_svg]:size-4', on && 'bg-primary/15 text-primary')}
        onClick={() => { if (on) end(); else void start(); }}>
        <AudioLines />
      </Button>
    </Tooltip>
  );
}
