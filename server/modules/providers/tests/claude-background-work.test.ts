import assert from 'node:assert/strict';
import test from 'node:test';

import { createBackgroundWork, hasBackgroundWork, trackBackgroundWork } from '@/modules/providers/list/claude/claude-runtime.provider.js';

// What is outstanding when a turn's `result` arrives decides both ways: counted though it ended, a finished chat stays
// "working" for half an hour; missed though it runs, the chat reads finished and the CLI's stdin closes under it. The message orders
// below are the ones CLI 2.1.358 sends (recorded 2027-01-02).
const init = { type: 'system', subtype: 'init' };
const started = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'task_started', task_id: id, ...extra });
const ended = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'task_notification', task_id: id, ...extra });
const toolUse = (name: string, input: Record<string, unknown> = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const toolResult = (extra: Record<string, unknown> = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result' }] }, parent_tool_use_id: null, ...extra });
const text = { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };

/** Feeds the messages in order and answers whether the query still has work to wait for. */
const outstandingAfter = (work: ReturnType<typeof createBackgroundWork>, ...messages: Array<Record<string, unknown>>) => {
  for (const message of messages) trackBackgroundWork(work, message);
  return hasBackgroundWork(work);
};

test('an agent that ran in the foreground unasked leaves nothing behind', () => {
  // web-fetch agents run in the foreground with `run_in_background` omitted (2027-01-02, None)
  assert.equal(outstandingAfter(createBackgroundWork(),
    init, toolUse('Agent', { subagent_type: 'web-fetch' }), started('a1'), ended('a1'), toolResult(), text), false);
});

test('a background shell that ends within its turn leaves nothing behind', () => {
  assert.equal(outstandingAfter(createBackgroundWork(),
    init, toolUse('Bash', { run_in_background: true }), started('b1'), toolResult(), ended('b1'), toolResult(), text), false);
});

test('a to-do entry is not work', () => {
  assert.equal(outstandingAfter(createBackgroundWork(), init, toolUse('TaskCreate', { subject: 'x' }), toolResult(), text), false);
});

test('a task still running is waited for until its report turn ends', () => {
  const work = createBackgroundWork();
  assert.equal(outstandingAfter(work, init, started('b1'), toolResult(), text), true);
  assert.equal(outstandingAfter(work, ended('b1'), init, text), false);
});

test('one of two tasks reporting does not end the wait for the other', () => {
  const work = createBackgroundWork();
  assert.equal(outstandingAfter(work, init, started('b1'), toolResult(), started('b2'), toolResult(), text), true);
  assert.equal(outstandingAfter(work, ended('b1'), init, text), true);
  assert.equal(outstandingAfter(work, ended('b2'), init, text), false);
});

test('a task that ends while the last answer is written still gets its report turn', () => {
  const work = createBackgroundWork();
  assert.equal(outstandingAfter(work, init, started('b1'), toolResult(), ended('b1'), text), true);
  assert.equal(outstandingAfter(work, init, text), false);
});

test('what happens inside a subagent neither reports to the chat nor reads its reports', () => {
  const work = createBackgroundWork();
  assert.equal(outstandingAfter(work, init, started('b1', { owned_by_subagent: true }), ended('b1', { owned_by_subagent: true }), text), false);
  assert.equal(outstandingAfter(work, started('b2'), ended('b2'), toolResult({ parent_tool_use_id: 'agent' }), text), true);
});

test('the housekeeping tasks of the CLI and reports of an earlier process are not waited for', () => {
  assert.equal(outstandingAfter(createBackgroundWork(), init, started('h1', { skip_transcript: true }), ended('orphan'), text), false);
});

test('a scheduled turn is waited for until it starts; cancelling one is not', () => {
  const work = createBackgroundWork();
  assert.equal(outstandingAfter(work, init, toolUse('ScheduleWakeup', { delaySeconds: 60 }), toolResult(), text), true);
  assert.equal(outstandingAfter(work, init, text), false);
  assert.equal(outstandingAfter(createBackgroundWork(), init, toolUse('ScheduleWakeup', { stop: true }), toolResult(), text), false);
});
