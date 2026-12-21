import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type ModelInfo, query } from '@anthropic-ai/claude-agent-sdk';

import { sessionsDb } from '@/modules/database/index.js';
import { findExecutable } from '@/modules/providers/services/agent-cli-launches.service.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel, claudeCliModel, stripAnsiSequences } from '@/shared/utils.js';

/**
 * Ultracode is not one of the SDK's reasoning-effort levels. Selecting it runs the turn at
 * `xhigh` effort with standing dynamic-workflow orchestration, which the Claude runtime
 * translates into the session-scoped `ultracode` setting. It is therefore only offered on
 * models this catalog already marks as xhigh-capable.
 */
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

const ULTRACODE_EFFORT_OPTION = {
  value: CLAUDE_ULTRACODE_EFFORT,
  description: 'Highest effort plus standing workflow orchestration.',
};

export const CLAUDE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'Default (recommended)',
      description: 'Use the recommended model for your Claude account and deployment.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'best',
      label: 'Best available',
      description: 'The latest Fable model; Opus takes over while Fable\'s weekly share is spent.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'fable',
      label: 'Fable',
      description: 'Latest Fable model, the most capable Claude model for the hardest, longest-running tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet',
      label: 'Sonnet',
      description: 'Latest Sonnet model for everyday coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet[1m]',
      label: 'Sonnet (1M context)',
      description: 'Latest Sonnet model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus',
      label: 'Opus',
      description: 'Latest Opus model for complex reasoning and coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus[1m]',
      label: 'Opus (1M context)',
      description: 'Latest Opus model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'haiku',
      label: 'Haiku',
      description: 'Fast and efficient Claude model for simple tasks.',
    },
    {
      value: 'opusplan',
      label: 'Opus Plan',
      description: 'Use Opus while planning, then switch to Sonnet for execution.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
  ],
  DEFAULT: 'default',
};

export const findClaudeModelOption = (model: string | undefined | null): ProviderModelOption | null => {
  const normalizedModel = typeof model === 'string' ? model.trim() : '';
  if (!normalizedModel) {
    return null;
  }

  return CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === normalizedModel) ?? null;
};
type ClaudeInitEvent = {
  sessionId?: string;
  session_id?: string;
  type?: string;
  subtype?: string;
  model?: string;
  message?: {
    content?: unknown;
    model?: string;
  };
};

/**
 * Claude Code stamps locally-synthesized rows (API-error placeholders and the
 * like) with `model: "<synthetic>"`. Angle-bracketed values are placeholders,
 * never real model ids, and must not be surfaced as the session's model.
 */
const isPlaceholderModel = (model: string): boolean => model.startsWith('<') && model.endsWith('>');

/** Exported for tests. */
export const extractClaudeEventModel = (event: ClaudeInitEvent, sessionId: string): string | null => {
  const eventSessionId = event.sessionId ?? event.session_id;
  if (eventSessionId && eventSessionId !== sessionId) {
    return null;
  }

  const contentModel = extractClaudeModelFromMessageContent(event.message?.content);
  if (contentModel) {
    return contentModel;
  }

  const directModel = event.model?.trim();
  if (directModel && !isPlaceholderModel(directModel)) {
    return directModel;
  }

  const messageModel = event.message?.model?.trim();
  return messageModel && !isPlaceholderModel(messageModel) ? messageModel : null;
};

const extractTaggedContent = (content: string, tagName: string): string | null => {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
};

const extractClaudeModelFromTextContent = (content: string): string | null => {
  const localCommandStdout = extractTaggedContent(content, 'local-command-stdout');
  if (localCommandStdout !== null) {
    const cleanedStdout = stripAnsiSequences(localCommandStdout).replace(/\s+/g, ' ').trim();
    const changedModel = /(?:set|changed|switched)\s+model\s+to\s+(.+?)\.?$/i.exec(cleanedStdout);
    const stdoutModel = changedModel?.[1]?.trim();
    // A placeholder stdout hit must not shadow a real <model> tag further down.
    if (stdoutModel && !isPlaceholderModel(stdoutModel)) {
      return stdoutModel;
    }
  }

  const modelTag = extractTaggedContent(content, 'model')?.trim();
  return modelTag && !isPlaceholderModel(modelTag) ? modelTag : null;
};

const extractClaudeModelFromMessageContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    return extractClaudeModelFromTextContent(content);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
      continue;
    }

    // extractClaudeModelFromTextContent rejects placeholders, so a placeholder
    // part yields null here and a later part can still supply the real model.
    const model = extractClaudeModelFromTextContent(part.text);
    if (model) {
      return model;
    }
  }

  return null;
};

const readClaudeSessionModelFromJsonl = async (
  sessionId: string,
  jsonlPath: string,
): Promise<ProviderCurrentActiveModel | null> => {
  const content = await readFile(jsonlPath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const event = JSON.parse(lines[index]) as ClaudeInitEvent;
      const model = extractClaudeEventModel(event, sessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Skip malformed JSONL lines that can happen during concurrent writes.
    }
  }

  return null;
};

/** The CLI's entry for a model; `resolvedModel` (the concrete id an alias runs) is sent but not in the SDK's type. */
type ClaudeListedModel = ModelInfo & { resolvedModel?: string };
/** A concrete Claude version the installed CLI has resolved an alias to, kept so it stays selectable after the next one. */
export type ClaudeVersion = { model: string; displayName: string };

/** The aliases whose concrete versions the menu offers, strongest first. */
const VERSIONED_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
const aliasOf = (model: string) => VERSIONED_ALIASES.find((alias) => model.startsWith(`claude-${alias}-`)) ?? null;
/** Newest first: claude-opus-5-5 before claude-opus-5 before claude-opus-4-8. */
const byVersionDesc = (a: ClaudeVersion, b: ClaudeVersion) => {
  const parts = (m: string) => (m.match(/\d+/g) ?? []).map(Number);
  const [x, y] = [parts(a.model), parts(b.model)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return (y[i] ?? -1) - (x[i] ?? -1);
  return 0;
};

/**
 * A concrete model's versioned name, read from its id: claude-opus-5-6 → `Opus 5.6`, claude-haiku-4-5-20251001 →
 * `Haiku 4.5`. The CLI's own displayName is not enough: the same release answers `Opus 5.6` or just `Opus` (2026-12-22),
 * and then 5.6 and 5.5 looked the same in the menu. null for an id of another shape.
 */
const versionName = (model: string | undefined): string | null => {
  const match = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/.exec(model ?? '');
  return match ? `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ''}` : null;
};
const nameOf = (m: ClaudeListedModel) => versionName(m.resolvedModel) ?? m.displayName;

/** The concrete versions the CLI lists now (each entry's `resolvedModel`). Exported for the test. */
export function listedClaudeVersions(listed: ClaudeListedModel[]): ClaudeVersion[] {
  return listed.filter((m) => m.value !== 'default' && m.resolvedModel && aliasOf(m.resolvedModel))
    .map((m) => ({ model: m.resolvedModel!.replace(/\[1m\]$/, ''), displayName: nameOf(m) }));
}

/**
 * The menu as the installed CLI names it (2026-12-13: every engine is chosen by version, and an alias follows the CLI):
 * the aliases first, each naming the version it runs today — `Opus (latest: Opus 5.5)`, `Best available (Fable 5.2)`,
 * `Default (Opus 5.5)` — then each concrete version, today's and those kept from before (`Opus 5.5` = claude-opus-5-5,
 * which stays on 5.5 when a newer Opus comes out), with its alias's efforts. Each option carries its version name as
 * `version`. An alias the CLI does not list keeps its plain label. Exported for the test.
 */
export function withClaudeVersions(listed: ClaudeListedModel[], seen: ClaudeVersion[] = []): ProviderModelsDefinition {
  const name = new Map(listed.filter((m) => m.value !== 'default').map((m) => [m.value, nameOf(m)]));
  const defaultModel = listed.find((m) => m.value === 'default');
  const defaultName = defaultModel && (versionName(defaultModel.resolvedModel) ?? defaultModel.description.split(' · ')[0]);
  const aliases = CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option): ProviderModelOption => {
    const oneM = option.value.endsWith('[1m]');
    const base = option.value.replace(/\[1m\]$/, '');
    if (base === 'default') return defaultName ? { ...option, label: `Default (${defaultName})`, version: defaultName } : option;
    if (base === 'opusplan') {
      const [plan, run] = [name.get('opus'), name.get('sonnet')];
      return plan && run ? { ...option, label: `Opus Plan (${plan} → ${run})`, version: `${plan} → ${run}` } : option;
    }
    const version = name.get(claudeCliModel(base));
    if (!version) return option;
    const family = option.label.replace(/ \(1M context\)$/, '');
    return { ...option, label: base === 'best' ? `Best available (${version})` : `${family} (${oneM ? '1M context, ' : ''}latest: ${version})`, version };
  });
  const versions = new Map<string, ClaudeVersion>();
  for (const v of [...listedClaudeVersions(listed), ...seen]) if (!versions.has(v.model)) versions.set(v.model, v);
  const concrete = VERSIONED_ALIASES.flatMap((alias) => [...versions.values()].filter((v) => aliasOf(v.model) === alias).sort(byVersionDesc)
    .map((v): ProviderModelOption => {
      const effort = CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === alias)?.effort;
      return { value: v.model, label: v.displayName, version: v.displayName, description: `${v.displayName} only — stays on this version when a newer one comes out.`, ...(effort ? { effort } : {}) };
    }));
  return { ...CLAUDE_PREDEFINED_MODELS, OPTIONS: [...aliases, ...concrete] };
}

const MODELS_CACHE_MS = 10 * 60_000;
/** A failed read is retried sooner: the CLI may be mid-update or signed out a moment. */
const FAILED_MODELS_CACHE_MS = 60_000;
const LIST_TIMEOUT_MS = 30_000;
/** Where the versions the CLI has named are kept (the runtime's persistent home). */
const SEEN_VERSIONS_FILE = path.join(os.homedir(), '.cloudcli', 'claude-model-versions.json');

/**
 * The installed CLI's model list. `supportedModels()` is answered at the CLI's start-up, before any prompt: the
 * prompt stream never yields, so no request is sent, and `persistSession: false` keeps it out of the session list
 * (the reason this stayed disabled before — every read left an empty session in the workspace).
 */
async function listClaudeModels(executable: string | undefined): Promise<ClaudeListedModel[]> {
  // a prompt stream that never yields a message: the CLI starts and answers control requests, and no turn is sent
  const idle: AsyncIterable<never> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }) };
  const instance = query({ prompt: idle, options: { persistSession: false, cwd: os.tmpdir(), ...(executable ? { pathToClaudeCodeExecutable: executable } : {}) } });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      instance.supportedModels() as Promise<ClaudeListedModel[]>,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Claude model list timed out')), LIST_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    instance.close();
  }
}

export class ClaudeProviderModels implements IProviderModels {
  private cache: { key: string; at: number; ttl: number; models: ProviderModelsDefinition } | null = null;
  private pending: Promise<ProviderModelsDefinition> | null = null;

  /** `list` reads the CLI's models and `seenFile` keeps the versions it named; the test passes stand-ins. */
  constructor(
    private readonly list: (executable: string | undefined) => Promise<ClaudeListedModel[]> = listClaudeModels,
    private readonly seenFile: string = SEEN_VERSIONS_FILE,
  ) {}

  /** The versions kept from earlier reads, named by their ids (files written before 2026-12-22 hold a bare `Opus`). */
  private readSeen(): ClaudeVersion[] {
    try {
      const saved = JSON.parse(readFileSync(this.seenFile, 'utf8')) as unknown;
      return Array.isArray(saved) ? saved.filter((v): v is ClaudeVersion => typeof v?.model === 'string' && typeof v?.displayName === 'string' && Boolean(aliasOf(v.model)))
        .map((v) => ({ model: v.model, displayName: versionName(v.model) ?? v.displayName })) : [];
    } catch { return []; }
  }

  /**
   * The versions to offer after this read, saved for the next. The CLI answers in one of two shapes: the full list,
   * with older versions as entries of their own (`claude-opus-5-5`) — then that list is the truth, and a version it
   * dropped leaves the menu — or the aliases alone, which say nothing about older versions, so the kept ones stay.
   */
  private remember(listed: ClaudeListedModel[]): ClaudeVersion[] {
    const seen = this.readSeen();
    const now = listedClaudeVersions(listed);
    const full = listed.some((m) => aliasOf(m.value));
    const versions = full ? now : [...seen, ...now.filter((v) => !seen.some((s) => s.model === v.model))];
    try { mkdirSync(path.dirname(this.seenFile), { recursive: true }); writeFileSync(this.seenFile, JSON.stringify(versions, null, 2)); } catch { /* the menu still lists today's */ }
    return versions;
  }

  /**
   * The menu named by the installed CLI, cached per CLI install: an update (the runtime's PATH starts with
   * /srv/app/agents/bin, docs/aidev/AGENT-AUTO-UPDATE.md) reads it again at once. The plain menu while it cannot be read.
   */
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const executable = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
    // the versioned file behind `claude` on the PATH: a bare command name never changes when the CLI does
    let key = executable ?? 'bundled';
    try { key = executable ? realpathSync(path.basename(executable) === executable ? findExecutable(executable) ?? executable : executable) : key; } catch { /* keep the path */ }
    if (this.cache && this.cache.key === key && Date.now() - this.cache.at < this.cache.ttl) return this.cache.models;
    this.pending ??= this.list(executable)
      .then((listed) => {
        const models = listed.length ? withClaudeVersions(listed, this.remember(listed)) : null;
        this.cache = { key, at: Date.now(), ttl: models ? MODELS_CACHE_MS : FAILED_MODELS_CACHE_MS, models: models ?? CLAUDE_PREDEFINED_MODELS };
        return this.cache.models;
      })
      .catch(() => {
        this.cache = { key, at: Date.now(), ttl: FAILED_MODELS_CACHE_MS, models: this.cache?.models ?? CLAUDE_PREDEFINED_MODELS };
        return this.cache.models;
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const jsonlPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
      const activeModel = jsonlPath
        ? await readClaudeSessionModelFromJsonl(sessionId, jsonlPath)
        : null;
      if (activeModel?.model) {
        return activeModel;
      }
    } catch {
      // Fall through to the provider default when the session-backed lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
