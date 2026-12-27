import { parse } from 'yaml';
import { fromYaml, refOf, toYaml } from '../model/dsl';
import { shareIds } from '../model/ids';
import { isSignal } from '../model/signals';
import type { TextAt } from '../model/target';
import type { DeviceNode, Doc, Edge, EdgeEnd, LegendNode, Node, Port } from '../model/types';
import { CommandRefusal, type Conflict } from './commandRefusal';
import { isParticular } from './devices';
import { runsBetween, withRuns } from './order';
import { holdable } from './scope';

/**
 * A shared board as YAML edited away from it: written with the state it was taken from (`base`), and
 * read back as the changes made to that state, put on the board as it is now. The two states and the
 * YAML are compared as the YAML shows them, so that what it cannot say is no change.
 */

type Fields = Record<string, unknown>;

const portsWritten = (d: DeviceNode): Port[] => [...d.ports.filter((p) => p.side === 'left'), ...d.ports.filter((p) => p.side === 'right')];
const asWritten = (doc: Doc): Doc => ({ ...doc, nodes: doc.nodes.map((n) => (n.type === 'device' ? { ...n, ports: portsWritten(n) } : n)) });

/** A board's YAML, naming the state it is of. */
export const writeBoardYaml = (doc: Doc, base: string): string => `base: ${base}\n${toYaml(asWritten(doc))}`;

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

function withPortIds(doc: Doc, idsOf: (d: DeviceNode) => string[]): Doc {
  const ids = new Map<string, Map<string, string>>();
  const nodes = doc.nodes.map((n) => {
    if (n.type !== 'device') return n;
    const own = idsOf(n);
    ids.set(n.id, new Map(n.ports.map((p, i) => [p.id, own[i]])));
    return { ...n, ports: n.ports.map((p, i) => ({ ...p, id: own[i] })) };
  });
  const endOf = (end: EdgeEnd): EdgeEnd => (end.port === undefined ? end : { ...end, port: ids.get(end.node)?.get(end.port) ?? end.port });
  return { ...doc, nodes, edges: doc.edges.map((e) => ({ ...e, from: endOf(e.from), to: endOf(e.to) })) };
}

function withSignalsDefined(doc: Doc): Doc {
  const used = [...doc.edges.map((e) => e.signal), ...doc.nodes.flatMap((n) => (n.type === 'device' ? n.ports.map((p) => p.signal) : []))];
  const signals = [...new Set(used)].filter((id) => !isSignal(id)).map((id) => ({ id, label: id, prefix: id, color: '#475569' }));
  return signals.length ? { ...doc, signals } : doc;
}

/** A board as its YAML reads, with the ids it has; a port reading adds, for a cable that names none, is `+<id>`. */
function asRead(doc: Doc): Doc {
  const written = asWritten(doc);
  const ports = new Map(written.nodes.map((n) => [n.id, n.type === 'device' ? n.ports : []]));
  return withPortIds(fromYaml(toYaml(written), withSignalsDefined(doc), false, true), (d) => d.ports.map((p, i) => ports.get(d.id)?.[i]?.id ?? `+${p.id}`));
}

/**
 * Which thing of `was` each thing of `now` is, for things the YAML gives no id: those of one key, by
 * the first of `keys` that tells. What more than one could be is `unclear`'s to refuse; where it
 * returns, as many as there are pair in the order listed, or none do.
 */
function paired<T>(was: readonly T[], now: readonly T[], keys: readonly { of: (x: T) => string; unclear: (x: T, before: number, after: number) => 'inOrder' | 'none' }[], out = new Map<T, T>()): Map<T, T> {
  const left = new Set(was.filter((x) => ![...out.values()].includes(x)));
  for (const { of, unclear } of keys)
    for (const key of new Set(now.map(of))) {
      const before = [...left].filter((x) => of(x) === key);
      const after = now.filter((x) => !out.has(x) && of(x) === key);
      if (!before.length || !after.length) continue;
      if ((before.length > 1 || after.length > 1) && unclear(after[0], before.length, after.length) === 'none') continue;
      after.slice(0, before.length).forEach((x, i) => {
        out.set(x, before[i]);
        left.delete(before[i]);
      });
    }
  return out;
}

/** The ids of the ports a device's YAML lists: a list as long as it was, with nothing in it moved, has each port where it was. */
function portIdsOf(was: readonly Port[], now: readonly Port[], place: string): Map<Port, string> {
  const kindOf = (p: Port): string => JSON.stringify([p.name, p.signal]);
  const had = new Set(was.map(kindOf));
  const inPlace = new Map<Port, Port>();
  for (const side of ['left', 'right']) {
    const [before, after] = [was, now].map((ports) => ports.filter((p) => p.side === side));
    const stayed = (p: Port, i: number): boolean => kindOf(p) === kindOf(before[i]) || (!had.has(kindOf(p)) && (p.name === before[i].name || p.signal === before[i].signal));
    if (before.length === after.length && after.every(stayed)) after.forEach((p, i) => inPlace.set(p, before[i]));
  }
  const refuse = (p: Port): never => {
    throw new CommandRefusal('invalid', `command.yaml.${place}.ports.${p.name}`, { detail: `"${p.name}" という名前のポートが複数あり、どれを変えたのかを判別できません。keito shared edit か画面で変えてください` });
  };
  const pairs = paired(was, now, [
    { of: (p) => JSON.stringify([p.side, p.name, p.signal]), unclear: (p, before, after) => (after < before ? refuse(p) : 'inOrder') },
    { of: (p) => JSON.stringify([p.side, p.name]), unclear: refuse },
    { of: (p) => p.name, unclear: refuse },
    { of: (p) => JSON.stringify([p.side, p.signal]), unclear: () => 'none' },
  ], inPlace);
  return new Map([...pairs].map(([p, before]) => [p, before.id]));
}

const isFrame = (n: Node) => n.type === 'frame';
const rectOf = ({ x, y, w, h }: Node): string => JSON.stringify([x, y, w, h]);

function withAreaIds(doc: Doc, base: Doc): Doc {
  const [before, areas] = [base, doc].map((d) => d.nodes.filter(isFrame));
  const refuse = (area: Node): never => {
    throw new CommandRefusal('invalid', `command.yaml.${placeOf(area)}`, { detail: `エリア枠 "${area.text}" が、取り出した時点のどのエリア枠なのかを判別できません。1 つずつ変えて反映してください` });
  };
  const pairs = paired(before, areas, [
    { of: (n) => JSON.stringify([n.text, rectOf(n)]), unclear: (n, was, now) => (was === now ? 'inOrder' : refuse(n)) },
    { of: (n) => n.text, unclear: refuse },
    { of: rectOf, unclear: refuse },
  ]);
  const known = new Set(idsOf(before));
  const unused = idsOf(areas).filter((id) => !known.has(id));
  return { ...doc, nodes: doc.nodes.map((n) => (isFrame(n) ? { ...n, id: pairs.get(n)?.id ?? unused.shift()! } : n)) };
}

function readEdited(yaml: string, root: Fields, base: Doc, was: Doc, newId: () => string): Doc {
  const unshare = shareIds(base.id);
  try {
    const devices = byId(was.nodes);
    const unmatched = fromYaml(yaml, withSignalsDefined(base), false, true);
    const rows = byId(rowsOf(root, 'devices'));
    const read = withPortIds(unmatched, (d) => {
      const before = devices.get(d.id);
      const had = before?.type === 'device' ? before.ports : [];
      const isAdded = (p: Port): boolean => p.id.startsWith('+');
      const { in: ins, out: outs } = rows.get(d.id)?.fields ?? {};
      const listed = [ins, outs].reduce((n: number, ports) => n + (Array.isArray(ports) ? ports.length : 0), 0);
      const ids = new Map([
        ...portIdsOf(had.filter((p) => !isAdded(p)), d.ports.slice(0, listed), `devices.${d.id}`),
        ...portIdsOf(had.filter(isAdded), d.ports.slice(listed), `devices.${d.id}`),
      ]);
      return d.ports.map((p) => ids.get(p) ?? newId());
    });
    return withAreaIds(read, was);
  } finally {
    unshare();
  }
}

interface Row {
  id: string;
  at: string;
  fields: Fields;
}

const rowsOf = (root: Fields, section: string): Row[] =>
  ((root[section] ?? []) as Fields[]).map((fields, i) => {
    const id = String(fields.id ?? '').trim();
    return { id: id.replace(/\./g, '_'), at: id ? `${section}.${id}` : `${section}[${i}]`, fields };
  });

const LINE_SECTIONS = ['cables', 'flows'];
const lineRowsOf = (root: Fields): Row[] => LINE_SECTIONS.flatMap((section) => rowsOf(root, section));

/** The device and the port an end of a line is written with (`pc.LAN`). */
function endWritten(ref: unknown): { node: string; port: string } {
  const [node, ...port] = String(ref ?? '').normalize('NFKC').trim().split('.');
  return { node, port: port.join('.').trim() };
}

const refKey = (ref: unknown): string => {
  const { node, port } = endWritten(ref);
  return JSON.stringify([node, port.toLowerCase()]);
};

/** An end of a line that names a port as the YAML was taken, which is not the port that name gives now: whichever of the two is meant, it cannot tell. */
function staleEnd(root: Fields, edited: Doc, was: Doc): { at: string; ref: string } | undefined {
  const had = new Map(was.nodes.flatMap((n) => (n.type === 'device' ? n.ports.map((p): [string, string] => [refKey(refOf(was, { node: n.id, port: p.id })), p.id]) : [])));
  return lineRowsOf(root).flatMap(({ at, fields }, i) => {
    const { from, to } = edited.edges[i];
    return (['from', 'to'] as const).flatMap((side) => {
      const port = had.get(refKey(fields[side]));
      const { node } = endWritten(fields[side]);
      return port === undefined || [from, to].some((end) => end.node === node && end.port === port) ? [] : [{ at: `${at}.${side}`, ref: String(fields[side]) }];
    });
  })[0];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const byId = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map((x) => [x.id, x]));
const idsOf = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);
const pick = (x: object, keys: readonly string[]): unknown[] => keys.map((key) => (x as Fields)[key] ?? null);

const SECTION: Record<Node['type'], string> = { device: 'devices', shape: 'shapes', sticky: 'shapes', text: 'shapes', junction: 'junctions', legend: 'legends', sequence: 'sequences', image: 'images', frame: 'areas' };
const placeOf = (n: Node): string => `${SECTION[n.type]}.${isFrame(n) ? n.text : n.id}`;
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
const ENDS = ['from', 'to'];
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
const SETTINGS_APART = new Set(['id', 'version', 'revisions', 'meta', 'nodes', 'edges', 'listOrder']);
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

interface Three<T> {
  base: T;
  yaml: T;
  now: T;
}

/**
 * What a board's YAML makes of the board: the drawing but for the texts typed by hand of what is
 * there already, and those texts, each on its own. `joined`: the lines it adds or gives other ends
 * or another signal, each with its place in the YAML; whether the board allows them is the caller's to tell.
 */
export interface YamlEdit {
  drawing: Doc;
  texts: [TextAt, string][];
  joined: { line: Edge; at: string }[];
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
  const [was, edited, seen] = refusingUnreadable(() => {
    const read = asRead(base);
    return [read, readEdited(yaml, root, base, read, newPortId), asRead(now)];
  });
  const lineRows = lineRowsOf(root);
  const repeated = lineRows.findIndex(({ id }, i) => id && lineRows.findIndex((row) => row.id === id) !== i);
  if (repeated >= 0) {
    const cables = rowsOf(root, 'cables').length;
    const at = repeated < cables ? `cables[${repeated}]` : `flows[${repeated - cables}]`;
    throw new CommandRefusal('malformed', `command.yaml.${at}.id`, { detail: `id "${lineRows[repeated].id}" が重複しています` });
  }
  const stale = staleEnd(root, edited, was);
  if (stale) throw new CommandRefusal('missing', `command.yaml.${stale.at}.port`, { detail: `"${stale.ref}" が指していたポートは、機材の in・out から消えたか、別の名前や番号に変わっています。線の from・to も直してください` });
  const nameless = rowsOf(root, 'devices').find(({ id, fields }) => fields.name == null && was.nodes.some((n) => n.id === id));
  if (nameless) throw new CommandRefusal('required', `command.yaml.${nameless.at}.name`);
  const newPicture = rowsOf(root, 'images').find(({ id }) => !was.nodes.some((n) => n.type === 'image' && n.id === id));
  if (newPicture) throw new CommandRefusal('unsupported', `command.yaml.${newPicture.at}.src`);
  const conflicts: Conflict[] = [];
  const texts: YamlEdit['texts'] = [];

  const setting = [...changedKeys(was, edited, SETTINGS_APART), ...changedKeys(was.meta, edited.meta, new Set())].at(0);
  if (setting) throw new CommandRefusal('unsupported', `command.yaml.${setting === 'signalColors' ? 'colors' : setting}`);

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

  function ordered(base: readonly string[], yaml: readonly string[], now: readonly string[], added: ReadonlySet<string>, at: string, held: readonly string[]): string[] {
    const [there, here, had] = [new Set(yaml), new Set(now), new Set(base)];
    const before = base.filter((id) => there.has(id) && here.has(id));
    const wanted = yaml.filter((id) => had.has(id) && here.has(id));
    const current = now.filter((id) => there.has(id) || !had.has(id));
    if (!same(wanted, before)) {
      if (same(current, yaml)) return [...held];
      if (!same(current, before)) conflicts.push({ at, kind: 'changed', base: before, yaml: wanted, now: current });
    }
    return withRuns(held, runsBetween(before, yaml.filter((id) => wanted.includes(id) || (added.has(id) && !here.has(id)))), true);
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
    const portPlace = (p: Port): string => `${place}.ports.${p.name}`;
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
  const lineShown = (doc: Doc, x: object, key: string): unknown => {
    const { from, to, ...line } = x as Edge;
    const along = Object.fromEntries((ONE_ITEM[key] ?? []).filter((k) => !ENDS.includes(k)).map((k) => [k, (line as Fields)[k]]));
    return key in ONE_ITEM ? { from: refOf(doc, from), to: refOf(doc, to), ...along } : (line as Fields)[key];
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
  const listOrder = { ...now.listOrder };
  for (const list of changedKeys(was.listOrder ?? {}, edited.listOrder ?? {}, new Set())) {
    const [before, wanted, current] = [was, edited, now].map((doc) => (doc.listOrder?.[list] ?? []).filter((id) => present.has(id)));
    if (same(wanted, before) || same(wanted, current)) continue;
    if (same(current, before)) listOrder[list] = wanted;
    else conflicts.push({ at: `listOrder.${list}`, kind: 'changed', base: before, yaml: wanted, now: current });
  }

  if (conflicts.length) throw new CommandRefusal('conflict', 'command.yaml', { conflicts });
  const rowOf = new Map(edited.edges.map((e, i) => [e.id, lineRows[i]]));
  for (const line of drawing.edges.filter((e) => joined.has(e.id) && e.signal !== 'flow'))
    for (const side of ['from', 'to'] as const) {
      const { at, fields } = rowOf.get(line.id)!;
      const { node, port } = endWritten(fields[side]);
      if (!port && drawn.get(node)?.type === 'device') throw new CommandRefusal('invalid', `command.yaml.${at}.${side}.port`);
    }
  return { drawing: { ...drawing, listOrder }, texts, joined: drawing.edges.filter((e) => joined.has(e.id)).map((line) => ({ line, at: rowOf.get(line.id)!.at })) };
}
