import { useEffect, useState } from 'react';
import { useProjectOrder } from '@/shared/hooks/useProjectOrder';
import { useWorkspacesRoot } from '@/shared/hooks/useWorkspacesRoot';
import { collapseWorkspacesRoot } from '@/shared/utils';

import { api } from '@/modules/chat-core';
import { BottomSheet } from '@m/components/BottomSheet';
import { readCurrentProject, setCurrentProject, type CurrentProject } from '@m/lib/current';
import { sortProjectItems } from '@m/lib/projectOrder';

export type PickedProject = CurrentProject;
/** A project as the server lists it, with what its place in the list depends on. */
type PickerItem = PickedProject & { isStarred?: boolean; sessions?: Array<{ lastActivity?: string }> };

/** Used by ChatScreen: the project a new conversation starts in (the drawer's current project). */
export function readLastProject(): PickedProject | null {
  return readCurrentProject();
}

/** Used by ChatScreen: sheet listing the runtime's projects for a new conversation, in the projects tab's order. */
export function ProjectPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (project: PickedProject) => void }) {
  const [projects, setProjects] = useState<PickerItem[] | null>(null);
  const order = useProjectOrder();
  const workspacesRoot = useWorkspacesRoot();
  useEffect(() => {
    if (!open) return;
    api.projects().then(async (response) => {
      const data = await response.json() as PickerItem[];
      setProjects(Array.isArray(data) ? data : []);
    }).catch(() => setProjects([]));
  }, [open]);
  return (
    <BottomSheet open={open} onClose={onClose} title="프로젝트">
      {projects === null ? <div className="text-muted m-pulse">불러오는 중…</div> : projects.length === 0 ? <div className="text-muted">프로젝트가 없습니다. 홈의 프로젝트 탭에서 추가하세요.</div> : (
        <ul className="divide-y divide-line">
          {sortProjectItems(projects, order).map(({ projectId, displayName, fullPath }) => ({ projectId, displayName, fullPath })).map((project) => (
            <li key={project.projectId}>
              <button type="button" className="w-full text-left py-3" onClick={() => { setCurrentProject(project); onPick(project); }}>
                <div className="text-[15px]">{project.displayName}</div>
                <div className="text-[12px] text-muted truncate">{collapseWorkspacesRoot(project.fullPath, workspacesRoot)}</div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </BottomSheet>
  );
}
