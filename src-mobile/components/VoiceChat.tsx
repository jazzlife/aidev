import { AudioLines, Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from 'lucide-react';

import { useVoiceChatControls, voiceChatStatus } from '@/modules/voice-live';

const control = 'm-touch flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-2 text-[13px]';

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
 * Used by ChatScreen above the composer: the microphone, spoken-reply and end controls. What is said shows in the
 * conversation, except in a new chat that has none yet.
 */
export function VoiceChatBar() {
  const chat = useVoiceChatControls();

  if (chat.phase === 'off') {
    return chat.notice ? (
      <div role="alert" className="mx-3 mb-1 flex items-center gap-2 rounded-xl border border-warn/50 bg-warn/10 px-3 py-2 text-[13px]">
        <span className="min-w-0 flex-1">{chat.notice}</span>
        <button type="button" aria-label="닫기" className="m-touch flex items-center justify-center" onClick={chat.dismissNotice}><X size={16} /></button>
      </div>
    ) : null;
  }

  return (
    <section aria-label="음성 채팅" className="mx-3 mb-1 rounded-xl border border-accent/40 bg-elevated px-3 py-2">
      <div role="status" className="flex items-center gap-2 text-[13px] font-medium">
        <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${chat.micBlocked ? 'bg-danger' : chat.phase === 'on' && !chat.standby ? 'm-pulse bg-accent' : 'bg-muted'}`} />
        {voiceChatStatus(chat)}
      </div>
      {chat.notice ? <p role="alert" className="mt-1 text-[12px] text-warn">{chat.notice}</p> : null}
      {chat.unplaced.slice(-2).map((message) => (
        <p key={message.id} className={`mt-1 text-[13px] ${message.role === 'user' ? 'text-ink' : 'text-muted'}`}>{message.content}</p>
      ))}
      <div className="mt-2 flex gap-2">
        <button type="button" aria-pressed={chat.micBlocked} onClick={() => chat.setMicBlocked(!chat.micBlocked)}
          className={`${control} ${chat.micBlocked ? 'border-danger/50 bg-danger/10 text-danger' : 'border-line text-ink'}`}>
          {chat.micBlocked ? <MicOff size={15} /> : <Mic size={15} />}{chat.micBlocked ? '마이크 켜기' : '마이크 차단'}
        </button>
        <button type="button" role="switch" aria-label="음성으로 답변" aria-checked={chat.spokenReplies} onClick={() => chat.setSpokenReplies(!chat.spokenReplies)}
          className={`${control} ${chat.spokenReplies ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line text-ink'}`}>
          {chat.spokenReplies ? <Volume2 size={15} /> : <VolumeX size={15} />}음성 답변 {chat.spokenReplies ? '켬' : '끔'}
        </button>
        <button type="button" onClick={() => chat.end()} className={`${control} border-line text-ink`}><PhoneOff size={15} />끝내기</button>
      </div>
    </section>
  );
}
