import { pinComments } from './comments';
import { allIds, freshId, prefixOf } from './ids';
import { fitLegends } from './legend';
import { DEVICE_FIELDS } from './shared';
import type { Doc, Edge, EdgeEnd, Node, StickyNode } from './types';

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
    // A list with nothing in it may be left out of the board.
    const [was, here, there] = [b ?? [], m ?? [], t ?? []];
    next[k] = isItems(was) && isItems(here) && isItems(there) ? items(was, here, there) : m;
    if (next[k] === undefined) delete next[k];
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
  const order = [...first.keys()];
  const placed = new Set(order);
  const rest = [...then.keys()];
  // What only the other side has goes before what it is before there, so that one put behind the rest stays behind it.
  rest.forEach((id, i) => {
    if (placed.has(id)) return;
    const next = rest.slice(i + 1).find((x) => placed.has(x));
    order.splice(next === undefined ? order.length : order.indexOf(next), 0, id);
    placed.add(id);
  });
  return order.flatMap(settled);
}

/** `mine` with new ids for what was added to it under one that `theirs` has given to something else meanwhile: ids are numbered from what is on the board. */
function apart(base: Doc, mine: Doc, theirs: Doc): Doc {
  const taken = new Set([base, mine, theirs].flatMap((d) => [...allIds(d)]));
  const added = (b: Item[], m: Item[], t: Item[]): Set<string> => {
    const there = new Map(t.map((x) => [x.id, x]));
    return new Set(m.filter((x) => there.has(x.id) && !same(x, there.get(x.id)) && !b.some((y) => y.id === x.id)).map((x) => x.id));
  };
  const asItems = (list: Node[] | Edge[]): Item[] => list as unknown as Item[];
  const portsOf = (d: Doc, id: string): Item[] => d.nodes.flatMap((n) => (n.id === id && n.type === 'device' ? n.ports : [])) as unknown as Item[];
  const ids = new Map([...added(asItems(base.nodes), asItems(mine.nodes), asItems(theirs.nodes))].map((id) => [id, freshId(taken, prefixOf(id))]));
  const ports = new Map<string, string>();
  for (const n of mine.nodes)
    if (n.type === 'device' && !ids.has(n.id)) {
      const names = new Set([base, mine, theirs].flatMap((d) => portsOf(d, n.id).map((p) => p.id)));
      for (const id of added(portsOf(base, n.id), portsOf(mine, n.id), portsOf(theirs, n.id))) ports.set(`${n.id}/${id}`, freshId(names, prefixOf(id)));
    }
  const now = (id: string): string => ids.get(id) ?? id;
  const end = (e: EdgeEnd): EdgeEnd => ({ ...e, node: now(e.node), ...(e.port && { port: ports.get(`${e.node}/${e.port}`) ?? e.port }) });
  const nodes = mine.nodes.map((n): Node => {
    if (n.type === 'device') return { ...n, id: now(n.id), ports: n.ports.map((p) => ({ ...p, id: ports.get(`${n.id}/${p.id}`) ?? p.id })) };
    return n.type === 'sticky' && n.on ? { ...n, id: now(n.id), on: { ...n.on, seq: now(n.on.seq) } } : { ...n, id: now(n.id) };
  });
  // Two lines alike are two once what they lead to is told apart.
  const ended = mine.edges.map((e): Edge => ({ ...e, from: end(e.from), to: end(e.to) }));
  for (const id of added(asItems(base.edges), asItems(ended), asItems(theirs.edges))) ids.set(id, freshId(taken, prefixOf(id)));
  if (!ids.size && !ports.size) return mine;
  const edges = ended.map((e) => ({ ...e, id: now(e.id) }));
  const listOrder = mine.listOrder && Object.fromEntries(Object.entries(mine.listOrder).map(([k, v]) => [k, v.map(now)]));
  return { ...mine, nodes, edges, ...(listOrder && { listOrder }) };
}

/** `merged` with its comments on the messages they are about, each followed from the side its pin is of. */
function pinned(mine: Doc, theirs: Doc, merged: Doc): Doc {
  const isComment = (n: Node): n is StickyNode => n.type === 'sticky';
  const here = new Map(mine.nodes.filter(isComment).map((n) => [n.id, n]));
  const put = new Map<string, Node>();
  for (const side of [mine, theirs]) {
    const own = merged.nodes.filter(isComment).filter((n) => (here.has(n.id) && same(here.get(n.id)!.on, n.on)) === (side === mine));
    const withOwn = (d: Doc): Doc => ({ ...merged, nodes: [...d.nodes.filter((n) => !isComment(n)), ...own] });
    for (const n of pinComments(withOwn(side), withOwn(merged)).nodes) if (isComment(n)) put.set(n.id, n);
  }
  return { ...merged, nodes: merged.nodes.map((n) => put.get(n.id) ?? n) };
}

/**
 * What was `changed` here from `base`, made to `theirs` instead: the same board as changed
 * elsewhere meanwhile. A line one of whose ends (its device, or the port there) is gone is left
 * out. The history is theirs.
 */
export const mineOnto = (base: Doc, changed: Doc, theirs: Doc): Doc => mineMerged(base, changed, theirs).doc;

/** As `mineOnto`, and whether a line added or changed here was left out. */
export function mineMerged(base: Doc, changed: Doc, theirs: Doc): { doc: Doc; leftOut: boolean } {
  const mine = apart(base, changed, theirs);
  const part = (d: Doc, k: 'meta' | 'signalColors' | 'listOrder'): Fields => (d[k] ?? {}) as Fields;
  const merged = fields(base as unknown as Fields, mine as unknown as Fields, theirs as unknown as Fields) as unknown as Doc;
  const next: Doc = { ...merged, meta: fields(part(base, 'meta'), part(mine, 'meta'), part(theirs, 'meta')) as unknown as Doc['meta'], serial: theirs.serial, revisions: theirs.revisions };
  for (const k of ['signalColors', 'listOrder'] as const) {
    const entries = fields(part(base, k), part(mine, k), part(theirs, k));
    Object.assign(next, { [k]: Object.keys(entries).length ? entries : undefined });
  }
  const ids = allIds(next);
  const had = new Set([base, mine, theirs].flatMap((d) => [...allIds(d)]));
  const there = ({ node, port }: EdgeEnd): boolean => ids.has(node) && (!port || ids.has(`${node}/${port}`) || !had.has(`${node}/${port}`));
  const edges = next.edges.filter((e) => there(e.from) && there(e.to));
  const [was, left] = [new Map(base.edges.map((e) => [e.id, e])), new Set(edges.map((e) => e.id))];
  const here = new Map(mine.edges.map((e) => [e.id, e]));
  const leftOut = next.edges.some((e) => !left.has(e.id) && here.has(e.id) && !same(was.get(e.id), here.get(e.id)));
  return { doc: fitLegends(pinned(mine, theirs, { ...next, edges })), leftOut };
}
