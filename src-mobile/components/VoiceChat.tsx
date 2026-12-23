import { AudioLines, Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from 'lucide-react';

import { useVoiceChatControls, voiceChatStatus } from '@/modules/voice-live';

const control = 'flex h-9 min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5';

/** Used by ChatScreen in the composer row, next to 🎤: turns voice chat with this conversation on and off. */
export function VoiceChatButton() {
  const { phase, start, end } = useVoiceChatControls();
  const on = phase !== 'off';
  return (
    <button type="button" aria-label={on ? '음성 채팅 끄기' : '음성 채팅 켜기'} aria-pressed={on} onClick={() => { if (on) end(); else void start(); }}
      className={`m-touch flex items-center justify-center rounded-full ${on ? 'text-accent' : 'text-muted'}`}>
      <AudioLines size={19} />
    </button>
  );
}

/**
 * Used by ChatScreen as the first row inside the composer's box: the microphone, spoken-reply and end controls. What is
 * said shows in the conversation, except in a new chat that has none yet.
 */
export function VoiceChatBar() {
  const chat = useVoiceChatControls();

  if (chat.phase === 'off') {
    return chat.notice ? (
      <div role="alert" className="flex items-center gap-1 border-b border-line pl-1.5 text-[12px] text-warn">
        <span className="min-w-0 flex-1">{chat.notice}</span>
        <button type="button" aria-label="닫기" className={`${control} text-muted`} onClick={chat.dismissNotice}><X size={16} /></button>
      </div>
    ) : null;
  }

  return (
    <section aria-label="음성 채팅" className="border-b border-line pl-1.5 text-[12px]">
      <div className="flex items-center gap-0.5">
        <span role="status" className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${chat.micBlocked ? 'bg-danger' : chat.phase === 'on' && !chat.standby ? 'm-pulse bg-accent' : 'bg-muted'}`} />
          <span className="truncate">{voiceChatStatus(chat)}</span>
        </span>
        <button type="button" aria-label={chat.micBlocked ? '마이크 켜기' : '마이크 차단'} aria-pressed={chat.micBlocked} onClick={() => chat.setMicBlocked(!chat.micBlocked)}
          className={`${control} ${chat.micBlocked ? 'text-danger' : 'text-muted'}`}>
          {chat.micBlocked ? <MicOff size={16} /> : <Mic size={16} />}
        </button>
        <button type="button" role="switch" aria-label="음성으로 답변" aria-checked={chat.spokenReplies} onClick={() => chat.setSpokenReplies(!chat.spokenReplies)}
          className={`${control} ${chat.spokenReplies ? 'text-accent' : 'text-muted'}`}>
          {chat.spokenReplies ? <Volume2 size={16} /> : <VolumeX size={16} />}음성 답변
        </button>
        <button type="button" aria-label="음성 채팅 끝내기" onClick={() => chat.end()} className={`${control} text-muted`}><PhoneOff size={16} /></button>
      </div>
      {chat.notice ? <p role="alert" className="pb-1 text-warn">{chat.notice}</p> : null}
      {chat.unplaced.length ? (
        <div className="max-h-24 overflow-y-auto pb-1">
          {chat.unplaced.slice(-2).map((message) => (
            <p key={message.id} className={message.role === 'user' ? 'text-ink' : 'text-muted'}>{message.content}</p>
          ))}
        </div>
      ) : null}
    </section>
  );
}
