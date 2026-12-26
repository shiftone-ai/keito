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

function asRead(doc: Doc): Doc {
  const written = asWritten(doc);
  const ports = new Map(written.nodes.map((n) => [n.id, n.type === 'device' ? n.ports : []]));
  return withPortIds(fromYaml(toYaml(written), withSignalsDefined(doc)), (d) => d.ports.map((p, i) => ports.get(d.id)?.[i]?.id ?? `+${p.id}`));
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
  const kept = new Set(doc.nodes.map((n) => n.id));
  const known = new Set(base.nodes.map((n) => n.id));
  const renamed = new Map(base.nodes.filter((n) => isFrame(n) && !kept.has(n.id)).map((n) => [rectOf(n), n.id]));
  return {
    ...doc,
    nodes: doc.nodes.map((n) => {
      const id = isFrame(n) && !known.has(n.id) ? renamed.get(rectOf(n)) : undefined;
      renamed.delete(rectOf(n));
      return id ? { ...n, id } : n;
    }),
  };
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
const TEXTS: Partial<Record<Node['type'], readonly string[]>> = { device: ['note'], image: ['caption'] };
const TURNED_ROUND_ON_READING = ['from', 'to', 'route', 'labelAt'];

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

  function arranged<T extends { id: string }>({ base, yaml, now }: Three<readonly T[]>, held: readonly T[], { removed, added }: { removed: ReadonlySet<string>; added: readonly T[] }, at: string): T[] {
    const all = byId([...held, ...added]);
    const left = (list: readonly T[]): string[] => idsOf(list).filter((id) => !removed.has(id));
    return ordered(idsOf(base), idsOf(yaml), left(now), new Set(idsOf(added)), at, left(held)).map((id) => all.get(id)!);
  }

  function arrangedPorts({ base, yaml, now }: Three<readonly Port[]>, held: readonly Port[], { removed, added }: { removed: ReadonlySet<string>; added: readonly Port[] }, place: string): Port[] {
    const all = byId([...held, ...added]);
    const left = (list: readonly Port[]): string[] => idsOf(list).filter((id) => !removed.has(id));
    const order = (['left', 'right'] as const).reduce((ids, side) => {
      const [b, e, n] = [base, yaml, now].map((ports) => ports.filter((p) => p.side === side));
      const before = new Set(idsOf(b));
      const come = new Set(idsOf(e).filter((id) => all.has(id) && !before.has(id)));
      return ordered(idsOf(b), idsOf(e), left(n), come, `${place}.${side === 'left' ? 'in' : 'out'}`, ids);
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
    return { ...current, ports: arrangedPorts({ base: b.ports, yaml: e.ports, now: n.ports }, [...now.values()], changed, place) };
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
    const set = changes(three, (key) => `${placeOf(b)}.${writtenAs(e.type, key)}`, (key) => ONE_ITEM[key] ?? (e.type === 'device' && isParticular(key) ? [key, 'shared', 'runsOn'] : [key]));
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
    const { label, note, ...set } = changes(three, (key) => `${linePlaceOf(three.base)}.${writtenAs('line', key)}`, (key) => ONE_ITEM[key] ?? [key], lineShown);
    if (typeof label === 'string') texts.push([{ id: three.yaml.id, field: 'label' }, label]);
    if (typeof note === 'string') texts.push([{ id: three.yaml.id, field: 'note' }, note]);
    if (['from', 'to', 'signal'].some((key) => key in set)) joined.add(three.yaml.id);
    const asTurned = TURNED_ROUND_ON_READING.some((key) => key in set) ? Object.fromEntries(TURNED_ROUND_ON_READING.map((key) => [key, (three.now as unknown as Fields)[key]])) : {};
    lines.set(three.yaml.id, { ...lines.get(three.yaml.id)!, ...asTurned, ...set });
  });

  const kept = now.nodes.filter((n) => !changedNodes.removed.has(n.id)).map((n) => nodes.get(n.id)!);
  const [areas, others] = [changedNodes.added.filter(isFrame), changedNodes.added.filter((n) => !isFrame(n))];
  for (const { id } of changedLines.added) joined.add(id);
  const drawing: Doc = {
    ...now,
    nodes: [...areas, ...kept, ...others],
    edges: arranged({ base: was.edges, yaml: edited.edges, now: seen.edges }, [...lines.values()], changedLines, 'cables'),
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
  const listOrder = { ...now.listOrder };
  for (const list of changedKeys(was.listOrder ?? {}, edited.listOrder ?? {}, new Set())) {
    const before = was.listOrder?.[list] ?? [];
    const wanted = (edited.listOrder?.[list] ?? []).filter((id) => written.has(id));
    const current = (now.listOrder?.[list] ?? []).filter((id) => present.has(id));
    const added = new Set(wanted.filter((id) => present.has(id) && !before.includes(id)));
    listOrder[list] = wanted.length ? ordered(before, wanted, current, added, `listOrder.${list}`) : [];
  }

  if (conflicts.length) throw new CommandRefusal('conflict', 'command.yaml', { conflicts });
  const placeInYaml = new Map(
    ['cables', 'flows'].flatMap((section) => {
      const rows = rowsOf(root, section);
      return edited.edges.filter((e) => lineSectionOf(e) === section).map((e, i) => [e.id, rows[i].at] as const);
    }),
  );
  return { drawing: { ...drawing, listOrder }, texts, joined: drawing.edges.filter((e) => joined.has(e.id)).map((line) => ({ line, at: placeInYaml.get(line.id)! })) };
}
