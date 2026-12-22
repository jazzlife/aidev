import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import { synthesizeVoice, transcribeVoice } from '@/shared/api';
import { VOICE_CONFIG_STORAGE_KEY } from '@/shared/voiceConfig';

/**
 * OpenAI shuts down every `/audio/speech` model on 2027-01-06 and whisper-1 on 2027-02-26.
 * With OpenAI's own URL an unset or retired model moves to its replacement — read-aloud goes
 * through a Realtime model over a WebSocket — while any other backend keeps what it had.
 */

type SentEvent = { type: string; response?: { input: Array<{ content: Array<{ text: string }> }> }; session?: { audio: { output: { voice: string } } } };

class FakeRealtimeSocket {
  static last: FakeRealtimeSocket | null = null;
  sent: SentEvent[] = [];
  closed = false;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string, public protocols: string[]) {
    FakeRealtimeSocket.last = this;
    queueMicrotask(() => this.emit({ type: 'session.created' }));
  }

  send(data: string) {
    const event = JSON.parse(data) as SentEvent;
    this.sent.push(event);
    if (event.type !== 'response.create') return;
    // Two PCM bytes of audio per piece, then the piece is done.
    queueMicrotask(() => {
      this.emit({ type: 'response.output_audio.delta', delta: btoa('\u0001\u0002') });
      this.emit({ type: 'response.done', response: { status: 'completed' } });
    });
  }

  close() {
    this.closed = true;
  }

  private emit(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

const write = (config: Record<string, string>) => {
  localStorage.setItem(VOICE_CONFIG_STORAGE_KEY, JSON.stringify(config));
};

const fetchMock = vi.fn(async () => new Response('{"text":"ok"}'));

beforeEach(() => {
  localStorage.clear();
  FakeRealtimeSocket.last = null;
  fetchMock.mockClear();
  vi.stubGlobal('WebSocket', FakeRealtimeSocket);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sentModel = (): unknown => {
  const call = fetchMock.mock.calls[0] as unknown as [string, { body: FormData }];
  return call[1].body.get('model');
};

test('OpenAI transcription moves an unset or retired model to gpt-transcribe', async () => {
  write({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', sttModel: 'whisper-1' });
  await transcribeVoice(new Blob(['a']), 'a.webm');
  assert.equal(sentModel(), 'gpt-transcribe');
});

test('another backend keeps whisper-1 as its default and any model it names', async () => {
  write({ baseUrl: 'http://localhost:8000/v1' });
  await transcribeVoice(new Blob(['a']), 'a.webm');
  assert.equal(sentModel(), 'whisper-1');
});

test('OpenAI read-aloud goes through gpt-realtime-2.1-mini, one out-of-band piece per chunk, as a WAV', async () => {
  write({ baseUrl: 'https://api.openai.com/v1/', apiKey: 'sk-test', ttsModel: 'tts-1', ttsVoice: 'nova' });
  const long = `${'가'.repeat(700)}. ${'나'.repeat(700)}.`;

  const response = await synthesizeVoice(long, new AbortController().signal);

  const socket = FakeRealtimeSocket.last!;
  assert.equal(socket.url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.deepEqual(socket.protocols, ['realtime', 'openai-insecure-api-key.sk-test']);
  // nova has no Realtime counterpart, so the default Realtime voice reads it.
  assert.equal(socket.sent.find((event) => event.type === 'session.update')?.session?.audio.output.voice, 'marin');
  const pieces = socket.sent.filter((event) => event.type === 'response.create').map((event) => event.response!.input[0].content[0].text);
  assert.deepEqual(pieces, [`${'가'.repeat(700)}.`, `${'나'.repeat(700)}.`]);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  assert.equal((await response.blob()).size, 44 + 4);
  assert.equal(socket.closed, true);
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('another backend stays on /audio/speech with tts-1 as its default', async () => {
  write({ baseUrl: 'http://localhost:8000/v1' });
  await synthesizeVoice('hi', new AbortController().signal);
  assert.equal(FakeRealtimeSocket.last, null);
  const call = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
  assert.equal(call[0], 'http://localhost:8000/v1/audio/speech');
  assert.equal(JSON.parse(call[1].body).model, 'tts-1');
});

test('stopping read-aloud aborts the Realtime request', async () => {
  write({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' });
  const controller = new AbortController();
  const pending = synthesizeVoice('hi', controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  assert.equal(FakeRealtimeSocket.last?.closed, true);
});
