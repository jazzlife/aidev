import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

/** The drawers show the signed-in engines' usage only; with none signed in, not even the heading (2026-10-13). */
let providers: Record<string, unknown> = {};
vi.mock('@/shared/api', () => ({
  api: { providers: { usageLimits: () => Promise.resolve({ json: () => Promise.resolve({ success: true, data: { providers } }) }) } },
}));

const { UsageLimitPanel, formatObservedAt, shortTimeLeft } = await import('@/modules/aidev-router/UsageLimitPanel');
const framed = () => render(<UsageLimitPanel frame={(panel, toggle) => <section data-testid="frame"><h2>계정 한도{toggle}</h2>{panel}</section>} />);

test('nothing signed in → no panel and no frame', async () => {
  providers = {};
  const { container } = framed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(container.innerHTML, '');
});

test('only the engines the runtime reports are drawn', async () => {
  providers = { claude: { provider: 'claude', observedAt: 0, windows: [], blockedUntil: null } };
  framed();
  await waitFor(() => screen.getByTestId('frame'));
  assert.ok(screen.getByTestId('usage-summary-claude'));
  assert.equal(screen.queryByTestId('usage-summary-codex'), null, 'not signed in: not drawn at all');
});

test('figures read a while ago say when: today by time, yesterday, else the date', () => {
  const now = new Date(2026, 9, 14, 9, 30).getTime();
  assert.equal(formatObservedAt(new Date(2026, 9, 14, 8, 5).getTime(), now), '08:05');
  assert.equal(formatObservedAt(new Date(2026, 9, 13, 23, 16).getTime(), now), '어제 23:16');
  assert.equal(formatObservedAt(new Date(2026, 9, 11, 7, 0).getTime(), now), '10/11 07:00');
});

test('a connected engine with no figures is green with "한도 여유"; a refusal is red with its reset', async () => {
  providers = {
    gemini: { provider: 'gemini', observedAt: 0, windows: [], blockedUntil: null },
    codex: { provider: 'codex', observedAt: Date.now(), windows: [{ type: 'five_hour', utilization: 1, resetsAt: Date.now() + 3_600_000, blocked: true }], blockedUntil: Date.now() + 3_600_000 },
  };
  framed();
  await waitFor(() => screen.getByTestId('usage-summary-gemini'));
  assert.equal(screen.getByTestId('usage-summary-gemini').textContent, '여유');
  assert.equal(screen.queryByTestId('usage-summary-bar-gemini'), null, 'no figure: an empty track');
  assert.equal(screen.getByTestId('usage-summary-bar-codex').style.width, '100%', 'refused: a full bar');
  assert.match(screen.getByTestId('usage-summary-codex').textContent ?? '', /^한도 \((1h|59m)\)$/, 'refused: until it lifts');
  assert.ok(screen.getByTestId('usage-summary-codex').querySelector('.text-red-500'));
  fireEvent.click(screen.getByRole('button', { name: '자세히' }));
  const gemini = screen.getByTestId('usage-gemini');
  assert.match(gemini.textContent ?? '', /Gemini한도 여유/);
  assert.ok(gemini.querySelector('.bg-emerald-500'), 'green: connected');
  assert.doesNotMatch(gemini.textContent ?? '', /정보 없음|0$/);
  const codex = screen.getByTestId('usage-codex');
  assert.match(codex.textContent ?? '', /한도 도달 · 해제까지/);
  assert.ok(codex.querySelector('.bg-red-500'));
});

test('at rest one summary line: each engine\'s logo, its fullest account window\'s use and time left, a model\'s own window left to the details (2026-11-26)', async () => {
  const later = Date.now() + 3_600_000;
  providers = {
    claude: { provider: 'claude', observedAt: Date.now(), blockedUntil: null, windows: [
      { type: 'seven_day', utilization: 0.13, resetsAt: later, blocked: false },
      { type: 'seven_day_overage_included', utilization: 0.5, resetsAt: later, blocked: false },
    ] },
    codex: { provider: 'codex', observedAt: Date.now(), blockedUntil: null, windows: [
      { type: 'five_hour', utilization: 0.1, resetsAt: later, blocked: false },
      { type: 'seven_day', utilization: 0.75, resetsAt: later, blocked: false },
    ] },
  };
  framed();
  await waitFor(() => screen.getByTestId('usage-summary-claude'));
  // the logo names the engine; the use and the time left until that window resets follow, with no window name
  const claude = screen.getByTestId('usage-summary-claude');
  assert.ok(claude.querySelector('svg[aria-label="Claude"]'));
  assert.equal(claude.textContent, '13% (1h)');
  assert.equal(screen.getByTestId('usage-summary-codex').textContent, '75% (1h)');
  assert.ok(screen.getByTestId('usage-summary-codex').querySelector('.text-amber-500'), 'amber: 70% or more');
  // the bar of that window fills to its use, in its colour
  assert.equal(screen.getByTestId('usage-summary-bar-codex').style.width, '75%');
  assert.ok(screen.getByTestId('usage-summary-bar-codex').classList.contains('bg-amber-500'));
  assert.equal(screen.queryByTestId('usage-claude'), null, 'no details at rest');
  // docked at the sidebar's bottom, the details open upward: the chevron points up, then down to fold them
  assert.ok(screen.getByRole('button', { name: '자세히' }).querySelector('.lucide-chevron-up'));
  fireEvent.click(screen.getByRole('button', { name: '자세히' }));
  assert.match(screen.getByTestId('usage-claude').textContent ?? '', /주간 · 별도 모델/);
  assert.ok(screen.getByRole('button', { name: '접기' }).querySelector('.lucide-chevron-down'));
  fireEvent.click(screen.getByRole('button', { name: '접기' }));
  assert.equal(screen.queryByTestId('usage-claude'), null);
});

test('the summary\'s time left: the two largest units, compact', () => {
  const now = new Date(2026, 10, 26, 9, 0).getTime();
  assert.equal(shortTimeLeft(now + (3 * 1440 + 21 * 60) * 60_000, now), '3d21h');
  assert.equal(shortTimeLeft(now + 2 * 1440 * 60_000, now), '2d');
  assert.equal(shortTimeLeft(now + 200 * 60_000, now), '3h20m');
  assert.equal(shortTimeLeft(now + 12 * 60_000, now), '12m');
});

test('signed in but cut off: the summary greys the logo and keeps the last figures; the details grey the dot', async () => {
  providers = { codex: { provider: 'codex', observedAt: Date.now(), blockedUntil: null, disconnected: true, windows: [{ type: 'seven_day', utilization: 0.4, resetsAt: Date.now() + 3_600_000, blocked: false }] } };
  framed();
  await waitFor(() => screen.getByTestId('usage-summary-codex'));
  const codex = screen.getByTestId('usage-summary-codex');
  assert.equal(codex.dataset.disconnected, 'true');
  assert.ok(codex.querySelector('.grayscale'));
  assert.equal(codex.textContent, '40% (1h)');
  fireEvent.click(screen.getByRole('button', { name: '자세히' }));
  assert.ok(screen.getByTestId('usage-codex').querySelector('.bg-muted-foreground\\/50'));
});
