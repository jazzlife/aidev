import { compareByProjectOrder } from '@/shared/utils';

type OrderedProject = { projectId: string; displayName: string; isStarred?: boolean; sessions?: Array<{ lastActivity?: string }> };

/** Latest activity of a project: its newest conversation. */
export const lastActivity = (p: OrderedProject) => p.sessions?.reduce((max, s) => (s.lastActivity && s.lastActivity > max ? s.lastActivity : max), '') ?? '';

/**
 * Used by the projects tab and the project picker: starred first, then the user's own order (`useProjectOrder`, shared
 * with the workbench) or, while there is none, the latest conversation.
 */
export const sortProjectItems = <T extends OrderedProject>(items: readonly T[], order: readonly string[] | null): T[] => [...items].sort((a, b) => (
  Number(Boolean(b.isStarred)) - Number(Boolean(a.isStarred))
  || (order ? compareByProjectOrder(order, a, b) : lastActivity(b).localeCompare(lastActivity(a)))
));
