import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionMemoryService, memoryTurns, parseTurnMemory, pickMemory } from '@/modules/aidev-tools/session-memory.service.js';
import { closeConnection, initializeDatabase, sessionMemoryDb, sessionsDb } from '@/modules/database/index.js';
import { parseFilesInputTag } from '@/shared/image-attachments.js';
import type { NormalizedMessage } from '@/shared/types.js';

const say = (role: 'user' | 'assistant', content: string, extra: Record<string, unknown> = {}) => ({ kind: 'text', role, content, ...extra }) as unknown as NormalizedMessage;
const long = (text: string) => `${text} ${'자세한 설명. '.repeat(40)}`;

test('memoryTurns: one turn per user message, without sub-agents, summaries and secrets', () => {
  const turns = memoryTurns([
    say('user', '키는 sk-proj-abcdefghijklmnop1234 이야'),
    say('assistant', long('저장했습니다.')),
    say('assistant', '하위 작업의 말', { parentToolUseId: 'tool-1' }),
    say('assistant', '이전 대화 요약', { isCompactSummary: true }),
    say('assistant', '이어서 확인했습니다.'),
    say('user', '고마워'),
    say('assistant', '네.'),
  ]);
  assert.equal(turns.length, 1, 'a turn that said almost nothing is not read');
  assert.equal(turns[0].command, '키는 [비밀값] 이야');
  assert.match(turns[0].answer, /저장했습니다[\s\S]*이어서 확인했습니다/);
  assert.doesNotMatch(turns[0].answer, /하위 작업|이전 대화 요약/);
});

test('parseTurnMemory: keeps usable facts; an answer that is not the JSON is null, an empty list is not', () => {
  const parsed = parseTurnMemory('```json\n{"title":"색","facts":[{"t":"버튼 색은 파랑이다","imp":5},{"t":" ","imp":4},{"t":"키 ghp_abcdefghijklmnopqrstuvwx","imp":9}]}\n```');
  assert.deepEqual(parsed, { title: '색', facts: [{ t: '버튼 색은 파랑이다', imp: 5 }, { t: '키 [비밀값]', imp: 3 }] });
  assert.deepEqual(parseTurnMemory('{"title":"잡담","facts":[]}'), { title: '잡담', facts: [] });
  assert.equal(parseTurnMemory('만들 수 없습니다'), null);
});

test('pickMemory: standing instructions survive a command that names nothing, a named subject is found, the budget holds', () => {
  const filler = Array.from({ length: 30 }, (_, i) => ({ key: `f${i}`, position: i + 1, title: `정리 ${i}`, facts: [{ t: `과정 기록 ${i}: 파일을 읽고 비교했다 ${'가'.repeat(80)}`, imp: 2 }] }));
  const turns = [
    { key: 'a', position: 0, title: '규칙', facts: [{ t: '커밋 메시지는 한글로 쓴다.', imp: 5 }, { t: '배포 포트는 7001이다.', imp: 5, old: true }, { t: '남산 풍등 전시는 60프레임으로 맞췄다.', imp: 2 }] },
    ...filler,
    { key: 'z', position: 40, title: '마지막', facts: [{ t: '방금 로그인 화면을 고쳤다.', imp: 2 }] },
  ];
  const next = pickMemory(turns, '다음 진행해', 1500);
  assert.match(next, /1\. 커밋 메시지는 한글로 쓴다/);
  assert.match(next, /방금 로그인 화면을 고쳤다/, 'the last turn is always there');
  assert.doesNotMatch(next, /7001/, 'what no longer holds is not an instruction');
  assert.doesNotMatch(next, /풍등/);
  assert.match(pickMemory(turns, '남산 풍등 프레임 다시 확인해', 1500), /60프레임/);
  assert.ok(next.length < 1500 + 400, 'the heading aside, within the budget');
  assert.equal(pickMemory([], '다음'), '');
});

test('collect reads each turn once and textFor stays the same until the next compaction', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'session-memory-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  const { sessionsService } = await import('@/modules/providers/index.js');
  const fetchHistory = sessionsService.fetchHistory;
  try {
    sessionsDb.createAppSession('chat', 'claude', directory, 'chat');
    let messages = [say('user', '색은 파랑으로 해'), say('assistant', long('파랑으로 바꿨습니다.'))];
    sessionsService.fetchHistory = (async () => ({ messages })) as unknown as typeof fetchHistory;
    let fail = true;
    const asked: string[] = [];
    const memory = createSessionMemoryService(async ({ instructions, prompt }) => {
      if (instructions.startsWith('시간순')) return '[0]';
      asked.push(prompt.slice(0, 16));
      return fail ? '모르겠습니다' : JSON.stringify({ title: '색', facts: [{ t: prompt.includes('초록') ? '색은 초록이다.' : '색은 파랑이다.', imp: 5 }] });
    });

    assert.equal(await memory.collect('chat'), false, 'a turn that could not be read: the chat must not be compacted');
    fail = false;
    assert.equal(await memory.collect('chat'), true);
    assert.equal(await memory.collect('chat'), true);
    assert.equal(asked.length, 2, 'a turn that was read is not read again');
    messages = [...messages, say('user', '아니 초록으로 해'), say('assistant', long('초록으로 바꿨습니다.'))];
    assert.equal(await memory.collect('chat'), true);
    assert.deepEqual(sessionMemoryDb.turns('chat').map((turn) => turn.facts), [[{ t: '색은 파랑이다.', imp: 5, old: true }], [{ t: '색은 초록이다.', imp: 5 }]]);

    assert.equal(memory.textFor('chat', '다음'), null, 'a chat never compacted carries nothing');
    memory.activate('chat');
    const text = memory.textFor('chat', '다음');
    assert.match(text ?? '', /색은 초록이다/);
    assert.equal(memory.textFor('chat', '전혀 다른 질문'), text);

    assert.deepEqual((await memory.recall('chat', { query: '무슨 색' })).facts, ['1. 색은 파랑이다. (나중에 바뀜)', '2. 색은 초록이다.']);
    const original = await memory.recall('chat', { turn: 2 });
    assert.match(String(original.text), /^사용자: 아니 초록으로 해\n\n에이전트: 초록으로 바꿨습니다/);
    await assert.rejects(memory.recall('chat', { turn: 3 }), /not in the memory \(1-2\)/);
    messages = [];
    assert.deepEqual((await memory.recall('chat', { turn: 2 })).facts, ['2. 색은 초록이다.'], 'an engine that dropped the turn: what is remembered');

    sessionsDb.createAppSession('fork', 'claude', directory, 'fork');
    memory.copy('chat', 'fork');
    assert.equal(memory.textFor('fork', '다음'), text);
    memory.clear('chat');
    assert.equal(memory.textFor('chat', '다음'), null);
    sessionsDb.deleteSessionById('fork');
    assert.deepEqual(sessionMemoryDb.turns('fork'), [], 'a deleted chat leaves no memory');
  } finally {
    sessionsService.fetchHistory = fetchHistory;
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
});

test('recalledFor gives a later command only what it is about and was not given, once, and not what is still in the context', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'session-recalled-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('chat', 'claude', directory, 'chat');
    const memory = createSessionMemoryService(async () => '');
    const save = (position: number, title: string, t: string, imp = 2) => sessionMemoryDb.saveTurn('chat', { key: `k${position}`, position, title, facts: [{ t, imp }] });
    save(0, '전시', '남산 풍등 전시는 60프레임으로 맞췄다.');
    for (let i = 1; i < 60; i += 1) save(i, `정리 ${i}`, `과정 기록 ${i}: 파일을 읽고 비교했다 ${'가'.repeat(200)}`, 3);
    assert.equal(memory.recalledFor('chat', '남산 풍등 프레임 확인'), '', 'a chat never compacted has everything in its context');
    memory.activate('chat');
    assert.doesNotMatch(memory.textFor('chat', '다음 진행해') ?? '', /60프레임/);
    save(60, '전시', '남산 풍등 색은 주황이다.');
    assert.equal(memory.recalledFor('chat', '다음 진행해'), '');
    assert.equal(memory.recalledFor('chat', '/남산 풍등 프레임'), '');
    const block = memory.recalledFor('chat', '남산 풍등 프레임 다시 확인해');
    assert.match(block, /1\. 남산 풍등 전시는 60프레임으로 맞췄다/);
    assert.doesNotMatch(block, /주황/, 'said after the compaction');
    assert.equal(memory.recalledFor('chat', '남산 풍등 프레임 다시 확인해'), '', 'not twice');
    assert.equal(parseFilesInputTag(`남산 풍등 프레임${block}`).text, '남산 풍등 프레임');
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
});
