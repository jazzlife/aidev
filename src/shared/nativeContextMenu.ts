/**
 * Called once by each app's main.tsx. The browser's own context menu (right click, long press) never opens; app menus
 * take its place. It stays where text is the point — inside `textAreas` (a selector) and over the text selected with a
 * mouse, so "copy" is there. A selection somewhere else on the screen does not bring it back.
 */
export const blockNativeContextMenu = (textAreas: string) => {
  document.addEventListener('contextmenu', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const selection = window.getSelection();
    const overSelection = target && selection?.toString() && selection.getRangeAt(0).intersectsNode(target);
    if (!target?.closest(textAreas) && !overSelection) event.preventDefault();
  });
};
