import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { transcribeVoice } from '@/shared/api';
import { MIN_DICTATION_HOLD_MS } from '@/shared/constants';
import type { VoiceInputState } from '@/shared/types';
import { openMicrophone, warnWhenSilent } from '@/shared/utils';

// Mobile-safe recording: iOS Safari 18.4+ supports webm/opus; older iOS needs mp4.
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
];

function pickMime(): string {
  for (const t of MIME_CANDIDATES) {
    try {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
    } catch {
      /* isTypeSupported can throw on some iOS versions */
    }
  }
  return '';
}

/**
 * Push-to-talk dictation. Records the mic from press() to release(), uploads to /api/voice/transcribe
 * (an OpenAI-compatible speech-to-text backend via the Express proxy), and
 * returns the transcript through onTranscript.
 */
export function useVoiceInput(
  onTranscript: (text: string) => void,
  onError?: (msg: string) => void,
) {
  const { t } = useTranslation('chat');
  const [state, setState] = useState<VoiceInputState>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const stopSilenceWatchRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);
  const startingRef = useRef(false);
  // Whether the button is held now: the microphone can open after it was already let go.
  const heldRef = useRef(false);

  const stopTracks = () => {
    stopSilenceWatchRef.current?.();
    stopSilenceWatchRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  // Stop the mic if the component unmounts mid-recording.
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      startingRef.current = false;
      stopTracks();
      recorderRef.current = null;
    };
  }, []);

  const start = useCallback(async () => {
    if (startingRef.current || (recorderRef.current && recorderRef.current.state !== 'inactive')) return;
    startingRef.current = true;
    try {
      const stream = await openMicrophone();
      if (cancelledRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!heldRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        onError?.(t('voice.tooShort'));
        return;
      }
      streamRef.current = stream;
      const micName = stream.getAudioTracks()[0]?.label || t('voice.unknownMic');
      const mimeType = pickMime();
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = rec;
      chunksRef.current = [];

      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      rec.onstop = async () => {
        stopTracks();
        if (cancelledRef.current) return;
        const heldMs = Date.now() - startedAt;
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        if (heldMs < MIN_DICTATION_HOLD_MS || blob.size < 800) {
          setState('idle');
          onError?.(t('voice.tooShort'));
          return;
        }
        setState('transcribing');
        try {
          const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
          const res = await transcribeVoice(blob, `recording.${ext}`);
          if (!res.ok) throw new Error(`transcribe ${res.status}`);
          const data = await res.json();
          if (cancelledRef.current) return;
          const text = String(data?.text || '').trim();
          if (text) onTranscript(text);
          else onError?.(t('voice.noSpeech', { mic: micName }));
        } catch (e) {
          if (!cancelledRef.current) {
            onError?.(t('voice.failed', { reason: e instanceof Error ? e.message : String(e) }));
          }
        } finally {
          if (!cancelledRef.current) setState('idle');
        }
      };

      const startedAt = Date.now();
      rec.start();
      setState('recording');
      stopSilenceWatchRef.current = warnWhenSilent(stream, () => onError?.(t('voice.silent', { mic: micName })));
    } catch (e) {
      recorderRef.current = null;
      stopTracks();
      if (cancelledRef.current) return;
      const err = e as { name?: string; message?: string };
      let msg = t('voice.micError', { reason: err?.message || String(e) });
      if (err?.name === 'NotAllowedError') msg = t('voice.micDenied');
      else if (err?.name === 'NotFoundError') msg = t('voice.micMissing');
      onError?.(msg);
      setState('idle');
    } finally {
      startingRef.current = false;
    }
  }, [onTranscript, onError, t]);

  const press = useCallback(() => {
    if (state !== 'idle') return;
    heldRef.current = true;
    void start();
  }, [state, start]);

  // Guard on the recorder's own state (not React state): letting go can be reported more than once.
  const release = useCallback(() => {
    heldRef.current = false;
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  }, []);

  return { state, press, release };
}
