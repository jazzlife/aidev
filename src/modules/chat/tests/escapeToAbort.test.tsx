import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { useEscapeToAbort } from '@/modules/chat/hooks/useEscapeToAbort';

/**
 * 2026-12-02, PhotoSols: a command was stopped 35 seconds after it was sent,
 * with no message from the user. The global Esc listener ran in the capture
 * phase, ahead of every other Escape handler, so an Esc meant for a menu, a
 * viewer, a dialog or the remote PC screen stopped the running turn too.
 */

const composer = document.createElement('textarea');
const composerRef = { current: composer };

afterEach(() => {
  document.body.innerHTML = '';
});

function setup() {
  document.body.append(composer);
  const onAbort = vi.fn();
  const hook = renderHook(({ enabled }) => useEscapeToAbort(enabled, onAbort, composerRef), {
    initialProps: { enabled: true },
  });
  return { onAbort, hook };
}

const escape = (target: EventTarget) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

test('Esc in the composer or on the page stops the run', () => {
  const { onAbort } = setup();
  escape(composer);
  escape(document.body);
  assert.equal(onAbort.mock.calls.length, 2);
});

test('an Esc another handler already took leaves the run alone', () => {
  const { onAbort } = setup();
  composer.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
  escape(composer);
  assert.equal(onAbort.mock.calls.length, 0);
});

test('an Esc a viewer stopped in the capture phase leaves the run alone', () => {
  const { onAbort } = setup();
  const stop = (event: Event) => event.stopPropagation();
  document.addEventListener('keydown', stop, true);
  escape(document.body);
  document.removeEventListener('keydown', stop, true);
  assert.equal(onAbort.mock.calls.length, 0);
});

test('an open dialog or menu owns the Esc', () => {
  const { onAbort } = setup();
  const layer = document.createElement('div');
  layer.setAttribute('aria-modal', 'true');
  document.body.append(layer);
  escape(document.body);
  layer.removeAttribute('aria-modal');
  layer.setAttribute('data-escape-layer', '');
  escape(document.body);
  assert.equal(onAbort.mock.calls.length, 0);
});

test('an Esc in another text field, or while an IME composes, leaves the run alone', () => {
  const { onAbort } = setup();
  const rename = document.createElement('input');
  document.body.append(rename);
  escape(rename);
  composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }));
  assert.equal(onAbort.mock.calls.length, 0);
});

test('nothing listens while no run can be stopped', () => {
  const { onAbort, hook } = setup();
  hook.rerender({ enabled: false });
  escape(composer);
  assert.equal(onAbort.mock.calls.length, 0);
});
