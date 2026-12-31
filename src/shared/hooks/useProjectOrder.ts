import { useSyncExternalStore } from 'react';

import { readProjectOrder, subscribeToUserPreferences } from '@/shared/userSettings';

/** Used by the sidebar and the mobile project lists: the user's own project order, or null while no manual order is on. */
export function useProjectOrder(): readonly string[] | null {
  return useSyncExternalStore(subscribeToUserPreferences, readProjectOrder);
}
