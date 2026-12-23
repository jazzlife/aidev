import assert from 'node:assert/strict';
import test from 'node:test';

import { GeminiProviderModels, geminiFamily, parseGeminiModels, withGeminiFamilies } from '@/modules/providers/list/gemini/gemini-models.provider.js';
import { GeminiTranscriptFolder, mapGeminiTool } from '@/modules/providers/list/gemini/gemini-transcript.js';
import { geminiUsageWindows } from '@/modules/providers/services/provider-usage-limits.service.js';
import { appendImagesInputTag } from '@/shared/image-attachments.js';

// Shapes below are agy 1.5.25's ACP updates as measured on 2026-12-06.

test('mapGeminiTool maps agy tools onto the app renderers', () => {
  assert.deepEqual(
    mapGeminiTool({ name: 'run_command', rawInput: { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: 'List files' } }),
    { toolName: 'Bash', toolInput: { command: 'ls -la', description: 'List files' } },
  );
  assert.deepEqual(mapGeminiTool({ name: 'read_file', rawInput: { Path: '/w/a.txt' } }), { toolName: 'Read', toolInput: { file_path: '/w/a.txt' } });
  assert.deepEqual(
    mapGeminiTool({ name: 'write_file', rawInput: { Path: '/w/n.txt', Content: 'alpha\n', Overwrite: true } }),
    { toolName: 'Write', toolInput: { file_path: '/w/n.txt', content: 'alpha\n' } },
  );
  assert.deepEqual(
    mapGeminiTool({ name: 'edit_file', rawInput: { Path: '/w/n.txt', Target: 'beta', Replacement: 'gamma' } }),
    { toolName: 'Edit', toolInput: { file_path: '/w/n.txt', old_string: 'beta', new_string: 'gamma' } },
  );
  assert.deepEqual(
    mapGeminiTool({ name: 'update_steps', rawInput: { steps: [{ status: 'done', title: 'A' }, { status: 'in_progress', title: 'B' }, { status: 'pending', title: 'C' }] } }),
    { toolName: 'TodoWrite', toolInput: { todos: [
      { content: 'A', activeForm: 'A', status: 'completed' },
      { content: 'B', activeForm: 'B', status: 'in_progress' },
      { content: 'C', activeForm: 'C', status: 'pending' },
    ] } },
  );
  assert.deepEqual(mapGeminiTool({ name: 'search_web', rawInput: { query: 'ACP' } }), { toolName: 'WebSearch', toolInput: { query: 'ACP' } });
});

test('mapGeminiTool names MCP tools mcp__<server>__<tool>, splitting on the known server names', () => {
  // session MCP servers are eager: agy names their tools mcp_<server>_<tool>
  assert.deepEqual(
    mapGeminiTool({ name: 'mcp_aidev-tools_remote_exec', rawInput: { command: 'ls', toolSummary: 'x' } }, ['aidev-tools']),
    { toolName: 'mcp__aidev-tools__remote_exec', toolInput: { command: 'ls' } },
  );
  assert.deepEqual(
    mapGeminiTool({ name: 'mcp_probe_echo_text', rawInput: { text: 'hi' } }, ['probe']),
    { toolName: 'mcp__probe__echo_text', toolInput: { text: 'hi' } },
  );
  // lazy MCP tools go through call_mcp_tool
  assert.deepEqual(
    mapGeminiTool({ name: 'call_mcp_tool', rawInput: { ServerName: 'github', ToolName: 'list_issues', Arguments: '{"repo":"x"}' } }),
    { toolName: 'mcp__github__list_issues', toolInput: { repo: 'x' } },
  );
});

test('a live turn streams text, emits each tool row once and its result once', () => {
  const folder = new GeminiTranscriptFolder({ mode: 'live', sessionId: 'app-1' });
  const out = [
    ...folder.apply({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning.' } }),
    ...folder.apply({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'echo hi' } }),
    ...folder.apply({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: 'pending', rawInput: { CommandLine: 'echo hi' } }),
    ...folder.apply({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: 'completed', rawOutput: { output: 'Command exited with code 3.\n\nCommand output:\nhi\r\n', exit_code: 3 } }),
    ...folder.apply({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Do' } }),
    ...folder.apply({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ne.' } }),
    ...folder.apply({ sessionUpdate: 'usage_update', used: 120, size: 1000 }),
    ...folder.flush(),
  ];
  assert.deepEqual(out.map((message) => message.kind), ['thinking', 'tool_use', 'tool_result', 'stream_delta', 'stream_delta', 'stream_end']);
  assert.equal(out[0].content, 'Planning.');
  assert.equal(out[1].toolId, 'c1');
  assert.equal(out[1].id, 'c1');
  assert.equal(out[2].content, 'hi\n');
  assert.equal(out[2].isError, true, 'a non-zero exit is an error');
  assert.ok(out.every((message) => message.sessionId === 'app-1' && message.provider === 'gemini'));
  assert.deepEqual(folder.contextUsage, { used: 120, size: 1000 });
});

test('a replayed conversation folds into user/assistant rows with results attached and increasing times', () => {
  const end = new Date('2026-12-06T14:55:00.000Z');
  const folder = new GeminiTranscriptFolder({ mode: 'history', sessionId: 'app-2', endTime: end });
  folder.apply({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Read it\n\n<files_input>\nThe user attached 1 file(s).\n1. /assets/a.pdf (original name: a.pdf)\n</files_input>' } });
  folder.apply({ sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'AAAA', mimeType: 'image/png', uri: 'file:///assets/shot%201.png' } });
  // a replayed tool call arrives finished in one update
  folder.apply({ sessionUpdate: 'tool_call', toolCallId: 'c9', name: 'read_file', status: 'completed', rawInput: { Path: '/w/a.txt' }, rawOutput: 'Showing lines 1-1 of 1\n1: x' });
  folder.apply({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'It says x.' } });
  folder.flush();
  const history = folder.getHistory();
  assert.deepEqual(history.map((message) => [message.kind, message.role ?? message.toolName]), [['text', 'user'], ['tool_use', 'Read'], ['text', 'assistant']]);
  assert.equal(history[0].content, 'Read it');
  assert.deepEqual(history[0].images, [{ path: '/assets/shot 1.png' }]);
  assert.deepEqual(history[0].files, [{ path: '/assets/a.pdf', name: 'a.pdf' }]);
  assert.deepEqual(history[1].toolResult, { content: 'Showing lines 1-1 of 1\n1: x', isError: false });
  assert.equal(history[2].timestamp, end.toISOString());
  assert.ok(Date.parse(history[0].timestamp) < Date.parse(history[1].timestamp));
  assert.deepEqual(history.map((message) => message.id), ['gemini_app-2_0', 'gemini_app-2_1', 'gemini_app-2_2'], 'ids are stable across reloads');
});

test('a replayed message gets its images back from the runtime\'s <images_input> block (agy replays no image blocks)', () => {
  const folder = new GeminiTranscriptFolder({ mode: 'history', sessionId: 'app-3', endTime: new Date('2026-12-07T00:00:00.000Z') });
  const prompt = appendImagesInputTag('What color?', [{ path: '/assets/red 1.png', name: 'red.png' }], 'Already attached.');
  folder.apply({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } });
  folder.apply({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Red' } });
  folder.flush();
  const [user] = folder.getHistory();
  assert.equal(user.content, 'What color?');
  assert.deepEqual(user.images, [{ path: '/assets/red 1.png' }]);
});

test('parseGeminiModels groups agy\'s model-and-level ids into one model with efforts', () => {
  const parsed = parseGeminiModels([
    'Fetching available models...',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  ].join('\n'));
  assert.deepEqual(parsed, {
    OPTIONS: [{ value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', version: 'Gemini 4 Hydrogen', effort: { default: 'high', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } }],
    DEFAULT: 'gemini-4-hydrogen',
  });
  assert.equal(parseGeminiModels('Error: Please sign in to view available models.'), null);
});

test('a signed-out agy gives the picker its stand-in list marked FALLBACK; a real list is not marked', async () => {
  const signedOut = new GeminiProviderModels(async () => ({ code: 1, stdout: 'Error: Please sign in to view available models.', stderr: '' }));
  const fallback = await signedOut.getSupportedModels();
  assert.equal(fallback.FALLBACK, true);
  assert.deepEqual(fallback.OPTIONS.map((option) => option.value), ['gemini-hydrogen', 'gemini-4-hydrogen']);
  const signedIn = new GeminiProviderModels(async () => ({ code: 0, stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)', stderr: '' }));
  const listed = await signedIn.getSupportedModels();
  assert.equal(listed.FALLBACK, undefined);
  assert.deepEqual(listed.OPTIONS.map((option) => option.value), ['gemini-neon', 'gemini-hydrogen', 'gemini-4-neon', 'gemini-4-hydrogen']);
});

test('each Gemini family leads the menu as its newest version, and runs as that version', async () => {
  assert.deepEqual(geminiFamily('gemini-4.1-hydrogen'), { family: 'gemini-hydrogen', version: [4, 1] });
  assert.deepEqual(geminiFamily('claude-opus-5-5'), { family: 'claude-opus', version: [5, 5] });
  assert.equal(geminiFamily('gemini-pro-orchestrator-neon'), null);
  const agy = [
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)', 'gemini-4.1-hydrogen-high\tGemini 4.1 Hydrogen (High)', 'gemini-4.1-hydrogen-xhigh\tGemini 4.1 Hydrogen (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (High)', 'claude-opus-5-5\tClaude Opus 5.5',
  ].join('\n');
  const menu = withGeminiFamilies(parseGeminiModels(agy)!);
  assert.deepEqual(menu.OPTIONS.map((o) => [o.value, o.label, o.version]), [
    ['gemini-hydrogen', 'Gemini Hydrogen (latest: Gemini 4.1 Hydrogen)', 'Gemini 4.1 Hydrogen'],
    ['claude-opus', 'Claude Opus (latest: Claude Opus 5.5)', 'Claude Opus 5.5'],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'Gemini 4 Hydrogen'],
    ['gemini-4.1-hydrogen', 'Gemini 4.1 Hydrogen', 'Gemini 4.1 Hydrogen'],
    ['gemini-pro-orchestrator-neon', 'Orchestrator', 'Orchestrator'],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'Claude Opus 5.5'],
  ]);
  assert.deepEqual(menu.OPTIONS[0].effort, menu.OPTIONS[3].effort, 'the family takes its newest version\'s efforts');
  assert.equal(menu.DEFAULT, 'gemini-hydrogen', 'the account default becomes its family');
  const models = new GeminiProviderModels(async () => ({ code: 0, stdout: agy, stderr: '' }));
  assert.equal(await models.resolveModel('gemini-hydrogen'), 'gemini-4.1-hydrogen');
  assert.equal(await models.resolveModel('claude-opus'), 'claude-opus-5-5');
  assert.equal(await models.resolveModel('gemini-4-hydrogen'), 'gemini-4-hydrogen', 'a pinned version runs as named');
  assert.equal(await models.resolveModel('gemini-pro-orchestrator-neon'), 'gemini-pro-orchestrator-neon');
});

test('geminiUsageWindows reads agy usage buckets as drawer windows', () => {
  const output = JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-13T14:24:45Z' }] }] } } });
  assert.deepEqual(geminiUsageWindows(output), [{ type: 'seven_day', utilization: 0.75, resetsAt: Date.parse('2026-12-13T14:24:45Z'), blocked: false }]);
  const exhausted = JSON.stringify({ command: { data: { groups: [{ buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-13T14:24:45Z' }] }] } } });
  assert.equal(geminiUsageWindows(exhausted)?.[0].blocked, true);
  assert.equal(geminiUsageWindows('not json'), null);
});

test('a compaction the platform ran while the chat was idle is not shown, nor glued to the next message', () => {
  const folder = new GeminiTranscriptFolder({ mode: 'history', sessionId: 's' });
  for (const text of ['/compact', '버튼 색이 뭐였지?']) folder.apply({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } });
  folder.flush();
  assert.deepEqual(folder.getHistory().map((message) => message.content), ['버튼 색이 뭐였지?']);
});
