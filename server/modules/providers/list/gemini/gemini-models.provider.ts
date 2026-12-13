import { runAgy } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/** Thinking levels agy accepts (`thought_level`), lowest first. */
const GEMINI_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/**
 * Shown until the CLI has told us what the account can run (not installed, not
 * signed in, offline). Measured with agy 1.5.25 on a Google AI subscription.
 */
export const GEMINI_FALLBACK_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      version: 'Gemini 4 Hydrogen',
      effort: { default: 'high', values: GEMINI_EFFORTS.map((value) => ({ value })) },
    },
  ],
  DEFAULT: 'gemini-4-hydrogen',
};

const MODELS_CACHE_MS = 10 * 60_000;
/** A failed read is retried sooner: the user may sign in a moment later. */
const FAILED_MODELS_CACHE_MS = 60_000;

/**
 * `agy models` lists one line per model and thinking level
 * (`gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)`). The app shows a model
 * once with its levels as efforts, which is how agy's own `model` and
 * `thought_level` settings split it. Exported for the test.
 */
export function parseGeminiModels(output: string): ProviderModelsDefinition | null {
  const byBase = new Map<string, { label: string; efforts: Set<string> }>();
  for (const line of output.split('\n')) {
    const [id, name] = line.split('\t').map((part) => part?.trim());
    if (!id || !/^[a-z0-9][a-z0-9.-]*$/i.test(id)) {
      continue;
    }
    const effortMatch = id.match(/^(.*)-(low|medium|high|xhigh|max)$/);
    const base = effortMatch ? effortMatch[1] : id;
    const entry = byBase.get(base) ?? { label: (name || base).replace(/\s*\([^)]*\)\s*$/, ''), efforts: new Set<string>() };
    if (effortMatch) {
      entry.efforts.add(effortMatch[2]);
    }
    byBase.set(base, entry);
  }
  if (byBase.size === 0) {
    return null;
  }
  const options = [...byBase.entries()].map(([value, entry]) => {
    const efforts = GEMINI_EFFORTS.filter((effort) => entry.efforts.has(effort));
    return {
      value,
      label: entry.label,
      version: entry.label,
      ...(efforts.length
        ? { effort: { default: efforts.includes('high') ? 'high' : efforts[efforts.length - 1], values: efforts.map((effort) => ({ value: effort })) } }
        : {}),
    };
  });
  return { OPTIONS: options, DEFAULT: options[0].value };
}

/**
 * A versioned agy model's family and version (2026-12-13: settings and routing follow the newest version of each):
 * `gemini-4-hydrogen` → gemini-hydrogen 4, `claude-opus-5-5` → claude-opus 5.5 (agy also runs Claude). Null for a
 * model without a version (`gemini-pro-orchestrator-neon`). Exported for the test.
 */
export function geminiFamily(id: string): { family: string; version: number[] } | null {
  const gemini = /^gemini-(\d+(?:\.\d+)*)-([a-z][a-z-]*)$/.exec(id);
  if (gemini) return { family: `gemini-${gemini[2]}`, version: gemini[1].split('.').map(Number) };
  const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(id);
  if (claude) return { family: `claude-${claude[1]}`, version: claude[2].split('-').map(Number) };
  return null;
}

const newerVersion = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (a[i] ?? -1) > (b[i] ?? -1);
  return false;
};

/**
 * The menu with each family first, as the newest of its listed versions — `gemini-hydrogen`, labelled
 * `Gemini Hydrogen (latest: Gemini 4 Hydrogen)` with that model's efforts — then every listed model, which pins that
 * version. The account default becomes its family. Exported for the test.
 */
export function withGeminiFamilies(menu: ProviderModelsDefinition): ProviderModelsDefinition {
  const newest = new Map<string, { option: ProviderModelOption; version: number[] }>();
  for (const option of menu.OPTIONS) {
    const parsed = geminiFamily(option.value);
    if (!parsed) continue;
    const current = newest.get(parsed.family);
    if (!current || newerVersion(parsed.version, current.version)) newest.set(parsed.family, { option, version: parsed.version });
  }
  const aliases = [...newest.entries()].map(([family, { option }]): ProviderModelOption => {
    const name = option.label.replace(/\s+\d+(?:\.\d+)*(?=\s|$)/, '');
    return { ...option, value: family, label: `${name} (latest: ${option.label})`, version: option.version ?? option.label, description: `Always the newest ${name} — now ${option.value}.` };
  });
  const defaultFamily = geminiFamily(menu.DEFAULT)?.family;
  return { ...menu, OPTIONS: [...aliases, ...menu.OPTIONS], DEFAULT: defaultFamily && newest.has(defaultFamily) ? defaultFamily : menu.DEFAULT };
}

/** Provider registry model adapter for Gemini (gemini.provider.ts; its test): the models the signed-in account can run. */
export class GeminiProviderModels implements IProviderModels {
  private modelsCache: { at: number; ttl: number; models: ProviderModelsDefinition } | null = null;

  /** `run` is the agy CLI; the test passes a stand-in. */
  constructor(private readonly run: typeof runAgy = runAgy) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (this.modelsCache && Date.now() - this.modelsCache.at < this.modelsCache.ttl) {
      return this.modelsCache.models;
    }
    const result = await this.run(['models'], 30_000);
    const parsed = result.code === 0 ? parseGeminiModels(result.stdout) : null;
    // marked FALLBACK: a signed-out or failing CLI must not stand in for the account's real list in the gateway
    this.modelsCache = parsed
      ? { at: Date.now(), ttl: MODELS_CACHE_MS, models: withGeminiFamilies(parsed) }
      : { at: Date.now(), ttl: FAILED_MODELS_CACHE_MS, models: { ...withGeminiFamilies(GEMINI_FALLBACK_MODELS), FALLBACK: true } };
    return this.modelsCache.models;
  }

  /** The model to hand agy: a family becomes its newest listed version, any other name is passed through. */
  async resolveModel<T extends string | null | undefined>(model: T): Promise<T | string> {
    if (!model || geminiFamily(model)) return model;
    let newest: { value: string; version: number[] } | null = null;
    for (const option of (await this.getSupportedModels()).OPTIONS) {
      const parsed = geminiFamily(option.value);
      if (parsed?.family === model && (!newest || newerVersion(parsed.version, newest.version))) newest = { value: option.value, version: parsed.version };
    }
    return newest?.value ?? model;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}

/** The one Gemini model adapter: the provider registry's, and the side turns' model resolution. */
export const geminiProviderModels = new GeminiProviderModels();

/** A Gemini model name as agy takes it: a family (gemini-hydrogen) becomes its newest version. Used by the chat runtime and side turns. */
export function resolveGeminiModel<T extends string | null | undefined>(model: T): Promise<T | string> {
  return geminiProviderModels.resolveModel(model);
}
