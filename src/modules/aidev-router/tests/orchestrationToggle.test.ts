import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { aidevApi, type RouteResult } from '@/modules/aidev-router/api';
import { useAidevRouting } from '@/modules/aidev-router/hooks/useAidevRouting';
import { isOrchestrationChat, routingStore } from '@/modules/aidev-router/store';

/**
 * ORCHESTRATION-PLAN §4.0 / OR-30 / OR-33: a chat started with the orchestration toggle on asks the gateway for it until the
 * gateway confirms the chat; every other chat's route request and aidev payload stay exactly as they were (I-2).
 */
const plainRoute = {
  decision_id: 41, decision: 'use', fallback: false, laya_error: null, create: null,
  scope: { depth: 2, task_kind: 'code', risk: 1, remote_action: 'none', ask_clarify: false, clarify_question: null },
  agent: { id: 1, name: 'generalist', version: 1, domain: 'meta', description: '', probability: 1, confidence: 1, definition: { prompt: 'p', tools: null, model: null, maxTurns: null, skills: null, mcpServers: null } },
  alternatives: [], needs_new: 0, plan: { engine: 'claude', engine_locked: false, model: 'opus', effort: 'high', target: null, reason: [] },
  engines: { claude: { allowed: true, authenticated: true, score: 0.5, notes: [] } },
  lessons: [], knowledge_digest: null, latency_ms: 1, total_ms: 1, device: 'mock',
} as unknown as RouteResult;
const orchestration = { conductor: { engine: 'claude' as const, model: 'best', effort: null }, roles: { 디자인: { engine: 'gemini' as const, model: 'gemini-4-neon', effort: null } }, notes: ['neon: ok'], strict_model: true };
const orchestrationRoute = (decisionId: number) => ({ ...plainRoute, decision_id: decisionId, orchestration }) as RouteResult;
/** The aidev payload keys every send carried before orchestration existed, in order. */
const PLAIN_PAYLOAD_KEYS = ['runId', 'decisionId', 'agent', 'lessons', 'knowledgeDigest', 'engine', 'model', 'effort', 'target', 'device', 'scope'];

const newChat = { sessionId: null, provider: 'claude', isNewSession: true, userPinnedModel: false };
const chat = (sessionId: string) => ({ sessionId, provider: 'claude', isNewSession: false, userPinnedModel: false });

beforeEach(() => {
  routingStore.patch({ mode: 'auto', oneShotAgent: null, oneShotPlan: null, overrides: {}, overridesSessionId: null, savedOverrides: {}, routes: {}, sent: {}, escalations: {}, verifications: {},
    chatCap: { sessionId: null, cap: null }, chatFloor: { sessionId: null, floor: null }, chatOrchestration: { sessionId: null, enabled: false, decisionId: null, confirmed: false } });
  vi.spyOn(aidevApi, 'createRun').mockResolvedValue({ run_id: 7 });
});

const send = async (text: string, context: typeof newChat | ReturnType<typeof chat>) => {
  const { result } = renderHook(() => useAidevRouting());
  let decoration: Awaited<ReturnType<typeof result.current.beforeSend>> = null;
  await act(async () => { decoration = await result.current.beforeSend(text, context); });
  return decoration as Awaited<ReturnType<typeof result.current.beforeSend>>;
};

describe('a plain chat is unchanged', () => {
  it('sends no orchestration key and builds the same payload as before', async () => {
    const routeSpy = vi.spyOn(aidevApi, 'route').mockResolvedValue(plainRoute);
    const decoration = await send('로그인 고쳐줘', chat('s1'));
    expect(routeSpy.mock.calls[0][0]).not.toHaveProperty('orchestration');
    expect(routeSpy.mock.calls[0][0]).not.toHaveProperty('orchestrationDecision');
    expect(Object.keys(decoration!.aidev)).toEqual(PLAIN_PAYLOAD_KEYS);
  });

  it('a new chat with the toggle off sends no orchestration key either', async () => {
    const routeSpy = vi.spyOn(aidevApi, 'route').mockResolvedValue(plainRoute);
    await send('새 기능', newChat);
    expect(routeSpy.mock.calls[0][0]).not.toHaveProperty('orchestration');
  });

  it('a toggle left on in a new chat never reaches another chat\'s request', async () => {
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: 9, confirmed: false } });
    const routeSpy = vi.spyOn(aidevApi, 'route').mockResolvedValue(plainRoute);
    await send('다른 채팅', chat('s2'));
    expect(routeSpy.mock.calls[0][0]).not.toHaveProperty('orchestration');
  });
});

describe('OR-30 payload', () => {
  it('adds delegation, roles, notes and strictModel only for an orchestration route', async () => {
    vi.spyOn(aidevApi, 'route').mockResolvedValue(orchestrationRoute(42));
    const decoration = await send('fable이 지휘하고 디자인은 neon', chat('s1'));
    expect(Object.keys(decoration!.aidev)).toEqual([...PLAIN_PAYLOAD_KEYS, 'delegation', 'roles', 'roleNotes', 'strictModel']);
    expect(decoration!.aidev).toMatchObject({ delegation: true, roles: orchestration.roles, roleNotes: ['neon: ok'], strictModel: true });
  });
});

describe('OR-33 the toggle\'s lifecycle', () => {
  it('goes with a new chat\'s first command, then with its id and decision until the gateway confirms it', async () => {
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: null, confirmed: false } });
    const routeSpy = vi.spyOn(aidevApi, 'route').mockResolvedValueOnce(orchestrationRoute(50));
    await send('새 채팅 첫 명령', newChat);
    expect(routeSpy.mock.calls[0][0]).toMatchObject({ orchestration: true });
    expect(routeSpy.mock.calls[0][0]).not.toHaveProperty('orchestrationDecision');
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: null, enabled: true, decisionId: 50, confirmed: false });

    // the new chat gets its id: the flag and the first decision go with it
    routingStore.adoptSession('s-new');
    routingStore.followSession('s-new');
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: 's-new', enabled: true, decisionId: 50, confirmed: false });
    expect(isOrchestrationChat(routingStore.get(), 's-new')).toBe(true);

    routeSpy.mockResolvedValueOnce(orchestrationRoute(51));
    await send('두 번째 명령', chat('s-new'));
    expect(routeSpy.mock.calls[1][0]).toMatchObject({ sessionId: 's-new', orchestration: true, orchestrationDecision: 50 });
    expect(routingStore.get().chatOrchestration).toMatchObject({ sessionId: 's-new', enabled: true, confirmed: true });

    // confirmed: the gateway knows the chat, later sends no longer ask
    routeSpy.mockResolvedValueOnce(orchestrationRoute(52));
    await send('세 번째 명령', chat('s-new'));
    expect(routeSpy.mock.calls[2][0]).not.toHaveProperty('orchestration');
    expect(routeSpy.mock.calls[2][0]).not.toHaveProperty('orchestrationDecision');
  });

  it('a new chat the gateway did not route as one keeps no decision, so its id gets no flag', async () => {
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: null, confirmed: false } });
    vi.spyOn(aidevApi, 'route').mockResolvedValue(plainRoute);
    await send('새 채팅', newChat);
    routingStore.adoptSession('s-new');
    expect(routingStore.get().chatOrchestration.sessionId).toBeNull();
    expect(isOrchestrationChat(routingStore.get(), 's-new')).toBe(false);
  });

  it('a toggle left in a new chat is dropped on opening another chat, and a handoff session never gets it', async () => {
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: null, confirmed: false } });
    vi.spyOn(aidevApi, 'route').mockResolvedValue(orchestrationRoute(60));
    await send('보류된 새 채팅 명령', newChat);
    routingStore.followSession('s-other');
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: null, enabled: false, decisionId: null, confirmed: false });
    routingStore.adoptSession('s-handoff');
    expect(routingStore.get().chatOrchestration.sessionId).toBeNull();
  });

  it('only the new chat\'s own route carries the flag over', () => {
    routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: 70, confirmed: false },
      routes: { '': { route: orchestrationRoute(71), text: 'x', runId: 1, finishedAt: null, feedback: null } } });
    routingStore.adoptSession('s-new');
    expect(routingStore.get().chatOrchestration.sessionId).toBeNull();
  });

  it('a chat with an id whose route comes back as an orchestration turn is confirmed', async () => {
    routingStore.patch({ chatOrchestration: { sessionId: 's3', enabled: false, decisionId: null, confirmed: false } });
    vi.spyOn(aidevApi, 'route').mockResolvedValue(orchestrationRoute(80));
    await send('계속', chat('s3'));
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: 's3', enabled: true, decisionId: null, confirmed: true });
  });
});
