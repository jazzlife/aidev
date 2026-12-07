import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * 2026-12-07: a None-project chat was running when the user opened LEDgo. The running chat stayed on screen without a
 * selected session, and a command typed into it was handed off with LEDgo's project — the new chat opened in LEDgo.
 */

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }) } },
}));

const project = (id: string): Project => ({ projectId: id, path: `/w/${id}`, fullPath: `/w/${id}`, displayName: id, isStarred: false });
const NONE = project('none');
const LEDGO = project('ledgo');
const CHAT: ProjectSession = { id: 'none-chat', summary: '', __provider: 'gemini', __projectId: 'none' } as ProjectSession;

const slot = { fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 };
const store = {
  fetchFromServer: vi.fn(async () => slot),
  fetchMore: vi.fn(async () => ({ slot, prependedCount: 0 })),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(async () => ({ slot, applied: true, changed: false, deferred: false })),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => []),
  getSessionSlot: vi.fn(() => slot),
};

async function render() {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  return renderHook(
    ({ selectedProject, selectedSession }: { selectedProject: Project | null; selectedSession: ProjectSession | null }) => useChatSessionState({
      isActive: true,
      selectedProject,
      selectedSession,
      ws: null,
      sendMessage: vi.fn(),
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store as never,
      processingSessions: new Map([[CHAT.id, { status: 'running' }]]),
    } as never),
    { initialProps: { selectedProject: NONE as Project | null, selectedSession: CHAT as ProjectSession | null } },
  );
}

afterEach(() => { vi.resetModules(); });

describe('a running chat kept on screen', () => {
  it('stays while its own project is on screen (a new chat before its route catches up)', async () => {
    const hook = await render();
    expect(hook.result.current.currentSessionId).toBe(CHAT.id);
    act(() => { hook.rerender({ selectedProject: NONE, selectedSession: null }); });
    expect(hook.result.current.currentSessionId).toBe(CHAT.id);
  });

  it('is let go once the user opens another project', async () => {
    const hook = await render();
    act(() => { hook.rerender({ selectedProject: LEDGO, selectedSession: null }); });
    expect(hook.result.current.currentSessionId).toBeNull();
  });
});
