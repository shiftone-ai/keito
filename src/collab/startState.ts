import * as Y from 'yjs';
import { BOARD_ID, readBoard } from '../model/load';
import { DEVICE_FIELDS, canShare, catalog, newest } from '../model/shared';
import type { DeviceNode, Doc, Edge, Node } from '../model/types';
import { SETTINGS, putSettings } from './boardSettings';
import { boardEntries, boardLines, boardNodes, putBoard } from './boards';
import { putSharedDevice } from './devices';
import { noEdit } from './edits';
import type { YMap } from './entries';
import { endOf } from './lines';
import { boardDoc, putProject, writeEdit } from './model';
import { putPins } from './pins';
import { ATTRIBUTES, LINE_ATTRIBUTES, LINE_TEXTS, WRITTEN_ONCE, holdable, isShared } from './scope';
import type { ProjectStart, StartDenial } from './startProtocol';

/** A start refused, with what of the project is the reason. */
export class StartRefusal extends Error {
  constructor(readonly reason: StartDenial, readonly at?: string) {
    super(at ? `${reason}: ${at}` : reason);
  }
}

/** A start as sent; throws a StartRefusal for one that cannot be read. */
export function readStart(v: unknown): ProjectStart {
  const sent = v as { title?: unknown; boards?: unknown } | null;
  const title = typeof sent?.title === 'string' ? sent.title.trim() : '';
  if (!title || !Array.isArray(sent?.boards)) throw new StartRefusal('malformed');
  const boards = sent.boards.map(readBoard);
  const whole = boards.filter((b): b is Doc => !!b && BOARD_ID.test(b.id));
  if (whole.length !== boards.length || new Set(whole.map((b) => b.id)).size !== boards.length) throw new StartRefusal('malformed');
  return { title, boards: whole };
}

const nameOf = (board: Doc, thing: Node | Edge): string => `${board.meta.title} / ${('text' in thing ? thing.text : thing.label).split('\n')[0].trim() || thing.id}`;

/** The one shared device each key of the boards' devices stands for: the version that wins on one machine too. Devices are one only by their key, never by their name. */
function sharedDevicesOf(boards: Doc[]): Map<string, DeviceNode> {
  const named = catalog(boards);
  const placed = boards.flatMap((board) => board.nodes.filter(canShare).flatMap((node) => (node.shared ? [{ board: board.id, title: board.meta.title, kind: board.kind, node, shared: node.shared }] : [])));
  const keys = new Set(placed.map((p) => p.shared));
  return new Map(
    [...keys].map((key) => {
      const copies = placed.filter((p) => p.shared === key);
      const { node } = (newest(named, key) ?? newest(copies, key))!;
      const hosted = copies.filter((p) => p.node.runsOn && keys.has(p.node.runsOn));
      const [host, another] = new Set(hosted.map((p) => p.node.runsOn!));
      if (another) throw new StartRefusal('hosts-differ', `${node.text.split('\n')[0].trim() || key}（${[...new Set(hosted.map((p) => p.title))].join('・')}）`);
      const { host: _host, ip: _ip, runsOn: _runsOn, ...rest } = node;
      return [key, host ? { ...rest, runsOn: host } : { ...node, runsOn: undefined }];
    }),
  );
}

function putStartedBoard(ydoc: Y.Doc, board: Doc): void {
  const unheld = board.nodes.find((n) => !isShared(n.type) || !holdable(n));
  if (unheld) throw new StartRefusal('unheld', nameOf(board, unheld));
  putBoard(ydoc, { id: board.id, title: board.meta.title, kind: board.kind ?? 'system' });
  const edit = noEdit();
  edit.add = board.nodes.map((node) => ({ node, back: false }));
  edit.lines.add = board.edges;
  edit.lists = new Map(Object.entries(board.listOrder ?? {}).map(([list, ids]) => [list, { reset: false, off: [], moves: [{ ids: [...new Set(ids)], after: null, before: null }] }]));
  writeEdit({ nodes: boardNodes(ydoc, board.id)!, lines: boardLines(ydoc, board.id)! }, edit);
  putPins(boardNodes(ydoc, board.id)!, board.nodes);
  putSettings(boardEntries(ydoc).get(board.id) as YMap, board);
}

const FROM_SHARED = new Set<string>([...DEVICE_FIELDS, 'runsOn']);
const FROM_HOST = new Set(['host', 'ip', 'runsOn']);

/** What a shared board is to hold of a node, by key: what is not set, and what it takes from a shared device, left out. */
function nodeParts(n: Node, shared: ReadonlyMap<string, DeviceNode>): [string, unknown][] {
  if (!isShared(n.type)) return [];
  const { shared: key, runsOn } = n.type === 'device' ? n : {};
  const elsewhere = key ? FROM_SHARED : runsOn && shared.has(runsOn) ? FROM_HOST : new Set(['runsOn']);
  const values = n as unknown as Record<string, unknown>;
  const place = n.type === 'sticky' && n.on ? [] : ['x', 'y'];
  const keys = [...place, 'w', 'h', 'text', 'shared', ...ATTRIBUTES[n.type], ...(WRITTEN_ONCE[n.type] ?? [])].filter((k) => !elsewhere.has(k));
  const parts = keys.map((k): [string, unknown] => [k, values[k]]);
  if (n.type === 'device') parts.push(['ports', n.ports.map((p) => [p.id, p.name, p.side, p.signal])]);
  return parts.flatMap(([k, v]): [string, unknown][] => {
    if (k === 'hidden') v = [...new Set(v as string[] | undefined)].sort();
    if (k === 'names') v = Object.entries(v ?? {}).filter(([, name]) => name).sort(([a], [b]) => (a < b ? -1 : 1));
    const none = v === undefined || (k === 'caption' && v === '') || ((k === 'hidden' || k === 'names') && !(v as unknown[]).length);
    return none ? [] : [[k, v]];
  });
}

function lineParts(e: Edge): [string, unknown][] {
  const parts = [...LINE_ATTRIBUTES, ...LINE_TEXTS].map((k): [string, unknown] => [k, e[k]]);
  return [['from', endOf(e.from)], ['to', endOf(e.to)], ...parts.filter(([, v]) => v !== undefined)] as [string, unknown][];
}

function holds(now: [string, unknown][], wanted: [string, unknown][]): boolean {
  const held = new Map(now);
  return wanted.every(([k, v]) => JSON.stringify(held.get(k)) === JSON.stringify(v));
}

function firstLost<T extends { id: string }>(wanted: readonly T[], now: readonly T[], partsOf: (x: T) => [string, unknown][]): T | undefined {
  return wanted.find((x, i) => now[i]?.id !== x.id || !holds(partsOf(now[i]), partsOf(x)));
}

/** Refuse a project that does not read back as the boards it was written from: nothing of them is left out unsaid. */
function assertHolds(ydoc: Y.Doc, boards: Doc[], shared: ReadonlyMap<string, DeviceNode>): void {
  for (const board of boards) {
    const now = boardDoc(ydoc, board.id)!;
    const lost = firstLost(board.nodes, now.nodes, (n) => nodeParts(n, shared)) ?? firstLost(board.edges, now.edges, lineParts);
    if (lost) throw new StartRefusal('unheld', nameOf(board, lost));
    const ids = new Set([...board.nodes, ...board.edges].map((x) => x.id));
    const lists = Object.entries(board.listOrder ?? {}).map(([list, order]): [string, unknown] => [list, [...new Set(order)].filter((id) => ids.has(id))]);
    const listed = lists.filter(([, order]) => (order as string[]).length);
    const settings = (d: Doc): [string, unknown][] => SETTINGS.flatMap((k) => (d[k] === undefined ? [] : [[k, d[k]]]));
    if (now.meta.title !== board.meta.title || !holds(Object.entries(now.listOrder ?? {}), listed) || !holds(settings(now), settings(board))) throw new StartRefusal('unheld', board.meta.title);
  }
}

/**
 * The Yjs state a shared project starts in, made of the boards of a project of one machine under the
 * ids they have there. Throws a StartRefusal for what a shared project cannot hold whole. The boards' history and `sharedAt` are not among what it holds.
 */
export function startState(project: string, { title, boards }: ProjectStart): Uint8Array {
  const shared = sharedDevicesOf(boards);
  const ydoc = new Y.Doc();
  const stored = new Y.Doc();
  try {
    ydoc.transact(() => {
      putProject(ydoc, { id: project, title });
      shared.forEach((device, key) => putSharedDevice(ydoc, key, device));
      boards.forEach((board) => putStartedBoard(ydoc, board));
    });
    const state = Y.encodeStateAsUpdate(ydoc);
    Y.applyUpdate(stored, state);
    assertHolds(stored, boards, shared);
    return state;
  } finally {
    ydoc.destroy();
    stored.destroy();
  }
}
