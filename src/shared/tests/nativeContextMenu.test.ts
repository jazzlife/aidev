import { afterEach, expect, test } from 'vitest';

import { blockNativeContextMenu } from '@/shared/nativeContextMenu';

blockNativeContextMenu('input');

/** Whether the browser's menu would open there. */
const opens = (id: string) => document.getElementById(id)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));

afterEach(() => { window.getSelection()?.removeAllRanges(); });

test('the browser menu opens only in text fields and over the selected text itself', () => {
  document.body.innerHTML = '<ul><li id="row">project</li></ul><p id="message">hello</p><input id="field">';
  expect([opens('row'), opens('message'), opens('field')]).toEqual([false, false, true]);
  // chat text left selected does not open it on the project list
  window.getSelection()!.selectAllChildren(document.getElementById('message')!);
  expect([opens('row'), opens('message'), opens('field')]).toEqual([false, true, true]);
});
