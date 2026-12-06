import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, test, vi } from 'vitest';

import { aidevApi } from '@/modules/aidev-router/api';
import { GeminiLoginPanel } from '@/modules/aidev-router/GeminiLoginPanel';

/**
 * The in-app Gemini login: the runtime starts agy's own login and hands back Google's sign-in address; the code the
 * user pastes goes back once; a refused code ends the attempt and says why; leaving mid-login frees the runtime.
 */
const URL = 'https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1';

beforeEach(() => { vi.restoreAllMocks(); });

test('opens Google\'s page, sends the pasted code once, and tells the composer models changed', async () => {
  vi.spyOn(aidevApi, 'geminiLoginStart').mockResolvedValue({ loginId: 'l1', url: URL });
  let finish: (value: { authenticated: true }) => void = () => undefined;
  const code = vi.spyOn(aidevApi, 'geminiLoginCode').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const done = vi.fn();
  const reloaded = vi.fn(); window.addEventListener('nadovibe:provider-models-changed', reloaded);
  render(<GeminiLoginPanel onDone={done} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '로그인 시작' })); });
  assert.equal(screen.getByRole('link', { name: /Google 로그인 페이지 열기/ }).getAttribute('href'), URL);
  fireEvent.change(screen.getByPlaceholderText('인증 코드 붙여넣기'), { target: { value: '  4/0Abc-def  ' } });
  const input = screen.getByPlaceholderText('인증 코드 붙여넣기');
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.click(screen.getByRole('button', { name: /확인/ })); });
  assert.equal(code.mock.calls.length, 1, 'Enter and the button while checking: one submission');
  assert.deepEqual(code.mock.calls[0], ['l1', '4/0Abc-def']);
  await act(async () => { finish({ authenticated: true }); });
  await waitFor(() => screen.getByText(/로그인 완료/));
  assert.equal(done.mock.calls.length, 1);
  assert.equal(reloaded.mock.calls.length, 1);
  window.removeEventListener('nadovibe:provider-models-changed', reloaded);
});

test('a refused code shows the reason and offers a fresh start; leaving mid-login cancels it', async () => {
  const start = vi.spyOn(aidevApi, 'geminiLoginStart').mockResolvedValue({ loginId: 'l2', url: URL });
  vi.spyOn(aidevApi, 'geminiLoginCode').mockRejectedValue(new Error('Got an error: token exchange failed'));
  const cancel = vi.spyOn(aidevApi, 'geminiLoginCancel').mockResolvedValue(undefined);
  const { unmount } = render(<GeminiLoginPanel />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '로그인 시작' })); });
  fireEvent.change(screen.getByPlaceholderText('인증 코드 붙여넣기'), { target: { value: 'bad' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /확인/ })); });
  await waitFor(() => screen.getByText(/token exchange failed/));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '다시 시작' })); });
  assert.equal(start.mock.calls.length, 2);
  unmount();
  assert.deepEqual(cancel.mock.calls[0], ['l2'], 'the second attempt, abandoned, is cancelled');
});
