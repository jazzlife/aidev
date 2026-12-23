import { useEffect } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';

const isHoldKey = (key: string) => key === ' ' || key === 'Enter';

/**
 * Used by the workbench's and the phone app's microphone buttons: spread the result on the button, and `onPress` runs
 * when it is pressed (pointer, or Space/Enter) and `onRelease` when it is let go. `onRelease` can run more than once,
 * and without a press; both must be stable.
 */
export function useHoldToTalk(onPress: () => void, onRelease: () => void) {
  // The release is never seen when the window loses focus or the button goes away while held: let go then,
  // so the microphone does not stay open.
  useEffect(() => {
    window.addEventListener('blur', onRelease);
    return () => {
      window.removeEventListener('blur', onRelease);
      onRelease();
    };
  }, [onRelease]);

  return {
    // a finger that slides while holding must not scroll the page: the browser would cancel the press
    style: { touchAction: 'none' },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      // the release counts wherever the pointer is by then
      event.currentTarget.setPointerCapture(event.pointerId);
      onPress();
    },
    onPointerUp: onRelease,
    onPointerCancel: onRelease,
    onContextMenu: (event: MouseEvent) => event.preventDefault(),
    onKeyDown: (event: KeyboardEvent) => {
      if (!isHoldKey(event.key)) return;
      event.preventDefault();
      if (!event.repeat) onPress();
    },
    onKeyUp: (event: KeyboardEvent) => { if (isHoldKey(event.key)) onRelease(); },
    onBlur: onRelease,
  };
}
