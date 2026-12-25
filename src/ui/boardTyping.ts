import type { BoardTyping } from '../model/store';

/** Put on every field that writes to the board only when it is left: switching boards leaves it first, the others keep the focus. */
export const writtenOnLeave = { 'data-written-on-leave': '' };

/** The text typed for the board of this page, followed through its fields and the IME's conversions (see attachTyping). */
export function pageTyping(): BoardTyping {
  let conversion: { ended: Promise<void>; end: () => void } | null = null;
  const start = () => {
    if (conversion) return;
    let end = () => {};
    const ended = new Promise<void>((resolve) => { end = resolve; });
    conversion = { ended, end };
  };
  const end = () => {
    conversion?.end();
    conversion = null;
  };
  window.addEventListener('compositionstart', start, true);
  window.addEventListener('compositionend', end);
  window.addEventListener('focusout', end);
  return {
    converting: () => conversion?.ended ?? null,
    commit: () => {
      const field = document.activeElement;
      if (field instanceof HTMLElement && 'writtenOnLeave' in field.dataset) field.blur();
    },
  };
}
