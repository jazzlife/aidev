import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

/**
 * 12-23: the phone kept the first "no voice" answer until the app restarted, so voice switched on on the server never
 * showed in an app left open. A "no" is not kept, and coming back to the app asks again.
 */
const health = vi.hoisted(() => ({ configured: false, calls: 0 }));
vi.mock('@/modules/chat-core', () => ({
  api: { voice: { health: () => { health.calls += 1; return Promise.resolve(new Response(JSON.stringify({ configured: health.configured }))); } } },
  readUserPreference: () => ({ voiceEnabled: true }),
  writeUserPreference: vi.fn(),
  subscribeToUserPreferences: () => () => undefined,
}));

const { useVoiceStatus } = await import('@m/lib/voice');
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

function Probe() {
  return <span data-testid="backend">{useVoiceStatus().backend}</span>;
}

it('shows the server voice once it is switched on, when the app comes back to the front', async () => {
  render(<Probe />);
  await settle();
  expect(screen.getByTestId('backend').textContent).toBe('none');

  health.configured = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(screen.getByTestId('backend').textContent).toBe('server');
  expect(health.calls).toBe(2);
});
