import type { openStore } from './store.js';
import { EFFORT_LADDER, ENGINES, ladderName, MODEL_LADDER, routingHint, type Engine } from './store-aidev.js';
import { pickStep, policySteps, type StepPick } from './provider-policy.js';
import { budgetState, topChoice, type LayaClient, type Question } from './laya.js';
import { DEPTH_LEVELS, REMOTE_ACTIONS, RISK_LEVELS, TASK_KIND_CRITERIA, decide } from './laya-questions.js';
import { NaiveBayesRouter, fuse, tokenize } from './classifier.js';
import crypto from 'node:crypto';
import fs from 'node:fs';

/** Weight of Laya vs the lexical prior in the fused agent choice (tuned on the bench set; env LAYA_WEIGHT). */
export const LAYA_WEIGHT = Math.max(0, Math.min(1, Number(process.env.LAYA_WEIGHT ?? 0.3)));   // bench 2026-09-23: plateau 0.2–0.35 (0.833)
/** Weight of Laya vs the lexical prior for task_kind (env LAYA_KIND_WEIGHT). */
export const LAYA_KIND_WEIGHT = Math.max(0, Math.min(1, Number(process.env.LAYA_KIND_WEIGHT ?? 0.35)));
/** Weight of Laya vs the lexical prior for remote_action (env LAYA_REMOTE_WEIGHT; bench: /route/eval remote). */
export const LAYA_REMOTE_WEIGHT = Math.max(0, Math.min(1, Number(process.env.LAYA_REMOTE_WEIGHT ?? 0.35)));
/** A remote action below this fused probability is treated as 'none' (the agent can still reach the PC through its tools). */
export const REMOTE_MIN_P = Math.max(0, Math.min(1, Number(process.env.REMOTE_MIN_P ?? 0.5)));
const nb = new NaiveBayesRouter();
const kindNb = new NaiveBayesRouter();
// remote_action lexical prior: a fixed labelled set shipped with the gateway (data/remote-actions.jsonl), loaded once
const remoteNb = new NaiveBayesRouter();
let remoteLoaded = false;
function loadRemoteExamples() {
  if (remoteLoaded) return;
  remoteLoaded = true;
  try {
    const file = process.env.AIDEV_REMOTE_EXAMPLES_FILE ?? new URL('../data/remote-actions.jsonl', import.meta.url).pathname;
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { text: string; remote_action: string });
    remoteNb.train(rows.filter((r) => r.text && r.remote_action in REMOTE_ACTIONS).map((r) => ({ text: r.text, agent: r.remote_action })));
  } catch (error) { console.warn('[gateway] remote-action examples not loaded:', error instanceof Error ? error.message : error); }
}
/** Lexical prior over REMOTE_ACTIONS ({} when the examples are missing). */
export function remotePrior(text: string) {
  loadRemoteExamples();
  return remoteNb.predict(text, Object.keys(REMOTE_ACTIONS));
}
/** The remote action route() uses: Laya fused with the lexical prior; under `minP` → 'none'. */
export function remoteDecision(layaP: Record<string, number> | null, nbP: Record<string, number> | null, alpha = LAYA_REMOTE_WEIGHT, minP = REMOTE_MIN_P) {
  const probabilities = fuse(layaP, nbP, alpha);
  const top = topChoice({ probabilities });
  return { action: top.choice && top.probability >= minP ? top.choice : 'none', probability: top.probability, probabilities };
}

/** A target named in the command ("m4pro에서 …", "on jazzlife-mac"): the longest registered name that appears as a word. */
export function mentionedTarget<T extends { name: string }>(text: string, targets: T[]): T | null {
  const lower = text.toLowerCase();
  const hits = targets.filter((t) => {
    const name = t.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[- ]?');
    return new RegExp(`(^|[^a-z0-9_-])${name}($|[^a-z0-9_-])`).test(lower);
  });
  return hits.sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

/** Commands about an attached phone/TV/emulator (device.select applies only to these). */
const DEVICE_WORDS = /(기기|디바이스|단말|휴대폰|핸드폰|스마트폰|폰에|폰으로|갤럭시|태블릿|\btv\b|티비|워치|에뮬레이터|시뮬레이터|안드로이드|타이젠|\bdevice\b|\bphone\b|\bemulator\b|\bandroid\b|\btizen\b|\badb\b|\bsdb\b|\bapk\b|\btpk\b|\bwatch\b|\btablet\b)/i;
export function mentionsDevice(text: string) { return DEVICE_WORDS.test(text); }
/** Serials of the devices a target reports (runner caps.devices.{adb,sdb}), tagged with their tool. */
export function targetDevices(capabilities: unknown): Array<{ serial: string; tool: 'adb' | 'sdb' }> {
  const devices = (capabilities as { devices?: { adb?: unknown; sdb?: unknown } } | null)?.devices;
  const list = (tool: 'adb' | 'sdb') => (Array.isArray(devices?.[tool]) ? (devices![tool] as unknown[]).map(String).filter(Boolean).map((serial) => ({ serial, tool })) : []);
  return [...list('adb'), ...list('sdb')];
}
/** Short description of a target for Laya's target.select: platform, tags, tools, devices, screen. */
export function describeTarget(t: { description: string; platform: string | null; tags: string | null; capabilities: string | null }) {
  let caps: { tools?: Record<string, unknown>; screen?: boolean; devices?: unknown } = {};
  try { caps = t.capabilities ? JSON.parse(t.capabilities) : {}; } catch { /* stored by the runner */ }
  let tags: string[] = [];
  try { tags = t.tags ? JSON.parse(t.tags) as string[] : []; } catch { /* legacy */ }
  const devices = targetDevices(caps).map((d) => `${d.tool}:${d.serial}`);
  return [t.description || null, `platform ${t.platform ?? '?'}`, tags.length ? `tags ${tags.join(', ')}` : null,
    caps.tools ? `tools ${Object.keys(caps.tools).join(', ')}` : null, devices.length ? `devices ${devices.join(', ')}` : null, caps.screen ? 'screen capture' : null]
    .filter(Boolean).join('; ').slice(0, 580);
}
let nbVersion = -1;
function retrain(store: Store) {
  if (nbVersion !== store.examplesVersion() || nb.size === 0) { nb.train(store.allExamples()); kindNb.train(store.kindExamples()); nbVersion = store.examplesVersion(); }
}
/** Lexical prior over the caller's catalog; retrained lazily when examples change. */
export function lexicalPrior(store: Store, text: string, names: string[]) {
  retrain(store);
  return nb.predict(text, names);
}
/** Lexical prior over task kinds (same examples, `task_kind` labels); {} until any example carries a label. */
export function kindPrior(store: Store, text: string) {
  retrain(store);
  return kindNb.predict(text, Object.keys(TASK_KIND_CRITERIA));
}
const MIN_EXAMPLES = 10;
/** Per-agent fusion weight: well-exemplified agents use LAYA_WEIGHT, sparse ones lean on Laya. */
export const alphaFor = (name: string) => (nb.count(name) >= MIN_EXAMPLES ? LAYA_WEIGHT : 0.85);

/**
 * Send-time composite decision (IMPLEMENTATION-PLAN §3.1, §3.4): scope → agent → engine → model/effort,
 * plus the lessons/knowledge to inject. One Laya call (plus a shortlist call when the catalog is large).
 */
type Store = ReturnType<typeof openStore>;
export type EngineAvailability = Record<Engine, { allowed: boolean; authenticated: boolean; error?: string | null; /** epoch ms until which the engine refuses on a usage limit (2026-10-09); absent/null = not limited */ limited_until?: number | null }>;
/** The conductor of an orchestration chat (ORCHESTRATION-PLAN §4.4): an engine, and the model/effort when the user named one. */
export type OrchestrationConductor = { engine: Engine; model?: string | null; effort?: string | null };
export type RouteInput = { text: string; sessionId?: string | null; sessionEngine?: Engine | null; preferEngine?: Engine | null; targetId?: number | null; projectHint?: string | null; /** the project folder in the runtime: the judge reads its technology (a new chat; a chat's own project wins) */ projectPath?: string | null; recentFiles?: string[] | null; model?: string | null; effort?: string | null; /** user override: use this agent regardless of Laya's pick */ forceAgent?: string | null; /** D-04: create the specialist of this create-queue entry (the architect turn) */ createProposal?: number | null;
  /** this chat's own ceiling (a new chat sends it with its first message; later it is stored per session) */ effortCap?: Partial<Record<Engine, string>> | null;
  /** this chat's own model floor (same lifecycle as effortCap) */ modelFloor?: Partial<Record<Engine, string>> | null };

// Each engine's ladder ends on its strongest model: Codex 'astra' (= the newest Astra the runtime's CLI lists, its
// resolveCodexModel; Codex rungs are families — store-aidev codexFamily), Claude 'best' (= the latest Fable: the
// runtime hands it to the CLI as 'fable', claudeCliModel; Opus while Fable's weekly share is spent). 'opusplan' is not used at
// the top: it plans with Opus but executes with Sonnet, i.e. weaker than D3 on the hardest tasks.
// OpenCode has no column: its models differ per account, so it always runs on its provider policy (store.providerPolicy).
export const TIER_TABLE: Record<number, Partial<Record<Engine, { model: string; effort: string }>>> = {
  0: { claude: { model: 'haiku', effort: 'low' }, codex: { model: 'luna', effort: 'low' } },
  1: { claude: { model: 'sonnet', effort: 'medium' }, codex: { model: 'terra', effort: 'medium' } },
  2: { claude: { model: 'sonnet', effort: 'high' }, codex: { model: 'terra', effort: 'high' } },
  3: { claude: { model: 'opus', effort: 'high' }, codex: { model: 'sol', effort: 'high' } },
  4: { claude: { model: 'best', effort: 'xhigh' }, codex: { model: 'astra', effort: 'xhigh' } },
};
/** The table's model and effort for a depth; nulls for an engine without a column (its policy's split decides). */
export function tierOf(engine: Engine, depth: number): { model: string | null; effort: string | null } {
  const tier = TIER_TABLE[Math.max(0, Math.min(4, Math.round(depth)))][engine];
  return tier ? { ...tier } : { model: null, effort: null };
}
export const LESSON_TOPK = [0, 3, 5, Infinity, Infinity];
export const PROMPT_BUDGET_CHARS = [2000 * 4, 4000 * 4, 8000 * 4, Infinity, Infinity];
export const KNOWLEDGE_DIGEST_CHARS = [0, 0, 2000 * 4, 8000 * 4, 8000 * 4];

/**
 * The effort a tier runs at under the user's ceiling (§3.4): the top level (D4) uses the ceiling itself
 * — so raising it to max/ultra is how the strongest runs get deeper reasoning — and every other level is
 * lowered to the ceiling when it would exceed it. Used by route() and escalation.decideNext().
 */
export function applyEffortCap(effort: string | null, level: number, engine: Engine, cap: string): string | null {
  if (!effort) return effort;
  const ladder = EFFORT_LADDER[engine];
  const capIndex = ladder.indexOf(cap);
  if (capIndex < 0) return effort;
  if (level >= 4) return cap;
  const index = ladder.indexOf(effort);
  return index > capIndex ? cap : effort;
}

/** The stronger of two efforts on an engine's ladder (unknown values lose). */
export function strongerEffort(engine: Engine, a: string | null, b: string | null): string | null {
  const ladder = EFFORT_LADDER[engine];
  const ia = ladder.indexOf(a ?? ''); const ib = ladder.indexOf(b ?? '');
  return ib > ia ? b : a;
}

/**
 * Raises a tier to the model floor when it is below it (2026-10-07). The floor's own tier effort comes
 * with it (D3 opus/high, not opus/medium) so the run is at least what the table would give that model.
 */
export function applyModelFloor(engine: Engine, tier: { model: string | null; effort: string | null }, floor: string | null | undefined): boolean {
  if (!floor) return false;
  const level = modelRank(engine, floor);
  if (modelRank(engine, tier.model) >= level) return false;
  tier.model = floor;
  tier.effort = strongerEffort(engine, tier.effort, tierOf(engine, level).effort);
  return true;
}

/**
 * Whether a successful run teaches its agent the command (aidev-api: a 'run' routing example). Only a chat's first command
 * (`chat_start`) names its domain: follow-ups such as "진행해봐", a ComfyUI setup step in a chat that had become
 * security-review's (2026-10-13: ComfyUI commands → remote-display-sync at 1.00) or an objection in a network chat
 * (2026-10-19: "같은 ap에 wifi로…" → remote-display-sync) taught the lexical prior words of other domains. Decisions from
 * before `chat_start` still teach unless the chat simply continued with its agent (`agent_source` 'session').
 */
export function runTeachesAgent(answer: string | null | undefined): boolean {
  try {
    const a = JSON.parse(answer ?? '{}') as { agent_source?: string; chat_start?: boolean };
    return typeof a.chat_start === 'boolean' ? a.chat_start : a.agent_source !== 'session';
  } catch { return true; }
}

/**
 * The provider policy's pick for `engine` at `depth` (PROVIDER-ENGINE-PLAN §2.3): the split over the user's model and
 * effort range when the user set a ladder for the engine, else null (the tier table decides). Used by route(),
 * escalation, background design, knowledge checks and the verifier candidates.
 */
export function splitTier(store: Store, userId: number, engine: Engine, depth: number, sessionId?: string | null, inline?: { modelFloor?: Partial<Record<Engine, string>> | null; effortCap?: Partial<Record<Engine, string>> | null }): StepPick | null {
  const policy = store.providerPolicy(userId, engine, sessionId, inline);
  if (!policy.ladder) return null;
  return pickStep(depth, policy, store.stepScores(userId, engine, store.scoreIndex(userId)).scores);
}
/** One line for the plan's reasons: what the split picked and why. */
export function describeStep(engine: Engine, depth: number, step: StepPick): string {
  const at = `${step.model}${step.effort ? `/${step.effort}` : ''}`;
  if (step.q2) return `policy ${engine}: D${depth} above the ceiling model's level → ${at} (ceiling, highest effort)`;
  return `policy ${engine}: D${depth} → ${at} (${step.mode === 'score' ? `score ${step.score} ≥ target ${step.target}` : `step ${step.index + 1}/${step.total}`})`;
}

/** The agent-architect designs a specialist: design work, so its turn runs at least at D3 (§3.4 D3 = 설계·심층). */
export const ARCHITECT_MIN_DEPTH = 3;

/** Minimum depth per task kind: debugging, refactoring and design need a reasoning model even when the command is short. */
export const KIND_MIN_DEPTH: Record<string, number> = { debug: 2, refactor: 2, design: 2, implement: 1, ops: 1, bulk_read: 1, explain: 0 };
const DEPTH_ROUND_UP = 0.65;   // floor(x + 0.65): fractional part ≥ .35 rounds up
const FALLBACK_DEPTH = 2;      // Laya unavailable: assume real work rather than a lookup

/** Strength of a model on its engine's ladder (TIER_TABLE level of its first appearance; aliases included). */
export function modelRank(engine: Engine, model: string | null): number {
  if (!model) return -1;
  const aliases: Record<string, string> = { fable: 'best', 'opus[1m]': 'opus', 'sonnet[1m]': 'sonnet' };
  const name = aliases[model] ?? ladderName(engine, model);
  for (let level = 0; level <= 4; level++) if (TIER_TABLE[level][engine]?.model === name) return level;
  return 2;   // unknown model: treat as mid-tier
}

function clampDepth(d: number) { return Math.max(0, Math.min(4, Math.round(d))); }

/**
 * remote_action on its held-out set (F-08): Laya alone (the old rule: top ≥ 0.6), the lexical prior
 * alone, the fused pick at the configured weight/threshold, and a weight × threshold sweep. `recall`:
 * commands that need the PC and got some action; `false_remote`: 'none' commands sent to the PC.
 */
async function evaluateRemote(laya: LayaClient, rows: Array<{ text: string; remote_action: string; lang?: string }>) {
  const items: Array<{ label: string; lang?: string; laya: Record<string, number> | null; nb: Record<string, number> }> = [];
  let failures = 0;
  for (const row of rows) {
    let layaP: Record<string, number> | null = null;
    try {
      const r = await laya.predict({ command: row.text }, { remote_action: { type: 'choice', instructions: ROUTE_INSTRUCTIONS.remote_action, criteria: REMOTE_ACTIONS } });
      layaP = r.answers.remote_action?.probabilities ?? null;
    } catch { failures++; }
    items.push({ label: row.remote_action, lang: row.lang, laya: layaP, nb: remotePrior(row.text) });
  }
  const score = (pick: (item: typeof items[number]) => string) => {
    let ok = 0, need = 0, hit = 0, none = 0, falseRemote = 0;
    for (const item of items) {
      const p = pick(item);
      if (p === item.label) ok++;
      if (item.label !== 'none') { need++; if (p !== 'none') hit++; } else { none++; if (p !== 'none') falseRemote++; }
    }
    const r3 = (x: number, n: number) => (n ? Number((x / n).toFixed(3)) : null);
    return { accuracy: r3(ok, items.length), recall: r3(hit, need), false_remote: r3(falseRemote, none) };
  };
  const layaOnly = (item: typeof items[number]) => { const t = topChoice({ probabilities: item.laya ?? {} }); return t.choice && t.probability >= 0.6 ? t.choice : 'none'; };
  const sweep: Array<{ alpha: number; min_p: number; accuracy: number | null; recall: number | null; false_remote: number | null }> = [];
  for (const alpha of [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1]) for (const minP of [0.4, 0.5, 0.6, 0.7]) sweep.push({ alpha, min_p: minP, ...score((item) => remoteDecision(item.laya, item.nb, alpha, minP).action) });
  const best = sweep.reduce((a, b) => ((b.accuracy ?? 0) > (a.accuracy ?? 0) ? b : a));
  const fused = score((item) => remoteDecision(item.laya, item.nb).action);
  return {
    n: items.length, laya_failures: failures, laya_weight: LAYA_REMOTE_WEIGHT, min_p: REMOTE_MIN_P,
    fused, laya_only: score(layaOnly), lexical_only: score((item) => remoteDecision(null, item.nb).action),
    fused_ko: (() => { const ko = items.filter((i) => i.lang === "ko"); return ko.length ? Number((ko.filter((i) => remoteDecision(i.laya, i.nb).action === i.label).length / ko.length).toFixed(3)) : null; })(),
    best, sweep,
  };
}

/**
 * Routing evaluation on a labelled command set (admin): Laya-only, lexical-only and fused agent
 * accuracy plus the best fusion weight. Used by /api/aidev/route/eval and verify-b.sh.
 */
export async function evaluateRouting(store: Store, laya: LayaClient, userId: number, rows: Array<{ text: string; agent: string; lang?: string; task_kind?: string | null }>, remoteRows: Array<{ text: string; remote_action: string; lang?: string }> = []) {
  const remote = remoteRows.length ? await evaluateRemote(laya, remoteRows) : null;
  const all = store.agents(userId).filter((a) => a.domain !== 'meta');
  const criteria: Record<string, string> = Object.fromEntries(all.map((a) => [a.name, routingHint(a)]));
  const names = Object.keys(criteria);
  const t0 = Date.now();
  const items: Array<{ text: string; agent: string; lang?: string; kind: string | null; laya: Record<string, number> | null; nb: Record<string, number>; kindLaya: Record<string, number> | null; kindNb: Record<string, number> }> = [];
  let layaFailures = 0;
  for (const row of rows) {
    const nbP = lexicalPrior(store, row.text, names);
    const kindP = kindPrior(store, row.text);
    let layaP: Record<string, number> | null = null; let kindLayaP: Record<string, number> | null = null;
    try {
      const r = await laya.predict({ command: row.text }, { agent: { type: 'choice', instructions: 'Which specialist should handle the developer request in `command`?', criteria }, task_kind: { type: 'choice', instructions: 'What kind of work is this command mainly asking for?', criteria: TASK_KIND_CRITERIA } });
      layaP = r.answers.agent?.probabilities ?? null; kindLayaP = r.answers.task_kind?.probabilities ?? null;
    } catch { layaFailures++; }
    items.push({ text: row.text, agent: row.agent, lang: row.lang, kind: row.task_kind ?? null, laya: layaP, nb: nbP, kindLaya: kindLayaP, kindNb: kindP });
  }
  const top = (p: Record<string, number>) => Object.entries(p).sort((a, b) => b[1] - a[1])[0]?.[0];
  // agent picks mirror route(): a best match under 0.5 is the generalist (the prior is never trained on it)
  const topAgent = (p: Record<string, number>) => { const best = Object.entries(p).sort((a, b) => b[1] - a[1])[0]; return best ? (best[1] < 0.5 ? 'generalist' : best[0]) : undefined; };
  const acc = (pick: (item: typeof items[number]) => string | undefined, filter?: (item: typeof items[number]) => boolean) => {
    const subset = filter ? items.filter(filter) : items; if (!subset.length) return null;
    return Number((subset.filter((item) => pick(item) === item.agent).length / subset.length).toFixed(3));
  };
  const sweep = [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1].map((alpha) => ({ alpha, accuracy: acc((item) => topAgent(fuse(item.laya, item.nb, alpha, (name) => (nb.count(name) >= MIN_EXAMPLES ? alpha : 0.85)))) }));
  const best = sweep.reduce((a, b) => ((b.accuracy ?? 0) > (a.accuracy ?? 0) ? b : a));
  // task_kind: same three-way comparison on the rows that carry a label
  const labelled = items.filter((item) => item.kind);
  const kindAcc = (pick: (item: typeof items[number]) => string | undefined) => (labelled.length ? Number((labelled.filter((item) => pick(item) === item.kind).length / labelled.length).toFixed(3)) : null);
  const kindSweep = [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1].map((alpha) => ({ alpha, accuracy: kindAcc((item) => top(fuse(item.kindLaya, item.kindNb, alpha))) }));
  const kindBest = kindSweep.reduce((a, b) => ((b.accuracy ?? 0) > (a.accuracy ?? 0) ? b : a));
  const kind = {
    n: labelled.length, laya_weight: LAYA_KIND_WEIGHT, examples: store.kindExamples().length,
    laya_only: kindAcc((item) => (item.kindLaya ? top(item.kindLaya) : undefined)), lexical_only: kindAcc((item) => top(item.kindNb)),
    fused: kindAcc((item) => top(fuse(item.kindLaya, item.kindNb, LAYA_KIND_WEIGHT))),
    bulk_read_recall: (() => { const rows = labelled.filter((item) => item.kind === 'bulk_read'); return rows.length ? Number((rows.filter((item) => top(fuse(item.kindLaya, item.kindNb, LAYA_KIND_WEIGHT)) === 'bulk_read').length / rows.length).toFixed(3)) : null; })(),
    best_alpha: kindBest.alpha, sweep: kindSweep,
  };
  return {
    remote,
    kind,
    n: items.length, catalog: names.length, examples: store.exampleCount(), laya_failures: layaFailures, laya_weight: LAYA_WEIGHT,
    laya_only: acc((item) => (item.laya ? topAgent(item.laya) : undefined)), lexical_only: acc((item) => topAgent(item.nb)),
    fused: acc((item) => topAgent(fuse(item.laya, item.nb, LAYA_WEIGHT, alphaFor))),
    fused_ko: acc((item) => topAgent(fuse(item.laya, item.nb, LAYA_WEIGHT, alphaFor)), (item) => item.lang === 'ko'),
    fused_en: acc((item) => topAgent(fuse(item.laya, item.nb, LAYA_WEIGHT, alphaFor)), (item) => item.lang === 'en'),
    sweep, best_alpha: best.alpha, ms: Date.now() - t0,
  };
}

/**
 * The real judge on a labelled set (admin; verify-b.sh): does it give a command to an agent with the expertise for it
 * (`agent`: one of the row's agents at fit ≥ JUDGE_USE_FIT, or `create`: none fits and it proposes the specialist), place
 * commands at a tier that carries them out comfortably (`level` inside the row's range — the D4 rows are the
 * strongest-model cases from the server), and score a chat's agent low exactly when the chat should be handed off. The unit tests use a stand-in judge, so only
 * this says whether the model itself judges as intended.
 */
export async function evaluateJudge(store: Store, userId: number, judge: SpecialistJudge, rows: Array<{ text: string; level?: [number, number]; current?: string; handoff?: boolean; agent?: string[]; create?: boolean; /** the command continues a chat (without `current`: the generalist's) */ continues?: boolean;
  /** the chat as the judge would read it from the transcript (goal, latest requests, last answer, project technology) */ context?: JudgeChatContext }>, concurrency = 3) {
  const specialists = store.agents(userId).filter((a) => a.domain !== 'meta' && a.name !== 'generalist');
  const names = new Set(specialists.map((a) => a.name));
  // a row about an agent this catalog lacks says nothing here
  const usable = rows.filter((row) => (!row.current || names.has(row.current)) && (!row.agent || row.agent.some((name) => name === 'generalist' || names.has(name))));
  const results: Array<{ text: string; ms: number | null; agent: string | null; fit: number | null; proposal: string | null; expected_agent: string[] | null; create_expected: boolean | null; level: number | null; expected_level: [number, number] | null; current: string | null; current_fit: number | null; handoff_expected: boolean | null; ok_agent: boolean | null; ok_level: boolean | null; ok_handoff: boolean | null; error?: string }> = [];
  let next = 0;
  const worker = async () => {
    while (next < usable.length) {
      const row = usable[next++];
      let verdict: JudgeVerdict | null = null; let error: string | undefined;
      try { verdict = await judge({ command: row.text, candidates: specialists.map((a) => ({ name: a.name, description: a.description })), current: row.current ?? null, ...(row.continues || row.current ? { ask: false } : {}), ...(row.context ? { context: row.context } : {}) }); } catch (e) { error = e instanceof Error ? e.message : String(e); }
      const level = typeof verdict?.level === 'number' ? verdict.level : null;
      const currentFit = typeof verdict?.current_fit === 'number' ? verdict.current_fit : null;
      const fit = typeof verdict?.fit === 'number' ? verdict.fit : null;
      // as route() uses it: a command that continues a generalist's chat stays the generalist's
      const used = row.continues && !row.current && verdict?.continues ? 'generalist' : verdict?.agent ?? null;
      const okAgent = row.create ? Boolean(verdict?.new) && (fit === null || fit < JUDGE_USE_FIT || !verdict?.agent)
        : row.agent ? Boolean(used && row.agent.includes(used) && (used === 'generalist' || (fit ?? 0) >= JUDGE_USE_FIT)) : null;
      results.push({ text: row.text, ms: typeof verdict?.ms === 'number' ? verdict.ms : null, agent: verdict?.agent ?? null, fit, proposal: verdict?.new?.name ?? null, expected_agent: row.agent ?? null, create_expected: row.create ?? null, ok_agent: okAgent, level, expected_level: row.level ?? null, current: row.current ?? null, current_fit: currentFit, handoff_expected: row.handoff ?? null,
        ok_level: row.level ? level !== null && level >= row.level[0] && level <= row.level[1] : null,
        ok_handoff: typeof row.handoff === 'boolean' ? currentFit !== null && (currentFit < JUDGE_USE_FIT) === row.handoff : null, ...(error ? { error } : {}) });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  const rate = (items: Array<boolean | null>) => { const scored = items.filter((x): x is boolean => x !== null); return scored.length ? Number((scored.filter(Boolean).length / scored.length).toFixed(3)) : null; };
  const top = results.filter((r) => r.expected_level && r.expected_level[0] >= 4);
  return {
    n: results.length, failures: results.filter((r) => r.error).length,
    agent_accuracy: rate(results.map((r) => r.ok_agent)),
    // how long one verdict takes (three at a time here, so a little slower than a lone send)
    ms_p50: (() => { const ms = results.map((r) => r.ms).filter((x): x is number => x !== null).sort((a, b) => a - b); return ms.length ? ms[Math.floor(ms.length / 2)] : null; })(),
    ms_p90: (() => { const ms = results.map((r) => r.ms).filter((x): x is number => x !== null).sort((a, b) => a - b); return ms.length ? ms[Math.floor(ms.length * 0.9)] : null; })(),
    level_accuracy: rate(results.map((r) => r.ok_level)),
    strongest_recall: rate(top.map((r) => r.level === 4)),
    handoff_accuracy: rate(results.map((r) => r.ok_handoff)),
    results,
  };
}

/**
 * Specialist judge (§3.1): an LLM turn (runtime, Claude sonnet / Codex terra) that picks the EXISTING agent closest
 * to the command and scores how well it covers it. Laya and the lexical prior only rank agents against each other,
 * so their top pick "wins" even when nothing fits; the judge scores the closest agent's fit on an absolute scale.
 * It is used down to JUDGE_USE_FIT; a trivial/domain-less command goes to the generalist; below that a new
 * specialist is created.
 */
export type JudgeVerdict = { agent: string | null; fit: number; reason: string; new: { name: string; domain: string; description: string; technologies: string[] } | null; /** the judge's wording of the clarifying question (used only when Laya's clarify asks) */ question?: string | null;
  /** inside a chat: how well the chat's current agent carries the command as its next turn (absent: not asked, or the judge left it out) */ current_fit?: number | null;
  /** the model tier (0–4) that carries the command out comfortably (absent: an older cached verdict) — the depth the command runs at */ level?: number | null;
  /** in a chat: the command goes on with the chat's work, read from the chat (2026-10-19) — the chat keeps its agent */ continues?: boolean | null;
  engine?: string; ms?: number; source?: 'llm' | 'cache' };
/** What the judge reads besides the command (the runtime's JudgeChatContext): the chat and the project's technology. */
export type JudgeChatContext = { goal: string | null; recent: string[]; lastReply: string | null; stack: string | null };
export type SpecialistJudge = (input: { command: string; candidates: Array<{ name: string; description: string }>; /** the chat's current agent */ current?: string | null;
  /** the chat whose transcript and project the judge reads (runtime) */ sessionId?: string | null; /** a new chat's project folder, for its technology */ projectPath?: string | null;
  /** the chat context as given (the judge eval's rows); the runtime builds it from sessionId otherwise */ context?: JudgeChatContext;
  /** the command starts a new conversation: the judge words a clarifying question (shown only there) */ ask?: boolean }) => Promise<JudgeVerdict | null>;
const normText = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 500);
function cosine(a: string[], b: string[]) {
  const ca = new Map<string, number>(); const cb = new Map<string, number>();
  for (const t of a) ca.set(t, (ca.get(t) ?? 0) + 1);
  for (const t of b) cb.set(t, (cb.get(t) ?? 0) + 1);
  let dot = 0; for (const [t, n] of ca) dot += n * (cb.get(t) ?? 0);
  const na = Math.sqrt([...ca.values()].reduce((x, n) => x + n * n, 0)); const nb = Math.sqrt([...cb.values()].reduce((x, n) => x + n * n, 0));
  return na && nb ? dot / (na * nb) : 0;
}
/** The route questions' wording — one source for the gateway and the Laya calibration bench (pack.sh → questions.json). */
export const ROUTE_INSTRUCTIONS = {
  agent: 'Which specialist should handle the developer request in `command`?',
  task_kind: 'What kind of work is this command mainly asking for?',
  remote_action: 'Does this developer command require running something on the user\'s remote machine, and what?',
};
/**
 * The judge scores how well the closest existing agent covers a command (`fit`, 0..1). That agent is used down to this
 * fit; only below it — the catalog fits too poorly — is a new specialist created (2026-10-10: the judge's yes/no "true
 * specialist" made a near duplicate for every sub-area, e.g. node-sea-bytecode right after build-release-security).
 * 0.6 = the agent covers the command's main technology (a sub-area or neighbouring tool); a same-family-only match
 * (0.4–0.5) is too far (user decision 2026-10-10: 0.4 left too wide a gap). The runtime judge prompt states the same
 * line (specialist-judge.service.ts).
 */
export const JUDGE_USE_FIT = 0.6;
/**
 * A chat's agent keeps its chat while the judge scores it (`current_fit`) at least JUDGE_USE_FIT for the command. Below
 * that it does not carry the command, and the chat is handed off to what the judge found: another specialist, the
 * generalist, or a specialist to create (user decision 2026-10-13: a ComfyUI/Blender setup chat stayed with
 * security-review for every later command after one "remove the exposed key" turn).
 * Above it, a chat moves to another specialist only when the judge scores that one at least JUDGE_USE_FIT and this much above
 * the chat's own agent (`current_fit`: how well it carries the command as its next turn — follow-ups, "push it", "test
 * it again" keep it high). Server decisions 2026-10-12: a fixed 0.8 kept a git chat on UI work the judge gave
 * frontend-react 0.7 (#301), while lowering it to 0.6 alone would have moved a "push from now on" to the git agent (#294).
 */
const SESSION_SWITCH_MARGIN = 0.2;
/** The same, for a verdict without `current_fit` (the judge left it out): the rule before 2026-10-13. */
const SESSION_SWITCH_FIT_UNSCORED = 0.8;
/** A judge-used command becomes a routing example of its agent only at this fit (a low-fit agent used for want of a proposal does not). */
const JUDGE_EXAMPLE_FIT = 0.6;
/** D-04: the same domain this many times → offer to create its specialist (§3.7 "동일 분야 3회"). */
export const CREATE_PROPOSE_AT = 3;
/** D-04: a judge proposal belongs to a queued domain at this token similarity (names vary: verilog-hdl / fpga-hardware). */
const SAME_DOMAIN = 0.5;
const domainTokens = (p: { name: string; domain: string; technologies: string[] }) => tokenize(`${p.name.replace(/-/g, ' ')} ${p.domain} ${p.technologies.join(' ')}`);
/** Counts a quick command toward its domain in the create queue; the entry is proposed when it reaches CREATE_PROPOSE_AT. */
export function enqueueCreate(store: Store, userId: number, p: { name: string; domain: string; description: string; technologies: string[] }, command: string) {
  const tokens = domainTokens(p);
  let best: { id: number; score: number } | null = null;
  for (const row of store.createQueue(userId, ['queued', 'proposed', 'dismissed'])) {
    const score = row.name === p.name ? 1 : cosine(tokens, domainTokens(row));
    if (score >= SAME_DOMAIN && (!best || score > best.score)) best = { id: row.id, score };
  }
  const row = best ? store.bumpCreateQueue(userId, best.id, command) : store.createQueueEntry(userId, store.addCreateQueue(userId, p, command));
  if (!row) return null;
  // a dismissed domain keeps counting but is not offered again
  const proposedNow = row.status === 'queued' && row.count >= CREATE_PROPOSE_AT;
  if (proposedNow) store.setCreateQueueStatus(userId, row.id, 'proposed');
  return { id: row.id, name: row.name, domain: row.domain, count: row.count, proposedNow };
}
/** A domain the user turned down (create queue `dismissed`) is never designed on its own. */
function dismissedDomain(store: Store, userId: number, p: { name: string; domain: string; technologies: string[] }) {
  const tokens = domainTokens(p);
  return store.createQueue(userId, ['dismissed']).some((row) => row.name === p.name || cosine(tokens, domainTokens(row)) >= SAME_DOMAIN);
}
/** Bumped whenever the runtime judge prompt changes meaning (specialist-judge.service.ts): cached verdicts of an older
 *  prompt are not reused. 2: `question` + "command execution is never a specialist"; 3: "size alone never makes a specialist" (2026-10-01);
 *  4: the closest agent with a graded fit instead of a yes/no "true specialist"; 5: a proposal below 0.6, not 0.4 (2026-10-10);
 *  6: `current_fit` of the chat's current agent (2026-10-13);
 *  7: `level`, the model tier that carries the command out comfortably (2026-10-13); 8: sonnet, tier anchors, current_fit required;
 *  9: fit = whether the agent carries the command out with expertise, not the closest domain (2026-10-13);
 *  10: only a content-free follow-up keeps the chat's agent — a command with its own technology is scored on its domain (2026-10-18);
 *  11: a follow-up in a chat without a current agent (the generalist's) is the generalist's — no guessed specialist (2026-10-19);
 *  12: the judge reads the chat and the project's technology, and says whether the command `continues` the chat (2026-10-19). */
const JUDGE_VERSION = 12;
/**
 * How long a send waits for the judge (env AIDEV_JUDGE_WAIT_MS). A verdict takes 1.5–4 s (a warm sonnet process,
 * 2026-10-13) and the typing-time pre-judge usually has it ready; past this the generalist starts the work — never a
 * specialist picked by probability — and the late verdict is cached, so the chat's next command is judged with it in
 * place (a specialist that fits takes the chat over then).
 */
const JUDGE_WAIT_MS = Number(process.env.AIDEV_JUDGE_WAIT_MS ?? 10_000);
const MAX_PREJUDGE_PER_USER = 3;

/** Running judge calls, keyed by user + catalog + command: the typing-time pre-judge and the send share one call. */
const judging = new Map<string, Promise<JudgeVerdict | null>>();

type JudgeContext = { specialists: ReturnType<Store['agents']>; catalogSig: string; textNorm: string; key: string; known: JudgeVerdict | null; current: string | null; ask: boolean;
  /** the chat the judge reads (its transcript and project, in the runtime) */ sessionId: string | null;
  /** an in-flight judge call for the same command as typed a moment ago (sameCommand) */ joinable: Promise<JudgeVerdict | null> | null };

/** How far back a draft's verdict stands for the sent command (the typing-time pre-judge, item 2 of 2026-10-13). */
const DRAFT_VERDICT_MS = 10 * 60_000;
/**
 * The sent command is the draft the judge already saw: equal once spacing and punctuation are dropped, or the draft
 * plus/minus at most two trailing characters ("…추가해" → "…추가해줘"). A judged draft that close is the same
 * command, so its verdict is reused rather than asked again; anything more is judged afresh.
 */
export function sameCommand(a: string, b: string): boolean {
  const strip = (t: string) => t.toLowerCase().replace(/[\s.,!?~…'"`·]+/g, '');
  const x = strip(a); const y = strip(b);
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 8 && long.length - short.length <= 2 && long.startsWith(short);
}
/** What the judge would be asked, and its verdict when this command was already judged against this catalog (cache).
 *  Inside a chat the verdict also scores the chat's current agent, so the cache keeps one per current agent. There is
 *  no shortcut past the judge: whether an agent can carry a command out with expertise is its call, not a word
 *  statistic's (2026-10-13 — the lexical prior's ≥0.9 plus a similar judged command used to stand in for it). */
function judgeContext(store: Store, userId: number, text: string, current: string | null = null, ask = true, sessionId: string | null = null): JudgeContext {
  const specialists = store.agents(userId).filter((a) => a.domain !== 'meta' && a.name !== 'generalist');
  const chatAgent = current && specialists.some((a) => a.name === current) ? current : null;
  // the judge reads the chat (2026-10-19): its verdict holds for the chat as of its last run, not for the words anywhere
  const lastRun = sessionId && !ask ? store.lastRunForSession(userId, sessionId) : undefined;
  const catalogSig = crypto.createHash('sha1').update(`judge${JUDGE_VERSION}|${specialists.map((a) => `${a.name}@${a.version}`).sort().join(',')}${chatAgent ? `|current:${chatAgent}` : ''}${ask ? '' : '|continues'}${lastRun ? `|chat:${sessionId}#${lastRun.id}` : ''}`).digest('hex').slice(0, 16);
  const textNorm = normText(text);
  let known = store.judgeCached(userId, textNorm, catalogSig) as JudgeVerdict | null;
  let joinable: Promise<JudgeVerdict | null> | null = null;
  if (!known) {
    // the draft typed a moment ago, already judged (or being judged) against the same catalog and chat
    const draft = store.recentJudged(userId, catalogSig, Date.now() - DRAFT_VERDICT_MS).find((row) => sameCommand(row.text_norm, textNorm));
    if (draft) known = draft.result as JudgeVerdict;
    else {
      const prefix = `${userId}|${catalogSig}|`;
      const running = [...judging.entries()].find(([key]) => key.startsWith(prefix) && sameCommand(key.slice(prefix.length), textNorm));
      joinable = running?.[1] ?? null;
    }
  }
  if (known) known = { ...known, source: 'cache' };
  return { specialists, catalogSig, textNorm, key: `${userId}|${catalogSig}|${textNorm}`, known, current: chatAgent, ask, joinable, sessionId };
}

/** Whether a command starts a conversation (no run in its chat yet): only there is a clarifying question shown. */
const startsChat = (store: Store, userId: number, sessionId: string | null | undefined) => !(sessionId && store.lastRunForSession(userId, sessionId));

/**
 * The specialist a chat is with, which its follow-ups keep (2026-10-07): the agent of the chat's last run, unless that
 * was a meta agent or the generalist (a generalist chat may move freely) or it no longer exists. Used by route and by
 * the typing-time pre-judge, which must ask the judge the same question as the send.
 */
function chatAgent(store: Store, userId: number, sessionId: string | null | undefined): string | null {
  const prior = sessionId ? store.lastRunForSession(userId, sessionId) : undefined;
  return prior?.agent_name && prior.agent_domain !== 'meta' && prior.agent_name !== 'generalist' && store.agent(userId, prior.agent_name) ? prior.agent_name : null;
}

/** Start (or join) the judge for this command. The verdict is cached when it arrives, even if nobody waits any more. */
function startJudge(store: Store, userId: number, ctx: JudgeContext, text: string, projectPath: string | null, judge: SpecialistJudge): Promise<JudgeVerdict | null> {
  const running = judging.get(ctx.key) ?? ctx.joinable;
  if (running) return running;
  const promise = judge({ command: text, candidates: ctx.specialists.map((a) => ({ name: a.name, description: a.description })), current: ctx.current, ask: ctx.ask, sessionId: ctx.sessionId, projectPath })
    .then((v) => (v ? { ...v, source: 'llm' as const } : null))
    .catch(() => null)
    .then((v) => {
      if (v) store.cacheJudge(userId, ctx.textNorm, ctx.catalogSig, { agent: v.agent, fit: v.fit, reason: v.reason, new: v.new, question: v.question ?? null, current_fit: v.current_fit ?? null, level: v.level ?? null, continues: v.continues ?? null, engine: v.engine });
      return v;
    })
    .finally(() => judging.delete(ctx.key));
  judging.set(ctx.key, promise);
  return promise;
}

const waitAtMost = <T>(promise: Promise<T>, ms: number, onTimeout: T, timedOut?: () => void) => new Promise<T>((resolve) => {
  const timer = setTimeout(() => { timedOut?.(); resolve(onTimeout); }, ms);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(onTimeout); });
});

/**
 * Typing-time pre-judge (§3.1): the composer calls this when the user pauses typing, so the verdict is usually
 * cached by the time they press send (the judge takes ~3 s; Laya ~0.3 s). Never waits for the verdict.
 */
export function prejudge(store: Store, userId: number, input: { text: string; projectPath?: string | null; sessionId?: string | null }, judge: SpecialistJudge | undefined) {
  const text = input.text.trim();
  if (text.length < 4) return { status: 'skipped' as const, reason: 'too short' };
  if (!judge) return { status: 'skipped' as const, reason: 'no engine for the judge' };
  const names = store.agents(userId).filter((a) => a.domain !== 'meta').map((a) => a.name);
  const ctx = judgeContext(store, userId, text, chatAgent(store, userId, input.sessionId), startsChat(store, userId, input.sessionId), input.sessionId ?? null);
  if (!ctx.specialists.length) return { status: 'skipped' as const, reason: 'no specialists' };
  if (ctx.known) return { status: 'cached' as const, agent: ctx.known.agent };
  if (judging.has(ctx.key) || ctx.joinable) return { status: 'running' as const };
  // a fast typist would otherwise start one judge per pause; the latest few are enough
  if ([...judging.keys()].filter((k) => k.startsWith(`${userId}|`)).length >= MAX_PREJUDGE_PER_USER) return { status: 'skipped' as const, reason: 'busy' };
  void startJudge(store, userId, ctx, text, input.projectPath ?? null, judge);
  return { status: 'started' as const };
}

/**
 * The model and effort `engine` runs `agent`'s work at for `depth` (§3.4): the provider policy's split when the user gave the
 * engine a ladder, else the tier table with tier_policy, the agent's pinned model, the model floor and the effort ceiling.
 * route() and the orchestration sub-task route (orchestration.ts) share it; the reasons go to `reason`.
 */
export function tierFor(store: Store, userId: number, engine: Engine, depth: number, agent: { domain: string; model: string | null }, input: Pick<RouteInput, 'sessionId' | 'modelFloor' | 'effortCap'>, reason: string[]) {
  const tier = tierOf(engine, depth);
  // a provider the user gave a ladder: the split over their model and effort range (no tier_policy — their range rules)
  const step = splitTier(store, userId, engine, depth, input.sessionId, { modelFloor: input.modelFloor, effortCap: input.effortCap });
  if (step) {
    tier.model = step.model; tier.effort = step.effort;
    reason.push(describeStep(engine, depth, step));
    // an agent-pinned model applies when it is in the range and stronger (it never weakens a run)
    if (agent.model && agent.model !== step.model) {
      const steps = policySteps(store.providerPolicy(userId, engine, input.sessionId, { modelFloor: input.modelFloor, effortCap: input.effortCap }));
      const own = steps.filter((s) => s.model === agent.model);
      if (own.length && steps.findIndex((s) => s.model === agent.model) > step.index) { tier.model = agent.model; tier.effort = (own.find((s) => s.effort === step.effort) ?? own[0]).effort; reason.push(`agent pins model ${agent.model}`); }
      else reason.push(`agent model ${agent.model} ignored (outside the range or not stronger than ${step.model})`);
    }
  } else if (TIER_TABLE[depth][engine]) {
    const tp = store.tierPolicy(agent.domain, depth, engine);
    if (tp?.model) { tier.model = tp.model; tier.effort = tp.effort ?? tier.effort; reason.push(`tier_policy override ${tp.model}/${tp.effort}`); }
    // an agent-pinned model applies only when it is at least as strong as the tier's (it never weakens a run) — and
    // never a model of another engine's ladder (an agent pinned to opus running on Codex keeps Codex's model)
    const foreign = agent.model !== null && ENGINES.some((other) => other !== engine && MODEL_LADDER[other].includes(ladderName(other, agent.model!)));
    if (foreign) reason.push(`agent model ${agent.model} ignored (not a ${engine} model)`);
    else if (agent.model && modelRank(engine, agent.model) >= modelRank(engine, tier.model)) { if (agent.model !== tier.model) reason.push(`agent pins model ${agent.model}`); tier.model = agent.model; }
    else if (agent.model) reason.push(`agent model ${agent.model} ignored (weaker than ${tier.model})`);
    // the user's model floor (account, or this chat's): never a weaker model than that, whatever the depth
    const floorInfo = store.effectiveModelFloor(userId, input.sessionId, input.modelFloor);
    const below = tier.model;
    if (applyModelFloor(engine, tier, floorInfo.floor[engine])) reason.push(`model floor ${tier.model}/${tier.effort} (${floorInfo.chat?.[engine] ? 'this chat' : 'account'}) over ${below}`);
    // the user's effort ceiling: the top tier runs at the ceiling, no tier goes above it
    const capInfo = store.effectiveEffortCap(userId, input.sessionId, input.effortCap);
    const ceiling = capInfo.cap[engine];
    const capped = applyEffortCap(tier.effort, tp?.level ?? depth, engine, ceiling);
    if (capped !== tier.effort) { reason.push(`effort ${tier.effort} → ${capped} (ceiling ${ceiling}${capInfo.chat?.[engine] ? ', this chat' : ''})`); tier.effort = capped; }
  }
  return { tier, step };
}

export async function route(store: Store, laya: LayaClient, userId: number, engines: EngineAvailability, input: RouteInput, opts: { judge?: SpecialistJudge; /** how long this send waits for the judge (default JUDGE_WAIT_MS) */ judgeWaitMs?: number;
  /** an orchestration turn (ORCHESTRATION-PLAN §4): the conductor the user named, resolved alongside the judge; absent for every other turn */ orchestration?: { conductor: Promise<OrchestrationConductor | null> } } = {}) {
  const t0 = Date.now();
  const reason: string[] = [];
  const text = input.text.trim();
  if (!text) throw new Error('text required');

  // ---- catalog ---------------------------------------------------------------------
  const all = store.agents(userId).filter((a) => a.domain !== 'meta');
  // Laya's option head is ~192 tokens for ALL options together, so every agent is presented as
  // "name: <short hint>"; the long bilingual descriptions would be truncated to their first words.
  const catalog: Record<string, string> = Object.fromEntries(all.map((a) => [a.name, routingHint(a)]));
  const descriptions: Record<string, string> = Object.fromEntries(all.map((a) => [a.name, a.description]));
  const state = budgetState({ command: text, project: input.projectHint ?? undefined, recent_files: input.recentFiles?.slice(0, 10)?.join(', ') || undefined });
  const agentInstructions = ROUTE_INSTRUCTIONS.agent;
  let shortlisted: string[] | null = null;
  let criteria = catalog;
  if (Object.keys(catalog).length > 20) {
    shortlisted = await laya.shortlist(state, catalog, 20, agentInstructions);
    if (!shortlisted.includes('generalist') && catalog.generalist) shortlisted.push('generalist');
    criteria = Object.fromEntries(shortlisted.map((k) => [k, catalog[k]]));
  }
  const targets = store.targets(userId).filter((t) => t.status === 'online');
  const questions: Record<string, Question> = {
    agent: { type: 'choice', instructions: agentInstructions, criteria },
    needs_new: { type: 'noul', instructions: 'Does this command need a specialist that is NOT in the list above (none of the listed agents fits the domain well)?' },
    depth: { type: 'score', instructions: 'How deep is this task?', criteria: DEPTH_LEVELS },
    task_kind: { type: 'choice', instructions: ROUTE_INSTRUCTIONS.task_kind, criteria: TASK_KIND_CRITERIA },
    risk: { type: 'score', instructions: 'How risky is executing this command on a developer workstation?', criteria: RISK_LEVELS },
    multi_domain: { type: 'noul', instructions: 'Does this command span two or more distinct specialist domains (for example frontend and database)?' },
    clarify: { type: 'noul', instructions: 'Is essential information missing (which file, project, target, expected behavior) so that one clarifying question should be asked before starting?' },
  };
  if (targets.length) questions.remote_action = { type: 'choice', instructions: ROUTE_INSTRUCTIONS.remote_action, criteria: REMOTE_ACTIONS };

  // ---- Laya --------------------------------------------------------------------------
  let fallback = false; let latency: number | null = null; let device: string | null = null; let layaError: string | null = null;
  let agentTop = { choice: 'generalist' as string | null, probability: 0, confidence: 0, ranked: [] as Array<[string, number]> };
  let needsNew = 0, depthRaw = 1, risk = 1, multiDomain = 0, clarify = 0, taskKind = 'implement', taskKindP = 0, remoteAction = 'none', remoteActionP = 0;
  let probabilities: Record<string, unknown> = {};
  const nbProbs = lexicalPrior(store, text, Object.keys(criteria));
  const nbTop = topChoice({ probabilities: nbProbs });
  const kindProbs = kindPrior(store, text);
  // remote_action: only asked when a PC is online; Laya fused with the lexical prior (bench: /route/eval remote)
  const remoteNbProbs = targets.length ? remotePrior(text) : {};
  let layaProbs: Record<string, number> | null = null;
  // ---- specialist judge: cached verdict, else an LLM turn (runs alongside Laya)
  // inside a chat the judge also scores the chat's agent (a forced agent or a queued design keeps no chat agent); with a
  // forced agent the judge still runs: its level sets the model tier, its agent is not used
  const chatStart = startsChat(store, userId, input.sessionId);
  const jctx = judgeContext(store, userId, text, input.forceAgent || input.createProposal ? null : chatAgent(store, userId, input.sessionId), chatStart, input.sessionId ?? null);
  let verdict: JudgeVerdict | null = jctx.known;
  const judgeT0 = Date.now();
  let judgeTimedOut = false;
  const joined = !verdict && (judging.has(jctx.key) || Boolean(jctx.joinable));
  const judgePromise: Promise<JudgeVerdict | null> = verdict || !opts.judge || !jctx.specialists.length
    ? Promise.resolve(verdict)
    : waitAtMost(startJudge(store, userId, jctx, text, input.projectPath ?? null, opts.judge), opts.judgeWaitMs ?? JUDGE_WAIT_MS, null, () => { judgeTimedOut = true; });
  try {
    const r = await laya.predict(state, questions);
    latency = r.latency_ms ?? null; device = r.device ?? null;
    layaProbs = r.answers.agent?.probabilities ?? null;
    // Laya zero-shot is weak on 13-way agent choice; the lexical prior over agent examples carries
    // most of the signal (bench: NB 0.78 vs Laya 0.44) — fused in log space, weight LAYA_WEIGHT.
    agentTop = topChoice({ probabilities: fuse(layaProbs, nbProbs, LAYA_WEIGHT, alphaFor) });
    needsNew = r.answers.needs_new?.noul ?? 0;
    depthRaw = r.answers.depth?.score ?? 1;
    risk = r.answers.risk?.score ?? 1;
    multiDomain = r.answers.multi_domain?.noul ?? 0;
    clarify = r.answers.clarify?.noul ?? 0;
    // task_kind: the volume cues that mark bulk_read (line counts, "all files", log paths) are lexical,
    // so the same fusion applies (bench: see /route/eval kind_*).
    const tk = topChoice({ probabilities: fuse(r.answers.task_kind?.probabilities ?? null, kindProbs, LAYA_KIND_WEIGHT) }); taskKind = tk.choice ?? 'implement'; taskKindP = tk.probability;
    if (targets.length) { const ra = remoteDecision(r.answers.remote_action?.probabilities ?? null, remoteNbProbs); remoteAction = ra.action; remoteActionP = ra.probability; }
    probabilities = { agent: fuse(layaProbs, nbProbs, LAYA_WEIGHT, alphaFor), agent_laya: layaProbs, agent_nb: nbProbs, task_kind: fuse(r.answers.task_kind?.probabilities ?? null, kindProbs, LAYA_KIND_WEIGHT), task_kind_laya: r.answers.task_kind?.probabilities, task_kind_nb: kindProbs, depth: r.answers.depth?.probabilities, risk: r.answers.risk?.probabilities, remote_action: targets.length ? fuse(r.answers.remote_action?.probabilities ?? null, remoteNbProbs, LAYA_REMOTE_WEIGHT) : undefined, remote_action_laya: r.answers.remote_action?.probabilities, remote_action_nb: targets.length ? remoteNbProbs : undefined, needs_new: needsNew, multi_domain: multiDomain, clarify };
  } catch (error) {
    fallback = true; layaError = error instanceof Error ? error.message : String(error);
    // Laya down: the lexical prior alone still routes (agent only); scope falls back to D1/implement.
    if (Object.keys(nbProbs).length) { agentTop = topChoice({ probabilities: nbProbs }); probabilities = { agent: nbProbs, agent_nb: nbProbs }; }
    if (Object.keys(kindProbs).length) { const tk = topChoice({ probabilities: kindProbs }); taskKind = tk.choice ?? 'implement'; taskKindP = tk.probability; probabilities.task_kind = kindProbs; }
    if (Object.keys(remoteNbProbs).length) { const ra = remoteDecision(null, remoteNbProbs); remoteAction = ra.action; remoteActionP = ra.probability; probabilities.remote_action = remoteNbProbs; }
    depthRaw = FALLBACK_DEPTH;
    reason.push(`Laya unavailable (${layaError}); lexical prior only, depth D${FALLBACK_DEPTH}`);
  }

  // ---- agent decision (§0 expertise↔speed) ------------------------------------------------
  // Quality first (§3.4): an in-between depth score rounds up from .35, not .5 — a too-weak model costs
  // a failed run, a slightly stronger one only some usage.
  const layaDepth = clampDepth(Math.floor(depthRaw + (risk >= 1.5 ? 1 : 0) + DEPTH_ROUND_UP));
  let agentName = 'generalist';
  let decision: 'use' | 'generalist' | 'create' | 'create_background' = 'use';
  // how long the send waited for the judge beyond Laya (0 when the verdict was cached or pre-judged in time)
  const layaDoneAt = Date.now();
  verdict = await judgePromise;
  const judgeWaitMs = Date.now() - layaDoneAt;
  // The model tier (§3.4, user decision 2026-10-13): the one that carries the work out comfortably, not one that would
  // barely manage — the judge places the command against each tier's reliable range (specialist-judge.service.ts
  // `level`). Laya's depth score is the fallback when no verdict carries a level: its expectation stays inside
  // 0.04–2.60 on the server (475 decisions), so on its own it never reaches D4 and the strongest models never run.
  const judgedLevel = typeof verdict?.level === 'number' && Number.isFinite(verdict.level) ? clampDepth(verdict.level) : null;
  const scoredDepth = judgedLevel ?? layaDepth;
  if (judgedLevel !== null) reason.push(`judge: comfortable at D${judgedLevel} (Laya D${layaDepth})`);
  else if (risk >= 1.5) reason.push(`risk ${risk.toFixed(1)} → depth +1`);
  if (!verdict && !input.forceAgent && opts.judge && jctx.specialists.length) reason.push(judgeTimedOut ? `specialist judge still running after ${Math.round((Date.now() - judgeT0) / 1000)}s — its verdict is cached for the next send` : 'specialist judge failed');
  let proposal: JudgeVerdict['new'] = null;
  if (input.forceAgent) { /* handled below */ }
  else if (verdict) {
    const judged = verdict.agent && verdict.agent !== 'generalist' ? store.agent(userId, verdict.agent) : undefined;
    // an agent is used only when the judge finds it carries the command out with expertise (fit ≥ JUDGE_USE_FIT)
    if (judged && judged.domain !== 'meta' && verdict.fit >= JUDGE_USE_FIT) {
      agentName = judged.name; decision = 'use';
      reason.push(`specialist judge: ${judged.name} (fit ${verdict.fit.toFixed(2)}, ${verdict.source}${verdict.reason ? `: ${verdict.reason}` : ''})${agentTop.choice !== judged.name ? ` — ranker had ${agentTop.choice} ${agentTop.probability.toFixed(2)}` : ''}`);
      // a confirmed command becomes an example of that specialist: the lexical prior learns from the judge — only from a
      // chat's first command, which names its domain; inside a chat a follow-up or an objection says nothing about it
      if (verdict.source === 'llm' && verdict.fit >= JUDGE_EXAMPLE_FIT && chatStart) store.addExamples(judged.id, [{ text, source: 'judge', taskKind: null }]);
    } else if (verdict.agent === 'generalist') {
      agentName = 'generalist'; decision = 'generalist';
      reason.push(`specialist judge: general request → generalist${verdict.reason ? ` (${verdict.reason})` : ''}`);
    } else if (!verdict.new && verdict.question) {
      // no specialist and no domain to propose because the command itself is unclear ("그 버그 고쳐줘"):
      // creating an agent would be a guess — the generalist runs it and the clarify prompt can ask first
      agentName = 'generalist'; decision = 'generalist';
      reason.push(`specialist judge: command unclear, no domain to create for → generalist (${verdict.question})`);
    } else if (!verdict.new) {
      // no agent has the expertise and the judge names no concrete domain to create one for: not a weak specialist
      agentName = 'generalist'; decision = 'generalist';
      reason.push(`specialist judge: ${judged ? `${judged.name} lacks the expertise (${verdict.fit.toFixed(2)} < ${JUDGE_USE_FIT})` : 'no specialist has the expertise'}, no domain to create for → generalist${verdict.reason ? ` (${verdict.reason})` : ''}`);
    } else {
      agentName = 'generalist'; decision = 'create'; proposal = verdict.new;
      reason.push(`specialist judge: ${judged ? `closest ${judged.name} fits too poorly (${verdict.fit.toFixed(2)} < ${JUDGE_USE_FIT})` : 'no existing specialist'}${verdict.new ? ` → create ${verdict.new.name} (${verdict.new.domain})` : ''}${verdict.reason ? `: ${verdict.reason}` : ''}`);
    }
  }
  else {
    // No verdict (no engine for the judge, or it failed): no specialist is picked or created by probability — whether
    // an agent can carry the command out with expertise is the judge's call alone (user decision 2026-10-13). Laya's
    // and the lexical prior's pick stays in the log (probabilities) only.
    agentName = 'generalist'; decision = 'generalist';
    reason.push(`no specialist judge verdict → generalist (ranker had ${agentTop.choice ?? '-'} ${agentTop.probability.toFixed(2)}, not used)`);
  }
  if (input.forceAgent && store.agent(userId, input.forceAgent)) { agentName = input.forceAgent; decision = 'use'; reason.push(`user override → ${agentName}`); }
  // D-04: the user accepted a queued proposal — this turn goes to the agent-architect with that domain
  const fromQueue = input.createProposal ? store.createQueueEntry(userId, input.createProposal) : null;
  if (fromQueue) {
    agentName = 'generalist'; decision = 'create';
    proposal = { name: fromQueue.name, domain: fromQueue.domain, description: fromQueue.description, technologies: fromQueue.technologies };
    reason.push(`create queue #${fromQueue.id}: ${fromQueue.name} (${fromQueue.count} commands)`);
  }
  const needsLlmAnalysis = !fallback && (agentTop.probability < 0.5 || depthRaw >= 2.5 || multiDomain > 0.6);
  // A chat keeps its specialist and never drops a tier (2026-10-07). Follow-ups ("진행해", "완료했니?", a
  // correction) used to be routed as fresh turns: a D3 opus conversation continued as a D1/D2 sonnet
  // generalist turn, and the judge sometimes proposed creating a new agent for a one-line reply inside
  // a specialist's conversation (server decisions #637/#639). The chat's last run sets the depth floor
  // and keeps its agent unless the user forces one, the app re-sends with one, the judge finds the agent does not
  // carry the command (handoff, below) or finds a different specialist that clearly fits better (2026-10-13: scored
  // against the chat's own agent, SESSION_SWITCH_MARGIN). A generalist chat may still move to a specialist.
  const prior = input.sessionId && !input.forceAgent && !fromQueue ? store.lastRunForSession(userId, input.sessionId) : undefined;
  const sessionFloor = prior && prior.depth !== null && prior.agent_domain !== 'meta' ? clampDepth(prior.depth) : 0;
  const priorAgent = prior ? chatAgent(store, userId, input.sessionId) : null;
  // The judge read the chat (2026-10-19): a command that continues its work stays with the chat's agent — a generalist's
  // chat with the generalist (its follow-ups went to whichever specialist their words resembled: "같은 ap에 wifi로…" →
  // remote-display-sync), a specialist's chat with it unless the work has left its domain (current_fit, the handoff
  // below). Only different work picks another agent. The agent-architect's turn is no chat agent.
  const continuesChat = Boolean(prior && (prior.agent_name === 'generalist' || prior.agent_domain !== 'meta') && verdict?.continues === true);
  if (continuesChat && !priorAgent && (agentName !== 'generalist' || decision === 'create')) {
    reason.push(`judge: continues the generalist's chat → generalist (closest ${verdict?.agent ?? '-'} ${verdict ? verdict.fit.toFixed(2) : '-'} not used)`);
    agentName = 'generalist'; decision = 'generalist'; proposal = null;
  }
  // The judge's score of the chat's own agent for this command (asked with it as the chat's current agent). Under
  // JUDGE_USE_FIT that agent does not carry the command and the chat is handed off to what the judge found: a specialist
  // that fits (at least JUDGE_USE_FIT), a new specialist (designed in the background below — the generalist runs this
  // turn and the new specialist takes the chat's next one), or else the generalist.
  const chatFit = priorAgent && verdict && jctx.current === priorAgent && typeof verdict.current_fit === 'number' ? verdict.current_fit : null;
  if (priorAgent && chatFit !== null && chatFit < JUDGE_USE_FIT) {
    if (decision === 'use' && agentName !== 'generalist' && !(verdict?.agent === agentName && verdict.fit >= JUDGE_USE_FIT)) { agentName = 'generalist'; decision = 'generalist'; }
    reason.push(`session agent ${priorAgent} fits this command poorly (${chatFit.toFixed(2)} < ${JUDGE_USE_FIT}) → handoff to ${decision === 'create' ? `a new ${proposal?.name ?? 'specialist'}` : agentName}`);
  } else if (priorAgent && agentName !== priorAgent) {
    const other = verdict?.agent && verdict.agent === agentName && verdict.agent !== 'generalist' && decision === 'use' ? verdict : null;
    const currentFit = typeof other?.current_fit === 'number' ? other.current_fit : null;
    const judgedOther = !continuesChat && Boolean(other && (currentFit !== null
      ? other.fit >= JUDGE_USE_FIT && other.fit - currentFit >= SESSION_SWITCH_MARGIN
      : other.fit >= SESSION_SWITCH_FIT_UNSCORED));
    const scores = other ? ` — judge ${agentName} ${other.fit.toFixed(2)}${currentFit !== null ? ` vs ${priorAgent} ${currentFit.toFixed(2)}` : ''}` : '';
    if (!judgedOther) {
      reason.push(`session agent ${priorAgent} kept (${continuesChat ? 'judge: continues the chat' : 'follow-up'}; router had ${agentName}${decision !== 'use' ? `, ${decision}` : ''}${scores})`);
      agentName = priorAgent; decision = 'use'; proposal = null;
    } else reason.push(`session agent ${priorAgent} → ${agentName}${scores}`);
  }
  // D-04 (§3.7): no specialist but quick work (D0–1) runs on the generalist now; its domain goes to the create queue.
  // The size of the work is Laya's score: a kind floor (refactor ≥ D2 for a one-line rename) asks for a stronger
  // model, it does not make the work big enough to design a specialist first (server: "Godot 노드 이름 하나 바꿔줘").
  if (decision === 'create' && scoredDepth <= 1 && !fromQueue) {
    decision = 'create_background';
    reason.push(`quick work (scored D${scoredDepth}) → generalist now${proposal ? `, ${proposal.name} queued for creation` : ''}`);
  }
  // The agent-architect never takes a turn of a chat: the routed agent answers now, the proposed specialist is designed
  // out of band (aidev-api designAgent) and takes the next command of its domain. In an ongoing chat (2026-10-10) the
  // resumed architect answered the question instead of designing (server run #219); in a new chat (2026-11-09) the
  // app reading the design back from the chat lost it to the user cutting in (run #1748) and to a mistyped closing
  // tag (run #1688). A create-queue entry accepted by an older app (createProposal) still gets its architect turn.
  let designInBackground = false;
  if (decision === 'create' && !fromQueue) {
    decision = 'create_background'; designInBackground = Boolean(proposal && !dismissedDomain(store, userId, proposal));
    reason.push(`no specialist → ${agentName} now${proposal ? `, ${proposal.name} ${designInBackground ? 'designed in the background' : 'dismissed before — not designed'}` : ''}`);
  }
  // Clarify (§3.1): the judge decides when it ran — on the server Laya's clarify did not separate vague from specific
  // commands (0.36 "로그인 버튼 고쳐줘" vs 0.42 with the file and behavior named) while the judge got 3/3. Laya decides
  // only without a verdict that carries the field (judge down, a 'similar' shortcut, a cache entry from before it).
  const judgeAsks = verdict && verdict.question !== undefined ? Boolean(verdict.question) : null;
  const agent = store.agent(userId, agentName) ?? store.agent(userId, 'generalist') ?? all[0];
  if (!agent) throw new Error('Agent catalog is empty');
  // floors: the kind of work, the specialist itself, the chat so far and an architect turn set a minimum
  // depth (model tier, lessons, knowledge)
  const kindFloor = KIND_MIN_DEPTH[taskKind] ?? 0;
  const agentFloor = agent.name === 'generalist' ? 0 : (agent.min_tier ?? 0);
  const architectFloor = decision === 'create' ? ARCHITECT_MIN_DEPTH : 0;
  const depth = Math.max(scoredDepth, kindFloor, agentFloor, sessionFloor, architectFloor);
  // the final depth: a kind floor (debug ≥ D2) says the work is not a quick one even when Laya scored it D1.
  // Never for a follow-up in a chat that already ran ("진행해" after a D2 run): the agent has the conversation
  // and asks back itself; the clarify card is for a first command that lacks its essentials.
  const askClarify = depth >= 2 && !prior && (judgeAsks ?? (!fallback && clarify > 0.7));
  if (depth > scoredDepth) reason.push(`depth D${scoredDepth} → D${depth} (${[kindFloor > scoredDepth ? `${taskKind} ≥ D${kindFloor}` : null, agentFloor > scoredDepth ? `${agent.name} ≥ D${agentFloor}` : null, sessionFloor > scoredDepth ? `session ≥ D${sessionFloor}` : null, architectFloor > scoredDepth ? `agent design ≥ D${architectFloor}` : null].filter(Boolean).join(', ')})`);
  const queued = decision === 'create_background' && proposal && !designInBackground ? enqueueCreate(store, userId, proposal, text) : null;
  if (queued?.proposedNow) reason.push(`${queued.name}: ${queued.count} commands in this domain → offered for creation`);

  // ---- engine (§3.4) ------------------------------------------------------------------------
  const weights = store.engineWeights();
  // The architect turn designs a specialist: design work, whatever the user's command was classified as
  // (2026-10-09: ops-classified commands sent agent creation to Codex on the learned ops weight).
  const weightKind = decision === 'create' ? 'design' : taskKind;
  if (weightKind !== taskKind) reason.push(`agent design: engines weighed as design work, not ${taskKind}`);
  const scores = Object.fromEntries(ENGINES.map((e) => [e, { score: null as number | null, parts: [] as string[] }])) as Record<Engine, { score: number | null; parts: string[] }>;
  for (const engine of ENGINES) {
    const e = engines[engine];
    if (!e?.allowed) { scores[engine].parts.push('not allowed for this account'); continue; }
    if (!e.authenticated) { scores[engine].parts.push(`not authenticated${e.error ? ` (${e.error})` : ''}`); continue; }
    // a usage-limit window: the engine comes back by itself when it resets, so it is skipped, not penalised
    if (e.limited_until && e.limited_until > Date.now()) { scores[engine].parts.push(`usage limit until ${new Date(e.limited_until).toISOString().slice(11, 16)}Z`); continue; }
    let s = weights[weightKind]?.[engine] ?? 0.5; scores[engine].parts.push(`w(${weightKind})=${s.toFixed(2)}`);
    const tp = store.tierPolicy(agent.domain, depth, engine);
    if (tp && tp.success_n + tp.fail_n >= 5) { const adj = Math.max(-0.2, Math.min(0.2, (tp.success_n / (tp.success_n + tp.fail_n) - 0.75) * 0.8)); s += adj; scores[engine].parts.push(`tier ${adj >= 0 ? '+' : ''}${adj.toFixed(2)}`); }
    const errs = store.recentEngineErrors(userId, engine, 3600_000);
    if (errs > 0) { s -= 0.3; scores[engine].parts.push(`recent failures −0.30`); }
    scores[engine].score = s;
  }
  const usable = ENGINES.filter((e) => scores[e].score !== null);
  let engine: Engine | null = null; let engineLocked = false;
  const acct = store.accountEngines(userId);
  let engineError: string | null = null;
  // Engine priority (2026-10-09): the user's order wins over the learned weights whenever more than one engine is
  // usable; a limited or signed-out engine is skipped and the next one taken. A chat pinned by hand never moves.
  const priority = store.enginePriority(userId);
  const pinnedEngine = input.sessionId ? store.sessionPinnedEngine(userId, input.sessionId) : null;
  const firstByPriority = priority.find((e) => usable.includes(e)) ?? null;
  let switchBack: { engine: Engine; reason: string } | null = null;
  if (input.sessionEngine && engines[input.sessionEngine]?.allowed) {
    engine = input.sessionEngine; engineLocked = true; reason.push(`session is bound to ${engine}${pinnedEngine ? ' (pinned)' : ''}`);
    // the bound engine cannot run right now (expired OAuth, missing key): say so instead of failing mid-turn
    if (!engines[engine].authenticated) { engineError = engines[engine].error ?? `${engine} is not authenticated`; reason.push(`${engine} unavailable: ${engineError}`); }
    // a chat that landed on a lower engine (a limit, a handoff) goes back up once the higher one is usable —
    // unless the user pinned this chat or asked for this engine now
    const rank = (e: Engine) => { const index = priority.indexOf(e); return index < 0 ? priority.length : index; };
    // (an orchestration chat keeps its conductor's engine: no handoff to a new session, a limit pauses it instead)
    if (!opts.orchestration && firstByPriority && !pinnedEngine && !input.preferEngine && firstByPriority !== engine && rank(firstByPriority) < rank(engine)) {
      switchBack = { engine: firstByPriority, reason: `engine priority ${priority.join(' > ')}: ${firstByPriority} is usable again` };
      reason.push(`switch back → ${firstByPriority} (${switchBack.reason})`);
    }
    // the bound engine is refusing on a usage limit (2026-10-13, Q1: only a limit moves work to the next provider): the
    // chat continues on the next usable one — by priority, else the best score — unless the user pinned it here
    const limitedUntil = engines[engine].limited_until;
    if (!opts.orchestration && !switchBack && !pinnedEngine && !input.preferEngine && limitedUntil && limitedUntil > Date.now()) {
      const next = firstByPriority ?? (usable.length ? [...usable].sort((a, b) => scores[b].score! - scores[a].score!)[0] : null);
      if (next && next !== engine) {
        switchBack = { engine: next, reason: `${engine} usage limit until ${new Date(limitedUntil).toISOString().slice(11, 16)}Z` };
        reason.push(`switch → ${next} (${switchBack.reason})`);
      }
    }
  }
  else if (input.preferEngine && usable.includes(input.preferEngine)) { engine = input.preferEngine; reason.push(`user prefers ${engine}`); }
  else if (firstByPriority) { engine = firstByPriority; reason.push(`engine priority ${priority.join(' > ')} → ${engine}${usable.length > 1 ? '' : ' (only usable engine)'}`); }
  else if (usable.length) {
    const best = Math.max(...usable.map((e) => scores[e].score!));
    const tied = usable.filter((e) => Math.abs(scores[e].score! - best) < 1e-6);
    engine = tied.length === 1 ? tied[0] : (acct.defaultEngine && tied.includes(acct.defaultEngine) ? acct.defaultEngine : (ENGINES.find((e) => tied.includes(e)) ?? tied[0]));
    reason.push(`engine ${engine} (${usable.map((e) => `${e} ${scores[e].score!.toFixed(2)}`).join(', ')})`);
  } else reason.push('no engine is available (none allowed+authenticated)');
  // orchestration: a new chat starts on the engine of the conductor the user named (an ongoing chat keeps its own)
  const conductor = opts.orchestration ? await opts.orchestration.conductor : null;
  if (conductor && !input.sessionEngine && engines[conductor.engine]?.allowed && engines[conductor.engine].authenticated && engine !== conductor.engine) { engine = conductor.engine; reason.push(`orchestration: conductor on ${engine} (named by the user)`); }
  // ---- tier -----------------------------------------------------------------------------------
  const { tier, step } = engine ? tierFor(store, userId, engine, depth, agent, input, reason) : { tier: { model: null as string | null, effort: null as string | null }, step: null };
  // orchestration: the model the user named for the conductor (it outranks the floor and ceiling, like a model picked
  // in the composer — which still wins below)
  if (conductor?.model && engine === conductor.engine) { tier.model = conductor.model; if (conductor.effort) tier.effort = conductor.effort; reason.push(`orchestration: conductor ${conductor.model}${conductor.effort ? `/${conductor.effort}` : ''} (named by the user)`); }
  if (input.model) { tier.model = input.model; reason.push(`user model ${input.model}`); }
  if (input.effort) { tier.effort = input.effort; reason.push(`user effort ${input.effort}`); }

  // ---- target (F-08) ----------------------------------------------------------------------------
  // The explicit pick (router chip) → a PC named in the command → this chat's pinned PC → the account's
  // default PC → the only online PC → Laya target.select over the online PCs (platform, tools, devices).
  const named = mentionedTarget(text, targets);
  if (named && remoteAction === 'none') {
    // naming a PC means something happens there: the likeliest non-'none' action (default run)
    const rp = (probabilities.remote_action ?? {}) as Record<string, number>;
    remoteAction = Object.entries(rp).filter(([k]) => k !== 'none').sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'run';
    reason.push(`${named.name} named in the command → remote ${remoteAction}`);
  }
  // an unclear command (the judge asks back) is not sent to a PC on Laya's guess — server: "그 버그 고쳐줘" got
  // remote test 0.67 on the only PC. Naming a PC still counts; the answer to the question can bring it back.
  if (judgeAsks && !named && remoteAction !== 'none') {
    reason.push(`remote ${remoteAction} dropped: the command is unclear (asking back first)`);
    remoteAction = 'none';
  }
  let target: typeof targets[number] | null = null;
  let targetSource: 'input' | 'mention' | 'session' | 'default' | 'single' | 'laya' | null = null;
  let targetDecision: (Awaited<ReturnType<typeof decide>> & { decision_id: number }) | null = null;
  if (input.targetId) {
    target = targets.find((t) => t.id === input.targetId) ?? null;
    if (target) targetSource = 'input'; else reason.push(`chosen target ${input.targetId} is offline`);
  }
  if (!target && remoteAction !== 'none' && targets.length) {
    const pinnedId = input.sessionId ? store.sessionTarget(userId, input.sessionId) : null;
    const pinned = pinnedId ? targets.find((t) => t.id === pinnedId) ?? null : null;
    const byDefault = targets.find((t) => t.is_default) ?? null;
    if (named) { target = named; targetSource = 'mention'; }
    else if (pinned) { target = pinned; targetSource = 'session'; }
    else if (byDefault) { target = byDefault; targetSource = 'default'; }
    else if (targets.length === 1) { target = targets[0]; targetSource = 'single'; }
    else {
      // most recently seen first: Laya's low-confidence fallback is the first option
      const ordered = [...targets].sort((a, b) => (b.last_seen ?? 0) - (a.last_seen ?? 0));
      const options = Object.fromEntries(ordered.map((t) => [t.name, describeTarget(t)]));
      const d = await decide(laya, 'target.select', { state: { command: text, action: remoteAction }, options });
      const id = store.logKindDecision({ userId, kind: d.kind, command: text, answer: d.answer, confidence: d.confidence, probabilities: d.probabilities, latencyMs: d.latency_ms, device: d.device, fallback: d.fallback, state: { command: text, action: remoteAction, options } });
      targetDecision = { ...d, decision_id: id };
      target = ordered.find((t) => t.name === d.answer) ?? ordered[0];
      targetSource = 'laya';
    }
    if (pinnedId && !pinned && targetSource !== 'mention') reason.push('this chat\'s pinned PC is offline');
  }
  if (target) reason.push(`remote ${remoteAction} on ${target.name} (${targetSource})`);

  // ---- device (F-08): which attached phone/TV/emulator, when the target has any and the command is about one
  let targetDevice: { serial: string; tool: 'adb' | 'sdb'; source: 'mention' | 'single' | 'laya' } | null = null;
  let deviceDecision: (Awaited<ReturnType<typeof decide>> & { decision_id: number }) | null = null;
  if (target && remoteAction !== 'none') {
    let caps: unknown = null;
    try { caps = target.capabilities ? JSON.parse(target.capabilities) : null; } catch { /* runner-reported */ }
    const devices = targetDevices(caps);
    const lower = text.toLowerCase();
    const serialHit = devices.find((d) => lower.includes(d.serial.toLowerCase()));
    if (serialHit) targetDevice = { ...serialHit, source: 'mention' };
    else if (devices.length && mentionsDevice(text)) {
      if (devices.length === 1) targetDevice = { ...devices[0], source: 'single' };
      else {
        const options = Object.fromEntries(devices.map((d) => [d.serial, `${d.tool === 'adb' ? 'Android (adb)' : 'Tizen (sdb)'} device ${d.serial}`]));
        const d = await decide(laya, 'device.select', { state: { command: text, action: remoteAction, target: target.name }, options });
        const id = store.logKindDecision({ userId, kind: d.kind, command: text, answer: d.answer, confidence: d.confidence, probabilities: d.probabilities, latencyMs: d.latency_ms, device: d.device, fallback: d.fallback, state: { command: text, action: remoteAction, target: target.name, options } });
        deviceDecision = { ...d, decision_id: id };
        const pick = devices.find((x) => x.serial === d.answer) ?? devices[0];
        targetDevice = { ...pick, source: 'laya' };
      }
    }
    if (targetDevice) reason.push(`device ${targetDevice.tool}:${targetDevice.serial} (${targetDevice.source})`);
  }

  // ---- lessons / knowledge injection (§3.8) -----------------------------------------------------
  // (E-02) Pinned = verified 3+ times but the agent's prompt belongs to someone else (a global agent,
  // a private lesson): always carried, outside the top-k. Rules merged into the agent's own prompt
  // (promoted_version set) are not injected again. One relevant candidate may ride along on
  // probation: its run's outcome verifies or rejects it (store.applyLessonOutcome).
  const topk = LESSON_TOPK[depth];
  const verifiedAll = store.lessons(agent.id, userId, ['verified']).filter((l) => !l.promoted_version);
  const pinned = verifiedAll.filter((l) => l.promoted_to_prompt);
  const verified = verifiedAll.filter((l) => !l.promoted_to_prompt);
  let lessons = verified.slice(0, Number.isFinite(topk) ? topk : undefined);
  if (verified.length > topk && Number.isFinite(topk) && topk > 0) {
    const sel = await decide(laya, 'inject.select', { state: { command: text, k: topk }, options: Object.fromEntries(verified.slice(0, 20).map((l) => [String(l.id), `${l.trigger} → ${l.rule}`])) });
    const ids = Array.isArray(sel.answer) ? (sel.answer as string[]).map(Number) : [];
    if (ids.length) lessons = ids.map((id) => verified.find((l) => l.id === id)!).filter(Boolean);
  }
  lessons = [...pinned, ...lessons];
  let trial: (typeof lessons)[number] | null = null;
  if (depth >= 1 && !fallback) {
    const candidates = store.lessons(agent.id, userId, ['candidate']).slice(0, 5);
    for (const candidate of candidates) {
      const rel = await decide(laya, 'lesson.relevant', { state: { command: text, trigger: candidate.trigger, rule: candidate.rule } });
      if (typeof rel.answer === 'number' && rel.answer >= 0.6) { trial = candidate; reason.push(`trial lesson #${candidate.id} (${rel.answer.toFixed(2)})`); break; }
    }
  }
  if (trial) lessons.push(trial);
  let knowledgeDigest = '';
  const kBudget = KNOWLEDGE_DIGEST_CHARS[depth];
  if (kBudget > 0) {
    const items = store.knowledge(agent.id, undefined, userId);
    const parts: string[] = [];
    let used = 0;
    for (const k of items) {
      const body = depth >= 3 ? k.body : k.body.slice(0, 300);
      const chunk = `### ${k.title}${k.source_url ? ` (${k.source_url}${k.source_date ? `, ${k.source_date}` : ''})` : ''}\n${body}`;
      if (used + chunk.length > kBudget) break;
      parts.push(chunk); used += chunk.length;
    }
    knowledgeDigest = parts.join('\n\n');
  }
  const promptBudget = PROMPT_BUDGET_CHARS[depth];
  const prompt = agent.prompt.length > promptBudget ? `${agent.prompt.slice(0, promptBudget)}…` : agent.prompt;

  // ---- log --------------------------------------------------------------------------------------
  const decisionId = store.logDecision({ userId, command: text, agent: agentName, probability: agentTop.probability, confidence: agentTop.confidence, needsNew, risk, decision, probabilities, latencyMs: latency ?? undefined, device: device ?? undefined });
  store.db.prepare('UPDATE decision_log SET kind=?, fallback=?, answer=?, state=? WHERE id=?').run('route', fallback ? 1 : 0,
    JSON.stringify({ agent: agentName, engine, model: tier.model, effort: tier.effort, depth, task_kind: taskKind, remote_action: remoteAction, target: target?.name ?? null, target_source: targetSource, device: targetDevice?.serial ?? null,
      agent_source: priorAgent && agentName === priorAgent ? 'session' : 'routed', chat_start: chatStart, judge_level: judgedLevel, laya_depth: layaDepth,
      step: step ? { index: step.index, total: step.total, mode: step.mode, q2: step.q2, score: step.score } : null, providers: Object.fromEntries(ENGINES.map((e) => [e, scores[e].score === null ? scores[e].parts.slice(-1)[0] ?? 'unusable' : 'usable'])) }), JSON.stringify(state).slice(0, 8000), decisionId);
  store.recordInjectedLessons(decisionId, lessons.map((l) => ({ id: l.id, trial: l === trial })));

  // Creation flow (§3.7): the client sends the same command to the agent-architect meta agent first.
  const architect = decision === 'create' || decision === 'create_background' ? store.agent(userId, 'agent-architect') : undefined;
  const create = architect ? {
    architect: { name: architect.name, version: architect.version, description: architect.description, prompt: architect.prompt, tools: architect.tools ? JSON.parse(architect.tools) as string[] : null, maxTurns: architect.max_turns, model: architect.model },
    catalog: all.map((a) => `${a.name}: ${routingHint(a)}`).join('\n'),
    background: decision === 'create_background',
    /** the gateway designs `proposal` out of band now (ongoing chat); the apps only say so */
    design: designInBackground,
    proposal,
    /** D-04: the queue entry this command counted toward (background), or the one being created (from_queue) */
    queue: queued ? { id: queued.id, name: queued.name, count: queued.count, proposed_now: queued.proposedNow } : fromQueue ? { id: fromQueue.id, name: fromQueue.name, count: fromQueue.count, proposed_now: false } : null,
    from_queue: Boolean(fromQueue),
  } : null;

  return {
    decision_id: decisionId,
    decision, fallback, laya_error: layaError, create,
    judge: verdict ? { agent: verdict.agent, fit: verdict.fit, reason: verdict.reason, source: verdict.source ?? null, engine: verdict.engine ?? null, ms: verdict.ms ?? null, wait_ms: judgeWaitMs, prejudged: joined, proposal: verdict.new } : null,
    scope: { depth, depth_raw: depthRaw, task_kind: taskKind, task_kind_probability: taskKindP, risk, multi_domain: multiDomain, clarify, remote_action: remoteAction, remote_action_probability: remoteActionP, needs_llm_analysis: needsLlmAnalysis, ask_clarify: askClarify, clarify_question: askClarify ? verdict?.question ?? null : null },
    agent: { id: agent.id, name: agent.name, version: agent.version, domain: agent.domain, description: agent.description, probability: agentTop.probability, confidence: agentTop.confidence,
      definition: { prompt, tools: agent.tools ? JSON.parse(agent.tools) as string[] : null, model: agent.model, maxTurns: agent.max_turns, skills: agent.skills ? JSON.parse(agent.skills) as string[] : null, mcpServers: agent.mcp_servers ? JSON.parse(agent.mcp_servers) as Record<string, unknown> : null } },
    alternatives: agentTop.ranked.filter(([name]) => name !== agentName).slice(0, 3).map(([name, probability]) => ({ name, probability, description: descriptions[name] })),
    needs_new: needsNew, shortlisted,
    plan: { engine, engine_locked: engineLocked, engine_pinned: Boolean(pinnedEngine), switch_back: switchBack, engine_error: engineError, model: tier.model, effort: tier.effort,
      step: step ? { index: step.index, total: step.total, mode: step.mode, q2: step.q2, target: step.target, score: step.score } : null, target: target ? { id: target.id, name: target.name, platform: target.platform, tags: target.tags ? JSON.parse(target.tags) as string[] : [], capabilities: target.capabilities ? JSON.parse(target.capabilities) as unknown : null, source: targetSource } : null, device: targetDevice, reason },
    engines: Object.fromEntries(ENGINES.map((e) => [e, { ...engines[e], score: scores[e].score, notes: scores[e].parts }])) as Record<Engine, EngineAvailability[Engine] & { score: number | null; notes: string[] }>,
    lessons: lessons.map((l) => ({ id: l.id, trigger: l.trigger, rule: l.rule, trial: l === trial })),
    knowledge_digest: knowledgeDigest || null,
    target_decision: targetDecision ? { decision_id: targetDecision.decision_id, answer: targetDecision.answer, confidence: targetDecision.confidence, fallback: targetDecision.fallback, probabilities: targetDecision.probabilities ?? null } : null,
    device_decision: deviceDecision ? { decision_id: deviceDecision.decision_id, answer: deviceDecision.answer, confidence: deviceDecision.confidence, fallback: deviceDecision.fallback } : null,
    // the online PCs the router chip offers (so it does not need a second request)
    targets: targets.map((t) => ({ id: t.id, name: t.name, platform: t.platform, is_default: Boolean(t.is_default) })),
    latency_ms: latency, total_ms: Date.now() - t0, device,
  };
}
