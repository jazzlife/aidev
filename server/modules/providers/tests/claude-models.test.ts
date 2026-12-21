import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeProviderModels, CLAUDE_PREDEFINED_MODELS, extractClaudeEventModel, withClaudeVersions } from '@/modules/providers/list/claude/claude-models.provider.js';

const SESSION_ID = 'session-1';

test('ignores the <synthetic> placeholder Claude Code stamps on synthesized rows', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: '<synthetic>' } },
      SESSION_ID,
    ),
    null,
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: '<synthetic>' }, SESSION_ID),
    null,
  );
});

test('still surfaces real model ids from message and event fields', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: 'claude-sonnet-5' } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: 'opus' }, SESSION_ID),
    'opus',
  );
});

test('skips a placeholder content part so a later real model tag still wins', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: [
            { text: '<model><synthetic></model>' },
            { text: '<model>claude-sonnet-5</model>' },
          ],
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('a placeholder stdout hit does not shadow a real <model> tag in the same text', () => {
  const text = '<local-command-stdout>Set model to <synthetic></local-command-stdout>'
    + '<model>claude-sonnet-5</model>';
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: text } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: [{ text }] } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('falls back to the message model when every content hit is a placeholder', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: '<model><synthetic></model>',
          model: 'claude-sonnet-5',
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

// What Claude Code 2.1.346 answers to supportedModels() (2026-12-13), trimmed to the fields the menu reads.
const LISTED = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · For complex work and everyday tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
];

test('every alias names the version it runs, and every version is offered on its own', () => {
  const menu = withClaudeVersions(LISTED, [{ model: 'claude-opus-5', displayName: 'Opus 5' }]);
  const byValue = Object.fromEntries(menu.OPTIONS.map((o) => [o.value, [o.label, o.version]]));
  assert.deepEqual(byValue, {
    default: ['Default (Opus 5.5)', 'Opus 5.5'],
    best: ['Best available (Fable 5.2)', 'Fable 5.2'],
    fable: ['Fable (latest: Fable 5.2)', 'Fable 5.2'],
    sonnet: ['Sonnet (latest: Sonnet 5.5)', 'Sonnet 5.5'],
    'sonnet[1m]': ['Sonnet (1M context, latest: Sonnet 5.5)', 'Sonnet 5.5'],
    opus: ['Opus (latest: Opus 5.5)', 'Opus 5.5'],
    'opus[1m]': ['Opus (1M context, latest: Opus 5.5)', 'Opus 5.5'],
    haiku: ['Haiku (latest: Haiku 5.5)', 'Haiku 5.5'],
    opusplan: ['Opus Plan (Opus 5.5 → Sonnet 5.5)', 'Opus 5.5 → Sonnet 5.5'],
    'claude-fable-5-2': ['Fable 5.2', 'Fable 5.2'],
    'claude-opus-5-5': ['Opus 5.5', 'Opus 5.5'],
    'claude-opus-5': ['Opus 5', 'Opus 5'],
    'claude-sonnet-5-5': ['Sonnet 5.5', 'Sonnet 5.5'],
    'claude-haiku-5-5': ['Haiku 5.5', 'Haiku 5.5'],
  });
  // the aliases keep the app's values and efforts; a version takes its alias's efforts
  assert.deepEqual(menu.OPTIONS.slice(0, CLAUDE_PREDEFINED_MODELS.OPTIONS.length).map((o) => [o.value, o.effort]), CLAUDE_PREDEFINED_MODELS.OPTIONS.map((o) => [o.value, o.effort]));
  assert.deepEqual(menu.OPTIONS.find((o) => o.value === 'claude-opus-5')?.effort, CLAUDE_PREDEFINED_MODELS.OPTIONS.find((o) => o.value === 'opus')?.effort);
  // an alias the CLI does not list keeps its plain label
  assert.equal(withClaudeVersions(LISTED.filter((m) => m.value !== 'haiku')).OPTIONS.find((o) => o.value === 'haiku')?.label, 'Haiku');
});

test('the menu is read once per CLI install, keeps every version it named, and a failed read keeps the plain menu', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-versions-'));
  try {
    const seenFile = path.join(dir, 'versions.json');
    let calls = 0;
    const models = new ClaudeProviderModels(async () => { calls += 1; return LISTED; }, seenFile);
    assert.equal((await models.getSupportedModels()).OPTIONS.find((o) => o.value === 'opus')?.version, 'Opus 5.5');
    await models.getSupportedModels();
    assert.equal(calls, 1);
    // a newer CLI moves opus to 5.6: 5.5 stays selectable
    const newer = LISTED.map((m) => (m.value === 'opus' ? { ...m, resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' } : m));
    const after = await new ClaudeProviderModels(async () => newer, seenFile).getSupportedModels();
    assert.deepEqual(after.OPTIONS.filter((o) => o.value.startsWith('claude-opus-')).map((o) => o.value), ['claude-opus-5-6', 'claude-opus-5-5']);
    // the full list (older versions as entries of their own) is the truth: a version it dropped leaves the menu
    const opusVersions = async (list: typeof LISTED) => (await new ClaudeProviderModels(async () => list, seenFile).getSupportedModels())
      .OPTIONS.filter((o) => o.value.startsWith('claude-opus-')).map((o) => o.value);
    const older = (model: string) => ({ value: model, resolvedModel: model, displayName: model, description: '' });
    assert.deepEqual(await opusVersions([...newer, older('claude-opus-5-5'), older('claude-opus-5')]), ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5']);
    assert.deepEqual(await opusVersions([...newer, older('claude-opus-5-5')]), ['claude-opus-5-6', 'claude-opus-5-5']);
    // the aliases alone say nothing about older versions: the kept ones stay
    assert.deepEqual(await opusVersions(newer), ['claude-opus-5-6', 'claude-opus-5-5']);
    const failing = new ClaudeProviderModels(async () => { throw new Error('not installed'); }, seenFile);
    assert.equal(await failing.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Claude Code 2.1.354 also answers with bare names, the version only in the id and the description (2026-12-22): the menu
// then read `Opus (latest: Opus)` with 5.6 and 5.5 both listed as `Opus`.
test('versions are named from the model id when the CLI names only the family', async () => {
  const bare = [
    { value: 'default', resolvedModel: 'claude-sonnet-5-6', displayName: 'Default (recommended)', description: 'Sonnet 5.6 · Most efficient for simpler tasks' },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6 · For complex work and everyday tasks' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet', description: 'Sonnet 5.6 · Most efficient for simpler tasks' },
  ];
  const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-bare-'));
  try {
    const seenFile = path.join(dir, 'versions.json');
    writeFileSync(seenFile, JSON.stringify([{ model: 'claude-opus-5-5', displayName: 'Opus' }, { model: 'claude-haiku-4-5-20251001', displayName: 'Haiku' }]));
    const label = Object.fromEntries((await new ClaudeProviderModels(async () => bare, seenFile).getSupportedModels()).OPTIONS.map((o) => [o.value, o.label]));
    assert.equal(label.default, 'Default (Sonnet 5.6)');
    assert.equal(label.opus, 'Opus (latest: Opus 5.6)');
    assert.equal(label.opusplan, 'Opus Plan (Opus 5.6 → Sonnet 5.6)');
    assert.equal(label['claude-opus-5-6'], 'Opus 5.6');
    assert.equal(label['claude-opus-5-5'], 'Opus 5.5');
    assert.equal(label['claude-haiku-4-5-20251001'], 'Haiku 4.5');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switching the installed CLI reads the menu again at once', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-switch-'));
  const [savedPath, savedCli] = [process.env.PATH, process.env.CLAUDE_CLI_PATH];
  try {
    for (const version of ['1', '2']) { mkdirSync(path.join(dir, version)); writeFileSync(path.join(dir, version, 'claude'), '#!/bin/sh\n', { mode: 0o755 }); }
    const current = path.join(dir, 'current');
    symlinkSync(path.join(dir, '1'), current);
    delete process.env.CLAUDE_CLI_PATH;
    process.env.PATH = `${current}${path.delimiter}${savedPath ?? ''}`;
    let calls = 0;
    const models = new ClaudeProviderModels(async () => { calls += 1; return LISTED; }, path.join(dir, 'versions.json'));
    await models.getSupportedModels();
    await models.getSupportedModels();
    assert.equal(calls, 1);
    rmSync(current);
    symlinkSync(path.join(dir, '2'), current);
    await models.getSupportedModels();
    assert.equal(calls, 2);
  } finally {
    process.env.PATH = savedPath;
    if (savedCli !== undefined) process.env.CLAUDE_CLI_PATH = savedCli;
    rmSync(dir, { recursive: true, force: true });
  }
});
