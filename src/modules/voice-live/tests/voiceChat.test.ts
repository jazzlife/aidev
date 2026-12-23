import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import type { SpokenMessage, VoiceChatHost, VoiceChatRow } from '@/shared/types';

type Handlers = {
  onHeard: (piece: string) => void;
  onHandled: () => void;
  onReply: (text: string) => void;
  onSaid: (piece: string) => void;
  onCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onStandby: (paused: boolean) => void;
  onEnded: (reason: string) => void;
};

const mocks = vi.hoisted(() => ({
  handlers: null as unknown,
  speaking: false, speaker: null as null | { muted: boolean }, playerChanged: () => {},
  save: vi.fn(), note: vi.fn(), close: vi.fn(), open: vi.fn(),
  player: { unlock: vi.fn(), toggle: vi.fn(), stop: vi.fn(), subscribe: vi.fn(), getSnapshot: vi.fn() },
}));
vi.mock('@/modules/chat-core', () => ({ voicePlayer: mocks.player, voiceId: (text: string) => text }));
vi.mock('@/shared/api', () => ({ api: { providers: { saveVoiceMessages: mocks.save } } }));
vi.mock('@/modules/voice-live/liveSession', () => ({
  LiveSession: class {
    note = mocks.note; close = mocks.close; open = mocks.open;
    isSpeaking = () => mocks.speaking;
    constructor(_microphone: unknown, speaker: { muted: boolean }, handlers: unknown) { mocks.handlers = handlers; mocks.speaker = speaker; }
  },
}));

const { voiceChat } = await import('@/modules/voice-live/voiceChat');
const live = () => mocks.handlers as Handlers;
const track = { enabled: true, label: 'PXC 550-II', stop: vi.fn() };
let rows: VoiceChatRow[] = [];
const send = vi.fn(); const stop = vi.fn(); const holdInComposer = vi.fn();
// the conversation as the open chat shows it
let shown = new Map<string, SpokenMessage>();
const showSpoken = (message: SpokenMessage) => { shown.set(message.id, message); };
const hideSpoken = (id: string) => { shown.delete(id); };
const host = (patch: Partial<VoiceChatHost> = {}): VoiceChatHost => ({ chatId: 'c1', title: '로그인 화면', engine: 'Claude', busy: false, sending: false, blocked: null, waiting: null, rows: () => rows, send, stop, holdInComposer, showSpoken, hideSpoken, ...patch });
const command = (text: string, when = 'auto') => { live().onHeard(text); return live().onCall('send_command', { text, when }); };
const words = (messages: Iterable<SpokenMessage>) => [...messages].map(({ role, content, sent }) => `${role}: ${content}${sent ? ' (sent)' : ''}`);
const conversation = () => words(shown.values());
const kept = () => mocks.save.mock.calls.map(([chatId, messages]) => [chatId, ...words(messages as SpokenMessage[])]);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.open.mockResolvedValue(undefined);
  mocks.speaking = false;
  mocks.player.getSnapshot.mockReturnValue({ state: 'playing', error: null });
  mocks.player.subscribe.mockImplementation((listener: () => void) => { mocks.playerChanged = listener; return () => {}; });
  mocks.save.mockResolvedValue({ ok: true, status: 200 });
  shown = new Map();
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
  assert.equal((await live().onCall('send_command', { text: '네, 요청할게요', when: 'auto' })).result, 'already_sent');
  live().onHeard('테스트 돌려 줘');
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

test('a finished answer is read aloud only with spoken replies on', async () => {
  const finish = async (text: string) => {
    voiceChat.setHost(host({ busy: true }));
    rows = [{ kind: 'user' }, { kind: 'agent', text }];
    voiceChat.setHost(host());
    await vi.advanceTimersByTimeAsync(3000);
  };
  await finish('버튼을 **고쳤습니다**.');
  assert.deepEqual(conversation(), [], 'the chat shows the answer itself');
  assert.equal(mocks.player.toggle.mock.calls.length, 0);
  assert.equal(mocks.note.mock.calls.length, 0, 'the live voice would say it too');

  voiceChat.setSpokenReplies(true);
  await finish('테스트를 통과했습니다.');
  assert.deepEqual(mocks.player.toggle.mock.calls, [['테스트를 통과했습니다.']]);
  // its own voice in the microphone does not stop it; the user's does
  live().onHeard('테스트를 통과');
  assert.equal(mocks.player.stop.mock.calls.length, 0);
  assert.deepEqual(conversation(), []);
  await vi.advanceTimersByTimeAsync(3000);
  live().onHeard('잠깐만');
  assert.equal(mocks.player.stop.mock.calls.length, 1);
});

test('one voice at a time: the reading waits for the live voice, which is silent until the reading is over', async () => {
  voiceChat.setSpokenReplies(true);
  assert.equal(mocks.speaker?.muted, false);
  await command('버튼 색을 바꿔 줘');
  live().onReply('전달했어요.');
  mocks.speaking = true;
  voiceChat.setHost(host({ busy: true }));
  rows = [{ kind: 'user' }, { kind: 'agent', text: '버튼을 고쳤습니다.' }];
  voiceChat.setHost(host());
  await vi.advanceTimersByTimeAsync(8000);
  assert.equal(mocks.player.toggle.mock.calls.length, 0, 'still speaking, though its words came long ago');
  mocks.speaking = false;
  await vi.advanceTimersByTimeAsync(2000);
  assert.equal(mocks.player.toggle.mock.calls.length, 1);
  assert.equal(mocks.speaker?.muted, true);

  // it answered the reading it heard: that stays silent to its end
  mocks.speaking = true;
  mocks.player.getSnapshot.mockReturnValue({ state: 'idle', error: null });
  mocks.playerChanged();
  await vi.advanceTimersByTimeAsync(3000);
  assert.equal(mocks.speaker?.muted, true);
  mocks.speaking = false;
  await vi.advanceTimersByTimeAsync(2000);
  assert.equal(mocks.speaker?.muted, false);
});

test('the user speaking over the reading gets the live voice back at once, and ending the voice chat leaves none', async () => {
  voiceChat.setSpokenReplies(true);
  const finish = async () => {
    voiceChat.setHost(host({ busy: true }));
    rows = [{ kind: 'user' }, { kind: 'agent', text: '버튼을 고쳤습니다.' }];
    voiceChat.setHost(host());
    await vi.advanceTimersByTimeAsync(4000);
  };
  await finish();
  assert.equal(mocks.speaker?.muted, true);
  live().onHeard('잠깐만');
  assert.equal(mocks.speaker?.muted, false);
  assert.equal(mocks.player.stop.mock.calls.length, 1);
  await finish();
  voiceChat.end();
  assert.equal(mocks.player.stop.mock.calls.length, 2);
  // an answer still waiting for its turn is dropped with the voice chat
  await voiceChat.start();
  mocks.speaking = true;
  await finish();
  voiceChat.end();
  await vi.advanceTimersByTimeAsync(30_000);
  assert.equal(mocks.player.toggle.mock.calls.length, 2);
});

test('a question and its reply become messages of the chat, the reply whole before it is spoken', async () => {
  live().onHeard('지금 어디');
  live().onHeard('까지 했어?');
  live().onReply('버튼을 고치고 있습니다.');
  assert.deepEqual(conversation(), ['user: 지금 어디까지 했어?', 'assistant: 버튼을 고치고 있습니다.']);
  // the voice says it afterwards, at its own pace
  live().onSaid('버튼을 ');
  live().onSaid('고치고');
  await vi.advanceTimersByTimeAsync(5000);
  assert.deepEqual(conversation(), ['user: 지금 어디까지 했어?', 'assistant: 버튼을 고치고 있습니다.']);
  assert.deepEqual(kept(), [['c1', 'user: 지금 어디까지 했어?', 'assistant: 버튼을 고치고 있습니다.']]);
  live().onHeard('고마워');
  assert.equal(shown.size, 3);
  assert.equal(new Set([...shown.values()].map((message) => message.at)).size, 3);
});

test('words that became a command give way to the message of that command, and are not kept twice', async () => {
  await command('버튼 색을 바꿔 줘');
  live().onReply('보냈습니다.');
  live().onSaid('보냈습니다.');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(conversation(), ['user: 버튼 색을 바꿔 줘 (sent)']);
  voiceChat.setHost(host({ busy: true }));
  await command('끝나면 테스트 돌려 줘', 'next');
  assert.equal(shown.size, 1, 'the queue shows it');
  voiceChat.end();
  assert.deepEqual(kept(), []);
});

test('a reply with no finished text is taken from what the voice says', async () => {
  live().onHeard('안녕');
  live().onSaid('안녕하세요. ');
  await vi.advanceTimersByTimeAsync(1900);
  assert.deepEqual(conversation(), ['user: 안녕']);
  await vi.advanceTimersByTimeAsync(200);
  live().onSaid('무엇을 할까요?');
  assert.deepEqual(conversation(), ['user: 안녕', 'assistant: 안녕하세요. 무엇을 할까요?']);
  // "확인해 볼게요" while the answer is on its way is no reply
  live().onHeard('어디까지 했어?');
  live().onHandled();
  live().onSaid('확인해 볼게요.');
  await vi.advanceTimersByTimeAsync(5000);
  assert.equal(shown.size, 3);
  live().onReply('끝났습니다.');
  assert.equal(conversation().at(-1), 'assistant: 끝났습니다.');
});

test('what could not be kept is kept later, and what is open when the voice chat ends is kept at once', async () => {
  mocks.save.mockRejectedValueOnce(new Error('offline'));
  live().onHeard('어디까지 했어?');
  live().onReply('끝났습니다.');
  await vi.advanceTimersByTimeAsync(1100);
  await vi.advanceTimersByTimeAsync(8100);
  assert.equal(kept().length, 2);
  live().onHeard('고마워');
  voiceChat.end();
  assert.deepEqual(kept().at(-1), ['c1', 'user: 고마워']);
});

test('what is said in a new chat moves into its conversation when that begins, not into another chat', async () => {
  voiceChat.setHost(null);
  voiceChat.end();
  voiceChat.setHost(host({ chatId: null }));
  await voiceChat.start();
  live().onHeard('안녕');
  live().onReply('안녕하세요.');
  assert.deepEqual(words(voiceChat.getSnapshot().unplaced), ['user: 안녕', 'assistant: 안녕하세요.']);
  assert.equal((await command('로그인 화면 만들어 줘')).result, 'sent');
  voiceChat.setHost(host({ chatId: null, sending: true }));
  voiceChat.setHost(host({ chatId: 'new', busy: true }));
  await vi.advanceTimersByTimeAsync(1100);
  assert.deepEqual(conversation(), ['user: 안녕', 'assistant: 안녕하세요.', 'user: 로그인 화면 만들어 줘 (sent)']);
  assert.deepEqual(kept(), [['new', 'user: 안녕', 'assistant: 안녕하세요.']]);
  assert.deepEqual(voiceChat.getSnapshot().unplaced, []);

  shown.clear();
  voiceChat.end();
  voiceChat.setHost(host({ chatId: null }));
  await voiceChat.start();
  live().onHeard('안녕');
  voiceChat.setHost(host({ chatId: 'old' }));
  assert.deepEqual(conversation(), []);
  assert.deepEqual(voiceChat.getSnapshot().unplaced, []);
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
  assert.equal(mocks.player.toggle.mock.calls.length, 0);
  voiceChat.setSpokenReplies(true);
  voiceChat.setHost(host({ busy: true, waiting: '여쭤볼 것이 있습니다.' }));
  await vi.advanceTimersByTimeAsync(3000);
  assert.deepEqual(mocks.player.toggle.mock.calls, [['여쭤볼 것이 있습니다. 화면에서 확인해 주세요.']]);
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
