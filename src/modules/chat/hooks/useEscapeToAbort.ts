import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Esc stops the running turn — but only an Esc nothing else took.
 *
 * It used to listen in the capture phase, so it ran before every other Escape
 * handler: closing a slash or mention menu, an image or link viewer, a dialog,
 * skipping a question, a rename field, or an Escape typed into the remote PC
 * screen all stopped the turn as well. 2026-12-02, PhotoSols: a command sent at
 * 02:53 was cut 35 seconds later with no message from the user, and the work
 * never started.
 *
 * Now it runs last (bubble phase on the document) and steps aside when the key
 * was already handled (defaultPrevented, or propagation stopped), when an
 * overlay is open, while an IME is composing, or when focus is in some other
 * text field.
 */
export function useEscapeToAbort(
  enabled: boolean,
  onAbort: () => void,
  composerRef: RefObject<HTMLTextAreaElement | null>,
): void {
  useEffect(() => {
    if (!enabled) {
      return;
    }

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing) {
        return;
      }
      // An open modal or menu owns the Escape (it closes itself).
      if (document.querySelector('[data-escape-layer], [aria-modal="true"]')) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      const inOtherField = target !== null
        && target !== composerRef.current
        && target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null;
      if (inOtherField) {
        return;
      }

      event.preventDefault();
      onAbort();
    };

    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('keydown', handleEscape);
    };
  }, [enabled, onAbort, composerRef]);
}
