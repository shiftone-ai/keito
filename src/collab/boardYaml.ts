import { parse } from 'yaml';
import { fromYaml, portsListed, refOf, toYaml } from '../model/dsl';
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

/** A board as its YAML reads, with the ids it has. */
function asRead(doc: Doc): Doc {
  const written = asWritten(doc);
  const ports = new Map(written.nodes.map((n) => [n.id, n.type === 'device' ? idsOf(n.ports) : []]));
  return withPortIds(fromYaml(toYaml(written), withSignalsDefined(doc), false, true), (d) => ports.get(d.id) ?? idsOf(d.ports));
}

/** What to do with the things that go by one key before and after: they are each other, in the order listed; another key is to tell; or no telling. */
type Verdict = 'same' | 'untold' | 'unclear';
const oneEach = (before: readonly unknown[], after: readonly unknown[]): boolean => before.length === 1 && after.length === 1;

/**
 * Which thing of `was` each thing of `now` is, for things the YAML gives no id, told by each of `keys`
 * in turn from those not told yet. Never a guess: what could be more than one is `refuse`'s.
 */
function paired<T>(was: readonly T[], now: readonly T[], refuse: (x: T) => never, keys: readonly { of: (x: T) => string; verdict: (before: T[], after: T[]) => Verdict }[]): Map<T, T> {
  const out = new Map<T, T>();
  const left = new Set(was);
  for (const { of, verdict } of keys)
    for (const key of new Set(now.map(of))) {
      const before = [...left].filter((x) => of(x) === key);
      const after = now.filter((x) => !out.has(x) && of(x) === key);
      const told = before.length && after.length ? verdict(before, after) : 'untold';
      if (told === 'unclear') refuse(after[0]);
      if (told !== 'same') continue;
      after.forEach((x, i) => {
        out.set(x, before[i]);
        left.delete(before[i]);
      });
    }
  return out;
}

const keyed = (...parts: unknown[]): string => JSON.stringify(parts);
const onlyOneEach = (before: readonly unknown[], after: readonly unknown[]): Verdict => (oneEach(before, after) ? 'same' : 'unclear');

/** The ids of the ports a device is listed with. Ports of one name on one side are told only by nothing of them having changed; one renamed, or moved to the other side, only when no other could be it. */
function portIdsOf(was: readonly Port[], now: readonly Port[], place: string): Map<Port, string> {
  const refuse = (p: Port): never => {
    throw new CommandRefusal('invalid', `command.yaml.${place}.ports.${p.name}`, { detail: `ポート "${p.name}" が、取り出した時点のどのポートなのかを判別できません。名前や種別の変更・追加・削除を 1 つずつ反映するか、keito shared edit か画面で変えてください` });
  };
  const signals = (ports: readonly Port[]): string => keyed(...ports.map((p) => p.signal));
  const pairs = paired(was, now, refuse, [
    { of: (p) => keyed(p.side, p.name), verdict: (before, after) => (oneEach(before, after) || signals(before) === signals(after) ? 'same' : 'unclear') },
  ]);
  const [off, on] = [was.filter((p) => ![...pairs.values()].includes(p)), now.filter((p) => !pairs.has(p))];
  const couldBe = (p: Port, before: Port): boolean => p.signal === before.signal && (p.side === before.side || p.name === before.name);
  for (const p of on) {
    const [before, ...more] = off.filter((x) => couldBe(p, x));
    if (!before) continue;
    if (more.length || on.some((q) => q !== p && couldBe(q, before))) refuse(p);
    pairs.set(p, before);
  }
  const told = new Set(pairs.values());
  const fresh = on.find((p) => !pairs.has(p));
  if (fresh && off.some((p) => !told.has(p))) refuse(fresh);
  for (const side of ['left', 'right']) {
    const listed = now.filter((p) => p.side === side);
    const twin = listed.find((p) => pairs.has(p) && listed.some((q) => q !== p && q.name === p.name));
    const stood = listed.flatMap((p) => pairs.get(p) ?? []);
    if (twin && !same(idsOf(stood), idsOf(was.filter((p) => stood.includes(p))))) refuse(twin);
  }
  return new Map([...pairs].map(([p, before]) => [p, before.id]));
}

const isFrame = (n: Node) => n.type === 'frame';
const rectOf = ({ x, y, w, h }: Node): string => keyed(x, y, w, h);

/** An area is told by its name; one of several of a name, by all of it, or as the only one changed where it stood; one renamed, by its place. */
function withAreaIds(doc: Doc, base: Doc): Doc {
  const [before, areas] = [base, doc].map((d) => d.nodes.filter(isFrame));
  const refuse = (area: Node): never => {
    throw new CommandRefusal('invalid', `command.yaml.${placeOf(area)}`, { detail: `エリア枠 "${area.text}" が、取り出した時点のどのエリア枠なのかを判別できません。位置を変えずに別の名前を付けて反映してから、変えてください` });
  };
  const pairs = paired(before, areas, refuse, [
    { of: (n) => n.text, verdict: (was, now) => (oneEach(was, now) ? 'same' : 'untold') },
    { of: (n) => keyed(...Object.entries(n).filter(([key, v]) => key !== 'id' && v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))), verdict: (was, now) => (was.length === now.length ? 'same' : 'unclear') },
    { of: (n) => n.text, verdict: (was, now) => (oneEach(was, now) && rectOf(was[0]) === rectOf(now[0]) ? 'same' : 'unclear') },
    { of: rectOf, verdict: onlyOneEach },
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
      const [before, row] = [devices.get(d.id), rows.get(d.id)];
      if (before?.type !== 'device' || !row) return d.ports.map(newId);
      const listed = d.ports.slice(0, portsListed(row.fields, row.at).length);
      const ids = portIdsOf(before.ports, listed, `devices.${d.id}`);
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

const sameEnd = (a: EdgeEnd, b: EdgeEnd): boolean => a.node === b.node && a.port === b.port;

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
      return port === undefined || [from, to].some((end) => sameEnd(end, { node, port })) ? [] : [{ at: `${at}.${side}`, ref: String(fields[side]) }];
    });
  })[0];
}

/** An end of a line on one of several ports of a name on one side, which does not say which (`#2`). */
function unnumberedEnd(root: Fields, edited: Doc): { at: string; ref: string } | undefined {
  const devices = byId(edited.nodes);
  return lineRowsOf(root).flatMap(({ at, fields }, i) => (['from', 'to'] as const).flatMap((side) => {
    const { node, port } = endWritten(fields[side]);
    const device = devices.get(node);
    if (!port || device?.type !== 'device') return [];
    const named = device.ports.filter((p) => refKey(`${node}.${p.name}`) === refKey(fields[side]));
    const taken = named.find((p) => ENDS.some((end) => sameEnd(edited.edges[i][end], { node, port: p.id })));
    return named.filter((p) => p.side === taken?.side).length > 1 ? [{ at: `${at}.${side}`, ref: String(fields[side]) }] : [];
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
  const unnumbered = unnumberedEnd(root, edited);
  if (unnumbered) throw new CommandRefusal('invalid', `command.yaml.${unnumbered.at}.port`, { detail: `"${unnumbered.ref}" という名前のポートが、同じ側に複数あります。"${unnumbered.ref}#2" のように番号を付けてください` });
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

  function ordered(base: readonly string[], yaml: readonly string[], now: readonly string[], come: ReadonlySet<string>, at: string, held: readonly string[]): string[] {
    const [there, here, had] = [new Set(yaml), new Set(now), new Set(base)];
    const before = base.filter((id) => there.has(id) && here.has(id));
    const wanted = yaml.filter((id) => had.has(id) && here.has(id));
    const current = now.filter((id) => there.has(id) || !had.has(id));
    const reordered = !same(wanted, before);
    if (reordered && same(current, yaml)) return [...held];
    const order = withRuns(held, runsBetween(before, yaml.filter((id) => wanted.includes(id) || (come.has(id) && !here.has(id)))), true);
    const stands = new Set([...wanted, ...come]);
    const [asked, got] = [yaml, order].map((ids) => ids.filter((id) => stands.has(id)));
    const ahead = (ids: readonly string[], id: string): string[] => ids.slice(0, ids.indexOf(id)).sort();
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
    const along = Object.fromEntries((ONE_ITEM[key] ?? []).filter((k) => ALONG.includes(k)).map((k) => [k, (line as Fields)[k]]));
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
