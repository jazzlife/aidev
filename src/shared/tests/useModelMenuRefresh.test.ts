import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { PROVIDER_MODELS_CHANGED_EVENT } from '@/shared/constants';
import { useModelMenuRefresh } from '@/shared/hooks/useModelMenuRefresh';

let visibility: DocumentVisibilityState = 'visible';
beforeEach(() => {
  visibility = 'visible';
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test('an open page reloads its model menus every ten minutes, a hidden one as it comes back', () => {
  const reload = vi.fn();
  const { unmount } = renderHook(() => useModelMenuRefresh(reload));
  vi.advanceTimersByTime(9 * 60_000);
  assert.equal(reload.mock.calls.length, 0);
  vi.advanceTimersByTime(60_000);
  assert.equal(reload.mock.calls.length, 1);
  visibility = 'hidden';
  vi.advanceTimersByTime(30 * 60_000);
  assert.equal(reload.mock.calls.length, 1, 'nothing while hidden');
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(reload.mock.calls.length, 2);
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(reload.mock.calls.length, 2, 'just loaded');
  window.dispatchEvent(new Event(PROVIDER_MODELS_CHANGED_EVENT));
  assert.equal(reload.mock.calls.length, 3, 'a sign-in reloads at once');
  unmount();
  vi.advanceTimersByTime(30 * 60_000);
  assert.equal(reload.mock.calls.length, 3);
});
