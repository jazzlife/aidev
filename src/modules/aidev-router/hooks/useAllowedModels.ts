import { useCallback, useEffect, useState } from 'react';

import { aidevApi, type Engine, type ProviderPolicyEntry } from '@/modules/aidev-router/api';
import { PROVIDER_MODELS_CHANGED_EVENT } from '@/shared/constants';
import type { ProviderModelOption } from '@/shared/types';

/**
 * The ladder rung a menu model stands on (the gateway's store-aidev ladderName): Claude `claude-opus-5-5` and
 * `opus[1m]` → opus, `fable` → best; Codex `gpt-6.3-astra` → astra; Gemini `gemini-4-neon` → gemini-neon. Any other
 * name is its own rung (`default` and `opusplan` are on none). Exported for the test.
 */
export function modelRung(engine: Engine, model: string): string {
  if (engine === 'claude') {
    const base = model.replace(/\[1m\]$/, '');
    const family = /^claude-(haiku|sonnet|opus|fable)-\d/.exec(base)?.[1] ?? base;
    return family === 'fable' ? 'best' : family;
  }
  if (engine === 'codex') return /^gpt-[\d.]+-(luna|terra|sol|astra)$/.exec(model)?.[1] ?? model;
  if (engine === 'gemini') {
    const gemini = /^gemini-\d+(?:\.\d+)*-([a-z][a-z-]*)$/.exec(model);
    if (gemini) return `gemini-${gemini[1]}`;
    const claude = /^claude-([a-z]+)-\d+(?:-\d+)*$/.exec(model);
    return claude ? `claude-${claude[1]}` : model;
  }
  return model;
}

/**
 * The rungs one provider policy lets routing use, weakest first, or null when it leaves every model open: the user's
 * own ladder, or the tier models, cut to the model floor..ceiling. A tier table with no floor or ceiling is open.
 * Exported for the test.
 */
export function allowedRungs(entry: ProviderPolicyEntry | undefined): string[] | null {
  if (!entry) return null;
  const base = entry.own_ladder && entry.ladder ? entry.ladder : entry.floor || entry.ceiling ? entry.ladder ?? entry.catalog.map((m) => m.model) : null;
  if (!base) return null;
  const from = entry.floor ? Math.max(0, base.indexOf(entry.floor)) : 0;
  const to = entry.ceiling && base.includes(entry.ceiling) ? base.indexOf(entry.ceiling) : base.length - 1;
  const rungs = base.slice(from, to + 1);
  return rungs.length ? rungs : null;
}

/**
 * The models the user's provider policy allows on each engine (Settings → 프로바이더 → 범위), read from the gateway's
 * `/engines` view and read again when the policy or the menus change. Used by chat's new-chat provider card, so its
 * default and its list never offer a model the user took off the ladder.
 */
export function useAllowedModels() {
  // per engine the rungs allowed (weakest first); an engine absent leaves every model open. null until loaded.
  const [rungs, setRungs] = useState<Partial<Record<Engine, string[]>> | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => aidevApi.engines().then((response) => {
      if (!live) return;
      const providers = response.policy?.providers ?? {};
      setRungs(Object.fromEntries((Object.keys(providers) as Engine[])
        .map((engine) => [engine, allowedRungs(providers[engine])])
        .filter(([, allowed]) => allowed)) as Partial<Record<Engine, string[]>>);
    }).catch(() => undefined);
    void load();
    window.addEventListener(PROVIDER_MODELS_CHANGED_EVENT, load);
    return () => { live = false; window.removeEventListener(PROVIDER_MODELS_CHANGED_EVENT, load); };
  }, []);

  /** Whether a menu model is allowed on its engine (true for an engine the policy leaves open, or before the load). */
  const isAllowed = useCallback((engine: string, model: string) => {
    const allowed = rungs?.[engine as Engine];
    return !allowed || allowed.includes(modelRung(engine as Engine, model));
  }, [rungs]);

  /**
   * The model a chat on `engine` starts on when `current` is not allowed: the strongest allowed rung's own menu entry
   * (the alias, which follows the newest version), else its first entry. null when `current` is allowed or none is.
   */
  const allowedDefault = useCallback((engine: string, current: string, options: ProviderModelOption[]): string | null => {
    const allowed = rungs?.[engine as Engine];
    if (!allowed || isAllowed(engine, current)) return null;
    for (const rung of [...allowed].reverse()) {
      const onRung = options.filter((option) => modelRung(engine as Engine, option.value) === rung);
      const pick = onRung.find((option) => option.value === rung || (rung === 'best' && option.value === 'fable')) ?? onRung[0];
      if (pick) return pick.value;
    }
    return null;
  }, [isAllowed, rungs]);

  return { isAllowed, allowedDefault, loaded: rungs !== null };
}
