import { useEffect, useRef } from 'react';
import { Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from 'lucide-react';

import { useVoiceChatControls } from '@/modules/voice-live/hooks/useVoiceChat';
import { voiceChatStatus } from '@/modules/voice-live/utils/spokenCommands';
import { cn } from '@/shared/utils';

const SPEAKERS = { user: '나', voice: '음성', app: '알림' } as const;
const control = 'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors';

/** Used by the chat module above the composer: what was said, and the microphone, spoken-reply and end controls. */
export function VoiceChatPanel() {
  const chat = useVoiceChatControls();
  const list = useRef<HTMLDivElement>(null);
  // the newest words stay in view
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }); }, [chat.lines]);

  if (chat.phase === 'off') {
    return chat.notice ? (
      <div role="alert" className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1">{chat.notice}</span>
        <button type="button" aria-label="닫기" onClick={chat.dismissNotice}><X className="h-4 w-4" /></button>
      </div>
    ) : null;
  }

  const listening = chat.phase === 'on' && !chat.micBlocked && !chat.standby;
  return (
    <section aria-label="음성 채팅" data-testid="voice-chat-panel" className="mx-3 mb-2 rounded-lg border border-primary/30 bg-card px-3 py-2 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span role="status" className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
          <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', chat.micBlocked ? 'bg-red-500' : listening ? 'animate-pulse bg-emerald-500' : 'bg-muted-foreground')} />
          {voiceChatStatus(chat)}
        </span>
        <button type="button" aria-pressed={chat.micBlocked} onClick={() => chat.setMicBlocked(!chat.micBlocked)}
          className={cn(control, chat.micBlocked ? 'border-red-500/50 bg-red-500/10 text-red-600 dark:text-red-400' : 'border-border hover:bg-accent')}>
          {chat.micBlocked ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
          {chat.micBlocked ? '마이크 켜기' : '마이크 차단'}
        </button>
        <button type="button" role="switch" aria-checked={chat.spokenReplies} onClick={() => chat.setSpokenReplies(!chat.spokenReplies)}
          className={cn(control, chat.spokenReplies ? 'border-primary/50 bg-primary/10 text-primary' : 'border-border hover:bg-accent')}>
          {chat.spokenReplies ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
          음성으로 답변 {chat.spokenReplies ? '켬' : '끔'}
        </button>
        <button type="button" onClick={() => chat.end()} className={cn(control, 'border-border hover:bg-accent')}>
          <PhoneOff className="h-3.5 w-3.5" /> 끝내기
        </button>
      </div>
      {chat.notice ? <p role="alert" className="mt-1.5 text-xs text-amber-600 dark:text-amber-400">{chat.notice}</p> : null}
      {chat.lines.length ? (
        <div ref={list} className="mt-2 max-h-32 space-y-1 overflow-y-auto text-sm" data-testid="voice-chat-lines">
          {chat.lines.map((line) => (
            <p key={line.id} className={line.who === 'user' ? 'text-foreground' : 'text-muted-foreground'}>
              <span className="mr-1.5 text-xs font-medium">{SPEAKERS[line.who]}</span>{line.text}
            </p>
          ))}
        </div>
      ) : null}
    </section>
  );
}
