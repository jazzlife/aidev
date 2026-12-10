import { useEffect, useState } from 'react';

import { aidevApi, type SessionLastRun } from '@/modules/aidev-router/api';

/**
 * The open chat's latest run as the gateway recorded it (workbench router bar, mobile router chip): what the chat runs on
 * after a reload or on another device, until this page routes the chat itself. Null for a new chat or one with no run.
 */
export function useChatLastRun(sessionId: string | null): SessionLastRun | null {
  // the run read for which chat: a slow answer for the chat left never shows under the one opened
  const [read, setRead] = useState<{ sessionId: string; run: SessionLastRun | null } | null>(null);
  useEffect(() => {
    if (!sessionId) return undefined;
    let alive = true;
    aidevApi.sessionSettings(sessionId).then((settings) => { if (alive) setRead({ sessionId, run: settings.last_run ?? null }); }).catch(() => undefined);
    return () => { alive = false; };
  }, [sessionId]);
  return read && read.sessionId === sessionId ? read.run : null;
}
