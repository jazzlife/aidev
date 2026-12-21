import { useCallback, useEffect, useState } from 'react';

import { aidevApi, type Engine } from '@/modules/aidev-router/api';
import { allowedOnly } from '@/modules/aidev-router/hooks/useEffortCap';
import { api } from '@/shared/api';
import { AIDEV_ENGINES } from '@/shared/constants';
import { useModelMenuRefresh } from '@/shared/hooks/useModelMenuRefresh';
import type { ProviderModelsDefinition } from '@/shared/types';

/**
 * Short Korean names for the tier models (the value itself is what the engines receive). Codex tiers are its model
 * families: each runs the newest model of the family the runtime's Codex CLI lists (2026-12-13). The concrete names
 * stay for runs and chats recorded before that.
 */
export const MODEL_LABEL: Record<string, string> = {
  haiku: 'Haiku (D0)', sonnet: 'Sonnet (D1–D2)', opus: 'Opus (D3)', best: '최상위 · Fable (D4)',
  luna: 'Luna · 최신 (D0)', terra: 'Terra · 최신 (D1–D2)', sol: 'Sol · 최신 (D3)', astra: 'Astra · 최신 (D4)',
  'gpt-5.6-luna': 'Luna (D0)', 'gpt-5.6-terra': 'Terra (D1–D2)', 'gpt-5.6-sol': 'Sol (D3)', 'gpt-6-astra': 'Astra (D4)',
  // Gemini's models come from the account (agy's list); the one it starts on today
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
};

/** The depth each ladder name stands for, shown after its versioned name. */
const MODEL_TIER: Record<string, string> = { haiku: 'D0', sonnet: 'D1–D2', opus: 'D3', best: 'D4', luna: 'D0', terra: 'D1–D2', sol: 'D3', astra: 'D4' };

/**
 * Every model name → the concrete model it runs today (`Opus 5.5`, `GPT-6.3-Astra`, `Gemini 4 Hydrogen`), from the
 * runtime's model menus (each option's `version`, which follows the CLI installed now). One read shared by the page,
 * made again when it is older than `maxAge` ms; a read where no menu answered is tried again by the next screen that asks.
 */
let modelVersionsLoad: Promise<Record<string, string>> | null = null;
let modelVersionsAt = 0;
function loadModelVersions(maxAge = Infinity): Promise<Record<string, string>> {
  if (Date.now() - modelVersionsAt > maxAge) modelVersionsLoad = null;
  if (!modelVersionsLoad) modelVersionsAt = Date.now();
  // through a promise, so a menu that cannot be asked at all (no runtime API) is just a menu without versions
  modelVersionsLoad ??= Promise.all(AIDEV_ENGINES.map((engine) => Promise.resolve().then(() => api.providers.models(engine))
    .then((response) => response.json() as Promise<{ data?: { models?: ProviderModelsDefinition } }>)
    .then((body) => body.data?.models?.OPTIONS ?? [])
    .catch(() => [])))
    .then((menus) => {
      const versions = Object.fromEntries(menus.flat().filter((option) => option.version).map((option) => [option.value, option.version!]));
      if (!Object.keys(versions).length) modelVersionsLoad = null;
      return versions;
    });
  return modelVersionsLoad;
}

/** The versioned names once the runtime's menus answer; empty until then, so the plain names show first. */
function useModelVersions(): Record<string, string> {
  // filled from the shared page-wide read (loadModelVersions); a menu that did not answer keeps the names it had
  const [versions, setVersions] = useState<Record<string, string>>({});
  const load = useCallback((maxAge?: number) => { void loadModelVersions(maxAge).then((loaded) => setVersions((known) => ({ ...known, ...loaded }))); }, []);
  useEffect(() => { load(); }, [load]);
  useModelMenuRefresh(load);
  return versions;
}

/**
 * A model's name with its version (2026-12-13: the user wants the concrete model named, not just the tier):
 * `Opus 5.5 · 최신 (D3)`, `GPT-6.3-Astra · 최신 (D4)`, `Gemini 4 Hydrogen · 최신`, `최상위 · Fable 5.2 · 최신 (D4)`; the
 * plain label until the menus are read. `최신` marks an alias or family — a name without a version (opus, astra,
 * gemini-hydrogen) whose model has one — which moves to the next version by itself; a pinned version
 * (claude-opus-5-5) or an unversioned model (Orchestrator) carries no mark. Used by the router bar's chat floor and the
 * provider policy settings.
 */
export function useModelLabel(): (model: string) => string {
  const versions = useModelVersions();
  return useCallback((model: string) => {
    const version = versions[model];
    if (!version) return MODEL_LABEL[model] ?? model;
    const tier = MODEL_TIER[model];
    const latest = !/\d/.test(model) && /\d/.test(version);
    return `${model === 'best' ? '최상위 · ' : ''}${version}${latest ? ' · 최신' : ''}${tier ? ` (${tier})` : ''}`;
  }, [versions]);
}

/**
 * The concrete model a routed or recorded name runs today (`astra` → `GPT-6.3-Astra`, `opus` → `Opus 5.5`), else the
 * name itself. Used by the router bar (last run, last plan), the tier policy table and the verification card.
 */
export function useModelVersion(): (model: string) => string {
  const versions = useModelVersions();
  return useCallback((model: string) => versions[model] ?? model, [versions]);
}

/**
 * The user's model floor per engine: routing never runs below it, whatever depth Laya scored
 * (2026-10-07 — high-level work was landing on sonnet). Mirrors useEffortCap, which is the ceiling
 * on effort; this is the floor on the model. Shared by the workbench settings/router bar and the
 * mobile settings screen. An engine absent from `floor` has none.
 */
export function useModelFloor() {
  // the account floor and the engines' tier model ladders, from /engines (null until loaded)
  const [floor, setFloor] = useState<Partial<Record<Engine, string>> | null>(null);
  const [ladder, setLadder] = useState<Partial<Record<Engine, string[]>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    aidevApi.engines().then((response) => { setFloor(response.model_floor ?? {}); setLadder(response.model_ladder ? allowedOnly(response.model_ladder, response.engines) : null); }).catch(() => undefined);
  }, []);
  /** `''` clears the engine's floor. */
  const save = useCallback(async (engine: Engine, value: string) => {
    setError(null);
    const previous = floor;
    setFloor((current) => { const next = { ...(current ?? {}) }; if (value) next[engine] = value; else delete next[engine]; return next; });
    try { setFloor((await aidevApi.setModelFloor({ [engine]: value })).model_floor); }
    catch (failure) { setFloor(previous); setError(failure instanceof Error ? failure.message : '저장하지 못했습니다'); }
  }, [floor]);
  return { floor, ladder, error, save };
}
