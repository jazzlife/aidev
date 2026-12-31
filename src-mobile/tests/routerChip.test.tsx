import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The first load transforms the whole module graph (3–5 s on the busy build server): done here, not inside the first
// case's 5 s limit. Each case still gets its own fresh copy below.
await import('@m/components/RouterChip');

/** ORCHESTRATION-PLAN §4.0 / OR-33: a new chat's orchestration switch is on the chat screen itself, not inside the routing sheet. */
const renderChip = async (sessionId: string | null, allowed = true, settings: Record<string, unknown> = {}) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const body = url.includes('/api/aidev/engines') ? { engines: {}, role: 'admin', ...(allowed ? { delegation_allowed: true } : {}) } : url.includes('/session-settings/') ? settings : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.resetModules(); // the operator switch is read once per page load: a fresh module per case
  const { RouterChip } = await import('@m/components/RouterChip');
  await act(async () => { render(<MemoryRouter><RouterChip sessionId={sessionId} /></MemoryRouter>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

afterEach(() => { vi.restoreAllMocks(); });

describe('orchestration switch on the mobile chat screen', () => {
  it('turns on and off in a new chat without opening the sheet', async () => {
    await renderChip(null);
    const toggle = screen.getByTestId('orchestration-toggle');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('지휘자가 나눠 맡깁니다')).not.toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });
  it('is not there without the operator switch', async () => {
    await renderChip(null, false);
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
  });
  it('gives way to the label in a chat that started as orchestration', async () => {
    await renderChip('chat-o', true, { orchestration: { conductor: null, roles: {} } });
    expect(screen.queryByTestId('orchestration-toggle')).toBeNull();
    expect(screen.queryByText('· 오케스트레이션')).not.toBeNull();
  });
});
