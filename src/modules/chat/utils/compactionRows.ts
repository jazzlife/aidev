import type { NormalizedMessage } from '@/shared/types';

/**
 * Used by the workbench's message projection and, through chat-core, by the mobile chat screen: the rows of a chat
 * without its compactions. Their numbers and summary are the engine's bookkeeping, and most run in the background after
 * a turn. A row stays only while one keeps the reader waiting in the middle of a turn, or when it failed; the end of the
 * compaction takes the waiting row away.
 */
export function withoutCompactions(messages: NormalizedMessage[]): NormalizedMessage[] {
  // the same array when there is nothing to leave out, so memoized readers do not re-render
  if (!messages.some((message) => message.isCompactSummary || message.compact)) return messages;
  const rows: NormalizedMessage[] = [];
  for (const message of messages) {
    if (message.isCompactSummary) continue;
    if (message.compact) {
      const waiting = rows.map((row) => row.compact?.phase).lastIndexOf('running');
      if (waiting !== -1) rows.splice(waiting, 1);
      if (message.compact.phase === 'done') continue;
    }
    rows.push(message);
  }
  return rows;
}
