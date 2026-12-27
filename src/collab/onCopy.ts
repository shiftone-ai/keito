import * as Y from 'yjs';

/** Make an edit on a copy of the project, in one transaction: what `write` returns, and the edit as an update of the project, which is left as it is. */
export function onCopy<T>(ydoc: Y.Doc, write: (copy: Y.Doc) => T): { result: T; update: Uint8Array } {
  const copy = new Y.Doc();
  try {
    let update = Y.encodeStateAsUpdate(copy);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
    copy.on('update', (edit: Uint8Array) => (update = edit));
    const result = copy.transact(() => write(copy));
    return { result, update };
  } finally {
    copy.destroy();
  }
}
