import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCodexCatalog,
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
  latestCodexFamilyModels,
} from '@/modules/providers/list/codex/codex-models.provider.js';
import type { CodexListedModel } from '@/shared/types.js';
import { codexCheckSandboxMode, codexCliOptions, codexCliPath, codexSandboxConfig, codexSandboxMode } from '@/shared/utils.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const listed = (model: string, extra: Partial<CodexListedModel> = {}): CodexListedModel => ({
  model, displayName: model.toUpperCase(), description: '', hidden: false, efforts: EFFORTS, defaultEffort: 'low', ...extra,
});
// what Codex CLI 0.177.4 listed (2026-12-13), in its own order
const CLI_0177 = [
  listed('gpt-6.3-astra', { displayName: 'GPT-6.3-Astra', efforts: [...EFFORTS, 'persistent'] }),
  listed('gpt-6.2-sol'), listed('gpt-6.2-astra'), listed('gpt-6.1-terra'), listed('gpt-6.1-sol'), listed('gpt-6-astra'),
  listed('gpt-6-sol'), listed('gpt-6-luna', { efforts: EFFORTS.slice(0, 5), defaultEffort: 'medium' }), listed('gpt-5.6-sol'),
  listed('gpt-5.6-terra'), listed('gpt-5.6-luna'), listed('gpt-5.5'),
];

test('each family resolves to its newest visible model, whatever the list order', () => {
  assert.deepEqual(latestCodexFamilyModels(CLI_0177), { astra: 'gpt-6.3-astra', sol: 'gpt-6.2-sol', terra: 'gpt-6.1-terra', luna: 'gpt-6-luna' });
  assert.deepEqual(latestCodexFamilyModels([...CLI_0177].reverse()), latestCodexFamilyModels(CLI_0177));
  // 6.10 is newer than 6.9 (numbers, not text); a hidden model is never picked
  assert.equal(latestCodexFamilyModels([listed('gpt-6.9-sol'), listed('gpt-6.10-sol'), listed('gpt-7-sol', { hidden: true })]).sol, 'gpt-6.10-sol');
  assert.deepEqual(latestCodexFamilyModels([listed('gpt-5.5'), listed('gpt-5.6-sol-pro')]), {}, 'only gpt-<version>-<family> names count');
});

test('the picker leads with the families (strongest first), carrying the newest model\'s efforts, then every listed model', () => {
  const catalog = buildCodexCatalog(CLI_0177);
  assert.deepEqual(catalog.OPTIONS.slice(0, 4).map((o) => o.value), ['astra', 'sol', 'terra', 'luna']);
  assert.equal(catalog.OPTIONS[0].label, 'Astra (latest: GPT-6.3-Astra)');
  assert.deepEqual(catalog.OPTIONS[0].effort?.values.map((e) => e.value), [...EFFORTS, 'persistent']);
  assert.equal(catalog.OPTIONS[3].effort?.default, 'medium');
  assert.equal(catalog.OPTIONS.length, 4 + CLI_0177.length);
  assert.equal(catalog.DEFAULT, 'sol');
});

test('the catalog follows the CLI: listed once per install, re-read after a switch, the last good list on a failure', async () => {
  let calls = 0; let fail = false; let cli = '/srv/app/agents/codex/0.153.4';
  let models: CodexListedModel[] = [listed('gpt-6-astra'), listed('gpt-5.6-sol')];
  const adapter = new CodexProviderModels(async () => { calls++; if (fail) throw new Error('app-server exited'); return models; }, () => cli);
  assert.equal(await adapter.resolveModel('astra'), 'gpt-6-astra');
  assert.equal(await adapter.resolveModel('sol'), 'gpt-5.6-sol');
  assert.equal(calls, 1, 'cached for the same install');
  cli = '/srv/app/agents/codex/0.177.4'; models = CLI_0177;
  assert.equal(await adapter.resolveModel('astra'), 'gpt-6.3-astra', 'a new CLI is listed again at once');
  assert.equal(calls, 2);
  assert.equal(await adapter.resolveModel('gpt-6-astra'), 'gpt-6-astra', 'a concrete name runs that model');
  assert.equal(await adapter.resolveModel(undefined), undefined);
  cli = '/srv/app/agents/codex/0.178.0'; fail = true;
  assert.equal(await adapter.resolveModel('astra'), 'gpt-6.3-astra', 'a failed list keeps the last good one');
  const cold = new CodexProviderModels(async () => { throw new Error('not installed'); }, () => 'bundled');
  assert.equal(await cold.resolveModel('astra'), 'gpt-6-astra', 'nothing listed yet: the shipped catalog');
  assert.equal((await cold.getSupportedModels()).OPTIONS[0].value, 'astra');
  assert.ok(CODEX_PREDEFINED_MODELS.OPTIONS.some((o) => o.value === 'gpt-6-astra'));
});

test('codexCliPath is the managed CLI when one is installed, else nothing (the SDK keeps its bundled one)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aidev-agents-'));
  const before = process.env.AIDEV_AGENTS_DIR;
  process.env.AIDEV_AGENTS_DIR = dir;
  try {
    assert.equal(codexCliPath(), null);
    assert.deepEqual(codexCliOptions(), {});
    mkdirSync(path.join(dir, 'codex', '0.177.4'), { recursive: true });
    writeFileSync(path.join(dir, 'codex', '0.177.4', 'codex.js'), '');
    symlinkSync('codex.js', path.join(dir, 'codex', '0.177.4', 'cli'));
    symlinkSync('0.177.4', path.join(dir, 'codex', 'current'));
    assert.equal(codexCliPath(), path.join(dir, 'codex', 'current', 'cli'));
    assert.deepEqual(codexCliOptions(), { codexPathOverride: path.join(dir, 'codex', 'current', 'cli') });
    // a CLI whose smoke check found no sandbox it can start here runs every turn with the container as the isolation
    const sandboxed = codexCheckSandboxMode();
    assert.equal(codexSandboxMode('read-only'), 'read-only');
    writeFileSync(path.join(dir, 'codex', '0.177.4', 'sandbox'), 'none\n');
    assert.equal(codexSandboxMode('read-only'), 'danger-full-access');
    assert.equal(codexCheckSandboxMode(), 'danger-full-access');
    assert.deepEqual(codexSandboxConfig(), {});
    writeFileSync(path.join(dir, 'codex', '0.177.4', 'sandbox'), 'bwrap\n');
    assert.equal(codexSandboxMode('read-only'), 'read-only');
    assert.equal(codexCheckSandboxMode(), sandboxed);
  } finally {
    if (before === undefined) delete process.env.AIDEV_AGENTS_DIR; else process.env.AIDEV_AGENTS_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
