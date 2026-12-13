import { runAgy } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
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
      ? { at: Date.now(), ttl: MODELS_CACHE_MS, models: parsed }
      : { at: Date.now(), ttl: FAILED_MODELS_CACHE_MS, models: { ...GEMINI_FALLBACK_MODELS, FALLBACK: true } };
    return this.modelsCache.models;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
