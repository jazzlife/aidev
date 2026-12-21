// every sheet in the minimi folder, by file name: <theme>-<character>.png, and -b / -c for the same role's other people
const SHEETS = import.meta.glob<string>('@/modules/aidev-router/assets/minimi/*.png', { eager: true, import: 'default' });

/** A character the crew can show: the orchestration conductor or a sub-agent's role look. */
export type MinimiCharacter = 'conductor' | 'programmer' | 'reviewer' | 'tester' | 'architect' | 'researcher' | 'designer' | 'worker';

/** The two looks of the crew: kids at work, or cats that work like people. */
export type MinimiTheme = 'human' | 'cat';

/**
 * One character's sprite sheet: eight frames of `w`×`h` pixels in a row (nanobanana art redrawn on its pixel grid).
 * Frames 0-3 work; 4 idle; workers 5 cheer, 6-7 asleep; the conductor 5-6 waving for attention, 7 asleep.
 * `ground` is the feet row inside a frame, `idleHeight` the standing pose's height, by which every character is sized alike.
 */
export type MinimiSprite = { src: string; w: number; h: number; ground: number; idleHeight: number };

/** Each sheet's [frame width, frame height, ground row, standing height] in pixels, by file name (minimi asset pipeline, 2026-12-18). */
const SHEET_SIZES: Record<string, [number, number, number, number]> = {
  'human-conductor': [101, 101, 100, 97],
  'human-programmer': [49, 68, 68, 60], 'human-programmer-b': [73, 84, 84, 83], 'human-programmer-c': [78, 100, 99, 94],
  'human-reviewer': [62, 106, 106, 97], 'human-reviewer-b': [59, 87, 86, 86], 'human-reviewer-c': [61, 97, 97, 96],
  'human-tester': [48, 65, 65, 60], 'human-tester-b': [76, 80, 79, 73], 'human-tester-c': [71, 103, 102, 99],
  'human-architect': [44, 66, 66, 62], 'human-architect-b': [76, 97, 96, 95], 'human-architect-c': [62, 91, 89, 87],
  'human-researcher': [84, 133, 132, 123], 'human-researcher-b': [60, 96, 94, 91], 'human-researcher-c': [60, 97, 96, 95],
  'human-designer': [80, 101, 101, 88], 'human-designer-b': [93, 129, 127, 122], 'human-designer-c': [85, 104, 103, 100],
  'human-worker': [84, 92, 92, 85], 'human-worker-b': [106, 132, 128, 122], 'human-worker-c': [79, 98, 98, 95],
  'cat-conductor': [92, 93, 91, 90],
  'cat-programmer': [55, 64, 64, 61], 'cat-programmer-b': [79, 95, 89, 89], 'cat-programmer-c': [84, 102, 95, 90],
  'cat-reviewer': [45, 64, 63, 57], 'cat-reviewer-b': [86, 102, 102, 101], 'cat-reviewer-c': [92, 101, 100, 99],
  'cat-tester': [74, 94, 94, 85], 'cat-tester-b': [76, 105, 104, 102], 'cat-tester-c': [92, 103, 103, 101],
  'cat-architect': [89, 102, 100, 96], 'cat-architect-b': [62, 65, 64, 61], 'cat-architect-c': [70, 79, 78, 78],
  'cat-researcher': [77, 92, 92, 90], 'cat-researcher-b': [67, 83, 83, 81], 'cat-researcher-c': [71, 101, 101, 99],
  'cat-designer': [97, 104, 104, 101], 'cat-designer-b': [67, 84, 84, 78], 'cat-designer-c': [104, 103, 103, 99],
  'cat-worker': [92, 102, 101, 98], 'cat-worker-b': [81, 92, 92, 84], 'cat-worker-c': [91, 103, 103, 97],
};

const CHARACTERS: MinimiCharacter[] = ['conductor', 'programmer', 'reviewer', 'tester', 'architect', 'researcher', 'designer', 'worker'];

/** One sheet by file name; a size listed without its file (or the reverse) is a pipeline mistake the tests catch. */
function sheet(name: string): MinimiSprite | null {
  const src = Object.entries(SHEETS).find(([path]) => path.endsWith(`/${name}.png`))?.[1];
  const size = SHEET_SIZES[name];
  return src && size ? { src, w: size[0], h: size[1], ground: size[2], idleHeight: size[3] } : null;
}

/**
 * Every character's sheets per theme, the role's first person first; read by OrchestrationCrew through minimiSprite.
 * The conductor is one person; each worker role has three, so sub-agents of the same role look like different people.
 */
export const MINIMI_SPRITES: Record<MinimiTheme, Record<MinimiCharacter, MinimiSprite[]>> = Object.fromEntries(
  (['human', 'cat'] as const).map((theme) => [theme, Object.fromEntries(CHARACTERS.map((character) => [
    character,
    ['', '-b', '-c'].map((variant) => sheet(`${theme}-${character}${variant}`)).filter((found): found is MinimiSprite => found !== null),
  ]))]),
) as Record<MinimiTheme, Record<MinimiCharacter, MinimiSprite[]>>;

/** The sheet of a character's `variant`-th person (cycling when the role has fewer people than that). */
export function minimiSprite(theme: MinimiTheme, character: MinimiCharacter, variant: number): MinimiSprite {
  const sheets = MINIMI_SPRITES[theme][character];
  return sheets[variant % sheets.length];
}

// Role words the user names roles with (ORCHESTRATION-PLAN §5: free text, Korean or English), first match wins.
const ROLE_LOOKS: ReadonlyArray<[MinimiCharacter, RegExp]> = [
  ['reviewer', /리뷰|검토|감수|review|audit|critic/i],
  ['tester', /테스트|검증|\bqa\b|test|verif/i],
  ['architect', /설계|아키텍|기획|계획|plan|architect|design doc|\bspecs?\b/i],
  ['researcher', /조사|리서치|분석|탐색|research|investigat|analy|explor|search/i],
  ['designer', /디자인|퍼블리|\bui\b|\bux\b|design|style|\bcss\b/i],
  ['programmer', /구현|개발|코드|코딩|프론트|백엔드|엔지니어|implement|develop|code|coding|engineer|frontend|backend|build|fix/i],
];

/** The look a sub-agent gets from its role name; a role that names none (or no role) is the handy worker. */
export function roleCharacter(role: string | null): MinimiCharacter {
  if (!role) return 'worker';
  return ROLE_LOOKS.find(([, pattern]) => pattern.test(role))?.[0] ?? 'worker';
}
