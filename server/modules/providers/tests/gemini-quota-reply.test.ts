import assert from 'node:assert/strict';
import test from 'node:test';

import { parseGeminiQuotaReply } from '@/modules/providers/list/gemini/gemini-runtime.provider.js';

// 2026-12-07: agy answered a None-project turn with its quota notice; the run ended as a success and nothing was held.
test('parseGeminiQuotaReply: the quota notice sent as the answer is a usage limit with its reset', () => {
  const now = 1_000_000;
  assert.deepEqual(
    parseGeminiQuotaReply('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h7m57s.\n', now),
    { type: 'unknown', resetsAt: now + ((2 * 60 + 7) * 60 + 57) * 1000 },
  );
  assert.deepEqual(parseGeminiQuotaReply('Individual quota reached. Please upgrade your subscription.', now), { type: 'unknown', resetsAt: null });
});

test('parseGeminiQuotaReply: an answer that only talks about quotas is not one', () => {
  assert.equal(parseGeminiQuotaReply('아직 한도가 남아 있습니다. quota reached 상태가 아닙니다.'), null);
  assert.equal(parseGeminiQuotaReply('지난번엔 "⚠ Individual quota reached." 라는 안내가 나왔지만 지금은 괜찮습니다.'), null);
  assert.equal(parseGeminiQuotaReply('⚠ Individual quota reached. Resets in 1h.\n\n그래도 작업을 계속했습니다.'), null);
  assert.equal(parseGeminiQuotaReply(''), null);
});
