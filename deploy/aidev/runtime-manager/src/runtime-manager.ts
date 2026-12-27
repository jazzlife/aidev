import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { agentsArgs, readAgentsLog } from './agents.js';
import { checkShipRequest, readShipLog, validRuntimeName, type ShipRequest } from './ship.js';

const token = fs.readFileSync(process.env.RUNTIME_MANAGER_TOKEN_FILE ?? '/run/secrets/runtime-token', 'utf8').trim();
if (token.length < 32) throw new Error('Runtime token too short');
const socketPath = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const apiVersion = process.env.DOCKER_API_VERSION ?? 'v1.45';
const image = process.env.CLOUDCLI_IMAGE ?? 'aidev/cloudcli-runtime:latest';
// Shared, read-only release volume: application code lives here, not in the image.
const appVolume = process.env.APP_VOLUME ?? 'aidev_app';
const keyDir = process.env.RUNTIME_KEYS_DIR ?? '/runtime-keys';
const hostKeyDir = process.env.HOST_RUNTIME_KEYS_DIR ?? '/home/turtlelab/aidev/runtime-keys';
const peers = ['aidev-runtime-manager', 'aidev-auth-gateway'];
const tails = new Map<string, Promise<unknown>>();
const label = 'work.nado.aidev.runtime';
const managedLabel = 'work.nado.aidev.managed';
const valid = validRuntimeName;
const containerName = (name: string) => `aidev-cloudcli-${name}`;
const networkName = (name: string, egress = false) => `aidev-${name}-${egress ? 'egress' : 'net'}`;
const labels = (name: string) => ({ [label]: name, [managedLabel]: 'true' });
// One user's runaway stays inside their runtime: 2026-12-11 a script that kept re-spawning itself started 569 node
// processes (18 GB) and the host's OOM killer took down runtimes, laya and supabase with it. Busiest runtime so far:
// 348 processes, 3.2 GB. Given at create, and applied in place to a runtime made before (no restart).
// PidsLimit counts threads, and tools start some per core (24): a few chats running tests reached 1,645 of the 2,048 it was
// until 2026-12-27, with nothing left behind. Memory is what stops a runaway: those 569 processes were 18 GB.
const RUNTIME_LIMITS = { Memory: 10 * 1024 ** 3, MemorySwap: 12 * 1024 ** 3, PidsLimit: 8192 };
fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
if (!/^v1\.\d+$/.test(apiVersion)) throw new Error('Invalid Docker API version');

async function docker(method: string, path: string, body?: unknown, accepted = [200, 201, 204, 304]) {
  return await new Promise<any>((resolve, reject) => {
    const request = http.request({ socketPath, path: `/${apiVersion}${path}`, method, headers: { 'content-type': 'application/json' } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        if (!accepted.includes(response.statusCode ?? 500)) return reject(new Error(`${method} ${path}: ${response.statusCode} ${text.slice(0, 500)}`));
        resolve(text ? JSON.parse(text) : null);
      });
    });
    request.setTimeout(15_000, () => request.destroy(new Error('Docker timeout')));
    request.on('error', reject); request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
/** The same call for endpoints that answer with text (container logs). */
async function dockerText(path: string) {
  return await new Promise<string>((resolve, reject) => {
    const request = http.request({ socketPath, path: `/${apiVersion}${path}`, method: 'GET' }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => (response.statusCode === 200 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error(`GET ${path}: ${response.statusCode}`))));
    });
    request.setTimeout(15_000, () => request.destroy(new Error('Docker timeout')));
    request.on('error', reject); request.end();
  });
}
async function lookup(kind: 'containers' | 'networks' | 'volumes', name: string) {
  const data = await docker('GET', `/${kind}/${encodeURIComponent(name)}${kind === 'containers' ? '/json' : ''}`, undefined, [200, 404]);
  return data?.message ? null : data;
}
function owned(resource: any, name: string, container = false) {
  const actual = container ? resource.Config?.Labels : resource.Labels;
  if (actual?.[label] !== name || actual?.[managedLabel] !== 'true') throw new Error(`Refusing foreign resource for ${name}`);
}
function key(name: string) {
  const value = fs.readFileSync(`${keyDir}/${name}.key`, 'utf8').trim();
  if (value.length < 32) throw new Error('Missing runtime key');
  fs.chmodSync(`${keyDir}/${name}.key`, 0o444);
  return value;
}
function registered(name: string) {
  if (!fs.existsSync(`${keyDir}/${name}.json`)) throw new Error('Runtime is not registered');
  const record = JSON.parse(fs.readFileSync(`${keyDir}/${name}.json`, 'utf8'));
  if (record.deleted) throw new Error('Runtime has been deleted');
}
async function connect(network: string, container: string) {
  const info = await lookup('networks', network);
  if (!info) throw new Error('Network missing');
  if (Object.values(info.Containers ?? {}).some((c: any) => c.Name === container)) return;
  await docker('POST', `/networks/${network}/connect`, { Container: container });
}
async function ensure(name: string) {
  registered(name);
  key(name);
  for (const egress of [false, true]) {
    const network = networkName(name, egress);
    const existing = await lookup('networks', network);
    if (existing) { owned(existing, name); if (existing.Internal !== !egress) throw new Error('Unsafe network'); }
    else await docker('POST', '/networks/create', { Name: network, Driver: 'bridge', Internal: !egress, Labels: labels(name) });
  }
  for (const suffix of ['home', 'workspace']) {
    const volume = `aidev_${name}-${suffix}`;
    const existing = await lookup('volumes', volume);
    // user01 is the explicit migration of the original account's volumes.
    if (existing && name !== 'user01') owned(existing, name);
    if (!existing) await docker('POST', '/volumes/create', { Name: volume, Labels: labels(name) });
  }
  let current = await lookup('containers', containerName(name));
  if (current) {
    owned(current, name, true);
    // a rebuilt tools image keeps its name (:latest): compare what the container was made from with what the name
    // points at now, or a stopped runtime keeps starting on the old tools (2026-10-13: OpenCode was not picked up)
    // (a failed lookup never blocks a start: the name comparison still applies)
    const built = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, [200, 404]).catch(() => null);
    const stale = !current.Mounts.some((m: any) => m.Type === 'volume' && m.Name === appVolume && m.Destination === '/srv/app')
      || current.Config?.Image !== image || Boolean(built?.Id && current.Image !== built.Id);
    if (stale && !current.State.Running) { await docker('DELETE', `/containers/${containerName(name)}?force=true&v=false`); current = null; }
  }
  if (!current) {
    await docker('POST', `/containers/create?name=${containerName(name)}`, {
      Image: image,
      Env: ['HOST=0.0.0.0','SERVER_PORT=3001',`AIDEV_RUNTIME=${name}`,'HOME=/home/cloudcli','DATABASE_PATH=/home/cloudcli/.cloudcli/auth.db','VITE_IS_PLATFORM=false'],
      Labels: labels(name),
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        SecurityOpt: ['no-new-privileges:true'],
        ...RUNTIME_LIMITS,
        Mounts: [
          { Type: 'bind', Source: `${hostKeyDir}/${name}.key`, Target: '/run/secrets/runtime-jwt', ReadOnly: true },
          { Type: 'volume', Source: `aidev_${name}-home`, Target: '/home/cloudcli' },
          { Type: 'volume', Source: `aidev_${name}-workspace`, Target: '/workspace' },
          { Type: 'volume', Source: appVolume, Target: '/srv/app', ReadOnly: true },
        ],
      },
      NetworkingConfig: { EndpointsConfig: { [networkName(name)]: {}, [networkName(name, true)]: {} } },
    });
    current = await lookup('containers', containerName(name));
  }
  if (current.HostConfig.Privileged || Object.keys(current.HostConfig.PortBindings ?? {}).length || current.Mounts.some((m: any) => m.Source.includes('docker.sock'))) throw new Error('Unsafe runtime');
  if (Object.entries(RUNTIME_LIMITS).some(([field, value]) => current.HostConfig[field] !== value)) {
    await docker('POST', `/containers/${containerName(name)}/update`, RUNTIME_LIMITS);
  }
  const nets = Object.keys(current.NetworkSettings.Networks);
  if (nets.length !== 2 || !nets.includes(networkName(name)) || !nets.includes(networkName(name, true))) throw new Error('Unsafe runtime networks');
  for (const peer of peers) await connect(networkName(name), peer);
  return current;
}
async function start(name: string) {
  const current = await ensure(name);
  if (!current.State.Running) await docker('POST', `/containers/${containerName(name)}/start`);
  const target = `http://${containerName(name)}:3001`;
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    try { const health = await fetch(`${target}/health`, { signal: AbortSignal.timeout(3000) }); if (health.ok) return { target, token: jwt.sign({ userId: 1, username: name }, key(name), { expiresIn: '10m', algorithm: 'HS256' }) }; } catch { /* starting */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Runtime startup deadline exceeded');
}
async function provision(name: string) {
  const record = `${keyDir}/${name}.json`;
  if (!fs.existsSync(record)) {
    if (await lookup('containers', containerName(name))) throw new Error('Existing unregistered runtime');
    if (fs.existsSync(`${keyDir}/${name}.key`)) throw new Error('Existing unregistered key');
    fs.writeFileSync(`${keyDir}/${name}.key`, crypto.randomBytes(32).toString('hex'), { mode: 0o444, flag: 'wx' });
    fs.writeFileSync(record, JSON.stringify({ created: Date.now() }), { mode: 0o600, flag: 'wx' });
  }
  return await start(name);
}
async function destroy(name: string) {
  // Tombstone prevents queued starts or stale sessions recreating a deleted user.
  fs.writeFileSync(`${keyDir}/${name}.json`, JSON.stringify({ deleted: true }), { mode: 0o600 });
  const current = await lookup('containers', containerName(name));
  if (current) { owned(current, name, true); await docker('DELETE', `/containers/${containerName(name)}?force=true&v=false`); }
  for (const egress of [false, true]) {
    const net = networkName(name, egress); const network = await lookup('networks', net);
    if (!network) continue;
    owned(network, name);
    for (const [id, info] of Object.entries(network.Containers ?? {})) {
      if (!peers.includes((info as any).Name)) throw new Error('Foreign network endpoint');
      await docker('POST', `/networks/${net}/disconnect`, { Container: id, Force: true });
    }
    await docker('DELETE', `/networks/${net}`);
  }
  fs.rmSync(`${keyDir}/${name}.key`, { force: true });
  // Keep home/workspace volumes for recovery. Runtime IDs are never reused.
  return { deleted: true, dataRetained: true };
}
async function run(name: string, operation: string) {
  const previous = tails.get(name) ?? Promise.resolve();
  const job = previous.catch(() => {}).then<unknown>(() => operation === 'provision' ? provision(name) : operation === 'delete' ? destroy(name) : start(name));
  tails.set(name, job);
  try { return await job; } finally { if (tails.get(name) === job) tails.delete(name); }
}
// ---- OPS-02: the platform ships itself (deploy/aidev/release/ship.sh) ------------------------------------------
// One `aidev-ship-<id>` container at a time, from node:22-bookworm (git and the build tools for native modules). It
// gets the Docker socket and the host's docker CLI (install/activate/restart like deploy.sh on the host), the host's
// /tmp (the release lock), the build volume, the active release (read-only: runner binaries), the ship secrets
// (GitHub token) and, when an agent shipped from its workspace, that runtime's workspace read-only. ship.sh comes from
// the commit being shipped, so a ship that changes the pipeline runs the new pipeline.
const shipImage = process.env.SHIP_IMAGE ?? 'node:22-bookworm';
const shipVolume = process.env.SHIP_VOLUME ?? 'aidev_ship';
const hostShipSecrets = process.env.HOST_SHIP_SECRETS_DIR ?? '/home/turtlelab/aidev/ship-secrets';
const hostDockerCli = process.env.HOST_DOCKER_CLI ?? '/usr/bin/docker';
const shipLabel = 'work.nado.aidev.ship';
const SHIP_KEEP = 10;
const SHIP_BOOT = [
  'set -e',
  'git config --global --add safe.directory "*"',
  'url="https://github.com/${SHIP_GITHUB_REPO:-jazzlife/aidev}.git"',
  '[ -d /ship/src/.git ] || git clone -q "$url" /ship/src',
  'cd /ship/src && git fetch -q "$url" main:refs/remotes/origin/main',
  'if [ -n "${SHIP_FROM:-}" ]; then git fetch -q "/from/$SHIP_FROM" "${SHIP_REF:-HEAD}"; at=FETCH_HEAD; else at="$(git rev-parse -q --verify "origin/${SHIP_REF:-main}" || echo "${SHIP_REF:-main}")"; fi',
  'git show "$at:deploy/aidev/release/ship.sh" > /tmp/aidev-ship-$SHIP_ID.sh',
  'exec bash /tmp/aidev-ship-$SHIP_ID.sh',
].join('\n');
async function shipContainers(running = false) {
  const filters = encodeURIComponent(JSON.stringify({ label: [shipLabel], ...(running ? { status: ['running'] } : {}) }));
  return await docker('GET', `/containers/json?all=1&filters=${filters}`) as Array<{ Id: string; Names: string[]; State: string; Created: number; Labels: Record<string, string> }>;
}
async function shipStart(request: ShipRequest) {
  // a ship that has its result and only waits for idle runtimes to restart gives way (this ship restarts them too)
  for (const c of await shipContainers(true)) {
    const log = await dockerText(`/containers/${c.Id}/logs?stdout=1&stderr=1&tail=400`).catch(() => '');
    if (!readShipLog(log).result) throw Object.assign(new Error(`a ship is already running (${c.Labels[shipLabel]})`), { status: 409 });
    await docker('POST', `/containers/${c.Id}/stop?t=5`, undefined, [204, 304]);
  }
  if (!(await lookup('volumes', shipVolume))) await docker('POST', '/volumes/create', { Name: shipVolume, Labels: { [shipLabel]: 'build' } });
  const name = `aidev-ship-${request.id}`;
  await docker('POST', `/containers/create?name=${name}`, {
    Image: shipImage,
    Cmd: ['bash', '-c', SHIP_BOOT],
    Tty: true,
    Env: [`SHIP_ID=${request.id}`, `SHIP_REQUESTER=${request.requester}`, ...(request.from ? [`SHIP_FROM=${request.from}`] : []), ...(request.ref ? [`SHIP_REF=${request.ref}`] : []), 'SHIP_TOKEN_FILE=/run/ship-secrets/github-token'],
    Labels: { [shipLabel]: request.id, [`${shipLabel}.requester`]: request.requester, [`${shipLabel}.runtime`]: request.runtime },
    HostConfig: {
      Mounts: [
        { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' },
        { Type: 'bind', Source: hostDockerCli, Target: '/usr/local/bin/docker', ReadOnly: true },
        { Type: 'bind', Source: '/tmp', Target: '/tmp' },
        { Type: 'bind', Source: hostShipSecrets, Target: '/run/ship-secrets', ReadOnly: true },
        { Type: 'volume', Source: shipVolume, Target: '/ship' },
        { Type: 'volume', Source: appVolume, Target: '/srv/app', ReadOnly: true },
        ...(request.from ? [{ Type: 'volume', Source: `aidev_${request.runtime}-workspace`, Target: '/from', ReadOnly: true }] : []),
      ],
    },
  });
  await docker('POST', `/containers/${name}/start`);
  // the newest SHIP_KEEP finished ships keep their logs; older containers go
  const done = (await shipContainers()).filter((c) => c.State !== 'running').sort((a, b) => b.Created - a.Created).slice(SHIP_KEEP);
  for (const c of done) await docker('DELETE', `/containers/${c.Id}?force=true`).catch(() => undefined);
  return await shipStatus(request.id);
}
async function shipStatus(id: string) {
  if (!/^[a-z0-9]{8,32}$/.test(id)) throw Object.assign(new Error('bad ship id'), { status: 400 });
  const info = await lookup('containers', `aidev-ship-${id}`);
  if (!info || info.Config?.Labels?.[shipLabel] !== id) throw Object.assign(new Error('no such ship'), { status: 404 });
  const log = await dockerText(`/containers/aidev-ship-${id}/logs?stdout=1&stderr=1&tail=300`);
  const { step, result } = readShipLog(log);
  return {
    id, requester: info.Config.Labels[`${shipLabel}.requester`] ?? null, running: Boolean(info.State?.Running),
    exitCode: info.State?.Running ? null : info.State?.ExitCode ?? null, startedAt: info.State?.StartedAt ?? null, finishedAt: info.State?.Running ? null : info.State?.FinishedAt ?? null,
    step, result: result ?? (info.State?.Running ? null : { status: 'failed', sha: 'none', text: `ship ended without a result (exit ${info.State?.ExitCode})` }),
    log: log.replace(/\r/g, '').split('\n').slice(-120).join('\n'),
  };
}
async function shipList() {
  const all = (await shipContainers()).sort((a, b) => b.Created - a.Created);
  return { ships: all.map((c) => ({ id: c.Labels[shipLabel], requester: c.Labels[`${shipLabel}.requester`] ?? null, running: c.State === 'running', created: c.Created * 1000 })) };
}
// ---- Agent CLIs at their newest release (docs/aidev/AGENT-AUTO-UPDATE.md, 2026-12-13) ---------------------------------
// runtime/agents-update.sh of the active release, in a short-lived `aidev-agents-<id>` container from the runtime image
// (the CLIs are checked on the libc and node the runtimes run them on) with the release volume writable: it installs
// each engine's newest Claude Code / Codex / agy under /srv/app/agents and switches <engine>/current once the new one
// passes its smoke check. Runtimes read that directory through their read-only /srv/app, so no image rebuild and no
// restart. Every AGENTS_EVERY_MS (off with 0), and on request (manage-users agents …).
const agentsLabel = 'work.nado.aidev.agents';
const AGENTS_EVERY_MS = Number(process.env.AIDEV_AGENTS_UPDATE_MS ?? 30 * 60_000);
const AGENTS_KEEP = 5;
async function agentsContainers(running = false) {
  const filters = encodeURIComponent(JSON.stringify({ label: [agentsLabel], ...(running ? { status: ['running'] } : {}) }));
  return await docker('GET', `/containers/json?all=1&filters=${filters}`) as Array<{ Id: string; Names: string[]; State: string; Created: number; Labels: Record<string, string> }>;
}
async function agentsStart(args: string[]) {
  if ((await agentsContainers(true)).length) throw Object.assign(new Error('an agent update is already running'), { status: 409 });
  const id = crypto.randomBytes(6).toString('hex');
  const name = `aidev-agents-${id}`;
  await docker('POST', `/containers/create?name=${name}`, {
    Image: image,
    User: '1001:1001',
    Cmd: ['bash', '/srv/app/current/runtime/agents-update.sh', ...args],
    Tty: true,
    Env: ['HOME=/tmp'],
    Labels: { [agentsLabel]: id, [`${agentsLabel}.args`]: args.join(' ') },
    HostConfig: { SecurityOpt: ['no-new-privileges:true'], ...RUNTIME_LIMITS, Mounts: [{ Type: 'volume', Source: appVolume, Target: '/srv/app' }] },
  });
  await docker('POST', `/containers/${name}/start`);
  const done = (await agentsContainers()).filter((c) => c.State !== 'running').sort((a, b) => b.Created - a.Created).slice(AGENTS_KEEP);
  for (const c of done) await docker('DELETE', `/containers/${c.Id}?force=true`, undefined, [204, 404]).catch(() => undefined);
  return { id, args };
}
/** The installed versions (state.json through this container's read-only /srv/app) and the newest update's log. */
async function agentsStatus(id?: string) {
  const all = (await agentsContainers()).sort((a, b) => b.Created - a.Created);
  const pick = id ? all.find((c) => c.Labels[agentsLabel] === id) : all[0];
  if (id && !pick) throw Object.assign(new Error('no such agent update'), { status: 404 });
  let state: unknown = null;
  try { state = JSON.parse(fs.readFileSync('/srv/app/agents/state.json', 'utf8')); } catch { /* never updated yet */ }
  if (!pick) return { state, update: null };
  const info = await lookup('containers', pick.Id);
  const log = await dockerText(`/containers/${pick.Id}/logs?stdout=1&stderr=1&tail=200`).catch(() => '');
  return {
    state,
    update: { id: pick.Labels[agentsLabel], args: pick.Labels[`${agentsLabel}.args`] ?? '', running: Boolean(info?.State?.Running), exitCode: info?.State?.Running ? null : info?.State?.ExitCode ?? null,
      startedAt: info?.State?.StartedAt ?? null, finishedAt: info?.State?.Running ? null : info?.State?.FinishedAt ?? null, result: readAgentsLog(log), log: log.slice(-6000) },
  };
}
if (AGENTS_EVERY_MS > 0) {
  const tick = () => void agentsStart(['update']).catch((error) => { if ((error as { status?: number }).status !== 409) console.error('[runtime-manager] agents update', error instanceof Error ? error.message : error); });
  setTimeout(tick, 60_000).unref();
  setInterval(tick, Math.max(5 * 60_000, AGENTS_EVERY_MS)).unref();
}
async function readBody(req: http.IncomingMessage, limit = 8192) {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += Buffer.byteLength(chunk); if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 }); chunks.push(Buffer.from(chunk)); }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
}

const server = http.createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.method === 'GET' && req.url === '/health') return reply(200, { status: 'ok' });
  const supplied = String(req.headers['x-runtime-token'] ?? '');
  if (Buffer.byteLength(supplied) !== Buffer.byteLength(token) || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return reply(403, { error: 'Forbidden' });
  // Verify a JWT minted by a runtime with its own key (gateway internal API: runtime → gateway calls).
  const verifyMatch = /^\/v1\/runtimes\/([^/]+)\/verify$/.exec(req.url ?? '');
  if (req.method === 'POST' && verifyMatch && valid(verifyMatch[1])) {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) { size += Buffer.byteLength(chunk); if (size > 8192) return reply(413, { error: 'Body too large' }); chunks.push(Buffer.from(chunk)); }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { token?: unknown };
      if (typeof body.token !== 'string') return reply(400, { error: 'token required' });
      if (!fs.existsSync(`${keyDir}/${verifyMatch[1]}.json`)) return reply(404, { error: 'Unknown runtime' });
      const claims = jwt.verify(body.token, key(verifyMatch[1]), { algorithms: ['HS256'], audience: 'aidev-gateway' });
      if (typeof claims === 'string' || claims.username !== verifyMatch[1]) return reply(401, { error: 'Invalid runtime token' });
      return reply(200, { ok: true, runtime: verifyMatch[1] });
    } catch { return reply(401, { error: 'Invalid runtime token' }); }
  }
  if (req.url === '/v1/ship' || req.url?.startsWith('/v1/ship/')) {
    try {
      if (req.method === 'POST' && req.url === '/v1/ship') return reply(202, await shipStart(checkShipRequest(await readBody(req) as Partial<ShipRequest>)));
      if (req.method === 'GET' && req.url === '/v1/ship') return reply(200, await shipList());
      const shipMatch = /^\/v1\/ship\/([a-z0-9]+)$/.exec(req.url);
      if (req.method === 'GET' && shipMatch) return reply(200, await shipStatus(shipMatch[1]));
      return reply(404, { error: 'Not found' });
    } catch (error) {
      const status = (error as { status?: number }).status ?? (error instanceof Error && /^bad /.test(error.message) ? 400 : 503);
      console.error('[runtime-manager] ship', error instanceof Error ? error.message : error);
      return reply(status, { error: error instanceof Error ? error.message : 'Ship failed' });
    }
  }
  if (req.url === '/v1/agents' || req.url?.startsWith('/v1/agents/')) {
    try {
      if (req.method === 'GET' && req.url === '/v1/agents') return reply(200, await agentsStatus());
      const statusMatch = /^\/v1\/agents\/([a-f0-9]{12})$/.exec(req.url);
      if (req.method === 'GET' && statusMatch) return reply(200, await agentsStatus(statusMatch[1]));
      const opMatch = /^\/v1\/agents\/(update|rollback|pin)$/.exec(req.url);
      if (req.method === 'POST' && opMatch) return reply(202, await agentsStart(agentsArgs(opMatch[1], await readBody(req))));
      return reply(404, { error: 'Not found' });
    } catch (error) {
      const status = (error as { status?: number }).status ?? (error instanceof Error && /^bad /.test(error.message) ? 400 : 503);
      console.error('[runtime-manager] agents', error instanceof Error ? error.message : error);
      return reply(status, { error: error instanceof Error ? error.message : 'Agent update failed' });
    }
  }
  const match = /^\/v1\/runtimes\/([^/]+)\/(provision|start|delete)$/.exec(req.url ?? '');
  if (req.method !== 'POST' || !match || !valid(match[1])) return reply(404, { error: 'Not found' });
  try { reply(200, await run(match[1], match[2])); }
  catch (error) { console.error('[runtime-manager]', error instanceof Error ? error.message : 'Failed'); reply(503, { error: 'Runtime operation failed; see runtime-manager logs' }); }
});
server.listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '0.0.0.0');
