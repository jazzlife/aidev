import type { IncomingMessage, ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { openStore } from './store.js';

/**
 * Sign-in with the device's fingerprint, face or screen lock (WebAuthn passkeys). A signed-in account registers the
 * device it is on; the sign-in screen then needs no name or password. The private key never leaves the device (or its
 * iCloud / Google keychain) — only the public key is stored.
 *
 *   POST /api/auth/passkey/login/options      → { options, state }
 *   POST /api/auth/passkey/login              { state, response } → a session, answered like /api/auth/login
 *   GET  /api/auth/passkey                    the signed-in account's devices
 *   POST /api/auth/passkey/register/options   → { options, state }
 *   POST /api/auth/passkey/register           { state, response, name }
 *   DELETE /api/auth/passkey/:id
 */
type Store = ReturnType<typeof openStore>;
type User = { id: number; username: string; runtime: string };
type PasskeyRow = { id: string; user_id: number; public_key: Buffer; counter: number; transports: string };

const PREFIX = '/api/auth/passkey';
const STATE_SECONDS = 5 * 60;
const MAX_BODY = 16 * 1024;
const MAX_PER_ACCOUNT = 20;

export function createPasskeys(deps: {
  store: Store; secret: string; origin: string;
  json(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
  signIn(req: IncomingMessage, res: ServerResponse, user: User): Promise<unknown>;
}) {
  const { store, secret, origin, json } = deps;
  const rpID = new URL(origin).hostname;

  // The challenge travels to the browser and back in a signed `state`, so an unauthenticated caller cannot fill the
  // memory with challenges. Only completed ones are kept, until they expire, so each works once.
  const used = new Map<string, number>();
  const issueState = (purpose: string, challenge: string) =>
    jwt.sign({ purpose, challenge }, secret, { expiresIn: STATE_SECONDS, issuer: 'aidev-passkey', audience: origin, algorithm: 'HS256' });
  const readState = (purpose: string, state: unknown): string | null => {
    try {
      const claims = jwt.verify(String(state), secret, { algorithms: ['HS256'], issuer: 'aidev-passkey', audience: origin });
      if (typeof claims === 'string' || claims.purpose !== purpose || typeof claims.challenge !== 'string') return null;
      return used.has(claims.challenge) ? null : claims.challenge;
    } catch { return null; }
  };
  /** False when another request finished with the same challenge first. */
  const consume = (challenge: string) => {
    const now = Date.now();
    for (const [key, until] of used) if (until < now) used.delete(key);
    if (used.has(challenge)) return false;
    used.set(challenge, now + STATE_SECONDS * 1000);
    return true;
  };

  async function readBody(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY) throw new Error('Body too large');
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString() || '{}') as { state?: unknown; response?: unknown; name?: unknown };
  }
  const list = (userId: number) => store.db.prepare('SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM passkeys WHERE user_id=? ORDER BY created_at DESC').all(userId);

  async function login(req: IncomingMessage, res: ServerResponse) {
    const data = await readBody(req);
    const challenge = readState('login', data.state);
    if (!challenge) return json(res, 400, { error: '인증 시간이 지났습니다. 다시 시도하세요' });
    const response = data.response as AuthenticationResponseJSON;
    const row = store.db.prepare('SELECT * FROM passkeys WHERE id=?').get(String(response?.id ?? '')) as PasskeyRow | undefined;
    if (!row) return json(res, 401, { error: '등록이 해제된 기기입니다. 비밀번호로 로그인한 뒤 다시 등록하세요', code: 'passkey_unknown' });
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) as AuthenticatorTransportFuture[] },
    }).catch(() => null);
    if (!result?.verified || !consume(challenge)) return json(res, 401, { error: '기기 인증을 확인하지 못했습니다' });
    const user = store.accountById(row.user_id);
    if (!user?.active) return json(res, 401, { error: 'Account disabled' });
    store.db.prepare('UPDATE passkeys SET counter=?, last_used_at=? WHERE id=?').run(result.authenticationInfo.newCounter, Date.now(), row.id);
    return await deps.signIn(req, res, user);
  }

  async function registerOptions(res: ServerResponse, user: User) {
    const known = store.db.prepare('SELECT id, transports FROM passkeys WHERE user_id=?').all(user.id) as Array<{ id: string; transports: string }>;
    if (known.length >= MAX_PER_ACCOUNT) return json(res, 409, { error: `기기는 ${MAX_PER_ACCOUNT}대까지 등록할 수 있습니다. 쓰지 않는 기기를 먼저 지우세요` });
    const options = await generateRegistrationOptions({
      rpName: 'NadoVibe', rpID, userName: user.username, userID: new TextEncoder().encode(`aidev:${user.id}`),
      attestationType: 'none',
      excludeCredentials: known.map((key) => ({ id: key.id, transports: JSON.parse(key.transports) as AuthenticatorTransportFuture[] })),
      // this device's own sensor, and a key it can offer without being told the user name
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
    });
    return json(res, 200, { options, state: issueState(`register:${user.id}`, options.challenge) });
  }

  async function register(req: IncomingMessage, res: ServerResponse, user: User) {
    const data = await readBody(req);
    const challenge = readState(`register:${user.id}`, data.state);
    if (!challenge) return json(res, 400, { error: '인증 시간이 지났습니다. 다시 시도하세요' });
    const result = await verifyRegistrationResponse({
      response: data.response as RegistrationResponseJSON, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified || !consume(challenge)) return json(res, 400, { error: '기기 인증을 확인하지 못했습니다' });
    const { credential } = result.registrationInfo;
    const name = (typeof data.name === 'string' ? data.name.trim().slice(0, 40) : '') || '기기';
    const added = store.db.prepare('INSERT OR IGNORE INTO passkeys(id,user_id,public_key,counter,transports,name,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(credential.id, user.id, Buffer.from(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), name, Date.now());
    if (!added.changes) return json(res, 409, { error: '이미 등록된 기기입니다' });
    console.log(`[auth] ${user.username} registered a passkey (${name})`);
    return json(res, 201, { passkeys: list(user.id) });
  }

  return {
    /** /api/auth/passkey* — false for any other path. `user` is the signed-in account, if there is one. */
    async handle(req: IncomingMessage, res: ServerResponse, url: URL, user: User | null): Promise<boolean> {
      if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
      const route = `${req.method} ${url.pathname.slice(PREFIX.length)}`;
      if (route === 'POST /login/options') {
        // no credential list: the device offers the account it holds, and the answer reveals nothing about accounts
        const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
        json(res, 200, { options, state: issueState('login', options.challenge) });
      } else if (route === 'POST /login') await login(req, res);
      else if (!user) json(res, 401, { error: 'Authentication required' }, { 'x-auth-error': 'invalid-token' });
      else if (route === 'GET ') json(res, 200, { passkeys: list(user.id) });
      else if (route === 'POST /register/options') await registerOptions(res, user);
      else if (route === 'POST /register') await register(req, res, user);
      else if (req.method === 'DELETE') {
        store.db.prepare('DELETE FROM passkeys WHERE id=? AND user_id=?').run(decodeURIComponent(url.pathname.slice(PREFIX.length + 1)), user.id);
        json(res, 200, { passkeys: list(user.id) });
      } else json(res, 404, { error: 'Not found' });
      return true;
    },
  };
}
