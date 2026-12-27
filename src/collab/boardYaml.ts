import { parse, stringify } from 'yaml';
import { fromYaml, toYaml } from '../model/dsl';
import { shareIds } from '../model/ids';
import { parsePort, presetOf } from '../model/presets';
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

function withSignalsDefined(doc: Doc): Doc {
  const used = [...doc.edges.map((e) => e.signal), ...doc.nodes.flatMap((n) => (n.type === 'device' ? n.ports.map((p) => p.signal) : []))];
  const signals = [...new Set(used)].filter((id) => !isSignal(id)).map((id) => ({ id, label: id, prefix: id, color: '#475569' }));
  return signals.length ? { ...doc, signals } : doc;
}

/** A board as its YAML reads. */
const asRead = (doc: Doc): Doc => fromYaml(toYaml(doc, true), withSignalsDefined(doc), false, true);

function readEdited(root: Fields, base: Doc, was: Doc, newId: () => string): Doc {
  const unshare = shareIds(base.id);
  try {
    return fromYaml(stringify(identified(root, was, newId)), withSignalsDefined(base), false, true);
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
  (Array.isArray(root[section]) ? (root[section] as Fields[]) : []).map((fields, i) => {
    const id = String(fields?.id ?? '').trim();
    return { id: id.replace(/\./g, '_'), at: id ? `${section}.${id}` : `${section}[${i}]`, fields };
  });

const LINE_SECTIONS = ['cables', 'flows'];
const lineRowsOf = (root: Fields): Row[] => LINE_SECTIONS.flatMap((section) => rowsOf(root, section));

const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const folded = (name: unknown): string => String(name).normalize('NFKC').trim().toLowerCase();
const isFrame = (n: Node) => n.type === 'frame';

function refuse(reason: 'invalid' | 'missing' | 'malformed', at: string, detail: string): never {
  throw new CommandRefusal(reason, `command.yaml.${at}`, { detail });
}

function onlyKeys(row: Fields, keys: readonly string[], at: string): void {
  const other = Object.keys(row).find((key) => !keys.includes(key));
  if (other !== undefined) refuse('malformed', `${at}.${other}`, `ここに書ける項目は ${keys.join('・')} だけです`);
}

/** Refuses a list that gives an id `was` does not have, or one twice, or that leaves one out and has its name again without an id. */
function checkIds(rows: readonly { id?: string; name: string; at: string }[], was: readonly { id: string; name: string }[]): void {
  const had = new Set(idsOf(was));
  const given = new Set<string>();
  for (const { id, at } of rows) {
    if (id === undefined) continue;
    if (!had.has(id)) refuse('invalid', `${at}.id`, `id "${id}" は、取り出した時点のここにはありません。新しく足すものには id を書かないでください`);
    if (given.has(id)) refuse('invalid', `${at}.id`, `id "${id}" が重複しています。新しく足すものには id を書かないでください`);
    given.add(id);
  }
  const gone = new Set(was.filter(({ id }) => !given.has(id)).map(({ name }) => folded(name)));
  const again = rows.find(({ id, name }) => id === undefined && gone.has(folded(name)));
  if (again) refuse('invalid', `${again.at}.id`, `"${again.name}" は取り出した時点からありますが、id が書かれていません。shared yaml で取り出し直し、id を残して直してください`);
}

const SIDE_LISTS = ['in', 'out'] as const;

/**
 * The YAML with every port, area and end of a line under the id it has on the board. What is written
 * without one is new; an end may give its port by a name only one port of the device has.
 */
function identified(root: Fields, was: Doc, newId: () => string): Fields {
  const before = byId(was.nodes);
  const ports = new Map<string, Map<string, { id: string; name: string }>>();

  const devices = rowsOf(root, 'devices').map(({ id, at, fields }) => {
    if (!isFields(fields)) return fields;
    const old = before.get(id);
    const there = old?.type === 'device' ? old.ports : undefined;
    const preset = fields.in === undefined && fields.out === undefined ? presetOf(String(fields.preset ?? '')) : undefined;
    const listed = SIDE_LISTS.flatMap((side) => {
      const list = preset ? preset[side] : fields[side];
      return !Array.isArray(list) ? [] : list.map((row: unknown, i) => {
        const place = `${at}.${side}[${i}]`;
        if (!isFields(row)) {
          const { name, signal } = parsePort(String(row ?? ''), 'left', '');
          return { side, at: place, id: undefined, name, type: signal };
        }
        onlyKeys(row, ['id', 'name', 'type'], place);
        if (row.name == null || row.type == null) refuse('malformed', place, 'ポートには name と type を書いてください');
        return { side, at: place, id: row.id == null ? undefined : String(row.id), name: String(row.name), type: String(row.type) };
      });
    });
    checkIds(listed, there ?? listed.flatMap(({ id: own, name }) => (own === undefined ? [] : [{ id: own, name }])));
    const own = new Map<string, { id: string; name: string }>();
    const rows = listed.map(({ side, id: given, name, type }) => {
      const port = { id: there && given !== undefined ? given : newId(), name };
      own.set(given ?? port.id, port);
      return { side, row: { ...port, type } };
    });
    if (id) ports.set(id, own);
    const lists = SIDE_LISTS.filter((side) => preset || Array.isArray(fields[side])).map((side) => [side, rows.filter((x) => x.side === side).map((x) => x.row)]);
    return { ...fields, ...Object.fromEntries(lists) };
  });

  const areaRows = rowsOf(root, 'areas');
  const areaId = (fields: unknown): string | undefined => (isFields(fields) && fields.id != null ? String(fields.id) : undefined);
  checkIds(areaRows.map(({ at, fields }) => ({ id: areaId(fields), name: String((isFields(fields) ? fields.name : fields) ?? ''), at })), was.nodes.filter(isFrame).map(({ id, text }) => ({ id, name: text })));
  const areas = areaRows.map(({ fields }) => {
    const old = before.get(areaId(fields) ?? '');
    return old && fields.rect == null ? { ...fields, rect: [old.x, old.y, old.w, old.h] } : fields;
  });

  const endOf = (ref: unknown, at: string): unknown => {
    if (isFields(ref)) {
      onlyKeys(ref, ['device', 'port'], at);
      const device = String(ref.device ?? '').trim();
      if (ref.port == null) return device;
      const port = ports.get(device)?.get(String(ref.port));
      return port ? { device, port: port.id } : refuse('missing', `${at}.port`, `機材 "${device}" の in・out に、id "${String(ref.port)}" のポートがありません`);
    }
    const [device, ...rest] = String(ref ?? '').normalize('NFKC').trim().split('.');
    const name = folded(rest.join('.'));
    const own = ports.get(device);
    if (!name || !own) return ref;
    const [port, ...more] = [...own.values()].filter((p) => folded(p.name) === name);
    if (!port) return refuse('missing', `${at}.port`, `"${String(ref)}" という名前のポートがありません。ポートは機材の in・out に足してください`);
    if (more.length) return refuse('invalid', `${at}.port`, `"${String(ref)}" という名前のポートが複数あります。{ device: ${device}, port: <ポートの id> } の形で書いてください`);
    return { device, port: port.id };
  };
  const linesOf = (section: string): unknown[] => rowsOf(root, section).map(({ at, fields }) => (isFields(fields) ? { ...fields, from: endOf(fields.from, `${at}.from`), to: endOf(fields.to, `${at}.to`) } : fields));
  const lists = { devices, areas, ...Object.fromEntries(LINE_SECTIONS.map((section) => [section, linesOf(section)])) };
  return { ...root, ...Object.fromEntries(Object.entries(lists).filter(([section]) => Array.isArray(root[section]))) };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const byId = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map((x) => [x.id, x]));
const idsOf = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);
const pick = (x: object, keys: readonly string[]): unknown[] => keys.map((key) => (x as Fields)[key] ?? null);

const SECTION: Record<Node['type'], string> = { device: 'devices', shape: 'shapes', sticky: 'shapes', text: 'shapes', junction: 'junctions', legend: 'legends', sequence: 'sequences', image: 'images', frame: 'areas' };
const placeOf = (n: Node): string => `${SECTION[n.type]}.${n.id}`;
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
    return [read, readEdited(root, base, read, newPortId), asRead(now)];
  });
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
  return { drawing: { ...drawing, listOrder }, texts, joined: drawing.edges.filter((e) => joined.has(e.id)).map((line) => ({ line, at: rowOf.get(line.id)!.at })) };
}
