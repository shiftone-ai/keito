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

/** What is said along a line (`route`, `labelAt`), said from its other end. */
const fromOtherEnd = <T extends Pick<Partial<Edge>, 'route' | 'labelAt'>>(line: T): T => {
  const { route, labelAt } = line;
  return { ...line, ...(route && { route: [...route].reverse() }), ...(labelAt !== undefined && { labelAt: Number((1 - labelAt).toFixed(6)) }) };
};
const turned = (line: Edge): Edge => ({ ...fromOtherEnd(line), from: line.to, to: line.from });

const sameEnd = (a: EdgeEnd, b: EdgeEnd): boolean => a.node === b.node && a.port === b.port;

function asRead(doc: Doc): Doc {
  const written = asWritten(doc);
  const ports = new Map(written.nodes.map((n) => [n.id, n.type === 'device' ? n.ports : []]));
  const read = withPortIds(fromYaml(toYaml(written), withSignalsDefined(doc)), (d) => d.ports.map((p, i) => ports.get(d.id)?.[i]?.id ?? `+${p.id}`));
  const lines = byId(doc.edges);
  const turnedOnReading = (e: Edge): boolean => {
    const line = lines.get(e.id);
    return !!line && !sameEnd(line.from, e.from) && sameEnd(line.from, e.to);
  };
  return { ...read, edges: read.edges.map((e) => (turnedOnReading(e) ? turned(e) : e)) };
}

function portIdsOf(was: readonly Port[], now: readonly Port[], newId: () => string): string[] {
  const ids = new Map<Port, string>();
  const left = new Set(was);
  const pair = (keyOf: (p: Port) => string, onlyAsMany = false): void => {
    for (const key of new Set(now.map(keyOf))) {
      const before = [...left].filter((p) => keyOf(p) === key);
      const after = now.filter((p) => !ids.has(p) && keyOf(p) === key);
      if (onlyAsMany && before.length !== after.length) continue;
      after.slice(0, before.length).forEach((p, i) => {
        ids.set(p, before[i].id);
        left.delete(before[i]);
      });
    }
  };
  pair((p) => JSON.stringify([p.side, p.name, p.signal]));
  pair((p) => JSON.stringify([p.side, p.name]));
  pair((p) => p.name);
  pair((p) => JSON.stringify([p.side, p.signal]), true);
  return now.map((p) => ids.get(p) ?? newId());
}

const isFrame = (n: Node) => n.type === 'frame';
const rectOf = ({ x, y, w, h }: Node): string => JSON.stringify([x, y, w, h]);

function withAreaIds(doc: Doc, base: Doc): Doc {
  const [left, areas] = [new Set(base.nodes.filter(isFrame)), doc.nodes.filter(isFrame)];
  const known = new Set(idsOf([...left]));
  const ids = new Map<Node, string>();
  const pair = (keyOf: (n: Node) => string): void => {
    for (const area of areas) {
      const was = ids.has(area) ? undefined : [...left].find((n) => keyOf(n) === keyOf(area));
      if (!was) continue;
      ids.set(area, was.id);
      left.delete(was);
    }
  };
  pair((n) => JSON.stringify([n.text, rectOf(n)]));
  pair(rectOf);
  for (const area of areas.filter((n) => !ids.has(n))) {
    const alike = [areas.filter((n) => !ids.has(n)), [...left]].map((list) => list.filter((n) => n.text === area.text).length);
    if (alike[0] < alike[1]) throw new CommandRefusal('invalid', `command.yaml.${placeOf(area)}`, { detail: `エリア枠 "${area.text}" が複数あり、どれを残すかを判別できません。消す変更と動かす変更を分けて反映してください` });
  }
  pair((n) => n.text);
  const unused = idsOf(areas).filter((id) => !known.has(id));
  for (const area of areas) if (!ids.has(area)) ids.set(area, unused.shift()!);
  return { ...doc, nodes: doc.nodes.map((n) => (isFrame(n) ? { ...n, id: ids.get(n)! } : n)) };
}

function readEdited(yaml: string, base: Doc, was: Doc, newId: () => string): Doc {
  const unshare = shareIds(base.id);
  try {
    const devices = new Map(was.nodes.map((n) => [n.id, n]));
    const read = withPortIds(fromYaml(yaml, withSignalsDefined(base)), (d) => {
      const before = devices.get(d.id);
      return portIdsOf(before?.type === 'device' ? before.ports : [], d.ports, newId);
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

/** The lines of `edited` running the way the YAML has them, not turned round as reading does (see fromYaml): a new one only when its arrow tells the way. */
function asWrittenIn(root: Fields, edited: Doc, was: Doc): Edge[] {
  const [rows, known] = [lineRowsOf(root), byId(was.edges)];
  return edited.edges.map((e, i) => {
    const { from } = rows[i].fields;
    const isTurned = e.from.node === e.to.node ? refOf(edited, e.to) === String(from) && refOf(edited, e.from) !== String(from) : endWritten(from).node !== e.from.node;
    return isTurned && (known.has(e.id) || e.arrow === 'end') ? turned(e) : e;
  });
}

/**
 * The end of a line on a port its device had and the YAML lists no more: reading the line puts such a
 * port back, or takes another of its name for it (see fromYaml).
 */
function portNoLongerListed(root: Fields, edited: Doc, base: Doc): { at: string; port: string } | undefined {
  const had = byId(base.nodes);
  const putBack = new Map<string, string>();
  for (const { id, fields } of rowsOf(root, 'devices')) {
    const [device, was] = [edited.nodes.find((n) => n.id === id), had.get(id)];
    if (device?.type !== 'device' || was?.type !== 'device') continue;
    const listed = [fields.in, fields.out].reduce((n: number, ports) => n + (Array.isArray(ports) ? ports.length : 0), 0);
    for (const port of device.ports.slice(listed)) if (was.ports.some((p) => p.id === port.id)) putBack.set(`${id}.${port.id}`, port.name);
  }
  const rows = lineRowsOf(root);
  const written = asWritten(base);
  const lines = byId(base.edges);
  return edited.edges.flatMap((e, i) => (['from', 'to'] as const).flatMap((side) => {
    const [ref, before] = [String(rows[i].fields[side]), lines.get(e.id)?.[side]];
    const misread = before?.port !== undefined && ref === refOf(written, before) && !sameEnd(before, e[side]);
    const port = misread ? endWritten(ref).port : putBack.get(`${e[side].node}.${e[side].port}`);
    return port === undefined ? [] : [{ at: `${rows[i].at}.${side}`, port }];
  }))[0];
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
const ONE_ITEM: Record<string, readonly string[]> = { x: PLACE, y: PLACE, w: SIZE, h: SIZE, from: ENDS, to: ENDS };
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
  const [was, edited, seen] = refusingUnreadable(() => {
    const read = asRead(base);
    return [read, readEdited(yaml, base, read, newPortId), asRead(now)];
  });
  const root = parse(yaml) as Fields;
  const lineRows = lineRowsOf(root);
  const repeated = lineRows.findIndex(({ id }, i) => id && lineRows.findIndex((row) => row.id === id) !== i);
  if (repeated >= 0) {
    const cables = rowsOf(root, 'cables').length;
    const at = repeated < cables ? `cables[${repeated}]` : `flows[${repeated - cables}]`;
    throw new CommandRefusal('malformed', `command.yaml.${at}.id`, { detail: `id "${lineRows[repeated].id}" が重複しています` });
  }
  edited.edges = asWrittenIn(root, edited, was);
  const unlisted = portNoLongerListed(root, edited, base);
  if (unlisted) throw new CommandRefusal('missing', `command.yaml.${unlisted.at}.port`, { detail: `ポート "${unlisted.port}" が、機材の in・out にありません。名前を変えたときは、線の from・to も同じ名前にしてください` });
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

  function ordered(base: readonly string[], yaml: readonly string[], now: readonly string[], added: ReadonlySet<string>, at: string, held = now): string[] {
    const [there, here] = [new Set(yaml), new Set(now)];
    const before = base.filter((id) => there.has(id) && here.has(id));
    const both = new Set(before);
    const [wanted, current] = [yaml, now].map((ids) => ids.filter((id) => both.has(id)));
    if (![wanted, current].some((ids) => same(ids, before)) && !same(wanted, current)) conflicts.push({ at, kind: 'changed', base: before, yaml: wanted, now: current });
    return withRuns(held, runsBetween(before, yaml.filter((id) => both.has(id) || added.has(id))), true);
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
  const lineShown = (doc: Doc, x: object, key: string): unknown => (ENDS.includes(key) ? { from: refOf(doc, (x as Edge).from), to: refOf(doc, (x as Edge).to) } : (x as Fields)[key]);
  const changedLines = things(was.edges, edited.edges, seen.edges, linePlaceOf, taken, (three) => {
    const turnedSince = sameEnd(three.base.from, three.now.to) && sameEnd(three.base.to, three.now.from);
    const { label, note, ...along } = changes(turnedSince ? { ...three, now: fromOtherEnd(three.now) } : three, (key) => `${linePlaceOf(three.base)}.${writtenAs('line', key)}`, (key) => ONE_ITEM[key] ?? [key], lineShown);
    if (typeof label === 'string') texts.push([{ id: three.yaml.id, field: 'label' }, label]);
    if (typeof note === 'string') texts.push([{ id: three.yaml.id, field: 'note' }, note]);
    const set = turnedSince ? fromOtherEnd(along) : along;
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
  const written = new Set([...idsOf(edited.nodes), ...idsOf(edited.edges)]);
  const known = new Set([...idsOf(was.nodes), ...idsOf(was.edges)].filter((id) => written.has(id) && present.has(id)));
  const listOrder = { ...now.listOrder };
  for (const list of changedKeys(was.listOrder ?? {}, edited.listOrder ?? {}, new Set())) {
    const at = `listOrder.${list}`;
    const before = (was.listOrder?.[list] ?? []).filter((id) => known.has(id));
    const wanted = (edited.listOrder?.[list] ?? []).filter((id) => written.has(id));
    const current = (now.listOrder?.[list] ?? []).filter((id) => present.has(id));
    const [left, held] = [wanted, current].map((ids) => ids.filter((id) => known.has(id)));
    if (![left, held].some((ids) => same(ids, before)) && !same(left, held)) {
      conflicts.push({ at, kind: 'changed', base: before, yaml: left, now: held });
      continue;
    }
    const added = new Set(wanted.filter((id) => present.has(id) && !before.includes(id)));
    const takenOff = new Set(before.filter((id) => !left.includes(id)));
    listOrder[list] = ordered(before, wanted, current.filter((id) => !takenOff.has(id)), added, at);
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
