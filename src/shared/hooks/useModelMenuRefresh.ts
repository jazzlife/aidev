import { useEffect } from 'react';

import { PROVIDER_MODELS_CHANGED_EVENT } from '@/shared/constants';

/** How old a loaded model menu may get on an open page (the runtime re-reads its CLIs' lists as often). */
const MENU_MAX_AGE_MS = 10 * 60_000;
const CHECK_MS = 60_000;

/**
 * Keeps a loaded model menu current on a page that stays open: the server updates the engine CLIs by itself (every 30
 * minutes, docs/aidev/AGENT-AUTO-UPDATE.md), which adds and drops models without a reload. Calls `reload` when a
 * sign-in or provider switch says the menus changed, and once the last load is over ten minutes old — while the page
 * is visible, or as it comes back. `maxAge` is how old a copy shared between components may be to answer this call
 * without another request (a caller with its own copy ignores it). The first load is the caller's; `reload` must be
 * stable. Used by the chat's provider
 * state (the model pickers) and the aidev-router's model names (settings, router bar).
 */
export function useModelMenuRefresh(reload: (maxAge: number) => void) {
  useEffect(() => {
    let loadedAt = Date.now();
    const run = (maxAge: number) => { loadedAt = Date.now(); reload(maxAge); };
    // components that hear the event together share one request
    const changed = () => run(1000);
    const check = () => { if (document.visibilityState !== 'hidden' && Date.now() - loadedAt >= MENU_MAX_AGE_MS) run(MENU_MAX_AGE_MS - CHECK_MS); };
    const timer = window.setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    window.addEventListener(PROVIDER_MODELS_CHANGED_EVENT, changed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener(PROVIDER_MODELS_CHANGED_EVENT, changed);
    };
  }, [reload]);
}
