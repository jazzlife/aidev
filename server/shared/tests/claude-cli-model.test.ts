import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCliEnv, claudeCliModel } from '@/shared/utils.js';

test('the platform\'s best runs as the CLI\'s fable alias (newer CLIs resolve best to Opus)', () => {
  assert.equal(claudeCliModel('best'), 'fable');
});

test('every other model name passes through unchanged', () => {
  for (const model of ['fable', 'opus', 'opus[1m]', 'sonnet', 'haiku', 'default', 'opusplan', 'claude-fable-5-2', null, undefined]) {
    assert.equal(claudeCliModel(model), model);
  }
});

test('a Claude conversation keeps the whole window instead of the CLI\'s ~400K auto-compact default (2.1.334+)', () => {
  const env = claudeCliEnv({ PATH: '/bin', AIDEV_PARENT_SESSION: 'chat-1' });
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '1000000');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.AIDEV_PARENT_SESSION, 'chat-1');
});

test('an auto-compact window already set in the environment wins', () => {
  assert.equal(claudeCliEnv({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
});
