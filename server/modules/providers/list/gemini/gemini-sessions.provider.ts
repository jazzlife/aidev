import os from 'node:os';

import { AcpClient, initializeAcp } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import { readGeminiConversation } from '@/modules/providers/list/gemini/gemini-session-synchronizer.provider.js';
import { GeminiTranscriptFolder } from '@/modules/providers/list/gemini/gemini-transcript.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { sliceTailPage } from '@/shared/utils.js';

/** A replay takes a couple of seconds; one that has not finished in this long is given up. */
const LOAD_TIMEOUT_MS = 60_000;
/** Replayed conversations kept in memory, keyed by conversation id and its last change. */
const HISTORY_CACHE_SIZE = 20;

type ReplayedHistory = { messages: NormalizedMessage[]; tokenUsage: { used: number; total: number } | null };

const historyCache = new Map<string, ReplayedHistory>();
/** One replay per conversation at a time: a page refresh asks for the same history several times. */
const inflightReplays = new Map<string, Promise<ReplayedHistory>>();

/**
 * Replays one conversation through a separate `agy acp` (`session/load` sends the
 * whole transcript back as `session/update`s) and folds it like a live turn.
 * agy stores conversations as protobuf, so this is the supported way to read them.
 */
async function replayConversation(providerSessionId: string, appSessionId: string, cwd: string, endTime: Date): Promise<ReplayedHistory> {
  const client = new AcpClient({ cwd });
  const folder = new GeminiTranscriptFolder({ mode: 'history', sessionId: appSessionId, endTime });
  client.onNotification((method, params) => {
    if (method === 'session/update') {
      folder.apply((params as AnyRecord)?.update);
    }
  });
  // A replay never runs tools; refuse anything it might ask.
  client.onRequest(async () => ({ outcome: { outcome: 'cancelled' } }));
  try {
    await initializeAcp(client);
    await client.request('session/load', { sessionId: providerSessionId, cwd, mcpServers: [] }, LOAD_TIMEOUT_MS);
    // agy sends the context use (`usage_update`) just after it answers the load
    await new Promise((resolve) => setTimeout(resolve, 300));
    folder.flush();
    const usage = folder.contextUsage;
    return { messages: folder.getHistory(), tokenUsage: usage ? { used: usage.used, total: usage.size } : null };
  } finally {
    await client.close();
  }
}

/** History and live-message adapter for Gemini (Antigravity CLI) conversations. */
export class GeminiSessionsProvider implements IProviderSessions {
  /**
   * The Gemini runtime already emits normalized rows; anything else handed here is
   * read as one ACP `session/update`.
   */
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const record = raw && typeof raw === 'object' ? raw as AnyRecord : null;
    if (!record) {
      return [];
    }
    if (typeof record.kind === 'string' && record.provider === 'gemini') {
      return [record as NormalizedMessage];
    }
    const folder = new GeminiTranscriptFolder({ mode: 'live', sessionId });
    return [...folder.apply(record.update ?? record), ...folder.flush()];
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;
    const conversation = readGeminiConversation(providerSessionId);
    const empty = { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    if (!conversation) {
      return empty;
    }

    const cacheKey = `${providerSessionId}:${sessionId}:${conversation.lastModified.getTime()}`;
    let history = historyCache.get(cacheKey);
    if (!history) {
      let replay = inflightReplays.get(cacheKey);
      if (!replay) {
        const cwd = options.projectPath || conversation.projectPath || os.homedir();
        replay = replayConversation(providerSessionId, sessionId, cwd, conversation.lastModified);
        inflightReplays.set(cacheKey, replay);
      }
      try {
        history = await replay;
      } catch (error) {
        console.warn(`[GeminiProvider] Failed to load session ${providerSessionId}:`, error instanceof Error ? error.message : error);
        return empty;
      } finally {
        inflightReplays.delete(cacheKey);
      }
      for (const key of historyCache.keys()) {
        if (key.startsWith(`${providerSessionId}:${sessionId}:`)) historyCache.delete(key);
      }
      historyCache.set(cacheKey, history);
      while (historyCache.size > HISTORY_CACHE_SIZE) {
        historyCache.delete(historyCache.keys().next().value as string);
      }
    }

    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(history.messages, normalizedLimit, normalizedOffset);
    return {
      messages: page,
      total: history.messages.length,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      ...(history.tokenUsage ? { tokenUsage: history.tokenUsage } : {}),
    };
  }
}

/**
 * The conversation's context-window use as the last replay reported it (agy's
 * `usage_update`), for the token budget of a reopened chat. Reuses the history
 * cache, so a chat just opened costs nothing extra. Used by the provider token
 * usage service.
 */
export async function readGeminiTokenUsage(appSessionId: string, providerSessionId: string, projectPath?: string): Promise<{ used: number; total: number } | null> {
  const result = await new GeminiSessionsProvider().fetchHistory(appSessionId, { providerSessionId, projectPath, limit: 0 });
  return (result.tokenUsage as { used: number; total: number } | undefined) ?? null;
}
