import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useDragReorder } from '@/shared/hooks/useDragReorder';

const ROW_HEIGHT = 40;
const onReorder = vi.fn();
const onOpen = vi.fn();

function List({ groups, off = false }: { groups: string[][]; off?: boolean }) {
  const { draggingId, drop, containerProps } = useDragReorder({ groups, onReorder: off ? undefined : onReorder });
  return (
    <ul {...containerProps}>
      {groups.flat().map((id) => (
        <li key={id} data-reorder-id={id} data-dragging={draggingId === id || undefined} data-drop={drop?.id === id ? drop.side : undefined} onClick={() => onOpen(id)}>
          <button type="button" data-reorder-handle>{id}</button>
        </li>
      ))}
    </ul>
  );
}

// jsdom has no PointerEvent, and without one the coordinates and button are dropped from the event
class FakePointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; }
}

const row = (id: string) => screen.getByText(id).closest('li')!;
const press = (id: string) => fireEvent.pointerDown(screen.getByText(id), { button: 0, pointerId: 1, clientY: row(id).getBoundingClientRect().top + 20 });
const moveTo = (clientY: number) => fireEvent.pointerMove(window, { pointerId: 1, clientY });
const drop = () => fireEvent.pointerUp(window, { pointerId: 1 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('PointerEvent', window.PointerEvent ?? FakePointerEvent);
  // jsdom has no layout: every row is ROW_HEIGHT tall, in document order
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    const index = this.matches('li') ? [...this.parentElement!.children].indexOf(this) : 0;
    return new DOMRect(0, index * ROW_HEIGHT, 200, this.matches('li') ? ROW_HEIGHT : 1000);
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('dragging down shows where the row lands and drops it there', () => {
  render(<List groups={[['a', 'b', 'c', 'd']]} />);
  press('a');
  moveTo(95); // upper half of c
  expect(row('a').dataset.dragging).toBe('true');
  expect(row('c').dataset.drop).toBe('before');
  drop();
  expect(onReorder).toHaveBeenCalledExactlyOnceWith(['b', 'a', 'c', 'd']);
  expect(row('a').dataset.dragging).toBeUndefined();
});

test('past the last row it lands at the end, above the first at the start', () => {
  render(<List groups={[['a', 'b', 'c']]} />);
  press('a'); moveTo(900); drop();
  expect(onReorder).toHaveBeenLastCalledWith(['b', 'c', 'a']);
  press('c'); moveTo(1); drop();
  expect(onReorder).toHaveBeenLastCalledWith(['c', 'a', 'b']);
});

test('a row never leaves its group', () => {
  render(<List groups={[['star1', 'star2'], ['a', 'b']]} />);
  press('b'); moveTo(1); drop();
  expect(onReorder).toHaveBeenLastCalledWith(['star1', 'star2', 'b', 'a']);
  press('star1'); moveTo(900); drop();
  expect(onReorder).toHaveBeenLastCalledWith(['star2', 'star1', 'a', 'b']);
});

test('a press without a move, a drop in place, Escape and a cancelled pointer change nothing', () => {
  render(<List groups={[['a', 'b', 'c']]} />);
  press('b'); moveTo(62); drop();
  press('b'); moveTo(75); drop();
  press('b'); moveTo(1); fireEvent.keyDown(window, { key: 'Escape' }); drop();
  press('b'); moveTo(1); fireEvent.pointerCancel(window, { pointerId: 1 }); drop();
  expect(onReorder).not.toHaveBeenCalled();
  expect(row('b').dataset.dragging).toBeUndefined();
});

test('the click that ends a drag does not open the row; the next one does', async () => {
  render(<List groups={[['a', 'b', 'c']]} />);
  press('a'); moveTo(95); drop();
  fireEvent.click(row('a'));
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(row('a'));
  expect(onOpen).toHaveBeenCalledWith('a');
});

test('the arrow keys move a row by one, not past the ends of its group', () => {
  render(<List groups={[['star'], ['a', 'b']]} />);
  fireEvent.keyDown(screen.getByText('a'), { key: 'ArrowDown' });
  expect(onReorder).toHaveBeenLastCalledWith(['star', 'b', 'a']);
  fireEvent.keyDown(screen.getByText('a'), { key: 'ArrowUp' });
  fireEvent.keyDown(screen.getByText('star'), { key: 'ArrowDown' });
  expect(onReorder).toHaveBeenCalledTimes(1);
});
