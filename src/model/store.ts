import type { ShareStatus, SharedJoin, Steps } from '../collab/client';
import type { SharedBoardInfo } from '../collab/boards';
import type { ProjectStart } from '../collab/startProtocol';
import type { DeviceStore } from '../collab/kept';
import type { PictureDevice, SharedPictures } from '../collab/pictures';
import type { EditKind } from '../collab/scope';
import type { Me } from '../collab/me';
import type { Peer } from '../collab/presence';
import { type RestorePlan, restoreImpact } from '../collab/impact';
import type { BoardRevisions } from '../collab/revisions';
import type { BoardManagement } from '../collab/tabs';
import { type Carried, carryPictures, lostWhy, pictureOf, withCarried } from '../collab/carry';
import { storedJoin } from '../collab/join';
import { refusalText } from '../collab/refusals';
import { type Recovery, sharedTarget } from '../collab/target';
import { localEdits } from './edits';
import { fitLegends } from './legend';
import { SETTLE_MS, drawingOf, entryFor, fingerprint, sameBoard, stillIn, thin } from './history';
import { localSaving } from './saving';
import type { StoreAction, Target } from './target';
import type { HeldTexts, TextAt, TextSession } from './target';
import { create } from 'zustand';
import { type Backend, type BoardInfo, Conflict, Gone, type TrashedBoard, type Unsaved, connect, dropUnsaved, externalize, inlineImages, localBoards, unsavedOf } from '../platform/storage';
import { shortcuts, tell } from '../platform/io';
import { browserDevice } from '../platform/indexeddb';
import { browserPictures } from '../platform/pictureDevice';
import { type BoardKind, KINDS, kindOf } from './kinds';
import { BOARD_ID, readBoard } from './load';
import { docBounds, nodeRect, snap } from './geometry';
import { allIds, freshId, prefixOf, randomId } from './ids';
import { mineOnto } from './mine';
import { startingNodes } from './presets';
import { sampleBoards } from './sample';
import { registerSignals } from './signals';
import { type Entry, type SharedEdit, type ShareNode, alikeButShared, canShare, catalog, lacks, newKey, pull, stamp, takeFrom, takeNews, withSharedNow } from './shared';
import { type Doc, type Edge, type Node, type Rect, type Revision, type UserPreset, emptyMeta } from './types';
import type { Pt } from './types';
import { broughtBack, wasSaved } from './unsaved';

/** A board of this machine takes every edit. */
const takesAll = (): boolean => true;

export type Tool = 'select' | 'pan' | 'rect' | 'round' | 'diamond' | 'ellipse' | 'cloud' | 'sticky' | 'text' | 'frame' | 'sequence';
/** A window over the board (one at a time). */
export type Panel = null | 'export' | 'boards' | 'settings';
/** Panels beside the board, open alongside one another: the library, the lists, the comments. */
export type Dock = 'library' | 'lists' | 'comments';
/**
 * Something picked from the toolbar or a library, waiting to be put where the user clicks (its
 * outline follows the pointer). `place` puts it centred on a point of the board.
 */
export interface Placing {
  label: string;
  size: { w: number; h: number };
  place(at: { x: number; y: number }): void;
}

export interface View {
  x: number;
  y: number;
  k: number;
}

/** How often a history list is written to a board not on screen that keeps being written elsewhere meanwhile. */
const REVISION_TRIES = 5;
const CURRENT = 'keito:current';

export const emptyDoc = (title?: string): Doc => ({ version: 1, id: randomId(), meta: emptyMeta(title), nodes: [], edges: [] });

/** A new board of a kind, in a project, with what one starts with (see startingNodes). */
export function startBoard(kind: BoardKind, title: string, project: string): Doc {
  const doc: Doc = { ...emptyDoc(title.trim() || KINDS[kind].label), kind: kind === 'system' ? undefined : kind, nodes: startingNodes(kind) };
  doc.meta.project = project.trim();
  return doc;
}


/** Each board has its own address: `#/b/<id>`. */
const boardInUrl = (): string | null => /^#\/b\/([\w-]+)/.exec(location.hash)?.[1] ?? null;
function showInUrl(id: string): void {
  if (boardInUrl() !== id) history.replaceState(null, '', `${location.pathname}${location.search}#/b/${id}`);
  localStorage.setItem(CURRENT, id);
}

/**
 * The shared project whose board is on screen (see openCollab), how this page stands with its
 * server, the project's boards (its tabs; none, and no board on screen, once all are deleted), and
 * whether this page's own edits of the board on screen can be undone or redone.
 */
export interface CollabState extends ShareStatus, Steps {
  project: string;
  boards: SharedBoardInfo[];
  /** The project's deleted boards, which `manage.restore` brings back. */
  deleted: SharedBoardInfo[];
  /** Adding, renaming and restoring the project's boards, and renaming the project, for everyone in it. */
  manage: BoardManagement;
  /** Edits the server has not stored are not kept on this device either: they are in this page alone. */
  unkept: boolean;
  /** Set while the server turns away edits of this page (`link` 'refused'): what can be done with them. */
  recover: Recovery | null;
  /** What the board takes (see Target.takes), without telling the user anything. */
  takes(what: EditKind): boolean;
  /** The project's pictures as this page has them: how each stands, to be shown. */
  pictures: SharedPictures;
  /** The history of the board on screen, as the server last gave it; null where it cannot be read (see reachesHistory). */
  revisions: BoardRevisions | null;
  /** Tell the others in the project where this page's pointer is on the board on screen (null: off it). */
  point(at: Pt | null): void;
  /** Show this device's user to the others as `me`, and say who they are shown as (see me.ts). */
  introduce(me: Me): Me;
}

export interface EditOperation {
  readonly origin: unknown;
  readonly board: string;
}
export interface OperationEvent extends EditOperation {
  phase: 'begin' | 'commit' | 'cancel';
}

/** Text typed for the board (on it, or in a panel) that its fields hold until they are left. */
export interface BoardTyping {
  /** Resolves once the IME's conversion under way has ended; null when there is none. */
  converting(): Promise<void> | null;
  /** Write the text typed so far to the board, its field left. */
  commit(): void;
}

export interface State {
  /** The open board as it is now, also while an older state of it is on screen (what the screen shows: shownDoc). */
  doc: Doc;
  past: Doc[];
  future: Doc[];
  /** The undo steps left by reading in the version written elsewhere (see resolveConflict): what was changed here, on that version. The first of `past`, unless undone since. */
  reloaded: Doc[];
  /** Edits earlier pages closed on that were not saved, of the board on screen: each waits for the user to bring it back or let it go. */
  unsaved: Unsaved[];
  boards: BoardInfo[];
  selection: string[];
  /** What a search on the board found: shown as it is while the rest fades; null when not searching. */
  found: string[] | null;
  tool: Tool;
  view: View;
  editing: string | null;
  panel: Panel;
  /** Which side panels are open. */
  docks: Record<Dock, boolean>;
  /** False until the first board has been loaded from storage. */
  ready: boolean;
  /** Where boards are kept: a folder on disk (server) or this browser (local). */
  mode: 'server' | 'local';
  /**
   * How the board on screen stands with its storage. `conflict`: changed elsewhere (the command line
   * …) while it had unsaved edits here; `gone`: deleted elsewhere while open here. Either is written
   * again only when the user says.
   */
  saving: 'saved' | 'saving' | 'error' | 'conflict' | 'gone';
  /** An older state of the board on screen in its place, only to be looked at, and where the board itself was looked at before. */
  viewing: { entry: Revision; doc: Doc; view: View } | null;
  /** The id of the board on screen once it is being deleted: it takes no edit until the next one is shown. */
  deleting: string | null;
  /** Why the last write failed, while `saving` is 'error'. */
  saveError: string | null;
  /** A short word on what was just done (what a delete took with it …), shown for a moment. */
  notice: string | null;
  /**
   * Set while the board on screen is a shared project's: its edits go to the collaboration server,
   * never to the boards folder or this browser, and `saving` says whether the server has stored them.
   */
  collab: CollabState | null;
  /** The others in the shared project on screen, as they show themselves (see presence.ts); none for a board of this machine. */
  peers: Peer[];

  /** Start an operation and push the current doc onto the undo stack (before a drag or a burst). */
  checkpoint(context?: Partial<EditOperation>): void;
  /** Take back the last undo step without leaving it to redo: what it did is called off, not undone. */
  dropStep(): void;
  /** Finish the active operation. */
  commitOperation(): void;
  /** Replace the doc. `record` adds an undo step; `moved` as for Edits.edit. */
  setDoc(doc: Doc, record?: boolean, moved?: ReadonlySet<string>): void;
  mutate(fn: (d: Doc) => Doc, record?: boolean): void;
  updateNode(id: string, patch: Partial<Node>, record?: boolean): void;
  updateEdge(id: string, patch: Partial<Edge>, record?: boolean): void;
  removeIds(ids: string[]): void;
  undo(): void;
  redo(): void;
  select(ids: string[]): void;
  setTool(tool: Tool): void;
  setView(view: View): void;
  setEditing(id: string | null): void;
  /** Type into a text of the board on screen character by character (see Edits.typeInto); null where the field holds it until it is written whole, or on an older state on screen. */
  typeInto(at: TextAt, joins: boolean): TextSession | null;
  /** Hold texts of the board on screen to change them together (see Edits.holdTexts). */
  holdTexts(ats: readonly TextAt[]): HeldTexts | null;
  /** Grow a shared node for text received during editing (see Edits.growSharedText). */
  growSharedText(id: string, height: number): void;
  setPanel(panel: Panel): void;
  /** Open or close a side panel (toggled when `on` is left out). */
  setDock(dock: Dock, on?: boolean): void;
  fit(): void;
  openBoard(id: string): void;
  /** Open a board of this machine, also when a shared project on screen has one of the same id (it was started from it). */
  openLocalBoard(id: string): void;
  newBoard(doc?: Doc): void;
  deleteBoard(id: string): void;
  /** Give every board of a project another project name (案件名). */
  renameProject(from: string, to: string): void;
  /** Settle a conflict: take the board as it is on disk, or write this page's version over it. */
  resolveConflict(choice: 'reload' | 'overwrite'): void;
  /** Make the first of `unsaved` to the board as it is now, one step to undo; it is let go of once saved, unless a line of it has nowhere to go. Asked again before that, it is only saved. */
  restoreUnsaved(): void;
  /** Let go of the first of `unsaved`. */
  discardUnsaved(): void;
  /** Keep the board as it stands now in its history under a name, for good. */
  nameState(name: string): void;
  /** Give a state in the history a name (kept for good), or take it away (empty: it may thin out). */
  renameRevision(id: string, name: string): void;
  viewRevision(id: string): void;
  exitRevision(): void;
  /** Make the revision on screen the live board again. */
  restoreRevision(): void;
  deleteRevision(id: string): void;
  /** Devices saved for reuse, shared by all boards. */
  presets: UserPreset[];
  placing: Placing | null;
  setPlacing(placing: Placing | null): void;
  /** Save a device on the board as a preset (replacing one of the same name, maker and model). */
  savePreset(deviceId: string): void;
  deletePreset(id: string): void;

  /** The other boards of the open board's project, as last read (for sharing things between them). */
  others: Doc[];
  /** Make a node here the same thing as one on another board of the project (whose particulars it takes). */
  linkTo(nodeId: string, target: Entry): void;
  /** A node here stops being shared with the other boards (they keep their own copies). */
  unlink(nodeId: string): void;
  /** Software runs on a device of another board (or on none). */
  runOn(nodeId: string, host: Entry | null): void;
  /**
   * Delete the shared device a device here is one with, from every board of the project, once the
   * user agrees to what goes with it (a shared project's; this machine's boards keep copies alike instead).
   */
  deleteSharedDevice(nodeId: string): void;
  /** Open another board with one of its nodes selected and in view. */
  openAt(boardId: string, nodeId: string): void;
}

/**
 * A session owns its editor, pending work and page subscriptions. `page`: the session is the page's
 * (it follows and shows the address, and hears the page close). `device`: where shared projects are
 * kept on this device; unset, where the store booted says (see Backend.device). `pictures`: where
 * their pictures are; unset, this browser's, unless the projects are kept nowhere.
 */
export function createEditSession(options: { page?: boolean; device?: DeviceStore | null; pictures?: PictureDevice | null } = {}) {
  let disposed = false;
  let generation = 0;
  const active = (): boolean => !disposed;
  /** Work started on an older board cannot change the board now on screen. */
  const scope = (): (() => boolean) => {
    const ticket = generation;
    return () => active() && ticket === generation;
  };
  /** Boards put on screen so far: opening the same one again counts, and so does another tab of a shared project (which `generation` does not follow). */
  let shownBoards = 0;
  /** Whether the board on screen now is still there, not left meanwhile: what is added to it over several waits goes to no other. */
  function boardScope(): () => boolean {
    const ticket = shownBoards;
    return () => active() && ticket === shownBoards;
  }
  /** Older states put on screen so far. */
  let shownStates = 0;
  /**
   * What called off adding to the drawing on screen, in words for the user, or null while nothing
   * has: the board was left, or an older state of it opened, gone back from since or not.
   */
  function drawingScope(): () => string | null {
    const current = boardScope();
    const ticket = shownStates;
    return () => (!current() ? 'ボードを切り替えた' : useStore.getState().viewing || ticket !== shownStates ? '履歴を表示した' : null);
  }
  let unwatch: (() => void) | undefined;
  const cleanups: (() => void)[] = [];
  function frame(fn: () => void): void {
    const current = scope();
    requestAnimationFrame(() => {
      if (current()) fn();
    });
  }
  function subscribe(listener: (s: State, prev: State) => void): void {
    cleanups.push(useStore.subscribe(listener));
  }
  function onWindow<K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void): void {
    if (!options.page) return;
    window.addEventListener(type, listener);
    cleanups.push(() => window.removeEventListener(type, listener));
  }
  function showAddress(id: string): void {
    if (options.page) target.boards.address(id);
  }

  let backend: Backend | null = null;
  /** The latest request to put an older state on screen, or to go back to the board: a state read for an earlier one is not shown. */
  let viewRequest = 0;
  let operation: EditOperation | null = null;
  const operations = new Set<(event: OperationEvent) => void>();
  /** The one of `unsaved` last made to the board on screen, and the undo step that takes it back. */
  let brought: { kept: Unsaved; step: Doc | undefined; leftOut: boolean } | null = null;
  /** Whether `kept` is on the board already, not undone since. */
  const isBrought = (kept: Unsaved | undefined): boolean => !!brought?.step && brought.kept === kept && useStore.getState().past.includes(brought.step);

  function onOperation(listener: (event: OperationEvent) => void): () => void {
    operations.add(listener);
    return () => { operations.delete(listener); };
  }
  let boardTyping: BoardTyping | null = null;
  /** Tell the session of the text typed on the board outside it, for a switch to another board to keep; returns how to stop. */
  function attachTyping(typing: BoardTyping): () => void {
    boardTyping = typing;
    return () => { if (boardTyping === typing) boardTyping = null; };
  }
  function checkpoint(context: Partial<EditOperation> = {}): void {
    const s = useStore.getState();
    if (!active() || s.viewing || (context.board !== undefined && context.board !== s.doc.id)) return;
    commitOperation();
    const step = { origin: context.origin === undefined ? 'local' : context.origin, board: s.doc.id };
    operation = step;
    target.edits.begin();
    operations.forEach((hear) => hear({ ...step, phase: 'begin' }));
  }
  function commitOperation(): void {
    if (!operation) return;
    const done = operation;
    operation = null;
    target.edits.end();
    operations.forEach((hear) => hear({ ...done, phase: 'commit' }));
  }
  function dropStep(): void {
    const done = operation;
    // Cleared before the step is put back: what it is put back with is no part of the operation.
    operation = null;
    if (!target.edits.drop()) {
      operation = done;
      return;
    }
    if (done) operations.forEach((hear) => hear({ ...done, phase: 'cancel' }));
  }

  function set(change: Partial<State> | ((s: State) => Partial<State>)): void {
    if (active()) useStore.setState(change);
  }
  const useStore = create<State>((_, get) => {
    return {
      doc: emptyDoc(),
      past: [],
      future: [],
      reloaded: [],
      unsaved: [],
      boards: [],
      selection: [],
      found: null,
      tool: 'select',
      view: { x: 0, y: 0, k: 1 },
      editing: null,
      // `?panel=export` etc. opens a panel on load (handy for deep links).
      panel: (['export', 'boards', 'settings'].includes(new URLSearchParams(location.search).get('panel') ?? '') ? new URLSearchParams(location.search).get('panel') : null) as Panel,
      docks: { library: false, lists: new URLSearchParams(location.search).get('panel') === 'lists', comments: new URLSearchParams(location.search).get('panel') === 'comments' },
      ready: false,
      mode: 'local',
      saving: 'saved',
      viewing: null,
      deleting: null,
      saveError: null,
      notice: null,
      collab: null,
      peers: [],
      presets: [],
      others: [],
      placing: null,
      setPlacing: (placing) => set({ placing, ...(placing ? { tool: 'select' as Tool } : {}) }),

      checkpoint,
      dropStep,
      commitOperation,
      setDoc: (doc, record = true, moved) => {
        // An earlier state on screen is for looking at: an edit there would be lost, or restored
        // along with it unseen.
        if (get().viewing || beingDeleted(get())) return;
        target.edits.edit(doc, record, moved);
      },
      mutate: (fn, record = true) => get().setDoc(fn(get().doc), record),
      updateNode: (id, patch, record = true) =>
        get().mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? ({ ...n, ...patch } as Node) : n)) }), record),
      updateEdge: (id, patch, record = true) =>
        get().mutate((d) => ({ ...d, edges: d.edges.map((e) => (e.id === id ? { ...e, ...patch } : e)) }), record),
      removeIds: (ids) => {
        if (!ids.length) return;
        const gone = new Set(ids);
        const d = get().doc;
        // Lines go with the things they join: said, since they were not among what was picked.
        const along = d.edges.filter((e) => !gone.has(e.id) && (gone.has(e.from.node) || gone.has(e.to.node))).length;
        get().mutate((d) => ({
          ...d,
          nodes: d.nodes.filter((n) => !gone.has(n.id)),
          edges: d.edges.filter((e) => !gone.has(e.id) && !gone.has(e.from.node) && !gone.has(e.to.node)),
        }));
        set({ selection: [], editing: null });
        if (along && !get().viewing) say(`つながっていた線 ${along} 本も一緒に消しました（⌘Z で戻せます）`);
      },
      // The steps are the board's, not the older state's on screen.
      undo: () => {
        if (get().viewing || beingDeleted(get())) return;
        commitOperation();
        target.edits.undo();
        target.local?.reconcile();
      },
      redo: () => {
        if (get().viewing || beingDeleted(get())) return;
        commitOperation();
        target.edits.redo();
        target.local?.reconcile();
      },
      select: (selection) => set({ selection }),
      // Arming a tool puts away whatever was waiting to be placed.
      setTool: (tool) => void (takes(tool) && set({ tool, placing: null })),
      setView: (view) => set({ view }),
      setEditing: (editing) => {
        if (editing && (beingDeleted(get()) || !takes('typing'))) return;
        const typed = !!get().editing;
        set({ editing });
        // What came from the other boards during the typing was left waiting.
        if (typed && !editing) target.local?.reconcile();
      },
      typeInto: (at, joins) => (get().viewing ? null : target.edits.typeInto(at, joins)),
      holdTexts: (ats) => (get().viewing ? null : target.edits.holdTexts(ats)),
      growSharedText: (id, height) => {
        const s = get();
        if (!s.viewing && s.editing === id) target.edits.growSharedText(id, height);
      },
      setPanel: (panel) => set({ panel }),
      setDock: (dock, on) => set((s) => ({ docks: { ...s.docks, [dock]: on ?? !s.docks[dock] } })),
      fit: () => {
        const el = document.getElementById('canvas');
        const box = docBounds(shownDoc(get()));
        if (!el || !box) return set({ view: { x: 0, y: 0, k: 1 } });
        const { width, height } = el.getBoundingClientRect();
        const k = Math.min(1.25, (width - 120) / Math.max(1, box.w), (height - 120) / Math.max(1, box.h));
        set({ view: { k, x: (width - box.w * k) / 2 - box.x * k, y: (height - box.h * k) / 2 - box.y * k } });
      },
      openBoard: (id) => {
        // Not a no-op: a load still under way would put another board over this one, which a quick
        // click back to its tab no longer wants.
        if (id === get().doc.id) {
          if (!beingDeleted(get())) loading = undefined;
          return;
        }
        // Not started over: a new request supersedes the load under way, so a key held down would
        // keep the board from opening.
        if (id === loading?.id) return;
        loading = undefined;
        if (!target.boards.open(id)) openLocal(id);
      },
      openLocalBoard: (id) => {
        if (target.local) return get().openBoard(id);
        if (id === loading?.id) return;
        loading = undefined;
        openLocal(id);
      },
      newBoard: (doc = emptyDoc()) => void run(async (b, current) => {
        const request = { id: doc.id };
        loading = request;
        const superseded = () => !current() || loading !== request;
        try {
          if (!(await leave()) || superseded()) return;
          const left = get().doc;
          // A file opened from elsewhere may carry its pictures inline; give them a home in the board's folder.
          // History belongs to the board it was recorded on; a copy or an opened file starts without one.
          // An opened file may be of an older form: it is read the way a stored board is.
          // An id the storage cannot take (a file written by hand or another tool) is given a new one.
          // An id already taken in the storage (a board made meanwhile elsewhere, not yet in the list) is
          // never written over: the new board takes another.
          const taken = BOARD_ID.test(doc.id) && !!(await b.load(doc.id).catch(() => null));
          if (superseded()) return;
          const id = BOARD_ID.test(doc.id) && !taken ? doc.id : randomId();
          request.id = id;
          const next = await externalize(readBoard({ ...doc, id, revisions: undefined }) ?? { ...doc, id, revisions: undefined }, b);
          if (superseded()) return;
          // Edited while the new one was made ready: that goes out first.
          if (target.local && !(await leaveWithTyping(superseded, left))) return;
          show(next);
          await save.persist(next);
        } finally {
          endLoad(request);
        }
      }),
      nameState: (name) => void inHistory((b, current) => naming(current, async () => {
        if (!name.trim()) return;
        if (target.revisions) return target.revisions.keep(name.trim());
        const doc = get().doc;
        const last = doc.revisions?.at(-1);
        // The state already in the history (nothing changed since): it just takes the name.
        if (last && last.hash === fingerprint(doc)) return setRevisions(b, doc.id, (list) => list.map((r) => (r.id === last.id ? { ...r, name: name.trim() } : r)));
        await snapshot(b, doc, { name: name.trim() });
      })),
      renameRevision: (id, name) => void inStore((b, current) => naming(current, async () => {
        await setRevisions(b, get().doc.id, (list) => list.map((r) => (r.id === id ? { ...r, name: name.trim() || undefined } : r)));
      })),
      viewRevision: (id) => void inHistory(async (b, current) => {
        const request = ++viewRequest;
        const onBoard = boardScope();
        const superseded = () => !current() || !onBoard() || request !== viewRequest;
        const shared = target.revisions;
        // The board as it is goes into the history before an older state takes its place on screen.
        if (shared) commitOperation();
        else if (!get().viewing && !(await leave())) return;
        if (superseded()) return;
        const base = get().doc;
        const all = shared ? shared.list() : (base.revisions ?? []);
        const i = all.findIndex((r) => r.id === id);
        const snap = i < 0 ? null : await (shared ? shared.load(id) : b.loadRevision(base.id, id).catch(() => null));
        if (superseded()) return;
        // A state whose drawing is gone (an entry from an older copy of the board) says so plainly.
        if (!snap) return void tell('この時点の図が見つかりませんでした（図のファイルが残っていません）。');
        shownStates++;
        // On screen the old drawing carries the history up to its own entry, as its sheet would have.
        set((s) => ({ viewing: { entry: all[i], doc: { ...snap, id: base.id, revisions: all.slice(0, i + 1) }, view: s.viewing?.view ?? s.view }, selection: [], editing: null }));
        frame(get().fit);
      }),
      exitRevision: () => {
        viewRequest++;
        if (!get().viewing) return;
        set({ viewing: null, selection: [], editing: null });
        frame(get().fit);
      },
      restoreRevision: () => void inStore(async (b, current) => {
        const { viewing } = get();
        if (!viewing) return;
        // Another state still being read is not wanted any more.
        viewRequest++;
        // What is replaced goes into the history first, so going back is never a loss.
        await snapshot(b, get().doc, { source: 'restore', summary: `${viewing.entry.name ?? 'この時点'}に戻す前` });
        // The user went back to the board, or on to another state, meanwhile.
        if (!current() || get().viewing !== viewing) return;
        const { doc: before, others } = get();
        const doc = withSharedNow(viewing.doc, before, others);
        // The state gone back to is already in the history, unless shared devices are newer now: it is the base for what comes next.
        snapBase = doc;
        baseKept = doc === viewing.doc;
        // The old drawing becomes the board (and is saved); undo brings back what it replaced.
        sharing(() => set({ doc: { ...doc, revisions: before.revisions }, viewing: null, past: [before], future: [], reloaded: [], selection: [], editing: null }));
      }),
      deleteRevision: (id) => void inStore(async (b) => {
        if (get().viewing) return;
        const board = get().doc.id;
        await b.removeRevision(board, id);
        if (!active()) return;
        await setRevisions(b, board, (list) => list.filter((r) => r.id !== id));
      }),
      savePreset: (deviceId) => void run(async (b) => {
        const d = get().doc.nodes.find((n) => n.id === deviceId);
        if (d?.type !== 'device') return;
        // Gear and software are kept apart: a PC saved from a system board is no part of a software board.
        const software = kindOf(get().doc).id === 'software';
        const same = (p: UserPreset): boolean => p.name === d.text && p.maker === d.maker && p.model === d.model && !!p.software === software;
        const preset: UserPreset = {
          id: get().presets.find(same)?.id ?? randomId(),
          ...(software ? { software } : {}),
          name: d.text,
          category: d.category,
          maker: d.maker,
          model: d.model,
          note: d.note,
          w: d.w,
          ports: d.ports.map((p) => ({ ...p })),
          watts: d.watts,
          capacity: d.capacity,
          url: d.url,
          color: d.color,
        };
        // Read anew first: another window may have saved presets of its own since this one read them.
        const now = await b.loadPresets().catch(() => get().presets);
        if (!active()) return;
        const presets = [preset, ...now.filter((p) => !same(p) && p.id !== preset.id)];
        await b.savePresets(presets);
        if (active()) set({ presets });
      }),
      deletePreset: (id) => void run(async (b) => {
        const now = await b.loadPresets().catch(() => get().presets);
        if (!active()) return;
        const presets = now.filter((p) => p.id !== id);
        await b.savePresets(presets);
        if (active()) set({ presets });
      }),
      renameProject: (from, to) =>
        void inStore((b) => inTurn(async () => {
          const name = to.trim();
          // An older state on screen is never written; the live board must be the one renamed.
          if (!name || name === from || get().viewing) return;
          // The board on screen changes in place (one undo step); the others are read, renamed, written.
          if ((get().doc.meta.project ?? '') === from) get().mutate((d) => ({ ...d, meta: { ...d.meta, project: name } }));
          const missed: string[] = [];
          try {
            for (const info of get().boards) {
              if ((info.project ?? '') !== from || info.id === get().doc.id) continue;
              // A board that cannot be written now (changed elsewhere meanwhile …) keeps its old name;
              // it is no reason to stop, nor a conflict of the board on screen.
              try {
                const doc = await b.load(info.id);
                if (!active()) return;
                if (doc && (doc.meta.project ?? '') === from) await b.save({ ...doc, meta: { ...doc.meta, project: name } });
              } catch (e) {
                console.warn(`[keito] ${info.title}: project not renamed`, e);
                missed.push(info.title);
              }
            }
          } finally {
            if (active()) {
              const boards = await b.list();
              if (active()) set({ boards });
            }
          }
          if (!active()) return;
          if (missed.length) void tell(`次のボードは案件名を変えられませんでした（ほかで更新中など）: ${missed.join('、')}`);
          clearTimeout(projectTimer);
          await target.local?.readProject();
        })),
      restoreUnsaved: () => {
        const [first] = get().unsaved;
        if (!first || get().viewing) return;
        void inStore(async () => {
          if (!isBrought(first)) {
            const { doc, leftOut } = broughtBack(first, get().doc);
            get().mutate(() => doc);
            brought = { kept: first, step: get().past.at(-1), leftOut };
          }
          if (brought?.leftOut) say('接続先が削除されているケーブルは復元できませんでした');
          await save.flush();
        });
      },
      discardUnsaved: () => {
        const [first, ...rest] = get().unsaved;
        if (!first) return;
        dropUnsaved(first.page, first.doc.id, backend?.folder);
        set({ unsaved: rest });
      },
      resolveConflict: (choice) =>
        void inStore(async (b, current) => {
          if (choice === 'overwrite') insist();
          const mine = get().doc;
          if (choice === 'overwrite') {
            await b.save(mine, true);
            if (!current()) return;
            save.setStored(mine);
            // Edits made while it was being written go out after it.
            if (get().doc !== mine) {
              set({ saving: 'saving' });
              void save.persist(get().doc);
            } else set({ saving: 'saved' });
            return void readProject();
          }
          const fresh = await b.load(mine.id);
          if (!current() || !fresh) return;
          const base = fitLegends(save.stored() ?? fresh);
          save.setStored(fresh);
          const shown = fitLegends(fresh);
          // What was changed on this page (during the read included) stays one undo away, on the version read in: it never takes back what was changed there.
          const here = get().doc;
          const steps = fingerprint(here) === fingerprint(base) ? [] : [mineOnto(base, here, shown)];
          // So does what was changed before earlier ones were read in, if not undone since.
          steps.unshift(...stillReloaded(get()).map((d) => mineOnto(base, d, shown)));
          unsent.clear();
          letGo++;
          adopt(shown, () => set({ doc: shown, past: steps, future: [], reloaded: steps, selection: selectedOn(shown), saving: 'saved' }));
          lookForUnsaved();
          void readProject();
        }),
      linkTo: (nodeId, to) =>
        target.devices ? target.devices.link(nodeId, { board: to.board, node: to.node.id }) : void inStore(async (b) => {
          if (get().viewing) return;
          const current = scope();
          const key = await shareKey(b, to);
          if (!current() || !key) return;
          const fresh = (get().others.find((d) => d.id === to.board)?.nodes.find((n) => n.id === to.node.id) as ShareNode | undefined) ?? to.node;
          // The other board's particulars win: it is the one being linked to.
          sharing(() => get().mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === nodeId && n.type === 'device' ? { ...takeFrom(n, fresh), shared: key, sharedAt: fresh.sharedAt } : n)) })));
        }),
      unlink: (nodeId) => (target.devices ? target.devices.unlink(nodeId) : get().mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === nodeId && n.type === 'device' ? { ...n, shared: undefined, sharedAt: undefined } : n)) }))),
      runOn: (nodeId, host) =>
        target.devices ? target.devices.runOn(nodeId, host && { board: host.board, node: host.node.id }) : void inStore(async (b) => {
          if (get().viewing) return;
          const current = scope();
          const key = host ? ((await shareKey(b, host)) ?? undefined) : undefined;
          if (!current() || (host && !key)) return;
          get().mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === nodeId && n.type === 'device' ? { ...n, runsOn: key } : n)) }));
          reconcile();
        }),
      deleteSharedDevice: (nodeId) => (target.devices ? void target.devices.remove(nodeId) : refuse()),
      openAt: (boardId, nodeId) => {
        if (loading && boardId === loading.id && boardId !== get().doc.id) return void (loading.node = nodeId);
        if (boardId === get().doc.id && beingDeleted(get())) return;
        loading = undefined;
        // A shared project's board is put on screen at once (see collab/tabs.ts).
        if (boardId === get().doc.id || (!target.local && target.boards.open(boardId))) return showAt(nodeId);
        void run(async (b) => void (await switchTo(b, boardId, nodeId)));
      },
      deleteBoard: (id) => {
        if (!target.boards.remove(id)) removeLocal(id);
      },
    };
  });

  const save = localSaving({ get: useStore.getState, set, backend: () => backend, active, scope, say, beforeFlush, beforeLeave, sendingShared, onlyTaken: (doc) => doc === taken, pickUp: () => void run(pickUp) });
  const edits = localEdits({ get: useStore.getState, set, checkpoint });

  /** The target of a board in this machine's store (see show): the boards folder, or this browser. */
  const localTarget: Target = {
    edits,
    saving: save,
    boards: { open: openLocal, remove: removeLocal, address: showInUrl },
    local: { run, changed, pickUp: () => void run(pickUp), readProject, reconcile },
    revisions: null,
    devices: null,
    keepImage: keepImageLocal,
    refusal: null,
    close: () => {},
  };
  let target: Target = localTarget;

  /** Select a node of the board on screen and, once the board has been fitted to the window, put it in the middle. */
  function showAt(nodeId: string): void {
    set({ selection: [nodeId] });
    frame(() => frame(() => centerOn(nodeId)));
  }

  /** Tell the user the board on screen does not take what was asked of it. */
  function refuse(): void {
    if (target.refusal) say(target.refusal);
  }

  /** Whether the board on screen takes a tool armed, or text typed in; the user is told when not. */
  function takes(what: EditKind): boolean {
    if (target.edits.takes(what)) return true;
    refuse();
    return false;
  }

  /** Run an action on the board in this machine's store (its history, its project); refused, and said, where it is kept elsewhere. */
  function inStore(fn: StoreAction): Promise<void> {
    if (target.local) return target.local.run(fn);
    refuse();
    return Promise.resolve();
  }

  /** Run an action on the history of the board, wherever it is kept. */
  const inHistory = (fn: StoreAction): Promise<void> => (target.revisions ? run(fn) : inStore(fn));

  /** Open a board of this machine's store in place of the one on screen. */
  function openLocal(id: string): boolean {
    void run(async (b, current) => {
      const result = await switchTo(b, id);
      if (result === 'stayed') showAddress(useStore.getState().doc.id);
      else if (result === 'unreadable') await reportUnreadable(b, current);
    });
    return true;
  }

  /** Delete a board of this machine's store; the one on screen gives way to the first that can be read, or a new one. */
  function removeLocal(id: string): boolean {
    const onScreen = () => !!target.local && id === useStore.getState().doc.id;
    const lock = () => {
      if (onScreen()) set({ deleting: id, editing: null });
    };
    void run(async (b) => {
      if (onScreen()) save.cancel();
      lock();
      const sending = onScreen() && (unsent.size > 0 || othersInFlight > 0 || mayBeOnlyHere());
      const removal = { id, sending, done: sending ? sendBeforeRemoval().then(() => b.remove(id)) : b.remove(id) };
      removing = removal;
      try {
        await removal.done;
      } catch (e) {
        if (useStore.getState().deleting === id) set({ deleting: null });
        if (onScreen()) {
          reconcile();
          const { doc } = useStore.getState();
          if (doc !== save.stored()) void save.persist(doc);
        }
        throw e;
      } finally {
        if (removing === removal) removing = undefined;
      }
      if (!active()) return;
      lock();
      if (onScreen()) {
        removed = id;
        save.setStored(useStore.getState().doc);
      }
      if (loading?.id === id) loading = undefined;
      try {
        const boards = await b.list();
        if (active()) set({ boards });
      } finally {
        // A deleted fellow of the project is no longer written to when something shared changes.
        set((s) => ({ boards: s.boards.filter((x) => x.id !== id), others: s.others.filter((d) => d.id !== id) }));
        replaceRemoved();
      }
    });
    return true;
  }

  function mayBeOnlyHere(): boolean {
    const s = useStore.getState();
    return s.doc.nodes.some((n) => canShare(n) && n.shared) && (reading !== 'done' || behind(s).length > 0);
  }

  function behind(s: State): Doc[] {
    const others = fellows(s);
    const project = catalog([s.doc, ...others]);
    return others.filter((d) => pull(d, project) !== d || editLost(s.doc, [d]));
  }

  async function sendBeforeRemoval(): Promise<void> {
    const current = scope();
    await othersWritten;
    if (current() && reading === 'failed') await readProject();
    while (current() && reading === 'pending') await readProject();
    const read = useStore.getState();
    if (current() && behind(read).length && !editLost(read.doc, fellows(read))) schedulePush();
    if (current()) await beforeFlush();
    const s = useStore.getState();
    const left = behind(s);
    if (current() && reading === 'done' && !left.length) return;
    if (s.saving === 'conflict' || (s.saving !== 'gone' && editLost(s.doc, left)))
      throw new Error('ほかの場所で更新されているため、ボードを削除しませんでした。先に上の「読み込む」か「この画面で上書き」を選んでください。');
    const why = left.length
      ? `共有機材の変更を${left.map((d) => `「${d.meta.title || '無題のボード'}」`).join('')}に反映できていないため`
      : 'ほかのボードを読み込めず、共有機材の変更を反映できたか確認できないため';
    throw new Error(`${why}、ボードを削除しませんでした。少し待ってからもう一度削除してください。`);
  }

  /** The deletion under way, for leaving its board to wait for. */
  let removing: { id: string; sending: boolean; done: Promise<void> } | undefined;
  /** The board on screen, once deleted by the user here. */
  let removed: string | undefined;

  /** Put the first board that can be read, or a new one, in place of the deleted one on screen, unless another is on its way there. */
  function replaceRemoved(): void {
    if (!active() || !removed || loading) return;
    void run(async (b, current) => {
      const request = { id: '' };
      loading = request;
      const superseded = () => !current() || loading !== request;
      try {
        for (const info of useStore.getState().boards) {
          request.id = info.id;
          const next = await loadWritten(b, info.id);
          if (superseded()) return;
          if (next) return show(next);
        }
        const next = emptyDoc();
        show(next);
        await save.persist(next);
      } finally {
        if (loading === request) loading = undefined;
      }
    });
  }

  /** A request to put a board on screen has ended, whether it did or not. */
  function endLoad(request: typeof loading): void {
    if (loading !== request) return;
    loading = undefined;
    replaceRemoved();
  }

  /** Deleted boards that can be put back (none before storage is connected). */
  const deletedBoards = async (): Promise<TrashedBoard[]> => (backend ? backend.trash() : []);

  /** Put a deleted board back and open it. Throws, in words for the user, when it cannot be. */
  async function restoreBoard(key: string): Promise<void> {
    const b = backend;
    const current = scope();
    if (!b) return;
    const id = await b.restore(key);
    if (!active()) return;
    const boards = await b.list();
    if (!active()) return;
    set({ boards });
    if (current()) useStore.getState().openLocalBoard(id);
  }

  /** Run a storage action; a failure is said, and marks the board unsaved only if it is. */
  async function run(fn: StoreAction): Promise<void> {
    if (!backend) return;
    const current = scope();
    try {
      await fn(backend, current);
    } catch (e) {
      if (!current()) return;
      // Written elsewhere since it was read here: the user settles it (see resolveConflict).
      if (e instanceof Conflict) return void save.enterConflict('conflict');
      console.error(e);
      // Something done alongside the board (a preset, a state of its history, opening another)
      // failed: said so, without calling a board that is saved unsaved.
      target.saving.failed();
      void tell(`うまくいきませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Give a state in the history of the board on screen a name. Its failure is said even once another
   * board is open, where `run` says nothing: a name given by hand is never lost unsaid.
   */
  async function naming(current: () => boolean, write: () => Promise<void>): Promise<void> {
    const title = useStore.getState().doc.meta.title || '無題のボード';
    try {
      await write();
    } catch (e) {
      if (current() || !active()) throw e;
      console.error(e);
      void tell(`「${title}」の履歴の名前を保存できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Automatic history. The board as last kept (or as it was opened) is `snapBase`; once editing
   * pauses, a board that differs from it goes into the history. The state it was opened in is kept
   * first, at the first edit, unless the history already ends with it.
   */
  let snapBase: Doc | null = null;
  let baseKept = false;
  /** Set while a board written elsewhere is taken in: that is no edit, and starts a new base. */
  let adopting = false;
  /** The opened state being put into the history, for anything that must wait for it. */
  let keeping: Promise<void> | null = null;
  let settleTimer: number | undefined;

  /**
   * Put `doc` into its board's history (thinning older unnamed states); returns the new list.
   * The change is described against `previous`, by default the state last kept.
   */
  async function snapshot(b: Backend, doc: Doc, extra: Partial<Revision> = {}, previous: Doc | null = snapBase): Promise<Revision[] | null> {
    // A state the history already ends with is not kept twice (unless it is being given a name).
    const current = useStore.getState().doc;
    if (!extra.name && current.id === doc.id && current.revisions?.at(-1)?.hash === fingerprint(doc)) {
      snapBase = doc;
      return current.revisions ?? null;
    }
    const before = previous?.id === doc.id ? previous : null;
    const entry = entryFor(doc, before, randomId(), { source: 'auto', ...extra });
    await b.saveRevision(doc.id, entry.id, drawingOf(doc));
    if (!active()) return null;
    let drop: string[] = [];
    let kept: Revision[] = [];
    await setRevisions(b, doc.id, (list) => {
      const out = thin([...list, entry]);
      drop = out.drop;
      kept = out.keep;
      return out.keep;
    });
    for (const id of drop) {
      if (!active()) return null;
      await b.removeRevision(doc.id, id).catch(() => {});
    }
    if (!active()) return null;
    if (doc.id === useStore.getState().doc.id) snapBase = doc;
    return kept;
  }

  /** What stays selected once `next` is the board: what it has, or all of it while an older state is on screen. */
  function selectedOn(next: Doc): string[] {
    const { selection, viewing } = useStore.getState();
    return stillIn(viewing?.doc ?? next, selection);
  }

  /** Put a board written elsewhere on screen as the new base of the history, without counting it an edit. */
  function adopt(shown: Doc, apply: () => void): void {
    adopting = true;
    try {
      apply();
    } finally {
      adopting = false;
    }
    snapBase = shown;
    baseKept = false;
  }

  /** Keep the board now if it changed since it was last kept (before leaving it, after a pause). */
  async function settle(b: Backend): Promise<void> {
    const current = scope();
    clearTimeout(settleTimer);
    // Only a board that changed since it was opened (or last kept) has anything to keep.
    const changed = () => {
      const { doc, ready, saving } = useStore.getState();
      return ready && !beingDeleted(useStore.getState()) && saving !== 'conflict' && !!snapBase && snapBase.id === doc.id && fingerprint(doc) !== fingerprint(snapBase);
    };
    if (!changed()) return;
    await keepBase(b);
    if (current() && changed()) await snapshot(b, useStore.getState().doc);
  }

  /** The state the board was opened in, into the history if it does not end with it already. */
  function keepBase(b: Backend): Promise<void> {
    if (keeping) return keeping;
    if (baseKept || !snapBase) return Promise.resolve();
    baseKept = true;
    const base = snapBase;
    const current = scope();
    const task = (async () => {
      const last = (useStore.getState().doc.revisions ?? []).at(-1);
      if (last?.hash === fingerprint(base)) return;
      // Described against the last state kept, which may be from long before (or from elsewhere).
      const previous = last ? await b.loadRevision(base.id, last.id).catch(() => null) : null;
      if (current()) await snapshot(b, base, {}, previous);
    })()
      // Not kept after all (the board not yet written, storage full …): tried again at the next edit.
      .catch((e) => {
        if (snapBase === base) baseKept = false;
        throw e;
      })
      .finally(() => { if (keeping === task) keeping = null; });
    keeping = task;
    return task;
  }

  /**
   * Run a step of the automatic history. Its failure (browser storage full …) is logged, never shown
   * as a failed save: the board itself is saved all the same.
   */
  async function quietly(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      console.warn('[keito] history not kept:', e);
    }
  }

  /** One state from the open board's history, as it was. */
  async function loadState(id: string): Promise<Doc | null> {
    if (target.revisions) return target.revisions.load(id);
    return backend ? backend.loadRevision(useStore.getState().doc.id, id) : null;
  }

  /** What restoring the shared board on screen to a state of its history does (see SharedHistory). */
  const planRestore = async (id: string): Promise<RestorePlan | null> => (await target.revisions?.planRestore(id)) ?? null;

  /** Restore the shared board on screen as planned, and show it (see SharedHistory). */
  async function restoreShared(plan: RestorePlan): Promise<'restored' | 'changed'> {
    const outcome = await target.revisions!.restore(plan);
    if (outcome === 'changed' || !active()) return outcome;
    const { viewing, exitRevision } = useStore.getState();
    if (viewing?.entry.id === plan.revision) exitRevision();
    const { orphaned } = restoreImpact(plan);
    say(`この時点に戻しました（⌘Z で戻せます）${orphaned.length ? `。共有機材がすでにないため、関連が外れた機材: ${orphaned.join('、')}` : ''}`);
    return outcome;
  }

  /**
   * Update a board's list of revisions once the files are written. The writes take a moment, and
   * by then another board may be open: the list then goes to the board it belongs to, on disk. One
   * written elsewhere between being read and written there is read again, `change` made to it anew.
   */
  async function setRevisions(b: Backend, board: string, change: (list: Revision[]) => Revision[]): Promise<void> {
    const onScreen = (): boolean => {
      const { doc } = useStore.getState();
      if (doc.id !== board) return false;
      target.edits.edit({ ...doc, revisions: change(doc.revisions ?? []) }, false);
      return true;
    };
    if (onScreen()) return;
    await inTurn(async () => {
      for (let tries = 1; ; tries++) {
        // It may have been opened again while this waited its turn.
        if (!active() || onScreen()) return;
        const saved = await b.load(board);
        if (!active()) return;
        if (!saved) throw new Gone();
        try {
          return await b.save({ ...saved, revisions: change(saved.revisions ?? []) });
        } catch (e) {
          if (!(e instanceof Conflict) || tries === REVISION_TRIES) throw e;
        }
      }
    });
  }

  /**
   * Start the open board's session afresh: what was last written, the base of its history, and no
   * save, retry or keeping pending from the board before (whatever was wrong with that one is not
   * this one's). Pending work belongs to the board that started it.
   */
  function resetSession(doc: Doc, shown: Doc): void {
    commitOperation();
    target.close();
    generation++;
    shownBoards++;
    loading = undefined;
    removed = undefined;
    clearTimeout(pushTimer);
    pushTimer = undefined;
    clearTimeout(rereadTimer);
    rereadTimer = undefined;
    rereads = 0;
    reading = 'pending';
    unsent.clear();
    taken = null;
    clearTimeout(projectTimer);
    save.reset(doc);
    viewRequest++;
    snapBase = shown;
    baseKept = false;
    keeping = null;
    clearTimeout(settleTimer);
  }

  /** Put a freshly loaded (or created) board on screen. */
  function show(doc: Doc): void {
    // The base is the board as shown (legends fitted), so fitting alone never reads as an edit.
    const shown = fitLegends(doc);
    resetSession(doc, shown);
    target = localTarget;
    const back = edits.takeUp(shown);
    adopt(shown, () => set({ doc: shown, viewing: null, deleting: null, past: back?.past ?? [], future: back?.future ?? [], reloaded: back?.reloaded ?? [], selection: [], editing: null, others: [], placing: null, saving: 'saved', saveError: null, collab: null }));
    showAddress(doc.id);
    if (back) set({ view: back.view });
    else frame(useStore.getState().fit);
    lookForUnsaved();
    void readProject();
  }

  /** Offer what earlier pages closed on and could not save of the board just read; what was saved after all is let go. */
  function lookForUnsaved(): void {
    if (!options.page || backend?.mode !== 'server') return;
    const { doc } = useStore.getState();
    const unsaved = unsavedOf(doc.id, backend.folder).filter((kept) => {
      const saved = wasSaved(kept, doc);
      if (saved) dropUnsaved(kept.page, doc.id, backend?.folder);
      return !saved;
    });
    set({ unsaved });
  }

  /**
   * Open a shared project's board in place of the board on screen, once the server has let this page
   * in and sent the project; whether it was. Turned away (no grant for the project, another schema)
   * or not reached, the board on screen stays and the user is told why. A project with no board
   * opens empty (see sharedTarget). Called off by `closed` until then.
   */
  async function openCollab(join: SharedJoin, closed?: AbortSignal): Promise<boolean> {
    const b = backend;
    const current = scope();
    if (!b) return false;
    // Not while starting: no board is on screen yet, only the empty one the page begins with.
    const starting = !save.stored();
    const request = starting ? loading : { id: join.project };
    loading = request;
    const superseded = () => !!closed?.aborted || !current() || (!starting && loading !== request);
    try {
      // Loaded only when a shared project is opened: Yjs and the provider stay out of the app's first load.
      const { joinProject } = await import('../collab/client');
      if (superseded()) return false;
      const device = options.device !== undefined ? options.device : b.device !== undefined ? b.device : browserDevice;
      // Not kept where the project is not (the desktop app): an unsent picture would outlive the edit that placed it.
      const project = joinProject(join, device, options.pictures !== undefined ? options.pictures : device === null ? null : browserPictures);
      try {
        await project.ready;
      } catch (e) {
        project.close();
        if (!superseded()) void tell(e instanceof Error ? e.message : String(e));
        return false;
      }
      if (superseded() || (!starting && !(await leaveWithTyping(superseded)))) {
        project.close();
        return false;
      }
      const was = useStore.getState();
      if (!starting) target.edits.keepSteps(was);
      resetSession(was.doc, was.doc);
      set({ deleting: null });
      const shared = sharedTarget(join.project, project, {
        get: useStore.getState,
        set,
        say,
        refuse,
        checkpoint,
        commitOperation,
        operating: () => !!operation,
        opened: (view) => {
          shownBoards++;
          showAddress(useStore.getState().doc.id);
          if (view) set({ view });
          else frame(useStore.getState().fit);
        },
        refused: (refusal) => leaveShared(refusalText(refusal)),
        keepLocally,
        openLocal: (id) => void openLocal(id),
        rejoin: () => void rejoin(join),
        watch: (hear) => useStore.subscribe(hear),
      });
      target = shared;
      shared.start();
      return true;
    } finally {
      if (!starting) endLoad(request);
    }
  }

  /** The boards of the project on screen, read from this machine's store once what is changed here is saved: asked again, they are the same to the byte. Rejects, in words for the user, when one cannot be read. */
  async function projectToShare(b: Backend): Promise<ProjectStart> {
    await boardTyping?.converting();
    boardTyping?.commit();
    if (!(await flushBeforeClose())) throw new Error('この端末に保存できていない変更があります');
    const { id, meta } = useStore.getState().doc;
    const title = meta.project.trim();
    const listed = (await b.list()).filter((info) => info.project?.trim() === title);
    if (!listed.some((info) => info.id === id)) throw new Error(`ボード「${meta.title}」を読み込めません`);
    const boards = await Promise.all(
      listed.map(async (info) => {
        const board = await b.load(info.id).catch(() => null);
        if (!board) throw new Error(`ボード「${info.title}」を読み込めません`);
        return fitLegends(board);
      }),
    );
    return { title, boards: boards.sort((x, y) => (x.id < y.id ? -1 : 1)) };
  }

  /**
   * Share the project on screen, one of this machine, where `join` leads to (a project prepared for
   * it), and open it there; whether it was. The boards here are only read: they stay as they are.
   * Called off by `closed`, or by another board put on screen: the server is not asked to start the
   * project any more, or, asked already, the project is not opened.
   */
  async function shareProject(join: SharedJoin, closed?: AbortSignal): Promise<boolean> {
    const b = backend;
    if (!b || !target.local) return false;
    const current = scope();
    const stopped = () => !current() || !!closed?.aborted;
    let asking = false;
    try {
      const { sendPictures, startSharing } = await import('../collab/startSharing');
      const asked = await sendPictures(join, await projectToShare(b), b.assetUrl, stopped);
      if (stopped()) return false;
      asking = true;
      await startSharing(join, asked);
    } catch (e) {
      if (active() && (asking || !stopped())) void tell(`${e instanceof Error ? e.message : String(e)}\n\n元の案件は変わっていません。`);
      return false;
    }
    if (!stopped() && (await openCollab(join, closed))) return true;
    if (active() && stopped()) void tell('共有は始まっています。開くには、「共有案件に参加…」に同じ参加リンクを貼ってください');
    return false;
  }

  /**
   * Leave a shared project that turned this page away while it was open (deleted …) for a board of
   * this machine (see backToLocal). The user is told why.
   */
  function leaveShared(why: string): void {
    backToLocal();
    void tell(`${why}。この端末のボードに戻ります。`);
  }

  /** Put a board of this machine on screen in place of a shared project: the one last shown here, else the first, else a new one. */
  function backToLocal(): void {
    const { boards } = useStore.getState();
    const last = localStorage.getItem(CURRENT);
    const back = boards.find((b) => b.id === last)?.id ?? boards[0]?.id;
    if (back) openLocal(back);
    else
      void run(async () => {
        const doc = emptyDoc();
        show(doc);
        await save.persist(doc);
      });
  }

  /**
   * Write a shared project's boards (as this page holds them) to this machine's store as new boards
   * of `project`: their ids, or null, the user told why, when they could not all be written.
   */
  async function keepLocally(docs: Doc[], project: string): Promise<string[] | null> {
    const b = backend;
    if (!b) return null;
    try {
      const ids: string[] = [];
      for (const d of docs) {
        const doc = { ...d, id: randomId(), meta: { ...d.meta, project }, revisions: undefined };
        await b.save(await externalize(readBoard(doc) ?? doc, b));
        ids.push(doc.id);
      }
      set({ boards: await b.list() });
      return ids;
    } catch (e) {
      void tell(`手元のボードにコピーできませんでした: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /**
   * Open a shared project anew from its server (by the join link last opened for it here: a new
   * invite, given since), in place of the one on screen; turned away again, a board of this machine
   * is put on screen instead.
   */
  async function rejoin(join: SharedJoin): Promise<void> {
    const current = scope();
    if (!(await openCollab(storedJoin(join.project) ?? join)) && current() && !loading) backToLocal();
  }

  /** Bring a part of the board to the middle of the view, zooming in if it would be too small to read. */
  function showRect(r: Rect): void {
    const { view } = useStore.getState();
    const el = document.getElementById('canvas');
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const fits = Math.min((width - 120) / Math.max(1, r.w), (height - 120) / Math.max(1, r.h));
    const k = Math.min(Math.max(view.k, 0.8), Math.max(fits, 0.2), 1.5);
    set({ view: { k, x: width / 2 - (r.x + r.w / 2) * k, y: height / 2 - (r.y + r.h / 2) * k } });
  }

  /**
   * Bring things (nodes, or lines by their two ends) into view when any of them is out of it: the
   * view moves to centre them, at the same zoom. Already in view, nothing moves.
   */
  function reveal(ids: string[]): void {
    const { view } = useStore.getState();
    const doc = shownDoc(useStore.getState());
    const want = new Set(ids);
    for (const e of doc.edges) if (want.has(e.id)) want.add(e.from.node).add(e.to.node);
    const rects = doc.nodes.filter((n) => want.has(n.id)).map(nodeRect);
    const el = document.getElementById('canvas');
    if (!rects.length || !el) return;
    const x0 = Math.min(...rects.map((r) => r.x));
    const y0 = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.w));
    const y1 = Math.max(...rects.map((r) => r.y + r.h));
    const { width, height } = el.getBoundingClientRect();
    const inView = x0 * view.k + view.x >= 0 && y0 * view.k + view.y >= 0 && x1 * view.k + view.x <= width && y1 * view.k + view.y <= height;
    if (inView) return;
    set({ view: { ...view, x: width / 2 - ((x0 + x1) / 2) * view.k, y: height / 2 - ((y0 + y1) / 2) * view.k } });
  }

  function centerOn(nodeId: string): void {
    const { view } = useStore.getState();
    const doc = shownDoc(useStore.getState());
    const n = doc.nodes.find((x) => x.id === nodeId);
    const el = document.getElementById('canvas');
    if (!n || !el) return;
    const r = nodeRect(n);
    const { width, height } = el.getBoundingClientRect();
    set({ view: { ...view, x: width / 2 - (r.x + r.w / 2) * view.k, y: height / 2 - (r.y + r.h / 2) * view.k } });
  }

  /** ⌘S, or "もう一度" after a failed write: what is pending is written now (it is otherwise written by itself). */
  const saveNow = (): Promise<void> => target.saving.saveNow();

  let noticeTimer = 0;
  /** Show a short word for a moment. */
  function say(text: string): void {
    clearTimeout(noticeTimer);
    set({ notice: shortcuts(text) });
    noticeTimer = window.setTimeout(() => set({ notice: null }), 4000);
  }

  /**
   * What goes out before a flush writes the board itself: the state it was opened in into its
   * history, and what is being written to other boards (shared things edited here, a project's new name).
   */
  async function beforeFlush(): Promise<void> {
    const current = scope();
    if (keeping) await keeping.catch(() => {});
    // Edits of shared things can only go to boards that are known.
    if (current() && unsent.size && reading !== 'done') await target.local?.readProject();
    // One more try now for a board that could not be written.
    if (current() && rereadTimer !== undefined) await push();
    while (current() && (pushTimer !== undefined || othersInFlight)) await (pushTimer === undefined ? othersWritten : push());
  }

  /**
   * The latest request to open a board, until its load ends or is cancelled: an earlier one that
   * finishes later is dropped.
   */
  let loading: { id: string; node?: string } | undefined;

  /** The id of the board being loaded, if any. */
  const boardLoading = (): string | undefined => loading?.id;

  /** Leave the board on screen: its state kept in the history, its changes written (or let go). */
  async function leave(): Promise<boolean> {
    commitOperation();
    const { doc } = useStore.getState();
    if (removing?.id === doc.id && (removing.sending || doc !== save.stored())) await removing.done.catch(() => {});
    if (removed === doc.id) return true;
    return target.saving.leave();
  }
  /** Leave the board on screen with the text being typed on it, anew for each change since it was as `left`; whether another may take its place now. */
  async function leaveWithTyping(superseded: () => boolean, left?: Doc): Promise<boolean> {
    for (;;) {
      if (useStore.getState().doc !== left) {
        if (!(await leave()) || superseded()) return false;
        left = useStore.getState().doc;
      }
      if (!target.local) return true;
      await boardTyping?.converting();
      if (superseded()) return false;
      boardTyping?.commit();
      if (useStore.getState().doc === left) return true;
      set({ selection: [] });
    }
  }
  async function beforeLeave(): Promise<void> {
    const b = backend;
    if (b) await quietly(() => settle(b));
  }

  /**
   * Leave the board on screen for another and show that one, the board left keeping its undo steps
   * and view for a return to it: 'shown'; 'stayed' when the user kept the one on screen;
   * 'superseded' when another board was asked for meanwhile (that one is shown, not this);
   * 'unreadable' when it cannot be read.
   */
  async function switchTo(b: Backend, id: string, node?: string): Promise<'shown' | 'stayed' | 'superseded' | 'unreadable'> {
    const request: NonNullable<typeof loading> = { id, node };
    loading = request;
    const current = scope();
    const superseded = () => !current() || loading !== request;
    try {
      for (;;) {
        const left = await leave();
        if (superseded()) return 'superseded';
        if (!left) return 'stayed';
        const beforeLoad = useStore.getState().doc;
        const doc = await loadWritten(b, id);
        if (superseded()) return 'superseded';
        if (!doc) return 'unreadable';
        // Not for a board of a shared project: it changes as others edit it, which would start the load over and over.
        const changedWhileLoading = target.local && useStore.getState().doc !== beforeLoad;
        if (changedWhileLoading) continue;
        const converted = target.local && boardTyping?.converting();
        if (converted) await converted;
        if (superseded()) return 'superseded';
        const beforeCommit = useStore.getState().doc;
        if (target.local) boardTyping?.commit();
        if (converted || useStore.getState().doc !== beforeCommit) {
          set({ selection: [] });
          continue;
        }
        target.edits.keepSteps(useStore.getState());
        show(doc);
        if (request.node) showAt(request.node);
        return 'shown';
      }
    } finally {
      endLoad(request);
    }
  }

  /** A board that could not be read (deleted elsewhere, or its file broken): the list follows, and the user is told. */
  async function reportUnreadable(b: Backend, current: () => boolean): Promise<void> {
    const replacing = !!removed || !current();
    const boards = await b.list();
    if (!active()) return;
    set({ boards });
    if (!current() && !replacing) return;
    if (!replacing) showAddress(useStore.getState().doc.id);
    void tell('そのボードを開けませんでした（ほかの場所で削除されたか、ファイルが読めない状態です）。');
  }

  // Keep the signal-type registry in step with the board on screen.
  if (options.page) {
    registerSignals(useStore.getState().doc.signals);
    subscribe((s, prev) => {
      const { signals } = shownDoc(s);
      if (signals !== shownDoc(prev).signals) registerSignals(signals);
    });
  }

  // A tool the board's kind does not offer (left armed from another board, or before the kind
  // changed) goes back to selecting: its button is not even on the toolbar.
  subscribe((s) => {
    if (s.tool !== 'select' && s.tool !== 'pan' && !KINDS[shownDoc(s).kind ?? 'system']?.tools.includes(s.tool)) set({ tool: 'select' });
  });

  subscribe((s, prev) => target.local?.changed(s, prev));

  // What was brought back is let go of only once the store has it, however long that takes.
  subscribe((s) => {
    if (!brought || brought.leftOut || s.saving !== 'saved' || s.doc !== save.stored() || !isBrought(s.unsaved[0])) return;
    const { kept } = brought;
    brought = null;
    dropUnsaved(kept.page, kept.doc.id, backend?.folder);
    set({ unsaved: s.unsaved.filter((x) => x !== kept) });
    say('保存されていなかった変更を復元しました（⌘Z で戻せます）');
  });

  /** What follows in this machine's store from a change on screen. */
  function changed(s: State, prev: State): void {
    if (beingDeleted(s)) return;
    keepHistory(s, prev);
    stampShared(s, prev);
    followProject(s, prev);
    save.autosave(s, prev);
  }

  /** History: the opened state is kept at the first edit, the edited one once editing pauses. */
  function keepHistory(s: State, prev: State): void {
    if (!s.ready || adopting || s.doc === prev.doc || s.doc.id !== prev.doc.id || !backend) return;
    const b = backend;
    if (!baseKept) void quietly(() => keepBase(b));
    clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => void quietly(() => settle(b)), SETTLE_MS);
  }

  /**
   * Sharing between the boards of a project (see shared.ts). The other boards are read when a board
   * is opened, and whenever one of them is written. What differs then is brought alike (reconcile):
   * the open board takes in what they have newer, and they are written what it has newer. A shared
   * thing edited here is marked as the newest.
   */
  /** The shared things edited here, by key, until every other board has the edit. */
  const unsent = new Map<string, SharedEdit>();
  /** How many times the edits made here were let go of for the version written elsewhere: a write under way stops. */
  let letGo = 0;
  /** The board as it is after taking in from the others alone: unsaved, but with no edit of the user's in it. */
  let taken: Doc | null = null;
  /** Which of the undo steps are still those left by reading in the version written elsewhere (see State.reloaded); undone and redone, a step is a copy, its shared devices marked as changed anew. */
  function stillReloaded({ past, reloaded }: State): Doc[] {
    const print = (d: Doc): string => fingerprint({ ...d, nodes: d.nodes.map((n) => ('sharedAt' in n ? { ...n, sharedAt: 0 } : n)) });
    return past.filter((d, i) => reloaded[i] && (d === reloaded[i] || print(d) === print(reloaded[i])));
  }
  let sharingNow = false;
  /** Changes made by sharing itself (taking in, linking): no edit of the shared particulars. */
  function sharing(fn: () => void): void {
    sharingNow = true;
    try {
      fn();
    } finally {
      sharingNow = false;
    }
  }

  /** Boards read as they are stored, by id (those not found left out): what the project's export takes beside `others`. */
  async function loadBoards(ids: string[]): Promise<Doc[]> {
    const b = backend;
    if (!b) return [];
    const docs = await Promise.all(ids.map((id) => b.load(id).catch(() => null)));
    return docs.filter((d): d is Doc => !!d);
  }

  let projectRead = 0;
  /** How far the other boards of the project are read, 'failed' with some left out: until all are, none missing an edit made here says nothing. */
  let reading: 'pending' | 'failed' | 'done' = 'pending';
  async function readProject(): Promise<void> {
    const b = backend;
    const current = scope();
    if (!b) return;
    const doc = useStore.getState().doc;
    const project = doc.meta.project?.trim();
    const ticket = ++projectRead;
    const others: Doc[] = [];
    let failed = false;
    if (project)
      for (const info of useStore.getState().boards) {
        if (info.id === doc.id || (info.project ?? '').trim() !== project) continue;
        const d = await b.load(info.id).catch(() => {
          failed = true;
          return null;
        });
        if (!current()) return;
        if (d && (d.meta.project ?? '').trim() === project) others.push(d);
      }
    // Another board opened (or another read started) meanwhile: this one is out of date.
    if (!current() || ticket !== projectRead || useStore.getState().doc.id !== doc.id) return;
    reading = failed ? 'failed' : 'done';
    set({ others });
    if (failed) rereadLater();
    reconcile();
  }

  /** The boards of the project other than the open one, as last read; none of the project it has just left. */
  function fellows({ doc, others }: State): Doc[] {
    const project = doc.meta.project?.trim();
    return project ? others.filter((d) => d.meta.project?.trim() === project) : [];
  }

  /** Bring the shared things of the open board and the others alike, as far as the user is not typing or being asked: tried again after. */
  function reconcile(): void {
    const s = useStore.getState();
    if (!s.ready || s.editing || s.saving === 'conflict' || s.saving === 'gone') return;
    forgetReplaced();
    if (editLost(s.doc, fellows(s))) return save.enterConflict('conflict');
    pullIn();
    const now = useStore.getState();
    const project = catalog([now.doc, ...fellows(now)]);
    if (fellows(now).some((d) => pull(d, project) !== d)) return schedulePush();
    if (reading !== 'done') return;
    rereads = 0;
    // Whoever wrote them there, the edits every other board has are sent.
    const copies = catalog(fellows(now));
    unsent.forEach((edit, key) => !copies.some((e) => e.node.shared === key && lacks(e.node, edit)) && unsent.delete(key));
  }

  /** An edit is the user's no more once the open board's copies are without it: the device was linked anew, and has another board's particulars. */
  function forgetReplaced(): void {
    const copies = catalog([useStore.getState().doc]);
    unsent.forEach((edit, key) => {
      const here = copies.filter((e) => e.node.shared === key);
      if (here.length && here.every((e) => lacks(e.node, edit))) unsent.delete(key);
    });
  }

  /** Whether an edit of a shared thing made here is still to reach another board, or held back until a conflict is settled. */
  function sendingShared(): boolean {
    const s = useStore.getState();
    if (!unsent.size) return false;
    if (reading !== 'done') return true;
    return fellows(s).length > 0 && (s.saving === 'conflict' || pushTimer !== undefined || rereadTimer !== undefined || othersInFlight > 0);
  }

  /** Whether one of the boards written elsewhere has a shared thing changed since it was edited here, without the edit: taking it in would lose the edit. */
  function editLost(doc: Doc, written: Doc[]): boolean {
    const theirs = catalog(written);
    return doc.nodes.some((n) => {
      const edit = canShare(n) && n.shared ? unsent.get(n.shared) : undefined;
      return !!edit && theirs.some((e) => e.node.shared === edit.now.shared && (e.node.sharedAt ?? 0) >= (edit.now.sharedAt ?? 0) && lacks(e.node, edit));
    });
  }

  /** The user keeps this page's version: its edits of shared things are the newest again. */
  function insist(): void {
    forgetReplaced();
    const { doc } = useStore.getState();
    const newer = catalog(fellows(useStore.getState())).filter((e) => e.node.shared && unsent.has(e.node.shared));
    const at = Math.max(Date.now(), ...newer.map((e) => (e.node.sharedAt ?? 0) + 1));
    const nodes = doc.nodes.map((n) => (canShare(n) && n.shared && unsent.has(n.shared) ? { ...n, sharedAt: at } : n));
    if (unsent.size) sharing(() => set({ doc: { ...doc, nodes } }));
    unsent.forEach((edit, key) => unsent.set(key, { ...edit, now: { ...edit.now, sharedAt: at } }));
  }

  /** Take in what the other boards of the project have newer. The undo steps take in what changed there and no more: undoing never brings an old name back, and still takes back what was changed here. */
  function pullIn(): void {
    const s = useStore.getState();
    const entries = catalog([s.doc, ...fellows(s)]);
    const next = pull(s.doc, entries);
    if (next === s.doc) return;
    const doc = fitLegends(next);
    const fix = (d: Doc): Doc => takeNews(d, s.doc, doc);
    const put = () => sharing(() => set({ doc, past: s.past.map(fix), future: s.future.map(fix), reloaded: s.reloaded.map(fix) }));
    if (s.doc !== save.stored() && s.doc !== taken) return put();
    taken = doc;
    // Nothing for the history either, unless edits made here are still to be kept in it.
    if (snapBase && fingerprint(snapBase) === fingerprint(s.doc)) adopt(doc, put);
    else put();
  }

  /** The shared key of a node of the project, given one (and written to its board) if it has none yet. */
  async function shareKey(b: Backend, entry: Entry): Promise<string | null> {
    const current = scope();
    if (entry.node.shared) return entry.node.shared;
    const key = newKey();
    const s = useStore.getState();
    if (entry.board === s.doc.id) {
      sharing(() => s.updateNode(entry.node.id, { shared: key, sharedAt: Date.now() }, false));
      return key;
    }
    try {
      const next = await inTurn(async () => {
        const d = await b.load(entry.board);
        const n = d?.nodes.find((x) => x.id === entry.node.id);
        if (!current() || !d || n?.type !== 'device') return null;
        if (n.shared) return d;
        const given: Doc = { ...d, nodes: d.nodes.map((x) => (x.id === n.id ? { ...x, shared: key, sharedAt: Date.now() } : x)) };
        await b.save(given);
        return given;
      });
      if (!current() || !next) return null;
      set((st) => ({ others: st.others.map((o) => (o.id === next.id ? next : o)) }));
      return (next.nodes.find((x) => x.id === entry.node.id) as ShareNode).shared ?? null;
    } catch (e) {
      if (!current()) return null;
      // The other board could not be written (changed elsewhere just now …): that is not this board's conflict.
      console.warn('[keito] could not share with', entry.boardTitle, e);
      void tell(`「${entry.boardTitle}」に書き込めませんでした。少し待ってからもう一度試してください。`);
      return null;
    }
  }

  let pushTimer: number | undefined;
  /** The latest of the writes to boards not on screen (see inTurn), settled once all sent so far are done. */
  let othersWritten: Promise<void> = Promise.resolve();
  let othersInFlight = 0;
  /**
   * Run a write to boards not on screen (shared things and their keys, a project's new name) once
   * those sent before it are done: each reads the boards as the one before left them. The board on
   * screen is not left until they are (see beforeFlush), so none is opened as it was before a write
   * still under way.
   */
  function inTurn<T>(write: () => Promise<T>): Promise<T> {
    othersInFlight++;
    const done = othersWritten.then(write).finally(() => othersInFlight--);
    othersWritten = done.then(() => {}, () => {});
    return done;
  }

  /** Read a board to put on screen (see tryLoad) as the writes sent to boards not on screen leave it, those sent during the read too. */
  async function loadWritten(b: Backend, id: string): Promise<Doc | null> {
    for (;;) {
      const written = othersWritten;
      await written;
      const doc = await tryLoad(b, id);
      if (written === othersWritten) return doc;
    }
  }

  function schedulePush(): void {
    clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => void push(), 800);
  }

  /** Write the shared things edited here through to the other boards, once those sent before are written. */
  function push(): Promise<void> {
    clearTimeout(pushTimer);
    clearTimeout(rereadTimer);
    pushTimer = rereadTimer = undefined;
    return inTurn(pushOut).catch((e) => console.warn('[keito] shared changes not written', e));
  }

  /** Write the shared things edited here through to the other boards of the project. */
  async function pushOut(): Promise<void> {
    const b = backend;
    const s = useStore.getState();
    // While the user is being asked which version stays, neither is written anywhere.
    if (!b || s.saving === 'conflict') return;
    const current = scope();
    const project = s.doc.meta.project?.trim();
    const entries = catalog([s.doc, ...fellows(s)]);
    const seen = new Map<string, Doc | null>();
    const before = letGo;
    let failed = false;
    for (const d of fellows(s)) {
      try {
        // Read anew, so as not to write over a change made to it elsewhere meanwhile; one deleted
        // elsewhere, or moved to another project, is left alone.
        const fresh = await b.load(d.id);
        // Asked meanwhile which version stays, or the other one taken: what this one had goes no further.
        if (!current() || letGo !== before || useStore.getState().saving === 'conflict') return;
        if (!fresh || fresh.meta.project?.trim() !== project) {
          seen.set(d.id, null);
          continue;
        }
        const next = pull(fresh, entries);
        if (next !== fresh) await b.save(next);
        seen.set(d.id, next);
      } catch (e) {
        console.warn(`[keito] ${d.meta.title}: shared change not written`, e);
        failed = true;
      }
    }
    if (!current()) return;
    // The list may have been read anew meanwhile: only the boards seen here change in it.
    const found = (d: Doc | null | undefined): d is Doc => !!d;
    set((st) => ({ others: st.others.map((d) => (seen.has(d.id) ? seen.get(d.id) : d)).filter(found) }));
    if (failed || reading === 'failed') return rereadLater();
    if (reading === 'pending') return;
    reconcile();
  }

  let rereadTimer: number | undefined;
  let rereads = 0;
  /** A board that could not be written (the folder busy, written elsewhere at that moment) is read and brought alike a little later, longer each time. */
  function rereadLater(): void {
    clearTimeout(rereadTimer);
    rereadTimer = window.setTimeout(() => {
      rereadTimer = undefined;
      void target.local?.readProject();
    }, Math.min(2_000 * 2 ** rereads++, 60_000));
  }

  /** A shared thing edited here (by hand, undo, the text panel …) becomes the newest version of it. */
  function stampShared(s: State, prev: State): void {
    if (!s.ready || adopting || sharingNow || s.doc === prev.doc || s.doc.id !== prev.doc.id) return;
    const next = stamp(prev.doc, s.doc, Date.now());
    if (next === s.doc) return;
    const before = new Map(prev.doc.nodes.filter(canShare).map((n) => [n.id, n]));
    for (const n of next.nodes) {
      const was = before.get(n.id);
      if (canShare(n) && n.shared && was?.shared === n.shared && was.sharedAt !== n.sharedAt) unsent.set(n.shared, { was: unsent.get(n.shared)?.was ?? was, now: n });
    }
    sharing(() => set({ doc: next }));
    schedulePush();
  }

  let projectTimer: number | undefined;
  /** The board moved to another project (or into one): its fellows are others now. */
  function followProject(s: State, prev: State): void {
    if (s.doc.id !== prev.doc.id || (s.doc.meta.project ?? '') === (prev.doc.meta.project ?? '')) return;
    projectRead++;
    reading = 'pending';
    clearTimeout(projectTimer);
    projectTimer = window.setTimeout(() => void readProject(), 600);
  }

  /** Store a picture for the current board; returns the `src` an image node should keep (see Target.keepImage). */
  const storeImage = (dataUrl: string): Promise<string> => target.keepImage(dataUrl);
  async function keepImageLocal(dataUrl: string): Promise<string> {
    const b = backend;
    const current = scope();
    const id = useStore.getState().doc.id;
    if (!b || !b.assets) return dataUrl;
    // The board's folder must exist before a picture can go into it.
    if (!useStore.getState().boards.some((b) => b.id === useStore.getState().doc.id)) await save.flush();
    return current() ? b.putAsset(id, dataUrl) : dataUrl;
  }

  /** A board read, or nothing when it cannot be (gone, or its file broken): one bad board never stops the rest. */
  async function tryLoad(b: Backend, id: string): Promise<Doc | null> {
    try {
      return await b.load(id);
    } catch (e) {
      console.warn(`[keito] ${id}: could not be read`, e);
      return null;
    }
  }

  /** First run against the on-disk store: carry over the boards this browser was keeping. */
  async function migrate(b: Backend): Promise<void> {
    if (b.mode !== 'server' || localStorage.getItem('keito:migrated')) return;
    const have = new Set((await b.list()).map((x) => x.id));
    for (const doc of localBoards()) {
      if (!active()) return;
      // One that cannot be carried over (an id the folder cannot take …) stays in the browser.
      if (!have.has(doc.id)) {
        try {
          const next = await externalize(doc, b);
          if (!active()) return;
          await b.save(next);
        } catch (e) {
          console.warn(`[keito] ${doc.meta.title}: not carried over`, e);
        }
      }
    }
    // The browser copies are left in place as a backup.
    if (!active()) return;
    localStorage.setItem('keito:migrated', new Date().toISOString());
  }

  /**
   * Connect to storage and load the board named in the URL (or the last one used). The desktop app
   * hands in its own store; in a browser it is found (see connect).
   */
  async function boot(given?: Backend, opening?: SharedJoin): Promise<void> {
    if (!active()) return;
    const current = scope();
    try {
      const b = await connect(given, !!options.page);
      if (!active()) return;
      backend = b;
      if (options.page) await migrate(b);
      if (!active()) return;
      let boards = await b.list();
      if (!active()) return;
      const wanted = options.page ? boardInUrl() ?? localStorage.getItem(CURRENT) : null;
      let doc = wanted ? await tryLoad(b, wanted) : null;
      if (!active()) return;
      for (const info of boards) {
        if (doc) break;
        doc = await tryLoad(b, info.id);
        if (!active()) return;
      }
      // Boards there, and none of them could be read: never taken for a first run (the sample project
      // would be written in among them). The page says so and stays empty until reloaded.
      if (!doc && boards.length) throw new Error(`ボードを ${boards.length} 枚見つけましたが、どれも読み込めませんでした`);
      // A first run: the sample project, opened on its system diagram.
      if (!doc) {
        const docs = sampleBoards();
        for (const d of [...docs].reverse()) {
          if (!active()) return;
          await b.save(d);
        }
        doc = docs[0];
        boards = await b.list();
        if (!active()) return;
      }
      const presets = await b.loadPresets().catch(() => []);
      if (!active()) return;
      set({ boards, mode: b.mode, ready: true, presets });
      listen(b);
      if (!current()) return;
      const shared = !!opening && (await openCollab(opening));
      if (!current() || shared) return;
      show(doc);
    } catch (e) {
      if (!current()) return;
      console.error(e);
      set({ ready: true, saving: 'error' });
      void tell(`ボードを開けませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Following a link or the back button to another board.
  onWindow('hashchange', () => {
    const id = boardInUrl();
    if (id && useStore.getState().ready) useStore.getState().openLocalBoard(id);
  });

  /** Take in the board as another writer left it, if nothing here is waiting to be saved. */
  async function pickUp(b: Backend): Promise<void> {
    const current = scope();
    const s = useStore.getState();
    if (!s.ready) return;
    // Unsaved edits here (or text being typed) and a change on disk: the user decides which stays.
    if (s.editing || (s.doc !== save.stored() && s.doc !== taken)) return void save.enterConflict('conflict');
    const fresh = await b.load(s.doc.id);
    if (!current() || !fresh) return;
    // Reading it took the version on disk as the one to write on next. Something changed here
    // meanwhile must not go out over a change made elsewhere: the user decides which stays. (When the
    // disk holds what this page last wrote, there is nothing to decide.)
    const stored = save.stored();
    if (useStore.getState().doc !== s.doc) return stored && sameBoard(fresh, stored) ? save.setStored(stored) : save.enterConflict('conflict');
    if (editLost(s.doc, [fresh])) return save.enterConflict('conflict');
    if (sameBoard(fresh, s.doc)) {
      save.setStored(s.doc);
      return set({ saving: 'saved' });
    }
    save.setStored(fresh);
    const shown = fitLegends(fresh);
    // The board as written elsewhere is the new base; it goes into the history at the next edit here.
    adopt(shown, () => {
      // The history was made on the version just replaced: undoing into it would write that old
      // version back over what was saved elsewhere. It starts over from the version read in, unless
      // that has nothing new but shared devices, which the history takes in. What was changed here
      // before the last version was read in is made to this one in its turn.
      const news = (list: Doc[]): Doc[] => (alikeButShared(s.doc, shown) ? list.map((d) => takeNews(d, s.doc, shown)) : []);
      const again = s.past.length > 0 && stillReloaded(s).length === s.past.length;
      const past = again ? s.past.map((d) => mineOnto(s.doc, d, shown)) : news(s.past);
      set({ doc: shown, selection: selectedOn(shown), past, future: news(s.future), reloaded: again ? past : news(s.reloaded), saving: 'saved' });
    });
    lookForUnsaved();
    reconcile();
  }

  // Coming back to the tab: pick up what another tab (or an edit to the file) saved meanwhile.
  onWindow('focus', () => {
    const s = useStore.getState();
    // Coming back with nothing unsaved: just look. A conflict is only claimed when something changed.
    if (s.ready && !s.editing && s.doc === save.stored()) target.local?.pickUp();
    // Other boards may have changed too (another tab, browser storage has no events): new ones,
    // other titles or projects for the tabs, and the project's boards themselves.
    if (s.ready)
      void run(async (b, current) => {
        const boards = await b.list();
        if (!active()) return;
        set({ boards });
        if (current()) await target.local?.readProject();
      });
  });

  /**
   * Hear about boards written elsewhere (the command line, an edit to the file) as it happens: the
   * open board is read in again, and the list of boards follows new ones and new titles.
   */
  function listen(b: Backend): void {
    unwatch = b.watch?.((news) => {
      const current = scope();
      const s = useStore.getState();
      if (target.local && news.id === s.doc.id) {
        if (save.storedAt() !== news.serial) target.local.pickUp();
      } else
        void b.list().then((boards) => {
          if (!active()) return;
          set({ boards });
          if (!current()) return;
          // A board of this project changed (or joined it): what is shared may have changed with it.
          const project = useStore.getState().doc.meta.project?.trim();
          const info = boards.find((x) => x.id === news.id);
          if (project && (info?.project?.trim() === project || useStore.getState().others.some((d) => d.id === news.id))) void target.local?.readProject();
        }, () => {});
    });
  }

  /**
   * Write what is unsaved now, before the app is closed: whether it all went (the desktop app waits
   * for this before letting its window go).
   */
  const flushBeforeClose = (): Promise<boolean> => target.saving.flush();

  onWindow('beforeunload', (e) => {
    commitOperation();
    if (!target.saving.closing()) return;
    e.preventDefault();
    e.returnValue = '';
  });
  onWindow('pagehide', () => target.saving.exit());

  /** What was copied, and from which board (and project); `pictures`: those of the shared project it was copied from. */
  let clipboard: { nodes: Node[]; edges: Edge[]; board: string; project: string; pictures: SharedPictures | null } | null = null;

  /** Copy the selected nodes (and the lines between them); false when no node is selected. */
  function copySelection(): boolean {
    const { selection, collab } = useStore.getState();
    const doc = shownDoc(useStore.getState());
    const ids = new Set(selection);
    const nodes = doc.nodes.filter((n) => ids.has(n.id));
    if (!nodes.length) return false;
    const pictures = collab?.pictures ?? null;
    // Asked for now: once the project is left for the board they are pasted on, they no longer can be.
    for (const n of nodes) {
      const name = pictureOf(n);
      if (name) void pictures?.read(name).catch(() => {});
    }
    clipboard = { nodes, edges: doc.edges.filter((e) => ids.has(e.from.node) && ids.has(e.to.node)), board: doc.id, project: doc.meta.project?.trim() ?? '', pictures };
    return true;
  }

  /**
   * Copies of the given nodes, and the lines between them, `offset` down and right of them and
   * selected; right on top, what an Alt-drag moves away, leaving the originals. The clipboard is left
   * alone. `record` makes them an undo step of their own; else the caller keeps the step (the drag's).
   * Says which copy is which: node and line ids, old → new.
   */
  function duplicateInPlace(ids: string[], offset = 0, record = false): Map<string, string> {
    if (!takes('copying')) return new Map();
    const s = useStore.getState();
    const keep = new Set(ids);
    const taken = allIds(s.doc);
    const map = new Map<string, string>();
    // A copy on its own board is another thing: the second PC is not the first.
    const nodes = s.doc.nodes
      .filter((n) => keep.has(n.id))
      .map((n) => {
        const id = freshId(taken, prefixOf(n.id));
        map.set(n.id, id);
        return { ...n, id, x: n.x + offset, y: n.y + offset, ...('shared' in n ? { shared: undefined, sharedAt: undefined } : {}) } as Node;
      });
    const edges = s.doc.edges
      .filter((e) => keep.has(e.from.node) && keep.has(e.to.node))
      .map((e) => {
        const id = freshId(taken, 'e');
        map.set(e.id, id);
        const from = { ...e.from, node: map.get(e.from.node)! };
        const to = { ...e.to, node: map.get(e.to.node)! };
        return { ...e, id, from, to, ...(e.route && { route: e.route.map((p) => ({ x: p.x + offset, y: p.y + offset })) }) };
      });
    s.mutate((d) => ({ ...d, nodes: [...d.nodes, ...nodes], edges: [...d.edges, ...edges] }), record);
    s.select(nodes.map((n) => n.id));
    return map;
  }

  /**
   * ⌘D: copies of the selected nodes (and the lines between them) a little down and right, selected,
   * as one step. The clipboard is left alone: what ⌘C copied is still what ⌘V pastes, and with no
   * node selected nothing happens (rather than pasting whatever was copied before).
   */
  function duplicateSelection(offset = 30): void {
    const s = useStore.getState();
    const ids = s.selection.filter((id) => s.doc.nodes.some((n) => n.id === id));
    if (ids.length) duplicateInPlace(ids, offset, true);
  }

  /**
   * Paste (or duplicate) with fresh ids, keeping the cables between the copied nodes. The copies go a
   * little down and right of the originals; where that is out of view (another board, a part scrolled
   * away), they go to the middle of the view instead. Pictures of a shared project pasted outside it
   * are kept for the board first (see carry.ts), those that cannot be left out, the user told why.
   */
  async function pasteClipboard(): Promise<void> {
    const copied = clipboard;
    if (!copied || !takes('copying')) return;
    let carried: Carried | null = null;
    const { pictures } = copied;
    if (pictures && pictures.home !== useStore.getState().collab?.pictures.home && copied.nodes.some(pictureOf)) {
      const calledOff = drawingScope();
      // Checked before each is kept too: the board on screen by then would be given pictures it has no use for.
      carried = await carryPictures(copied.nodes, pictures, async (dataUrl) => (calledOff() ? dataUrl : storeImage(dataUrl)));
      if (!active()) return;
      if (calledOff()) return say(`${calledOff()}ため、貼り付けを取りやめました`);
    }
    const s = useStore.getState();
    const offset = pasteShift(copied.nodes, s.view);
    const taken = allIds(s.doc);
    const map = new Map<string, string>();
    // Pasted onto another board of the project, a shared thing stays the same thing; a copy on its
    // own board (or elsewhere) is another one: the second PC is not the first. A board that holds no
    // links to other boards (a shared project's, so far) would turn the whole paste away for one.
    const links = target.edits.takes('links');
    const pins = target.edits.takes('pins');
    const project = s.doc.meta.project?.trim() ?? '';
    const same = links && copied.board !== s.doc.id && !!project && copied.project === project;
    const here = new Set(s.doc.nodes.map((n) => ('shared' in n ? n.shared : undefined)).filter(Boolean));
    const nodes = copied.nodes.map((n) => {
      const id = freshId(taken, prefixOf(n.id));
      map.set(n.id, id);
      const keep = same && 'shared' in n && !!n.shared && !here.has(n.shared);
      const unlinked = {
        ...('shared' in n && !keep ? { shared: undefined, sharedAt: undefined } : {}),
        ...('runsOn' in n && !links ? { runsOn: undefined } : {}),
        ...('on' in n && !pins ? { on: undefined } : {}),
      };
      return { ...n, id, x: n.x + offset.x, y: n.y + offset.y, ...unlinked } as Node;
    });
    const edges = copied.edges.map((e) => ({
      ...e,
      id: freshId(taken, 'e'),
      from: { ...e.from, node: map.get(e.from.node)! },
      to: { ...e.to, node: map.get(e.to.node)! },
      route: e.route?.map((p) => ({ x: p.x + offset.x, y: p.y + offset.y })),
    }));
    const put = carried ? withCarried({ nodes, edges }, carried) : { nodes, edges };
    if (carried?.lost.size) void tell(`画像 ${carried.lost.size} 枚を貼り付けられませんでした。\n${lostWhy(carried)}`);
    if (!put.nodes.length) return;
    s.mutate((d) => ({ ...d, nodes: [...d.nodes, ...put.nodes], edges: [...d.edges, ...put.edges] }));
    // Checked after, not before: only the board knows what it turns away (a picture onto a shared board …).
    if (!useStore.getState().doc.nodes.some((n) => n.id === put.nodes[0].id)) return;
    s.select(put.nodes.map((n) => n.id));
    // With the pictures as they were copied, for the next board pasted on; what is copied is changed
    // in place, so that a paste waiting for its pictures goes on from this one.
    [copied.nodes, copied.edges] = [nodes, edges];
  }

  /** Copy the whole board on screen into a new one of this machine, and open that; called off once the board is left for another. */
  async function duplicateBoard(): Promise<void> {
    const current = boardScope();
    const { collab, newBoard } = useStore.getState();
    const doc = shownDoc(useStore.getState());
    const whole = await inlineImages(doc);
    const carried = collab && (await carryPictures(whole.nodes, collab.pictures));
    if (!active()) return;
    if (!current()) return say('ボードを切り替えたため、複製を取りやめました');
    newBoard({ ...(carried ? withCarried(whole, carried) : whole), id: randomId(), meta: { ...doc.meta, title: `${doc.meta.title} のコピー` } });
    if (carried?.lost.size) void tell(`画像 ${carried.lost.size} 枚を、複製したボードに入れられませんでした。\n${lostWhy(carried)}`);
  }

  /** How far pasted copies move from what was copied: 30 down and right, or into the middle of the view. */
  function pasteShift(nodes: Node[], view: View): { x: number; y: number } {
    const step = { x: 30, y: 30 };
    const el = document.getElementById('canvas');
    if (!el || !nodes.length) return step;
    const rects = nodes.map(nodeRect);
    const x0 = Math.min(...rects.map((r) => r.x)) + step.x;
    const y0 = Math.min(...rects.map((r) => r.y)) + step.y;
    const x1 = Math.max(...rects.map((r) => r.x + r.w)) + step.x;
    const y1 = Math.max(...rects.map((r) => r.y + r.h)) + step.y;
    const { width, height } = el.getBoundingClientRect();
    // In view if its middle is: a large copy may well stick out at the edges.
    const cx = ((x0 + x1) / 2) * view.k + view.x;
    const cy = ((y0 + y1) / 2) * view.k + view.y;
    if (cx >= 0 && cx <= width && cy >= 0 && cy <= height) return step;
    const mx = (width / 2 - view.x) / view.k;
    const my = (height / 2 - view.y) / view.k;
    return { x: snap(mx - (x0 + x1 - 2 * step.x) / 2), y: snap(my - (y0 + y1 - 2 * step.y) / 2) };
  }

  /**
   * Bring the selected nodes in front of the others, or send them behind (the order they are drawn
   * in). Areas stay behind what they hold whatever their order: this sorts areas among areas.
   */
  function restack(where: 'front' | 'back'): void {
    const s = useStore.getState();
    const ids = new Set(s.selection);
    const picked = s.doc.nodes.filter((n) => ids.has(n.id));
    if (!picked.length) return;
    const rest = s.doc.nodes.filter((n) => !ids.has(n.id));
    s.setDoc({ ...s.doc, nodes: where === 'front' ? [...rest, ...picked] : [...picked, ...rest] }, true, ids);
  }

  function align(mode: 'left' | 'top' | 'hcenter' | 'vcenter' | 'hspace' | 'vspace'): void {
    const s = useStore.getState();
    const ids = new Set(s.selection);
    const picked = s.doc.nodes.filter((n) => ids.has(n.id));
    if (picked.length < 2) return;
    const rects = new Map(picked.map((n) => [n.id, nodeRect(n)]));
    const pos = new Map<string, { x: number; y: number }>();
    const all = [...rects.values()];
    if (mode === 'left') for (const n of picked) pos.set(n.id, { x: Math.min(...all.map((r) => r.x)), y: n.y });
    if (mode === 'top') for (const n of picked) pos.set(n.id, { x: n.x, y: Math.min(...all.map((r) => r.y)) });
    if (mode === 'hcenter') {
      const c = all.reduce((a, r) => a + r.x + r.w / 2, 0) / all.length;
      for (const n of picked) pos.set(n.id, { x: Math.round(c - rects.get(n.id)!.w / 2), y: n.y });
    }
    if (mode === 'vcenter') {
      const c = all.reduce((a, r) => a + r.y + r.h / 2, 0) / all.length;
      for (const n of picked) pos.set(n.id, { x: n.x, y: Math.round(c - rects.get(n.id)!.h / 2) });
    }
    if (mode === 'hspace' || mode === 'vspace') {
      const h = mode === 'hspace';
      const sorted = [...picked].sort((a, b) => (h ? a.x - b.x : a.y - b.y));
      const size = (n: Node): number => (h ? rects.get(n.id)!.w : rects.get(n.id)!.h);
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const span = (h ? last.x - first.x : last.y - first.y) + size(last);
      const gap = (span - sorted.reduce((a, n) => a + size(n), 0)) / (sorted.length - 1);
      let at = h ? first.x : first.y;
      for (const n of sorted) {
        pos.set(n.id, h ? { x: Math.round(at), y: n.y } : { x: n.x, y: Math.round(at) });
        at += size(n) + gap;
      }
    }
    s.mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (pos.has(n.id) ? { ...n, ...pos.get(n.id)! } : n)) }));
  }

  /** Stop without saving; callers that need a final save await flushBeforeClose first. */
  function dispose(): void {
    if (!active()) return;
    commitOperation();
    disposed = true;
    generation++;
    loading = undefined;
    operations.clear();
    unwatch?.();
    cleanups.splice(0).forEach((stop) => stop());
    [settleTimer, noticeTimer, pushTimer, projectTimer, rereadTimer].forEach(clearTimeout);
    save.stop();
    target.close();
    target = localTarget;
    backend = null;
    clipboard = null;
    edits.clear();
  }

  return { useStore, boot, openCollab, shareProject, dispose, onOperation, attachTyping, boardLoading, saveNow, flushBeforeClose, deletedBoards, restoreBoard, loadState, planRestore, restoreShared, showRect, reveal, centerOn, say, loadBoards, drawingScope, storeImage, copySelection, duplicateInPlace, duplicateSelection, duplicateBoard, pasteClipboard, restack, align };
}

/** The page's editor. */
export const defaultSession = createEditSession({ page: true });
export const { useStore, boot, openCollab, shareProject, attachTyping, boardLoading, saveNow, flushBeforeClose, deletedBoards, restoreBoard, loadState, planRestore, restoreShared, showRect, reveal, centerOn, say, loadBoards, drawingScope, storeImage, copySelection, duplicateInPlace, duplicateSelection, duplicateBoard, pasteClipboard, restack, align } = defaultSession;

/** The drawing on screen: an older state while one is opened from the history, else the board itself. */
export const shownDoc = (s: Pick<State, 'doc' | 'viewing'>): Doc => s.viewing?.doc ?? s.doc;

/** Whether the board on screen is being deleted (see State.deleting). */
export const beingDeleted = (s: Pick<State, 'doc' | 'deleting'>): boolean => s.deleting === s.doc.id;

/** What the board of a state takes (see Target.takes), without telling the user anything. */
export const takesIn = (s: Pick<State, 'collab'>): ((what: EditKind) => boolean) => s.collab?.takes ?? takesAll;
/** What the board on screen takes: the screen does not offer the rest (hidden or disabled rather than turned away when used). */
export const useTakes = (): ((what: EditKind) => boolean) => useStore(takesIn);
