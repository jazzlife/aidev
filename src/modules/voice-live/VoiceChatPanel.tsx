import { Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from 'lucide-react';

import { useVoiceChatControls } from '@/modules/voice-live/hooks/useVoiceChat';
import { voiceChatStatus } from '@/modules/voice-live/utils/spokenCommands';
import { Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

const control = 'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground';

/**
 * Used by the chat module as the first row inside the composer's input box: the microphone, spoken-reply and end
 * controls. What is said shows in the conversation, except in a new chat that has none yet.
 */
export function VoiceChatPanel() {
  const chat = useVoiceChatControls();

  if (chat.phase === 'off') {
    return chat.notice ? (
      <div role="alert" className="flex items-center gap-2 border-b border-border/30 bg-amber-500/10 px-4 py-1 text-xs">
        <span className="min-w-0 flex-1">{chat.notice}</span>
        <button type="button" aria-label="닫기" onClick={chat.dismissNotice} className={control}><X className="h-3.5 w-3.5" /></button>
      </div>
    ) : null;
  }

  const listening = chat.phase === 'on' && !chat.micBlocked && !chat.standby;
  const micLabel = chat.micBlocked ? '마이크 켜기' : '마이크 차단';
  return (
    <section aria-label="음성 채팅" data-testid="voice-chat-panel" className="border-b border-border/30 bg-primary/5 py-1 pl-4 pr-3 text-xs">
      <div className="flex items-center gap-1">
        <span role="status" className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', chat.micBlocked ? 'bg-red-500' : listening ? 'animate-pulse bg-emerald-500' : 'bg-muted-foreground')} />
          <span className="truncate">{voiceChatStatus(chat)}</span>
        </span>
        <Tooltip content={micLabel} position="top">
          <button type="button" aria-label={micLabel} aria-pressed={chat.micBlocked} onClick={() => chat.setMicBlocked(!chat.micBlocked)}
            className={cn(control, chat.micBlocked && 'bg-red-500/15 text-red-600 hover:bg-red-500/25 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400')}>
            {chat.micBlocked ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
          </button>
        </Tooltip>
        <Tooltip content={`음성으로 답변 ${chat.spokenReplies ? '켬' : '끔'}`} position="top">
          <button type="button" role="switch" aria-label="음성으로 답변" aria-checked={chat.spokenReplies} onClick={() => chat.setSpokenReplies(!chat.spokenReplies)}
            className={cn(control, chat.spokenReplies && 'bg-primary/15 text-primary hover:bg-primary/25 hover:text-primary')}>
            {chat.spokenReplies ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            음성 답변
          </button>
        </Tooltip>
        <Tooltip content="음성 채팅 끝내기" position="top">
          <button type="button" aria-label="음성 채팅 끝내기" onClick={() => chat.end()} className={control}><PhoneOff className="h-3.5 w-3.5" /></button>
        </Tooltip>
      </div>
      {chat.notice ? <p role="alert" className="pb-0.5 text-amber-600 dark:text-amber-400">{chat.notice}</p> : null}
      {chat.unplaced.length ? (
        <div className="max-h-24 overflow-y-auto pb-0.5">
          {chat.unplaced.slice(-2).map((message) => (
            <p key={message.id} className={message.role === 'user' ? 'text-foreground' : 'text-muted-foreground'}>{message.content}</p>
          ))}
        </div>
      ) : null}
    </section>
  );
}
