import { useCallback, useEffect, useRef, useState } from 'react';

import { aidevApi } from '@/modules/aidev-router/api';
import { PROVIDER_MODELS_CHANGED_EVENT } from '@/shared/constants';

/**
 * Drives the in-app Gemini login: the runtime starts the Antigravity CLI's own login, the user opens the
 * returned Google sign-in page, pastes the code agy's page shows, and the runtime types it back and waits
 * until agy answers as signed in. View-free so the workbench panel and the mobile sheet share it.
 */
export type GeminiLoginStage = 'idle' | 'starting' | 'awaiting_code' | 'submitting' | 'done' | 'error';

/** Used by the workbench GeminiLoginPanel and the mobile GeminiLoginSheet. */
export function useGeminiLoginFlow() {
  const [stage, setStage] = useState<GeminiLoginStage>('idle');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loginIdRef = useRef<string | null>(null);
  // a code being checked: Enter and the button (or a double click) must not send it twice
  const submittingRef = useRef(false);

  const start = useCallback(async () => {
    setStage('starting'); setError(null); setUrl(null);
    try {
      const started = await aidevApi.geminiLoginStart();
      loginIdRef.current = started.loginId;
      setUrl(started.url);
      setStage('awaiting_code');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStage('error');
    }
  }, []);

  const submit = useCallback(async (code: string) => {
    const loginId = loginIdRef.current;
    if (!loginId || !code.trim() || submittingRef.current) return;
    submittingRef.current = true;
    setStage('submitting'); setError(null);
    try {
      await aidevApi.geminiLoginCode(loginId, code.trim());
      loginIdRef.current = null;
      setStage('done');
      // Gemini's models and usage reach the composer and the drawers now
      window.dispatchEvent(new Event(PROVIDER_MODELS_CHANGED_EVENT));
    } catch (err) {
      // the runtime ends the attempt on a refused code; the user starts again
      loginIdRef.current = null;
      setError(err instanceof Error ? err.message : String(err));
      setStage('error');
    } finally {
      submittingRef.current = false;
    }
  }, []);

  // Leaving mid-login frees the runtime's pseudo-terminal right away.
  useEffect(() => () => {
    if (loginIdRef.current) void aidevApi.geminiLoginCancel(loginIdRef.current).catch(() => undefined);
  }, []);

  return { stage, url, error, start, submit };
}
