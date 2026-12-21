import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { test } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';

// A plan holding a Windows path with `\\[` reads as math, so its chat crashed the second time it was opened.
test('a message with math renders again after KaTeX has loaded', async () => {
  const first = render(<Markdown>{'Area: $$x^2$$'}</Markdown>);
  await waitFor(() => assert.ok(first.container.querySelector('.katex')));
  first.unmount();

  const second = render(<Markdown>{'Area: $$x^2$$'}</Markdown>);
  assert.ok(second.container.querySelector('.katex'));
});
