import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { transcribeVoice } from '@/shared/api';
import type { VoiceInputState } from '@/shared/types';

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
 * Opens the computer's own default input. Left to choose, Chromium prefers the microphone it used before (its own
 * ranking) over the system's, so a newly connected headset lost to a laptop's built-in one — silent under a closed lid
 * (2026-12-23). Only an exact 'default' overrides that; browsers without that id (Safari, Firefox) choose as before.
 */
async function openMicrophone(): Promise<MediaStream> {
  const audio = { echoCancellation: true, noiseSuppression: true };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: 'default' } } });
  } catch (error) {
    if ((error as { name?: string })?.name !== 'OverconstrainedError') throw error;
    return navigator.mediaDevices.getUserMedia({ audio });
  }
}

// About -50 dB: well under quiet speech, above what a covered or muted microphone gives.
const SILENCE_PEAK = 0.003;
// Long enough for a Bluetooth headset to switch to its microphone and for the user to start speaking.
const SILENCE_WARNING_MS = 4000;

/** Calls onSilent once when nothing is heard in the first seconds of a recording. Returns the clean-up. */
function warnWhenSilent(stream: MediaStream, onSilent: () => void): () => void {
  let context: AudioContext;
  let analyser: AnalyserNode;
  try {
    context = new AudioContext();
    analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
  } catch {
    return () => {}; // the recording matters more than this check
  }
  const samples = new Float32Array(analyser.fftSize);
  let silentMs = 0;
  const stop = () => {
    clearInterval(timer);
    if (context.state !== 'closed') void context.close();
  };
  const timer = setInterval(() => {
    // a context the browser has not started reads as zeros: that says nothing about the microphone
    if (context.state !== 'running') return;
    analyser.getFloatTimeDomainData(samples);
    if (samples.some((sample) => Math.abs(sample) > SILENCE_PEAK)) { stop(); return; }
    silentMs += 100;
    if (silentMs >= SILENCE_WARNING_MS) { stop(); onSilent(); }
  }, 100);
  return stop;
}

/**
 * Push-to-talk dictation. Records the mic, uploads to /api/voice/transcribe
 * (an OpenAI-compatible speech-to-text backend via the Express proxy), and
 * returns the transcript through onTranscript.
 */
export function useVoiceInput(
  onTranscript: (text: string, send?: boolean) => void,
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
  // Whether the in-progress stop should auto-send the transcript (vs just fill the box).
  const sendRef = useRef(false);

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
        // Capture and clear the send intent for this stop before any async work.
        const shouldSend = sendRef.current;
        sendRef.current = false;
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size < 800) {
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
          if (text) onTranscript(text, shouldSend);
          else onError?.(t('voice.noSpeech', { mic: micName }));
        } catch (e) {
          if (!cancelledRef.current) {
            onError?.(t('voice.failed', { reason: e instanceof Error ? e.message : String(e) }));
          }
        } finally {
          if (!cancelledRef.current) setState('idle');
        }
      };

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

  // Stop recording. Pass { send: true } to auto-send the transcript once it's ready.
  // Guard on the recorder's own state (not React state) so a double tap, or the mic
  // and Send buttons both firing, can't call stop() on an already-inactive recorder.
  const stop = useCallback((opts?: { send?: boolean }) => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      sendRef.current = opts?.send ?? false;
      rec.stop();
    }
  }, []);

  const toggle = useCallback(() => {
    if (state === 'recording') stop();
    else if (state === 'idle') start();
  }, [state, start, stop]);

  return { state, toggle, stop };
}
