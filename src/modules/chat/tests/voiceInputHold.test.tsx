import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';

/** The microphone button records while it is held and turns the speech into text when it is let go (2026-12-24). */

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const transcribeVoice = vi.fn();
vi.mock('@/shared/api', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  transcribeVoice: (...args: unknown[]) => transcribeVoice(...args),
}));

// jsdom has no PointerEvent, and without one the events carry no `button`
class FakePointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; }
}

class FakeRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['x'.repeat(2000)]) });
    this.onstop?.();
  }
}

const stopTrack = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [{ label: 'mic' }] };
const getUserMedia = vi.fn();
const onTranscript = vi.fn();
const onError = vi.fn();

function Harness() {
  const { state, press, release } = useVoiceInput(onTranscript, onError);
  return <VoiceInputButton state={state} onPress={press} onRelease={release} />;
}

const button = () => screen.getByTestId('voice-input');
const recording = () => button().getAttribute('aria-pressed') === 'true';
const hold = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const down = () => act(async () => { fireEvent.pointerDown(button(), { button: 0, pointerId: 1 }); });
const up = () => act(async () => { fireEvent.pointerUp(button(), { pointerId: 1 }); });

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of [transcribeVoice, stopTrack, getUserMedia, onTranscript, onError]) mock.mockReset();
  getUserMedia.mockResolvedValue(stream);
  transcribeVoice.mockResolvedValue({ ok: true, json: async () => ({ text: '안녕하세요' }) });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('PointerEvent', FakePointerEvent);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('records while held and transcribes when let go', async () => {
  render(<Harness />);
  await down();
  assert.ok(recording());
  await hold(1000);
  assert.equal(transcribeVoice.mock.calls.length, 0);
  await up();
  assert.deepEqual(onTranscript.mock.calls, [['안녕하세요']]);
  assert.ok(!recording());
  assert.equal(stopTrack.mock.calls.length, 1);
});

test('let go before the microphone opened: nothing is recorded and it closes again', async () => {
  let open: (value: unknown) => void = () => {};
  getUserMedia.mockReturnValue(new Promise((resolve) => { open = resolve; }));
  render(<Harness />);
  await down();
  await up();
  await act(async () => { open(stream); });
  assert.ok(!recording());
  assert.equal(stopTrack.mock.calls.length, 1);
  assert.deepEqual(onError.mock.calls, [['voice.tooShort']]);
});

test('a tap says to hold the button instead of transcribing', async () => {
  render(<Harness />);
  await down();
  await hold(100);
  await up();
  assert.equal(transcribeVoice.mock.calls.length, 0);
  assert.deepEqual(onError.mock.calls, [['voice.tooShort']]);
});

test('Space held on the keyboard works the same, its repeats ignored', async () => {
  render(<Harness />);
  await act(async () => { fireEvent.keyDown(button(), { key: ' ' }); });
  await act(async () => { fireEvent.keyDown(button(), { key: ' ', repeat: true }); });
  await hold(1000);
  await act(async () => { fireEvent.keyUp(button(), { key: ' ' }); });
  assert.equal(getUserMedia.mock.calls.length, 1);
  assert.equal(onTranscript.mock.calls.length, 1);
});

test('the microphone closes when the window loses focus or the button goes away while held', async () => {
  const view = render(<Harness />);
  await down();
  await hold(1000);
  await act(async () => { fireEvent.blur(window); });
  assert.ok(!recording());
  assert.equal(stopTrack.mock.calls.length, 1);
  await down();
  assert.ok(recording());
  view.unmount();
  assert.ok(stopTrack.mock.calls.length >= 2);
});

test('the right mouse button does not record', async () => {
  render(<Harness />);
  await act(async () => { fireEvent.pointerDown(button(), { button: 2, pointerId: 1 }); });
  assert.equal(getUserMedia.mock.calls.length, 0);
});
