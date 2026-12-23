import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';

/**
 * 2026-12-23, a Mac with its lid closed and a Bluetooth headset as the system's input: the browser recorded the
 * built-in microphone it had ranked first, so 44 seconds of speech came back as nothing and nothing said why.
 */

vi.mock('react-i18next', () => {
  const t = (key: string, values?: Record<string, string>) => [key, ...Object.values(values ?? {})].join(' ');
  return { useTranslation: () => ({ t }) };
});

const getUserMedia = vi.fn();
// what the analyser hears
let level = 0;

class FakeRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; }
}

class FakeAudioContext {
  state = 'running';
  createAnalyser() { return { fftSize: 8, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) }; }
  createMediaStreamSource() { return { connect: () => undefined }; }
  close() { this.state = 'closed'; return Promise.resolve(); }
}

const stream = { getTracks: () => [{ stop: vi.fn() }], getAudioTracks: () => [{ label: 'PXC 550-II' }] };

beforeEach(() => {
  vi.useFakeTimers();
  level = 0;
  getUserMedia.mockReset().mockResolvedValue(stream);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioContext', FakeAudioContext);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function record() {
  const onError = vi.fn();
  const hook = renderHook(() => useVoiceInput(vi.fn(), onError));
  await act(async () => { hook.result.current.toggle(); });
  assert.equal(hook.result.current.state, 'recording');
  return onError;
}

test("records the computer's default input, not the one the browser ranks first", async () => {
  await record();
  assert.equal(getUserMedia.mock.calls.length, 1);
  assert.deepEqual(getUserMedia.mock.calls[0][0].audio.deviceId, { exact: 'default' });
});

test('a browser without a "default" device picks one itself', async () => {
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('no such device'), { name: 'OverconstrainedError' }));
  await record();
  assert.equal(getUserMedia.mock.calls.length, 2);
  assert.equal(getUserMedia.mock.calls[1][0].audio.deviceId, undefined);
});

test('a refused microphone is not asked for twice', async () => {
  getUserMedia.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  const onError = vi.fn();
  const hook = renderHook(() => useVoiceInput(vi.fn(), onError));
  await act(async () => { hook.result.current.toggle(); });
  assert.equal(getUserMedia.mock.calls.length, 1);
  assert.deepEqual(onError.mock.calls, [['voice.micDenied']]);
});

test('says which microphone is silent, once', async () => {
  const onError = await record();
  await act(async () => { vi.advanceTimersByTime(3500); });
  assert.equal(onError.mock.calls.length, 0);
  await act(async () => { vi.advanceTimersByTime(10_000); });
  assert.deepEqual(onError.mock.calls, [['voice.silent PXC 550-II']]);
});

test('says nothing once sound was heard', async () => {
  const onError = await record();
  level = 0.05;
  await act(async () => { vi.advanceTimersByTime(200); });
  level = 0;
  await act(async () => { vi.advanceTimersByTime(10_000); });
  assert.equal(onError.mock.calls.length, 0);
});
