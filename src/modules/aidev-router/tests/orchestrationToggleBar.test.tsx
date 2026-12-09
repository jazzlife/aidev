import { act, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * ORCHESTRATION-PLAN §4.0 / OR-30: the router bar under the composer shows the orchestration toggle in a new chat of an
 * account the operator switch allows (engines `delegation_allowed`), and never in a chat that already has an id.
 */
const mockFetch = (allowed: boolean) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
  const url = String(input);
  const body = url.includes('/api/aidev/engines') ? { engines: {}, role: 'admin', ...(allowed ? { delegation_allowed: true } : {}) } : {};
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
});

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
  it('does not show in a chat that already has an id, even for an allowed account', async () => {
    mockFetch(true);
    await renderBar('chat-1');
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
  });
});
