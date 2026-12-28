import type { Tool } from '../model/store';
import type { Node } from '../model/types';
import { isSharedSrc } from './pictureRef';

/**
 * What a shared board takes so far: the kinds of node it holds, what of a node is changed there, and
 * which other edits it takes. What it does not take yet is turned away when asked for (see
 * target.ts), not offered on screen (see useTakes in model/store.ts), and never read off the drawing
 * as an edit (see editBetween). Kept apart from Yjs so that the app's first load does not carry it.
 */

/** The kinds of node a shared board holds. */
const SHARED_TYPES = ['shape', 'sticky', 'text', 'frame', 'device', 'junction', 'legend', 'image', 'sequence'] as const;
export type SharedType = (typeof SHARED_TYPES)[number];

export const isShared = (type: unknown): type is SharedType => SHARED_TYPES.includes(type as SharedType);

/**
 * What a node holds besides its place and size, each changed on its own, set whole. `hidden` (a
 * legend's rows left out) is a set: rows shown or hidden by two people at once are both kept.
 */
export const ATTRIBUTES = {
  shape: ['shape', 'color', 'fontSize', 'bold', 'fill', 'dash'],
  sticky: ['color', 'done', 'at', 'fontSize', 'bold'],
  text: ['fontSize', 'bold'],
  frame: ['color', 'fontSize', 'bold'],
  device: ['maker', 'model', 'category', 'url', 'watts', 'capacity', 'color', 'qty', 'price', 'vendor', 'venue', 'ip', 'host'],
  junction: [],
  legend: ['devices', 'hidden'],
  image: ['src', 'under', 'opacity', 'captionAt', 'fontSize'],
  sequence: ['fontSize'],
} as const satisfies Record<SharedType, readonly string[]>;
export type Attribute = (typeof ATTRIBUTES)[SharedType][number];

/**
 * Besides every node's text, what a node holds that is typed by hand (a device's note, a legend's row
 * names). Written whole only when the node is put on the board: a whole new text put in place of one
 * someone else is typing into would lose their letters. Afterwards it is changed only by typing into
 * it (see typing.ts), as the board does with a node's text and a line's label, and the inspector
 * with each of them, or by the part a cell of the lists changed (see heldTexts.ts); never by setting
 * it whole (see `rewriting`). A port's name and a line's texts
 * (LINE_TEXTS) are kept the same way.
 */
export const WRITTEN_ONCE: Partial<Record<SharedType, readonly string[]>> = {
  device: ['note'],
  legend: ['names'],
  image: ['caption'],
};

/**
 * What a device names of the project's shared devices (see collab/devices.ts): the one it is placed
 * from, and the one it runs on. Put with the device where the project has them; changed only by
 * linking (see DeviceLink), never as an attribute. `sharedAt` is this machine's store's (see
 * model/shared.ts): a device copied from one of its boards is put without it.
 */
export const DEVICE_LINKS = ['shared', 'runsOn', 'sharedAt'] as const;

/**
 * Whether a shared board can hold a node as it stands: a picture only as one of the project's (see
 * pictureRef.ts), never one held inside the board or kept on this machine, which no one else could see.
 */
export const holdable = (n: Node): boolean => n.type !== 'image' || isSharedSrc(n.src);

/** What of a device's port is changed on a shared board: each set whole. Its name is written once (see WRITTEN_ONCE); its place among the ports is changed as an order (see order.ts). */
export const PORT_ATTRIBUTES = ['side', 'signal'] as const;

/**
 * What a line holds besides its two ends (changed together) and its texts: what its cable is, how
 * it is drawn and labelled, and the bends laid by hand (`route`; without it, each screen routes the
 * line itself). Each changed on its own, set whole.
 */
export const LINE_ATTRIBUTES = ['signal', 'length', 'arrow', 'dash', 'cableId', 'showId', 'showLength', 'stacked', 'showProtocol', 'spec', 'maker', 'model', 'url', 'color', 'fontSize', 'labelAt', 'route', 'tidied', 'tag'] as const;
export type LineAttribute = (typeof LINE_ATTRIBUTES)[number];

/** A line's texts typed by hand: written once, as a node's (see WRITTEN_ONCE). */
export const LINE_TEXTS = ['label', 'note'] as const;

/**
 * An edit a board can be asked for besides changing its nodes: picking a tool, typing text in on the
 * board (`typing`), setting whole a text typed by hand (`rewriting`: a name, a note or a label
 * filled in a cell of the lists, a picture's name taken from its file; where it is not taken, the
 * inspector's fields type into the text and a cell changes a part of it instead), making copies (duplicating, pasting), the order
 * things are drawn or listed in (nodes, a device's ports), the board's settings, pictures, a device
 * being one with devices on other boards (or software running on one), tidying the board up,
 * comments, comments pinned to an item of a sequence diagram (see StickyNode.on), and taking the
 * board off.
 */
export type EditKind = Tool | 'typing' | 'rewriting' | 'copying' | 'restack' | 'settings' | 'images' | 'links' | 'tidy' | 'comments' | 'pins' | 'removing';

/** What a shared board does not take yet. */
const NOT_YET: ReadonlySet<EditKind> = new Set<EditKind>(['settings', 'tidy', 'pins']);

/** Whether the app runs in the desktop app, as main.tsx tells. */
const inDesktopApp = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * Whether a shared board takes an edit of this kind. Never a text typed by hand set whole, which
 * would lose what someone else is typing into it (see WRITTEN_ONCE). Not pictures in the desktop app
 * yet (#25): it reaches the server by WebSocket only, so one put there would never be sent.
 */
export const sharedTakes = (what: EditKind): boolean => what !== 'rewriting' && !NOT_YET.has(what) && !(what === 'images' && inDesktopApp());

/** Whether the history of a shared project's boards can be read here: not in the desktop app yet, as pictures (see sharedTakes). */
export const reachesHistory = (): boolean => !inDesktopApp();

/** Whether a project of this machine can be shared from here: not in the desktop app yet, as pictures (see sharedTakes). */
export const reachesStart = (): boolean => !inDesktopApp();

/** What a shared project with no board takes: looking round, nothing to draw on. */
export const emptyTakes = (what: EditKind): boolean => what === 'select' || what === 'pan';

/** The above as the screen says it, and what it says when a shared board turns an edit away. */
export const NOT_TAKEN = '共有中のボードでは、まだこの編集はできません';
export const SHARED_SO_FAR = '図形・テキスト・機材・画像・シーケンス図を置く・動かす・色などを変える・消す・複製する・貼り付ける操作と、ボードの上・インスペクタ・表での文字の入力、線・ポートの追加・つなぎ替え・削除、重なり順とポート・表の並び順、ほかのボードとの機材の共有と動作ホスト';
export const NOT_SHARED_YET = 'ボードの設定';
