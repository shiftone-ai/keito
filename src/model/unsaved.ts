import type { Unsaved } from '../platform/storage';
import { fingerprint } from './history';
import { allIds } from './ids';
import { mineOnto } from './mine';
import type { Doc, EdgeEnd } from './types';

/** `onto` with what was changed in `kept`. Asked for by the user, it wins over a later change of a shared device elsewhere too. */
export function broughtBack(kept: Unsaved, onto: Doc): Doc {
  const there = new Map(onto.nodes.map((n) => [n.id, 'sharedAt' in n ? (n.sharedAt ?? 0) : 0]));
  const nodes = kept.doc.nodes.map((n) => ('sharedAt' in n ? { ...n, sharedAt: Math.max(n.sharedAt ?? 0, there.get(n.id) ?? 0) } : n));
  return mineOnto(kept.base, { ...kept.doc, nodes }, onto);
}

/** Whether a line added or changed in `kept` has no place on `onto`: one of its ends is gone there. */
export function leavesOut(kept: Unsaved, onto: Doc): boolean {
  const ids = allIds(onto);
  const had = allIds(kept.doc);
  const was = new Map(kept.base.edges.map((e) => [e.id, JSON.stringify(e)]));
  const gone = ({ node, port }: EdgeEnd): boolean => !ids.has(node) || (!!port && had.has(`${node}/${port}`) && !ids.has(`${node}/${port}`));
  return kept.doc.edges.some((e) => was.get(e.id) !== JSON.stringify(e) && (gone(e.from) || gone(e.to)));
}

/** Whether `kept` was saved after all: `doc`, as the store has the board now, holds all that was changed, or its history has a state taken since that is the very one. */
export function wasSaved(kept: Unsaved, doc: Doc): boolean {
  const untimed = (d: Doc): string => fingerprint({ ...d, nodes: d.nodes.map((n) => ('sharedAt' in n ? { ...n, sharedAt: 0 } : n)) });
  const print = fingerprint(kept.doc);
  const brought = broughtBack(kept, doc);
  return (untimed(brought) === untimed(doc) && !leavesOut(kept, brought)) || (doc.revisions ?? []).some((r) => r.hash === print && !!r.at && r.at >= kept.at);
}
