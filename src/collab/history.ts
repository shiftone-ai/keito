import * as Y from 'yjs';

type Step = Y.UndoManager['undoStack'][number];

function valuesAfter(item: Y.Item): Y.Item[] {
  const after: Y.Item[] = [];
  for (let next = item.right; next; next = next.right) after.push(next);
  return after;
}

function valuesLostTo(step: Step, replaced: Y.Item): Y.Item[] {
  const own = (v: Y.Item): boolean => Y.isDeleted(step.insertions, v.id);
  const after = valuesAfter(replaced);
  const holder = (replaced.parent as Y.AbstractType<unknown>)._item;
  const holderTakenOff = !!holder && Y.isDeleted(step.deletions, holder.id);
  const lost = holderTakenOff ? after : after.slice(0, after.map(own).lastIndexOf(true) + 1);
  return lost.filter((v) => v.deleted && !own(v) && !Y.isDeleted(step.deletions, v.id));
}

/** Yjs merges the deleted values next to each other into one item, the step's own with others'. */
function splitMergedValues(tr: Y.Transaction, step: Step): void {
  Y.iterateDeletedStructs(tr, step.insertions, () => {});
}

function isShown(tr: Y.Transaction, written: Y.Item | Y.GC): boolean {
  let now = written;
  while (now instanceof Y.Item && now.redone) now = Y.getItem(tr.doc.store, now.redone);
  return !now.deleted;
}

/** Yjs goes on to the step before when a step changes nothing; one with a value still shown always does. */
function endsTheSearch(tr: Y.Transaction, step: Step): boolean {
  let shown = false;
  Y.iterateDeletedStructs(tr, step.insertions, (written) => {
    shown ||= isShown(tr, written);
  });
  return shown;
}

/**
 * The undo and redo of a board. Yjs puts no value back under a key of a Y.Map where another editor's
 * value comes after it, even one that lost to the step taken back: the key would be left with none.
 * Such values are counted among the step's own, which Yjs passes over; a value that won over the
 * step's stays.
 */
export class BoardHistory extends Y.UndoManager {
  override undo(): Step | null {
    this.passOverLost(this.undoStack);
    return super.undo();
  }

  override redo(): Step | null {
    this.passOverLost(this.redoStack);
    return super.redo();
  }

  private passOverLost(steps: Step[]): void {
    this.doc.transact((tr) => {
      for (const step of [...steps].reverse()) {
        splitMergedValues(tr, step);
        const lost = Y.createDeleteSet();
        Y.iterateDeletedStructs(tr, step.deletions, (replaced) => {
          if (!(replaced instanceof Y.Item) || replaced.parentSub === null) return;
          for (const { id, length } of valuesLostTo(step, replaced)) {
            const ranges = lost.clients.get(id.client) ?? [];
            lost.clients.set(id.client, [...ranges, { clock: id.clock, len: length }]);
          }
        });
        if (lost.clients.size) step.insertions = Y.mergeDeleteSets([step.insertions, lost]);
        if (endsTheSearch(tr, step)) return;
      }
    });
  }
}
