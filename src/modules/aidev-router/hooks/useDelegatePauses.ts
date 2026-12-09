import { useCallback, useEffect, useState } from 'react';

import { aidevApi } from '@/modules/aidev-router/api';
import type { DelegatePause } from '@/shared/types';

/** How long after a run ends its pauses are read: the runtime records a conductor's pause as that run settles. */
const AFTER_RUN_MS = 1500;
const NO_PAUSES: DelegatePause[] = [];

/**
 * Used by ChatInterface (workbench) and the mobile ChatScreen (OR-32): an orchestration chat's turns paused on a usage
 * limit, read from the runtime when the chat opens and again shortly after each of its runs ends (`refreshKey` changes to
 * a truthy value). `sessionId` null — every chat that is not an orchestration chat — reads nothing.
 */
export function useDelegatePauses(sessionId: string | null, refreshKey: unknown) {
  // the paused turns as the runtime last listed them, with the chat they belong to (another chat's list never shows)
  const [listed, setListed] = useState<{ sessionId: string; pauses: DelegatePause[] } | null>(null);
  // why the last cancel failed, with its chat; shown under the card
  const [failure, setFailure] = useState<{ sessionId: string; message: string } | null>(null);

  const read = useCallback((id: string, alive: () => boolean) => {
    aidevApi.delegatePauses(id).then((pauses) => { if (alive()) setListed({ sessionId: id, pauses }); }).catch(() => undefined);
  }, []);

  // a chat just opened is read at once
  useEffect(() => {
    if (!sessionId) return undefined;
    let alive = true;
    read(sessionId, () => alive);
    return () => { alive = false; };
  }, [read, sessionId]);

  // one of its runs ended: read again a moment later
  useEffect(() => {
    if (!sessionId || !refreshKey) return undefined;
    let alive = true;
    const timer = setTimeout(() => read(sessionId, () => alive), AFTER_RUN_MS);
    return () => { alive = false; clearTimeout(timer); };
  }, [read, refreshKey, sessionId]);

  /** drops one pause (it is not resumed), then lists the chat's pauses again */
  const cancel = useCallback(async (id: string) => {
    if (!sessionId) return;
    setFailure(null);
    try {
      await aidevApi.cancelDelegatePause(id, sessionId);
      setListed({ sessionId, pauses: await aidevApi.delegatePauses(sessionId) });
    } catch (error) {
      setFailure({ sessionId, message: error instanceof Error ? error.message : '취소하지 못했습니다' });
    }
  }, [sessionId]);

  return {
    pauses: sessionId && listed?.sessionId === sessionId ? listed.pauses : NO_PAUSES,
    error: sessionId && failure?.sessionId === sessionId ? failure.message : null,
    cancel,
  };
}
