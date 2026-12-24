import * as Y from 'yjs';
import { type TextDelta, changedPart, rebase } from '../model/delta';
import type { HeldTexts, TextAt } from '../model/target';
import { textAt, textPlace } from './typing';

function holdText(text: Y.Text, find: () => Y.Text | null) {
  const was = text.toString();
  let last = was;
  const heard: TextDelta[] = [];
  const hear = (event: Y.YTextEvent): void => {
    heard.push(event.delta as TextDelta);
    last = text.toString();
  };
  text.observe(hear);
  return {
    was,
    find,
    rebasedOnto(now: Y.Text, delta: TextDelta): TextDelta {
      const since = now === text ? heard : [...heard, changedPart(last, now.toString())];
      return since.reduce((change, other) => rebase(other, change, true), delta);
    },
    release: () => text.unobserve(hear),
  };
}

export function holdBoardTexts(ydoc: Y.Doc, board: string, ats: readonly TextAt[], write: (make: () => void) => void): HeldTexts {
  const texts = ats.flatMap((at) => {
    const find = (): Y.Text | null => textAt(textPlace(ydoc, board, at));
    const text = find();
    return text ? [holdText(text, find)] : [];
  });
  return {
    change(by) {
      write(() => {
        const changed = new Set<Y.Text>();
        for (const held of texts) {
          const now = held.find();
          if (!now || changed.has(now)) continue;
          changed.add(now);
          now.applyDelta(held.rebasedOnto(now, by(held.was)) as never[]);
        }
      });
    },
    release: () => texts.forEach((held) => held.release()),
  };
}
