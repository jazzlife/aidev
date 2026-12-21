import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { claudeCliOptions } from '@/shared/index.js';

// The SDK silently falls back to the CLI it ships when no path is given, so a side turn that forgets it runs older
// models and nothing fails (2026-12-22: checks ran on Opus 4.8 while the chats were on 5.6).
test('every Claude side turn starts the installed CLI', () => {
  const dir = path.resolve(import.meta.dirname, '..');
  const asking = readdirSync(dir).filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file, source: readFileSync(path.join(dir, file), 'utf8') }))
    .filter(({ source }) => /\bquery\(\{/.test(source));
  assert.ok(asking.length >= 7, 'the side turns are found');
  for (const { file, source } of asking) assert.equal(source.match(/\.\.\.claudeCliOptions\(\)/g)?.length ?? 0, source.match(/\bquery\(\{/g)!.length, file);
});

test('claudeCliOptions follows CLAUDE_CLI_PATH, else the claude on the PATH', { skip: process.platform === 'win32' }, () => {
  const saved = process.env.CLAUDE_CLI_PATH;
  try {
    process.env.CLAUDE_CLI_PATH = '/opt/claude';
    assert.deepEqual(claudeCliOptions(), { pathToClaudeCodeExecutable: '/opt/claude' });
    delete process.env.CLAUDE_CLI_PATH;
    assert.deepEqual(claudeCliOptions(), { pathToClaudeCodeExecutable: 'claude' });
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CLI_PATH; else process.env.CLAUDE_CLI_PATH = saved;
  }
});
