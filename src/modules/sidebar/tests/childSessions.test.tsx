import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import type { RecentConversationListItem, SessionRowActions, SidebarProjectListProps } from '@/shared/types';

/**
 * ORCHESTRATION-PLAN §18.2: a chat's sub-conversations are listed under it — a collapsed "하위 N" that reads them when
 * opened — and open like any session. An ordinary chat shows nothing new.
 */

vi.mock('@/modules/sidebar/SessionOptions', () => ({ default: () => null }));

const { default: SidebarChildSessions } = await import('@/modules/sidebar/SidebarChildSessions');
const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string, options?: { count?: number }) => (key === 'sessions.subSessions' ? `하위 ${options?.count}` : key)) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-12-10T10:00:00.000Z');
const CHILDREN = [
  { id: 'sub-1', provider: 'gemini', summary: '디자인 · 시안', model: 'gemini-4-neon', lastActivity: '2026-12-10T09:58:00.000Z', childCount: 0 },
  { id: 'sub-2', provider: 'claude', summary: '코드작업 · 구현', model: 'opus', lastActivity: '2026-12-10T09:40:00.000Z', childCount: 0 },
];

afterEach(() => vi.restoreAllMocks());

function mockChildren() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    assert.match(String(input), /\/api\/providers\/sessions\/chat-1\/children$/);
    return new Response(JSON.stringify({ success: true, data: { sessions: CHILDREN } }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

test('the sub-conversations stay folded until opened, then open like any session', async () => {
  const fetchSpy = mockChildren();
  const selected: string[] = [];
  render(<SidebarChildSessions parentSessionId="chat-1" count={2} selectedSessionId={null} currentTime={NOW} onSelect={(child) => selected.push(child.id)} t={t} />);

  const toggle = screen.getByRole('button', { name: /하위 2/ });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(fetchSpy.mock.calls.length, 0, 'nothing is read for a folded list');

  fireEvent.click(toggle);
  await waitFor(() => assert.equal(screen.getAllByTestId('child-session-row').length, 2));
  assert.ok(screen.getByText('디자인 · 시안'));
  assert.ok(screen.getByText('gemini-4-neon'));

  fireEvent.click(screen.getByText('코드작업 · 구현'));
  assert.deepEqual(selected, ['sub-2']);
});

test('a recents row lists its chat\'s sub-conversations; an ordinary chat shows nothing new', async () => {
  mockChildren();
  const opened: Array<[string | null, string, string]> = [];
  const conversation = (sessionId: string, childCount?: number): RecentConversationListItem => ({
    sessionId, provider: 'claude', projectId: 'project-1', projectDisplayName: 'demo', sessionTitle: sessionId, lastActivity: '2026-12-10T09:59:00.000Z', ...(childCount === undefined ? {} : { childCount }),
  });
  const actions: SessionRowActions = {
    activeRename: null, activeSessions: new Set(), attentionSessionIds: new Set(),
    onRenameDraftChange: () => {}, onStartEditingSession: () => {}, onCancelEditingSession: () => {}, onSaveEditingSession: () => {}, onDeleteSession: () => {},
  };
  render(
    <SidebarRecentConversations
      conversations={[conversation('chat-1', 2), conversation('chat-plain')]}
      total={2} hasMore={false} isLoading={false} isLoadingMore={false} hasError={false} selectedSession={null} currentTime={NOW}
      sessionActions={actions} onConversationSelect={(projectId, sessionId, provider) => opened.push([projectId, sessionId, provider])}
      onLoadMore={() => {}} onRetry={() => {}} t={t}
    />,
  );

  assert.equal(screen.getAllByTestId('child-sessions').length, 1, 'only the chat with sub-conversations');
  fireEvent.click(screen.getByRole('button', { name: /하위 2/ }));
  await waitFor(() => assert.ok(screen.getByText('디자인 · 시안')));
  fireEvent.click(screen.getByText('디자인 · 시안'));
  assert.deepEqual(opened, [['project-1', 'sub-1', 'gemini']]);
});
