import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  CodexListedModel,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  codexCliPath,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * The catalog shown when the CLI cannot list its models (`model/list` failed): the models of the Codex CLI the app
 * ships with (0.153). Normally the picker is what the CLI lists (CodexProviderModels).
 */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Latest frontier agentic coding model.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Fast and affordable agentic coding model.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Frontier model for complex coding, research, and real-world work.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'gpt-5.4',
      label: 'GPT-5.4',
      description: 'Strong model for everyday coding.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'gpt-5.4-mini',
      label: 'GPT-5.4 Mini',
      description: 'Small, fast, and cost-efficient model for simpler coding tasks.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'sol',
};

const CODEX_CONFIG_PATH = path.join(os.homedir(), '.codex', 'config.toml');

/**
 * Codex model families, weakest first. The platform routes on these names (the gateway's tier ladder, model floors,
 * orchestration roles) the way it routes Claude on haiku/sonnet/opus/best: each stands for the newest model of its
 * family the CLI lists — astra = gpt-6.3-astra on CLI 0.177 — so a new release is used the moment the CLI offers it
 * (docs/aidev/AGENT-AUTO-UPDATE.md). A concrete name (gpt-6-astra) still runs exactly that model.
 */
export const CODEX_MODEL_FAMILIES = ['luna', 'terra', 'sol', 'astra'] as const;
type CodexFamily = typeof CODEX_MODEL_FAMILIES[number];
const FAMILY_MODEL = /^gpt-(\d+(?:\.\d+)*)-(luna|terra|sol|astra)$/;
const isCodexFamily = (name: unknown): name is CodexFamily => (CODEX_MODEL_FAMILIES as readonly unknown[]).includes(name);
const FAMILY_LABEL: Record<CodexFamily, string> = { luna: 'Luna', terra: 'Terra', sol: 'Sol', astra: 'Astra' };

const compareVersions = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/**
 * The newest visible model of each family in a list: the highest version wins (gpt-6.3-astra over gpt-6.2-astra and
 * gpt-6-astra; gpt-6-luna over gpt-5.6-luna). Exported for the test.
 */
export function latestCodexFamilyModels(models: Array<Pick<CodexListedModel, 'model' | 'hidden'>>): Partial<Record<CodexFamily, string>> {
  const best: Partial<Record<CodexFamily, { model: string; version: number[] }>> = {};
  for (const m of models) {
    const match = m.hidden ? null : FAMILY_MODEL.exec(m.model);
    if (!match) continue;
    const version = match[1].split('.').map(Number);
    const family = match[2] as CodexFamily;
    const current = best[family];
    if (!current || compareVersions(version, current.version) > 0) best[family] = { model: m.model, version };
  }
  return Object.fromEntries(Object.entries(best).map(([family, entry]) => [family, entry!.model]));
}

const toOption = (m: CodexListedModel): ProviderModelOption => ({
  value: m.model,
  label: m.displayName,
  version: m.displayName,
  ...(m.description ? { description: m.description } : {}),
  ...(m.efforts.length ? { effort: { default: m.defaultEffort && m.efforts.includes(m.defaultEffort) ? m.defaultEffort : m.efforts[0], values: m.efforts.map((value) => ({ value })) } } : {}),
});
const fromOption = (o: ProviderModelOption): CodexListedModel => ({
  model: o.value, displayName: o.label, description: o.description ?? '', hidden: false,
  efforts: o.effort?.values.map((e) => e.value) ?? [], defaultEffort: o.effort?.default ?? null,
});

/**
 * The picker: one entry per family first, strongest first ("Astra (latest: GPT-6.3-Astra)", the efforts of the model
 * it stands for), then every model the CLI lists. Exported for the test.
 */
export function buildCodexCatalog(models: CodexListedModel[]): ProviderModelsDefinition {
  const visible = models.filter((m) => !m.hidden);
  const latest = latestCodexFamilyModels(visible);
  const aliases = [...CODEX_MODEL_FAMILIES].reverse().flatMap((family) => {
    const target = visible.find((m) => m.model === latest[family]);
    if (!target) return [];
    const option = toOption(target);
    return [{ ...option, value: family, label: `${FAMILY_LABEL[family]} (latest: ${target.displayName})`, description: `Always the newest ${FAMILY_LABEL[family]} model — now ${target.model}.` }];
  });
  const options = [...aliases, ...visible.map(toOption)];
  return { OPTIONS: options, DEFAULT: latest.sol ? 'sol' : options[0]?.value ?? CODEX_PREDEFINED_MODELS.DEFAULT };
}

const MODELS_CACHE_MS = 10 * 60_000;
/** A failed list is retried sooner: the user may sign in a moment later. */
const FAILED_MODELS_CACHE_MS = 60_000;

/**
 * Provider registry model adapter for Codex: the models the CLI lists for the signed-in account (`model/list`),
 * cached per CLI install — a switch to a newer CLI (codexCliPath) reads the list again at once.
 */
export class CodexProviderModels implements IProviderModels {
  private cache: { key: string; at: number; ttl: number; models: CodexListedModel[] } | null = null;
  private pending: Promise<CodexListedModel[]> | null = null;

  /** `list` is the CLI's model/list; the test passes a stand-in. */
  constructor(
    private readonly list: () => Promise<CodexListedModel[]> = () => codexAppServer.listModels(),
    private readonly cliKey: () => string = () => {
      const cli = codexCliPath();
      try { return cli ? realpathSync(cli) : 'bundled'; } catch { return cli ?? 'bundled'; }
    },
  ) {}

  /** The listed models; on a failure the last list that worked, else the shipped catalog. */
  private async listed(): Promise<CodexListedModel[]> {
    const key = this.cliKey();
    if (this.cache && this.cache.key === key && Date.now() - this.cache.at < this.cache.ttl) return this.cache.models;
    this.pending ??= this.list()
      .then((models) => (models.some((m) => !m.hidden) ? models : null))
      .catch(() => null)
      .then((models) => {
        const kept = models ?? this.cache?.models ?? CODEX_PREDEFINED_MODELS.OPTIONS.map(fromOption);
        this.cache = { key, at: Date.now(), ttl: models ? MODELS_CACHE_MS : FAILED_MODELS_CACHE_MS, models: kept };
        return kept;
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return buildCodexCatalog(await this.listed());
  }

  /** The model to hand the CLI: a family name becomes its newest listed model, any other name is passed through. */
  async resolveModel<T extends string | null | undefined>(model: T): Promise<T | string> {
    if (!isCodexFamily(model)) return model;
    return latestCodexFamilyModels(await this.listed())[model] ?? latestCodexFamilyModels(CODEX_PREDEFINED_MODELS.OPTIONS.map(fromOption))[model]!;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    try {
      const raw = await readFile(CODEX_CONFIG_PATH, 'utf8');
      const parsed = readObjectRecord(TOML.parse(raw));
      const model = readOptionalString(parsed?.model);
      if (!model) {
        return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
      }

      return {
        model,
      };
    } catch {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }
  }
}

/** The one Codex model adapter: the provider registry's (codex.provider.ts) and resolveCodexModel share its cache. */
export const codexProviderModels = new CodexProviderModels();

/**
 * The model a Codex turn runs: a family name (luna, terra, sol, astra — what the gateway routes on) becomes the newest
 * model of that family the CLI lists; a concrete name is passed through. Used where a model is handed to the Codex
 * SDK or app-server — the Codex runtime provider and aidev-tools' Codex turns (verifier, judge, curator, designer,
 * knowledge check, delegate_task, role assignment) — as claudeCliModel is for Claude.
 */
export function resolveCodexModel<T extends string | null | undefined>(model: T): Promise<T | string> {
  return codexProviderModels.resolveModel(model);
}
