import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * ORCHESTRATION-PLAN §4.0 / OR-30: the router bar under the composer shows the orchestration toggle in a new chat of an
 * account the operator switch allows (engines `delegation_allowed`), and never in a chat that already has an id. A chat
 * with an id shows what its settings say — the orchestration badge and its last run — without waiting for /engines.
 */
// `settings`: what GET /session-settings/:id answers; `engines` 'fail' answers /engines with a 500
const mockFetch = (allowed: boolean, settings: Record<string, unknown> = {}, engines: 'ok' | 'fail' = 'ok') => vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
  const url = String(input);
  if (url.includes('/api/aidev/engines') && engines === 'fail') return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
  const body = url.includes('/api/aidev/engines') ? { engines: {}, role: 'admin', ...(allowed ? { delegation_allowed: true } : {}) } : url.includes('/session-settings/') ? settings : {};
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
});
const LAST_RUN = { agent: 'frontend-react', engine: 'claude', model: 'opus', effort: 'xhigh', started_at: 1, finished_at: 2 };

const renderBar = async (sessionId: string | null) => {
  vi.resetModules(); // the switch is read once per page load: a fresh module per case
  const { AidevRouterBar } = await import('@/modules/aidev-router/AidevRouterBar');
  await act(async () => { render(React.createElement(AidevRouterBar, { sessionId })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

afterEach(() => { vi.restoreAllMocks(); });

describe('orchestration toggle in the router bar', () => {
  it('shows in a new chat of an allowed account', async () => {
    mockFetch(true);
    await renderBar(null);
    expect(screen.queryByTestId('orchestration-toggle')).not.toBeNull();
  });
  it('does not show without the switch', async () => {
    mockFetch(false);
    await renderBar(null);
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
  });
  it('says what the next command will do in each state of the switch', async () => {
    mockFetch(true);
    await renderBar(null);
    const toggle = screen.getByTestId('orchestration-toggle');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('router-idle-hint').textContent).toBe('명령을 보내면 전문 agent·엔진·모델을 고릅니다');
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('router-idle-hint').textContent).toBe('명령을 보내면 지휘자가 전문 에이전트에게 나눠 맡깁니다');
  });
  it('becomes the badge once the new chat\'s first command was routed as orchestration', async () => {
    mockFetch(true);
    await renderBar(null);
    const { routingStore } = await import('@/modules/aidev-router/store');
    await act(async () => { routingStore.patch({ chatOrchestration: { sessionId: null, enabled: true, decisionId: 7, confirmed: false } }); });
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
    expect(screen.queryByTestId('orchestration-badge')).not.toBeNull();
  });
  it('shows an orchestration chat\'s badge from its settings even when /engines fails (a reload)', async () => {
    mockFetch(true, { orchestration: { conductor: null, roles: {} } }, 'fail');
    await renderBar('chat-o');
    expect(screen.queryByTestId('orchestration-badge')).not.toBeNull();
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
  });
  it('shows the chat\'s last run (agent, engine, model/effort) before this page routes it', async () => {
    mockFetch(true, { last_run: LAST_RUN });
    await renderBar('chat-1');
    expect(screen.getByTestId('router-last-run').textContent).toBe('마지막 실행frontend-reactClaude · opus/xhigh');
    expect(screen.queryByTestId('router-idle-hint')).toBeNull();
  });
  it('keeps the idle hint for a chat with no run yet', async () => {
    mockFetch(true, { last_run: null });
    await renderBar('chat-2');
    expect(screen.queryByTestId('router-last-run')).toBeNull();
    expect(screen.queryByTestId('router-idle-hint')).not.toBeNull();
  });
  it('does not show in a chat that already has an id, even for an allowed account', async () => {
    mockFetch(true);
    await renderBar('chat-1');
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
  });
});
