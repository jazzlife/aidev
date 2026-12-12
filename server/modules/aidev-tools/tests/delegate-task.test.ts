import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The gateway client reads these when its module loads: set before the dynamic imports below.
process.env.AIDEV_RUNTIME = 'test-runtime';
process.env.JWT_SECRET = 'test-secret';
process.env.AIDEV_GATEWAY_URL = 'http://gateway.test';

const { closeConnection, initializeDatabase, sessionsDb, delegatePausesDb } = await import('@/modules/database/index.js');
const { delegatePauseService } = await import('@/modules/aidev-tools/delegate-pause.service.js');
const { delegateTaskService, editAccess, subAgentInstructions, childSessionName, continueRefusal } = await import('@/modules/aidev-tools/delegate-task.service.js');
const { aidevToolsService } = await import('@/modules/aidev-tools/aidev-tools.service.js');

type Call = { method: string; path: string; body: Record<string, unknown> | null };

function mockGateway(answer: (call: Call) => { status?: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? 'GET', path: String(url).replace('http://gateway.test/internal/aidev', ''), body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return calls;
}

const conductor = (overrides: Record<string, unknown> = {}) => ({
  userId: 1, provider: 'claude', cwd: '/workspace/demo', permissionMode: 'default', skipPermissions: false, model: 'opus', effort: 'high',
  options: { model: 'opus', permissionMode: 'default' }, command: 'build it', ...overrides,
});

async function withDatabase(run: () => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'delegate-task-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('orch-1', 'claude', '/workspace/demo', 'demo');
    await run();
  } finally {
    delegateTaskService.closeAll();
    delegatePauseService.close();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test('a sub-task may edit only when the conductor\'s turn accepts edits by itself, never in plan mode', () => {
  assert.equal(editAccess({ permissionMode: 'default', skipPermissions: false }), null);
  assert.equal(editAccess({ permissionMode: null, skipPermissions: false }), null);
  assert.equal(editAccess({ permissionMode: 'acceptEdits', skipPermissions: false }), 'accept');
  assert.equal(editAccess({ permissionMode: 'auto', skipPermissions: false }), 'accept');
  assert.equal(editAccess({ permissionMode: 'bypassPermissions', skipPermissions: false }), 'bypass');
  assert.equal(editAccess({ permissionMode: 'default', skipPermissions: true }), 'bypass');
  assert.equal(editAccess({ permissionMode: 'plan', skipPermissions: true }), null);
});

test('the sub-agent\'s rules come before the specialist\'s prompt; its child session is named after who does what', () => {
  const read = subAgentInstructions({ role: '디자인', mode: 'read', agent: { name: 'designer', prompt: 'You design.' }, lessons: ['a → b'], knowledgeDigest: null });
  assert.match(read, /^# 하위 에이전트 — 역할: 디자인 \(전문가 designer\)/);
  assert.match(read, /파일을 수정·생성·삭제하지 않는다/);
  assert.ok(read.indexOf('## 규칙') < read.indexOf('## 전문가 지침'));
  assert.match(read, /- a → b/);
  assert.match(subAgentInstructions({ role: null, mode: 'edit', agent: { name: 'generalist', prompt: 'p' }, lessons: [], knowledgeDigest: null }), /git push·reset·배포/);
  // §18.2 · L6: no other engine's CLI, no folders outside the project, no guessed credentials
  assert.match(read, /다른 엔진의 CLI\(agy·codex·claude·opencode 등\)를 직접 실행하지 않고, 작업 폴더 밖에 새 폴더를 만들지 않는다/);
  assert.match(read, /비밀번호·토큰·API 키를 추측하거나 대화·파일에서 찾은 값으로 로그인을 시도하지 않는다/);
  assert.equal(childSessionName('디자인', '## 목표\n시안 3개를 만든다'), '디자인 · 목표');
  assert.equal(childSessionName('generalist', `${'가'.repeat(70)}\n둘째 줄`), `generalist · ${'가'.repeat(60)}…`);
  assert.equal(childSessionName('x', '   \n'), 'x · 하위 작업');
});

test('a worker gets only its piece: a grown sub-conversation is not continued, and reports stay short', () => {
  assert.equal(continueRefusal(undefined), null, 'size unknown (Codex, Gemini, after a restart): continued as asked');
  assert.equal(continueRefusal(120_000), null);
  assert.match(continueRefusal(999_824) ?? '', /약 1000K 토큰.*sessionId 없이 새로 맡기세요/);
  assert.match(subAgentInstructions({ role: null, mode: 'read', agent: { name: 'g', prompt: 'p' }, lessons: [], knowledgeDigest: null }), /간결하게.*전체 diff를 붙이지 않고/);
});

test('only an orchestration chat\'s running turn can delegate; edits need a mode that accepts them', async () => {
  delegateTaskService.configure({ activeConductor: () => null });
  assert.equal((await delegateTaskService.start(900, { task: 'look' })).status, 'unavailable');
  assert.equal((await delegateTaskService.start(null, { task: 'look' })).status, 'unavailable');

  delegateTaskService.configure({ activeConductor: (id) => (id === 900 ? { appSessionId: 'orch-1', conductor: conductor() } : null) });
  const refused = await delegateTaskService.start(900, { task: 'change it', mode: 'edit' });
  assert.equal(refused.status, 'refused');
  assert.match(refused.message ?? '', /수정 위임/);
  assert.equal((await delegateTaskService.result(900, 'no-such-task', 0)).status, 'expired');
});

test('a sub-conversation is the chat\'s child session: continued in a later turn, never from another chat', async () => {
  await withDatabase(async () => {
    delegateTaskService.configure({ activeConductor: (id) => (id === 901 ? { appSessionId: 'orch-1', conductor: conductor() } : null) });
    sessionsDb.createAppSession('orch-2', 'claude', '/workspace/other', 'other');
    sessionsDb.upsertChildSession({ sessionId: 'child-1', provider: 'gemini', parentSessionId: 'orch-1', customName: '디자인 · 시안', model: 'gemini-4-neon', effort: null });
    sessionsDb.upsertChildSession({ sessionId: 'child-x', provider: 'claude', parentSessionId: 'orch-2', customName: 'x', model: null, effort: null });
    const calls = mockGateway(() => ({ body: { subtask: true, status: 'unavailable', message: 'Gemini 로그인이 풀려 있습니다' } }));

    assert.equal((await delegateTaskService.start(901, { task: 'look', sessionId: 'gone' })).status, 'expired');
    assert.equal((await delegateTaskService.start(901, { task: 'look', sessionId: 'child-x' })).status, 'expired');
    assert.equal(calls.length, 0, 'nothing routed for a conversation that is not this chat\'s');
    // the conductor turn that started it is long gone (another run id): the saved conversation still continues
    const continued = await delegateTaskService.start(901, { task: '두 번째 시안', sessionId: 'child-1', role: '디자인', waitSec: 5 });
    assert.equal(continued.status, 'unavailable');
    assert.equal(continued.sessionId, 'child-1');
    assert.equal(calls.filter((call) => call.path === '/route').length, 1);
    // the child takes the parent's project and is listed under it, not beside it
    const child = sessionsDb.getSessionById('child-1');
    assert.equal(child?.parent_session_id, 'orch-1');
    assert.equal(child?.project_path, '/workspace/demo');
  });
});

test('the gateway\'s refusal reaches the conductor as it is; a limited engine pauses the sub-task instead of moving it', async () => {
  await withDatabase(async () => {
    delegateTaskService.configure({ activeConductor: (id) => (id === 900 ? { appSessionId: 'orch-1', conductor: conductor({ permissionMode: 'acceptEdits' }) } : null) });
    let answer: { status?: number; body: unknown } = { body: { subtask: true, status: 'unavailable', message: 'Gemini 로그인이 풀려 있습니다 — 다시 로그인한 뒤 이어서 지시하세요' } };
    const calls = mockGateway((call) => (call.path === '/route' ? answer : { body: { ok: true } }));

    const unavailable = await delegateTaskService.start(900, { task: '시안을 만들어', role: '디자인', depth: 3, waitSec: 5 });
    assert.equal(unavailable.status, 'unavailable');
    assert.match(unavailable.message ?? '', /로그인이 풀려/);
    const route = calls.find((call) => call.path === '/route');
    assert.deepEqual(route?.body, { text: '시안을 만들어', sessionId: 'orch-1', projectPath: '/workspace/demo', subtask: { parent_run_id: 900, role: '디자인', agent: null, depth: 3 } });

    const until = Date.now() + 3600_000;
    answer = { body: { subtask: true, status: 'limited', engine: 'gemini', model: 'gemini-4-neon', limited_until: until, message: 'Gemini 사용량 한도' } };
    const paused = await delegateTaskService.start(900, { task: '시안을 만들어', role: '디자인', mode: 'edit', waitSec: 5 });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.engine, 'gemini');
    assert.equal(paused.blockedUntil, until);
    assert.match(paused.message ?? '', /다른 엔진·모델로 대신 맡기지 마세요/);
    const [row] = delegatePausesDb.listForSession('orch-1');
    assert.equal(row.kind, 'subtask');
    assert.equal(row.role, '디자인');
    assert.equal(row.blocked_until, until);
    assert.equal(row.parent_run_id, 900);
    assert.deepEqual(JSON.parse(row.resume_options), { model: 'opus', permissionMode: 'default' });
    // no sub-run was opened for work that never ran
    assert.equal(calls.filter((call) => call.path === '/runs').length, 0);

    // the gateway refusing the sub-run (cap reached) stops it before any engine runs
    answer = { body: { subtask: true, status: 'ok', role: null, agent: { id: 2, name: 'generalist', version: 1, definition: { prompt: 'p' } }, plan: { engine: 'claude', model: 'sonnet', effort: 'medium', strict_model: false }, scope: { depth: 2 }, lessons: [], knowledge_digest: null } };
    const runCalls = mockGateway((call) => (call.path === '/route' ? answer : call.path === '/runs' ? { status: 409, body: { error: 'at most 60 sub-tasks per conductor run' } } : { body: {} }));
    const capped = await delegateTaskService.start(900, { task: 'look', waitSec: 5 });
    assert.equal(capped.status, 'refused');
    assert.match(capped.message ?? '', /at most 60/);
    assert.equal(runCalls.find((call) => call.path === '/runs')?.body?.parent_run_id, 900);
  });
});

test('only an orchestration turn\'s MCP process is told to list the delegate tools', () => {
  assert.equal(aidevToolsService.getMcpServerConfig({ runId: 12, agent: 'frontend' })?.env.AIDEV_DELEGATE, undefined);
  assert.equal(aidevToolsService.getMcpServerConfig({ runId: 12, agent: 'frontend', delegation: false })?.env.AIDEV_DELEGATE, undefined);
  assert.equal(aidevToolsService.getMcpServerConfig({ runId: 12, agent: 'frontend', delegation: true })?.env.AIDEV_DELEGATE, '1');
  // no run to find the conductor by: nothing to delegate from
  assert.equal(aidevToolsService.getMcpServerConfig({ runId: null, delegation: true })?.env.AIDEV_DELEGATE, undefined);
});

test('a Gemini conductor waits at most 150 s per call: agy cuts an MCP tool call at 3 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // the sub-task never gets past its route: only the wait decides when the call returns
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  try {
    for (const [provider, returned] of [['gemini', 'running'], ['claude', null]] as const) {
      delegateTaskService.configure({ activeConductor: (id) => (id === 900 ? { appSessionId: 'orch-1', conductor: conductor({ provider }) } : null) });
      let status: string | null = null;
      void delegateTaskService.start(900, { task: 'look', waitSec: 600 }).then((result) => { status = result.status; });
      t.mock.timers.tick(150_000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(status, returned, provider);
    }
  } finally {
    delegateTaskService.closeAll();
  }
});
