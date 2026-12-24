import type { Unsaved } from '../platform/storage';
import { fingerprint } from './history';
import { mineMerged } from './mine';
import type { Doc } from './types';

/** `onto` with what was changed in `kept`. Asked for by the user, it wins over a later change of a shared device elsewhere too. `leftOut`: a line of it has nowhere to go. */
export function broughtBack(kept: Unsaved, onto: Doc): { doc: Doc; leftOut: boolean } {
  const there = new Map(onto.nodes.map((n) => [n.id, 'sharedAt' in n ? (n.sharedAt ?? 0) : 0]));
  const nodes = kept.doc.nodes.map((n) => ('sharedAt' in n ? { ...n, sharedAt: Math.max(n.sharedAt ?? 0, there.get(n.id) ?? 0) } : n));
  return mineMerged(kept.base, { ...kept.doc, nodes }, onto);
}

/** Whether `kept` was saved after all: `doc`, as the store has the board now, holds all that was changed, or its history has a state taken since that is the very one. */
export function wasSaved(kept: Unsaved, doc: Doc): boolean {
  const untimed = (d: Doc): string => fingerprint({ ...d, nodes: d.nodes.map((n) => ('sharedAt' in n ? { ...n, sharedAt: 0 } : n)) });
  const print = fingerprint(kept.doc);
  const brought = broughtBack(kept, doc);
  return (untimed(brought.doc) === untimed(doc) && !brought.leftOut) || (doc.revisions ?? []).some((r) => r.hash === print && !!r.at && r.at >= kept.at);
}
