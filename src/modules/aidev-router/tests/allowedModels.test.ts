import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { ProviderPolicyEntry } from '@/modules/aidev-router/api';
import { allowedRungs, modelRung, useAllowedModels } from '@/modules/aidev-router/hooks/useAllowedModels';

/**
 * 2026-12-14 "새 세션 모델 카드가 자꾸 sonnet": the new-chat card follows the provider policy — a default off the
 * allowed models (Claude's `default`, which runs Sonnet) moves to the strongest allowed one, and only those are listed.
 */
const entry = (patch: Partial<ProviderPolicyEntry>): ProviderPolicyEntry => ({
  mode: 'tier', tier_table: true, own_ladder: false, ladder: null, floor: null, ceiling: null, effort_floor: null, effort_cap: null, effort_ladder: [], preview: [],
  catalog: ['haiku', 'sonnet', 'opus', 'best'].map((model, level) => ({ model, level, efforts: [], scores: [] })),
  ...patch,
});

const policy = {
  claude: entry({ mode: 'split', own_ladder: true, ladder: ['opus'] }),
  codex: entry({ catalog: ['luna', 'terra', 'sol', 'astra'].map((model, level) => ({ model, level, efforts: [], scores: [] })), floor: 'sol' }),
  gemini: entry({ tier_table: false, mode: 'split', ladder: ['gemini-hydrogen'], catalog: [] }),
};
vi.mock('@/modules/aidev-router/api', () => ({ aidevApi: { engines: () => Promise.resolve({ engines: {}, policy: { providers: policy } }) } }));

test('a menu model stands on its rung', () => {
  assert.equal(modelRung('claude', 'claude-opus-5-5'), 'opus');
  assert.equal(modelRung('claude', 'opus[1m]'), 'opus');
  assert.equal(modelRung('claude', 'fable'), 'best');
  assert.equal(modelRung('claude', 'default'), 'default');
  assert.equal(modelRung('codex', 'gpt-6.3-astra'), 'astra');
  assert.equal(modelRung('gemini', 'gemini-4-neon'), 'gemini-neon');
});

test('the allowed rungs are the own ladder or the tier models from the floor; an open policy allows all', () => {
  assert.deepEqual(allowedRungs(policy.claude), ['opus']);
  assert.deepEqual(allowedRungs(policy.codex), ['sol', 'astra']);
  assert.equal(allowedRungs(policy.gemini), null, 'Gemini starting on its default model is no ladder of the user');
  assert.equal(allowedRungs(entry({})), null);
});

test('a default off the allowed models moves to the strongest allowed alias', async () => {
  const { result } = renderHook(() => useAllowedModels());
  await waitFor(() => assert.ok(result.current.loaded));
  const claude = ['default', 'best', 'fable', 'sonnet', 'opus', 'opus[1m]', 'claude-opus-5-5', 'claude-sonnet-5-5'].map((value) => ({ value, label: value }));
  assert.equal(result.current.allowedDefault('claude', 'default', claude), 'opus');
  assert.equal(result.current.allowedDefault('claude', 'sonnet', claude), 'opus');
  assert.equal(result.current.allowedDefault('claude', 'claude-opus-5-5', claude), null, 'a version of an allowed model stays');
  assert.deepEqual(claude.filter((option) => result.current.isAllowed('claude', option.value)).map((option) => option.value), ['opus', 'opus[1m]', 'claude-opus-5-5']);
  const codex = ['terra', 'sol', 'astra', 'gpt-6.3-astra'].map((value) => ({ value, label: value }));
  assert.equal(result.current.allowedDefault('codex', 'terra', codex), 'astra');
  assert.equal(result.current.isAllowed('gemini', 'gemini-4-neon'), true, 'an open engine allows every model');
});
