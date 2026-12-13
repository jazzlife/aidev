import { sessionsDb } from '@/modules/database/index.js';
import { AcpClient, initializeAcp, runAgy } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import { resolveGeminiModel } from '@/modules/providers/list/gemini/gemini-models.provider.js';
import { isGeminiUsageLimit } from '@/modules/providers/list/gemini/gemini-runtime.provider.js';
import { providerUsageLimitsService } from '@/modules/providers/services/provider-usage-limits.service.js';
import type { AnyRecord } from '@/shared/types.js';

/**
 * Conversations of the platform's own side turns while they run. The session
 * synchronizer skips them, and each is deleted from agy's store when its turn ends,
 * so a verification or a curation never shows up as one of the user's chats.
 * The id is also recorded as hidden in the runtime DB at once: agy's cleanup leaves
 * the index row behind, and the synchronizer must skip it after this set forgets it.
 */
const sideTurnConversations = new Set<string>();

/** Whether a conversation belongs to a running side turn; used by the Gemini session synchronizer. */
export function isGeminiSideTurnConversation(conversationId: string): boolean {
  return sideTurnConversations.has(conversationId);
}

/** ACP tool kinds a read-only turn may use; everything else (edit, delete, move, execute) is refused. */
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);
/** ACP tool kinds an 'edit' turn may use on top of those: file edits and moves — never deletes or commands. */
const EDIT_KINDS = new Set([...READ_KINDS, 'edit', 'move']);

/**
 * One headless Gemini turn for the platform's own work — verification, lesson
 * curation, agent design, knowledge checks — the Gemini counterpart of
 * `askOpenCodeSideTurn` and the Claude/Codex calls in those services.
 */
export type GeminiSideTurn = {
  /** What the turn is for ("verify", "curate", …), for the log line. */
  label: string;
  /** The role and rules of the turn, appended to agy's system prompt. */
  instructions: string;
  prompt: string;
  cwd: string;
  /** Base model (`gemini-4-hydrogen`); null = the account's default. */
  model: string | null;
  /** Thinking level (low·medium·high·xhigh); null = the model's default. */
  effort: string | null;
  /**
   * 'read': reads and searches only — any edit or command is refused.
   * 'edit': reads and file edits — no deletes and no commands (a delegated sub-task
   * whose conductor's permission mode auto-accepts edits only).
   * 'check': every permission, for a turn that runs builds and tests (the verifier;
   * its instructions forbid edits, as on the other engines).
   */
  access: 'read' | 'edit' | 'check';
  timeoutMs: number;
  /** Stops the turn (a delegated sub-task whose conductor is gone); it then rejects like a timeout. */
  signal?: AbortSignal;
  /**
   * A delegated sub-task's conversation (ORCHESTRATION-PLAN §18.2-1): kept in agy's store as a child of the chat
   * that delegated it — continued from `resumeId` when given, its id handed to `onCreated` as soon as agy names it.
   * Without it the conversation is the platform's own: hidden and deleted when the turn ends.
   */
  conversation?: { resumeId: string | null; onCreated: (conversationId: string) => void };
  /** Called on every update agy sends (a sub-task's progress watchdog). */
  onProgress?: () => void;
  /** Extra environment for agy (a sub-task's CLI wrappers). */
  env?: Record<string, string>;
};

/**
 * Runs one side turn and resolves with the assistant's final answer (the text after
 * its last tool call). Rejects on an error, a turn without an answer, or `timeoutMs`.
 * A usage-limit refusal is recorded so the drawers and the next side turn know.
 * Used by the aidev-tools services through the providers barrel.
 */
export async function askGeminiSideTurn(turn: GeminiSideTurn): Promise<string> {
  const client = new AcpClient({ cwd: turn.cwd, args: turn.access === 'check' ? ['--dangerously-skip-permissions'] : [], env: turn.env });
  let conversationId: string | null = null;
  let segment = '';
  let lastAnswer = '';
  // tool calls refused by the turn's access: a read turn asked to write ends without an answer, and should say why
  let refused = 0;
  client.onNotification((method, params) => {
    turn.onProgress?.();
    const update = method === 'session/update' ? (params as AnyRecord)?.update as AnyRecord | undefined : undefined;
    if (!update) return;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      segment += String(update.content.text ?? '');
    } else if (update.sessionUpdate === 'tool_call') {
      if (segment.trim()) lastAnswer = segment;
      segment = '';
    }
  });
  client.onRequest(async (method, params) => {
    if (method !== 'session/request_permission') {
      throw Object.assign(new Error(`Method not supported: ${method}`), { code: -32601 });
    }
    const request = (params ?? {}) as AnyRecord;
    const options = Array.isArray(request.options) ? request.options as AnyRecord[] : [];
    const kind = String(request.toolCall?.kind ?? '');
    const allowed = turn.access === 'check' || (turn.access === 'edit' ? EDIT_KINDS : READ_KINDS).has(kind);
    if (!allowed) refused += 1;
    const wanted = allowed ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    const option = options.find((candidate) => wanted.includes(String(candidate.kind)));
    return { outcome: { outcome: 'selected', optionId: option?.optionId ?? (allowed ? 'allow' : 'deny') } };
  });

  const timer = setTimeout(() => { void client.close(500); }, turn.timeoutMs);
  timer.unref?.();
  const stop = () => { void client.close(500); };
  turn.signal?.addEventListener('abort', stop, { once: true });
  try {
    await initializeAcp(client);
    const meta = { antigravity: { systemPrompt: { append: turn.instructions } } };
    if (turn.conversation?.resumeId) {
      await client.request('session/resume', { sessionId: turn.conversation.resumeId, cwd: turn.cwd, mcpServers: [], _meta: meta });
      conversationId = turn.conversation.resumeId;
    } else {
      const created = await client.request<AnyRecord>('session/new', { cwd: turn.cwd, mcpServers: [], _meta: meta });
      conversationId = typeof created?.sessionId === 'string' ? created.sessionId : null;
    }
    if (!conversationId) {
      throw new Error(`Gemini ${turn.label} turn got no session`);
    }
    if (turn.conversation) {
      turn.conversation.onCreated(conversationId);
    } else {
      sideTurnConversations.add(conversationId);
      try {
        sessionsDb.hideProviderSession(conversationId, 'gemini');
      } catch (error) {
        console.warn(`[Gemini] side turn ${conversationId} not recorded as hidden: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (turn.model) {
      await client.request('session/set_config_option', { sessionId: conversationId, configId: 'model', value: await resolveGeminiModel(turn.model) }).catch(() => undefined);
    }
    if (turn.effort) {
      await client.request('session/set_config_option', { sessionId: conversationId, configId: 'thought_level', value: turn.effort }).catch(() => undefined);
    }
    const result = await client.request<AnyRecord>('session/prompt', { sessionId: conversationId, prompt: [{ type: 'text', text: turn.prompt }] }, 0);
    const answer = (segment.trim() ? segment : lastAnswer).trim();
    if (!answer && refused && turn.access === 'read') {
      throw new Error(`읽기 모드라 쓰기·명령 도구가 ${refused}번 거절된 채 답 없이 끝났습니다 — 파일을 쓰거나 명령을 실행해야 하는 일이면 mode:"edit"로 맡기세요`);
    }
    if (!answer) {
      throw new Error(`Gemini ${turn.label} turn gave no answer (${String(result?.stopReason ?? 'no stop reason')})`);
    }
    providerUsageLimitsService.recordClear('gemini');
    return answer;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isGeminiUsageLimit(message)) {
      providerUsageLimitsService.recordBlock('gemini', { type: 'unknown', resetsAt: null });
    }
    throw new Error(`Gemini ${turn.label}: ${message}`);
  } finally {
    clearTimeout(timer);
    turn.signal?.removeEventListener('abort', stop);
    await client.close();
    if (conversationId && !turn.conversation) {
      const finished = conversationId;
      // agy's own cleanup removes the conversation from its index and disk
      void runAgy(['conversations', 'clean', '-y', finished], 30_000).finally(() => sideTurnConversations.delete(finished));
    }
  }
}
