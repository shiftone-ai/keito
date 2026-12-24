import { fitLegends } from './legend';
import { DEVICE_FIELDS } from './shared';
import type { Doc } from './types';

type Fields = Record<string, unknown>;
type Item = Fields & { id: string };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isItems = (v: unknown): v is Item[] => Array.isArray(v) && v.every((x) => typeof x === 'object' && x !== null && 'id' in x);

/** Of a shared device changed on both sides, the newest value stays: theirs, if that is the later. */
function theirsStays(k: string, base: Fields, mine: Fields, theirs: Fields): boolean {
  if (!mine.shared || mine.shared !== theirs.shared || Number(theirs.sharedAt ?? 0) <= Number(mine.sharedAt ?? 0)) return false;
  return k === 'sharedAt' || ((DEVICE_FIELDS as readonly string[]).includes(k) && !same(base[k], theirs[k]));
}

/** `theirs` with the fields changed from `base` to `mine`. Where both changed one, its items are taken one by one (ports, say), else it is `mine`. */
function fields(base: Fields, mine: Fields, theirs: Fields): Fields {
  const next = { ...theirs };
  for (const k of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    const [b, m, t] = [base[k], mine[k], theirs[k]];
    if (same(b, m) || theirsStays(k, base, mine, theirs)) continue;
    if (m === undefined) delete next[k];
    else next[k] = isItems(b) && isItems(m) && isItems(t) ? items(b, m, t) : m;
  }
  return next;
}

/** `theirs` with the items added, changed, deleted and put in another order from `base` to `mine`. */
function items(base: Item[], mine: Item[], theirs: Item[]): Item[] {
  const was = new Map(base.map((x) => [x.id, x]));
  const here = new Map(mine.map((x) => [x.id, x]));
  const there = new Map(theirs.map((x) => [x.id, x]));
  const settled = (id: string): Item[] => {
    const [b, m, t] = [was.get(id), here.get(id), there.get(id)];
    if (b && m && t) return [fields(b, m, t) as Item];
    if (!m) return b || !t ? [] : [t];
    // Deleted there: it stays so unless it was changed here.
    return t || !same(b, m) ? [m] : [];
  };
  const kept = base.filter((x) => here.has(x.id)).map((x) => x.id);
  const reordered = !same(kept, mine.filter((x) => was.has(x.id)).map((x) => x.id));
  const [first, then] = reordered ? [here, there] : [there, here];
  return [...new Set([...first.keys(), ...then.keys()])].flatMap(settled);
}

/**
 * What was changed here from `base` to `mine`, made to `theirs` instead: the same board as changed
 * elsewhere meanwhile. A line one of whose ends is gone is left out. The history is theirs.
 */
export function mineOnto(base: Doc, mine: Doc, theirs: Doc): Doc {
  const part = (d: Doc, k: 'meta' | 'signalColors' | 'listOrder'): Fields => (d[k] ?? {}) as Fields;
  const merged = fields(base as unknown as Fields, mine as unknown as Fields, theirs as unknown as Fields) as unknown as Doc;
  const next: Doc = { ...merged, meta: fields(part(base, 'meta'), part(mine, 'meta'), part(theirs, 'meta')) as unknown as Doc['meta'], serial: theirs.serial, revisions: theirs.revisions };
  for (const k of ['signalColors', 'listOrder'] as const) if (next[k] && theirs[k]) Object.assign(next, { [k]: fields(part(base, k), part(mine, k), part(theirs, k)) });
  const ids = new Set(next.nodes.map((n) => n.id));
  return fitLegends({ ...next, edges: next.edges.filter((e) => ids.has(e.from.node) && ids.has(e.to.node)) });
}
