import assert from 'node:assert/strict';
import test from 'node:test';

import { buildOpenCodeAidevConfig, composeAgentInstructions, sanitizeAidevOptions } from '@/modules/aidev-tools/aidev-tools.service.js';

const validTurn = {
  runId: 12,
  agent: {
    name: 'frontend-react',
    version: 3,
    description: 'React specialist',
    prompt: 'You are a React 19 expert. Verify with tsc.',
    tools: ['Read', 'Edit', 'Bash', 'mcp__aidev-tools__aidev_decide', 'bad tool name!'],
    model: 'sonnet',
    maxTurns: 20,
    skills: ['frontend-module-standards', 'Not Valid'],
    mcpServers: { 'my-docs': { command: 'npx', args: ['docs-mcp'], env: { API_KEY: 'x', 'bad-key': 'y' } }, 'remote-docs': { url: 'https://example.com/mcp' }, 'evil': 'string' },
  },
  lessons: ['shader renders black → check pass tags', 42],
  knowledgeDigest: '### URP 17\nUse Blitter.',
  engine: 'claude',
  model: 'sonnet',
  effort: 'high',
  target: { id: 4, name: 'mac-studio', platform: 'macos', tags: ['xcode'], capabilities: { node: '22' } },
  device: { serial: 'R3CN11', tool: 'adb', source: 'laya' },
  scope: { depth: 2, taskKind: 'implement', risk: 1, remoteAction: 'test' },
  extra: 'dropped',
};

test('sanitizeAidevOptions keeps whitelisted fields and drops invalid entries', () => {
  const clean = sanitizeAidevOptions(validTurn);
  assert.ok(clean);
  assert.equal(clean.runId, 12);
  assert.equal(clean.agent.name, 'frontend-react');
  assert.deepEqual(clean.agent.tools, ['Read', 'Edit', 'Bash', 'mcp__aidev-tools__aidev_decide']);
  assert.deepEqual(clean.agent.skills, ['frontend-module-standards']);
  assert.deepEqual(Object.keys(clean.agent.mcpServers ?? {}), ['my-docs', 'remote-docs']);
  assert.deepEqual((clean.agent.mcpServers as Record<string, { env?: Record<string, string> }>)['my-docs'].env, { API_KEY: 'x' });
  assert.deepEqual(clean.lessons, ['shader renders black → check pass tags']);
  assert.equal(clean.target?.name, 'mac-studio');
  assert.equal(clean.scope.remoteAction, 'test');
  assert.deepEqual(clean.device, { serial: 'R3CN11', tool: 'adb' });
  assert.equal(sanitizeAidevOptions({ ...validTurn, device: { serial: 'x; rm -rf /', tool: 'adb' } })?.device, null);
  assert.equal(sanitizeAidevOptions({ ...validTurn, device: { serial: 'A1', tool: 'fastboot' } })?.device, null);
  assert.equal((clean as Record<string, unknown>).extra, undefined);
});

test('sanitizeAidevOptions rejects payloads without a usable agent', () => {
  assert.equal(sanitizeAidevOptions(null), null);
  assert.equal(sanitizeAidevOptions({ agent: { name: 'Bad Name', prompt: 'x'.repeat(30) } }), null);
  assert.equal(sanitizeAidevOptions({ agent: { name: 'ok-name' } }), null);
});

test('sanitizeAidevOptions bounds sizes', () => {
  const clean = sanitizeAidevOptions({ agent: { name: 'big', prompt: 'p'.repeat(50000) }, lessons: Array.from({ length: 40 }, (_, index) => `l${index}`) });
  assert.ok(clean);
  assert.equal(clean.agent.prompt.length, 32000);
  assert.equal(clean.lessons.length, 20);
});

test('composeAgentInstructions includes prompt, lessons, knowledge, target and the decide hint', () => {
  const clean = sanitizeAidevOptions(validTurn);
  assert.ok(clean);
  const text = composeAgentInstructions(clean);
  assert.match(text, /# 전문 agent: frontend-react \(v3\)/);
  assert.match(text, /You are a React 19 expert/);
  assert.match(text, /얻은 교훈[\s\S]*- shader renders black/);
  assert.match(text, /검증된 최신 지식[\s\S]*Blitter/);
  assert.match(text, /원격 실행 대상[\s\S]*mac-studio[\s\S]*요청된 원격 작업: test/);
  assert.match(text, /대상 기기: adb serial `R3CN11`[\s\S]*adb -s R3CN11/);
  assert.match(text, /aidev_decide/);
  // the project's code is the worker's to read; a separate work in the same folder is not its material unless pointed to
  assert.match(text, /대화 경계[\s\S]*누가 만들었든 읽고 고친다[\s\S]*별개 작업의 결과물[\s\S]*사용자에게 묻는다/);
  // a question is answered, not taken as a go to start or resume work
  assert.match(text, /질문에는 답 먼저[\s\S]*답만 하고 턴을 끝낸다[\s\S]*시작·재개하지 않는다/);
});

test('buildOpenCodeAidevConfig: the routed agent as an OpenCode agent, its MCP servers in OpenCode\'s shape', () => {
  const { config, agent } = buildOpenCodeAidevConfig({ ...validTurn, engine: 'opencode' });
  assert.equal(agent, 'aidev-frontend-react');
  const entry = (config?.agent as Record<string, Record<string, unknown>>)['aidev-frontend-react'];
  assert.deepEqual([entry.mode, entry.steps], ['primary', 20]);
  assert.match(String(entry.prompt), /You are a React 19 expert/);
  assert.match(String(entry.prompt), /check pass tags/, 'lessons ride in the prompt');
  const mcp = config?.mcp as Record<string, Record<string, unknown>>;
  assert.deepEqual(mcp['my-docs'], { type: 'local', command: ['npx', 'docs-mcp'], environment: { API_KEY: 'x' }, enabled: true });
  assert.deepEqual(mcp['remote-docs'], { type: 'remote', url: 'https://example.com/mcp', enabled: true });
  // outside the platform (AIDEV_RUNTIME unset in tests) the aidev-tools server is not added
  assert.equal(mcp['aidev-tools'], undefined);
  // plan mode keeps OpenCode's plan agent: no custom agent, the agent's MCP servers still come
  const plan = buildOpenCodeAidevConfig({ ...validTurn, engine: 'opencode' }, { planMode: true });
  assert.equal(plan.agent, null); assert.equal(plan.config?.agent, undefined); assert.ok((plan.config?.mcp as Record<string, unknown>)['my-docs']);
  // nothing routed and no platform: nothing to inject
  assert.deepEqual(buildOpenCodeAidevConfig(undefined), { config: null, agent: null });
  // the engine survives sanitising now
  assert.equal(sanitizeAidevOptions({ ...validTurn, engine: 'opencode' })?.engine, 'opencode');
});

test('a turn without the orchestration flag sanitizes and composes exactly as before', () => {
  const clean = sanitizeAidevOptions(validTurn);
  assert.equal(clean && 'delegation' in clean, false);
  assert.equal('delegation' in sanitizeAidevOptions({ ...validTurn, delegation: 'yes', roles: { 디자인: { engine: 'gemini' } } })!, false);
  assert.doesNotMatch(composeAgentInstructions(clean!), /오케스트레이션|delegate_task/);
});

test('an orchestration turn carries the named roles to the conductor\'s instructions', () => {
  const clean = sanitizeAidevOptions({ ...validTurn, delegation: true, roles: { 디자인: { engine: 'gemini', model: 'gemini-4-neon', effort: null }, ' ': { engine: 'claude' }, 코드: { model: 'opus' } }, roleNotes: ['테스트: sol은 로그인이 풀려 있습니다'], strictModel: true });
  assert.deepEqual(clean?.delegation, { roles: { 디자인: { engine: 'gemini', model: 'gemini-4-neon', effort: null } }, notes: ['테스트: sol은 로그인이 풀려 있습니다'], strictModel: true });
  const text = composeAgentInstructions(clean!);
  assert.match(text, /## 오케스트레이션 — 너는 지휘자다/);
  assert.match(text, /- 디자인: Gemini gemini-4-neon/);
  assert.match(text, /- 테스트: sol은 로그인이 풀려 있습니다/);
  assert.match(text, /"paused"/);
  // the conductor hands each worker only its piece, always in a new sub-conversation
  assert.match(text, /필요한 것만 쓴다.*다른 역할의 작업과 보고 원문·로그·너의 추론은 넣지 않는다/);
  assert.match(text, /맡길 때마다 새 하위 대화로 시작한다/);
  // the conductor only conducts: a named role's work goes to that role even on the conductor's own model
  assert.match(text, /직접 작업하지 않고 지휘에만 집중한다/);
  assert.match(text, /그 역할의 모델이 너와 같아도 직접 하지 않는다/);
  // the conductor decides and commands: exact commands, investigation and verification are delegated, requests decided one by one
  assert.match(text, /task는 정확한 명령으로 쓴다: 목표, 대상 파일·경로, 할 일.*하지 말 것, 완료 기준/);
  assert.match(text, /네가 직접 하는 일은 결정·명령·사용자와의 소통뿐이다.*결과 검증도 모두 맡긴다/);
  assert.match(text, /그 일을 하지 않은 하위 에이전트에게 검증을 맡긴다/);
  assert.match(text, /"지휘자에게 요청"은 하나씩 결정한다.*승인받은 그 명령만 네가 실행한다/);
  assert.doesNotMatch(text, /직접 고치지 않는다|결과 확인\(파일 읽기/);
  assert.doesNotMatch(text, /여러 모델에게 함께 맡긴 것이다/);
  // one job given to several models: every one of them takes part
  const joint = composeAgentInstructions(sanitizeAidevOptions({ ...validTurn, delegation: true, roles: { '계획(opus)': { engine: 'claude', model: 'opus' }, '계획(astra)': { engine: 'codex', model: 'astra' }, 디자인: { engine: 'gemini' } } })!);
  assert.match(joint, /- 계획\(astra\): Codex astra/);
  assert.match(joint, /여러 모델에게 함께 맡긴 것이다: 그 일\(상의·계획\)에는 모두 참여시킨다/);
  // …in the consultation only: the work that follows goes to one of them, never once per model
  assert.match(joint, /결정한 뒤의 실행\(구현·작성·수정·검증\)은 작업마다 하나에게만 맡긴다/);
  assert.doesNotMatch(text, /sessionId/);
});
