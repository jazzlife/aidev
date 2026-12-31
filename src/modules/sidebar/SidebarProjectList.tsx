import { useEffect } from 'react';

import type { SidebarProjectListProps } from '@/shared/types';
import { useDragReorder } from '@/shared/hooks/useDragReorder';
import { cn, getPageTitle } from '@/shared/utils';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectsState from '@/modules/sidebar/SidebarProjectsState';


/** Rendered by SidebarContent to list the filtered projects, delegating each row to SidebarProjectItem. */
export default function SidebarProjectList({
  projects,
  filteredProjects,
  selectedProject,
  selectedSession,
  isLoading,
  loadingProgress,
  isProjectExpanded,
  activeRename,
  initialSessionsLoaded,
  currentTime,

  deletingProjects,
  tasksEnabled,
  mcpServerStatus,
  getProjectSessions,
  onLoadMoreSessions,
  loadingMoreProjects,
  activeSessions,
  attentionSessionIds,
  isProjectStarred,
  onReorderProjects,
  onRenameDraftChange,
  onToggleProject,
  onProjectSelect,
  onToggleStarProject,
  onStartEditingProject,
  onCancelEditingProject,
  onSaveProjectName,
  onDeleteProject,
  onSessionSelect,
  onDeleteSession,
  onForkSession,
  onNewSession,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  t,
}: SidebarProjectListProps) {
  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const state = (
    <SidebarProjectsState
      isLoading={isLoading}
      loadingProgress={loadingProgress}
      projectsCount={projects.length}
      filteredProjectsCount={filteredProjects.length}
      t={t}
    />
  );

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  // Starred projects always come first, so a project is only dragged among its own kind.
  const projectIds = filteredProjects.map((project) => project.projectId);
  const { draggingId, drop, containerProps } = useDragReorder({
    groups: [projectIds.filter((id) => isProjectStarred(id)), projectIds.filter((id) => !isProjectStarred(id))],
    onReorder: onReorderProjects,
    hold: true,
  });
  const canReorder = Boolean(onReorderProjects) && filteredProjects.length > 1;

  const showProjects = !isLoading && projects.length > 0 && filteredProjects.length > 0;

  return (
      <div className="pb-safe-area-inset-bottom md:space-y-1" {...containerProps}>
        {!showProjects
          ? state
          : filteredProjects.map((project) => {
              // Both renames are resolved here rather than inside the row, so
              // every other row is handed the same scalars on each keystroke and
              // its memo boundary holds.
              const renamingProject =
                activeRename?.target === 'project' && activeRename.id === project.projectId
                  ? activeRename
                  : null;
              const renamingSession =
                activeRename?.target === 'session' && activeRename.projectId === project.projectId
                  ? activeRename
                  : null;

              // React key + per-project state lookups all use the DB `projectId`
              // so they remain stable across renames and session changes.
              return (
              <div
                key={project.projectId}
                data-reorder-id={project.projectId}
                className={cn('relative', draggingId === project.projectId && 'opacity-50')}
              >
                <SidebarProjectItem
                  project={project}
                  selectedProject={selectedProject}
                  selectedSession={selectedSession}
                  isExpanded={isProjectExpanded(project.projectId)}
                  isDeleting={deletingProjects.has(project.projectId)}
                  isStarred={isProjectStarred(project.projectId)}
                  canReorder={canReorder}
                  isEditing={renamingProject !== null}
                  renameDraft={renamingProject?.draft ?? ''}
                  sessions={getProjectSessions(project)}
                  initialSessionsLoaded={initialSessionsLoaded.has(project.projectId)}
                  isLoadingMoreSessions={loadingMoreProjects.has(project.projectId)}
                  currentTime={currentTime}
                  sessionRenameId={renamingSession?.id ?? null}
                  sessionRenameDraft={renamingSession?.draft ?? ''}
                  tasksEnabled={tasksEnabled}
                  mcpServerStatus={mcpServerStatus}
                  onRenameDraftChange={onRenameDraftChange}
                  onToggleProject={onToggleProject}
                  onProjectSelect={onProjectSelect}
                  onToggleStarProject={onToggleStarProject}
                  onStartEditingProject={onStartEditingProject}
                  onCancelEditingProject={onCancelEditingProject}
                  onSaveProjectName={onSaveProjectName}
                  onDeleteProject={onDeleteProject}
                  onSessionSelect={onSessionSelect}
                  onDeleteSession={onDeleteSession}
                  onForkSession={onForkSession}
                  onLoadMoreSessions={onLoadMoreSessions}
                  activeSessions={activeSessions}
                  attentionSessionIds={attentionSessionIds}
                  onNewSession={onNewSession}
                  onStartEditingSession={onStartEditingSession}
                  onCancelEditingSession={onCancelEditingSession}
                  onSaveEditingSession={onSaveEditingSession}
                  t={t}
                />
                {drop?.id === project.projectId && (
                  <div
                    data-testid="project-drop-line"
                    className={cn(
                      'pointer-events-none absolute inset-x-1 z-20 h-0.5 rounded-full bg-primary',
                      // inside the row: above the first one the list's edge would cut it off
                      drop.side === 'before' ? 'top-0' : 'bottom-0',
                    )}
                  />
                )}
              </div>
            );
          })}
    </div>
  );
}
