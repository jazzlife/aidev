import { describe, expect, it } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import type { NormalizedMessage } from '@/shared/types';

const row = (fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: fields.id || Math.random().toString(36).slice(2),
  sessionId: 's1',
  timestamp: '2026-01-01T00:00:00.000Z',
  provider: 'claude',
  kind: 'text',
  role: 'assistant',
  ...fields,
} as NormalizedMessage);

const running = () => row({ content: 'Compacting conversation…', compact: { phase: 'running' } });
const boundary = () => row({
  content: 'Compacted · auto · 335k → 10k tokens · 2m 22s',
  compact: { phase: 'done', trigger: 'auto', preTokens: 335_000, postTokens: 10_000 },
});
const summary = () => row({ content: 'The summary body', isCompactSummary: true });
const said = (messages: NormalizedMessage[]) => normalizedToChatMessages(messages).map((message) => message.content);

describe('compaction rows', () => {
  it('leaves a finished compaction out, as history and the live stream order its rows', () => {
    const before = row({ role: 'user', content: 'before' });
    const after = row({ content: 'after' });

    expect(said([before, boundary(), summary(), after])).toEqual(['before', 'after']);
    expect(said([before, running(), summary(), boundary(), after])).toEqual(['before', 'after']);
  });

  it('says that one is running while the reader waits, and takes that away when it ends', () => {
    expect(normalizedToChatMessages([running()])).toMatchObject([{ compact: { phase: 'running' } }]);
    expect(said([running(), row({ content: 'in between' }), boundary()])).toEqual(['in between']);
  });

  it('says that one failed, in place of the running row', () => {
    const failed = row({
      content: 'Compaction failed: context still too large',
      compact: { phase: 'failed', error: 'context still too large' },
    });

    expect(said([running(), failed])).toEqual(['Compaction failed: context still too large']);
  });

  it('leaves a message that merely mentions the word alone', () => {
    expect(said([row({ content: 'Compacted the log file for you' }), boundary()])).toEqual(['Compacted the log file for you']);
  });
});
