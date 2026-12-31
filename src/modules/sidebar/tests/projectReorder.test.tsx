import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

vi.mock('@/shared/api', () => ({ api: { user: { savePreferences: vi.fn(() => Promise.resolve()) } } }));

const { useProjectOrder } = await import('@/shared/hooks/useProjectOrder');
const { readProjectSortOrder, readUserPreference, resetUserPreferences, writeProjectOrder, writeUserPreference } = await import('@/shared/userSettings');
const { sortProjects } = await import('@/modules/sidebar/utils/sidebarProjectFormatting');

const project = (projectId: string, isStarred = false) => ({ projectId, displayName: projectId, fullPath: `/w/${projectId}`, isStarred, sessions: [] }) as unknown as Project;
const ids = (projects: Project[]) => projects.map(({ projectId }) => projectId);

beforeEach(() => { resetUserPreferences(); });

test('a saved order turns manual sorting on, and choosing another sort turns it off without losing it', () => {
  const { result } = renderHook(() => useProjectOrder());
  expect(result.current).toBeNull();
  act(() => writeProjectOrder(['c', 'a', 'b']));
  expect(readProjectSortOrder()).toBe('manual');
  expect(result.current).toEqual(['c', 'a', 'b']);
  act(() => writeUserPreference('projectSortOrder', 'date'));
  expect(result.current).toBeNull();
  expect(readUserPreference('projectOrder', [])).toEqual(['c', 'a', 'b']);
});

test('the list follows the saved order: starred first, projects added later last by name', () => {
  const projects = [project('a'), project('b'), project('new2'), project('c'), project('star', true), project('new1')];
  expect(ids(sortProjects(projects, 'manual', ['c', 'star', 'a', 'b']))).toEqual(['star', 'c', 'a', 'b', 'new1', 'new2']);
  // "직접 정렬" chosen in the settings before anything was dragged
  expect(ids(sortProjects(projects, 'manual', []))).toEqual(['star', 'a', 'b', 'c', 'new1', 'new2']);
  expect(ids(sortProjects(projects, 'name'))).toEqual(['star', 'a', 'b', 'c', 'new1', 'new2']);
});
