import { useState } from 'react';
import type { CSSProperties } from 'react';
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
      return member.conductor
        ? { frame: 7, frames: 1, stepMs: 0, body: 'minimi-breathe 2400ms ease-in-out infinite' }
        : { frame: 6, frames: 2, stepMs: 1800, body: 'none' };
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
  const doing = member.leaving ? '끝!' : member.pose === 'idle' ? `${minutes}분째 · 잠시 조용함` : `${minutes}분째 작업 중`;
  return [member.role ?? '하위 작업', who, doing].filter(Boolean).join(' · ') + (member.sessionId && !member.leaving ? ' — 눌러서 하위 대화 열기' : '');
};

type CrewSpriteProps = {
  member: CrewMember;
  theme: MinimiTheme;
  now: number;
  onOpenSession: (sessionId: string) => void;
};

function CrewSprite({ member, theme, now, onOpenSession }: CrewSpriteProps) {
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
      className={cn('flex min-w-0 flex-shrink-0 flex-col items-center disabled:cursor-default', openable && 'cursor-pointer')}
      style={{ animation: member.leaving ? undefined : 'minimi-enter 420ms ease-out both' }}
    >
      <span className="block origin-bottom" style={{ animation: motion.body }}>
        <span className="block" style={spriteStyle} />
      </span>
      <span className="flex max-w-[5.5rem] items-center gap-1 text-[10px] leading-3 text-muted-foreground">
        {/* the engine's mark in grey: a coloured dot read as a status light (Claude's orange as a warning) */}
        {member.engine && <LLMProviderLogo provider={member.engine} className="h-2.5 w-2.5 flex-shrink-0 opacity-70 grayscale" />}
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
}

type OrchestrationCrewProps = {
  sessionId: string | null;
  onOpenSession: (sessionId: string) => void;
};

/**
 * Used by the chat module's composer (between the input and its tool row): an orchestration chat's conductor and running
 * sub-agents as pixel minimi working at their roles — kids or cats, the user's pick — from the chat list's poll. Shown
 * only while there is a crew; a sub-agent opens its sub-conversation when clicked.
 */
export function OrchestrationCrew({ sessionId, onOpenSession }: OrchestrationCrewProps) {
  const { crew, now } = useOrchestrationCrew(sessionId);
  // the look the user picked for the crew, kept per browser
  const [theme, setTheme] = useState<MinimiTheme>(readTheme);
  if (crew.length === 0) return null;

  const conductor = crew.filter((member) => member.conductor);
  const workers = crew.filter((member) => !member.conductor);
  const hidden = Math.max(0, workers.length - MAX_WORKERS);
  const nextTheme: MinimiTheme = theme === 'human' ? 'cat' : 'human';
  const switchTheme = () => {
    setTheme(nextTheme);
    try { window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme); } catch { /* private mode: this page only */ }
  };

  return (
    <div className="minimi-crew relative flex items-end gap-3 overflow-hidden border-t border-dashed border-border/50 px-3 pb-0.5 pt-1.5" data-testid="orchestration-crew">
      <style>{CREW_STYLE}</style>
      {[...conductor, ...workers.slice(0, MAX_WORKERS)].map((member) => (
        <CrewSprite key={member.key} member={member} theme={theme} now={now} onOpenSession={onOpenSession} />
      ))}
      {hidden > 0 && <span className="mb-4 flex-shrink-0 text-[11px] tabular-nums text-muted-foreground">+{hidden}</span>}
      <button
        type="button"
        onClick={switchTheme}
        title={nextTheme === 'cat' ? '고양이 일꾼으로 바꾸기' : '사람 일꾼으로 바꾸기'}
        aria-label={nextTheme === 'cat' ? '고양이 일꾼으로 바꾸기' : '사람 일꾼으로 바꾸기'}
        data-testid="crew-theme-toggle"
        className="mb-3 ml-auto flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
      >
        {nextTheme === 'cat' ? <Cat className="h-3.5 w-3.5" /> : <Smile className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
