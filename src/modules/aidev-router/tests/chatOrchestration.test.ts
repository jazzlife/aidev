import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionEffortCap } from '@/modules/aidev-router/api';
import type { DelegatePause } from '@/shared/types';

/**
 * OR-33 / OR-32: the toggle shows only for an account the operator switch allows; a chat with an id is never editable and is
 * an orchestration chat only when its settings say so; an orchestration chat's paused turns are read, no other chat's.
 */
const settingsWith = (orchestration: boolean) => ({ effort_cap: null, default: {}, effective: {}, ...(orchestration ? { orchestration: { conductor: null, roles: {} } } : {}) }) as SessionEffortCap;

/** Fresh modules per test: the account switch is read once per page load. */
async function load(allowed: boolean) {
  vi.resetModules();
  const { aidevApi } = await import('@/modules/aidev-router/api');
  const { routingStore } = await import('@/modules/aidev-router/store');
  const { useChatOrchestration } = await import('@/modules/aidev-router/hooks/useChatOrchestration');
  const engines = vi.spyOn(aidevApi, 'engines').mockResolvedValue((allowed ? { delegation_allowed: true } : {}) as never);
  const settings = vi.spyOn(aidevApi, 'sessionSettings');
  return { aidevApi, routingStore, useChatOrchestration, engines, settings };
}

describe('useChatOrchestration', () => {
  it('an account the switch leaves out sees nothing: no toggle, and its settings (gated by the gateway) name no orchestration', async () => {
    const { useChatOrchestration, engines, settings } = await load(false);
    settings.mockResolvedValue(settingsWith(false));
    const { result } = renderHook(() => useChatOrchestration('s1'));
    await waitFor(() => expect(engines).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(result.current).toMatchObject({ allowed: false, enabled: false });
  });

  it('a chat with an id is read from its settings without waiting for the switch (a slow /engines after a reload)', async () => {
    const { useChatOrchestration, engines, settings } = await load(true);
    engines.mockReturnValue(new Promise(() => undefined) as never);
    settings.mockResolvedValue(settingsWith(true));
    const { result } = renderHook(() => useChatOrchestration('s1'));
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(result.current).toMatchObject({ allowed: false, locked: true });
  });

  it('a read cut off by an unmount does not leave the chat plain on the next mount', async () => {
    const { useChatOrchestration, settings } = await load(true);
    settings.mockReturnValueOnce(new Promise(() => undefined) as never).mockResolvedValue(settingsWith(true));
    const first = renderHook(() => useChatOrchestration('s1'));
    first.unmount();
    const { result } = renderHook(() => useChatOrchestration('s1'));
    await waitFor(() => expect(result.current.enabled).toBe(true));
  });

  it('a new chat starts off and may turn it on; a chat with an id cannot change it', async () => {
    const { useChatOrchestration, settings } = await load(true);
    settings.mockResolvedValue(settingsWith(false));
    const { result, rerender } = renderHook(({ id }) => useChatOrchestration(id), { initialProps: { id: null as string | null } });
    await waitFor(() => expect(result.current.allowed).toBe(true));
    expect(result.current).toMatchObject({ enabled: false, locked: false });
    act(() => result.current.set(true));
    expect(result.current.enabled).toBe(true);
    rerender({ id: 's-plain' });
    expect(result.current.locked).toBe(true);
    act(() => result.current.set(true));
    expect(result.current.enabled).toBe(false);
  });

  it('a chat with an id is an orchestration chat when its settings say so, a plain chat otherwise', async () => {
    const { useChatOrchestration, routingStore, settings } = await load(true);
    settings.mockImplementation(async (id: string) => settingsWith(id === 's-orch'));
    const { result, rerender } = renderHook(({ id }) => useChatOrchestration(id), { initialProps: { id: 's-orch' } });
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(result.current.locked).toBe(true);
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: 's-orch', enabled: true, decisionId: null, confirmed: true });
    rerender({ id: 's-plain' });
    await waitFor(() => expect(settings).toHaveBeenCalledWith('s-plain'));
    expect(result.current.enabled).toBe(false);
  });

  it('a new chat\'s flag carried to its id stays on until the settings confirm it', async () => {
    const { useChatOrchestration, routingStore, settings } = await load(true);
    routingStore.patch({ chatOrchestration: { sessionId: 's-new', enabled: true, decisionId: 50, confirmed: false } });
    settings.mockResolvedValueOnce(settingsWith(false));
    const { result } = renderHook(() => useChatOrchestration('s-new'));
    await waitFor(() => expect(settings).toHaveBeenCalledWith('s-new'));
    await act(async () => { await Promise.resolve(); });
    expect(result.current.enabled).toBe(true);
    expect(routingStore.get().chatOrchestration).toEqual({ sessionId: 's-new', enabled: true, decisionId: 50, confirmed: false });
  });
});

describe('useDelegatePauses', () => {
  afterEach(() => { vi.useRealTimers(); });
  const pause: DelegatePause = { id: 'p1', kind: 'subtask', role: '디자인', engine: 'gemini', model: 'gemini-4-neon', blockedUntil: null, createdAt: 1, detail: '디자인(Gemini neon) 작업' };

  it('reads nothing for a chat that is not an orchestration chat', async () => {
    vi.resetModules();
    const { aidevApi } = await import('@/modules/aidev-router/api');
    const { useDelegatePauses } = await import('@/modules/aidev-router/hooks/useDelegatePauses');
    const list = vi.spyOn(aidevApi, 'delegatePauses');
    const { rerender } = renderHook(({ key }) => useDelegatePauses(null, key), { initialProps: { key: 0 } });
    rerender({ key: 1 });
    await act(async () => { await Promise.resolve(); });
    expect(list).not.toHaveBeenCalled();
  });

  it('reads on open, again shortly after a run ends, and after a cancel', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { aidevApi } = await import('@/modules/aidev-router/api');
    const { useDelegatePauses } = await import('@/modules/aidev-router/hooks/useDelegatePauses');
    const list = vi.spyOn(aidevApi, 'delegatePauses').mockResolvedValue([pause]);
    const cancel = vi.spyOn(aidevApi, 'cancelDelegatePause').mockResolvedValue({ cancelled: true });
    const { result, rerender } = renderHook(({ key }) => useDelegatePauses('s-orch', key), { initialProps: { key: null as number | null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.current.pauses).toEqual([pause]);

    rerender({ key: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(list).toHaveBeenCalledTimes(2);

    list.mockResolvedValue([]);
    await act(async () => { await result.current.cancel('p1'); });
    expect(cancel).toHaveBeenCalledWith('p1', 's-orch');
    expect(list).toHaveBeenCalledTimes(3);
    expect(result.current.pauses).toEqual([]);
  });
});
