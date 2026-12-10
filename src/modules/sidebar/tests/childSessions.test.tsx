import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import type { Project, ProjectSession, RecentConversationListItem, SessionRowActions, SessionWithProvider, SidebarProjectListProps } from '@/shared/types';

/**
 * ORCHESTRATION-PLAN §18.2: a chat's sub-conversations are marked inside its own row (no extra line) and shown under
 * it when the selected row is double-clicked — read only then — and open like any session. An ordinary chat shows
 * nothing new.
 */

vi.mock('@/modules/sidebar/SessionOptions', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({ useCompactSidebar: () => false }));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');
const { default: SidebarSessionItem } = await import('@/modules/sidebar/SidebarSessionItem');

const t = ((key: string, options?: { count?: number }) => (key === 'sessions.subSessions' ? `하위 ${options?.count}` : key)) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-12-10T10:00:00.000Z');
const noop = () => {};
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

const conversation = (sessionId: string, childCount?: number): RecentConversationListItem => ({
  sessionId, provider: 'claude', projectId: 'project-1', projectDisplayName: 'demo', sessionTitle: sessionId, lastActivity: '2026-12-10T09:59:00.000Z', ...(childCount === undefined ? {} : { childCount }),
});

const actions: SessionRowActions = {
  activeRename: null, activeSessions: new Set(), attentionSessionIds: new Set(),
  onRenameDraftChange: noop, onStartEditingSession: noop, onCancelEditingSession: noop, onSaveEditingSession: noop, onDeleteSession: noop,
};

function renderRecents(selectedSessionId: string | null, opened: Array<[string | null, string, string]> = []) {
  return render(
    <SidebarRecentConversations
      conversations={[conversation('chat-1', 2), conversation('chat-plain')]}
      total={2} hasMore={false} isLoading={false} isLoadingMore={false} hasError={false}
      selectedSession={selectedSessionId ? ({ id: selectedSessionId } as ProjectSession) : null} currentTime={NOW}
      sessionActions={actions} onConversationSelect={(projectId, sessionId, provider) => opened.push([projectId, sessionId, provider])}
      onLoadMore={noop} onRetry={noop} t={t}
    />,
  );
}

test('a recents row marks its sub-conversations in place; double-clicking the selected row shows and hides them', async () => {
  const fetchSpy = mockChildren();
  const opened: Array<[string | null, string, string]> = [];
  renderRecents('chat-1', opened);

  assert.equal(screen.getAllByTestId('sub-session-count').length, 1, 'only the chat with sub-conversations is marked');
  assert.ok(screen.getByLabelText('하위 2'));
  assert.equal(screen.queryByTestId('child-sessions'), null, 'no extra line while folded');
  assert.equal(fetchSpy.mock.calls.length, 0, 'nothing is read for a folded list');

  const [chatRow] = screen.getAllByTestId('recent-conversation-row');
  fireEvent.doubleClick(chatRow);
  await waitFor(() => assert.equal(screen.getAllByTestId('child-session-row').length, 2));
  assert.ok(screen.getByText('gemini-4-neon'));

  fireEvent.click(screen.getByText('디자인 · 시안'));
  assert.deepEqual(opened, [['project-1', 'sub-1', 'gemini']]);

  fireEvent.doubleClick(chatRow);
  assert.equal(screen.queryByTestId('child-sessions'), null);
});

test('double-clicking a row that is not the selected one leaves its sub-conversations folded', () => {
  const fetchSpy = mockChildren();
  renderRecents('chat-plain');

  fireEvent.doubleClick(screen.getAllByTestId('recent-conversation-row')[0]);
  assert.equal(screen.queryByTestId('child-sessions'), null);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test('a project session row toggles its sub-conversations the same way', async () => {
  mockChildren();
  const project = { projectId: 'project-1', name: 'demo', displayName: 'demo', fullPath: '/tmp/demo', sessions: [] } as unknown as Project;
  const chat = { id: 'chat-1', summary: 'conductor', lastActivity: '2026-12-10T09:59:00.000Z', __provider: 'claude', childCount: 2 } as unknown as SessionWithProvider;
  render(
    <SidebarSessionItem
      project={project} session={chat} selectedSession={{ id: 'chat-1' } as ProjectSession} isProcessing={false} needsAttention={false} currentTime={NOW}
      isEditing={false} renameDraft="" onRenameDraftChange={noop} onStartEditingSession={noop} onCancelEditingSession={noop} onSaveEditingSession={noop}
      onProjectSelect={noop} onSessionSelect={noop} onDeleteSession={noop} t={t}
    />,
  );

  assert.ok(screen.getByLabelText('하위 2'));
  assert.equal(screen.queryByTestId('child-sessions'), null);
  fireEvent.doubleClick(screen.getByText('conductor'));
  await waitFor(() => assert.equal(screen.getAllByTestId('child-session-row').length, 2));
});
