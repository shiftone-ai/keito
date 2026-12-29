import * as Y from 'yjs';
import type { BoardKind } from '../model/kinds';
import { startingNodes } from '../model/presets';
import type { Doc, Node } from '../model/types';
import { readSettings } from './boardSettings';
import { addBoard, boardEntries, boardLines, boardNodes, liveBoard, putBoard } from './boards';
import { boardsShowing, sharedDevices } from './devices';
import { type BoardEdit, noEdit } from './edits';
import { type YMap, textOf } from './entries';
import { readLines, writeLines } from './lines';
import { readListOrder, writeListOrder } from './listOrder';
import { writeNodes } from './nodes';
import { leaveInPlace, pinMoved, readPinned } from './pins';
import { validDrawing } from './valid';

/**
 * The form of a shared project's Y.Doc that this app reads and writes. A project of another form is
 * not opened (the server turns the connection away, see server/collab/server.ts).
 *
 * project:   Y.Map { id, schema, title }
 * boards:    Y.Map<board id, Y.Map { id, title, kind, nodes: Y.Map<node id, Y.Map>, lines: Y.Map<line id, Y.Map>, settings: Y.Map }>
 * deletions: Y.Map<mark, board id>
 * devices:   Y.Map<key, Y.Map { text: Y.Text, maker, model, category, url, ip, host }>
 *
 * See nodes.ts for a node, lines.ts for a line, order.ts for the order they are drawn and listed in,
 * listOrder.ts for the orders of the lists put by hand, boardSettings.ts for a board's settings. Which boards there are, and how one stays
 * deleted, is boards.ts's; the devices placed on several boards as one, devices.ts's.
 */
export const SCHEMA = 3;

export interface ProjectSeed {
  id: string;
  title: string;
  board: { id: string; title: string; kind?: Doc['kind'] };
  /** Its first node: a shape, or on a sequence board the diagram one starts with (see startingNodes), under its id. */
  shape: { id: string; text: string; x: number; y: number; w: number; h: number };
}

const META = 'project';

/** Write a new project's id, schema and title, within the caller's transaction. */
export function putProject(ydoc: Y.Doc, { id, title }: { id: string; title: string }): void {
  const meta = ydoc.getMap<unknown>(META);
  meta.set('id', id);
  meta.set('schema', SCHEMA);
  meta.set('title', title);
}

/** Write a new project into an empty Y.Doc: its id, schema and title, and one board holding its first node. */
export function seedProject(ydoc: Y.Doc, seed: ProjectSeed): void {
  ydoc.transact(() => {
    putProject(ydoc, seed);
    const kind = seed.board.kind ?? 'free';
    const [first = { ...seed.shape, type: 'shape', shape: 'rect', color: 'white' } satisfies Node] = startingNodes(kind);
    putNodes(putBoard(ydoc, { ...seed.board, kind }), [{ ...first, id: seed.shape.id }]);
  });
}

const putNodes = (nodes: YMap, put: readonly Node[]): void => writeNodes(nodes, { ...noEdit(), add: put.map((node) => ({ node, back: false })) });

/** Add a board to the project with what one of its kind starts with (see startingNodes), as one transaction under `origin`. Returns its id. */
export function addStartedBoard(ydoc: Y.Doc, board: { title: string; kind: BoardKind }, origin: unknown): string {
  return ydoc.transact(() => {
    const id = addBoard(ydoc, board, origin);
    putNodes(boardNodes(ydoc, id)!, startingNodes(board.kind));
    return id;
  }, origin);
}

/** The project's name. */
export const projectTitle = (ydoc: Y.Doc): string => textOf(ydoc.getMap<unknown>(META).get('title'));

/** Rename the project. Its id, and so where it is shared, stays the same. */
export function renameProject(ydoc: Y.Doc, title: string, origin: unknown): void {
  if (projectTitle(ydoc) !== title) ydoc.transact(() => ydoc.getMap<unknown>(META).set('title', title), origin);
}

/**
 * A board as the drawing, the tables and the exports read it; null for one deleted, or not in the
 * project. Nodes come in their drawing order, lines in the order they were put there (each by
 * `order`, then id), and the lists in the orders put by hand; a node of a kind this version cannot
 * show is left out rather than guessed at, and so is a line it cannot draw (see validDrawing). A
 * device placed from a shared device shows the shared device's name and particulars, software
 * running on one its host name and IP (see devices.ts).
 */
export function boardDoc(ydoc: Y.Doc, boardId: string): Doc | null {
  const board = liveBoard(ydoc, boardId);
  if (!board) return null;
  const nodes = boardNodes(ydoc, boardId);
  const lines = boardLines(ydoc, boardId);
  const doc: Doc = {
    version: 1,
    id: boardId,
    kind: board.kind,
    meta: { title: board.title, project: projectTitle(ydoc) },
    ...readSettings(boardEntries(ydoc).get(boardId)),
    nodes: nodes ? readPinned(nodes) : [],
    edges: lines ? readLines(lines) : [],
  };
  const listOrder = readListOrder([nodes, lines].filter((map): map is YMap => !!map), new Set([...doc.nodes, ...doc.edges].map((x) => x.id)));
  return validDrawing(listOrder ? { ...doc, listOrder } : doc);
}

/** The keys of `map` an edit of it changed, or changed something within. */
const changedIn = (map: YMap, events: readonly Y.YEvent<Y.AbstractType<unknown>>[]): Set<unknown> => new Set(events.flatMap((e) => (e.target === map ? [...e.changes.keys.keys()] : [e.path[0]])));

/** Hear of the boards each edit of the project changes the drawing of, by id: what a board holds, or a shared device it shows. */
export function observeBoards(ydoc: Y.Doc, hear: (boards: string[]) => void): void {
  const boards = boardEntries(ydoc);
  const devices = sharedDevices(ydoc);
  boards.observeDeep((events) => hear([...changedIn(boards, events)] as string[]));
  devices.observeDeep((events) => hear(boardsShowing(ydoc, changedIn(devices, events))));
}

/** What a board holds that its edits change. */
export interface BoardParts {
  nodes: YMap;
  lines: YMap;
}

/** Write an edit of a board into what it holds (within the caller's transaction): see writeNodes, writeLines and writeListOrder. */
export function writeEdit(board: BoardParts, edit: BoardEdit): void {
  leaveInPlace(board.nodes, edit);
  writeNodes(board.nodes, edit);
  pinMoved(board.nodes, edit);
  writeLines(board.lines, edit.lines);
  writeListOrder([board.nodes, board.lines], edit.lists);
}
