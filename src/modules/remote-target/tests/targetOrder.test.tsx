import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type * as SharedApi from '@/shared/api';

/** "원격 대상": favourites come first and the user's own order is kept for the account, shared PCs included. */
const { json, list } = vi.hoisted(() => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const pc = (id: number, name: string, sharedBy: string | null = null) => ({
    id, name, description: '', platform: 'linux', arch: 'x64', policy: 'full', paired: true, online: false, status: 'offline',
    is_default: id === 1 ? 1 : 0, shared_by: sharedBy, last_seen: null, pairing_code: null, pairing_expires: null, allowed_roots: [], capabilities: null,
  });
  return { json, list: { targets: [pc(1, 'a'), pc(2, 'b'), pc(3, 'c', 'bob')], pc } };
});
vi.mock('@/shared/api', async (original) => {
  const real = await original<typeof SharedApi>();
  return { ...real, api: { ...real.api,
    user: { ...real.api.user, savePreferences: vi.fn(() => Promise.resolve(json({}))) },
    targets: { ...real.api.targets, list: async () => json({ targets: list.targets }), runnerDownloads: async () => json({ files: [] }), shares: async () => json({ shares: [] }) } } };
});
const { TargetsPanel } = await import('@/modules/remote-target/TargetsPanel');
const { readUserPreference, resetUserPreferences } = await import('@/shared/userSettings');

class RO { observe() {} disconnect() {} }
beforeEach(() => { (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = RO; resetUserPreferences(); });

const names = () => [...screen.getByTestId('targets-panel').querySelectorAll('[data-reorder-id]')].map((row) => (row as HTMLElement).dataset.testid!.replace('target-', ''));
const move = (name: string, key: string) => fireEvent.keyDown(screen.getByText(name), { key, altKey: true });

it('keeps the gateway\'s order until one is made, and puts favourites and new PCs where they belong', async () => {
  const { unmount } = render(<TargetsPanel />);
  await screen.findByText('a');
  expect(names()).toEqual(['a', 'b', 'c']);

  move('b', 'ArrowUp');
  expect(names()).toEqual(['b', 'a', 'c']);
  // the shared PC as a favourite: first, and the others cannot be moved above it
  fireEvent.click(screen.getByText('c'));
  fireEvent.click(screen.getByRole('button', { name: '즐겨찾기' }));
  expect(names()).toEqual(['c', 'b', 'a']);
  expect(screen.getAllByRole('img', { name: '즐겨찾기' })).toHaveLength(1);
  move('b', 'ArrowUp');
  expect(names()).toEqual(['c', 'b', 'a']);
  expect(readUserPreference('starredTargets', [])).toEqual([3]);
  expect(readUserPreference('targetOrder', [])).toEqual([2, 1, 3]);

  // a PC registered later comes last; the saved order is still there on the next visit
  unmount();
  list.targets = [list.pc(9, 'Z-first-by-name'.toLowerCase()), ...list.targets];
  render(<TargetsPanel />);
  await screen.findByText('a');
  expect(names()).toEqual(['c', 'b', 'a', 'z-first-by-name']);
  fireEvent.click(screen.getByText('c'));
  fireEvent.click(screen.getByRole('button', { name: '즐겨찾기 해제' }));
  expect(names()).toEqual(['b', 'a', 'c', 'z-first-by-name']);
});
