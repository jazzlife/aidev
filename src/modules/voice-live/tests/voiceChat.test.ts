import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import type { VoiceChatHost, VoiceChatRow } from '@/shared/types';

type Handlers = {
  onHeard: (piece: string) => void;
  onSaid: (piece: string) => void;
  onCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onStandby: (paused: boolean) => void;
  onEnded: (reason: string) => void;
};

const mocks = vi.hoisted(() => ({
  handlers: null as unknown,
  note: vi.fn(), close: vi.fn(), open: vi.fn(),
  player: { unlock: vi.fn(), toggle: vi.fn(), stop: vi.fn(), subscribe: vi.fn(() => () => {}), getSnapshot: vi.fn(() => ({ state: 'playing', error: null })) },
}));
vi.mock('@/modules/chat-core', () => ({ voicePlayer: mocks.player, voiceId: (text: string) => text }));
vi.mock('@/modules/voice-live/liveSession', () => ({
  LiveSession: class {
    note = mocks.note; close = mocks.close; open = mocks.open;
    constructor(_microphone: unknown, _speaker: unknown, handlers: unknown) { mocks.handlers = handlers; }
  },
}));

const { voiceChat } = await import('@/modules/voice-live/voiceChat');
const live = () => mocks.handlers as Handlers;
const track = { enabled: true, label: 'PXC 550-II', stop: vi.fn() };
let rows: VoiceChatRow[] = [];
const send = vi.fn(); const stop = vi.fn(); const holdInComposer = vi.fn();
const host = (patch: Partial<VoiceChatHost> = {}): VoiceChatHost => ({ chatId: 'c1', title: '로그인 화면', engine: 'Claude', busy: false, sending: false, blocked: null, waiting: null, rows: () => rows, send, stop, holdInComposer, ...patch });
const command = (text: string, when = 'auto') => { live().onHeard(text); return live().onCall('send_command', { text, when }); };
const lines = () => voiceChat.getSnapshot().lines.map((line) => `${line.who}: ${line.text}`);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.open.mockResolvedValue(undefined);
  localStorage.clear();
  rows = [];
  track.enabled = true;
  vi.stubGlobal('Audio', class { muted = false; srcObject = null; pause() {} });
  vi.stubGlobal('AudioContext', class { constructor() { throw new Error('none'); } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  voiceChat.setSpokenReplies(false);
  voiceChat.setHost(host());
  await voiceChat.start();
  assert.equal(voiceChat.getSnapshot().phase, 'on');
});
afterEach(() => { voiceChat.end(); voiceChat.setHost(null); vi.useRealTimers(); vi.unstubAllGlobals(); });

test('a spoken command goes to the open chat: now, after the running work, or cutting in', async () => {
  assert.deepEqual(await command('버튼 색을 바꿔 줘'), { result: 'sent', chat: '로그인 화면', engine: 'Claude' });
  voiceChat.setHost(host({ busy: true }));
  assert.equal((await command('끝나면 테스트 돌려 줘', 'next')).result, 'queued_after_current_work');
  await command('아니, 글자만 키워');
  await command('파란색으로 해', 'now');
  assert.deepEqual(send.mock.calls, [['버튼 색을 바꿔 줘', 'send'], ['끝나면 테스트 돌려 줘', 'queue'], ['아니, 글자만 키워', 'interrupt'], ['파란색으로 해', 'interrupt']]);
});

test('nothing is sent twice, without the user speaking, or when it could destroy something', async () => {
  assert.equal((await live().onCall('send_command', { text: '테스트 돌려 줘', when: 'auto' })).result, 'ignored');
  await command('테스트 돌려 줘');
  assert.equal((await live().onCall('send_command', { text: '테스트, 돌려 줘!', when: 'auto' })).result, 'already_sent');
  vi.advanceTimersByTime(3000);
  // the model may soften what the user said; the user's own words count too
  live().onHeard('저장소 초기화해');
  assert.equal((await live().onCall('send_command', { text: '저장소를 처음 상태로', when: 'auto' })).result, 'needs_screen_confirmation');
  assert.equal(send.mock.calls.length, 1);
  assert.deepEqual(holdInComposer.mock.calls, [['저장소를 처음 상태로']]);
});

test('a command waits for the one still going out, and stays in the composer when that takes too long', async () => {
  voiceChat.setHost(host({ sending: true }));
  const first = command('하나');
  await vi.advanceTimersByTimeAsync(600);
  voiceChat.setHost(host());
  await vi.advanceTimersByTimeAsync(400);
  assert.equal((await first).result, 'sent');
  voiceChat.setHost(host({ sending: true }));
  const second = command('둘');
  await vi.advanceTimersByTimeAsync(5000);
  assert.equal((await second).result, 'needs_screen_confirmation');
  assert.deepEqual(holdInComposer.mock.calls, [['둘']]);
});

test('a finished answer shows as text, and is read aloud only with spoken replies on', async () => {
  const finish = async (text: string) => {
    voiceChat.setHost(host({ busy: true }));
    rows = [{ kind: 'user' }, { kind: 'agent', text }];
    voiceChat.setHost(host());
    await vi.advanceTimersByTimeAsync(3000);
  };
  await finish('버튼을 **고쳤습니다**.');
  assert.deepEqual(lines(), ['app: 작업이 끝났습니다: 버튼을 고쳤습니다.']);
  assert.equal(mocks.player.toggle.mock.calls.length, 0);
  assert.deepEqual(mocks.note.mock.calls, [['answer', '[작업 결과] 버튼을 고쳤습니다.']]);

  voiceChat.setSpokenReplies(true);
  await finish('테스트를 통과했습니다.');
  assert.deepEqual(mocks.player.toggle.mock.calls, [['테스트를 통과했습니다.']]);
  // its own voice in the microphone does not stop it; the user's does
  live().onHeard('테스트를 통과');
  assert.equal(mocks.player.stop.mock.calls.length, 0);
  await vi.advanceTimersByTimeAsync(3000);
  live().onHeard('잠깐만');
  assert.equal(mocks.player.stop.mock.calls.length, 1);
});

test('a note from the app does not split what the voice is saying', async () => {
  live().onSaid('지금 버튼');
  await command('색도 바꿔');
  live().onSaid('네, ');
  voiceChat.setHost(host({ waiting: '계획 승인을 기다립니다.' }));
  live().onSaid('바꿀게요.');
  assert.deepEqual(lines(), ['voice: 지금 버튼', 'user: 색도 바꿔', 'app: 보냈습니다: 색도 바꿔', 'voice: 네, 바꿀게요.', 'app: 계획 승인을 기다립니다. 화면에서 확인해 주세요.']);
});

test('blocking the microphone silences it and keeps the session', async () => {
  voiceChat.setMicBlocked(true);
  assert.equal(track.enabled, false);
  assert.equal(voiceChat.getSnapshot().phase, 'on');
  assert.equal(mocks.close.mock.calls.length, 0);
  voiceChat.setMicBlocked(false);
  assert.equal(track.enabled, true);
});

test('a question on the screen is announced, and another chat takes the commands over', async () => {
  voiceChat.setHost(host({ busy: true, waiting: '계획 승인을 기다립니다.' }));
  assert.deepEqual(lines(), ['app: 계획 승인을 기다립니다. 화면에서 확인해 주세요.']);
  voiceChat.setHost(null);
  assert.equal((await command('이어서 해')).result, 'no_open_chat');
  voiceChat.setHost(host({ chatId: 'c2', title: '테스트 정리' }));
  assert.match(String(mocks.note.mock.calls.at(-1)?.[1]), /테스트 정리/);
  vi.advanceTimersByTime(60_000);
  assert.equal(voiceChat.getSnapshot().phase, 'on');
});

test('it turns itself off with no chat on the screen, or when nobody has spoken for ten minutes', async () => {
  voiceChat.setHost(null);
  vi.advanceTimersByTime(20_000);
  assert.equal(voiceChat.getSnapshot().phase, 'off');
  assert.equal(track.stop.mock.calls.length, 1);
  voiceChat.setHost(host({ busy: true }));
  await voiceChat.start();
  vi.advanceTimersByTime(20 * 60_000);
  assert.equal(voiceChat.getSnapshot().phase, 'on', 'work is still running');
  voiceChat.setHost(host());
  vi.advanceTimersByTime(30_000);
  assert.equal(voiceChat.getSnapshot().phase, 'off');
  assert.match(voiceChat.getSnapshot().notice ?? '', /10분/);
});
