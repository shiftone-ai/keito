import * as Y from 'yjs';
import { docBounds } from '../model/geometry';
import { junctionSignal } from '../model/presets';
import { currentSignal, isSignal } from '../model/signals';
import type { DeviceAt, TextAt } from '../model/target';
import type { DeviceNode, Doc, Edge, EdgeEnd, Port } from '../model/types';
import { baseNamedIn, checkApplied, planYaml, readYamlRoot } from './boardYaml';
import { boardLines, boardNodes } from './boards';
import { CommandRefusal, type LostBase } from './commandRefusal';
import { type DeviceLink, linkedTo, shareKey, writeLink } from './devices';
import { editBetween } from './edits';
import { type Check, isNumber, isString, textOf } from './entries';
import { endOf, isLineValue } from './lines';
import { boardDoc, writeEdit } from './model';
import { isNodeValue } from './nodes';
import { followRewritten, pinMoved } from './pins';
import { ATTRIBUTES, LINE_ATTRIBUTES } from './scope';
import { textAt, textPlace, writeWhole } from './typing';

export { CommandRefusal } from './commandRefusal';

type Read<T> = (v: unknown, at: string) => T;
type Fields = Record<string, unknown>;
type WholeOrAppended = string | { append: string };
type NewPort = Omit<Port, 'id'>;

const isRecord = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

const unreadable = (v: unknown, at: string): CommandRefusal => new CommandRefusal(v === null ? 'required' : 'malformed', at);

function read<T>(check: Check): Read<T> {
  return (v, at) => {
    if (!check(v)) throw unreadable(v, at);
    return v as T;
  };
}
const orNone = <T>(reader: Read<T>): Read<T | undefined> => (v, at) => (v === null ? undefined : reader(v, at));

function readFields(v: unknown, at: string, readers: Record<string, Read<unknown>>, required: readonly string[] = []): Fields {
  if (!isRecord(v)) throw unreadable(v, at);
  const lacking = required.find((key) => !Object.hasOwn(v, key));
  if (lacking) throw new CommandRefusal('malformed', `${at}.${lacking}`);
  return Object.fromEntries(
    Object.entries(v).map(([key, value]) => {
      if (!Object.hasOwn(readers, key)) throw new CommandRefusal('malformed', `${at}.${key}`);
      return [key, readers[key](value, `${at}.${key}`)];
    }),
  );
}

const readNumber = read<number>(isNumber);
const readAppended = read<string>(isString);
const readText: Read<string> = (v, at) => (v === null ? '' : readAppended(v, at));
const readName: Read<string> = (v, at) => {
  const name = readAppended(v, at);
  if (!name.trim()) throw new CommandRefusal('required', at);
  return name;
};
const readSide = read<Port['side']>((v) => v === 'left' || v === 'right');
const readSignal: Read<string> = (v, at) => currentSignal(read<string>((s) => typeof s === 'string' && isSignal(s))(v, at));
const readEnd: Read<EdgeEnd> = (v, at) => {
  const end = endOf(v);
  if (!end || Object.keys(v as object).some((key) => !Object.hasOwn(end, key))) throw unreadable(v, at);
  return end;
};
const orAppended = (whole: Read<string>): Read<WholeOrAppended> => (v, at) => (isRecord(v) ? (readFields(v, at, { append: readAppended }, ['append']) as { append: string }) : whole(v, at));

const isCount: Check = (v) => Number.isInteger(v) && (v as number) >= 1;
const isHex: Check = (v) => typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v);

const DEVICE_VALUES: Record<string, Read<unknown>> = {
  ...Object.fromEntries(ATTRIBUTES.device.map((key) => [key, orNone(read((v) => isNodeValue(key, v)))])),
  qty: orNone(read(isCount)),
  x: readNumber,
  y: readNumber,
};
const PORT_VALUES = { side: readSide, signal: readSignal };
const LINE_VALUES: Record<string, Read<unknown>> = {
  ...Object.fromEntries(LINE_ATTRIBUTES.map((key) => [key, orNone(read((v) => isLineValue(key, v)))])),
  color: orNone(read(isHex)),
  signal: readSignal,
  arrow: read((v) => isLineValue('arrow', v)),
  length: read((v) => isLineValue('length', v)),
  from: readEnd,
  to: readEnd,
};

const readNewPort: Read<NewPort> = (v, at) => readFields(v, at, { ...PORT_VALUES, name: readText }, ['name', 'side', 'signal']) as unknown as NewPort;
const readNewPorts: Read<NewPort[]> = (v, at) => read<unknown[]>(Array.isArray)(v, at).map((port, i) => readNewPort(port, `${at}[${i}]`));
const readNewDevice: Read<Partial<DeviceNode> & { text: string; ports?: NewPort[] }> = (v, at) =>
  readFields(v, at, { ...DEVICE_VALUES, text: readName, note: readText, ports: readNewPorts }, ['text']) as unknown as Partial<DeviceNode> & { text: string };
const readNewLine: Read<Partial<Edge> & Pick<Edge, 'from' | 'to'>> = (v, at) =>
  readFields(v, at, { ...LINE_VALUES, label: readText, note: readText }, ['from', 'to']) as unknown as Partial<Edge> & Pick<Edge, 'from' | 'to'>;

const readDeviceChange: Read<Fields & { text?: WholeOrAppended; note?: WholeOrAppended }> = (v, at) => readFields(v, at, { ...DEVICE_VALUES, text: orAppended(readName), note: orAppended(readText) });
const readPortChange: Read<Partial<Omit<NewPort, 'name'>> & { name?: WholeOrAppended }> = (v, at) => readFields(v, at, { ...PORT_VALUES, name: orAppended(readText) });
const readLineChange: Read<Partial<Omit<Edge, 'label' | 'note'>> & { label?: WholeOrAppended; note?: WholeOrAppended }> = (v, at) => readFields(v, at, { ...LINE_VALUES, label: orAppended(readText), note: orAppended(readText) });
const readDeviceAt: Read<DeviceAt> = (v, at) => {
  const { board, device } = readFields(v, at, { board: readName, device: readName }, ['board', 'device']);
  return { board: board as string, node: device as string };
};

/** Every command a shared project takes, and how each of its fields is read: a type not here is refused. */
const FORMS = {
  addDevice: { board: readName, device: readNewDevice },
  changeDevice: { board: readName, device: readName, set: readDeviceChange },
  removeDevice: { board: readName, device: readName },
  addPort: { board: readName, device: readName, port: readNewPort },
  changePort: { board: readName, device: readName, port: readName, set: readPortChange },
  removePort: { board: readName, device: readName, port: readName },
  addLine: { board: readName, line: readNewLine },
  changeLine: { board: readName, line: readName, set: readLineChange },
  removeLine: { board: readName, line: readName },
  linkDevice: { board: readName, device: readName, to: readDeviceAt },
  unlinkDevice: { board: readName, device: readName },
  runOn: { board: readName, device: readName, host: (v: unknown, at: string) => (v === null ? null : readDeviceAt(v, at)) },
  deleteSharedDevice: { board: readName, device: readName },
};
type Forms = typeof FORMS;

const YAML_FORM = { board: readName, yaml: readAppended };

/** The state of a board its YAML names as the one it was edited from, as the server kept it. */
export type BaseOf = (board: string, base: string) => Doc | LostBase;

/** One edit of a shared project asked for as data: what the command line sends the collaboration server. */
export type Command = { type: 'applyYaml'; board: string; yaml: Record<string, unknown>; base: Doc | LostBase } | { [T in keyof Forms]: { type: T } & { [K in keyof Forms[T]]: Forms[T][K] extends Read<infer V> ? V : never } }[keyof Forms];

/** A command as sent; throws a CommandRefusal for one this version does not take. */
export function readCommand(v: unknown, baseOf: BaseOf): Command {
  if (!isRecord(v)) throw new CommandRefusal('malformed', 'command');
  const { type, ...fields } = v;
  if (type === 'applyYaml') {
    const { board, yaml } = readFields(fields, 'command', YAML_FORM, Object.keys(YAML_FORM)) as { board: string; yaml: string };
    const root = readYamlRoot(yaml);
    return { type, board, yaml: root, base: baseOf(board, baseNamedIn(root)) };
  }
  if (typeof type !== 'string' || !Object.hasOwn(FORMS, type)) throw new CommandRefusal('unsupported', 'command.type');
  const form = FORMS[type as keyof Forms] as Record<string, Read<unknown>>;
  return { type, ...readFields(fields, 'command', form, Object.keys(form)) } as Command;
}

const ID_PREFIX: Partial<Record<Command['type'], string>> = { addDevice: 'dev', addPort: 'p', addLine: 'e' };

/** The id of what a command adds, made from a UUID; undefined for a command that adds nothing. */
export const addedId = ({ type }: Command, uuid: string): string | undefined => ID_PREFIX[type] && `${ID_PREFIX[type]}-${uuid}`;

const JOINED_WITHOUT_PORT: ReadonlySet<string> = new Set(['shape', 'sticky', 'text', 'junction']);

function deviceOn(doc: Doc, id: string, at = 'command.device'): DeviceNode {
  const node = doc.nodes.find((n) => n.id === id);
  if (node?.type !== 'device') throw new CommandRefusal('missing', at);
  return node;
}

function portOf(device: DeviceNode, id: string, at = 'command.port'): Port {
  const port = device.ports.find((p) => p.id === id);
  if (!port) throw new CommandRefusal('missing', at);
  return port;
}

function portAtEnd(doc: Doc, end: EdgeEnd, at: string): Port | undefined {
  const node = doc.nodes.find((n) => n.id === end.node);
  if (!node) throw new CommandRefusal('missing', at);
  if (node.type === 'device') return end.port === undefined ? undefined : portOf(node, end.port, `${at}.port`);
  if (end.port !== undefined || !JOINED_WITHOUT_PORT.has(node.type)) throw new CommandRefusal('invalid', at);
  return undefined;
}

function signalOfAllowedLine(doc: Doc, { from, to }: Pick<Edge, 'from' | 'to'>, given: string | undefined, at: string): string {
  const [out, into] = [portAtEnd(doc, from, `${at}.from`), portAtEnd(doc, to, `${at}.to`)];
  if (from.node === to.node) throw new CommandRefusal('invalid', `${at}.to`);
  const signal = given ?? out?.signal ?? into?.signal ?? junctionSignal(doc, to.node) ?? junctionSignal(doc, from.node) ?? 'flow';
  const lacksPort = (end: EdgeEnd): boolean => end.port === undefined && doc.nodes.find((n) => n.id === end.node)?.type === 'device';
  if (signal !== 'flow' && lacksPort(from)) throw new CommandRefusal('invalid', `${at}.from.port`);
  if (signal !== 'flow' && lacksPort(to)) throw new CommandRefusal('invalid', `${at}.to.port`);
  return signal;
}

function inOrderOf(doc: Doc, drawing: Doc): Pick<Doc, 'nodes' | 'edges'> {
  const sorted = <T extends { id: string }>(list: T[], like: readonly { id: string }[]): T[] => {
    const at = new Map(like.map((x, i) => [x.id, i]));
    return [...list].sort((a, b) => (at.get(a.id) ?? like.length) - (at.get(b.id) ?? like.length));
  };
  const ports = new Map(drawing.nodes.map((n) => [n.id, n.type === 'device' ? n.ports : []]));
  return { nodes: doc.nodes.map((n) => (n.type === 'device' ? { ...n, ports: sorted(n.ports, ports.get(n.id)!) } : n)), edges: sorted(doc.edges, drawing.edges) };
}

function placeOfNew(doc: Doc): { x: number; y: number } {
  const box = docBounds(doc);
  return box ? { x: Math.round(box.x), y: Math.round(box.y + box.h + 100) } : { x: 80, y: 80 };
}

function writeText(ydoc: Y.Doc, board: string, at: TextAt, value: WholeOrAppended | undefined): void {
  if (value === undefined) return;
  const place = textPlace(ydoc, board, at);
  if (!place) throw new CommandRefusal('missing', `command.set.${at.field}`);
  if (typeof value === 'string') return writeWhole(place, value);
  const text = textAt(place);
  if (text) text.insert(text.length, value.append);
  else place.holder.set(place.key, new Y.Text(textOf(place.holder.get(place.key)) + value.append));
}

function allowedLink(ydoc: Y.Doc, doc: Doc, command: Extract<Command, { type: 'linkDevice' | 'unlinkDevice' | 'runOn' | 'deleteSharedDevice' }>): DeviceLink {
  const device = deviceOn(doc, command.device);
  const software = (d: Doc): boolean => d.kind === 'software';
  const boardOf = (there: DeviceAt, at: string): Doc => {
    const other = boardDoc(ydoc, there.board);
    if (!other) throw new CommandRefusal('missing', `${at}.board`);
    deviceOn(other, there.node, `${at}.device`);
    if (other.id === doc.id) throw new CommandRefusal('invalid', `${at}.board`);
    return other;
  };
  switch (command.type) {
    case 'linkDevice':
      if (software(boardOf(command.to, 'command.to')) !== software(doc)) throw new CommandRefusal('invalid', 'command.to.board');
      if (device.shared) throw new CommandRefusal('invalid', 'command.device');
      return { type: 'link', node: device.id, to: command.to };
    case 'runOn':
      if (!software(doc)) throw new CommandRefusal('invalid', 'command.board');
      if (command.host && software(boardOf(command.host, 'command.host'))) throw new CommandRefusal('invalid', 'command.host.board');
      return { type: 'runOn', node: device.id, host: command.host };
    case 'unlinkDevice':
    case 'deleteSharedDevice':
      if (!device.shared) throw new CommandRefusal('invalid', 'command.device');
      return command.type === 'unlinkDevice' ? { type: 'unlink', node: device.id } : { type: 'delete', device: device.shared };
  }
}

/**
 * Write what a command asks for into the project, by the same edits as the app's (within the
 * caller's transaction). Throws a CommandRefusal when the project as it is does not allow it: what
 * was written until then is the caller's to let go of. `uuid`: as for addedId.
 */
export function writeCommand(ydoc: Y.Doc, command: Command, uuid: string): void {
  const { board } = command;
  const added = addedId(command, uuid) ?? '';
  const doc = boardDoc(ydoc, board);
  const nodes = boardNodes(ydoc, board);
  const lines = boardLines(ydoc, board);
  if (!doc || !nodes || !lines) throw new CommandRefusal('missing', 'command.board');
  const change = (to: Partial<Pick<Doc, 'nodes' | 'edges' | 'listOrder'>>, from = doc): void => {
    const edit = editBetween(from, { ...from, ...to });
    if (!edit) throw new CommandRefusal('unsupported', 'command');
    writeEdit({ nodes, lines }, edit);
  };
  const changeDevice = (now: DeviceNode): void => change({ nodes: doc.nodes.map((n) => (n.id === now.id ? now : n)) });

  switch (command.type) {
    case 'addDevice': {
      const { ports = [], ...given } = command.device;
      const device: DeviceNode = {
        ...{ maker: '', model: '', category: '', note: '', ...placeOfNew(doc) },
        ...given,
        ...{ id: added, type: 'device', w: 180, h: 0 },
        ports: ports.map((port, i) => ({ ...port, id: `p${i + 1}` })),
      };
      return change({ nodes: [...doc.nodes, device] });
    }
    case 'changeDevice': {
      const device = deviceOn(doc, command.device);
      const { text, note, ...set } = command.set;
      const hosted = device.runsOn && ['host', 'ip'].find((key) => key in set);
      if (hosted) throw new CommandRefusal('invalid', `command.set.${hosted}`);
      changeDevice({ ...device, ...set });
      writeText(ydoc, board, { id: device.id, field: 'text' }, text);
      return writeText(ydoc, board, { id: device.id, field: 'note' }, note);
    }
    case 'removeDevice': {
      const { id } = deviceOn(doc, command.device);
      return change({ nodes: doc.nodes.filter((n) => n.id !== id), edges: doc.edges.filter((e) => e.from.node !== id && e.to.node !== id) });
    }
    case 'addPort': {
      const device = deviceOn(doc, command.device);
      return changeDevice({ ...device, ports: [...device.ports, { ...command.port, id: added }] });
    }
    case 'changePort': {
      const device = deviceOn(doc, command.device);
      const port = portOf(device, command.port);
      const { name, ...set } = command.set;
      changeDevice({ ...device, ports: device.ports.map((p) => (p === port ? { ...p, ...set } : p)) });
      return writeText(ydoc, board, { id: device.id, field: 'port', port: port.id }, name);
    }
    case 'removePort': {
      const device = deviceOn(doc, command.device);
      const port = portOf(device, command.port);
      const on = (end: EdgeEnd): boolean => end.node === device.id && end.port === port.id;
      const without = { ...device, ports: device.ports.filter((p) => p !== port) };
      return change({ nodes: doc.nodes.map((n) => (n === device ? without : n)), edges: doc.edges.filter((e) => !on(e.from) && !on(e.to)) });
    }
    case 'addLine': {
      const signal = signalOfAllowedLine(doc, command.line, command.line.signal, 'command.line');
      const line: Edge = { label: '', note: '', length: null, arrow: signal === 'flow' ? 'end' : 'none', ...command.line, id: added, signal };
      return change({ edges: [...doc.edges, line] });
    }
    case 'changeLine': {
      const line = doc.edges.find((e) => e.id === command.line);
      if (!line) throw new CommandRefusal('missing', 'command.line');
      const { label, note, ...set } = command.set;
      const rewired = 'from' in set || 'to' in set;
      const now: Edge = { ...line, ...(rewired ? { route: undefined } : {}), ...set };
      if (rewired) signalOfAllowedLine(doc, now, now.signal, 'command.set');
      change({ edges: doc.edges.map((e) => (e === line ? now : e)) });
      writeText(ydoc, board, { id: line.id, field: 'label' }, label);
      return writeText(ydoc, board, { id: line.id, field: 'note' }, note);
    }
    case 'removeLine': {
      const line = doc.edges.find((e) => e.id === command.line);
      if (!line) throw new CommandRefusal('missing', 'command.line');
      return change({ edges: doc.edges.filter((e) => e !== line) });
    }
    case 'linkDevice':
    case 'unlinkDevice':
    case 'runOn':
    case 'deleteSharedDevice': {
      const link = allowedLink(ydoc, doc, command);
      const there = linkedTo(link);
      return writeLink(ydoc, nodes, link, there && shareKey(ydoc, there));
    }
    case 'applyYaml': {
      if (typeof command.base === 'string') throw new CommandRefusal(command.base, 'command.yaml.base');
      const { drawing, texts, joined, read } = planYaml(command.yaml, command.base, doc, (id) => nodes.has(id) || lines.has(id), uuid);
      for (const { line, at } of joined) signalOfAllowedLine(drawing, line, line.signal, `command.yaml.${at}`);
      change(drawing);
      for (const [at, text] of texts) writeText(ydoc, board, at, text);
      pinMoved(nodes, editBetween(doc, { ...doc, ...drawing })!);
      followRewritten(nodes, doc);
      const written = boardDoc(ydoc, board)!;
      change(inOrderOf(written, drawing), written);
      return checkApplied(read, doc, boardDoc(ydoc, board)!);
    }
  }
}
