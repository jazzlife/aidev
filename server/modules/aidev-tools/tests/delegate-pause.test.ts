import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The gateway client reads these when its module loads: set before the dynamic imports below.
process.env.AIDEV_RUNTIME = 'test-runtime';
process.env.JWT_SECRET = 'test-secret';
process.env.AIDEV_GATEWAY_URL = 'http://gateway.test';

const { closeConnection, getConnection, initializeDatabase, sessionsDb, delegatePausesDb } = await import('@/modules/database/index.js');
const { delegatePauseService, pauseLifted, resumeMessage } = await import('@/modules/aidev-tools/delegate-pause.service.js');

type Call = { method: string; path: string; body: Record<string, unknown> | null };

/** Stands in for the gateway: records each call and answers by path. */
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

const RESUME_ROUTE = {
  resume: true, decision_id: null,
  agent: { id: 5, name: 'frontend', version: 3, domain: 'web', description: 'web UI', definition: { prompt: 'You build web UIs.', tools: null, model: null, maxTurns: null, skills: null, mcpServers: null } },
  plan: { engine: 'claude', model: 'best', effort: 'high', strict_model: true },
  scope: { depth: 3, task_kind: 'feature' },
  orchestration: { conductor: { engine: 'claude', model: 'best' }, roles: { 디자인: { engine: 'gemini', model: 'gemini-4-neon' } }, notes: [], strict_model: true },
  lessons: [{ id: 1, trigger: 'css', rule: 'use tokens', trial: false }],
  knowledge_digest: null,
};

const base = {
  userId: 1, parentRunId: 50, role: null, effort: 'high', lastReport: null,
  resumeOptions: { model: 'fable', effort: 'high', permissionMode: 'acceptEdits', projectPath: '/workspace/demo', sessionSummary: 'demo' },
};

async function withDatabase(run: () => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'delegate-pause-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('orch-1', 'claude', '/workspace/demo', 'demo');
    await run();
  } finally {
    delegatePauseService.close();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test('a pause lifts at its own reset time, and an account pause only once the engine holds no block', () => {
  const now = 1_000_000;
  assert.equal(pauseLifted({ blocked_until: now + 1, limit_kind: 'model', engine: 'claude' }, {}, now), false);
  assert.equal(pauseLifted({ blocked_until: now - 1, limit_kind: 'model', engine: 'claude' }, { claude: { blockedUntil: now + 99 } }, now), true);
  assert.equal(pauseLifted({ blocked_until: null, limit_kind: 'account', engine: 'gemini' }, { gemini: { blockedUntil: now + 5 } }, now), false);
  assert.equal(pauseLifted({ blocked_until: null, limit_kind: 'account', engine: 'gemini' }, { gemini: { blockedUntil: null } }, now), true);
  assert.equal(pauseLifted({ blocked_until: now - 1, limit_kind: 'account', engine: 'codex' }, {}, now), true);
});

test('the resume message names the paused conductor turn and each paused sub-task', () => {
  const text = resumeMessage([
    { kind: 'conductor', role: null, engine: 'claude', model: 'fable', task: '랜딩 페이지를 만들어', last_report: null },
    { kind: 'subtask', role: '디자인', engine: 'gemini', model: 'gemini-4-neon', task: '시안 3개', last_report: '1개 완료' },
  ] as never);
  assert.match(text, /^\[재개\]/);
  assert.match(text, /지휘자 턴이 Claude fable 한도로 멈췄습니다\. 그 턴의 명령: 랜딩 페이지를 만들어/);
  assert.match(text, /- '디자인'\(Gemini gemini-4-neon\) 작업: 시안 3개\n {2}마지막 보고: 1개 완료/);
});

test('the same work paused again keeps one row; the card lists and cancels only the chat\'s own pauses', async () => {
  await withDatabase(async () => {
    const calls = mockGateway(() => ({ body: { ok: true } }));
    delegatePauseService.pause({ ...base, kind: 'conductor', sessionId: 'orch-1', engine: 'claude', model: 'fable', task: 'a', limitKind: 'model', blockedUntil: Date.now() + 60_000 });
    delegatePauseService.pause({ ...base, kind: 'conductor', sessionId: 'orch-1', engine: 'claude', model: 'fable', task: 'b', limitKind: 'model', blockedUntil: Date.now() + 90_000 });
    delegatePauseService.pause({ ...base, kind: 'subtask', sessionId: 'orch-1', role: '디자인', engine: 'gemini', model: 'neon', task: '시안', limitKind: 'account', blockedUntil: null });
    delegatePauseService.pause({ ...base, kind: 'subtask', sessionId: 'orch-1', role: '디자인', engine: 'gemini', model: 'neon', task: '시안', limitKind: 'account', blockedUntil: null });
    const pauses = delegatePauseService.list('orch-1');
    assert.deepEqual(pauses.map((pause) => [pause.kind, pause.engine, pause.task, pause.detail]), [['conductor', 'claude', 'b', '지휘자 턴(Claude fable 모델 몫 한도)'], ['subtask', 'gemini', '시안', "'디자인' 작업(Gemini neon 사용량 한도)"]]);
    // the user is told each time (the gateway decides how loudly)
    assert.deepEqual(calls.filter((call) => call.path === '/notify-event').map((call) => call.body?.code), ['delegate.paused', 'delegate.paused', 'delegate.paused', 'delegate.paused']);
    assert.equal(delegatePauseService.cancel(pauses[1].id, 'another-chat'), false);
    assert.equal(delegatePauseService.cancel(pauses[1].id, 'orch-1'), true);
    assert.equal(delegatePauseService.list('orch-1').length, 1);
  });
});

test('a lifted pause resumes its chat once as the chat\'s conductor turn, with the paused turn\'s options', async () => {
  await withDatabase(async () => {
    const calls = mockGateway((call) => (call.path === '/route' ? { body: RESUME_ROUTE } : call.path === '/runs' ? { status: 201, body: { run_id: 77 } } : { body: { ok: true } }));
    const turns: Array<{ sessionId: string; userId: unknown; content: string; options: Record<string, unknown> }> = [];
    let busy = false;
    delegatePauseService.configure({ runDetachedTurn: async (input) => { turns.push(input); busy = true; return { started: true, error: null }; }, isBusy: () => busy });
    delegatePauseService.pause({ ...base, kind: 'conductor', sessionId: 'orch-1', engine: 'claude', model: 'fable', task: '랜딩 페이지', limitKind: 'model', blockedUntil: Date.now() + 60_000 });
    delegatePauseService.pause({ ...base, kind: 'subtask', sessionId: 'orch-1', role: '디자인', engine: 'gemini', model: 'neon', task: '시안', limitKind: 'model', blockedUntil: Date.now() + 60_000 });

    // not yet: nothing is sent
    await delegatePauseService.check();
    assert.equal(turns.length, 0);

    await delegatePauseService.check(Date.now() + 120_000);
    assert.equal(turns.length, 1);
    const [turn] = turns;
    assert.equal(turn.sessionId, 'orch-1');
    assert.equal(turn.userId, 1);
    assert.match(turn.content, /^\[재개\][\s\S]*랜딩 페이지[\s\S]*'디자인'\(Gemini neon\) 작업: 시안/);
    // the paused turn's own composer options; the payload is the gateway's resume route, as an orchestration turn
    assert.equal(turn.options.model, 'fable');
    assert.equal(turn.options.permissionMode, 'acceptEdits');
    const aidev = turn.options.aidev as Record<string, unknown>;
    assert.equal(aidev.runId, 77);
    assert.equal(aidev.delegation, true);
    assert.equal(aidev.strictModel, true);
    assert.deepEqual(aidev.roles, RESUME_ROUTE.orchestration.roles);
    assert.deepEqual(aidev.lessons, ['css → use tokens']);
    const route = calls.find((call) => call.path === '/route');
    assert.equal(route?.body?.resume, true);
    assert.equal(route?.body?.sessionId, 'orch-1');
    assert.deepEqual(calls.find((call) => call.path === '/runs')?.body, { session_id: 'orch-1', agent_id: 5, agent_version: 3, engine: 'claude', model: 'best', effort: 'high', depth: 3, task_kind: 'feature' });
    assert.equal(delegatePausesDb.count(), 0);
    assert.ok(calls.some((call) => call.path === '/notify-event' && call.body?.code === 'delegate.resumed'));
  });
});

test('a busy chat is tried again later; a chat that is no orchestration chat any more drops its pauses; expired pauses go', async () => {
  await withDatabase(async () => {
    let routeStatus = 200;
    const calls = mockGateway((call) => (call.path === '/route' ? (routeStatus === 200 ? { body: RESUME_ROUTE } : { status: 409, body: { error: 'not an orchestration chat' } }) : call.path === '/runs' ? { status: 201, body: { run_id: 78 } } : { body: { ok: true } }));
    const turns: unknown[] = [];
    let busy = true;
    delegatePauseService.configure({ runDetachedTurn: async (input) => { turns.push(input); return { started: true, error: null }; }, isBusy: () => busy });
    delegatePauseService.pause({ ...base, kind: 'conductor', sessionId: 'orch-1', engine: 'claude', model: 'opus', task: 'x', limitKind: 'model', blockedUntil: Date.now() - 1 });

    await delegatePauseService.check();
    assert.equal(turns.length, 0);
    assert.equal(calls.filter((call) => call.path === '/route').length, 0);
    assert.equal(delegatePausesDb.count(), 1);

    busy = false;
    routeStatus = 409;
    await delegatePauseService.check();
    assert.equal(turns.length, 0);
    assert.equal(delegatePausesDb.count(), 0);
    // dropped, but not silently: the user is told the work will not go on by itself
    assert.ok(calls.some((call) => call.path === '/notify-event' && call.body?.code === 'delegate.dropped'));

    delegatePauseService.pause({ ...base, kind: 'conductor', sessionId: 'orch-1', engine: 'claude', model: 'opus', task: 'y', limitKind: 'model', blockedUntil: Date.now() + 3600_000 });
    await delegatePauseService.check(Date.now() + 9 * 24 * 3600_000);
    assert.equal(delegatePausesDb.count(), 0);
    assert.ok(calls.some((call) => call.path === '/notify-event' && call.body?.code === 'delegate.expired'));
  });
});

test('a conductor turn a restart cut resumes its chat as "서버 재시작으로 중단됨"; one still running, or one that ended, does not', async () => {
  const text = resumeMessage([{ kind: 'interrupted', role: null, engine: 'claude', model: 'fable', task: '7단계까지 진행해', last_report: null }] as never);
  assert.match(text, /^\[재개\] 서버 재시작으로 중단됨/);
  assert.match(text, /끊긴 턴의 명령: 7단계까지 진행해/);

  await withDatabase(async () => {
    mockGateway((call) => (call.path === '/route' ? { body: RESUME_ROUTE } : call.path === '/runs' ? { status: 201, body: { run_id: 79 } } : { body: { ok: true } }));
    const turns: Array<{ content: string; options: Record<string, unknown> }> = [];
    let busy = false;
    delegatePauseService.configure({ runDetachedTurn: async (input) => { turns.push(input); busy = true; return { started: true, error: null }; }, isBusy: () => busy });
    const running = { sessionId: 'orch-1', userId: 1, parentRunId: 60, engine: 'claude', model: 'fable', effort: 'high', task: '7단계까지 진행해', resumeOptions: base.resumeOptions };

    // a turn of this process is running: recorded, not a pause the card shows, not resumed
    delegatePauseService.markRunning(running);
    assert.equal(delegatePausesDb.count(), 1);
    assert.equal(delegatePauseService.list('orch-1').length, 0);
    await delegatePauseService.check();
    assert.equal(turns.length, 0);
    // it ended normally: nothing left
    delegatePauseService.clearRunning('orch-1');
    assert.equal(delegatePausesDb.count(), 0);

    // the server shut down mid-turn: the record outlives the shutdown's own ending of the turn …
    delegatePauseService.markRunning(running);
    delegatePauseService.close();
    delegatePauseService.clearRunning('orch-1');
    assert.equal(delegatePausesDb.count(), 1);
    // … and the next process (the record predates it) resumes the chat once
    getConnection().prepare('UPDATE delegate_pauses SET created_at = 0').run();
    delegatePauseService.configure({ runDetachedTurn: async (input) => { turns.push(input); busy = true; return { started: true, error: null }; }, isBusy: () => busy });
    await delegatePauseService.check();
    assert.equal(turns.length, 1);
    assert.match(turns[0].content, /^\[재개\] 서버 재시작으로 중단됨[\s\S]*7단계까지 진행해/);
    assert.equal(turns[0].options.permissionMode, 'acceptEdits');
    assert.equal(delegatePausesDb.count(), 0);
  });
});

test('the chat list sees a chat paused on a limit or resuming after a restart, not one whose conductor turn runs now', async () => {
  await withDatabase(async () => {
    sessionsDb.createAppSession('orch-2', 'claude', '/workspace/demo', 'demo 2');
    delegatePauseService.configure({ runDetachedTurn: async () => ({ started: false, error: null }), isBusy: () => true });
    const running = { sessionId: 'orch-1', userId: 1, parentRunId: 60, engine: 'claude', model: 'fable', effort: 'high', task: 'go', resumeOptions: base.resumeOptions };
    delegatePauseService.markRunning(running);
    assert.deepEqual(delegatePauseService.waitingChats(), []);

    // the record predates this process: the turn was cut and resumes
    getConnection().prepare('UPDATE delegate_pauses SET created_at = 0').run();
    assert.deepEqual(delegatePauseService.waitingChats().map((chat) => [chat.sessionId, chat.kind]), [['orch-1', 'resuming']]);

    mockGateway(() => ({ body: { ok: true } }));
    delegatePauseService.pause({ ...base, kind: 'subtask', sessionId: 'orch-2', role: '디자인', engine: 'gemini', model: 'gemini-4-neon', task: '시안', limitKind: 'account', blockedUntil: 4_000_000_000_000 });
    const waiting = new Map(delegatePauseService.waitingChats().map((chat) => [chat.sessionId, chat]));
    assert.equal(waiting.get('orch-2')?.kind, 'paused');
    assert.equal(waiting.get('orch-2')?.until, 4_000_000_000_000);
    assert.match(waiting.get('orch-2')?.detail ?? '', /'디자인'\(Gemini gemini-4-neon\) 한도/);
  });
});
