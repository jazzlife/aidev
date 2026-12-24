import assert from 'node:assert/strict';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { test, vi } from 'vitest';

/**
 * A token refresh (every 4 h with the gateway's 8 h token) rebuilt checkAuthStatus, which re-ran the session check:
 * isLoading went true, the auth gate swapped the whole app for the loading screen and mounted it again — the open
 * workbench and the phone app "closed and reopened" by themselves.
 */

const user = vi.fn(async (): Promise<unknown> => ({ ok: true, status: 200, json: async () => ({ user: { id: 1, username: 'jazz' } }) }));
const status = vi.fn(async () => ({ ok: true, json: async () => ({ needsSetup: false }) }));

vi.mock('@/shared/api', () => ({
  api: {
    auth: {
      status,
      user,
      refresh: vi.fn(),
    },
    user: { onboardingStatus: vi.fn(async () => ({ ok: true, json: async () => ({ hasCompletedOnboarding: true }) })) },
  },
}));
vi.mock('@/shared/userSettings', () => ({ hydrateUserPreferences: vi.fn(), resetUserPreferences: vi.fn() }));
vi.mock('@/shared/chatDrafts', () => ({ hydrateChatDrafts: vi.fn(), resetChatDrafts: vi.fn() }));
const t = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));

const { AuthProvider, useAuth } = await import('@/modules/auth/context/AuthContext');
const { storeAuthToken } = await import('@/shared/authToken');

const jwt = (iat: number) => {
  const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${encode({ alg: 'HS256' })}.${encode({ iat, exp: iat + 8 * 3600 })}.sig`;
};

let mounts = 0;
function App() {
  useEffect(() => { mounts += 1; }, []);
  return <div data-testid="app" />;
}
function Gate() {
  const { isLoading, user: signedIn } = useAuth();
  if (isLoading) return <div data-testid="loading" />;
  if (!signedIn) return <div data-testid="login" />;
  return <App />;
}

test('a refreshed token keeps the app mounted and does not check the session again', async () => {
  const now = Math.floor(Date.now() / 1000);
  localStorage.setItem('auth-token', jwt(now));
  render(<AuthProvider><Gate /></AuthProvider>);
  await screen.findByTestId('app');
  // the element can be found a moment before React runs the effect that counts the mount
  await waitFor(() => assert.equal(mounts, 1));

  act(() => { storeAuthToken(jwt(now + 60)); });
  await waitFor(() => assert.equal(localStorage.getItem('auth-token'), jwt(now + 60)));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(screen.queryByTestId('app'));
  assert.equal(mounts, 1);
  assert.equal(status.mock.calls.length, 1);
});

/**
 * A phone app opened again checks its login at once, often before the network is back or while a deploy restarts the
 * gateway. Either used to show the sign-in screen although the stored login was still good.
 */
test('no network or a restarting server keeps the login and tries again', async () => {
  cleanup();
  const token = jwt(Math.floor(Date.now() / 1000));
  localStorage.setItem('auth-token', token);
  user.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ ok: false, status: 503 });
  const before = user.mock.calls.length;
  render(<AuthProvider><Gate /></AuthProvider>);
  await waitFor(() => assert.equal(user.mock.calls.length, before + 2), { timeout: 3000 });
  assert.ok(screen.queryByTestId('loading'));
  assert.equal(localStorage.getItem('auth-token'), token);
  await screen.findByTestId('app', undefined, { timeout: 6000 });
}, 10_000);

test("the server's refusal ends the login", async () => {
  cleanup();
  localStorage.setItem('auth-token', jwt(Math.floor(Date.now() / 1000)));
  user.mockResolvedValueOnce({ ok: false, status: 401 });
  render(<AuthProvider><Gate /></AuthProvider>);
  await screen.findByTestId('login');
  assert.equal(localStorage.getItem('auth-token'), null);
});
