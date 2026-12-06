import assert from 'node:assert/strict';

import { beforeEach, test } from 'vitest';

import { getClaudePermissionSuggestion, grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { readUserPreference, resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ChatMessage } from '@/shared/types';

/**
 * Gemini's tools reach the app under Claude's names (Bash, Edit, …), so "Allow & remember" writes the same kind of
 * rule — into Gemini's own settings, which its turns send, not Claude's. The rest of what the settings keep there
 * (the default permission mode) stays.
 */
beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
});

test('a rule remembered in a Gemini chat lands in Gemini\'s settings, keeping its default mode, and leaves Claude\'s alone', () => {
  writeUserPreference('geminiPermissions', { allowedTools: ['Read'], disallowedTools: ['Bash(git push:*)'], skipPermissions: false, defaultPermissionMode: 'acceptEdits' });
  writeUserPreference('claudePermissions', { allowedTools: [], disallowedTools: [], skipPermissions: false });
  const result = grantClaudeToolPermission('Bash(git push:*)', 'geminiPermissions');
  assert.equal(result.success, true);
  assert.deepEqual(readUserPreference('geminiPermissions', {}), {
    allowedTools: ['Read', 'Bash(git push:*)'], disallowedTools: [], skipPermissions: false, defaultPermissionMode: 'acceptEdits',
  });
  assert.deepEqual(readUserPreference<{ allowedTools: string[] }>('claudePermissions', { allowedTools: [] }).allowedTools, []);
});

test('a refused Gemini tool suggests a rule checked against Gemini\'s list', () => {
  writeUserPreference('geminiPermissions', { allowedTools: ['Bash(npm:*)'], disallowedTools: [], skipPermissions: false });
  const refused = (command: string) => ({ toolName: 'Bash', toolInput: { command }, toolResult: { isError: true } }) as unknown as ChatMessage;
  assert.deepEqual(getClaudePermissionSuggestion(refused('npm test'), 'gemini'), { toolName: 'Bash', entry: 'Bash(npm:*)', isAllowed: true });
  assert.deepEqual(getClaudePermissionSuggestion(refused('ls -la'), 'gemini'), { toolName: 'Bash', entry: 'Bash(ls:*)', isAllowed: false });
  assert.equal(getClaudePermissionSuggestion(refused('ls -la'), 'codex'), null);
});
