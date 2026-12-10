import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { isGeminiSideTurnConversation } from '@/modules/providers/list/gemini/gemini-side-turn.js';
import { findAgentCliParent } from '@/modules/providers/services/agent-cli-launches.service.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeSessionName, readOptionalString } from '@/shared/utils.js';

/** The Antigravity CLI indexes every conversation in this sqlite file (bodies are protobuf under `conversations/`). */
const summariesDbPath = () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');

const FALLBACK_TITLE = 'Untitled Gemini Session';

type SummaryRow = {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
};

/** One conversation as the Gemini adapters need it: where it ran and when it last changed. */
type GeminiConversation = {
  projectPath: string | null;
  lastModified: Date;
};

/** agy writes `2026-12-06 14:41:09.573363+00:00`; the space is swapped for `T` so every JS engine parses it. */
function parseSummaryTime(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const date = new Date(value.replace(' ', 'T'));
  return Number.isNaN(date.getTime()) || date.getFullYear() < 2000 ? null : date;
}

/** The conversation's workspace: the first `file://` URI agy recorded for it. */
function readWorkspacePath(workspaceUris: string | null): string | null {
  try {
    const uris = JSON.parse(workspaceUris || '[]') as unknown[];
    const first = uris.find((uri): uri is string => typeof uri === 'string' && uri.startsWith('file://'));
    return first ? decodeURIComponent(new URL(first).pathname) : null;
  } catch {
    return null;
  }
}

function openSummaries(): Database.Database | null {
  const dbPath = summariesDbPath();
  if (!fsSync.existsSync(dbPath)) {
    return null;
  }
  try {
    return new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    console.warn('[GeminiProvider] Cannot open conversation index:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Looks one conversation up in agy's index. Used by the Gemini history reader to
 * pick the replay's working directory and to key its cache on the last change.
 */
export function readGeminiConversation(conversationId: string): GeminiConversation | null {
  const db = openSummaries();
  if (!db) {
    return null;
  }
  try {
    const row = db.prepare(`
      SELECT conversation_id, title, preview, last_modified_time, workspace_uris
      FROM conversation_summaries
      WHERE conversation_id = ?
    `).get(conversationId) as SummaryRow | undefined;
    if (!row) {
      return null;
    }
    return {
      projectPath: readWorkspacePath(row.workspace_uris),
      lastModified: parseSummaryTime(row.last_modified_time) ?? new Date(),
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Session indexer for Gemini conversations. Lists the CLI's own top-level
 * conversations: subagent conversations (a parent id) belong to their parent's
 * turn, and the Antigravity App's conversations (another `app_data_dir`) are not
 * this CLI's.
 */
export class GeminiSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'gemini' as const;

  async synchronize(since?: Date): Promise<number> {
    return this.synchronizeRows(since).processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!/^conversation_summaries\.db(-wal)?$/.test(path.basename(filePath))) {
      return null;
    }
    return this.synchronizeRows(undefined, 1).firstSessionId;
  }

  private synchronizeRows(since?: Date, limit?: number): { processed: number; firstSessionId: string | null } {
    const db = openSummaries();
    if (!db) {
      return { processed: 0, firstSessionId: null };
    }
    try {
      const rows = db.prepare(`
        SELECT conversation_id, title, preview, last_modified_time, workspace_uris
        FROM conversation_summaries
        WHERE parent_conversation_id = ''
          AND nesting_depth = 0
          AND app_data_dir IN ('antigravity-cli', '')
          AND step_count > 0
        ORDER BY last_modified_time DESC
        ${limit ? 'LIMIT ?' : ''}
      `).all(...(limit ? [limit] : [])) as SummaryRow[];

      let processed = 0;
      let firstSessionId: string | null = null;
      for (const row of rows) {
        const lastModified = parseSummaryTime(row.last_modified_time);
        if (since && lastModified && lastModified < since) {
          continue;
        }
        const indexedSessionId = this.upsertSession(row, lastModified ?? new Date());
        if (!indexedSessionId) {
          continue;
        }
        firstSessionId ??= indexedSessionId;
        processed += 1;
      }
      return { processed, firstSessionId };
    } catch (error) {
      console.warn('[GeminiProvider] Failed to synchronize sessions:', error instanceof Error ? error.message : error);
      return { processed: 0, firstSessionId: null };
    } finally {
      db.close();
    }
  }

  private upsertSession(row: SummaryRow, lastModified: Date): string | null {
    const sessionId = readOptionalString(row.conversation_id);
    const projectPath = readWorkspacePath(row.workspace_uris);
    if (!sessionId || !projectPath || isGeminiSideTurnConversation(sessionId) || sessionsDb.isProviderSessionHidden(sessionId, this.provider)) {
      return null;
    }

    // One shared index file holds every conversation, so no per-session file path is recorded.
    const conversationFile = path.join(path.dirname(summariesDbPath()), 'conversations', `${sessionId}.db`);
    const createdAt = (() => {
      try {
        const stats = fsSync.statSync(conversationFile);
        return stats.birthtimeMs > 0 ? stats.birthtime : lastModified;
      } catch {
        return lastModified;
      }
    })();
    // an agent of a chat ran `agy` itself: that chat's sub-conversation, never a pending new chat's
    const parentSessionId = findAgentCliParent(this.provider, projectPath, createdAt.toISOString(), lastModified.toISOString());

    // The index can be written before the runtime reports the new id back over the
    // websocket; bind it to the fresh app row first so no duplicate sidebar entry appears.
    const pendingAppSession = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId)
      ?? (parentSessionId ? null : sessionsDb.findLatestPendingAppSession(this.provider, projectPath));
    if (pendingAppSession && !pendingAppSession.provider_session_id) {
      sessionsDb.assignProviderSessionId(pendingAppSession.session_id, sessionId);
    }

    const existingSession = sessionsDb.getSessionByProviderSessionId(sessionId) ?? sessionsDb.getSessionById(sessionId);
    const existingName = existingSession?.custom_name;
    const nextName = existingName && existingName !== FALLBACK_TITLE
      ? existingName
      : readOptionalString(row.title) ?? readOptionalString(row.preview);

    return sessionsDb.createSession(
      sessionId,
      this.provider,
      projectPath,
      normalizeSessionName(nextName, FALLBACK_TITLE),
      createdAt.toISOString(),
      lastModified.toISOString(),
      null,
      parentSessionId,
    );
  }
}
