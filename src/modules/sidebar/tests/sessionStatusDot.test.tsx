import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { SessionListStatus } from '@/shared/types';

/**
 * The pulsing dot at a chat row's left edge must tell, from the list alone, the chat's state by its colour — red
 * stopped, amber waiting (or needing a look), blue working, green touched recently — and its tooltip the details.
 */

let status: SessionListStatus | null = null;
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useSessionListStatus: () => status }));

const { default: SessionStatusDot, WorkingChildMark } = await import('@/modules/sidebar/SessionStatusDot');

const NOW = new Date('2026-12-11T12:00:00.000Z').getTime();
const t = ((key: string, options?: unknown) => {
  const values = Object.entries(typeof options === 'object' && options ? options : {}).filter(([name]) => name !== 'defaultValue');
  return values.length ? `${key} ${JSON.stringify(Object.fromEntries(values))}` : key;
}) as never;
const running = (patch: Partial<NonNullable<SessionListStatus['running']>> = {}): SessionListStatus => ({
  running: { provider: 'claude', model: 'opus', startedAt: NOW - 3 * 60_000, lastProgressAt: NOW - 30_000, workers: [], approvals: 0, ...patch },
  stop: null,
});

const dotOf = (props: { isProcessing?: boolean; needsAttention?: boolean; isRecent?: boolean } = {}) => {
  const view = render(
    <SessionStatusDot sessionId="s1" provider="claude" isProcessing={props.isProcessing ?? false} needsAttention={props.needsAttention ?? false}
      isRecent={props.isRecent} currentTime={new Date(NOW)} t={t} />,
  );
  const dot = view.queryByRole('status');
  const result = dot ? { tone: dot.getAttribute('data-tone'), label: dot.getAttribute('aria-label') ?? '' } : null;
  view.unmount();
  return result;
};

test('without a status from the server the dot is as before: attention, then processing, then recent', () => {
  status = null;
  assert.deepEqual(dotOf({ isProcessing: true, needsAttention: true }), { tone: 'attention', label: 'tooltips.attentionRequiredIndicator' });
  assert.deepEqual(dotOf({ isProcessing: true }), { tone: 'working', label: 'tooltips.processingSessionIndicator' });
  assert.deepEqual(dotOf({ isRecent: true }), { tone: 'recent', label: 'tooltips.activeSessionIndicator' });
  assert.equal(dotOf(), null);
});

test('a working chat is blue and its tooltip says who works on it and for how long', () => {
  status = running();
  assert.deepEqual(dotOf({ isProcessing: true }), { tone: 'working', label: 'sessionStatus.workingFor {"who":"Claude opus","minutes":3}' });

  const worker = { role: '디자인', engine: 'gemini', model: 'gemini-4-neon', sessionId: 'c1', startedAt: NOW, lastProgressAt: NOW };
  status = running({ workers: [worker, { ...worker, role: '검증', engine: 'claude', model: 'opus', sessionId: 'c2' }] });
  assert.match(dotOf()?.label ?? '', /"who":"sessionStatus.workersMore \{\\"who\\":\\"디자인 · Gemini gemini-4-neon\\",\\"count\\":1\}"/);

  const child = render(<WorkingChildMark parentSessionId="s1" childSessionId="c1" t={t} />);
  assert.ok(child.queryByTestId('child-session-working'));
  child.unmount();
  const other = render(<WorkingChildMark parentSessionId="s1" childSessionId="c9" t={t} />);
  assert.equal(other.queryByTestId('child-session-working'), null);
  other.unmount();
});

test('an approval or a quiet turn is amber, ahead of unseen news', () => {
  status = running({ approvals: 2, lastProgressAt: NOW - 20 * 60_000 });
  assert.deepEqual(dotOf({ needsAttention: true }), { tone: 'waiting', label: 'sessionStatus.approval {"count":2}' });
  status = running({ lastProgressAt: NOW - 12 * 60_000 });
  assert.deepEqual(dotOf(), { tone: 'waiting', label: 'sessionStatus.quiet {"who":"Claude opus","minutes":12}' });
});

test('a stopped chat is red; a paused one amber; one resuming after a restart blue', () => {
  status = { running: null, stop: { kind: 'cut', detail: null, until: null } };
  assert.deepEqual(dotOf({ needsAttention: true }), { tone: 'stopped', label: 'sessionStatus.cut' });
  status = { running: null, stop: { kind: 'failed', detail: 'exit 1', until: null } };
  assert.equal(dotOf()?.tone, 'stopped');
  status = { running: null, stop: { kind: 'paused', detail: "'디자인'(Gemini neon) 한도", until: null } };
  assert.deepEqual(dotOf(), { tone: 'waiting', label: 'sessionStatus.paused {"detail":"\'디자인\'(Gemini neon) 한도"}' });
  status = { running: null, stop: { kind: 'resuming', detail: null, until: null } };
  assert.equal(dotOf()?.tone, 'working');
});
