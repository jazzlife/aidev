import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CREW_LEAVE_MS, crewFromStatus, reconcileCrew } from '@/modules/aidev-router/hooks/useOrchestrationCrew';
import { MINIMI_SPRITES, roleCharacter } from '@/modules/aidev-router/utils/minimiSprites';
import type { SessionListStatus, SessionWorker } from '@/shared/types';

/**
 * 2026-12-18: an orchestration chat's conductor and running sub-agents are drawn as pixel minimi in the composer, each at
 * its role's work; states are told by motion only (idle, alert, cheer on finishing, asleep on a usage-limit pause).
 */
let currentStatus: SessionListStatus | null = null;
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useSessionListStatus: () => currentStatus }));
// the chat's stored role table (session settings); the crew strip reads it once per chat
let storedRoles: Record<string, { engine: string; model?: string | null }> | null = null;
vi.mock('@/modules/aidev-router/api', () => ({ aidevApi: { sessionSettings: async () => ({ orchestration: storedRoles ? { conductor: null, roles: storedRoles } : undefined }) } }));

const NOW = 1_000_000_000;
const worker = (role: string | null, startedAt: number, extra: Partial<SessionWorker> = {}): SessionWorker => ({
  role, engine: 'codex', model: 'gpt-6.3', sessionId: null, startedAt, lastProgressAt: NOW, ...extra,
});
const running = (workers: SessionWorker[], extra: Partial<NonNullable<SessionListStatus['running']>> = {}): SessionListStatus => ({
  running: { provider: 'claude', model: 'opus', startedAt: NOW - 60_000, lastProgressAt: NOW, workers, approvals: 0, background: false, ...extra },
  stop: null,
});

describe('role looks', () => {
  it('reads the role name the user gave, in Korean or English', () => {
    expect(roleCharacter('구현')).toBe('programmer');
    expect(roleCharacter('Frontend implementation')).toBe('programmer');
    expect(roleCharacter('리뷰어')).toBe('reviewer');
    expect(roleCharacter('QA')).toBe('tester');
    expect(roleCharacter('설계')).toBe('architect');
    // one job named for several models is one role per model (the gateway's keys)
    for (const role of ['계획(opus)', '계획(astra)', '계획(neon)']) expect(roleCharacter(role)).toBe('architect');
    expect(roleCharacter('자료 조사')).toBe('researcher');
    expect(roleCharacter('UI 디자인')).toBe('designer');
  });
  it('does not take a short word inside another one (build is not UI)', () => {
    expect(roleCharacter('build')).toBe('programmer');
  });
  it('has a sheet for every character in both themes: one conductor, three people per worker role', () => {
    for (const theme of ['human', 'cat'] as const) {
      for (const [character, sheets] of Object.entries(MINIMI_SPRITES[theme])) {
        expect(sheets.length, `${theme} ${character}`).toBe(character === 'conductor' ? 1 : 3);
        for (const sheet of sheets) expect(sheet.src && sheet.idleHeight > 0 && sheet.ground <= sheet.h).toBeTruthy();
      }
    }
  });
  it('gives the handy worker to a role it cannot place, or none', () => {
    expect(roleCharacter('잡무')).toBe('worker');
    expect(roleCharacter(null)).toBe('worker');
  });
});

describe('crew from the chat list status', () => {
  it('shows nothing for a plain chat that runs no sub-agents', () => {
    expect(crewFromStatus(running([]), false, NOW)).toEqual([]);
    expect(crewFromStatus(null, true, NOW)).toEqual([]);
  });
  it('puts the conductor first, then the sub-agents by start time', () => {
    const crew = crewFromStatus(running([worker('리뷰', NOW - 1000), worker('구현', NOW - 5000)]), true, NOW);
    expect(crew.map((member) => member.character)).toEqual(['conductor', 'programmer', 'reviewer']);
    expect(crew.every((member) => member.pose === 'work')).toBe(true);
  });
  it('lets a sub-agent that went quiet stand idle', () => {
    const crew = crewFromStatus(running([worker('구현', NOW - 600_000, { lastProgressAt: NOW - 180_000 })]), true, NOW);
    expect(crew[1].pose).toBe('idle');
  });
  it('has the conductor wave for attention while a tool approval waits', () => {
    expect(crewFromStatus(running([], { approvals: 1 }), true, NOW)[0].pose).toBe('alert');
  });
  it('puts the conductor to sleep while the chat is paused on a usage limit', () => {
    const paused: SessionListStatus = { running: null, stop: { kind: 'paused', detail: null, until: null } };
    const crew = crewFromStatus(paused, true, NOW);
    expect(crew).toHaveLength(1);
    expect(crew[0].pose).toBe('sleep');
  });
});

describe('stable keys', () => {
  it('keeps a sub-agent\'s key when its sub-conversation id arrives, and tells who left', () => {
    const first = reconcileCrew([], crewFromStatus(running([worker('구현', NOW - 5000), worker('리뷰', NOW - 1000)]), true, NOW)).crew;
    // the next poll: the same start moved by the clock shift, the coder got its child session, the reviewer is done
    const next = reconcileCrew(first, crewFromStatus(running([worker('구현', NOW - 4990, { sessionId: 'child-1' })]), true, NOW));
    expect(next.crew[1].key).toBe(first[1].key);
    expect(next.gone.map((member) => member.key)).toEqual([first[2].key]);
  });
});

describe('a person per sub-agent', () => {
  it('draws sub-agents with the same look as different people, and keeps each one\'s person across polls', () => {
    // 기획 and 설계 both look like the architect; 디자인 and 디자인다듬기 both like the designer
    const roles = [worker('기획', NOW - 4000), worker('설계', NOW - 3000), worker('디자인', NOW - 2000), worker('디자인다듬기', NOW - 1000)];
    const first = reconcileCrew([], crewFromStatus(running(roles), true, NOW)).crew;
    expect(first.slice(1).map((member) => [member.character, member.variant])).toEqual([['architect', 0], ['architect', 1], ['designer', 0], ['designer', 1]]);
    // the planner finishes and cheers; a new planning agent must not borrow the person still on the strip
    const second = reconcileCrew(first, crewFromStatus(running(roles.slice(1)), true, NOW));
    expect(second.crew.slice(1).map((member) => member.variant)).toEqual([1, 0, 1]);
    const third = reconcileCrew(second.crew, crewFromStatus(running([...roles.slice(1), worker('기획', NOW)]), true, NOW), second.gone);
    expect(third.crew[4]).toMatchObject({ character: 'architect', variant: 2 });
  });
});

const ROLES = { 기획: { engine: 'claude', model: 'opus' }, 설계: { engine: 'claude', model: 'opus' }, 디자인: { engine: 'gemini', model: 'gemini-neon' }, 디자인다듬기: { engine: 'codex', model: 'astra' } };

describe('named roles stay on the strip', () => {
  it('shows every role the user named, at work when a sub-agent of that role runs and off duty otherwise', () => {
    const crew = reconcileCrew([], crewFromStatus(running([worker('디자인', NOW - 2000, { engine: 'gemini' }), worker(null, NOW - 1000)]), true, NOW, ROLES)).crew;
    expect(crew.map((member) => [member.role, member.pose, member.stationed])).toEqual([
      [null, 'work', false], ['기획', 'off', true], ['설계', 'off', true], ['디자인', 'work', true], ['디자인다듬기', 'off', true], [null, 'work', false],
    ]);
    // 기획·설계 look alike (architect), 디자인·디자인다듬기 too (designer): each is its own person
    expect(crew.slice(1, 5).map((member) => member.variant)).toEqual([0, 1, 0, 1]);
  });
  it('tells which named role just finished its task, and keeps it on the strip', () => {
    const working = reconcileCrew([], crewFromStatus(running([worker('설계', NOW - 2000)]), true, NOW, ROLES)).crew;
    const next = reconcileCrew(working, crewFromStatus(running([]), true, NOW, ROLES));
    expect(next.finished).toEqual(['role:설계']);
    expect(next.gone).toEqual([]);
    expect(next.crew.find((member) => member.role === '설계')).toMatchObject({ pose: 'off', variant: 1 });
  });
  it('lets everyone sleep while the chat is paused on a usage limit', () => {
    const paused: SessionListStatus = { running: null, stop: { kind: 'paused', detail: null, until: null } };
    expect(crewFromStatus(paused, true, NOW, ROLES).every((member) => member.pose === 'sleep')).toBe(true);
  });
});

describe('the crew strip', () => {
  beforeEach(() => { window.localStorage.clear(); });
  afterEach(() => { vi.useRealTimers(); currentStatus = null; storedRoles = null; });

  const renderCrew = async (onOpenSession = vi.fn()) => {
    const { OrchestrationCrew } = await import('@/modules/aidev-router/OrchestrationCrew');
    const view = render(React.createElement(OrchestrationCrew, { sessionId: 'chat-o', onOpenSession }));
    return { ...view, OrchestrationCrew, onOpenSession };
  };

  it('opens a sub-agent\'s sub-conversation when it is clicked', async () => {
    currentStatus = running([worker('구현', Date.now() - 5000, { sessionId: 'child-1', lastProgressAt: Date.now() })]);
    const { onOpenSession } = await renderCrew();
    const members = screen.getAllByTestId('crew-member');
    expect(members.map((member) => member.getAttribute('data-character'))).toEqual(['conductor', 'programmer']);
    fireEvent.click(members[1]);
    expect(onOpenSession).toHaveBeenCalledWith('child-1');
  });

  it('switches between kids and cats and remembers the pick', async () => {
    currentStatus = running([worker('구현', Date.now(), { lastProgressAt: Date.now() })]);
    await renderCrew();
    const spriteOf = () => (screen.getAllByTestId('crew-member')[0].querySelector('span > span') as HTMLElement).style.backgroundImage;
    const before = spriteOf();
    fireEvent.click(screen.getByTestId('crew-theme-toggle'));
    expect(spriteOf()).not.toBe(before);
    expect(window.localStorage.getItem('aidev.minimiTheme')).toBe('cat');
  });

  it('lets a finished sub-agent cheer, then leave', async () => {
    vi.useFakeTimers();
    currentStatus = running([worker('구현', Date.now() - 5000, { lastProgressAt: Date.now() }), worker('리뷰', Date.now() - 1000, { lastProgressAt: Date.now() })]);
    const { rerender, OrchestrationCrew, onOpenSession } = await renderCrew();
    currentStatus = running([worker('구현', Date.now() - 5000, { lastProgressAt: Date.now() })], { lastProgressAt: Date.now() });
    rerender(React.createElement(OrchestrationCrew, { sessionId: 'chat-o', onOpenSession }));
    expect(screen.getAllByTestId('crew-member').map((member) => member.getAttribute('data-pose'))).toEqual(['work', 'work', 'cheer']);
    await act(async () => { vi.advanceTimersByTime(CREW_LEAVE_MS + 10); });
    expect(screen.getAllByTestId('crew-member')).toHaveLength(2);
  });

  it('draws the named roles off duty at a pastime, and lets a finished one cheer and stay', async () => {
    storedRoles = ROLES;
    currentStatus = running([worker('설계', Date.now() - 5000, { lastProgressAt: Date.now() })], { lastProgressAt: Date.now() });
    const { rerender, OrchestrationCrew, onOpenSession } = await renderCrew();
    await act(async () => { await Promise.resolve(); });
    const poses = () => screen.getAllByTestId('crew-member').map((member) => member.getAttribute('data-pose'));
    expect(poses()).toEqual(['work', 'off', 'work', 'off', 'off']);
    expect(screen.getAllByTestId('crew-member')[1].getAttribute('data-activity')).toMatch(/^(rest|idle|stroll|play|chat)$/);
    vi.useFakeTimers();
    currentStatus = running([], { lastProgressAt: Date.now() });
    rerender(React.createElement(OrchestrationCrew, { sessionId: 'chat-o', onOpenSession }));
    expect(poses()).toEqual(['work', 'off', 'cheer', 'off', 'off']);
    await act(async () => { vi.advanceTimersByTime(CREW_LEAVE_MS + 10); });
    expect(poses()).toEqual(['work', 'off', 'off', 'off', 'off']);
  });

  it('takes the sub-agents along without a cheer when the chat stops', async () => {
    currentStatus = running([worker('구현', Date.now(), { lastProgressAt: Date.now() })]);
    const { rerender, OrchestrationCrew, onOpenSession } = await renderCrew();
    currentStatus = null;
    rerender(React.createElement(OrchestrationCrew, { sessionId: 'chat-o', onOpenSession }));
    expect(screen.queryByTestId('orchestration-crew')).toBeNull();
  });
});
