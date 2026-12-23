import { query } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from '@openai/codex-sdk';

import { claudeCliModel, claudeCliOptions, codexCliOptions, codexSandboxConfig, codexSandboxMode, noteCodexTurnError } from '@/shared/index.js';

/** One model turn without tools or a transcript: everything it needs is in the prompt. */
type ToollessTurn = { instructions: string; prompt: string; cwd: string; model: string; signal?: AbortSignal };

/** Light Claude model for side turns (the D0 tier). Used by the lesson curator and the session memory. */
export const CLAUDE_SIDE_MODEL = 'haiku';
/** Light Codex model for side turns: gpt-5.4-mini is refused for ChatGPT-account logins (server 2026-10-01); luna is the D0 tier. */
export const CODEX_SIDE_MODEL = 'luna';

/** Codex writes every exec as a rollout the runtime lists as a conversation; side turns are marked subagent so the
 *  session indexer skips them (they appeared as "aidev-judge-…" chats with JSON titles — 2026-10-01). */
const SIDE_TURN_SOURCE = 'subagent';

/** Used by the lesson curator and the session memory. */
export async function askClaudeToolless(turn: ToollessTurn): Promise<string> {
  let output = '';
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  if (turn.signal?.aborted) stop();
  turn.signal?.addEventListener('abort', stop, { once: true });
  try {
    const stream = query({
      prompt: turn.prompt,
      options: { cwd: turn.cwd, maxTurns: 1, model: claudeCliModel(turn.model), allowedTools: [], tools: [], permissionMode: 'bypassPermissions', systemPrompt: turn.instructions, settingSources: [], abortController,
        // an internal one-shot call: no transcript, so it never shows up as a conversation in the user's project
        persistSession: false, ...claudeCliOptions() },
    });
    for await (const message of stream) {
      const record = message as { type?: string; message?: { content?: Array<{ type?: string; text?: string }> }; result?: string };
      if (record.type === 'assistant') for (const block of record.message?.content ?? []) if (block.type === 'text' && block.text) output += block.text;
      if (record.type === 'result' && typeof record.result === 'string' && !output) output = record.result;
    }
    return output;
  } finally {
    turn.signal?.removeEventListener('abort', stop);
  }
}

/** Used by the lesson curator and the session memory. */
export async function askCodexToolless(turn: ToollessTurn): Promise<string> {
  const { resolveCodexModel } = await import('@/modules/providers/index.js');
  const codex = new Codex({ ...codexCliOptions(), config: { ...codexSandboxConfig(), developer_instructions: turn.instructions } as never });
  // a tool-less side turn: no web search, low effort — as the judge
  const thread = codex.startThread({ threadSource: SIDE_TURN_SOURCE, workingDirectory: turn.cwd, skipGitRepoCheck: true, sandboxMode: codexSandboxMode('read-only'), approvalPolicy: 'never', model: await resolveCodexModel(turn.model), modelReasoningEffort: 'low', webSearchMode: 'disabled' });
  const result = await thread.run(turn.prompt, { signal: turn.signal }).catch((error: unknown) => { noteCodexTurnError(error); throw error; });
  return result.finalResponse ?? '';
}
