import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarProjectSessions from '@/modules/sidebar/SidebarProjectSessions';
import type { Project, SessionWithProvider } from '@/shared/types';

vi.mock('@/modules/sidebar/SidebarSessionItem', () => ({
  default: ({ session }: { session: SessionWithProvider }) => <div data-testid="session">{session.id}</div>,
}));

afterEach(cleanup);

const noop = () => {};
const t = ((key: string) => key) as unknown as TFunction;
const NONE: ReadonlySet<string> = new Set<string>();

const list = (loaded: number, hasMoreSessions: boolean, onLoadMoreSessions: (projectId: string) => void = noop) => (
  <SidebarProjectSessions
    project={{ projectId: 'p1' } as Project}
    sessions={Array.from({ length: loaded }, (_, index) => ({ id: `s${index}` }) as SessionWithProvider)}
    selectedSession={null}
    initialSessionsLoaded
    hasMoreSessions={hasMoreSessions}
    isLoadingMoreSessions={false}
    activeSessions={NONE}
    attentionSessionIds={NONE}
    currentTime={new Date()}
    sessionRenameId={null}
    sessionRenameDraft=""
    onRenameDraftChange={noop}
    onStartEditingSession={noop}
    onCancelEditingSession={noop}
    onSaveEditingSession={noop}
    onProjectSelect={noop}
    onSessionSelect={noop}
    onDeleteSession={noop}
    onLoadMoreSessions={onLoadMoreSessions}
    onNewSession={noop}
    t={t}
  />
);

const shownCount = () => screen.queryAllByTestId('session').length;

test('an opened project lists five chats and shows the loaded rest without a request', () => {
  const onLoadMore = vi.fn();
  render(list(12, false, onLoadMore));
  assert.equal(shownCount(), 5);

  fireEvent.click(screen.getByText('sessions.showMore'));
  assert.equal(shownCount(), 12);
  assert.equal(onLoadMore.mock.calls.length, 0);
  assert.equal(screen.queryByText('sessions.showMore'), null);
});

test('show more fetches the next page once the loaded chats run out', () => {
  const onLoadMore = vi.fn();
  const { rerender } = render(list(20, true, onLoadMore));
  fireEvent.click(screen.getByText('sessions.showMore'));
  assert.deepEqual(onLoadMore.mock.calls, [['p1']]);

  rerender(list(40, false, onLoadMore));
  assert.equal(shownCount(), 25);
  fireEvent.click(screen.getByText('sessions.showMore'));
  assert.equal(shownCount(), 40);
  assert.equal(onLoadMore.mock.calls.length, 1);
});

test('five chats or fewer need no show-more button', () => {
  render(list(5, false));
  assert.equal(shownCount(), 5);
  assert.equal(screen.queryByText('sessions.showMore'), null);
});
