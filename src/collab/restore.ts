import type * as Y from 'yjs';
import { fingerprint } from '../model/history';
import { DEVICE_FIELDS } from '../model/shared';
import type { TextAt } from '../model/target';
import type { DeviceNode, Doc, Edge, Node } from '../model/types';
import { boardLines, boardNodes } from './boards';
import { sharedDevices } from './devices';
import { type BoardEdit, editBetween } from './edits';
import { type YMap, arrange } from './entries';
import type { Restored } from './impact';
import { writeListOrder } from './listOrder';
import { boardDoc, writeEdit } from './model';
import { onCopy } from './onCopy';
import { putPins } from './pins';
import { arrangePorts } from './ports';
import { textPlace, writeWhole } from './typing';

/** A device naming only shared devices the project has: placed from one, else running on one, else its own. */
function withLinksLeft(node: Node, devices: YMap): Node {
  if (node.type !== 'device') return node;
  const { shared, runsOn, ...own } = node;
  if (shared && devices.has(shared)) return { ...own, shared };
  return runsOn && devices.has(runsOn) ? { ...own, runsOn } : own;
}

function changesInPlace(now: Node | undefined, wanted: Node): now is Node {
  if (now?.type !== wanted.type) return false;
  if (now.type !== 'device' || wanted.type !== 'device') return true;
  return now.shared === wanted.shared && (!!now.shared || now.runsOn === wanted.runsOn);
}

function sharedValuesOf(device: DeviceNode): Partial<DeviceNode> {
  if (device.shared) return { ...Object.fromEntries(DEVICE_FIELDS.map((key) => [key, device[key]])), runsOn: device.runsOn };
  return device.runsOn ? { host: device.host, ip: device.ip } : {};
}

function withTextsOf(now: Node, wanted: Node): Node {
  if (now.type === 'device' && wanted.type === 'device') {
    const names = new Map(now.ports.map((p) => [p.id, p.name]));
    return { ...wanted, text: now.text, note: now.note, ports: wanted.ports.map((p) => ({ ...p, name: names.get(p.id) ?? p.name })), ...sharedValuesOf(now) };
  }
  if (now.type === 'legend' && wanted.type === 'legend') return { ...wanted, text: now.text, names: now.names };
  if (now.type === 'image' && wanted.type === 'image') return { ...wanted, text: now.text, caption: now.caption };
  return { ...wanted, text: now.text };
}

function textsOf(node: Node, now: Node | undefined): [TextAt, string][] {
  const { id } = node;
  const name: [TextAt, string][] = node.type === 'device' && node.shared ? [] : [[{ id, field: 'text' }, node.text]];
  switch (node.type) {
    case 'device':
      return [...name, [{ id, field: 'note' }, node.note], ...node.ports.map((p): [TextAt, string] => [{ id, field: 'port', port: p.id }, p.name])];
    case 'image':
      return [...name, [{ id, field: 'caption' }, node.caption ?? '']];
    case 'legend': {
      const rows = new Set([...Object.keys(node.names ?? {}), ...Object.keys((now?.type === 'legend' && now.names) || {})]);
      return [...name, ...[...rows].map((row): [TextAt, string] => [{ id, field: 'row', row }, node.names?.[row] ?? ''])];
    }
    default:
      return name;
  }
}

const lineTextsOf = ({ id, label, note }: Edge): [TextAt, string][] => [
  [{ id, field: 'label' }, label],
  [{ id, field: 'note' }, note],
];

const idsOf = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);

function keepOnly(map: YMap, ids: ReadonlySet<string>): void {
  for (const id of [...map.keys()]) if (!ids.has(id)) map.delete(id);
}

function listsAsThen(now: Doc['listOrder'] = {}, then: Doc['listOrder'] = {}): BoardEdit['lists'] {
  const lists = [...new Set([...Object.keys(now), ...Object.keys(then)])].filter((list) => JSON.stringify(now[list]) !== JSON.stringify(then[list]));
  return new Map(lists.map((list) => [list, { reset: true, off: [], moves: then[list] ? [{ ids: then[list], after: null, before: null }] : [] }]));
}

/**
 * Turn a board into what it was `then` (within the caller's transaction), by edits of what differs:
 * what is on both is changed in place, what the drawing leaves out goes with what was not there then,
 * and a shared device is shown as it is now.
 */
function writeRestore(ydoc: Y.Doc, now: Doc, then: Doc): void {
  const nodes = boardNodes(ydoc, now.id)!;
  const lines = boardLines(ydoc, now.id)!;
  const devices = sharedDevices(ydoc);
  const wanted = then.nodes.map((n) => withLinksLeft(n, devices));
  const shown = new Map(now.nodes.map((n) => [n.id, n]));
  const kept = new Map(wanted.flatMap((n): [string, Node][] => {
    const was = shown.get(n.id);
    return changesInPlace(was, n) ? [[n.id, was]] : [];
  }));
  const thenLines = new Set(idsOf(then.edges));
  const keptLines = new Map(now.edges.filter((e) => thenLines.has(e.id)).map((e) => [e.id, e]));
  keepOnly(nodes, new Set(kept.keys()));
  keepOnly(lines, new Set(keptLines.keys()));

  const board: Doc = { ...now, listOrder: undefined };
  const edit = editBetween(
    { ...board, nodes: now.nodes.filter((n) => kept.has(n.id)), edges: [...keptLines.values()] },
    {
      ...board,
      nodes: wanted.map((n) => (kept.has(n.id) ? withTextsOf(kept.get(n.id)!, n) : n)),
      edges: then.edges.map((e) => ({ ...e, label: keptLines.get(e.id)?.label ?? e.label, note: keptLines.get(e.id)?.note ?? e.note })),
    },
  );
  if (!edit) throw new Error(`State of board ${now.id} not taken by a shared board`);
  writeEdit({ nodes, lines }, edit);
  arrange(nodes, idsOf(then.nodes));
  arrange(lines, idsOf(then.edges));
  for (const n of wanted) if (n.type === 'device') arrangePorts(nodes.get(n.id) as YMap, idsOf(n.ports));
  writeListOrder([nodes, lines], listsAsThen(boardDoc(ydoc, now.id)!.listOrder, then.listOrder));
  for (const [at, text] of [...wanted.flatMap((n) => textsOf(n, kept.get(n.id))), ...then.edges.flatMap(lineTextsOf)]) writeWhole(textPlace(ydoc, now.id, at)!, text);
  putPins(nodes, wanted);
}

function withoutPlace(n: Node, doc: Doc): Node {
  return n.type === 'sticky' && n.on && doc.nodes.some((m) => m.id === n.on!.seq) ? { ...n, x: 0, y: 0 } : n;
}

const drawingPrint = (doc: Doc): string => fingerprint({ ...doc, meta: { title: '', project: '' }, nodes: doc.nodes.map((n) => withoutPlace(n, doc)) });

/**
 * What restoring a board to what it was `then` makes of it as the project is now, and the edit that
 * does; null for a board deleted, or not in the project. `basis` stands for both the board now and
 * what becomes of it: the same on every machine holding the same, another once either changes.
 */
export function planRestore(ydoc: Y.Doc, board: string, then: Doc): (Restored & { basis: string; update: Uint8Array }) | null {
  const now = boardDoc(ydoc, board);
  if (!now) return null;
  const { result: after, update } = onCopy(ydoc, (copy) => {
    writeRestore(copy, now, then);
    return boardDoc(copy, board)!;
  });
  return { now, then, after, basis: `${drawingPrint(now)}-${drawingPrint(after)}`, update };
}
