import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';
import { openStore } from './store.js';
import { LayaClient } from './laya.js';
import { createAidevApi } from './aidev-api.js';
import { createUiControl } from './ui-control.js';
import { createPush } from './push.js';
import { createRemoteGate } from './remote-gate.js';
import { createDebugHub } from './debug-hub.js';
import { createConsoleHub } from './console-hub.js';
import { createRunnerHub, screenOpts, type RunnerHub } from './runner-hub.js';
import { createPreview } from './preview.js';
import { startTierPolicySchedule } from './tier-policy.js';
import { startBackupSchedule } from './db-backup.js';
import { startScoreSync } from './model-scores.js';
import { seedAgents } from './seed-agents.js';
import { createPlatformShip } from './platform-ship.js';
import { createGithubOauth } from './github-oauth.js';
import { createVoice } from './voice.js';
import { createVoiceLive } from './voice-live.js';
import { createPasskeys } from './passkeys.js';
import { createAdmin, INITIAL_PASSWORD } from './admin.js';
import { allows as apiKeyAllows, isApiKey, rateOk, MAX_BODY_BYTES } from './api-keys.js';
import { createAiAnalyze, isAiAnalyzePath } from './ai-analyze.js';

const port = Number(process.env.PORT ?? 8080);
// The release this process was started from; differs from /srv/app/current/RELEASE until restarted.
const gatewayRelease = (() => { try { return fs.readFileSync(new URL('../../../RELEASE', import.meta.url), 'utf8').trim(); } catch { return 'unknown'; } })();
const origin = new URL(process.env.PUBLIC_ORIGIN ?? 'https://dev.nado.work').origin;
const secret = readSecret(process.env.JWT_SECRET_FILE ?? '/run/secrets/gateway-jwt');
// F-18: the same gateway at an address that skips the CDN (docs/aidev/CONNECTIVITY.md) — e.g. https://rt.nado.work:8443.
// Runners are moved there (runner.realtime) and remote screens open there, each falling back to PUBLIC_ORIGIN.
const realtimeOrigin = process.env.REALTIME_ORIGIN ? new URL(process.env.REALTIME_ORIGIN).origin : null;
const managerToken = readSecret(process.env.RUNTIME_MANAGER_TOKEN_FILE ?? '/run/secrets/runtime-token');
const managerUrl = process.env.RUNTIME_MANAGER_URL ?? 'http://runtime-manager:8090';
const layaUrl = process.env.LAYA_URL ?? 'http://laya:8095';
const store = openStore(process.env.DATABASE_PATH ?? '/data/auth.db');
{ const added = store.seedAgents(seedAgents); if (added) console.log(`[gateway] seeded ${added} agents`); }
{ // routing examples for the lexical prior (control/gateway/data/agent-examples.jsonl in a release)
  try {
    const file = process.env.AIDEV_EXAMPLES_FILE ?? new URL('../data/agent-examples.jsonl', import.meta.url).pathname;
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { agent: string; text: string; lang?: string; task_kind?: string | null });
    const added = store.seedExamples(rows); if (added) console.log(`[gateway] seeded ${added} routing examples (${store.exampleCount()} total)`);
  } catch (error) { console.warn('[gateway] routing examples not loaded:', error instanceof Error ? error.message : error); }
}
const laya = new LayaClient(layaUrl);
const cookieName = '__Host-aidev-session';
// A login lasts this long after the app was last open: the apps refresh at half of it while open and on coming back
// (AuthContext), and each refresh starts it over. A phone or tablet — a personal device behind its own lock, and an app
// that is left for hours at a time — keeps its login 30 days; the client says so (`x-aidev-device: handheld`,
// src/shared/api.ts), because an iPad's user agent is a Mac's.
const DESKTOP_TTL = 8 * 3600;
const HANDHELD_TTL = 30 * 86400;
const sessionTtl = (req: IncomingMessage) => req.headers['x-aidev-device'] === 'handheld' ? HANDHELD_TTL : DESKTOP_TTL;
const inflight = new Map<string, Promise<{ target: string; token: string }>>();
const readyCache = new Map<string, { value: { target: string; token: string }; expires: number }>();
const limits = new Map<string, { count: number; until: number }>();
const dummyHash = `dummy:${'0'.repeat(128)}`;

type Session = NonNullable<ReturnType<typeof authenticate>>;
function readSecret(file: string) {
  const value = fs.readFileSync(file, 'utf8').trim();
  if (value.length < 32) throw new Error(`Secret too short: ${file}`);
  return value;
}
function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
function authenticate(req: IncomingMessage) {
  const url = new URL(req.url ?? '/', origin);
  const cookie = (req.headers.cookie ?? '').split(';').map((value) => value.trim()).find((value) => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
  const token = bearer ?? url.searchParams.get('token') ?? cookie;
  if (!token) return null;
  try {
    const claims = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'aidev', audience: origin });
    if (typeof claims === 'string' || typeof claims.sid !== 'string') return null;
    const user = store.session(claims.sid);
    return user ? { user, token, sid: claims.sid } : null;
  } catch { return null; }
}
function setCookie(token: string, age: number) {
  return `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 4096) throw new Error('Body exceeds 4KB');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as { username?: unknown; password?: unknown; newPassword?: unknown };
}
async function managerRequest(runtimeName: string, operation: 'provision' | 'start' | 'delete') {
  if (!/^[a-z0-9_.-]{3,64}$/.test(runtimeName)) throw new Error('Invalid runtime');
  const response = await fetch(`${managerUrl}/v1/runtimes/${runtimeName}/${operation}`, {
    method: 'POST', headers: { 'x-runtime-token': managerToken }, signal: AbortSignal.timeout(125_000),
  });
  if (!response.ok) throw new Error(`Runtime ${operation} failed`);
  return await response.json() as { target?: string; token?: string };
}
function ready(runtimeName: string) {
  const cached = readyCache.get(runtimeName);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
  const prior = inflight.get(runtimeName); if (prior) return prior;
  const pending = (async () => {
    const result = await managerRequest(runtimeName, 'start');
    if (typeof result.target !== 'string' || typeof result.token !== 'string') throw new Error('Invalid runtime response');
    const check = await fetch(`${result.target}/api/auth/user`, { headers: { authorization: `Bearer ${result.token}` }, signal: AbortSignal.timeout(5000) });
    if (!check.ok) throw new Error('Runtime identity health check failed');
    const identity = await check.json() as { user?: { id?: number; username?: string } };
    if (identity.user?.id !== 1 || identity.user.username !== runtimeName) throw new Error('Unexpected runtime identity');
    const value = { target: result.target, token: result.token };
    readyCache.set(runtimeName, { value, expires: Date.now() + 30_000 }); return value;
  })().finally(() => inflight.delete(runtimeName));
  inflight.set(runtimeName, pending); return pending;
}

const runtimeAuthCache = new Map<string, { session: Session; expires: number }>();
async function authenticateRuntime(req: IncomingMessage): Promise<Session | null> {
  const runtimeName = String(req.headers['x-aidev-runtime'] ?? '');
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!/^[a-z0-9_.-]{3,64}$/.test(runtimeName) || !bearer) return null;
  const cacheKey = crypto.createHash('sha256').update(`${runtimeName}:${bearer}`).digest('hex');
  const hit = runtimeAuthCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.session;
  try {
    const r = await fetch(`${managerUrl}/v1/runtimes/${runtimeName}/verify`, { method: 'POST', headers: { 'x-runtime-token': managerToken, 'content-type': 'application/json' }, body: JSON.stringify({ token: bearer }), signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
  } catch { return null; }
  const user = store.accountByRuntime(runtimeName);
  if (!user || !user.active) return null;
  const session = { user, token: bearer, sid: `runtime:${runtimeName}` } as Session;
  if (runtimeAuthCache.size > 500) runtimeAuthCache.clear();
  runtimeAuthCache.set(cacheKey, { session, expires: Date.now() + 4 * 60_000 });
  return session;
}

function upstreamPath(req: IncomingMessage, target: string, token: string) {
  // Never resolve an attacker-supplied //host or absolute URL against the target.
  const input = new URL(req.url ?? '/', origin);
  const url = new URL(target);
  url.pathname = input.pathname;
  url.search = input.search;
  if (url.searchParams.has('token')) url.searchParams.set('token', token);
  return url;
}
async function proxyHttp(req: IncomingMessage, res: ServerResponse, session: Session, authorized = true) {
  const runtime = await ready(session.user.runtime);
  if (session.sid && !store.session(session.sid)) return json(res, 401, { error: 'Session expired' });
  const url = upstreamPath(req, runtime.target, authorized ? runtime.token : '');
  const headers = { ...req.headers };
  for (const key of Object.keys(headers)) if (/^(cookie|authorization|connection|proxy-|x-forwarded-|x-real-ip|x-admin-|x-runtime-)/.test(key)) delete headers[key];
  headers.host = url.host;
  if (authorized) headers.authorization = `Bearer ${runtime.token}`;
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-host'] = new URL(origin).host;
  const upstream = http.request(url, { method: req.method, headers }, (response) => {
    const out = { ...response.headers };
    // A downstream refresh token is valid only inside one container, never at the gateway.
    delete out['x-refreshed-token'];
    delete out['set-cookie'];
    delete out['access-control-allow-origin'];
    out['cache-control'] = 'no-store';
    // Cloudflare replaces 502/504 bodies with its own page: pass them on as 503 so the runtime's message survives
    res.writeHead(response.statusCode === 502 || response.statusCode === 504 ? 503 : response.statusCode ?? 503, out);
    response.pipe(res);
  });
  upstream.setTimeout(3600_000, () => upstream.destroy(new Error('Upstream timeout')));
  upstream.on('error', () => json(res, 503, { error: 'Runtime unavailable' }));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}
// /api/aidev/* is answered by the gateway itself (routing, catalog, runs …); the runtime is only
// consulted for provider auth status. See aidev-api.ts.
// Web push for the mobile PWA + Claude login reminders (VAPID subject = the public origin).
const push = createPush(store, origin.startsWith('https:') ? origin : 'mailto:aidev@localhost');   // web-push requires https: or mailto:
push.startReminders();
// Remote PC runners (stage F): outbound WebSockets from `aidev-runner` on users' machines.
// Command output logs (remote_runs) live next to the database unless REMOTE_LOG_DIR says otherwise.
const remoteLogDir = process.env.REMOTE_LOG_DIR ?? path.join(path.dirname(process.env.DATABASE_PATH ?? '/data/auth.db'), 'remote-logs');
const runners: RunnerHub = createRunnerHub(store, new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 }), { logDir: remoteLogDir, realtimeOrigin });
runners.resetStatuses();
// Agents' remote commands pass the gate (risk, policy, approvals); remote test results feed the chat run's outcome.
const gate = createRemoteGate({ store, laya, runners, push });
runners.onFinish((stream, userId) => gate.onFinished(stream, userId, stream.runId));
// Dev-server previews on the user's PCs (F-06): /p/<cap>/… over runner tunnels.
const preview = createPreview({ store, runners, secret });
// Remote debugging (F-09): the gateway speaks DAP to adapters the runner starts on the PC.
const debug = createDebugHub({ store, runners });
const consoles = createConsoleHub({ runners });
// C-06: open chat connections (/ws) per user — while an app is open its news is on screen, so no push
const openChats = new Map<number, number>();
// OPS-02: ships run in runtime-manager; the gateway relays them and tells the requester by push
const ship = createPlatformShip({
  managerUrl, managerToken, push,
  userIdByName: (username) => (store.db.prepare('SELECT id FROM accounts WHERE username = ? AND active = 1').get(username) as { id: number } | undefined)?.id ?? null,
});
ship.startWatcher();
const githubOauth = createGithubOauth({
  store, publicOrigin: origin,
  runtimeOf: (userId) => { const a = store.accountById(userId); return a && a.active ? a.runtime : null; },
  async runtimeFetch(runtimeName, path, init) {
    const runtime = await ready(runtimeName);
    return fetch(`${runtime.target}${path}`, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), authorization: `Bearer ${runtime.token}` }, signal: AbortSignal.timeout(20_000) });
  },
});
// Dictation and read-aloud with the gateway's OpenAI key, for the accounts app_kv `voice.access` lets in (voice.ts).
const voice = createVoice({ store, isAdmin: (userId) => store.accountEngines(userId).role === 'admin', live: createVoiceLive({ db: store.db, kvGet: (key) => store.kvGet(key) }) });
/**
 * fetch (undici) gives up on a response whose headers take longer than 300 s — whatever the abort signal allows —
 * with a bare "fetch failed". The runtime answers a verification (up to 12 min) or an agent design (up to 10 min)
 * only once it is done, so those calls go through node:http, bounded by their own timeout alone.
 */
function runtimeRequest(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  if (timeoutMs < 290_000) return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: init.method ?? 'GET', headers: init.headers as Record<string, string>, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode ?? 502 })));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(typeof init.body === 'string' ? init.body : undefined);
  });
}
const aidev = createAidevApi({
  runners, gate, preview, debug, console: consoles, publicOrigin: origin, ui: createUiControl(), ship, githubOauth,
  isOnline: (userId) => (openChats.get(userId) ?? 0) > 0,
  store, laya, json, push,
  async runtimeFetch(session, path, init, timeoutMs = 10_000) {
    const runtime = await ready(session.user.runtime);
    return runtimeRequest(`${runtime.target}${path}`, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), authorization: `Bearer ${runtime.token}` } }, timeoutMs);
  },
});
aidev.knowledgeRefresher.startSchedule();
// provider policy: Artificial Analysis scores of the (model, effort) combinations, once a day once a key is stored
startScoreSync(store);
// /ai/v1: the AI analysis contract v1 — authenticate the NadoVibe account and forward to its runtime (ai-analyze.ts)
const aiAnalyze = createAiAnalyze({
  kvGet: (key) => store.kvGet(key),
  useApiKey: (token) => store.useApiKey(token),
  authenticate,
  ready,
});
// /admin: user administration with its own sign-in (admin.ts)
const admin = createAdmin({ store, secret, origin, json, provision: (runtime) => managerRequest(runtime, 'provision'), removeRuntime: (runtime) => managerRequest(runtime, 'delete') });
/** A signed-in session for `user`: the token in the body and the host-only cookie. */
async function signIn(req: IncomingMessage, res: ServerResponse, user: { id: number; username: string; runtime: string }) {
  await ready(user.runtime);
  if (!store.account(user.username)?.active) return json(res, 401, { error: 'Account disabled' });
  const ttl = sessionTtl(req);
  const sid = store.issue(user.id, Date.now() + ttl * 1000);
  const token = jwt.sign({ sid, userId: user.id, username: user.username }, secret, { expiresIn: ttl, issuer: 'aidev', audience: origin, algorithm: 'HS256' });
  return json(res, 200, { success: true, user: { id: user.id, username: user.username }, token }, { 'set-cookie': setCookie(token, ttl) });
}
// /api/auth/passkey*: sign-in with the device's fingerprint or face (passkeys.ts)
const passkeys = createPasskeys({ store, secret, origin, json, signIn });
startTierPolicySchedule(store);
startBackupSchedule(store);   // B-17: daily DB backup, 7 days kept
// The SPA is served by the gateway for every user, signed in or not, from STATIC_ROOT.
// STATIC_ROOT is a shared volume whose `current` entry is swapped atomically by the
// release tooling, so a frontend release never rebuilds or restarts any container.
// Only /api, /health and the WebSocket endpoints reach a user's CloudCLI runtime.
const staticRoot = process.env.STATIC_ROOT ?? '/srv/app/current/dist';
const releaseFile = process.env.AIDEV_RELEASE_FILE ?? '/srv/app/current/RELEASE';
const staticMime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
// Two independent SPAs (IMPLEMENTATION-PLAN §3.11): the workbench at / (dist) and the mobile app at
// /m/ (dist-mobile). A phone landing on the root is redirected to /m/<same path> unless the
// `aidev_ui` cookie pins a choice; `?ui=mobile|workbench` sets that cookie from either app.
const mobileStaticRoot = process.env.MOBILE_STATIC_ROOT ?? path.join(path.dirname(staticRoot), 'dist-mobile');
const uiCookie = 'aidev_ui';
function readCookie(req: IncomingMessage, name: string) {
  return (req.headers.cookie ?? '').split(';').map((value) => value.trim()).find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
}
function isPhone(req: IncomingMessage) {
  const hint = req.headers['sec-ch-ua-mobile'];
  if (typeof hint === 'string') return hint.trim() === '?1';
  const ua = String(req.headers['user-agent'] ?? '');
  return /iPhone|iPod|Android.+Mobile|Windows Phone|Mobile Safari/i.test(ua) && !/iPad|Tablet/i.test(ua);
}
function uiRedirect(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (!['GET', 'HEAD'].includes(req.method ?? '')) return false;
  const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
  const inMobile = url.pathname === '/m' || url.pathname.startsWith('/m/');
  const forced = url.searchParams.get('ui');
  if (forced === 'mobile' || forced === 'workbench') {
    url.searchParams.delete('ui');
    const target = forced === 'mobile' ? (inMobile ? url.pathname : `/m${url.pathname === '/' ? '' : url.pathname}`) : (inMobile ? url.pathname.slice(2) || '/' : url.pathname);
    res.writeHead(302, { location: `${target}${url.search}`, 'set-cookie': `${uiCookie}=${forced}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`, 'cache-control': 'no-store' });
    res.end(); return true;
  }
  if (!wantsHtml || inMobile || url.pathname.startsWith('/assets/') || url.pathname.includes('.')) return false;
  const pinned = readCookie(req, uiCookie);
  if (pinned === 'workbench') return false;
  if (pinned === 'mobile' || (pinned === null && isPhone(req))) {
    res.writeHead(302, { location: `/m${url.pathname === '/' ? '' : url.pathname}${url.search}`, vary: 'User-Agent, Sec-CH-UA-Mobile, Cookie', 'cache-control': 'no-store' });
    res.end(); return true;
  }
  return false;
}
async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  if (!['GET', 'HEAD'].includes(req.method ?? '')) return json(res, 405, { error: 'Method not allowed' });
  const url = new URL(req.url ?? '/', origin);
  if (uiRedirect(req, res, url)) return;
  const mobile = url.pathname === '/m' || url.pathname.startsWith('/m/');
  // Resolve the release symlink per request so a swap takes effect immediately.
  const root = await fs.promises.realpath(mobile ? mobileStaticRoot : staticRoot).catch(() => null);
  if (!root) return json(res, 503, { error: 'Frontend release missing' });
  const pathname = decodeURIComponent(mobile ? (url.pathname.slice(2) || '/') : url.pathname);
  const file = path.resolve(root, `.${pathname}`);
  if (!file.startsWith(`${root}/`) && file !== root) return json(res, 404, { error: 'Not found' });
  let stat = await fs.promises.stat(file).catch(() => null);
  let target = stat?.isFile() ? file : null;
  const isAsset = pathname.startsWith('/assets/');
  // A tab loaded on release A may lazy-load /assets/<hash>.js after `current` moved to B.
  // Hashed asset names are unique, so serving the file from a retained older release is
  // safe and keeps every open tab working through a frontend release without a reload.
  if (!target && isAsset) target = await findAssetInOtherReleases(root, pathname, mobile ? 'dist-mobile' : 'dist');
  if (!target) target = path.join(root, 'index.html');
  const content = await fs.promises.readFile(target).catch(() => null);
  if (!content) return json(res, 503, { error: 'Frontend release missing' });
  res.writeHead(200, {
    'content-type': staticMime[path.extname(target)] ?? 'application/octet-stream',
    // Vite emits content-hashed files under /assets; everything else must revalidate.
    'cache-control': isAsset && target !== path.join(root, 'index.html') ? 'public, max-age=31536000, immutable' : 'no-store',
    'x-content-type-options': 'nosniff',
    ...(target.endsWith('sw.js') ? { 'service-worker-allowed': mobile ? '/m/' : '/' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : content);
}
/** Directory of the active release's runner binaries (release/control/runner, next to dist). */
function runnerDir() { return process.env.RUNNER_DIST_DIR ?? path.join(path.dirname(staticRoot), 'control', 'runner'); }
/** Debug adapters the platform builds itself (aidev-clrdbg, netcoredbg for Apple Silicon): manifest.json + archives.
 *  Built by deploy/aidev/clrdbg/build.sh into runner/dist/adapters; the runner checks each archive's SHA-256 from
 *  the manifest (runner dap_adapters.rs ensure_from_gateway). */
function adaptersDir() { return process.env.RUNNER_ADAPTERS_DIR ?? path.join(runnerDir(), 'adapters'); }   // runner/dist/adapters in the release
async function runnerFiles() {
  const dir = await fs.promises.realpath(runnerDir()).catch(() => null);
  if (!dir) return [];
  const names = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith('aidev-runner-')).sort();
  const sums = await fs.promises.readFile(path.join(dir, 'SHA256SUMS'), 'utf8').catch(() => '');
  return Promise.all(names.map(async (name) => {
    // aidev-runner-<ver>-<platform>[.exe] — the Android app is aidev-runner-<ver>-android.apk (platform `android`)
    const m = name.match(/^aidev-runner-([0-9.]+)-(.+?)(\.exe|\.apk)?$/);
    const sha256 = sums.split('\n').find((l) => l.trim().endsWith(` ${name}`) || l.trim().endsWith(`*${name}`))?.split(/\s+/)[0] ?? null;
    return { name, version: m?.[1] ?? null, platform: m?.[2] ?? null, size: (await fs.promises.stat(path.join(dir, name))).size, sha256 };
  }));
}
/**
 * Runner versions for `aidev-runner update` and the status icon's 업데이트 (2026-10-02): the one this release ships (served
 * here) and the earlier GitHub releases of the runner (public repository; RUNNER_RELEASES_REPO), newest first — never
 * one newer than the shipped one (the platform has not taken it yet). `platform` lists the PC's file names in order
 * of preference ("mac-arm64,mac-universal"); each version gives that file's URL and SHA-256.
 */
const RUNNER_REPO = process.env.RUNNER_RELEASES_REPO ?? 'jazzlife/aidev';
type GhAsset = { name: string; size: number; digest?: string | null; browser_download_url: string };
type GhRelease = { tag_name: string; draft: boolean; prerelease: boolean; published_at: string | null; assets: GhAsset[] };
let ghReleases: { at: number; list: GhRelease[] } | null = null;
const ghSums = new Map<string, string>();
const ghHeaders = () => ({ accept: 'application/vnd.github+json', 'user-agent': 'nadovibe-gateway', ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) });
async function runnerReleases(): Promise<GhRelease[]> {
  if (ghReleases && Date.now() - ghReleases.at < 10 * 60_000) return ghReleases.list;
  try {
    const r = await fetch(`https://api.github.com/repos/${RUNNER_REPO}/releases?per_page=40`, { headers: ghHeaders(), signal: AbortSignal.timeout(8000) });
    const list = r.ok ? await r.json() as GhRelease[] : null;
    if (!Array.isArray(list)) throw new Error(`GitHub ${r.status}`);
    ghReleases = { at: Date.now(), list };
  } catch {
    ghReleases = { at: Date.now() - 9 * 60_000, list: ghReleases?.list ?? [] };   // try again in a minute
  }
  return ghReleases.list;
}
/** An asset's SHA-256: GitHub's digest, else the release's SHA256SUMS. */
async function releaseSha(rel: GhRelease, asset: GhAsset) {
  if (asset.digest?.startsWith('sha256:')) return asset.digest.slice(7);
  let sums = ghSums.get(rel.tag_name);
  if (sums === undefined) {
    const file = rel.assets.find((a) => a.name === 'SHA256SUMS');
    sums = file ? await fetch(file.browser_download_url, { headers: { 'user-agent': 'nadovibe-gateway' }, signal: AbortSignal.timeout(8000) }).then((r) => r.ok ? r.text() : '').catch(() => '') : '';
    if (sums) ghSums.set(rel.tag_name, sums);
  }
  return sums.split('\n').map((l) => l.trim().split(/\s+\*?/)).find(([, n]) => n === asset.name)?.[0] ?? null;
}
const semver = (v: string) => v.split('.').map(Number);
const cmpVersion = (a: string, b: string) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };
async function runnerVersions(platformParam: string) {
  const prefs = platformParam.split(',').filter((p) => /^[a-z0-9-]{3,24}$/.test(p)).slice(0, 4);
  const files = await runnerFiles();
  const latest = files.map((f) => f.version).filter((v): v is string => Boolean(v)).sort(cmpVersion).at(-1) ?? null;
  const out = new Map<string, { version: string; url: string; sha256: string; size: number; date: string | null }>();
  const here = prefs.map((p) => files.find((f) => f.platform === p && f.sha256 && f.version)).find(Boolean);
  if (here) out.set(here.version!, { version: here.version!, url: `/_runner/download/${here.name}`, sha256: here.sha256!, size: here.size, date: null });
  for (const rel of await runnerReleases()) {
    const v = rel.tag_name.match(/^runner-v(\d+\.\d+\.\d+)$/)?.[1];
    if (!v || rel.draft || rel.prerelease || (latest && cmpVersion(v, latest) > 0)) continue;
    const known = out.get(v);
    if (known) { known.date ??= rel.published_at; continue; }
    const asset = prefs.map((p) => rel.assets.find((a) => a.name === `aidev-runner-${v}-${p}` || a.name === `aidev-runner-${v}-${p}.exe` || a.name === `aidev-runner-${v}-${p}.apk`)).find(Boolean);
    const sha256 = asset ? await releaseSha(rel, asset) : null;
    if (asset && sha256) out.set(v, { version: v, url: asset.browser_download_url, sha256, size: asset.size, date: rel.published_at });
  }
  return { latest, versions: [...out.values()].sort((a, b) => cmpVersion(b.version, a.version)).slice(0, 12) };
}
const assetFallback = new Map<string, string | null>();
async function findAssetInOtherReleases(currentRoot: string, pathname: string, distDir = 'dist') {
  const key = `${distDir}:${pathname}`;
  const hit = assetFallback.get(key);
  if (hit !== undefined) return hit && await fs.promises.stat(hit).then((s) => s.isFile()).catch(() => false) ? hit : null;
  const releases = path.resolve(currentRoot, '..', '..'); // /srv/app/releases/<sha>/dist -> /srv/app/releases
  let found: string | null = null;
  for (const entry of await fs.promises.readdir(releases).catch(() => [] as string[])) {
    const candidate = path.resolve(releases, entry, distDir, `.${pathname}`);
    if (!candidate.startsWith(`${path.resolve(releases, entry, distDir)}/`)) continue;
    if (await fs.promises.stat(candidate).then((s) => s.isFile()).catch(() => false)) { found = candidate; break; }
  }
  if (assetFallback.size > 2000) assetFallback.clear();
  assetFallback.set(key, found);
  return found;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { error: 'Invalid request path' });
    const url = new URL(req.url, origin);
    if (url.pathname === '/_gateway/health' && req.method === 'GET') return json(res, 200, { status: 'ok' });
    // GitHub OAuth comes back here from github.com (no session cookie on that cross-site return: the state names the user)
    if (url.pathname === '/_gateway/github/callback' && req.method === 'GET') {
      const location = await githubOauth.callback(url.searchParams.get('code'), url.searchParams.get('state'), url.searchParams.get('error'));
      res.writeHead(302, { location, 'cache-control': 'no-store' });
      return res.end();
    }
    // Runner binaries shipped with the release (control/runner): list + download, no session needed.
    if (url.pathname === '/_runner/download' && req.method === 'GET') return json(res, 200, { files: await runnerFiles() });
    if (url.pathname === '/_runner/versions' && req.method === 'GET') return json(res, 200, await runnerVersions(url.searchParams.get('platform') ?? ''));
    const dl = url.pathname.match(/^\/_runner\/download\/(aidev-runner-[0-9A-Za-z._-]+|SHA256SUMS)$/);
    if (dl && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = path.join(runnerDir(), dl[1]);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat?.isFile()) return json(res, 404, { error: 'Not found' });
      const apk = dl[1].endsWith('.apk');   // the Android app: its type lets the phone's browser offer to install it
      res.writeHead(200, { 'content-type': dl[1] === 'SHA256SUMS' ? 'text/plain; charset=utf-8' : apk ? 'application/vnd.android.package-archive' : 'application/octet-stream', 'content-length': String(stat.size), 'content-disposition': `attachment; filename="${dl[1].endsWith('.exe') ? 'aidev-runner.exe' : apk ? dl[1] : dl[1] === 'SHA256SUMS' ? 'SHA256SUMS' : 'aidev-runner'}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    // per-OS install scripts and the runner's source (to build it on a PC the release has no binary for)
    const rs = url.pathname.match(/^\/_runner\/(scripts\/(?:install|build)-(?:linux|macos)\.sh|scripts\/(?:install|build)-windows\.ps1|source\/aidev-runner-src\.tar\.gz)$/);
    if (rs && (req.method === 'GET' || req.method === 'HEAD')) {
      const base = await fs.promises.realpath(runnerDir()).catch(() => null);
      const file = base ? path.join(base, rs[1]) : null;
      const stat = file ? await fs.promises.stat(file).catch(() => null) : null;
      if (!stat?.isFile()) return json(res, 404, { error: 'Not found' });
      if (rs[1].endsWith('.ps1')) {
        // the .ps1 files carry a UTF-8 BOM (Windows PowerShell 5.1 reads BOM-less files as the ANSI code page);
        // fetched with irm and run as a scriptblock, a BOM would be part of the first token — served without it
        let text = await fs.promises.readFile(file!, 'utf8');
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        const buf = Buffer.from(text, 'utf8');
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(buf.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(req.method === 'HEAD' ? undefined : buf);
      }
      const type = rs[1].endsWith('.gz') ? 'application/gzip' : 'text/plain; charset=utf-8';
      res.writeHead(200, { 'content-type': type, 'content-length': String(stat.size), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file!).pipe(res);
    }
    const ad = url.pathname.match(/^\/_runner\/adapters\/(manifest\.json|[A-Za-z0-9][A-Za-z0-9._-]*\.(?:zip|tar\.gz|tar\.xz))$/);
    if (ad && (req.method === 'GET' || req.method === 'HEAD')) {
      const base = await fs.promises.realpath(adaptersDir()).catch(() => null);
      const file = base ? path.join(base, ad[1]) : null;
      const stat = file ? await fs.promises.stat(file).catch(() => null) : null;
      if (!stat?.isFile()) return ad[1] === 'manifest.json' ? json(res, 200, {}) : json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'content-type': ad[1].endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': String(stat.size), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file!).pipe(res);
    }
    // Previews carry their own capability in the path (no session, sandboxed, see preview.ts).
    if (await preview.http(req, res, url)) return;
    // Runner pairing: the one-time code is the credential (no session; runners send no Origin).
    if (url.pathname === '/_runner/pair' && req.method === 'POST') {
      if (req.headers.origin) return json(res, 403, { error: 'Origin rejected' });
      const ip = String(req.headers['x-real-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',')[0] ?? '').trim() || req.socket.remoteAddress || 'unknown';
      try { return json(res, 200, runners.pair(await body(req), ip)); }
      catch (error) { return json(res, (error as { status?: number }).status ?? 400, { error: error instanceof Error ? error.message : 'pairing failed' }); }
    }
    if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'Origin rejected' });
    // a server-to-server API with its own envelope and credentials (an analyze key); nothing below sees these paths
    if (isAiAnalyzePath(url.pathname)) return await aiAnalyze.handle(req, res, url);
    if (await admin.handle(req, res, url)) return;
    if (url.pathname === '/api/auth/status') return json(res, 200, { needsSetup: false, isAuthenticated: Boolean(authenticate(req)) });
    if (url.pathname === '/api/auth/register') return json(res, 403, { error: 'Contact the administrator to create an account' });
    // sign-in, and the password change a new or reset account must make first (the same limits on both)
    if ((url.pathname === '/api/auth/login' || url.pathname === '/api/auth/change-password') && req.method === 'POST') {
      const data = await body(req);
      const username = typeof data.username === 'string' ? data.username.trim().toLowerCase() : '';
      const password = typeof data.password === 'string' ? data.password : '';
      const key = username.slice(0, 64);
      const now = Date.now();
      for (const [key, value] of limits) if (value.until < now) limits.delete(key);
      const entry = limits.get(key) ?? { count: 0, until: now + 15 * 60_000 };
      // Bound aggregate hashing work as well as per-account attempts.
      const global = limits.get(':global') ?? { count: 0, until: now + 60_000 };
      if (++entry.count > 10 || ++global.count > 60) return json(res, 429, { error: 'Too many attempts. Try again later.' }, { 'retry-after': '60' });
      limits.set(key, entry); limits.set(':global', global);
      const user = store.account(username);
      const valid = password.length <= 256 && await store.check(password, user?.password_hash ?? dummyHash);
      if (!user?.active || !valid) return json(res, 401, { error: 'Invalid username or password' });
      if (url.pathname === '/api/auth/change-password') {
        const next = typeof data.newPassword === 'string' ? data.newPassword : '';
        if (next.length < 4 || next.length > 256) return json(res, 400, { error: '새 비밀번호는 4자 이상이어야 합니다' });
        if (next === password || next === INITIAL_PASSWORD) return json(res, 400, { error: '지금 비밀번호와 다른 비밀번호를 정하세요' });
        await store.setPassword(user.id, next, false);
        limits.delete(key);
        console.log(`[auth] ${user.username} changed the password`);
        return await signIn(req, res, user);
      }
      // a new or reset account (/admin) chooses its own password before it gets a session
      if (user.must_change_password) return json(res, 403, { error: '처음 로그인하거나 비밀번호가 초기화된 계정입니다 — 새 비밀번호를 정하세요', code: 'password_change_required' });
      limits.delete(key);
      return await signIn(req, res, user);
    }
    // Scoped API keys (api-keys.ts): the long-lived credential for a program that only needs Laya
    // decisions — a game, a tool, a device — where an 8-hour session cannot work. Resolved here and
    // nowhere else, so a key never becomes a Session: the runtime proxy, the chat sockets and the
    // rest of /api stay out of its reach. Header only — a key in a URL would end up in logs.
    const presented = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
    if (presented && isApiKey(presented)) {
      const key = store.useApiKey(presented);
      if (!key) return json(res, 401, { error: 'Invalid, revoked or expired API key' }, { 'x-auth-error': 'invalid-key' });
      if (!apiKeyAllows(key.scope, req.method ?? 'GET', url.pathname)) {
        return json(res, 403, { error: `This API key is scoped to "${key.scope}": ${req.method} ${url.pathname} is not allowed` });
      }
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return json(res, 413, { error: 'Body too large for an API key request' });
      if (!rateOk(key.keyId)) return json(res, 429, { error: 'API key rate limit exceeded' }, { 'retry-after': '60' });
      if (await aidev.handle(req, res, url, { user: key.user, sid: `key:${key.keyId}` })) return;
      return json(res, 404, { error: 'Not found' });
    }
    const session = authenticate(req);
    if (await passkeys.handle(req, res, url, session?.user ?? null)) return;
    if (url.pathname.startsWith('/api/auth/')) {
      if (!session) return json(res, 401, { error: 'Session expired' }, { 'x-auth-error': 'invalid-token' });
      if (url.pathname === '/api/auth/user' && req.method === 'GET') return json(res, 200, { user: { id: session.user.id, username: session.user.username } });
      if (url.pathname === '/api/auth/refresh' && req.method === 'POST') {
        // sliding expiry: a fresh token, session row and cookie, each good for this device's full time from now
        const ttl = sessionTtl(req);
        store.extend(session.sid, Date.now() + ttl * 1000);
        const token = jwt.sign({ sid: session.sid, userId: session.user.id, username: session.user.username }, secret, { expiresIn: ttl, issuer: 'aidev', audience: origin, algorithm: 'HS256' });
        return json(res, 200, { token }, { 'set-cookie': setCookie(token, ttl) });
      }
      if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
        store.revoke(session.sid);
        return json(res, 200, { success: true }, { 'set-cookie': setCookie('', 0) });
      }
      return json(res, 404, { error: 'Not found' });
    }
    // the CDN-free address for this page's remote screens, with a short ticket (the session cookie is host-only)
    if (url.pathname === '/api/aidev/realtime' && req.method === 'GET') {
      if (!session) return json(res, 401, { error: 'Authentication required' }, { 'x-auth-error': 'invalid-token' });
      const ticket = realtimeOrigin ? jwt.sign({ sid: session.sid, userId: session.user.id, username: session.user.username }, secret, { expiresIn: 120, issuer: 'aidev', audience: origin, algorithm: 'HS256' }) : null;
      return json(res, 200, { origin: realtimeOrigin, ticket });
    }
    if (session && await voice.handle(req, res, url, session)) return;
    if (await aidev.handle(req, res, url, session)) return;
    // Runtime → gateway calls (aidev-tools MCP inside a user's CloudCLI container). The runtime signs a
    // JWT with its own key; the runtime-manager verifies it; the account is derived from the runtime name.
    if (url.pathname.startsWith('/internal/aidev/')) {
      const runtimeSession = await authenticateRuntime(req);
      if (!runtimeSession) return json(res, 401, { error: 'Runtime authentication failed' });
      const rewritten = new URL(url); rewritten.pathname = url.pathname.replace('/internal/aidev/', '/api/aidev/');
      if (await aidev.handle(req, res, rewritten, runtimeSession)) return;
      return json(res, 404, { error: 'Not found' });
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/health') {
      if (!session) return json(res, 401, { error: 'Authentication required' }, { 'x-auth-error': 'invalid-token' });
      return await proxyHttp(req, res, session);
    }
    if (url.pathname === '/_gateway/release' && req.method === 'GET') {
      const release = await fs.promises.readFile(releaseFile, 'utf8').then((v) => v.trim()).catch(() => 'unknown');
      return json(res, 200, { release, gateway: gatewayRelease });
    }
    return await serveStatic(req, res);
  } catch (error) {
    console.error('[gateway]', error instanceof Error ? error.message : 'Request failed');
    json(res, 503, { error: 'Environment unavailable. Please retry shortly.' });
  }
});

const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
server.on('upgrade', async (req, socket, head) => {
  let upstream: WebSocket | undefined;
  try {
    const pathname = new URL(req.url ?? '/', origin).pathname;
    if (runners.upgrade(req, socket, head, pathname)) return;
    if (preview.upgrade(req, socket, head, new URL(req.url ?? '/', origin))) return;
    // Remote run streams for the workbench (F-03): session cookie + same origin + a target the caller may use (own or
    // shared with them — re-checked every 5 s, so a share taken back or the owner's account disabled ends the socket).
    // Remote screen (F-07): same checks as the run streams; one program window (F-07c) as H.264 or JPEG frames.
    const screenMatch = pathname.match(/^\/api\/aidev\/targets\/(\d+)\/screen$/);
    if (screenMatch) {
      if (req.headers.origin !== origin) throw new Error('Origin rejected');
      const session = authenticate(req);
      const targetId = Number(screenMatch[1]);
      if (!session || !store.targetAccess(session.user.id, targetId)) throw new Error('Authentication required');
      const q = new URL(req.url ?? '/', origin).searchParams;
      runners.attachScreen(req, socket, head, targetId, { id: session.user.id, name: session.user.username }, () => Boolean(store.session(session.sid) && store.targetAccess(session.user.id, targetId)), screenOpts({ mode: q.get('mode'), window: q.get('window'), display: q.get('display'), fps: q.get('fps'), maxWidth: q.get('maxWidth'), bitrate: q.get('bitrate'), codec: q.get('codec'), codecs: q.get('codecs') }), Number(q.get('v') ?? 1) || 1);
      return;
    }
    const streamMatch = pathname.match(/^\/api\/aidev\/targets\/(\d+)\/stream$/);
    if (streamMatch) {
      if (req.headers.origin !== origin) throw new Error('Origin rejected');
      const session = authenticate(req);
      const targetId = Number(streamMatch[1]);
      if (!session || !store.targetAccess(session.user.id, targetId)) throw new Error('Authentication required');
      runners.attachBrowser(req, socket, head, targetId, () => Boolean(store.session(session.sid) && store.targetAccess(session.user.id, targetId)));
      return;
    }
    if (!['/ws', '/shell', '/desktop-notifications'].includes(pathname) && !/^\/plugin-ws\/[a-zA-Z0-9_-]+$/.test(pathname)) throw new Error('Unknown WS endpoint');
    if (req.headers.origin !== origin) throw new Error('Origin rejected');
    const session = authenticate(req);
    if (!session) throw new Error('Authentication required');
    const runtime = await ready(session.user.runtime);
    if (!store.session(session.sid) || socket.destroyed) throw new Error('Session closed');
    const url = upstreamPath(req, runtime.target, runtime.token);
    url.protocol = 'ws:';
    url.searchParams.set('token', runtime.token);
    upstream = new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024 });
    const remote = upstream;
    socket.on('close', () => remote.terminate());
    remote.on('error', () => socket.destroy());
    remote.once('open', () => {
      if (socket.destroyed || !store.session(session.sid)) return remote.terminate();
      wsServer.handleUpgrade(req, socket, head, (client) => {
        const chat = pathname === '/ws';
        if (chat) openChats.set(session.user.id, (openChats.get(session.user.id) ?? 0) + 1);
        client.once('close', () => { if (chat) openChats.set(session.user.id, Math.max(0, (openChats.get(session.user.id) ?? 1) - 1)); });
        const timer = setInterval(() => {
          if (!store.session(session.sid)) { client.close(1008, 'Session expired'); remote.terminate(); }
          else client.ping();
        }, 5000);
        const forward = (to: WebSocket, data: WebSocket.RawData, binary: boolean) => {
          if (to.bufferedAmount > 16 * 1024 * 1024) return to.terminate();
          if (to.readyState === WebSocket.OPEN) to.send(data, { binary });
        };
        client.on('message', (data, binary) => forward(remote, data, binary));
        remote.on('message', (data, binary) => forward(client, data, binary));
        client.on('error', () => remote.terminate());
        client.on('close', () => { clearInterval(timer); remote.terminate(); });
        remote.on('close', () => { clearInterval(timer); client.close(1001, 'Upstream closed'); });
      });
    });
  } catch { upstream?.terminate(); socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); }
});
server.requestTimeout = 60_000;
server.listen(port, process.env.HOST ?? '0.0.0.0', () => console.log(`Gateway listening on ${port}`));
