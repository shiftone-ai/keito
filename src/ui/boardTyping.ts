import type { BoardTyping } from '../model/store';

/** The text typed on the board of this page, followed through its fields and the IME's conversions (see attachTyping). */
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
      if (field instanceof HTMLElement && field.matches('.text-editor')) field.blur();
    },
  };
}
