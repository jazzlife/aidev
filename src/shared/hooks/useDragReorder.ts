import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

type DragReorderOptions = {
  /** The item ids in display order, split into groups; an item only moves within its own group. */
  groups: readonly (readonly string[])[];
  /** Gets every id in the new order. Absent = reordering is off. */
  onReorder?: (ids: string[]) => void;
};

/** Where the dragged item would land: next to item `id`. */
type DropTarget = { id: string; side: 'before' | 'after' };

type DragState = { draggingId: string; drop: DropTarget | null };

/** A press that moves less than this is not a drag. */
const DRAG_START_PX = 4;
/** Holding the drag this close to the list's edge scrolls it. */
const SCROLL_EDGE_PX = 48;
const MAX_SCROLL_STEP_PX = 14;

const findScroller = (element: HTMLElement): HTMLElement => {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return document.documentElement;
};

/** Every id with `id` moved to position `index` of its group (counted without `id`). */
const moveWithinGroup = (groups: DragReorderOptions['groups'], id: string, index: number): string[] => (
  groups.flatMap((group) => {
    if (!group.includes(id)) return [...group];
    const next = group.filter((other) => other !== id);
    next.splice(index, 0, id);
    return next;
  })
);

/** The gap of the group's rows closest to `y`, or null where dropping would change nothing. */
const findDropTarget = (container: HTMLElement, group: readonly string[], id: string, y: number): DropTarget | null => {
  const rows = [...container.querySelectorAll<HTMLElement>('[data-reorder-id]')]
    .filter((row) => group.includes(row.dataset.reorderId ?? ''));
  const below = rows.findIndex((row) => {
    const box = row.getBoundingClientRect();
    return y < box.top + box.height / 2;
  });
  const gap = below === -1 ? rows.length : below;
  const from = rows.findIndex((row) => row.dataset.reorderId === id);
  if (from === -1 || gap === from || gap === from + 1) return null;
  return gap === rows.length
    ? { id: rows[gap - 1]!.dataset.reorderId!, side: 'after' }
    : { id: rows[gap]!.dataset.reorderId!, side: 'before' };
};

/**
 * Used by the sidebar's project list and the mobile projects tab to reorder rows by dragging a handle (mouse or
 * finger) or with ↑/↓ on it. Spread `containerProps` on the list, mark each row with `data-reorder-id` and its handle
 * with `data-reorder-handle` (give that `touch-action: none`). Rows stay put while dragging — `drop` says where to
 * draw the landing line — so rows of very different heights (expanded projects) do not jump under the pointer.
 */
export function useDragReorder({ groups, onReorder }: DragReorderOptions) {
  // the drag in progress: the row to dim and where to draw the landing line
  const [drag, setDrag] = useState<DragState | null>(null);
  // the list can change during a drag (a websocket update), so a drop is computed from the newest one
  const latest = useRef({ groups, onReorder });
  useEffect(() => { latest.current = { groups, onReorder }; });
  // ends the drag in progress without a move
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const handle = (event.target as Element).closest<HTMLElement>('[data-reorder-handle]');
    const id = handle?.closest<HTMLElement>('[data-reorder-id]')?.dataset.reorderId;
    if (!handle || !id || event.button !== 0 || cancel.current) return;
    // no text selection
    event.preventDefault();
    // keeps the moves coming over an iframe (preview) or outside the window
    try { handle.setPointerCapture(event.pointerId); } catch { /* the window listeners still work */ }

    const container = event.currentTarget;
    const scroller = findScroller(container);
    const { pointerId, clientY: startY } = event;
    let y = startY;
    let active = false;
    let frame = 0;
    let drop: DropTarget | null = null;

    const update = () => {
      const group = latest.current.groups.find((ids) => ids.includes(id)) ?? [];
      const next = findDropTarget(container, group, id, y);
      if (active && next?.id === drop?.id && next?.side === drop?.side) return;
      active = true;
      drop = next;
      setDrag({ draggingId: id, drop });
    };
    const scrollAtEdge = () => {
      const box = scroller.getBoundingClientRect();
      const past = Math.min(0, y - (box.top + SCROLL_EDGE_PX)) || Math.max(0, y - (box.bottom - SCROLL_EDGE_PX));
      if (past) {
        scroller.scrollTop += Math.max(-MAX_SCROLL_STEP_PX, Math.min(MAX_SCROLL_STEP_PX, past / 3));
        update();
      }
      frame = requestAnimationFrame(scrollAtEdge);
    };
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      y = move.clientY;
      if (!active) {
        if (Math.abs(y - startY) < DRAG_START_PX) return;
        frame = requestAnimationFrame(scrollAtEdge);
      }
      update();
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      cancelAnimationFrame(frame);
      cancel.current = null;
      setDrag(null);
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      finish();
      if (!active) return;
      // the click that ends a drag must not open the row under it
      const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);

      const { groups: now, onReorder: commit } = latest.current;
      const rest = now.find((ids) => ids.includes(id))?.filter((other) => other !== id);
      const beside = drop && rest ? rest.indexOf(drop.id) : -1;
      if (drop && beside !== -1) commit?.(moveWithinGroup(now, id, drop.side === 'before' ? beside : beside + 1));
    };
    const onCancel = (cancelled: PointerEvent) => { if (cancelled.pointerId === pointerId) finish(); };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== 'Escape') return;
      key.preventDefault();
      key.stopPropagation();
      finish();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    cancel.current = finish;
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    const handle = (event.target as Element).closest<HTMLElement>('[data-reorder-handle]');
    const id = handle?.closest<HTMLElement>('[data-reorder-id]')?.dataset.reorderId;
    const group = id ? groups.find((ids) => ids.includes(id)) : undefined;
    if (!step || !id || !group) return;
    event.preventDefault();
    const to = group.indexOf(id) + step;
    if (to >= 0 && to < group.length) onReorder?.(moveWithinGroup(groups, id, to));
  };

  return { draggingId: drag?.draggingId ?? null, drop: drag?.drop ?? null, containerProps: { onPointerDown, onKeyDown } };
}
