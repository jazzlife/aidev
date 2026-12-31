import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

type DragReorderOptions = {
  /** The item ids in display order, split into groups; an item only moves within its own group. */
  groups: readonly (readonly string[])[];
  /** Gets every id in the new order. Absent = reordering is off. */
  onReorder?: (ids: string[]) => void;
  /**
   * The handle is the row itself: it is picked up by holding it still, so a tap still opens it and a swipe still
   * scrolls, and the keys need Alt. Without it the handle is a grip that drags at once.
   */
  hold?: boolean;
};

/** Where the dragged item would land: next to item `id`. */
type DropTarget = { id: string; side: 'before' | 'after' };

type DragState = { draggingId: string; drop: DropTarget | null };

/** A press that moves less than this is not a drag. */
const DRAG_START_PX = 4;
/** How long a row is held before it is picked up, and how far the press may wander meanwhile. */
const HOLD_MS = 400;
const HOLD_TOLERANCE_PX = 8;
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

/** The click that ends a drag must not open the row under it. Call it on pointerup: the click follows at once. */
const swallowNextClick = () => {
  const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
  window.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', swallow, true), 0);
};

/**
 * Where a drop at `y` lands: a row takes the place of the one it is held over — above it when dragged up, below it
 * when dragged down. Null over its own place.
 */
const findDropTarget = (container: HTMLElement, group: readonly string[], id: string, y: number): DropTarget | null => {
  const rows = [...container.querySelectorAll<HTMLElement>('[data-reorder-id]')]
    .filter((row) => group.includes(row.dataset.reorderId ?? ''));
  const from = rows.findIndex((row) => row.dataset.reorderId === id);
  const under = rows.findIndex((row) => y < row.getBoundingClientRect().bottom);
  const over = under === -1 ? rows.length - 1 : under;
  if (from === -1 || over === from) return null;
  return { id: rows[over]!.dataset.reorderId!, side: over < from ? 'before' : 'after' };
};

/**
 * Used by the sidebar's project list (`hold`: the row itself is held and dragged) and the mobile 순서 변경 view (a grip)
 * to reorder rows with a mouse, a finger or ↑/↓. Spread `containerProps` on the list, mark each row with
 * `data-reorder-id` and its handle with `data-reorder-handle` (a grip needs `touch-action: none`). Rows stay put while dragging — `drop` says where to
 * draw the landing line — so rows of very different heights (expanded projects) do not jump under the pointer.
 */
export function useDragReorder({ groups, onReorder, hold = false }: DragReorderOptions) {
  // the drag in progress: the row to dim and where to draw the landing line
  const [drag, setDrag] = useState<DragState | null>(null);
  // the list can change during a drag (a websocket update), so a drop is computed from the newest one
  const latest = useRef({ groups, onReorder });
  useEffect(() => { latest.current = { groups, onReorder }; });
  // ends the drag in progress without a move
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  // A held row turns a touch that could still scroll into a drag. Only a touchmove listener that was there before the
  // touch began, and is not passive (React's are), can stop that scroll.
  const held = useRef(false);
  const stopListening = useRef<(() => void) | null>(null);
  const ref = useCallback((element: HTMLElement | null) => {
    const keepStill = (touch: TouchEvent) => { if (held.current && touch.cancelable) touch.preventDefault(); };
    stopListening.current?.();
    stopListening.current = null;
    if (!element || !hold) return;
    element.addEventListener('touchmove', keepStill, { passive: false });
    stopListening.current = () => element.removeEventListener('touchmove', keepStill);
  }, [hold]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const handle = (event.target as Element).closest<HTMLElement>('[data-reorder-handle]');
    const id = handle?.closest<HTMLElement>('[data-reorder-id]')?.dataset.reorderId;
    if (!handle || !id || event.button !== 0 || cancel.current) return;
    // no text selection
    if (!hold) event.preventDefault();

    const container = event.currentTarget;
    const scroller = findScroller(container);
    const { pointerId, clientX: startX, clientY: startY } = event;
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
      // a row picked up near the edge stays put until it is moved
      if (past && Math.abs(y - startY) >= DRAG_START_PX) {
        scroller.scrollTop += Math.max(-MAX_SCROLL_STEP_PX, Math.min(MAX_SCROLL_STEP_PX, past / 3));
        update();
      }
      frame = requestAnimationFrame(scrollAtEdge);
    };
    const start = () => {
      // keeps the moves coming over an iframe (preview) or outside the window
      try { handle.setPointerCapture(pointerId); } catch { /* the window listeners still work */ }
      held.current = true;
      frame = requestAnimationFrame(scrollAtEdge);
      update();
    };
    const holdTimer = hold ? window.setTimeout(() => {
      try { navigator.vibrate?.(10); } catch { /* not supported */ }
      start();
    }, HOLD_MS) : undefined;
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      y = move.clientY;
      if (active) update();
      else if (hold) {
        // moved before the hold was over: a scroll or a stray press
        if (Math.hypot(move.clientX - startX, y - startY) > HOLD_TOLERANCE_PX) finish();
      } else if (Math.abs(y - startY) >= DRAG_START_PX) start();
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.clearTimeout(holdTimer);
      cancelAnimationFrame(frame);
      held.current = false;
      cancel.current = null;
      setDrag(null);
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      finish();
      if (!active) return;
      swallowNextClick();
      const { groups: now, onReorder: commit } = latest.current;
      const rest = now.find((ids) => ids.includes(id))?.filter((other) => other !== id);
      const beside = drop && rest ? rest.indexOf(drop.id) : -1;
      if (drop && beside !== -1) commit?.(moveWithinGroup(now, id, drop.side === 'before' ? beside : beside + 1));
    };
    const onCancel = (cancelled: PointerEvent) => { if (cancelled.pointerId === pointerId) finish(); };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || !active) return;
      key.preventDefault();
      key.stopPropagation();
      finish();
      window.addEventListener('pointerup', swallowNextClick, { once: true });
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
    if (!step || !id || !group || (hold && !event.altKey)) return;
    event.preventDefault();
    const to = group.indexOf(id) + step;
    if (to >= 0 && to < group.length) onReorder?.(moveWithinGroup(groups, id, to));
  };

  return { draggingId: drag?.draggingId ?? null, drop: drag?.drop ?? null, containerProps: { ref, onPointerDown, onKeyDown } };
}
