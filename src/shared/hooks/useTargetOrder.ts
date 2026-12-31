import { useMemo, useSyncExternalStore } from 'react';

import { readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';

// One array for every read, so useSyncExternalStore sees an unchanged snapshot.
const NONE: readonly number[] = [];
const readIds = (key: 'targetOrder' | 'starredTargets'): readonly number[] => {
  const ids = readUserPreference<unknown>(key, NONE);
  return Array.isArray(ids) ? ids as number[] : NONE;
};
const readOrder = () => readIds('targetOrder');
const readStarred = () => readIds('starredTargets');

const toggleStar = (id: number) => {
  const starred = readStarred();
  writeUserPreference('starredTargets', starred.includes(id) ? starred.filter((other) => other !== id) : [...starred, id]);
};

/** `ids` as useDragReorder reports them: every PC's id as text, in the new order. */
const saveOrder = (ids: string[]) => writeUserPreference('targetOrder', ids.map(Number));

/**
 * Used by every list of remote PCs (the "원격 대상" panel, the mobile PC list, the PC pickers): the account's own order
 * and favourites, a shared PC included. `sort` puts favourites first, each group in the user's order; PCs added since
 * come last, as the gateway lists them (by name).
 */
export function useTargetOrder() {
  const order = useSyncExternalStore(subscribeToUserPreferences, readOrder);
  const starred = useSyncExternalStore(subscribeToUserPreferences, readStarred);
  return useMemo(() => {
    const isStarred = (id: number) => starred.includes(id);
    const rank = (id: number) => (order.includes(id) ? order.indexOf(id) : order.length);
    const sort = <T extends { id: number }>(targets: readonly T[]): T[] => (
      [...targets].sort((a, b) => Number(isStarred(b.id)) - Number(isStarred(a.id)) || rank(a.id) - rank(b.id))
    );
    /** The groups a PC can be dragged within (for useDragReorder): the favourites, then the others. */
    const groups = (targets: readonly { id: number }[]) => [true, false].map((star) => (
      sort(targets).filter((target) => isStarred(target.id) === star).map((target) => String(target.id))
    ));
    return { isStarred, sort, groups, toggleStar, saveOrder };
  }, [order, starred]);
}
