// Fingerprint / face sign-in (passkeys.ts) and how long a login lasts per device: the real gateway (dist) against the
// mock runtime-manager, with a software authenticator (ES256, attestation "none") in place of the phone.
//   npm run build && node test/passkey-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-passkey-'));
fs.mkdirSync(path.join(T, 'secrets'));
fs.writeFileSync(path.join(T, 'secrets/jwt'), crypto.randomBytes(48).toString('base64'));
fs.writeFileSync(path.join(T, 'secrets/rt'), crypto.randomBytes(48).toString('base64'));
fs.mkdirSync(path.join(T, 'dist')); fs.writeFileSync(path.join(T, 'dist/index.html'), '<html>workbench</html>');
const [MGR, LAYA, GW] = [18390, 18395, 18380];
const G = `http://localhost:${GW}`;
const env = { ...process.env, DATABASE_PATH: path.join(T, 'auth.db'), JWT_SECRET_FILE: path.join(T, 'secrets/jwt'), RUNTIME_MANAGER_TOKEN_FILE: path.join(T, 'secrets/rt'),
  RUNTIME_MANAGER_URL: `http://127.0.0.1:${MGR}`, LAYA_URL: `http://127.0.0.1:${LAYA}`, PUBLIC_ORIGIN: G, PORT: String(GW), STATIC_ROOT: path.join(T, 'dist'),
  MOCK_MANAGER_PORT: String(MGR), MOCK_LAYA_PORT: String(LAYA) };

const { openStore } = await import('../dist/store.js');
const store = openStore(env.DATABASE_PATH);
await store.add('alice', 'alicepass1', 'rt-alice', 1);
await store.add('bob', 'bobpass1', 'rt-bob', 1);

const procs = [spawn('node', ['test/mock-services.mjs'], { env, stdio: 'ignore' })];
await new Promise((r) => setTimeout(r, 400));
const gw = spawn('node', ['dist/auth-gateway.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); procs.push(gw);
let log = ''; gw.stdout.on('data', (d) => { log += d; }); gw.stderr.on('data', (d) => { log += d; });
const done = (code) => { for (const p of procs) p.kill(); store.db.close(); fs.rmSync(T, { recursive: true, force: true }); process.exit(code); };
process.on('uncaughtException', (e) => { console.error(e); console.error(log.slice(-2000)); done(1); });
process.on('unhandledRejection', (e) => { console.error(e); console.error(log.slice(-2000)); done(1); });
for (let i = 0; i < 50; i++) { if (await fetch(`${G}/_gateway/health`).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 200)); }

const req = async (method, p, body, headers = {}) => {
  const r = await fetch(`${G}${p}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null), cookie: r.headers.get('set-cookie') ?? '' };
};
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const HANDHELD = { 'x-aidev-device': 'handheld' };
const lifetime = (token) => { const c = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); return c.exp - c.iat; };
const hoursLeft = (userId) => (store.db.prepare('SELECT MAX(expires) e FROM gateway_sessions WHERE user_id=?').get(userId).e - Date.now()) / 3600_000;

// ---- how long a login lasts ----------------------------------------------------------------------
const alice = store.account('alice'), bob = store.account('bob');
let r = await req('POST', '/api/auth/login', { username: 'alice', password: 'alicepass1' });
assert.equal(lifetime(r.json.token), 8 * 3600, 'a computer: 8 hours');
r = await req('POST', '/api/auth/refresh', undefined, { ...bearer(r.json.token), ...HANDHELD });
assert.equal(lifetime(r.json.token), 30 * 86400, 'a phone signed in before this release gets its 30 days at the next refresh');
assert.ok(hoursLeft(alice.id) > 719, 'the session row follows');
r = await req('POST', '/api/auth/login', { username: 'alice', password: 'alicepass1' }, HANDHELD);
assert.equal(lifetime(r.json.token), 30 * 86400, 'a phone or tablet: 30 days');
assert.match(r.cookie, /Max-Age=2592000/, 'the cookie too');
const aliceToken = r.json.token;
r = await req('POST', '/api/auth/login', { username: 'bob', password: 'bobpass1' });
const bobToken = r.json.token;
console.log('PASS a login lasts 30 days on a phone or tablet, 8 hours elsewhere');

// ---- the software authenticator --------------------------------------------------------------------
const sha = (v) => crypto.createHash('sha256').update(v).digest();
const head = (major, n) => n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
const bytes = (b) => Buffer.concat([head(2, b.length), b]);
const text = (s) => Buffer.concat([head(3, s.length), Buffer.from(s)]);
const UP = 1, UV = 4, AT = 64;
const authData = (rpId, flags, counter, extra = Buffer.alloc(0)) => { const c = Buffer.alloc(4); c.writeUInt32BE(counter); return Buffer.concat([sha(rpId), Buffer.from([flags]), c, extra]); };
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
function device() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(20);
  // COSE key {1:2, 3:-7, -1:1, -2:x, -3:y}
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), bytes(Buffer.from(jwk.x, 'base64url')), Buffer.from([0x22]), bytes(Buffer.from(jwk.y, 'base64url'))]);
  const base = { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {} };
  return {
    id: base.id,
    create(options, { origin = G } = {}) {
      const data = authData(options.rp.id, UP | UV | AT, 0, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]));
      const attestation = Buffer.concat([head(5, 3), text('fmt'), text('none'), text('attStmt'), head(5, 0), text('authData'), bytes(data)]);
      return { ...base, response: { clientDataJSON: clientData('webauthn.create', options.challenge, origin).toString('base64url'), attestationObject: attestation.toString('base64url'), transports: ['internal'] } };
    },
    get(options, { origin = G, flags = UP | UV, key = privateKey } = {}) {
      const data = authData(options.rpId, flags, 0), client = clientData('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([data, sha(client)]), key);
      return { ...base, response: { clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'), signature: signature.toString('base64url') } };
    },
  };
}
const options = async (kind, token) => (await req('POST', `/api/auth/passkey/${kind}/options`, undefined, token ? bearer(token) : {})).json;

// ---- registering -------------------------------------------------------------------------------------
for (const [m, p] of [['GET', ''], ['POST', '/register/options'], ['POST', '/register'], ['DELETE', '/x']]) {
  assert.equal((await req(m, `/api/auth/passkey${p}`, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p} needs a session`);
}
const phone = device();
let o = await options('register', aliceToken);
assert.equal(o.options.authenticatorSelection.userVerification, 'required');
assert.equal((await req('POST', '/api/auth/passkey/register', { state: o.state, response: phone.create(o.options, { origin: 'https://evil.example' }) }, bearer(aliceToken))).status, 400, 'another site’s ceremony is refused');
assert.equal((await req('POST', '/api/auth/passkey/register', { state: o.state, response: phone.create(o.options) }, bearer(bobToken))).status, 400, 'the state belongs to the account that asked for it');
r = await req('POST', '/api/auth/passkey/register', { state: o.state, response: phone.create(o.options), name: 'iPhone' }, bearer(aliceToken));
assert.equal(r.status, 201, JSON.stringify(r.json));
assert.deepEqual(r.json.passkeys.map((k) => k.name), ['iPhone']);
assert.deepEqual((await req('GET', '/api/auth/passkey', undefined, bearer(bobToken))).json.passkeys, [], 'other accounts do not see it');
assert.deepEqual((await options('register', aliceToken)).options.excludeCredentials.map((c) => c.id), [phone.id], 'the same device is not registered twice');
console.log('PASS a signed-in account registers its device');

// ---- signing in --------------------------------------------------------------------------------------
o = await options('login');
assert.equal(o.options.allowCredentials, undefined, 'the options name no credentials');
const login = (state, response, headers) => req('POST', '/api/auth/passkey/login', { state, response }, headers);
assert.equal((await login(o.state, phone.get(o.options, { flags: UP }))).status, 401, 'presence without the fingerprint, face or PIN is refused');
assert.equal((await login(o.state, phone.get(o.options, { origin: 'https://evil.example' }))).status, 401, 'another origin is refused');
assert.equal((await login(o.state, phone.get(o.options, { key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }))).status, 401, 'a wrong key is refused');
assert.equal((await login(aliceToken, phone.get(o.options))).status, 400, 'a session token is not a state');
assert.equal((await req('GET', '/api/auth/user', undefined, bearer(o.state))).status, 401, 'a state is not a session token');
r = await login(o.state, phone.get(o.options), HANDHELD);
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.user.username, 'alice');
assert.equal(lifetime(r.json.token), 30 * 86400);
assert.equal((await req('GET', '/api/auth/user', undefined, bearer(r.json.token))).json.user.username, 'alice', 'the session works');
assert.equal((await login(o.state, phone.get(o.options))).status, 400, 'an answer works once');
o = await options('login');
r = await login(o.state, device().get(o.options));
assert.deepEqual([r.status, r.json.code], [401, 'passkey_unknown'], 'an unregistered device is told so');
console.log('PASS the device signs in without a name or password, once per challenge');

// ---- losing the right to sign in ------------------------------------------------------------------------
const tryLogin = async (d) => { const c = await options('login'); return (await login(c.state, d.get(c.options))).status; };
await req('DELETE', `/api/auth/passkey/${phone.id}`, undefined, bearer(bobToken));
assert.equal(await tryLogin(phone), 200, 'another account cannot remove it');
store.db.prepare('UPDATE accounts SET active=0 WHERE id=?').run(alice.id);
assert.equal(await tryLogin(phone), 401, 'a disabled account cannot sign in');
store.db.prepare('UPDATE accounts SET active=1 WHERE id=?').run(alice.id);
r = await req('DELETE', `/api/auth/passkey/${phone.id}`, undefined, bearer(aliceToken));
assert.deepEqual(r.json.passkeys, []);
assert.equal(await tryLogin(phone), 401, 'a removed device cannot sign in');
const register = async (token, d) => { const c = await options('register', token); assert.equal((await req('POST', '/api/auth/passkey/register', { state: c.state, response: d.create(c.options) }, bearer(token))).status, 201); };
await register(aliceToken, phone);
await store.setPassword(alice.id, '123456', true);
assert.equal(await tryLogin(phone), 401, 'a password reset forgets the devices');
await register(bobToken, phone);
store.remove('bob');
assert.equal(store.db.prepare('SELECT COUNT(*) n FROM passkeys WHERE user_id=?').get(bob.id).n, 0, 'removing an account removes its devices');
console.log('PASS removal, a disabled account and a password reset end it');

console.log('\nall passkey checks passed');
done(0);
