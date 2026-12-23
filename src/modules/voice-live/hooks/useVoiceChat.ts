import { useEffect, useState, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import type { VoiceChatHost } from '@/shared/types';
import { voiceChat } from '@/modules/voice-live/voiceChat';

/**
 * Used by the chat screens of both apps: makes the open chat the one spoken commands go to, and says whether voice chat
 * is on. Only that much, so the words arriving do not re-render the whole chat; the panel reads the rest itself.
 */
export function useVoiceChat(host: VoiceChatHost) {
  // after every render: the voice chat compares it with the last one to notice an answer ending or a question
  useEffect(() => { voiceChat.setHost(host); });
  useEffect(() => () => voiceChat.setHost(null), []);
  const phase = useSyncExternalStore(voiceChat.subscribe, () => voiceChat.getSnapshot().phase);
  return { on: phase !== 'off' };
}

/** Used by the chat screens of both apps: whether the server offers this account voice chat. `enabled` is the voice setting. */
export function useVoiceChatAvailable(enabled: boolean): boolean {
  // the server's answer; asked again on returning to the app, so a change by the administrator shows without a restart
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (!enabled || typeof RTCPeerConnection === 'undefined') return undefined;
    let active = true;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      void api.serverVoice.status()
        .then(async (response) => (response.ok ? await response.json() as { live_minutes_left?: number } : {}))
        // a failed check keeps the last answer
        .then((status) => { if (active) setOffered(typeof status.live_minutes_left === 'number'); }, () => {});
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => { active = false; document.removeEventListener('visibilitychange', check); };
  }, [enabled]);
  return enabled && offered;
}

/** Used by the voice chat controls of both apps: the whole state, and what the controls do. */
export function useVoiceChatControls() {
  const snapshot = useSyncExternalStore(voiceChat.subscribe, voiceChat.getSnapshot);
  return { ...snapshot, start: voiceChat.start, end: voiceChat.end, setMicBlocked: voiceChat.setMicBlocked, setSpokenReplies: voiceChat.setSpokenReplies, dismissNotice: voiceChat.dismissNotice };
}
