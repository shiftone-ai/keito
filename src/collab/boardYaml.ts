import { parse } from 'yaml';
import { toYaml } from '../model/dsl';
import type { TextAt } from '../model/target';
import type { DeviceNode, Doc, Edge, EdgeEnd, LegendNode, Node, Port } from '../model/types';
import { CommandRefusal, type Conflict } from './commandRefusal';
import { isParticular } from './devices';
import { runsBetween, withRuns } from './order';
import { holdable } from './scope';
import { asRead, readEdited } from './yamlRead';
import { type Fields, LINE_SECTIONS, byId, idsOf, isFrame, lineRowsOf, placeOf, refuse, rowsOf, same } from './yamlRows';

/**
 * A shared board as YAML edited away from it: written with the state it was taken from (`base`), and
 * read back as the changes made to that state, put on the board as it is now. The two states and the
 * YAML are compared as the YAML shows them, so that what it cannot say is no change.
 */

/** A board's YAML, naming the state it is of. */
export const writeBoardYaml = (doc: Doc, base: string): string => `base: ${base}\n${toYaml(doc, true)}`;

function refusingUnreadable<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof CommandRefusal) throw e;
    throw new CommandRefusal('malformed', 'command.yaml', { detail: e instanceof Error ? e.message : String(e) });
  }
}

/** The state a board's YAML names as the one it was edited from. */
export function baseNamedIn(yaml: string): string {
  const root = refusingUnreadable(() => parse(yaml) as Fields | null);
  if (typeof root?.base !== 'string' || !root.base) throw new CommandRefusal('no-base', 'command.yaml.base');
  return root.base;
}

const pick = (x: object, keys: readonly string[]): unknown[] => keys.map((key) => (x as Fields)[key] ?? null);

const lineSectionOf = (e: Edge): string => (e.signal === 'flow' ? 'flows' : 'cables');
const linePlaceOf = (e: Edge): string => `${lineSectionOf(e)}.${e.id}`;

function writtenAs(type: Node['type'] | 'line', key: string): string {
  if (key === 'signal') return 'type';
  if (key === 'text') return type === 'legend' ? 'title' : type === 'device' || type === 'image' || type === 'frame' ? 'name' : key;
  if (key === 'x' || key === 'y') return type === 'frame' ? 'rect' : 'pos';
  if (key === 'w' || key === 'h') return type === 'frame' ? 'rect' : type === 'device' || type === 'legend' ? 'width' : 'size';
  return key;
}

const PLACE = ['x', 'y'];
const SIZE = ['w', 'h'];
const ENDS = ['from', 'to'] as const;
/** What is said along a line, from one end to the other: it says another thing once the line runs another way. */
const ALONG = ['route', 'labelAt', 'arrow'];
const ONE_ITEM: Record<string, readonly string[]> = {
  x: PLACE,
  y: PLACE,
  w: SIZE,
  h: SIZE,
  ...Object.fromEntries(ENDS.map((key) => [key, [...ENDS, ...ALONG]])),
  ...Object.fromEntries(ALONG.map((key) => [key, [...ENDS, key]])),
};
const APART = new Set(['id', 'type', 'ports', 'names']);
const nodeShown = (n: Node, key: string): unknown => {
  const place = PLACE.includes(key);
  if (!place && !SIZE.includes(key)) return (n as unknown as Fields)[key];
  if (n.type === 'frame') return [n.x, n.y, n.w, n.h];
  if (n.type === 'junction') return [n.x + n.w / 2, n.y + n.h / 2];
  return place ? [n.x, n.y] : writtenAs(n.type, key) === 'width' ? n.w : [n.w, n.h];
};
const TEXTS: Partial<Record<Node['type'], readonly string[]>> = { device: ['note'], image: ['caption'] };

const changedKeys = (was: object, now: object, apart: ReadonlySet<string>): string[] =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => !apart.has(key) && !same((was as Fields)[key], (now as Fields)[key]));

const ahead = (ids: readonly string[], id: string): string[] => ids.slice(0, ids.indexOf(id)).sort();

/** Whether `yaml` has a row of `base` among other rows of it than it was. */
function movedIn(base: readonly string[], yaml: readonly string[], id: string): boolean {
  const [before, after] = [base.filter((x) => yaml.includes(x)), yaml.filter((x) => base.includes(x))];
  return !same(ahead(before, id), ahead(after, id));
}

interface Three<T> {
  base: T;
  yaml: T;
  now: T;
}

/**
 * What a board's YAML makes of the board: the drawing but for the texts typed by hand of what is
 * there already, and those texts, each on its own. `joined`: the lines it adds or gives other ends
 * or another signal, each with its place in the YAML; whether the board allows them is the caller's to tell.
 * `read`: the three states it was made from, as their YAML reads, for `checkApplied`.
 */
export interface YamlEdit {
  drawing: Doc;
  texts: [TextAt, string][];
  joined: { line: Edge; at: string }[];
  read: Three<Doc>;
}

/**
 * The changes `yaml` makes to `base`, the state of the board it was edited from, put on `now`, the
 * board as it is. What it leaves as it was stays as others have made it. Throws a CommandRefusal
 * for a change a shared board does not take from YAML, or with every conflict when there is any.
 * `taken` tells an id in use on the board, drawn or not; `uuid` makes the ids of new ports.
 */
export function planYaml(yaml: string, base: Doc, now: Doc, taken: (id: string) => boolean, uuid: string): YamlEdit {
  let ports = 0;
  const newPortId = (): string => `p-${uuid}-${++ports}`;
  const root = refusingUnreadable(() => parse(yaml) as Fields);
  const was = asRead(base);
  const lineRows = lineRowsOf(root);
  const repeated = lineRows.findIndex(({ id }, i) => id && lineRows.findIndex((row) => row.id === id) !== i);
  if (repeated >= 0) {
    const cables = rowsOf(root, 'cables').length;
    const at = repeated < cables ? `cables[${repeated}]` : `flows[${repeated - cables}]`;
    throw new CommandRefusal('malformed', `command.yaml.${at}.id`, { detail: `id "${lineRows[repeated].id}" が重複しています` });
  }
  const nameless = rowsOf(root, 'devices').find(({ id, fields }) => fields.name == null && was.nodes.some((n) => n.id === id));
  if (nameless) throw new CommandRefusal('required', `command.yaml.${nameless.at}.name`);
  const newPicture = rowsOf(root, 'images').find(({ id }) => !was.nodes.some((n) => n.type === 'image' && n.id === id));
  if (newPicture) throw new CommandRefusal('unsupported', `command.yaml.${newPicture.at}.src`);
  const [edited, seen] = refusingUnreadable(() => [readEdited(root, base, was, newPortId), asRead(now)]);
  const conflicts: Conflict[] = [];
  const texts: YamlEdit['texts'] = [];

  function changes({ base: b, yaml: e, now: n }: Three<object>, at: (key: string) => string, item: (key: string) => readonly string[], shown: (doc: Doc, x: object, key: string) => unknown = (_, x, key) => (x as Fields)[key]): Fields {
    const out: Fields = {};
    const told = new Set<string>();
    for (const key of changedKeys(b, e, APART)) {
      const keys = item(key);
      if (same(pick(n, keys), pick(e, keys))) continue;
      if (same(pick(n, keys), pick(b, keys))) out[key] = (e as Fields)[key];
      else if (!told.has(at(key))) {
        told.add(at(key));
        conflicts.push({ at: at(key), kind: 'changed', base: shown(was, b, key) ?? null, yaml: shown(edited, e, key) ?? null, now: shown(seen, n, key) ?? null });
      }
    }
    return out;
  }

  function things<T extends { id: string }>(base: readonly T[], yaml: readonly T[], now: readonly T[], at: (x: T) => string, isTaken: (id: string) => boolean, change: (three: Three<T>) => void): { removed: Set<string>; added: T[] } {
    const [after, here, before] = [byId(yaml), byId(now), byId(base)];
    const removed = new Set<string>();
    for (const b of base) {
      const [e, n] = [after.get(b.id), here.get(b.id)];
      if (e && n) change({ base: b, yaml: e, now: n });
      else if (e && !same(b, e)) conflicts.push({ at: at(b), kind: 'deleted' });
      else if (n && !e) {
        if (same(b, n)) removed.add(b.id);
        else conflicts.push({ at: at(b), kind: 'changed' });
      }
    }
    const added = yaml.filter((e) => !before.has(e.id) && !same(here.get(e.id), e));
    for (const e of added) if (isTaken(e.id)) conflicts.push({ at: at(e), kind: 'taken' });
    return { removed, added };
  }

  function ordered(base: readonly string[], yaml: readonly string[], now: readonly string[], come: ReadonlySet<string>, at: string, held: readonly string[]): string[] {
    const [there, here, had] = [new Set(yaml), new Set(now), new Set(base)];
    const before = base.filter((id) => there.has(id) && here.has(id));
    const wanted = yaml.filter((id) => had.has(id) && here.has(id));
    const current = now.filter((id) => there.has(id) || !had.has(id));
    const reordered = !same(wanted, before);
    if (yaml.some((id) => had.has(id) && !here.has(id) && movedIn(base, yaml, id))) {
      conflicts.push({ at, kind: 'changed', base: base.filter((id) => there.has(id)), yaml: yaml.filter((id) => had.has(id)), now: current });
      return [...held];
    }
    if (reordered && same(current, yaml)) return [...held];
    const order = withRuns(held, runsBetween(before, yaml.filter((id) => wanted.includes(id) || (come.has(id) && !here.has(id)))), true);
    const stands = new Set([...wanted, ...come]);
    const [asked, got] = [yaml, order].map((ids) => ids.filter((id) => stands.has(id)));
    const misplaced = [...come].some((id) => !same(ahead(asked, id), ahead(got, id)));
    if ((reordered && !same(current, before)) || misplaced) conflicts.push({ at, kind: 'changed', base: before, yaml: asked, now: current });
    return order;
  }

  function arranged<T extends { id: string }>({ base, yaml, now }: Three<readonly T[]>, held: readonly T[], { removed, added }: { removed: ReadonlySet<string>; added: readonly T[] }, sections: readonly string[], sectionOf: (x: T) => string): T[] {
    const all = byId([...held, ...added]);
    const left = (list: readonly T[]): string[] => idsOf(list).filter((id) => !removed.has(id));
    const order = sections.reduce((ids, at) => {
      const [b, e, n] = [base, yaml, now].map((list) => list.filter((x) => sectionOf(x) === at));
      const before = new Set(idsOf(b));
      const come = new Set(idsOf(e).filter((id) => all.has(id) && !before.has(id)));
      return ordered(idsOf(b), idsOf(e), left(n), come, at, ids);
    }, left(held));
    return order.map((id) => all.get(id)!);
  }

  function changeDevice(three: Three<DeviceNode>, current: DeviceNode): DeviceNode {
    const { base: b, yaml: e, now: n } = three;
    const place = placeOf(e);
    const link = (['shared', 'runsOn'] as const).find((key) => !same(b[key], e[key]));
    if (link) throw new CommandRefusal('unsupported', `command.yaml.${place}.${link}`);
    const hosted = e.runsOn && (['host', 'ip'] as const).find((key) => !same(b[key], e[key]));
    if (hosted) throw new CommandRefusal('invalid', `command.yaml.${place}.${hosted}`);
    if (!e.text.trim() && b.text.trim()) throw new CommandRefusal('required', `command.yaml.${place}.name`);

    const now = byId(current.ports);
    const portPlace = (p: Port): string => `${place}.ports.${p.id}`;
    const changed = things(b.ports, e.ports, n.ports, portPlace, (id) => now.has(id), (port) => {
      const { name, ...set } = changes(port, (key) => `${portPlace(port.base)}.${writtenAs('line', key)}`, (key) => [key]);
      if (typeof name === 'string') texts.push([{ id: e.id, field: 'port', port: port.now.id }, name]);
      now.set(port.now.id, { ...now.get(port.now.id)!, ...set });
    });
    return { ...current, ports: arranged({ base: b.ports, yaml: e.ports, now: n.ports }, [...now.values()], changed, [`${place}.in`, `${place}.out`], (p) => `${place}.${p.side === 'left' ? 'in' : 'out'}`) };
  }

  function changeRows({ base: b, yaml: e, now: n }: Three<LegendNode>): void {
    const rows = changes({ base: b.names ?? {}, yaml: e.names ?? {}, now: n.names ?? {} }, (row) => `${placeOf(e)}.names.${row}`, (row) => [row]);
    for (const [row, name] of Object.entries(rows)) texts.push([{ id: e.id, field: 'row', row }, typeof name === 'string' ? name : '']);
  }

  const nodes = byId(now.nodes);
  const changedNodes = things(was.nodes, edited.nodes, seen.nodes, placeOf, taken, (three) => {
    const { base: b, yaml: e, now: n } = three;
    if (b.type !== e.type) throw new CommandRefusal('unsupported', `command.yaml.${placeOf(b)}.shape`);
    const own = ['text', ...(TEXTS[e.type] ?? [])];
    const set = changes(three, (key) => `${placeOf(b)}.${writtenAs(e.type, key)}`, (key) => ONE_ITEM[key] ?? (e.type === 'device' && isParticular(key) ? [key, 'shared', 'runsOn'] : [key]), (_, x, key) => nodeShown(x as Node, key));
    for (const key of own) if (key in set) texts.push([{ id: e.id, field: key } as TextAt, String(set[key] ?? '')]);
    let node = { ...nodes.get(e.id)!, ...Object.fromEntries(Object.entries(set).filter(([key]) => !own.includes(key))) } as Node;
    if (b.type === 'device' && e.type === 'device' && n.type === 'device') node = changeDevice({ base: b, yaml: e, now: n }, node as DeviceNode);
    if (b.type === 'legend' && e.type === 'legend' && n.type === 'legend') changeRows({ base: b, yaml: e, now: n });
    nodes.set(e.id, node);
  });
  for (const n of changedNodes.added) {
    const link = n.type === 'device' && (['shared', 'runsOn'] as const).find((key) => n[key]);
    if (link) throw new CommandRefusal('unsupported', `command.yaml.${placeOf(n)}.${link}`);
    if (n.type === 'device' && !n.text.trim()) throw new CommandRefusal('required', `command.yaml.${placeOf(n)}.name`);
  }
  const picture = edited.nodes.find((n) => !holdable(n));
  if (picture) throw new CommandRefusal('unsupported', `command.yaml.${placeOf(picture)}.src`);

  const lines = byId(now.edges);
  const joined = new Set<string>();
  const endShown = ({ node, port }: EdgeEnd): unknown => (port ? { device: node, port } : node);
  const lineShown = (_: Doc, x: object, key: string): unknown => {
    const { from, to, ...line } = x as Edge;
    const along = Object.fromEntries((ONE_ITEM[key] ?? []).filter((k) => ALONG.includes(k)).map((k) => [k, (line as Fields)[k]]));
    return key in ONE_ITEM ? { from: endShown(from), to: endShown(to), ...along } : (line as Fields)[key];
  };
  const changedLines = things(was.edges, edited.edges, seen.edges, linePlaceOf, taken, (three) => {
    const { label, note, ...set } = changes(three, (key) => `${linePlaceOf(three.base)}.${writtenAs('line', key)}`, (key) => ONE_ITEM[key] ?? [key], lineShown);
    if (typeof label === 'string') texts.push([{ id: three.yaml.id, field: 'label' }, label]);
    if (typeof note === 'string') texts.push([{ id: three.yaml.id, field: 'note' }, note]);
    if (['from', 'to', 'signal'].some((key) => key in set)) joined.add(three.yaml.id);
    lines.set(three.yaml.id, { ...lines.get(three.yaml.id)!, ...set });
  });

  const kept = now.nodes.filter((n) => !changedNodes.removed.has(n.id)).map((n) => nodes.get(n.id)!);
  const [areas, others] = [changedNodes.added.filter(isFrame), changedNodes.added.filter((n) => !isFrame(n))];
  for (const { id } of changedLines.added) joined.add(id);
  const drawing: Doc = {
    ...now,
    nodes: [...areas, ...kept, ...others],
    edges: arranged({ base: was.edges, yaml: edited.edges, now: seen.edges }, [...lines.values()], changedLines, LINE_SECTIONS, lineSectionOf),
  };

  const holds = (nodesById: Map<string, Node>, end: EdgeEnd): boolean => {
    const node = nodesById.get(end.node);
    return !!node && (end.port === undefined || (node.type === 'device' && node.ports.some((p) => p.id === end.port)));
  };
  const [drawn, here] = [byId(drawing.nodes), byId(now.nodes)];
  for (const line of drawing.edges)
    for (const side of ['from', 'to'] as const)
      if (!holds(drawn, line[side])) conflicts.push({ at: `${linePlaceOf(line)}.${side}`, kind: holds(here, line[side]) ? 'connected' : 'deleted' });

  const present = new Set([...idsOf(drawing.nodes), ...idsOf(drawing.edges)]);
  const inYaml = new Set([...idsOf(edited.nodes), ...idsOf(edited.edges)]);
  const listOrder = { ...now.listOrder };
  for (const list of changedKeys(was.listOrder ?? {}, edited.listOrder ?? {}, new Set())) {
    const [listed, asked] = [was, edited].map((doc) => doc.listOrder?.[list] ?? []);
    const gone = asked.filter((id) => !present.has(id) && inYaml.has(id));
    const [before, wanted, current] = [was, edited, now].map((doc) => (doc.listOrder?.[list] ?? []).filter((id) => present.has(id)));
    const moved = gone.some((id) => !listed.includes(id) || movedIn(listed, asked, id));
    if (!moved && (same(wanted, before) || same(wanted, current))) continue;
    if (!moved && same(current, before)) listOrder[list] = wanted;
    else conflicts.push({ at: `listOrder.${list}`, kind: 'changed', base: moved ? listed : before, yaml: moved ? asked : wanted, now: current });
  }

  if (conflicts.length) throw new CommandRefusal('conflict', 'command.yaml', { conflicts });
  const rowOf = new Map(edited.edges.map((e, i) => [e.id, { ends: e, at: lineRows[i].at }]));
  for (const line of drawing.edges.filter((e) => joined.has(e.id) && e.signal !== 'flow'))
    for (const side of ENDS) {
      const { at, ends } = rowOf.get(line.id)!;
      if (!ends[side].port && drawn.get(ends[side].node)?.type === 'device') throw new CommandRefusal('invalid', `command.yaml.${at}.${side}.port`);
    }
  return { read: { base: was, yaml: edited, now: seen }, drawing: { ...drawing, listOrder }, texts, joined: drawing.edges.filter((e) => joined.has(e.id)).map((line) => ({ line, at: rowOf.get(line.id)!.at })) };
}

const PARTS_APART = new Set(['id', 'ports', 'names']);

/**
 * Refuses an edit the board did not come out of as written: `after`, the board with it, has what the
 * YAML changed as the YAML has it, and all else as it was. A device one with others of the board
 * (`shared`) has their name and particulars, whichever row of them the YAML changed.
 */
export function checkApplied({ base, yaml, now }: Three<Doc>, after: Doc): void {
  const got = asRead(after);
  const twins = (n: Node): string[] => yaml.nodes.filter((x) => x.type === 'device' && n.type === 'device' && n.shared && x.shared === n.shared).map((x) => x.id);

  function items<T extends { id: string }>(lists: Three<readonly T[]>, come: readonly T[], at: (x: T) => string, valueOf: (x: T, key: string, three: Three<T | undefined>) => unknown, apart: ReadonlySet<string>): void {
    const [b, e, n, g] = [lists.base, lists.yaml, lists.now, come].map(byId);
    for (const x of byId([...lists.base, ...lists.yaml, ...lists.now, ...come]).values()) {
      const three = { base: b.get(x.id), yaml: e.get(x.id), now: n.get(x.id) };
      const found = g.get(x.id);
      const stays = three.yaml ? !three.base || !!three.now : !three.base && !!three.now;
      if (stays !== !!found) wrong(at(x), stays, !!found);
      if (!found) continue;
      const states = [three.base, three.yaml, three.now, found].filter((state) => state !== undefined);
      for (const key of new Set(states.flatMap((state) => Object.keys(state)))) {
        if (apart.has(key)) continue;
        const should = valueOf(x, key, three);
        const value = (found as unknown as Fields)[key];
        if (!same(should, value)) wrong(`${at(x)}.${key}`, should, value);
      }
    }
  }
  const wrong = (at: string, should: unknown, value: unknown, more = ''): never =>
    refuse('invalid', at, `${JSON.stringify(should ?? null)} になるはずの項目が、反映すると ${JSON.stringify(value ?? null)} になります${more}`);
  const merged = ({ base: b, yaml: e, now: n }: Three<object | undefined>, key: string): unknown => {
    const [was, asked, is] = [b, e, n].map((x) => (x as Fields | undefined)?.[key]);
    return !n || (e && (!b || !same(was, asked))) ? asked : is;
  };
  const nodes = (doc: Doc): Map<string, Node> => byId(doc.nodes);
  const [wasNodes, askedNodes] = [base, yaml].map(nodes);
  const askedOf = (id: string, key: string): { value: unknown } | undefined => {
    const [b, e] = [wasNodes, askedNodes].map((of) => of.get(id) as unknown as Fields | undefined);
    return b && e && !same(b[key], e[key]) ? { value: e[key] } : undefined;
  };

  items({ base: base.nodes, yaml: yaml.nodes, now: now.nodes }, got.nodes, placeOf, (x, key, three) => {
    if (x.type !== 'device' || !isParticular(key)) return merged(three, key);
    if (x.runsOn && (key === 'host' || key === 'ip')) return (byId(got.nodes).get(x.id) as unknown as Fields)[key];
    const asked = twins(x).flatMap((id) => (askedOf(id, key) ? [{ id, ...askedOf(id, key)! }] : []));
    const odd = asked.find(({ value }) => !same(value, asked[0].value));
    if (odd) refuse('invalid', `devices.${asked[0].id}.${writtenAs('device', key)}`, `devices.${asked[0].id} と devices.${odd.id} は同じ共有機材です。この項目に違う値（${JSON.stringify(asked[0].value ?? null)} と ${JSON.stringify(odd.value ?? null)}）は書けません`);
    return asked.length ? asked[0].value : merged(three, key);
  }, PARTS_APART);
  items({ base: base.edges, yaml: yaml.edges, now: now.edges }, got.edges, linePlaceOf, (_, key, three) => merged(three, key), PARTS_APART);

  const inOrder = (at: string, b: readonly string[], e: readonly string[], n: readonly string[], g: readonly string[]): void => {
    const among = (ids: readonly string[], ...others: (readonly string[])[]): string[] => ids.filter((id) => others.every((other) => other.includes(id)));
    const like = same(among(b, e), among(e, b)) ? n : e;
    if (!same(among(g, like), among(like, g))) wrong(at, among(like, g), among(g, like));
  };
  for (const [id, found] of nodes(got)) {
    const [b, e, n] = [base, yaml, now].map((doc) => nodes(doc).get(id));
    if (found.type === 'device') {
      const [bp, ep, np] = [b, e, n].map((x) => (x?.type === 'device' ? x.ports : []));
      items({ base: bp, yaml: ep, now: np }, found.ports, (p) => `devices.${id}.ports.${p.id}`, (_, key, three) => merged(three, key), new Set(['id']));
      for (const side of ['left', 'right']) {
        const [bi, ei, ni, gi] = [bp, ep, np, found.ports].map((ports) => idsOf(ports.filter((p) => p.side === side)));
        inOrder(`devices.${id}.${side === 'left' ? 'in' : 'out'}`, bi, ei, ni, gi);
      }
    }
    if (found.type === 'legend') {
      const names = [b, e, n, found].map((x): Fields => (x?.type === 'legend' ? (x.names ?? {}) : {}));
      for (const row of new Set(names.flatMap((x) => Object.keys(x)))) {
        const should = n ? merged({ base: names[0], yaml: names[1], now: names[2] }, row) : names[1][row];
        if (!same(should, names[3][row])) wrong(`legends.${id}.names.${row}`, should, names[3][row]);
      }
    }
  }
  for (const section of LINE_SECTIONS) {
    const [b, e, n, g] = [base, yaml, now, got].map((doc) => idsOf(doc.edges.filter((line) => lineSectionOf(line) === section)));
    inOrder(section, b, e, n, g);
  }
  const lists = [base, yaml, now, got].map((doc) => doc.listOrder ?? {});
  const drawn = new Set(idsOf([...got.nodes, ...got.edges]));
  for (const list of new Set(lists.flatMap((x) => Object.keys(x)))) {
    const [b, e, n, g] = lists.map((x) => (x[list] ?? []).filter((id) => drawn.has(id)));
    const should = same(b, e) ? n : e;
    if (!same(g, should)) wrong(`listOrder.${list}`, should, g);
  }
}
