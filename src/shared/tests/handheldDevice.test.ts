import assert from 'node:assert/strict';

import { afterEach, test, vi } from 'vitest';

import { isHandheldDevice } from '@/shared/utils';

afterEach(() => { vi.unstubAllGlobals(); });

const device = (userAgent: string, maxTouchPoints: number) => {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
  return isHandheldDevice();
};

test('phones and tablets are handheld, even when their browser poses as a desktop', () => {
  assert.equal(device('Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0 Mobile Safari/537.36', 5), true);
  assert.equal(device('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/27.0 Mobile Safari/604.1', 5), true);
  assert.equal(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/27.0 Safari/605.1.15', 5), true, 'iPad');
  assert.equal(device('Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0 Safari/537.36', 5), true, 'Android tablet asking for desktop sites');
});

test('computers are not, touch screen or not', () => {
  assert.equal(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/159.0 Safari/537.36', 0), false);
  assert.equal(device('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0 Safari/537.36', 10), false);
  assert.equal(device('Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0 Safari/537.36', 0), false);
});
