import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { boardList } from '../../src/collab/boards';
import { boardDoc, observeBoards } from '../../src/collab/model';
import { SETTLE_MS, entryFor, fingerprint, thin } from '../../src/model/history';
import type { Doc, Revision } from '../../src/model/types';
import type { CollabStore } from './store';

/**
 * The history of the shared projects' boards, taken by the server alone, by the rules of a board of
 * one machine (src/model/history.ts): a board goes into its history once its editing, whoever's, has
 * paused for `settleMs`; the state its project was opened in goes first, at the first edit, unless
 * the history ends with it; unnamed states thin out as they age. A state already last in the history
 * is not kept twice. `kept` is told of each change of a board's history.
 */
export function revisionKeeper(store: CollabStore, kept: (project: string, board: string) => void, settleMs = SETTLE_MS) {
  const settling = new Map<string, ReturnType<typeof setTimeout>>();
  const keyOf = (project: string, board: string): string => JSON.stringify([project, board]);

  function storedBoard(project: string, board: string): Doc | null {
    const ydoc = new Y.Doc();
    try {
      const state = store.load(project);
      if (state) Y.applyUpdate(ydoc, state);
      return boardDoc(ydoc, board);
    } finally {
      ydoc.destroy();
    }
  }

  function keep<R extends string>(project: string, doc: Doc, name: string | undefined, refusal: () => R | null): Revision | 'deleted' | R {
    const list = store.revisions(project, doc.id);
    const last = list.at(-1);
    const same = last?.hash === fingerprint(doc) ? last : null;
    if (same && (!name || same.name === name)) return refusal() ?? same;
    let entry: Revision;
    let outcome;
    if (same && !same.name) {
      entry = { ...same, name };
      outcome = store.nameRevision(project, same.id, name!, refusal);
    } else {
      entry = entryFor(doc, last ? store.revision(project, doc.id, last.id) : null, randomUUID(), { source: 'auto', ...(name ? { name } : {}) });
      outcome = store.addRevision(project, doc.id, { entry, drawing: doc, drop: thin([...list, entry]).drop }, refusal);
    }
    if (outcome !== 'stored') return outcome;
    kept(project, doc.id);
    return entry;
  }

  function keepQuietly(project: string, read: () => Doc | null): boolean {
    try {
      const doc = read();
      if (doc) keep(project, doc, undefined, () => null);
      return true;
    } catch (e) {
      console.error(`[keito-collab] ${project}: history not kept: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  function settleLater(project: string, board: string): void {
    const key = keyOf(project, board);
    clearTimeout(settling.get(key));
    settling.set(
      key,
      setTimeout(() => {
        settling.delete(key);
        if (!keepQuietly(project, () => storedBoard(project, board))) settleLater(project, board);
      }, settleMs),
    );
  }

  return {
    /** Follow the edits of a project just opened, until its document is destroyed. */
    follow(project: string, document: Y.Doc): void {
      const openedIn = new Map<string, Doc>();
      for (const { id } of boardList(document)) {
        const doc = settling.has(keyOf(project, id)) ? null : boardDoc(document, id);
        if (doc && store.revisions(project, id).at(-1)?.hash !== fingerprint(doc)) openedIn.set(id, doc);
      }
      observeBoards(document, (boards) => {
        for (const board of boards) {
          const base = openedIn.get(board);
          openedIn.delete(board);
          if (base) queueMicrotask(() => keepQuietly(project, () => base));
          settleLater(project, board);
        }
      });
    },

    /** Keep a board as it is stored now under a name, for good; `refusal` as for CollabStore.commit. */
    name<R extends string>(project: string, board: string, name: string, refusal: () => R | null): Revision | 'missing' | 'deleted' | R {
      const doc = storedBoard(project, board);
      return doc ? keep(project, doc, name, refusal) : 'missing';
    },

    stop(): void {
      settling.forEach((timer) => clearTimeout(timer));
      settling.clear();
    },
  };
}

export type RevisionKeeper = ReturnType<typeof revisionKeeper>;
