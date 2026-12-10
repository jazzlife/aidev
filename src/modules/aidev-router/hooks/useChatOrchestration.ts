import { useCallback, useEffect, useState } from 'react';

import { aidevApi } from '@/modules/aidev-router/api';
import { routingStore, useRoutingState } from '@/modules/aidev-router/store';

// The operator switch for this account, read once per page load: the toggle only decides whether to show; the gateway
// checks the switch again on every route. A failed read is tried again by the next chat opened.
let allowedRead: Promise<boolean> | null = null;
const readAllowed = () => (allowedRead ??= aidevApi.engines().then((engines) => engines.delegation_allowed === true, () => { allowedRead = null; return false; }));

/**
 * The open chat's orchestration toggle (ORCHESTRATION-PLAN §4.0; workbench router bar, mobile router chip). Only for an
 * account the operator switch allows. A new chat starts with it off and may turn it on; the choice goes with its first
 * command and, once the chat has an id, is carried there (adoptSession) and confirmed by the gateway. Once that first
 * command was routed as orchestration, or the chat has an id, it is never editable (`locked`): it is an orchestration
 * chat when its settings say so, and a plain chat stays plain.
 */
export function useChatOrchestration(sessionId: string | null) {
  const { chatOrchestration } = useRoutingState();
  // whether the account may start orchestration chats (engines `delegation_allowed`): a new chat's toggle shows only with it
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let alive = true;
    void readAllowed().then((value) => { if (alive) setAllowed(value); });
    return () => { alive = false; };
  }, []);

  // A chat with an id is read from its settings without waiting for the switch: the gateway answers `orchestration` only
  // while the switch allows it, and /engines takes seconds (2026-12-11: the badge came 4-6 s after a reload, never when that
  // read failed). Read again on every mount: a read cut off by an unmount must not leave the chat looking plain.
  useEffect(() => {
    if (!sessionId) return undefined;
    const current = routingStore.get().chatOrchestration;
    if (current.sessionId === sessionId && current.confirmed) return undefined;
    // the new chat's own flag carried to its id (adoptSession) stays on until the gateway confirms it; any other chat
    // starts as plain until its settings say otherwise
    if (current.sessionId !== sessionId) routingStore.patch({ chatOrchestration: { sessionId, enabled: false, decisionId: null, confirmed: false } });
    let cancelled = false;
    aidevApi.sessionSettings(sessionId).then((settings) => {
      const now = routingStore.get().chatOrchestration;
      if (cancelled || now.sessionId !== sessionId || !settings.orchestration) return;
      routingStore.patch({ chatOrchestration: { ...now, enabled: true, confirmed: true } });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [sessionId]);

  // a new chat's choice needs the switch; a chat with an id is what its settings said
  const enabled = (sessionId !== null || allowed) && chatOrchestration.sessionId === sessionId && chatOrchestration.enabled;
  // a chat with an id, or a new chat whose first command was already routed as an orchestration turn (its decision is
  // kept for adoptSession): switching it off now would show a plain chat for one the gateway runs as orchestration
  const locked = sessionId !== null || (chatOrchestration.sessionId === null && chatOrchestration.decisionId !== null);
  /** a new chat's choice; a chat with an id keeps what it started with */
  const set = useCallback((on: boolean) => {
    if (locked) return;
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: on, decisionId: null, confirmed: false } });
  }, [locked]);

  return { allowed, enabled, locked, set };
}
