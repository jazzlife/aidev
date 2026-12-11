import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { SessionListStatus } from '@/shared/types';

/**
 * One icon in a chat row's spinner/age spot must tell, from the list alone, that it works, waits on an approval or went
 * quiet, or why it stopped — and its tooltip who works on it. With nothing to tell, the row's age shows instead.
 */

let status: SessionListStatus | null = null;
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useSessionListStatus: () => status }));

const { default: SessionStatusIcon, WorkingChildMark } = await import('@/modules/sidebar/SessionStatusIcon');

const NOW = new Date('2026-12-11T12:00:00.000Z').getTime();
const t = ((key: string, options?: Record<string, unknown>) => {
  const values = Object.entries(options ?? {}).filter(([name]) => name !== 'defaultValue');
  return values.length ? `${key} ${JSON.stringify(Object.fromEntries(values))}` : key;
}) as never;
const running = (patch: Partial<NonNullable<SessionListStatus['running']>> = {}): SessionListStatus => ({
  running: { provider: 'claude', model: 'opus', startedAt: NOW - 3 * 60_000, lastProgressAt: NOW - 30_000, workers: [], approvals: 0, ...patch },
  stop: null,
});

const lineOf = (isProcessing = false) => {
  const view = render(<SessionStatusIcon sessionId="s1" provider="claude" isProcessing={isProcessing} currentTime={new Date(NOW)} t={t} fallback={<span data-testid="age">3h</span>} />);
  const icon = view.queryByTestId('session-status-icon');
  // with nothing to tell, the fallback (the age) shows — never neither
  assert.ok(icon || view.queryByTestId('age'));
  const result = icon ? { tone: icon.getAttribute('data-tone'), text: icon.getAttribute('aria-label') ?? '' } : null;
  view.unmount();
  return result;
};

test('a running turn names its engine and model, and how long it has worked', () => {
  status = running();
  assert.deepEqual(lineOf(), { tone: 'working', text: 'sessionStatus.workingFor {"who":"Claude opus","minutes":3}' });
});

test('an orchestration chat names the sub-agent at work, and how many more', () => {
  const worker = { role: '디자인', engine: 'gemini', model: 'gemini-4-neon', sessionId: 'c1', startedAt: NOW, lastProgressAt: NOW };
  status = running({ workers: [worker, { ...worker, role: '검증', engine: 'claude', model: 'opus', sessionId: 'c2' }] });
  assert.match(lineOf()?.text ?? '', /"who":"sessionStatus.workersMore \{\\"who\\":\\"디자인 · Gemini gemini-4-neon\\",\\"count\\":1\}"/);

  const view = render(<WorkingChildMark parentSessionId="s1" childSessionId="c1" t={t} />);
  assert.ok(view.queryByTestId('child-session-working'));
  view.unmount();
  const other = render(<WorkingChildMark parentSessionId="s1" childSessionId="c9" t={t} />);
  assert.equal(other.queryByTestId('child-session-working'), null);
  other.unmount();
});

test('approvals come first; a turn quiet for 10 minutes reads as stuck', () => {
  status = running({ approvals: 2, lastProgressAt: NOW - 20 * 60_000 });
  assert.deepEqual(lineOf(), { tone: 'waiting', text: 'sessionStatus.approval {"count":2}' });
  status = running({ lastProgressAt: NOW - 12 * 60_000 });
  assert.deepEqual(lineOf(), { tone: 'waiting', text: 'sessionStatus.quiet {"who":"Claude opus","minutes":12}' });
});

test('a turn just sent shows before the poll lists it; an idle chat shows its age', () => {
  status = null;
  assert.deepEqual(lineOf(true), { tone: 'working', text: 'sessionStatus.working {"who":"Claude"}' });
  assert.equal(lineOf(false), null);
});

test('a stopped chat says why', () => {
  status = { running: null, stop: { kind: 'cut', detail: null, until: null } };
  assert.deepEqual(lineOf(), { tone: 'stopped', text: 'sessionStatus.cut' });
  status = { running: null, stop: { kind: 'failed', detail: 'exit 1', until: null } };
  assert.equal(lineOf()?.tone, 'stopped');
  status = { running: null, stop: { kind: 'paused', detail: "'디자인'(Gemini neon) 한도", until: null } };
  assert.deepEqual(lineOf(), { tone: 'waiting', text: 'sessionStatus.paused {"detail":"\'디자인\'(Gemini neon) 한도"}' });
  status = { running: null, stop: { kind: 'resuming', detail: null, until: null } };
  assert.equal(lineOf()?.tone, 'working');
});
