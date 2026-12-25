import * as Y from 'yjs';
import { sharedName } from '../../src/collab/pictureRef';

/**
 * The names of the pictures `held` refers to (`shared:<name>`, see src/collab/pictureRef.ts) anywhere
 * in it. Read without the form of a project or a drawing (see src/collab/model.ts), so that a
 * reference kept somewhere new counts.
 */
export function picturesIn(...held: unknown[]): Set<string> {
  const used = new Set<string>();
  // Not by recursion: an editor may nest what a project holds as deep as it likes.
  const left = held;
  while (left.length) {
    const value = left.pop();
    if (typeof value === 'string') {
      const name = sharedName(value);
      if (name) used.add(name);
    } else if (value instanceof Y.Map || value instanceof Y.Array || Array.isArray(value)) {
      value.forEach((inner: unknown) => left.push(inner));
    } else if (value && typeof value === 'object' && !(value instanceof Y.AbstractType) && !ArrayBuffer.isView(value)) {
      for (const inner of Object.values(value)) left.push(inner);
    }
  }
  return used;
}

/** The names of the pictures a project's Yjs state refers to: on a board, a deleted one that can be restored included. */
export function usedPictures(state: Uint8Array): Set<string> {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, state);
    return picturesIn(...[...ydoc.share.keys()].map((key) => ydoc.getMap(key)));
  } finally {
    ydoc.destroy();
  }
}
