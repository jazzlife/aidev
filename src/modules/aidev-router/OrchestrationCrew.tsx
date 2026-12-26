import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Cat, Smile } from 'lucide-react';

import { useOrchestrationCrew } from '@/modules/aidev-router/hooks/useOrchestrationCrew';
import type { CrewMember, CrewPose } from '@/modules/aidev-router/hooks/useOrchestrationCrew';
import { minimiSprite } from '@/modules/aidev-router/utils/minimiSprites';
import type { MinimiCharacter, MinimiTheme } from '@/modules/aidev-router/utils/minimiSprites';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';

/** Every character's standing pose is drawn this tall (CSS px), whatever its sheet's own pixel size. */
const STANDING_PX = 40;
/** Sub-agents drawn at most; the rest are counted. */
const MAX_WORKERS = 7;
/** Members drawn on a phone-width composer (the conductor first). */
const NARROW_MEMBERS = 4;
const THEME_STORAGE_KEY = 'aidev.minimiTheme';
const ENGINE_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' };
/** One loop of each character's work frames (ms): busy hands loop faster. */
const WORK_LOOP_MS: Record<MinimiCharacter, number> = {
  conductor: 1000, programmer: 520, reviewer: 1400, tester: 900, architect: 1300, researcher: 1500, designer: 1000, worker: 640,
};

// keyframes for the frame steps and the body motion; frame offsets come from each sprite's custom properties
const CREW_STYLE = `
@keyframes minimi-frames { from { background-position-x: var(--minimi-from); } to { background-position-x: var(--minimi-to); } }
@keyframes minimi-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-1px); } }
@keyframes minimi-hop { 0%, 100% { transform: translateY(0); } 40% { transform: translateY(-5px); } }
@keyframes minimi-breathe { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(0.97); } }
@keyframes minimi-enter { from { opacity: 0; transform: translateX(-12px); } to { opacity: 1; transform: none; } }
@keyframes minimi-leave { 0% { opacity: 1; transform: none; } 30% { transform: translateY(-9px); } 55% { transform: none; } 70% { transform: translateY(-5px); } 85% { opacity: 1; transform: none; } 100% { opacity: 0; transform: translateX(10px); } }
.minimi-paper { position: absolute; width: 7px; height: 9px; background: #fff; border: 1px solid #555; box-shadow: inset 0 2px 0 -1px #999, inset 0 4px 0 -3px #999; pointer-events: none; z-index: 1; }
@media (prefers-reduced-motion: reduce) { .minimi-crew * { animation: none !important; } }
`;

type PoseMotion = {
  /** The first frame shown and how many frames it steps through (1: a still frame). */
  frame: number;
  frames: number;
  stepMs: number;
  /** The body's own motion over the frames. */
  body: string;
};

/** Which frames and which body motion tell a pose; every pose is motion only, nothing floats above the head. */
function poseMotion(pose: CrewPose, member: CrewMember): PoseMotion {
  switch (pose) {
    case 'work':
      return { frame: 0, frames: 4, stepMs: WORK_LOOP_MS[member.character], body: 'none' };
    case 'alert':
      return { frame: 5, frames: 2, stepMs: 520, body: 'minimi-hop 520ms ease-in-out infinite' };
    case 'cheer':
      return { frame: 5, frames: 1, stepMs: 0, body: 'minimi-leave 1600ms ease-out forwards' };
    case 'sleep':
      return { frame: 7, frames: 1, stepMs: 0, body: 'minimi-breathe 2400ms ease-in-out infinite' };
    default:
      return { frame: 4, frames: 1, stepMs: 0, body: 'minimi-bob 1800ms ease-in-out infinite' };
  }
}

const readTheme = (): MinimiTheme => {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'cat' ? 'cat' : 'human';
  } catch {
    return 'human';
  }
};

const memberTitle = (member: CrewMember, now: number) => {
  const who = [member.engine ? ENGINE_LABELS[member.engine] ?? member.engine : null, member.model].filter(Boolean).join(' ');
  if (member.conductor) return ['지휘자', who].filter(Boolean).join(' · ');
  const minutes = Math.max(0, Math.floor((now - member.startedAt) / 60_000));
  const doing = member.pose === 'cheer' ? '끝!' : member.pose === 'idle' ? `${minutes}분째 · 잠시 조용함` : `${minutes}분째 작업 중`;
  const openable = member.sessionId && !member.leaving;
  return [member.role ?? '하위 작업', who, doing].filter(Boolean).join(' · ') + (openable ? ' — 눌러서 하위 대화 열기' : '');
};

type CrewSpriteProps = {
  member: CrewMember;
  theme: MinimiTheme;
  now: number;
  /** Left out on a phone-width composer, where only the first few fit between the activity tabs. */
  narrowHidden: boolean;
  onOpenSession: (sessionId: string) => void;
};

function CrewSprite({ member, theme, now, narrowHidden, onOpenSession }: CrewSpriteProps) {
  const sprite = minimiSprite(theme, member.character, member.variant);
  const scale = STANDING_PX / sprite.idleHeight;
  const cellWidth = sprite.w * scale;
  const motion = poseMotion(member.pose, member);
  const spriteStyle = {
    width: cellWidth,
    height: sprite.h * scale,
    // rows under the feet (a jump's room) hang below the line, so every character stands on the same ground
    marginBottom: -(sprite.h - sprite.ground) * scale,
    backgroundImage: `url(${sprite.src})`,
    backgroundSize: `${cellWidth * 8}px ${sprite.h * scale}px`,
    backgroundRepeat: 'no-repeat',
    backgroundPositionX: -motion.frame * cellWidth,
    imageRendering: 'pixelated',
    '--minimi-from': `${-motion.frame * cellWidth}px`,
    '--minimi-to': `${-(motion.frame + motion.frames) * cellWidth}px`,
    animation: motion.frames > 1 ? `minimi-frames ${motion.stepMs}ms steps(${motion.frames}) infinite` : 'none',
  } as CSSProperties;
  const label = member.conductor ? '지휘자' : member.role ?? '일꾼';
  const openable = Boolean(member.sessionId) && !member.leaving;
  const title = memberTitle(member, now);

  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={!openable}
      onClick={() => { if (member.sessionId) onOpenSession(member.sessionId); }}
      data-testid="crew-member"
      data-pose={member.pose}
      data-character={member.character}
      data-variant={member.variant}
      data-crew-key={member.key}
      className={cn('group pointer-events-auto relative flex min-w-0 flex-shrink-0 flex-col items-center disabled:cursor-default', narrowHidden && 'max-sm:hidden', openable && 'cursor-pointer')}
      style={{ animation: member.leaving ? undefined : 'minimi-enter 420ms ease-out both' }}
    >
      <span key={member.pose} className="block origin-bottom" style={{ animation: motion.body }}>
        <span className="block" style={spriteStyle} />
      </span>
      {/* the name tag floats over the head on hover only: the feet stand on the input's edge, nothing hangs below */}
      <span className="pointer-events-none absolute bottom-full mb-0.5 flex max-w-24 items-center gap-1 whitespace-nowrap rounded bg-card/90 px-1 text-[10px] leading-4 text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100">
        {/* the engine's mark in grey: a coloured dot read as a status light (Claude's orange as a warning) */}
        {member.engine && <LLMProviderLogo provider={member.engine} className="h-2.5 w-2.5 flex-shrink-0 opacity-70 grayscale" />}
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
}

/** Where a paper goes: from the conductor to a member handed a task, or back from one that finished. */
const dutyOf = (member: CrewMember) => (member.pose === 'cheer' ? 'done' : 'duty');

/**
 * A paper flies along an arc from the conductor to a member that starts a task, and back when it finishes — drawn once
 * per change (not for the crew already at work when the chat is opened), nothing under reduced motion.
 */
function useCrewPapers(strip: RefObject<HTMLDivElement | null>, sessionId: string | null, crew: CrewMember[]) {
  const seen = useRef<{ sessionId: string | null; duty: Map<string, string> } | null>(null);
  useEffect(() => {
    const before = seen.current?.sessionId === sessionId ? seen.current.duty : null;
    const duty = new Map(crew.filter((member) => !member.conductor).map((member) => [member.key, dutyOf(member)]));
    seen.current = { sessionId, duty };
    const root = strip.current;
    // nothing to draw with: no Web Animations (old browsers, tests) or reduced motion
    if (!before || !root || typeof root.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const centre = (key: string) => {
      const element = [...root.querySelectorAll<HTMLElement>('[data-crew-key]')].find((candidate) => candidate.dataset.crewKey === key);
      if (!element) return null;
      const box = element.getBoundingClientRect(); const origin = root.getBoundingClientRect();
      return { x: box.left - origin.left + box.width / 2, y: box.top - origin.top + box.height * 0.35 };
    };
    const fly = (from: string, to: string) => {
      const start = centre(from); const end = centre(to);
      if (!start || !end) return;
      const paper = document.createElement('span');
      paper.className = 'minimi-paper';
      paper.style.left = `${start.x - 4}px`; paper.style.top = `${start.y - 5}px`;
      root.appendChild(paper);
      const dx = end.x - start.x; const dy = end.y - start.y;
      paper.animate([
        { transform: 'translate(0, 0) rotate(0deg)' },
        { transform: `translate(${dx / 2}px, ${Math.min(dy, 0) - 16}px) rotate(${dx > 0 ? 160 : -160}deg)` },
        { transform: `translate(${dx}px, ${dy}px) rotate(${dx > 0 ? 340 : -340}deg)` },
      ], { duration: 700, easing: 'ease-in-out' }).onfinish = () => paper.remove();
    };
    for (const [key, now] of duty) {
      const was = before.get(key);
      if (now === 'duty' && was !== 'duty') fly('conductor', key);
      else if (now === 'done' && was !== 'done') fly(key, 'conductor');
    }
  }, [strip, sessionId, crew]);
}

type OrchestrationCrewProps = {
  sessionId: string | null;
  onOpenSession: (sessionId: string) => void;
  /** Told whether the crew is drawn, so the transcript above can keep its last lines clear of it. */
  onShownChange?: (shown: boolean) => void;
};

/**
 * Used by the chat module's composer: an orchestration chat's conductor and the sub-agents at work as pixel minimi standing on the
 * input's top edge, centred, outside the box — kids or cats, the user's pick — from the chat list's poll. Shown only
 * while there is a crew; a sub-agent at work opens its sub-conversation when clicked.
 */
export function OrchestrationCrew({ sessionId, onOpenSession, onShownChange }: OrchestrationCrewProps) {
  const { crew, now } = useOrchestrationCrew(sessionId);
  // the look the user picked for the crew, kept per browser
  const [theme, setTheme] = useState<MinimiTheme>(readTheme);
  const strip = useRef<HTMLDivElement>(null);
  useCrewPapers(strip, sessionId, crew);
  const shown = crew.length > 0;
  useEffect(() => { onShownChange?.(shown); }, [onShownChange, shown]);
  useEffect(() => () => onShownChange?.(false), [onShownChange]);
  if (!shown) return null;

  const conductor = crew.filter((member) => member.conductor);
  const workers = crew.filter((member) => !member.conductor);
  const hidden = Math.max(0, workers.length - MAX_WORKERS);
  const drawn = [...conductor, ...workers.slice(0, MAX_WORKERS)];
  const nextTheme: MinimiTheme = theme === 'human' ? 'cat' : 'human';
  const switchTheme = () => {
    setTheme(nextTheme);
    try { window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme); } catch { /* private mode: this page only */ }
  };

  return (
    <div ref={strip} className="minimi-crew pointer-events-none absolute bottom-full left-1/2 z-10 flex max-w-full -translate-x-1/2 translate-y-px items-end gap-3" data-testid="orchestration-crew">
      <style>{CREW_STYLE}</style>
      {drawn.map((member, index) => (
        <CrewSprite key={member.key} member={member} theme={theme} now={now} narrowHidden={index >= NARROW_MEMBERS} onOpenSession={onOpenSession} />
      ))}
      {hidden > 0 && <span className="mb-1 flex-shrink-0 text-[11px] tabular-nums text-muted-foreground">+{hidden}</span>}
      <button
        type="button"
        onClick={switchTheme}
        title={nextTheme === 'cat' ? '고양이 일꾼으로 바꾸기' : '사람 일꾼으로 바꾸기'}
        aria-label={nextTheme === 'cat' ? '고양이 일꾼으로 바꾸기' : '사람 일꾼으로 바꾸기'}
        data-testid="crew-theme-toggle"
        className="pointer-events-auto mb-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground/50 transition-colors hover:bg-accent hover:text-foreground"
      >
        {nextTheme === 'cat' ? <Cat className="h-3.5 w-3.5" /> : <Smile className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
