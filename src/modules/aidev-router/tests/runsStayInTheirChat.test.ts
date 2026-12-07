import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { aidevApi, type NextAction, type RouteResult, type RunView } from '@/modules/aidev-router/api';
import { useAidevRouting } from '@/modules/aidev-router/hooks/useAidevRouting';
import { useEscalation } from '@/modules/aidev-router/hooks/useEscalation';
import { routingStore } from '@/modules/aidev-router/store';
import { api } from '@/shared/api';

/**
 * Runs go on in several chats at once while one is on screen. Server run #1736 (2026-11-09): the MyDrives chat's
 * verifier failed its run while the NewHyOn-Web chat was open, and the retry — MyDrives' command plus the findings —
 * was sent into NewHyOn-Web, because the routing state kept one "last run" for the whole page.
 */
const route = {
  decision_id: 3, decision: 'use', fallback: false, laya_error: null, create: null,
  scope: { depth: 4, task_kind: 'ops', risk: 1, remote_action: 'none', ask_clarify: false, clarify_question: null },
  agent: { id: 1, name: 'generalist', version: 1, domain: 'meta', description: '', probability: 1, confidence: 1, definition: { prompt: '', tools: null, model: null, maxTurns: null, skills: null, mcpServers: null } },
  alternatives: [], needs_new: 0, plan: { engine: 'claude', engine_locked: true, model: 'opus', effort: 'xhigh', target: null, reason: [] },
  engines: { claude: { allowed: true, authenticated: true, score: 0.5, notes: [] } },
  lessons: [], knowledge_digest: null, latency_ms: 1, total_ms: 1, device: 'mock',
} as unknown as RouteResult;
const retry: NextAction = { action: 'retry_worker', engine: 'claude', model: 'opus', effort: 'xhigh', depth: 4, from_run: 10, chain: 0, reason: '검증자가 지적한 문제' };
const failed = { verdict: 'fail', summary: '미완성', checked: [], issues: ['mydrives-ui에 src/main.rs가 없음'], engine: 'codex', model: null, at: 1 };
const chat = (sessionId: string) => ({ sessionId, provider: 'claude', isNewSession: false, userPinnedModel: false });

/** Sends in MyDrives (run 10), then in NewHyOn-Web (run 11) — the page's last send is now NewHyOn-Web's. */
async function sendInBoth() {
  vi.spyOn(aidevApi, 'route').mockResolvedValue(route);
  vi.spyOn(aidevApi, 'createRun').mockResolvedValueOnce({ run_id: 10 }).mockResolvedValueOnce({ run_id: 11 });
  const { result } = renderHook(() => useAidevRouting());
  await act(async () => { await result.current.beforeSend('심플 버전을 만들고 고도화하는 작업을 해.', chat('mydrives')); });
  await act(async () => { await result.current.beforeSend('로그인 화면 고쳐줘', chat('newhyon')); });
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  routingStore.patch({ mode: 'auto', oneShotAgent: null, oneShotPlan: null, overrides: {}, sent: {}, escalations: {}, verifications: {}, routes: {} });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('a routed run stays with the chat it ran in', () => {
  it("a chat's run ending is reported as that chat's run, not the page's last send", async () => {
    const routing = await sendInBoth();
    const outcome = vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {} });
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    expect(outcome).toHaveBeenCalledTimes(1);
    expect(outcome.mock.calls[0][0]).toBe(10);
    // reported once, however many chat panes heard the same `complete`
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    expect(outcome).toHaveBeenCalledTimes(1);
  });

  it('a run this page did not route (another device, a timer) is not reported against another run', async () => {
    const routing = await sendInBoth();
    const outcome = vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {} });
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'elsewhere' }); });
    expect(outcome).not.toHaveBeenCalled();
  });

  it("a new chat's command still without an id (held for a question) never takes another chat's end", async () => {
    vi.spyOn(aidevApi, 'route').mockResolvedValue(route);
    vi.spyOn(aidevApi, 'createRun').mockResolvedValue({ run_id: 20 });
    const { result } = renderHook(() => useAidevRouting());
    await act(async () => { await result.current.beforeSend('ai 드라마 만드는 법 찾아줘', { sessionId: null, provider: 'claude', isNewSession: true, userPinnedModel: false }); });
    const outcome = vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {}, verifying: true });
    // a chat this page did not route ends (a queued turn, another device)
    await act(async () => { await result.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    expect(outcome).not.toHaveBeenCalled();
    expect(routingStore.get().sent['']).toMatchObject({ runId: 20, reported: false });
    expect(routingStore.get().verifications).toEqual({});
  });

  it("a usage limit in one chat never hands over a new chat's command", async () => {
    vi.spyOn(aidevApi, 'route').mockResolvedValue(route);
    vi.spyOn(aidevApi, 'createRun').mockResolvedValue({ run_id: 21 });
    const { result } = renderHook(() => useAidevRouting());
    await act(async () => { await result.current.beforeSend('새 채팅의 명령', { sessionId: null, provider: 'claude', isNewSession: true, userPinnedModel: false }); });
    vi.spyOn(aidevApi, 'engines').mockResolvedValue({ engines: { claude: { allowed: true, authenticated: true } }, engine_priority: [] } as never);
    const escalation = renderHook(() => useEscalation({ sessionId: 'mydrives', resend: vi.fn(), busy: false, openSession: vi.fn(), getProjectPath: () => null }));
    await act(async () => { await escalation.result.current.handoffOnUsageLimit({ sessionId: 'mydrives', blockedEngine: 'claude', reason: 'limit' }); });
    expect(routingStore.get().escalations.mydrives?.text).toBe('');
  });

  // 2026-12-07: a chat left running in one project hit a usage limit while another project was on screen, and its
  // handoff session was created — and opened — in the project on screen.
  it("a usage-limit handoff lands in the limited chat's own project, never the one on screen", async () => {
    vi.spyOn(aidevApi, 'engines').mockResolvedValue({ engines: { claude: { allowed: true, authenticated: true }, codex: { allowed: true, authenticated: true } }, engine_priority: [] } as never);
    vi.spyOn(aidevApi, 'handoffBrief').mockResolvedValue({ text: '[인계] 브리프', files: [], userTurns: 1, projectPath: '/work/mydrives' });
    const createSession = vi.spyOn(api.providers, 'createSession').mockResolvedValue(new Response(JSON.stringify({ data: { sessionId: 'mydrives-codex' } })));
    routingStore.setFor('sent', 'mydrives', { runId: 30, text: '드라이브 동기화 고쳐줘', agent: 'generalist', reported: true });

    // NewHyOn is on screen: nothing is created or opened, and MyDrives keeps a one-tap handoff
    const openElsewhere = vi.fn();
    const elsewhere = renderHook(() => useEscalation({ sessionId: 'mydrives', resend: vi.fn(), busy: false, openSession: openElsewhere, getProjectPath: () => '/work/newhyon' }));
    let result: unknown;
    await act(async () => { result = await elsewhere.result.current.handoffOnUsageLimit({ sessionId: 'mydrives', blockedEngine: 'claude', reason: 'claude_usage_limit:five_hour' }); });
    expect(result).toEqual({ status: 'blocked', otherEngine: 'codex' });
    expect(createSession).not.toHaveBeenCalled();
    expect(openElsewhere).not.toHaveBeenCalled();
    expect(routingStore.get().escalations.mydrives).toMatchObject({ next: { action: 'switch_engine', engine: 'codex', from_engine: 'claude' }, text: '드라이브 동기화 고쳐줘' });
    expect(elsewhere.result.current.error).toBeNull();

    // opened in MyDrives' own project, the tap carries it over there
    const openHere = vi.fn();
    const here = renderHook(() => useEscalation({ sessionId: 'mydrives', resend: vi.fn(), busy: false, openSession: openHere, getProjectPath: () => '/work/mydrives/' }));
    await act(async () => { await here.result.current.run(); });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', projectPath: '/work/mydrives' }));
    expect(openHere).toHaveBeenCalledWith('mydrives-codex', 'codex', expect.any(String));
    expect(routingStore.get().escalations.mydrives).toBeUndefined();
  });

  it("a verifier's retry waits in its own chat and is sent there, never into the chat on screen", async () => {
    const routing = await sendInBoth();
    vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {}, verifying: true });
    vi.spyOn(aidevApi, 'run').mockResolvedValue({ run: { id: 10, outcome: 'fail', test_result: 'fail', verification: failed, next_action: retry, session_id: 'mydrives' }, verifying: false } as unknown as RunView);
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    expect(routingStore.get().verifications.mydrives).toMatchObject({ runId: 10, status: 'done' });
    expect(routingStore.get().verifications.newhyon).toBeUndefined();
    expect(routingStore.get().escalations.newhyon).toBeUndefined();
    expect(routingStore.get().escalations.mydrives?.text).toMatch(/^심플 버전을 만들고 고도화하는 작업을 해\.[\s\S]*src\/main\.rs/);

    // NewHyOn-Web is on screen: nothing is sent there
    const resendHere = vi.fn();
    renderHook(() => useEscalation({ sessionId: 'newhyon', resend: resendHere, busy: false, openSession: vi.fn(), getProjectPath: () => null }));
    await act(async () => { await Promise.resolve(); });
    expect(resendHere).not.toHaveBeenCalled();

    // back in MyDrives: the retry goes out there, with MyDrives' own agent
    const resendThere = vi.fn();
    renderHook(() => useEscalation({ sessionId: 'mydrives', resend: resendThere, busy: false, openSession: vi.fn(), getProjectPath: () => null }));
    await act(async () => { await Promise.resolve(); });
    expect(resendThere).toHaveBeenCalledTimes(1);
    expect(resendThere.mock.calls[0][0]).toMatch(/^심플 버전을 만들고 고도화하는 작업을 해\./);
    expect(routingStore.get().oneShotPlan).toMatchObject({ escalatedFromRun: 10 });
    expect(routingStore.get().escalations.mydrives).toBeUndefined();
  });

  it("a verifier's retry is not sent over a chat that went on: running, or with a newer routed command", async () => {
    const routing = await sendInBoth();
    vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {}, verifying: true });
    vi.spyOn(aidevApi, 'run').mockResolvedValue({ run: { id: 10, outcome: 'fail', test_result: 'fail', verification: failed, next_action: retry, session_id: 'mydrives' }, verifying: false } as unknown as RunView);
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(routingStore.get().escalations.mydrives?.next.action).toBe('retry_worker');

    // the user's next command (queued during the run) is running now: the old one is not sent, not even once it ends
    const resend = vi.fn();
    const { rerender } = renderHook(({ busy }) => useEscalation({ sessionId: 'mydrives', resend, busy, openSession: vi.fn(), getProjectPath: () => null }), { initialProps: { busy: true } });
    await act(async () => { await Promise.resolve(); });
    rerender({ busy: false });
    await act(async () => { await Promise.resolve(); });
    expect(resend).not.toHaveBeenCalled();
    // the card stays for a tap
    expect(routingStore.get().escalations.mydrives?.next.action).toBe('retry_worker');

    // an idle chat whose last routed command is a newer one (sent from another device's routing, say): not sent either
    routingStore.setFor('escalations', 'mydrives', { ...routingStore.get().escalations.mydrives!, next: { ...retry, from_run: 9 } });
    const resendIdle = vi.fn();
    renderHook(() => useEscalation({ sessionId: 'mydrives', resend: resendIdle, busy: false, openSession: vi.fn(), getProjectPath: () => null }));
    await act(async () => { await Promise.resolve(); });
    expect(resendIdle).not.toHaveBeenCalled();
  });

  it('a check that ended without a verdict (nothing to check) leaves no card', async () => {
    const routing = await sendInBoth();
    vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {}, verifying: true });
    vi.spyOn(aidevApi, 'run').mockResolvedValue({ run: { id: 10, outcome: 'unknown', verification: null, next_action: null, session_id: 'mydrives' }, verifying: false } as unknown as RunView);
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    expect(routingStore.get().verifications.mydrives).toMatchObject({ status: 'pending' });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(routingStore.get().verifications.mydrives).toBeUndefined();
    expect(routingStore.get().escalations.mydrives).toBeUndefined();
  });

  it("a send in another chat leaves a verification that is still running in its chat", async () => {
    const routing = await sendInBoth();
    vi.spyOn(aidevApi, 'runOutcome').mockResolvedValue({ run: {}, verifying: true });
    await act(async () => { await routing.current.reportOutcome({ exit_code: 0, session_id: 'mydrives' }); });
    expect(routingStore.get().verifications.mydrives).toMatchObject({ runId: 10, status: 'pending' });
    vi.spyOn(aidevApi, 'createRun').mockResolvedValue({ run_id: 12 });
    await act(async () => { await routing.current.beforeSend('하나 더', chat('newhyon')); });
    expect(routingStore.get().verifications.mydrives).toMatchObject({ runId: 10, status: 'pending' });
  });
});
