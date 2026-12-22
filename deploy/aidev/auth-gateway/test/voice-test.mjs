// Voice with the gateway's OpenAI key (voice.ts): only the accounts `voice.access` lets in are answered here — everyone
// else, and every runtime-signed call, goes on to the runtime; the key is never shown back; dictation goes to
// gpt-transcribe; read-aloud reads each piece out of band on gpt-realtime-2.1-mini and returns one WAV.
//   npm run build && node test/voice-test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';

const { createVoice, splitForSpeech } = await import('../dist/voice.js');

const kv = new Map();
const fetchCalls = [];
const sockets = [];
class FakeSocket extends EventEmitter {
  sent = [];
  closed = false;
  constructor(url, headers) { super(); this.url = url; this.headers = headers; sockets.push(this); setImmediate(() => this.emit('message', JSON.stringify({ type: 'session.created' }))); }
  send(data) {
    const event = JSON.parse(data);
    this.sent.push(event);
    if (event.type !== 'response.create') return;
    setImmediate(() => {
      this.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.from([1, 2]).toString('base64') }));
      this.emit('message', JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
    });
  }
  close() { this.closed = true; }
}
const voice = createVoice({
  store: { kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) },
  isAdmin: (id) => id === 3,
  fetch: async (url, init) => {
    fetchCalls.push({ url: String(url), auth: init.headers.authorization, model: init.body.get('model'), file: init.body.get('file') });
    return new Response(JSON.stringify({ text: '패키지.json 올려줘' }));
  },
  openSocket: (url, headers) => new FakeSocket(url, headers),
});

const sessions = { admin: { user: { id: 3 }, sid: 's1' }, member: { user: { id: 7 }, sid: 's2' }, agent: { user: { id: 3 }, sid: 'runtime:u70' } };
let current = sessions.admin;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  if (await voice.handle(req, res, url, current)) return;
  res.writeHead(299); res.end('runtime');
});
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (as, path, init) => { current = sessions[as]; return fetch(base + path, init); };
const put = (as, body) => call(as, '/api/aidev/voice', { method: 'PUT', body: JSON.stringify(body) });

// no key, no switch: everything goes on to the runtime
assert.equal((await call('admin', '/api/voice/health')).status, 299);
assert.deepEqual(await (await call('admin', '/api/aidev/voice')).json(), { allowed: false, configured: false, access: 'off' });
assert.equal((await put('member', { access: 'on' })).status, 403);
assert.equal((await put('agent', { access: 'on' })).status, 403);
assert.equal((await put('admin', { apiKey: 'not-a-key' })).status, 400);
const key = `sk-proj-${'a'.repeat(40)}`;
assert.deepEqual(await (await put('admin', { apiKey: key, access: 'admin' })).json(), { allowed: true, configured: true, access: 'admin' });
// the key is stored, never shown back; an empty key keeps it
assert.equal(JSON.parse(kv.get('voice.openai')).apiKey, key);
await put('admin', { apiKey: '' });
assert.equal(JSON.parse(kv.get('voice.openai')).apiKey, key);

// access=admin: the administrator is answered here; a member and an agent go on to their runtime
assert.deepEqual(await (await call('admin', '/api/voice/health')).json(), { configured: true });
assert.equal((await call('member', '/api/voice/health')).status, 299);
assert.deepEqual(await (await call('member', '/api/aidev/voice')).json(), { allowed: false });
assert.equal((await call('agent', '/api/voice/health')).status, 299);

// dictation: the app's `audio` field becomes OpenAI's `file`, on gpt-transcribe with the gateway key
const form = new FormData();
form.append('audio', new Blob([Buffer.from('webm-bytes')], { type: 'audio/webm' }), 'recording.webm');
const transcribed = await call('admin', '/api/voice/transcribe', { method: 'POST', body: form });
assert.deepEqual(await transcribed.json(), { text: '패키지.json 올려줘' });
assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
assert.equal(fetchCalls[0].auth, `Bearer ${key}`);
assert.equal(fetchCalls[0].model, 'gpt-transcribe');
assert.equal(fetchCalls[0].file.name, 'recording.webm');
assert.equal(await fetchCalls[0].file.text(), 'webm-bytes');

// read-aloud: two pieces, out of band, one WAV; an unknown voice reads as marin
const long = `${'가'.repeat(700)}. ${'나'.repeat(700)}.`;
const spoken = await call('admin', '/api/voice/tts', { method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-tts-voice': 'nova' }, body: JSON.stringify({ text: long }) });
assert.equal(spoken.status, 200);
assert.equal(spoken.headers.get('content-type'), 'audio/wav');
const wav = Buffer.from(await spoken.arrayBuffer());
assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
assert.equal(wav.length, 44 + 4);
const socket = sockets[0];
assert.equal(socket.url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
assert.equal(socket.headers.authorization, `Bearer ${key}`);
assert.equal(socket.sent[0].session.audio.output.voice, 'marin');
const pieces = socket.sent.filter((e) => e.type === 'response.create');
assert.deepEqual(pieces.map((e) => e.response.conversation), ['none', 'none']);
assert.deepEqual(pieces.map((e) => e.response.input[0].content[0].text), splitForSpeech(long));
assert.equal(socket.closed, true);
assert.equal((await call('admin', '/api/voice/tts', { method: 'POST', body: '{}' })).status, 400);

// access=on lets members in; off sends everyone back to the runtime
await put('admin', { access: 'on' });
assert.deepEqual(await (await call('member', '/api/voice/health')).json(), { configured: true });
await put('admin', { access: 'off' });
assert.equal((await call('admin', '/api/voice/health')).status, 299);
assert.equal((await put('admin', { access: 'all' })).status, 400);

server.close();
console.log('voice: switch, key, dictation and read-aloud ok');
