import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';

const sessionMessages = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages } } }));

const row = (second: number, role: 'user' | 'assistant', content: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id: `${role}-${second}`, kind: 'text', role, provider: 'claude', sessionId: 's1', content, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(), ...extra,
});
const spoken = (second: number, role: 'user' | 'assistant', content: string, extra: Partial<NormalizedMessage> = {}) => row(second, role, content, { id: `voice-${second}`, voice: true, ...extra });
let page: { messages: NormalizedMessage[]; total: number; hasMore: boolean; voice?: NormalizedMessage[] };

beforeEach(() => {
  page = {
    messages: [row(10, 'user', '첫 명령', { transcriptAnchorId: 'a1' }), row(20, 'assistant', '첫 답'), row(30, 'user', '둘째 명령', { transcriptAnchorId: 'a2' })],
    total: 3, hasMore: false,
    voice: [spoken(5, 'user', '안녕'), spoken(15, 'user', '어디까지 했어?'), spoken(16, 'assistant', '첫 답'), spoken(40, 'user', '고마워')],
  };
  sessionMessages.mockImplementation(async () => ({ ok: true, json: async () => ({ data: page }) }));
});

async function open() {
  const { result } = renderHook(() => useSessionStore());
  await act(async () => { await result.current.fetchFromServer('s1', { limit: 20, offset: 0 }); });
  return { store: () => result.current, said: () => result.current.getMessages('s1').map((message) => message.content) };
}

test('what was said by voice stands among the messages by time, and paging does not count it', async () => {
  const { store, said } = await open();
  // the spoken "첫 답" is not taken for an echo of the agent's
  assert.deepEqual(said(), ['안녕', '첫 명령', '어디까지 했어?', '첫 답', '첫 답', '둘째 명령', '고마워']);
  assert.equal(store().getSessionSlot('s1')?.offset, 3);
});

test('with older pages left to load, nothing shows from before the oldest one here', async () => {
  page = { ...page, hasMore: true, total: 9 };
  assert.equal((await open()).said()[0], '첫 명령');
});

test('spoken words change in place, survive a refresh, and give way to the command they became', async () => {
  const { store, said } = await open();
  act(() => store().showVoiceMessage('s1', spoken(50, 'user', '색을')));
  act(() => store().showVoiceMessage('s1', spoken(50, 'user', '색을 바꿔 줘', { voiceSent: true })));
  await act(async () => { await store().refreshLatestFromServer('s1'); });
  assert.deepEqual(said().slice(-2), ['고마워', '색을 바꿔 줘']);
  act(() => store().appendRealtime('s1', row(53, 'user', '버튼 색을 바꿔 줘')));
  assert.deepEqual(said().slice(-2), ['고마워', '버튼 색을 바꿔 줘']);
  act(() => store().showVoiceMessage('s1', spoken(60, 'user', '잠깐')));
  act(() => store().hideVoiceMessage('s1', 'voice-60'));
  assert.equal(said().at(-1), '버튼 색을 바꿔 줘');
});

test('replacing an earlier message takes what was said after it away too', async () => {
  const { store, said } = await open();
  act(() => store().truncateAt('s1', 'a2'));
  assert.deepEqual(said(), ['안녕', '첫 명령', '어디까지 했어?', '첫 답', '첫 답']);
});
