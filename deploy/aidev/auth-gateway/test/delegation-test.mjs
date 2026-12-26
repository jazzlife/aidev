// Orchestration (docs/aidev/ORCHESTRATION-PLAN.md): with the operator switch off, or in a chat started without the toggle,
// nothing changes (§13.1 OR-40/41/41b); in a chat started with it, the conductor and roles the user named are kept, a
// sub-task is routed with no side effect and recorded only, and a usage limit gets no other-engine proposal (§13.2).
//   npm run build && node test/delegation-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-delegation-'));
const { openStore } = await import('../dist/store.js');
const { seedAgents } = await import('../dist/seed-agents.js');
const { route } = await import('../dist/routing.js');
const { createAidevApi } = await import('../dist/aidev-api.js');
const { asksConducting, namesModels, nameDictionary, resolveName } = await import('../dist/orchestration.js');
const store = openStore(path.join(dir, 'auth.db'));
store.seedAgents(seedAgents);
await store.add('alice', 'pw1234pw', 'u' + 'a'.repeat(24), 1);
await store.add('bob', 'pw1234pw', 'u' + 'b'.repeat(24), 1);
const uid = store.account('alice').id;
const bobId = store.account('bob').id;
store.setEnginePriority(uid, ['claude', 'codex', 'gemini']);
// jazzlife's Gemini list as agy gave it on 2026-12-09 (§2)
store.setUserEngineModels(uid, 'gemini', ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5', 'claude-sonnet-5-5'].map((model) => ({ model, efforts: ['low', 'medium', 'high'] })), 'gemini-4-neon');

const laya = { status: {}, predict: async (_s, questions) => {
  const answers = {};
  for (const [id, q] of Object.entries(questions)) {
    if (id === 'depth') answers[id] = { score: 2 };
    else if (id === 'task_kind') answers[id] = { choice: 'implement', probabilities: { implement: 0.9 }, confidence: 0.9 };
    else if (q.type === 'noul') answers[id] = { noul: 0.05 };
    else if (q.type === 'choice') { const k = Object.keys(q.criteria)[0]; answers[id] = { choice: k, probabilities: { [k]: 0.9 }, confidence: 0.9 }; }
    else answers[id] = { score: 0 };
  }
  return { answers, latency_ms: 1, device: 'mock' };
} };
let roleAssignCalls = 0; let roleAssignAnswer = null; let judgeCalls = 0; let judgedCommand = null; let curateCalls = 0; let verifyCalls = 0;
const runtimeFetch = async (_s, p, init = {}) => {
  if (p.startsWith('/api/providers/') && p.endsWith('/auth/status')) return Response.json({ data: { authenticated: true } });
  if (p === '/api/aidev-tools/specialist-judge') { judgeCalls += 1; judgedCommand = JSON.parse(init.body).command; return Response.json({ data: { agent: 'frontend-react', fit: 0.9, reason: 'react ui', new: null, question: null, level: 2, continues: false, current_fit: null, engine: 'claude' } }); }
  if (p === '/api/aidev-tools/role-assign') { roleAssignCalls += 1; return Response.json({ success: true, data: roleAssignAnswer }); }
  if (p === '/api/aidev-tools/curate') { curateCalls += 1; return Response.json({ data: { candidate: null } }); }
  if (p === '/api/aidev-tools/verify') { verifyCalls += 1; return Response.json({ data: { verdict: 'pass', summary: 'ok', checked: [], issues: [], engine: 'codex', model: 'x' } }); }
  return Response.json({}, { status: 404 });
};
const api = createAidevApi({ store, laya, runtimeFetch, json: (res, status, body) => { res.status = status; res.body = body; }, push: { sendToUser: async () => ({ delivered: 0 }) }, isOnline: () => false });
const sessionOf = (id, username) => ({ user: { id, username, runtime: 'u' + username[0].repeat(24) }, sid: 's1' });
const call = async (method, p, body, session = sessionOf(uid, 'alice')) => {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []); req.method = method; req.headers = {};
  const res = {}; await api.handle(req, res, new URL(`http://gw${p}`), session); return res;
};
const count = (sql, ...args) => store.db.prepare(sql).get(...args).n;
const FABLE_COMMAND = 'fable이 지휘하에 디자인은 neon이 하고 코드작업은 opus가 한다. 로그인 화면을 새로 만들어줘';
const READING = { conductor: { name: 'fable' }, roles: [{ role: '디자인', name: 'neon' }, { role: '코드작업', name: 'opus' }] };
roleAssignAnswer = READING;

// ---- names (§4.2, §4.3) --------------------------------------------------------------------------------------------
const dictionary = nameDictionary(store, uid);
assert.ok(namesModels(FABLE_COMMAND, dictionary), 'fable/neon/opus are names');
assert.ok(!namesModels('콘솔 로그를 확인해줘', dictionary), '"콘솔" is no "솔"');
assert.ok(!namesModels('solution 폴더 정리', dictionary), 'a word containing sol is no name');
assert.ok(namesModels('구현은 솔이 해', dictionary));
assert.ok(asksConducting('opus의 지휘하에 gemini가 Lakmon을 최적화해', dictionary), 'a conductor and a worker named');
assert.ok(!asksConducting('지휘자 화면을 만들어줘', dictionary), 'no model named');
assert.ok(!asksConducting('opus로 로그인 화면을 만들어줘', dictionary), 'a model, but no one conducts');
// 2026-12-14: a long brief's design word and a model name far apart are no ask
assert.ok(!asksConducting(`Restrained orchestration of light. ${'장면 묘사. '.repeat(40)}Do not add excessive neon strips.`, dictionary), 'the word and the name far apart');
assert.deepEqual(resolveName(store, uid, 'neon').spec, { engine: 'gemini', model: 'gemini-neon' }, 'neon: the family before its orchestrator variant');
assert.deepEqual(resolveName(store, uid, 'gemini-4-neon').spec, { engine: 'gemini', model: 'gemini-4-neon' }, 'a version named exactly runs that version');
assert.deepEqual(resolveName(store, uid, 'opus').spec, { engine: 'claude', model: 'opus' }, 'opus: Claude\'s own');
assert.deepEqual(resolveName(store, uid, 'opus', 'gemini').spec, { engine: 'gemini', model: 'claude-opus' }, 'opus on Gemini when the user said so');
assert.deepEqual(resolveName(store, uid, '페이블').spec, { engine: 'claude', model: 'best' });
assert.deepEqual(resolveName(store, uid, 'orchestrator').spec, { engine: 'gemini', model: 'gemini-pro-orchestrator' });
assert.ok('note' in resolveName(store, uid, 'krypton'), 'an unknown name is a note, not a guess');
console.log('PASS names');

// ---- OR-40: the switch off — nothing changes, whatever the app sends ----------------------------------------------------
let res = await call('GET', '/api/aidev/engines');
assert.equal(res.status, 200); assert.equal('delegation_allowed' in res.body, false, 'no new field while off');
const plainKeys = Object.keys((await call('POST', '/api/aidev/route', { text: FABLE_COMMAND })).body).sort();
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, orchestration: true });
assert.equal(res.status, 200); assert.equal('orchestration' in res.body, false);
assert.deepEqual(Object.keys(res.body).sort(), plainKeys, 'the same response fields as without the flag');
// a long first brief (2026-12-14: 50 608 characters got 400 and ran unrouted, off its pin) is routed whole — its asks come
// last — with the user's pin
const LONG_BRIEF = `${'장면 묘사. '.repeat(10_000)}\n${FABLE_COMMAND}`;
res = await call('POST', '/api/aidev/route', { text: LONG_BRIEF, preferEngine: 'codex', model: 'astra' });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.plan.engine, 'codex'); assert.equal(res.body.plan.model, 'astra');
assert.equal(judgedCommand, LONG_BRIEF, 'the judge reads the whole brief, its last lines included');
assert.equal(roleAssignCalls, 0, 'no role-assign turn');
assert.equal(count('SELECT COUNT(*) AS n FROM decision_log WHERE orchestration IS NOT NULL'), 0);
// admin mode leaves out a non-admin account
store.kvSet('delegation', 'admin');
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, orchestration: true });
assert.equal('orchestration' in res.body, false, 'admin mode: a user account stays as it was'); assert.equal(roleAssignCalls, 0);
console.log('PASS OR-40 switch off / not allowed');

// ---- the toggle: a new chat started with it (§4.0) ------------------------------------------------------------------------
store.setRole('alice', 'admin');
res = await call('GET', '/api/aidev/engines');
assert.equal(res.body.delegation_allowed, true);
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, orchestration: true });
assert.equal(roleAssignCalls, 1, 'names in the command → one role-assign turn');
assert.deepEqual(res.body.orchestration.conductor, { engine: 'claude', model: 'best', effort: null });
assert.deepEqual(res.body.orchestration.roles, { 디자인: { engine: 'gemini', model: 'gemini-neon', effort: null }, 코드작업: { engine: 'claude', model: 'opus', effort: null } });
assert.equal(res.body.orchestration.strict_model, true, 'Fable named → no Opus fallback');
assert.deepEqual([res.body.plan.engine, res.body.plan.model], ['claude', 'best'], res.body.plan.reason.join(' | '));
const firstDecision = res.body.decision_id;
assert.ok(store.db.prepare('SELECT orchestration FROM decision_log WHERE id=?').get(firstDecision).orchestration, 'the decision is marked');
// the run is created before the chat has an id; the runtime's end report attaches it and the chat becomes an orchestration chat
const conductorRun = (await call('POST', '/api/aidev/runs', { decision_id: firstDecision, agent_id: res.body.agent.id, engine: 'claude', model: 'best', effort: 'xhigh', depth: 2 })).body.run_id;
assert.equal(count('SELECT COUNT(*) AS n FROM session_orchestration'), 0, 'nothing stored before the chat has an id');
res = await call('PATCH', `/api/aidev/runs/${conductorRun}/outcome`, { exit_code: 0, session_id: 'chat-o', verify: false });
assert.equal(res.status, 200);
res = await call('GET', '/api/aidev/session-settings/chat-o');
assert.deepEqual(res.body.orchestration.roles.디자인, { engine: 'gemini', model: 'gemini-neon', effort: null }, 'stored with the chat');
// the chat's last run comes with its settings: the router bar shows it after a reload
assert.deepEqual([res.body.last_run.engine, res.body.last_run.model, res.body.last_run.effort], ['claude', 'best', 'xhigh']);
assert.ok(res.body.last_run.agent && res.body.last_run.finished_at, JSON.stringify(res.body.last_run));
assert.equal((await call('GET', '/api/aidev/session-settings/chat-none')).body.last_run, null, 'a chat with no run has none');
// the chat's next command: no names → no role-assign turn; the conductor's model holds
res = await call('POST', '/api/aidev/route', { text: '이제 회원가입 화면도', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.equal(roleAssignCalls, 1, 'no names → no turn');
assert.ok(res.body.orchestration, 'an orchestration chat stays one'); assert.equal(res.body.plan.model, 'best', 'the named conductor model holds');
// a role named again replaces it; a conductor on another engine is refused in an ongoing chat
roleAssignAnswer = { conductor: { name: 'neon' }, roles: [{ role: '디자인', name: 'carbon' }] };
res = await call('POST', '/api/aidev/route', { text: '디자인은 carbon이 하고 지휘는 neon이 해', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.equal(res.body.orchestration.roles.디자인.model, 'gemini-carbon');
assert.equal(res.body.orchestration.conductor.model, 'best', 'the chat keeps its engine');
assert.ok(res.body.orchestration.notes.some((note) => note.includes('새 채팅')), res.body.orchestration.notes.join(' | '));
// several models named for one role ("opus, astra, neon이 상의해서 계획"): one role per model, every one of them kept;
// the role named again with one model replaces all of them
roleAssignAnswer = { conductor: null, roles: [{ role: '계획', name: 'opus' }, { role: '계획', name: 'astra' }, { role: '계획', name: 'neon' }] };
res = await call('POST', '/api/aidev/route', { text: 'opus, astra, neon이 상의해서 계획을 세워', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.deepEqual(['계획(opus)', '계획(astra)', '계획(neon)'].map((role) => res.body.orchestration.roles[role]?.model), ['opus', 'astra', 'gemini-neon'], JSON.stringify(res.body.orchestration.roles));
assert.equal('계획' in res.body.orchestration.roles, false);
// the same models sharing several jobs share one ("기능과 UI 등 모든 부분을 opus와 astra가 상의해": one consultation, two agents)
const joint = () => Object.keys(res.body.orchestration.roles).filter((role) => role.includes('(')).sort();
const pair = (...jobs) => jobs.flatMap((role) => [{ role, name: 'opus' }, { role, name: 'astra' }]);
roleAssignAnswer = { conductor: null, roles: [...pair('설계', '기능 설계', 'UI 설계'), { role: '테스트', name: 'astra' }] };
res = await call('POST', '/api/aidev/route', { text: '기능과 UI 모두 opus와 astra가 상의하고 테스트는 astra가 해', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.deepEqual(joint(), ['계획(astra)', '계획(neon)', '계획(opus)', '설계(astra)', '설계(opus)'], 'another set of models keeps its own job');
assert.equal(res.body.orchestration.roles.테스트.model, 'astra', 'a job of one model stays');
// a later consultation of the same models takes the earlier one's place
roleAssignAnswer = { conductor: null, roles: pair('배포 계획') };
res = await call('POST', '/api/aidev/route', { text: 'opus와 astra가 배포 계획을 상의해', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.deepEqual(joint(), ['계획(astra)', '계획(neon)', '계획(opus)', '배포 계획(astra)', '배포 계획(opus)']);
roleAssignAnswer = { conductor: null, roles: [{ role: '계획', name: 'neon' }] };
res = await call('POST', '/api/aidev/route', { text: '계획은 neon이 해', sessionId: 'chat-o', sessionEngine: 'claude' });
assert.deepEqual(Object.keys(res.body.orchestration.roles).filter((role) => role.startsWith('계획')), ['계획']);
roleAssignAnswer = READING;
// clearing another chat setting never removes the orchestration (its own table)
await call('PUT', '/api/aidev/session-settings/chat-o', { claude: 'high' });
await call('DELETE', '/api/aidev/session-settings/chat-o');
assert.ok((await call('GET', '/api/aidev/session-settings/chat-o')).body.orchestration, 'still an orchestration chat');
console.log('PASS toggle: stored once, roles kept, conductor fixed');

// ---- a new chat's run gets its chat when its first turn starts (the runtime), not only at its end -----------------------
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, orchestration: true });
const longRun = (await call('POST', '/api/aidev/runs', { decision_id: res.body.decision_id, agent_id: res.body.agent.id, engine: 'claude', model: 'best', effort: 'xhigh' })).body.run_id;
assert.equal((await call('PUT', `/api/aidev/runs/${longRun}/session`, { session_id: 'chat-long' })).status, 200);
res = await call('GET', '/api/aidev/session-settings/chat-long');
assert.ok(res.body.orchestration, 'an orchestration chat while its first turn still runs');
assert.deepEqual([res.body.last_run.model, res.body.last_run.finished_at], ['best', null], 'its run, still running');
assert.equal((await call('PUT', `/api/aidev/runs/${longRun}/session`, { session_id: 'chat-long' })).status, 200, 'the same chat again: a no-op');
assert.equal((await call('PUT', `/api/aidev/runs/${longRun}/session`, { session_id: 'chat-other' })).status, 409, 'another chat never takes it');
res = await call('PATCH', `/api/aidev/runs/${longRun}/outcome`, { exit_code: 0, session_id: 'chat-long', verify: false });
assert.equal(res.status, 200, 'its end report still settles it');
console.log('PASS run attached at its first turn');

// ---- OR-41 / OR-41b: a chat started without the toggle never becomes one ---------------------------------------------------
res = await call('POST', '/api/aidev/route', { text: '계산기 만들어줘' });
const plainRun = (await call('POST', '/api/aidev/runs', { decision_id: res.body.decision_id, session_id: 'chat-n', agent_id: res.body.agent.id, engine: 'claude' })).body.run_id;
await call('PATCH', `/api/aidev/runs/${plainRun}/outcome`, { exit_code: 0, session_id: 'chat-n', verify: false });
const callsBefore = roleAssignCalls;
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, sessionId: 'chat-n', sessionEngine: 'claude', orchestration: true });
assert.equal('orchestration' in res.body, false, 'a plain chat stays plain'); assert.equal(roleAssignCalls, callsBefore, 'not even a role-assign turn');
assert.equal('orchestration' in (await call('GET', '/api/aidev/session-settings/chat-n')).body, false);
// a chat whose first run was cut in (no end report) adopts on its next send with an id
res = await call('POST', '/api/aidev/route', { text: FABLE_COMMAND, orchestration: true });
const cutDecision = res.body.decision_id;
await call('POST', '/api/aidev/runs', { decision_id: cutDecision, agent_id: res.body.agent.id, engine: 'claude' });
res = await call('POST', '/api/aidev/route', { text: '둘째 명령', sessionId: 'chat-cut', sessionEngine: 'claude', orchestration: true, orchestrationDecision: cutDecision });
assert.ok(res.body.orchestration, 'adopted on the send with an id');
assert.equal(res.body.orchestration.roles.코드작업?.model, 'opus', 'with the roles its first command named');
assert.equal(res.body.plan.model, 'best', 'and its conductor');
// a new chat whose first command asks for a conductor starts as one without the toggle; an ongoing plain chat does not
roleAssignAnswer = { conductor: { name: 'opus' }, roles: [{ role: '최적화', name: 'gemini' }] };
res = await call('POST', '/api/aidev/route', { text: 'opus의 지휘하에 gemini가 Lakmon을 최적화해' });
assert.deepEqual(res.body.orchestration?.conductor, { engine: 'claude', model: 'opus', effort: null }, 'asked for a conductor → an orchestration turn');
const askedRun = (await call('POST', '/api/aidev/runs', { decision_id: res.body.decision_id, agent_id: res.body.agent.id, engine: 'claude', model: 'opus' })).body.run_id;
await call('PUT', `/api/aidev/runs/${askedRun}/session`, { session_id: 'chat-asked' });
assert.ok((await call('GET', '/api/aidev/session-settings/chat-asked')).body.orchestration, 'the chat became an orchestration chat');
res = await call('POST', '/api/aidev/route', { text: 'opus의 지휘하에 gemini가 Lakmon을 최적화해', sessionId: 'chat-n', sessionEngine: 'claude' });
assert.equal('orchestration' in res.body, false, 'an ongoing plain chat stays plain');
res = await call('POST', '/api/aidev/route', { text: 'opus의 지휘하에 gemini가 Lakmon을 최적화해', preferEngine: 'codex', model: 'astra' });
assert.equal('orchestration' in res.body, false, 'a new chat the user pinned to one model stays a single-model chat');
assert.deepEqual([res.body.plan.engine, res.body.plan.model], ['codex', 'astra']);
roleAssignAnswer = READING;
console.log('PASS OR-41 plain chats stay plain; a new chat asking for a conductor starts as one');

// ---- an orchestration chat keeps its engine: no switch_back, a limit pauses instead (§4.0) ----------------------------------
const limited = { claude: { allowed: true, authenticated: true, limited_until: Date.now() + 3600_000 }, codex: { allowed: true, authenticated: true }, gemini: { allowed: true, authenticated: true } };
let r = await route(store, laya, uid, limited, { text: '계속', sessionId: 'chat-x', sessionEngine: 'claude' });
assert.equal(r.plan.switch_back?.engine, 'codex', 'a plain chat moves on as before');
r = await route(store, laya, uid, limited, { text: '계속', sessionId: 'chat-x', sessionEngine: 'claude' }, { orchestration: { conductor: Promise.resolve(null) } });
assert.equal(r.plan.switch_back, null, 'an orchestration chat stays');
console.log('PASS conductor engine fixed');

// ---- sub-tasks (§6.1): routed with no side effect, recorded only, never part of the chat ------------------------------------
const tables = () => ({ decisions: count('SELECT COUNT(*) AS n FROM decision_log'), examples: count('SELECT COUNT(*) AS n FROM agent_examples'), judge: count('SELECT COUNT(*) AS n FROM judge_cache'), queue: count('SELECT COUNT(*) AS n FROM create_queue') });
const before = tables();
res = await call('POST', '/api/aidev/route', { text: '로그인 화면 시안을 만들어', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun, role: '디자인' } });
assert.equal(res.body.status, 'ok', JSON.stringify(res.body));
assert.deepEqual([res.body.plan.engine, res.body.plan.model], ['gemini', 'gemini-carbon'], 'the role named by the user');
assert.equal(res.body.agent.name, 'frontend-react', 'the specialist judge picked it');
assert.ok(res.body.agent.definition.prompt.length > 0);
// a per-model role of a job merged into another keeps its model when the conductor still calls it by its old name
res = await call('POST', '/api/aidev/route', { text: '악보 화면 구현', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun, role: '기능 설계(astra)' } });
assert.deepEqual([res.body.plan.engine, res.body.plan.model], ['codex', 'astra'], JSON.stringify(res.body));
res = await call('POST', '/api/aidev/route', { text: '폼 검증 로직 구현', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun, role: '코드작업', agent: 'backend-node' } });
assert.deepEqual([res.body.plan.engine, res.body.plan.model, res.body.agent.name], ['claude', 'opus', 'backend-node'], 'the conductor\'s pick of specialist');
res = await call('POST', '/api/aidev/route', { text: '테스트 작성', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun, depth: 1 } });
assert.equal(res.body.plan.engine, 'claude', 'no role → the conductor\'s engine');
assert.deepEqual(tables(), before, 'no decision, example, judge cache or create-queue row');
// another account's run, or a plain chat's, is no parent
store.setRole('bob', 'admin');
assert.equal((await call('POST', '/api/aidev/route', { text: 'x', subtask: { parent_run_id: conductorRun } }, sessionOf(bobId, 'bob'))).body.status, 'refused', 'another account\'s run');
assert.equal((await call('POST', '/api/aidev/route', { text: 'x', sessionId: 'chat-n', subtask: { parent_run_id: plainRun } })).body.status, 'unavailable');
assert.equal((await call('POST', '/api/aidev/runs', { parent_run_id: plainRun, engine: 'claude' })).status, 400);
// the sub-run: no chat of its own, a record only
const agentId = store.agent(uid, 'frontend-react').id;
const child = (await call('POST', '/api/aidev/runs', { parent_run_id: conductorRun, session_id: 'chat-o', agent_id: agentId, engine: 'gemini', model: 'gemini-4-carbon', depth: 2 })).body.run_id;
assert.equal(store.run(uid, child).session_id, null); assert.equal(store.run(uid, child).parent_run_id, conductorRun);
const lessonsBefore = count('SELECT COUNT(*) AS n FROM lessons');
res = await call('PATCH', `/api/aidev/runs/${child}/outcome`, { exit_code: 1, verify: false });
await new Promise((resolve) => setTimeout(resolve, 30));
assert.deepEqual([res.body.next, res.body.verifying, store.run(uid, child).outcome, store.run(uid, child).session_id], [null, false, 'fail', null]);
assert.equal(curateCalls, 0, 'no lesson curated'); assert.equal(count('SELECT COUNT(*) AS n FROM lessons'), lessonsBefore);
assert.equal(store.lastRunForSession(uid, 'chat-o').id, conductorRun, 'the chat\'s last run is still the conductor\'s');
// at most 60 sub-runs per conductor run
for (let i = 1; i < 60; i++) await call('POST', '/api/aidev/runs', { parent_run_id: conductorRun, engine: 'claude' });
assert.equal((await call('POST', '/api/aidev/runs', { parent_run_id: conductorRun, engine: 'claude' })).status, 409);
assert.equal((await call('POST', '/api/aidev/route', { text: 'x', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun } })).body.status, 'refused');
console.log('PASS sub-tasks');

// ---- a signed-out role engine is unavailable; a limited one answers `limited` (§7.2, §7.6) ----------------------------------
const second = (await call('POST', '/api/aidev/runs', { session_id: 'chat-o', agent_id: agentId, engine: 'claude', model: 'best', depth: 2 })).body.run_id;
store.setEngineStatus(uid, 'gemini', false, 'not signed in');
res = await call('POST', '/api/aidev/route', { text: '시안', sessionId: 'chat-o', subtask: { parent_run_id: second, role: '디자인' } });
assert.equal(res.body.status, 'unavailable'); assert.match(res.body.message, /로그인/);
store.setEngineStatus(uid, 'gemini', true, null);
const refusedRun = store.addRun({ userId: uid, sessionId: 'chat-other', agentId, engine: 'claude', model: 'opus', depth: 2 });
store.updateRun(uid, refusedRun, { exitCode: 1, outcome: 'fail', usageLimitResetsAt: Date.now() + 30 * 60_000 });
res = await call('POST', '/api/aidev/route', { text: '구현', sessionId: 'chat-o', subtask: { parent_run_id: second, role: '코드작업' } });
assert.equal(res.body.status, 'limited'); assert.ok(res.body.limited_until > Date.now());
console.log('PASS unavailable / limited');

// ---- §7.3: an orchestration chat's limit gets no other-engine proposal; a plain chat's still does ---------------------------
res = await call('PATCH', `/api/aidev/runs/${second}/outcome`, { exit_code: 1, session_id: 'chat-o', usage_limit: { type: 'five_hour', resets_at: Date.now() + 3600_000 } });
assert.equal(res.body.next, null, 'paused, not moved');
const plainLimited = (await call('POST', '/api/aidev/runs', { session_id: 'chat-n', agent_id: agentId, engine: 'claude', model: 'opus', depth: 2 })).body.run_id;
res = await call('PATCH', `/api/aidev/runs/${plainLimited}/outcome`, { exit_code: 1, session_id: 'chat-n', usage_limit: { type: 'five_hour', resets_at: Date.now() + 3600_000 } });
assert.equal(res.body.next?.action, 'switch_engine', 'a plain chat as before');
console.log('PASS limit handling');

// ---- resume (§7.5) ------------------------------------------------------------------------------------------------------------
res = await call('POST', '/api/aidev/route', { text: '[재개] 이어서 진행하세요', sessionId: 'chat-o', resume: true });
assert.equal(res.status, 200); assert.deepEqual([res.body.plan.engine, res.body.plan.model, res.body.decision_id], ['claude', 'best', null]);
assert.equal(res.body.orchestration.strict_model, true);
assert.equal((await call('POST', '/api/aidev/route', { text: '[재개]', sessionId: 'chat-n', resume: true })).status, 409, 'only an orchestration chat resumes');
console.log('PASS resume');

// ---- switched off again: every orchestration chat is a plain chat at once ------------------------------------------------------
store.kvSet('delegation', 'off');
assert.equal('orchestration' in (await call('GET', '/api/aidev/session-settings/chat-o')).body, false);
assert.equal('orchestration' in (await call('POST', '/api/aidev/route', { text: '계속', sessionId: 'chat-o', sessionEngine: 'claude' })).body, false);
assert.equal((await call('POST', '/api/aidev/route', { text: 'x', sessionId: 'chat-o', subtask: { parent_run_id: conductorRun } })).body.status, 'unavailable');
assert.equal((await call('POST', '/api/aidev/route', { text: '[재개]', sessionId: 'chat-o', resume: true })).status, 409);
console.log('PASS switch off again');

store.db.close();
console.log('delegation: all checks passed');
