import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';
import WorkbenchLayout from '@/modules/workbench/WorkbenchLayout';

/**
 * The tablet sessions drawer closes when a chat is opened or started, not when a folder is opened to look
 * through its chats — even though opening a folder also selects its project and clears the selected chat.
 */

// The panes around the drawer are not under test, and each would pull in its own feature.
vi.mock('@/modules/chat', () => ({ ChatInterface: () => null }));
vi.mock('@/modules/file-tree', () => ({ FileTree: () => null }));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => null }));
vi.mock('@/modules/git-panel', () => ({ GitPanel: () => null }));
vi.mock('@/modules/browser-use', () => ({ BrowserUsePanel: () => null, useBrowserUseEnabled: () => false }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => undefined }));
vi.mock('@/modules/quick-settings-panel', () => ({ toggleQuickSettings: () => undefined }));
vi.mock('@/modules/task-master', () => ({
  TaskMasterPanel: () => null,
  useTaskMasterProjectSync: () => undefined,
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ useUiPreferences: () => ({}) }));
vi.mock('@/modules/project-workspace', () => ({
  useFileOpenResolver: () => () => undefined,
  WorkspaceErrorBoundary: () => null,
  WorkspaceStateView: () => null,
}));
vi.mock('@/modules/aidev-router', () => ({
  AgentCatalog: () => null,
  REMOTE_RUN_FOCUS_EVENT: 'test:run-focus',
  RUN_COMPLETE_EVENT: 'test:run-complete',
  useAidevDecide: () => ({ decide: async () => null }),
  useUiCommands: () => undefined,
}));
vi.mock('@/modules/remote-target', () => ({
  DebugPane: () => null, PreviewPane: () => null, RemoteApprovalCards: () => null, RunOutputPane: () => null,
  ScreenPane: () => null, TargetsPanel: () => null, requestRunFocus: () => undefined, requestScreen: () => undefined,
}));
vi.mock('@/modules/remote-preview', () => {
  const previews: never[] = [];
  return { usePreviewList: () => ({ previews }) };
});
vi.mock('@/modules/live-window', () => ({ LiveWindowHost: () => null, liveWindows: {}, useLiveWindows: () => ({}) }));
vi.mock('@/modules/remote-debug', () => ({ useAgentDebugSessions: () => undefined }));
vi.mock('@/modules/workbench/EditorGroup', () => {
  const editor = { tabs: [], active: null, setActive: () => undefined, api: { open: () => undefined, close: () => undefined } };
  return { EditorGroup: () => null, useEditorGroup: () => editor };
});
vi.mock('@/modules/workbench/hooks/useUiFocus', () => ({ useUiFocus: () => ({ focus: async () => undefined }) }));

const noop = () => undefined;
const project = (id: string) => ({ projectId: id, displayName: id, path: `/${id}`, fullPath: `/${id}` }) as Project;
const session = (id: string) => ({ id }) as ProjectSession;

/** The workbench over the selection the real sidebar handlers make (useProjectsState). */
function Workbench({ start }: { start: { project: Project | null; session: ProjectSession | null } }) {
  const [selected, setSelected] = useState(start);
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);
  return (
    <WorkbenchLayout
      tier="tablet"
      selectedProject={selected.project}
      selectedSession={selected.session}
      newSessionTrigger={newSessionTrigger}
      sessionsPanel={(
        <>
          <button type="button" onClick={() => setSelected({ project: project('b'), session: null })}>open folder b</button>
          <button type="button" onClick={() => setSelected({ project: project('b'), session: session('b1') })}>open chat b1</button>
          <button type="button" onClick={() => { setSelected({ project: project('b'), session: null }); setNewSessionTrigger((n) => n + 1); }}>new chat in b</button>
        </>
      )}
      activeTab="chat" setActiveTab={noop} ws={null} sendMessage={noop} isMobile={false} onMenuClick={noop} isLoading={false}
      onNavigateToSession={noop} onSessionEstablished={noop} onShowSettings={noop} externalMessageUpdate={0}
      onProjectSelect={noop} onProjectsRefresh={noop}
    />
  );
}

const IN_CHAT = { project: project('a'), session: session('a1') };
const drawerOpen = (view: ReturnType<typeof render>) =>
  view.getByLabelText('세션 닫기').parentElement?.getAttribute('aria-hidden') === 'false';

test('opening another folder leaves the drawer open; the chat picked in it closes it', () => {
  const view = render(<Workbench start={IN_CHAT} />);
  assert.equal(drawerOpen(view), false);
  fireEvent.click(view.getByLabelText('세션'));
  fireEvent.click(view.getByText('open folder b'));
  assert.equal(drawerOpen(view), true);
  fireEvent.click(view.getByText('open chat b1'));
  assert.equal(drawerOpen(view), false);
});

test('starting a new chat closes the drawer, also in a folder that was already open', () => {
  const view = render(<Workbench start={IN_CHAT} />);
  fireEvent.click(view.getByLabelText('세션'));
  fireEvent.click(view.getByText('open folder b'));
  fireEvent.click(view.getByText('new chat in b'));
  assert.equal(drawerOpen(view), false);
});

test('with no project yet, opening a folder keeps the list on screen as the open drawer', () => {
  const view = render(<Workbench start={{ project: null, session: null }} />);
  fireEvent.click(view.getByText('open folder b'));
  assert.equal(drawerOpen(view), true);
});

test('with no project yet, opening a chat goes to the chat', () => {
  const view = render(<Workbench start={{ project: null, session: null }} />);
  fireEvent.click(view.getByText('open chat b1'));
  assert.equal(drawerOpen(view), false);
});
