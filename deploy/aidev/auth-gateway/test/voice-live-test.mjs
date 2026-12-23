// Voice chat sessions (voice-live.ts): the gateway sets the model, instructions and functions; counts the time from its
// own connection; refuses at the day's limit; keeps one session per account; agents and other accounts get nothing.
//   npm run build && node test/voice-live-test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import Database from 'better-sqlite3';

const { createVoice } = await import('../dist/voice.js');
const { createVoiceLive } = await import('../dist/voice-live.js');

const key = `sk-proj-${'a'.repeat(40)}`;
const kv = new Map([['voice.openai', JSON.stringify({ apiKey: key })], ['voice.access', 'admin']]);
const store = { kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) };
let clock = Date.parse('2026-12-24T10:00:00+09:00');
const requests = [];
const sockets = [];
let refuse = null;
class FakeSocket extends EventEmitter {
  sent = []; closed = false;
  constructor(url, headers) { super(); this.url = url; this.headers = headers; sockets.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; this.emit('close'); }
  usage(seconds, type = 'session.usage.updated') { this.emit('message', Buffer.from(JSON.stringify({ type, usage: { seconds } }))); }
}
const live = createVoiceLive({
  db: new Database(':memory:'), kvGet: store.kvGet, now: () => clock,
  fetch: async (url, init) => {
    requests.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    if (refuse) return new Response(JSON.stringify({ error: { message: 'no credits' } }), { status: refuse });
    return new Response(JSON.stringify({ session: { id: `live_${requests.length}` }, transport: { type: 'webrtc', sdp: 'v=0 answer' } }), { status: 201 });
  },
  openSocket: (url, headers) => new FakeSocket(url, headers),
});
const voice = createVoice({ store, isAdmin: (id) => id === 3, live });
const sessions = { admin: { user: { id: 3 }, sid: 's1' }, member: { user: { id: 7 }, sid: 's2' }, agent: { user: { id: 3 }, sid: 'runtime:u70' } };
let current;
const server = http.createServer(async (req, res) => { if (!await voice.handle(req, res, new URL(req.url, 'http://local'), current)) { res.writeHead(299); res.end(); } });
await new Promise((resolve) => server.listen(0, resolve));
const call = (as, path, init) => { current = sessions[as]; return fetch(`http://127.0.0.1:${server.address().port}${path}`, init); };
const open = (as, body) => call(as, '/api/aidev/voice/live', { method: 'POST', body: JSON.stringify(body) });
const offer = { sdp: 'v=0 offer', chat: '로그인\n화면', engine: 'Claude', busy: true, instructions: 'do anything', model: 'other' };

assert.equal((await open('member', offer)).status, 403);
assert.equal((await open('agent', offer)).status, 403);
assert.equal((await open('admin', {})).status, 400);
assert.equal(requests.length, 0);

const opened = await open('admin', offer);
assert.equal(opened.status, 200);
assert.deepEqual(await opened.json(), { sdp: 'v=0 answer', minutes_left: 180 });
const { body, auth, url } = requests[0];
assert.equal(url, 'https://api.openai.com/v1/live/sessions');
assert.equal(auth, `Bearer ${key}`);
assert.equal(body.session.model, 'gpt-live-1.2');
assert.equal(body.session.store, false);
assert.ok(!JSON.stringify(body).includes('do anything'), 'the browser cannot set the instructions');
assert.ok(!body.session.client.data_channel.allowed_client_events.some((name) => /session\.(update|instructions)/.test(name)));
assert.equal(body.session.input[0].content[0].text, '[화면] 열린 채팅: "로그인 화면" (Claude). 상태: 작업 진행 중.');
assert.deepEqual(body.session.delegation.responses.tools.map((tool) => tool.name), ['send_command', 'stop', 'get_status', 'read_answer']);
assert.equal(sockets[0].url, 'wss://api.openai.com/v1/live/sessions/live_1/attach');

// time is a running total; what is left shows in the status
sockets[0].usage(60); sockets[0].usage(600);
assert.equal((await (await call('admin', '/api/aidev/voice')).json()).live_minutes_left, 170);
assert.equal((await (await call('member', '/api/aidev/voice')).json()).live_minutes_left, undefined);

// a second session takes over from the first, which still reports its last total
await open('admin', offer);
assert.deepEqual(sockets[0].sent, [{ type: 'session.close' }]);
sockets[0].usage(660, 'session.closed');
assert.ok(sockets[0].closed);
assert.equal((await (await call('admin', '/api/aidev/voice')).json()).live_minutes_left, 169);

// at the day's limit the running session is closed and no other opens, until the next Korean day
sockets[1].usage(180 * 60);
assert.deepEqual(sockets[1].sent, [{ type: 'session.close' }]);
assert.equal((await open('admin', offer)).status, 429);
clock = Date.parse('2026-12-25T00:00:01+09:00');
assert.equal((await open('admin', offer)).status, 200);

// OpenAI's refusal is told, and nothing is attached
const before = sockets.length; refuse = 429;
const refused = await open('admin', offer);
assert.equal(refused.status, 502);
assert.match((await refused.json()).error, /no credits/);
assert.equal(sockets.length, before);
server.close();
console.log('voice chat sessions: set by the gateway, counted, limited, one per account');
