import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/modules/chat-core';
import { transcribeVoice } from '@/shared/api';
import { MIN_DICTATION_HOLD_MS } from '@/shared/constants';
import { readVoiceConfig, VOICE_CONFIG_STORAGE_KEY, VOICE_CONFIG_SYNC_EVENT, type VoiceConfig } from '@/shared/voiceConfig';

/**
 * Voice on the phone (C-12.6, C-12.9), judged like the workbench's `useVoiceAvailable` without its UI-preferences
 * context: the `voiceEnabled` UI preference (server-synced, shared with the workbench) and a voice backend — the user's
 * own OpenAI-compatible endpoint on this device, or the runtime's proxy when `/api/voice/health` says it is configured.
 */
type UiPreferences = Record<string, unknown> & { voiceEnabled?: boolean };

export function readVoiceEnabled(): boolean {
  return Boolean(readUserPreference<UiPreferences>('uiPreferences', {}).voiceEnabled);
}

/** Used by the settings screen: turns voice on or off for this account (the workbench's switch too). */
export function writeVoiceEnabled(enabled: boolean) {
  writeUserPreference('uiPreferences', { ...readUserPreference<UiPreferences>('uiPreferences', {}), voiceEnabled: enabled });
}

let healthRequest: Promise<boolean> | null = null;
/**
 * Whether the server's voice (the gateway's key, or the runtime's proxy) answers. Only the request in flight is shared:
 * a "no" is not kept, since an app left open in the background would otherwise miss voice being switched on later.
 */
export function checkVoiceHealth(): Promise<boolean> {
  healthRequest ??= api.voice.health().then(async (response) => {
    if (!response.ok) throw new Error(`voice health ${response.status}`);
    const body = await response.json() as { configured?: boolean };
    return body.configured === true;
  }).catch(() => false).finally(() => { healthRequest = null; });
  return healthRequest;
}

export type VoiceStatus = { enabled: boolean; backend: 'own' | 'server' | 'none' | 'checking' };

/** Used by the composer (🎤 only when usable) and the settings screen (what is missing). */
export function useVoiceStatus(): VoiceStatus {
  // the preference, re-read when it changes on this device or comes from the server
  const [enabled, setEnabled] = useState(readVoiceEnabled);
  // where speech goes, once known
  const [backend, setBackend] = useState<VoiceStatus['backend']>('checking');
  useEffect(() => subscribeToUserPreferences(() => setEnabled(readVoiceEnabled())), []);
  useEffect(() => {
    let alive = true;
    const check = () => {
      if (readVoiceConfig().baseUrl.trim()) { setBackend('own'); return; }
      // a re-check (a voice setting changed) keeps showing the last answer until the new one arrives
      void checkVoiceHealth().then((ok) => { if (alive) setBackend(ok ? 'server' : 'none'); });
    };
    // coming back to the app asks again, so voice switched on meanwhile shows without a restart
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    check();
    window.addEventListener(VOICE_CONFIG_SYNC_EVENT, check);
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; window.removeEventListener(VOICE_CONFIG_SYNC_EVENT, check); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  return { enabled, backend };
}

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
function pickMime(): string {
  for (const type of MIME_CANDIDATES) {
    try { if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) return type; } catch { /* some iOS versions throw */ }
  }
  return '';
}

export type DictationState = 'idle' | 'recording' | 'transcribing';

const HOLD_HINT = '버튼을 누르고 있는 동안 말해 주세요';

/** Used by the mic button: records from press() to release(); the speech comes back as text. */
export function useDictation(onText: (text: string) => void) {
  // idle → recording → transcribing → idle
  const [state, setState] = useState<DictationState>('idle');
  // why the last attempt gave no text
  const [error, setError] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const gone = useRef(false);
  // whether the button is held now: the microphone can open after it was already let go
  const held = useRef(false);
  const opening = useRef(false);
  const stopTracks = () => { stream.current?.getTracks().forEach((track) => track.stop()); stream.current = null; };
  useEffect(() => () => { gone.current = true; if (recorder.current?.state === 'recording') recorder.current.stop(); stopTracks(); }, []);

  const start = useCallback(async () => {
    if (opening.current || (recorder.current && recorder.current.state !== 'inactive')) return;
    opening.current = true;
    setError(null);
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (!held.current) { stopTracks(); if (!gone.current) setError(HOLD_HINT); return; }
      const mimeType = pickMime();
      const rec = mimeType ? new MediaRecorder(stream.current, { mimeType }) : new MediaRecorder(stream.current);
      const chunks: Blob[] = [];
      rec.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
      rec.onstop = async () => {
        stopTracks();
        recorder.current = null;
        if (gone.current) return;
        const heldMs = Date.now() - startedAt;
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type });
        if (heldMs < MIN_DICTATION_HOLD_MS || blob.size < 800) { setState('idle'); setError(HOLD_HINT); return; }
        setState('transcribing');
        try {
          const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
          const response = await transcribeVoice(blob, `recording.${ext}`);
          if (!response.ok) throw new Error(`실패했습니다 (${response.status})`);
          const body = await response.json() as { text?: string };
          const text = String(body.text ?? '').trim();
          if (text) onText(text); else setError('말소리를 알아듣지 못했습니다');
        } catch (err) {
          setError(`받아쓰지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          if (!gone.current) setState('idle');
        }
      };
      recorder.current = rec;
      const startedAt = Date.now();
      rec.start();
      setState('recording');
    } catch (err) {
      stopTracks();
      recorder.current = null;
      setState('idle');
      setError(err instanceof DOMException && err.name === 'NotAllowedError' ? '마이크 권한이 필요합니다' : '마이크를 쓸 수 없습니다');
    } finally {
      opening.current = false;
    }
  }, [onText]);

  const press = useCallback(() => {
    if (state !== 'idle') return;
    held.current = true;
    void start();
  }, [state, start]);
  const release = useCallback(() => {
    held.current = false;
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }, []);
  return { state, error, press, release };
}

/** Used by the settings screen: the read-aloud voice on this device (the workbench's voice settings key). */
export function writeVoiceConfig(patch: Partial<VoiceConfig>) {
  try {
    const next: Partial<VoiceConfig> = { ...readVoiceConfig(), ...patch };
    if (!next.ttsFormat?.trim()) delete next.ttsFormat;
    localStorage.setItem(VOICE_CONFIG_STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(VOICE_CONFIG_SYNC_EVENT));
  } catch { /* storage off */ }
}
