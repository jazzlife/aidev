// Pairing on a PC another account already paired (runner 0.23.0+ sends the token it holds as `current_token`): the first
// owner keeps the PC — its token, its connected runner — and the code's account gets the PC as a share instead. The
// code's never-paired target goes; a re-pair code of a paired PC only loses its code. The owner's own re-pair, an unknown
// token or an inactive owner pair as before.
//   npm run build && node test/target-pair-owner-test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-target-pair-owner-'));
const { openStore } = await import('../dist/store.js');
const { createRunnerHub, hashToken } = await import('../dist/runner-hub.js');

const store = openStore(path.join(dir, 'auth.db'));
for (const name of ['alice', 'bob', 'carol']) await store.add(name, 'pw1234pw', `rt-${name}`, 1);
const [alice, bob, carol] = ['alice', 'bob', 'carol'].map((name) => store.account(name).id);
const wss = new WebSocketServer({ noServer: true });
const hub = createRunnerHub(store, wss, { logDir: path.join(dir, 'logs') });
const server = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
server.on('upgrade', (req, socket, head) => { if (!hub.upgrade(req, socket, head, new URL(req.url, 'http://x').pathname)) socket.destroy(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `ws://127.0.0.1:${server.address().port}`;
const until = async (fn, what) => { for (let i = 0; i < 300; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error(`timed out: ${what}`); };

let n = 0;
/** A target registered in the workbench ("원격 대상 → 등록"): its id and one-time code. */
function register(userId, name) {
  const code = `CODE${String(++n).padStart(4, '0')}`;
  return { tid: store.addTarget({ userId, name, platform: 'linux', pairingCode: code, pairingExpires: Date.now() + 60000 }), code };
}
const pair = (code, currentToken) => {
  try { return hub.pair({ code, hostname: 'box', platform: 'linux', arch: 'x86_64', runner: '0.23.0', ...(currentToken ? { current_token: currentToken } : {}) }, `10.0.0.${n}`); }
  catch (error) { return { status: error.status, error: error.message }; }
};
function connect(token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${base}/_runner/ws`, { headers: { authorization: `Bearer ${token}`, 'x-aidev-runner': '0.23.0' } });
    ws.on('open', () => {
      ws.on('message', (data) => { const m = JSON.parse(String(data)); if (m.id !== undefined) ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'exec.list' ? { streams: [] } : {} })); });
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'runner.hello', params: { capabilities: { runner: '0.23.0', os: 'linux', features: ['exec'] } } }));
      resolve(ws);
    });
  });
}

// ---- alice pairs the PC first; her runner is connected
const box = register(alice, 'box');
const first = pair(box.code);
assert.ok(first.token && first.target_id === box.tid && !first.shared, 'the first pairing makes the PC alice\'s');
const live = await connect(first.token);
await until(() => hub.online(box.tid), 'box online');

// ---- bob, not knowing, pairs the same PC with his own new code: a share of alice's PC, nothing of hers changes
const bobs = register(bob, 'my-pc');
const shared = pair(bobs.code, first.token);
assert.deepEqual(shared, { shared: true, owner: 'alice', target_id: box.tid, name: 'box' }, 'bob gets alice\'s PC as a share (no token)');
assert.equal(store.targetAccess(bob, box.tid)?.shared_by, 'alice', 'bob reaches the PC as a guest');
assert.equal(store.targetById(bobs.tid), undefined, 'bob\'s never-paired target goes');
assert.equal(store.targetById(box.tid).token_hash, hashToken(first.token), 'alice\'s token stays');
await new Promise((r) => setTimeout(r, 100));
assert.ok(live.readyState === WebSocket.OPEN && hub.online(box.tid), 'alice\'s runner stays connected');
assert.equal(pair(bobs.code, first.token).status, 404, 'the code worked once');
console.log('PASS a second account pairing on an owned PC gets it as a share; the owner\'s token and runner stay');

// ---- a re-pair code of carol's paired PC used on alice's PC: carol's PC is kept, only its code goes
const carols = register(carol, 'carol-pc');
const carolToken = pair(carols.code).token;
const recode = 'RECODE01';
store.updateTarget(carol, carols.tid, { pairingCode: recode, pairingExpires: Date.now() + 60000 });
assert.equal(pair(recode, first.token).shared, true);
const kept = store.targetById(carols.tid);
assert.ok(kept && kept.token_hash === hashToken(carolToken) && kept.pairing_code === null, 'carol\'s paired PC stays, without the code');
assert.equal(store.targetAccess(carol, box.tid)?.shared_by, 'alice');
console.log('PASS a re-pair code of a paired PC only loses its code when it becomes a share');

// ---- alice's own re-pair on her PC: a normal pairing (new token, the old runner cut off)
store.updateTarget(alice, box.tid, { pairingCode: 'ALICE002', pairingExpires: Date.now() + 60000 });
const closed = new Promise((r) => live.on('close', (code) => r(code)));
const again = pair('ALICE002', first.token);
assert.ok(again.token && again.token !== first.token && !again.shared, 'the owner re-pairs her own PC');
assert.equal(await closed, 4401, 'the old token\'s runner is cut off');
console.log('PASS the owner\'s own re-pair stays a normal pairing');

// ---- an unknown token (the PC was deleted) or an inactive owner: the code pairs this PC as before
const unknown = register(bob, 'fresh');
assert.ok(pair(unknown.code, crypto.randomBytes(32).toString('hex')).token, 'an unknown token pairs normally');
const fromInactive = register(bob, 'from-inactive');
store.db.prepare('UPDATE accounts SET active=0 WHERE id=?').run(alice);
const p = pair(fromInactive.code, again.token);
assert.ok(p.token && !p.shared, 'an inactive owner\'s PC is paired by the code\'s account');
console.log('PASS an unknown token or an inactive owner pairs as before');

server.close();
fs.rmSync(dir, { recursive: true, force: true });
