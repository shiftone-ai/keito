import { placePins } from '../model/comments';
import { sameBoard, stillIn } from '../model/history';
import { fitLegends } from '../model/legend';
import { tabOrder } from '../model/kinds';
import { shareIds } from '../model/ids';
import type { State, View } from '../model/store';
import type { DeviceLinks, Target } from '../model/target';
import type { Doc } from '../model/types';
import { ask, shortcuts } from '../platform/io';
import { carryPictures, lostWhy, withCarried } from './carry';
import type { SharedProject } from './client';
import type { DeviceLink } from './devices';
import { type BoardEdit, editBetween, isNoEdit, mergeEdits, noEdit, withEdit } from './edits';
import { deleteQuestion, impactOf } from './impact';
import { followPeers } from './peers';
import { type LinkRefusal, refusalText } from './refusals';
import { TURNED_AWAY, VIEW_ONLY } from './role';
import { type EditKind, NOT_TAKEN, emptyTakes, reachesHistory, sharedTakes } from './scope';
import { type BoardManagement, sharedTabs } from './tabs';
import { validDrawing } from './valid';

/** Said when the shared project on screen, having no board, is asked for an edit. */
const NO_BOARD = 'この共有案件にはボードがありません';

/** What the target of a shared board needs of the edit session it is the target of. */
export interface Host {
  get(): State;
  set(change: Partial<State>): void;
  say(text: string): void;
  /** Tell the user the board does not take what was asked of it (its `refusal`). */
  refuse(): void;
  /** Start an operation on the board as it is (the session's checkpoint). */
  checkpoint(): void;
  /** End the operation under way. */
  commitOperation(): void;
  /** Whether an operation is under way. */
  operating(): boolean;
  /** A board has been put on screen: its address shown, and the board on `view`, or fitted to the window (undefined). */
  opened(view: View | undefined): void;
  /**
   * The server turned this page away while it had the project open (the project deleted …), with no
   * edit of this page unsent: the session leaves it, telling the user why.
   */
  refused(refusal: LinkRefusal): void;
  /**
   * Write `boards` to this machine's store as new boards of the project named `project`; their ids,
   * or null when they could not all be written (the user is told why).
   */
  keepLocally(boards: Doc[], project: string): Promise<string[] | null>;
  /** Put a board of this machine's store on screen in place of the project. */
  openLocal(id: string): void;
  /** Open the project anew from the server, this page holding nothing of it. */
  rejoin(): void;
  /** Hear of every change to the session's state. */
  watch(hear: (s: State, prev: State) => void): () => void;
}

/**
 * What can be done with edits of this page the server turned away (see ShareStatus): take them out,
 * as boards of this machine's store holding the project as this page has it, or let them go and
 * open the project anew from the server. Either takes the copy kept on this device off it.
 */
export interface Recovery {
  copy(): Promise<void>;
  rejoin(): Promise<void>;
}

/** The target of a shared project's board, and what puts the project on screen in the first place. */
export interface SharedTarget extends Target {
  /** Put the project on screen: on the board last shown on this machine, else the first tab, else none. */
  start(): void;
}

/**
 * The target of a shared project's board (see openCollab). Its edits put nodes on the board, change
 * them and take them off (see edits.ts for what it takes); each is shown at once and written to the
 * project as one edit when its operation ends, and undo takes back this page's own edits only. The
 * collaboration server stores them, and `saving` says whether it has. It holds nothing of this
 * machine's store: the board can neither be written there nor take part in what is kept there
 * (history, other boards); its pictures and its history are the project's (see pictures.ts, revisions.ts). Which of the project's boards is on screen, and managing them,
 * is tabs.ts's. A viewer (see ShareStatus.role) looks round and takes no edit.
 */
export function sharedTarget(projectId: string, project: SharedProject, host: Host): SharedTarget {
  /** The board of the project on screen (see put); '' for none, the project having no board. */
  let board = '';
  /** The board as the project has it, as last read: what the draft is shown on top of. */
  let base: Doc = noBoard();
  /** The edit of the operation under way: shown here, written to the project when it ends. */
  let draft: BoardEdit = noEdit();
  /** Undoes the ids of the board on screen being made unique wherever they are made (see shareIds). */
  let unshare = (): void => {};
  /** Set while a board is left (see put): what is heard meanwhile is shown with the board put next. */
  let switching = false;
  /** Set once the server has turned this page away, or the edits it turned away are taken out or let go (see recover): the session is leaving the project. */
  let leaving = false;
  /** Set once the target is closed: something else is on screen (see close). */
  let closed = false;
  const viewer = (): boolean => project.status().role === 'viewer';
  /** Set while the server has turned away edits of this page: the project is on screen as this page holds it, to look at and take them out. */
  const refused = (): boolean => project.status().link === 'refused';
  const looking = (): boolean => {
    const { role, link } = project.status();
    return role === 'viewer' || link === 'refused';
  };
  const assertEditable = (): void => {
    if (looking()) throw new Error(refused() ? TURNED_AWAY : VIEW_ONLY);
  };
  /** Whether an old state from the history is on screen in place of the board. */
  const viewing = (): boolean => !!host.get().viewing;
  const takes = (what: EditKind): boolean => (board && !looking() ? sharedTakes(what) : emptyTakes(what));
  const tabs = sharedTabs(projectId, project, {
    shown: () => board,
    put,
    view: () => host.get().viewing?.view ?? host.get().view,
    opened: host.opened,
    say: host.say,
  });
  const peers = followPeers(project.presence, host);
  const stop = project.listen(refresh);
  /** Managing the boards where the project is only looked at: the screen offers none of it (see projectLookingOnly), and each asked for all the same is refused, as the server would. */
  const viewOnly: BoardManagement = { add: host.refuse, rename: host.refuse, restore: host.refuse, renameProject: host.refuse };
  const recover: Recovery = {
    async copy() {
      const boards = tabOrder(project.boards()).flatMap((b) => project.board(b.id) ?? []);
      if (!boards.length) return host.say('この共有案件には、手元にコピーするボードがありません');
      const title = project.title();
      const carried = await carryPictures(boards.flatMap((b) => b.nodes), project.pictures);
      // Asked, not only told: the copy kept on this device, which still refers to them, goes with this.
      if (!closed && carried.lost.size && !(await ask(`画像 ${carried.lost.size} 枚を読めません。\n${lostWhy(carried)}\n\nこの画像を除いて、手元のボードにコピーしますか？\nコピーすると、この端末に残っている共有案件の写しは消えます。`))) return;
      // Left as it is, its copy on this device too: the user has turned to another board.
      if (closed) return host.say('ボードを切り替えたため、手元のボードへのコピーを取りやめました');
      const ids = await host.keepLocally(boards.map((b) => withCarried(b, carried)), `${title} のコピー`);
      if (!ids) return;
      leaving = true;
      await project.discard();
      // Not put on screen once another board has been opened meanwhile: it would take that one's place.
      if (ids[0] && !closed) host.openLocal(ids[0]);
      host.say(`共有案件「${title}」のボード ${ids.length} 枚を、手元のボードにコピーしました`);
    },
    async rejoin() {
      leaving = true;
      await project.discard();
      // Not opened anew once another board has been opened meanwhile: it would take that one's place.
      if (!closed) host.rejoin();
    },
  };

  /** What is on screen while the project has no board: nothing, under the project's name. */
  function noBoard(): Doc {
    return { version: 1, id: projectId, meta: { title: '', project: project.title() }, nodes: [], edges: [] };
  }

  /**
   * Saving fails when the server cannot store the edits, or when edits it has not stored cannot be
   * kept on this device either (they are then in this page alone).
   */
  function status(): Pick<State, 'collab' | 'saving' | 'saveError'> {
    const s = project.status();
    const unkept = s.pending > 0 && s.device === 'failed';
    const away = s.link === 'refused' && s.refusal ? refusalText(s.refusal) : null;
    return {
      collab: { ...s, ...project.steps(board), unkept, project: projectId, boards: project.boards(), deleted: project.deletedBoards(), takes, manage: looking() ? viewOnly : tabs.manage, recover: away ? recover : null, pictures: project.pictures, revisions: reachesHistory() ? project.revisions.shown() : null, point: peers.point, introduce: peers.introduce },
      saving: s.failure || unkept || away ? 'error' : s.pending ? 'saving' : 'saved',
      saveError: unkept ? s.deviceFailure : (away ?? s.failure),
    };
  }

  /** Whether nothing would be lost if the page closed now: every edit stored by the server, or kept on this device. */
  function safe(): boolean {
    const s = project.status();
    return !s.pending || s.device === 'saved';
  }

  /**
   * The board as shown: as the project has it, with the edit under way here on top (without the lines
   * whose ends others took off meanwhile), and each legend as tall as its rows.
   */
  function view(): Doc {
    const moved = new Set([...draft.add.map((x) => x.node.id), ...[...draft.set].flatMap(([id, change]) => ('x' in change ? [id] : []))]);
    return fitLegends(placePins(validDrawing(withEdit(base, draft)), moved));
  }

  /** Put a board on screen as the project has it now, or the project with none (''). */
  function put(next: string): void {
    switching = true;
    try {
      // Called off, not written: kept on a board deleted meanwhile, it would come back with a restore.
      if (board && !project.board(board)) draft = noEdit();
      host.commitOperation();
    } finally {
      switching = false;
    }
    board = next;
    base = (next && project.board(next)) || noBoard();
    draft = noEdit();
    project.revisions.watch(reachesHistory() ? next : '');
    unshare();
    unshare = next ? shareIds(next) : () => {};
    host.set({ doc: view(), viewing: null, past: [], future: [], reloaded: [], unsaved: [], selection: [], editing: null, others: otherBoards([]), placing: null, tool: 'select', ...status() });
    peers.board(next);
  }

  /**
   * The project's other boards as it has them now (see State.others), those that did not change
   * kept as they were in `was`, and `was` itself when none did.
   */
  function otherBoards(was: Doc[]): Doc[] {
    const before = new Map(was.map((d) => [d.id, d]));
    const now = project.boards().flatMap((b) => {
      const held = b.id === board ? null : project.board(b.id);
      if (!held) return [];
      const doc = fitLegends(held);
      const old = before.get(b.id);
      return [old && sameBoard(old, doc) ? old : doc];
    });
    return now.length === was.length && now.every((d, i) => d === was[i]) ? was : now;
  }

  /**
   * Put the board on screen as the project has it now, with the edit under way here on top. What
   * others took off the board leaves the selection; the board itself taken off, another is shown.
   */
  function refresh(): void {
    if (switching || leaving) return;
    const { link, refusal, pending } = project.status();
    // Not left while it holds edits of this page: they would be out of the user's reach.
    if (link === 'refused' && !pending) {
      leaving = true;
      return host.refused(refusal ?? 'no-access');
    }
    if (tabs.follow()) return;
    const s = host.get();
    const fresh = board ? project.board(board) : noBoard();
    if (fresh && !sameBoard(fresh, base)) base = reuse(base, fresh);
    const shown = view();
    const doc = sameBoard(shown, s.doc) ? s.doc : shown;
    const selection = stillIn(s.viewing?.doc ?? doc, s.selection);
    host.set({ doc, ...(selection.length === s.selection.length ? {} : { selection }), others: otherBoards(s.others), ...status() });
    // Not left as last told: what others took off meanwhile would stay marked on their screens.
    if (!isNoEdit(draft)) peers.during(shown, draft);
  }

  /** Write the edit of the operation just ended to the project, as one edit (sent to be stored). */
  function write(): void {
    peers.settled();
    const edit = draft;
    draft = noEdit();
    if (!isNoEdit(edit)) project.edit(board, edit);
    refresh();
  }

  /** Link a device of the board to the project's shared devices, or unlink it (see DeviceLink): a step of its own. */
  function link(change: DeviceLink): void {
    if (viewing()) return;
    if (!board || looking()) return host.refuse();
    host.commitOperation();
    project.linkDevice(board, change);
    refresh();
  }

  const devices: DeviceLinks = {
    link: (node, to) => link({ type: 'link', node, to }),
    unlink: (node) => link({ type: 'unlink', node }),
    runOn: (node, on) => link({ type: 'runOn', node, host: on }),
    async remove(node) {
      if (viewing()) return;
      if (!board || looking()) return host.refuse();
      const s = host.get();
      const n = s.doc.nodes.find((x) => x.id === node);
      const key = n?.type === 'device' ? n.shared : undefined;
      if (!key) return;
      const impact = impactOf([s.doc, ...s.others], key);
      if (!(await ask(deleteQuestion(impact)))) return;
      link({ type: 'delete', device: key });
      host.say(shortcuts(`「${impact.name}」をすべてのボードから削除しました（⌘Z で戻せます）`));
    },
  };

  /** Undo or redo this page's last edit of the board: what others did stays. */
  function step(way: 'undo' | 'redo'): void {
    project[way](board);
    refresh();
  }

  return {
    edits: {
      takes,
      edit(next, record, moved) {
        if (!board || looking()) return host.refuse();
        const edit = editBetween(host.get().doc, next, moved);
        if (!edit) return host.refuse();
        if (isNoEdit(edit)) return;
        // Not made an operation of its own: that would be a step of its own to undo, where a board of
        // this machine adds it to the last (the presses of a key held down are one move).
        if (!record && !host.operating()) {
          project.edit(board, edit, 'join');
          return refresh();
        }
        if (record) host.checkpoint();
        draft = mergeEdits(draft, edit);
        host.set({ doc: view() });
        if (record) host.commitOperation();
        else peers.during(host.get().doc, draft);
      },
      // Not undone by putting back a whole earlier board: that would undo others' edits too.
      begin: () => {},
      end: write,
      drop() {
        peers.settled();
        draft = noEdit();
        refresh();
        host.set({ selection: [], editing: null });
        return true;
      },
      undo: () => step('undo'),
      redo: () => step('redo'),
      // Nothing of it is kept here: a return to it goes through its project.
      keepSteps: () => {},
      typeInto: (at, joins) => (board && !viewer() ? project.typeInto(board, at, joins) : null),
      holdTexts(ats) {
        const held = board ? project.holdTexts(board, ats) : null;
        if (!held) return null;
        return {
          change(by) {
            host.commitOperation();
            held.change(by);
          },
          release: held.release,
        };
      },
      growSharedText(id, height) {
        if (!board || looking()) return;
        const n = base.nodes.find((n) => n.id === id);
        if (!n || height <= n.h) return;
        const edit = noEdit();
        edit.set.set(id, { w: n.w, h: height });
        project.edit(board, edit, 'skip');
      },
    },
    saving: {
      async flush() {
        host.commitOperation();
        return safe();
      },
      async saveNow() {
        host.commitOperation();
        project.retry();
        if (!project.status().pending) host.say('共同編集先に保存済みです（変更は自動で保存されます）');
      },
      async leave() {
        const { pending, link } = project.status();
        if (!pending || leaving) return true;
        const [lost, kept] =
          link === 'refused'
            ? [`共同編集先に送れない変更が ${pending} 件あります。`, `共同編集先に送れない変更 ${pending} 件は、この端末に残っています`]
            : [`共同編集先にまだ保存されていない変更が ${pending} 件あります。`, `未送信の変更 ${pending} 件は、この共有案件を次に開いたときに送ります`];
        if (!safe()) return ask(`${lost}\n切り替えると、この変更は失われます。切り替えますか？`);
        host.say(kept);
        return true;
      },
      closing: () => !safe(),
      // Nothing can go out as the page goes: `closing` has the browser ask about what is not stored yet.
      exit: () => {},
      // What fails in this machine's store says nothing of what the server has stored.
      failed: () => {},
    },
    boards: {
      ...tabs.boards,
      remove(id) {
        if (!looking()) return tabs.boards.remove(id);
        const shared = [...project.boards(), ...project.deletedBoards()].some((b) => b.id === id);
        if (shared) host.refuse();
        return shared;
      },
    },
    local: null,
    revisions: {
      list: () => project.revisions.shown().list,
      load: project.revisions.load,
      async keep(name) {
        if (!board || looking()) return host.refuse();
        host.commitOperation();
        await project.revisions.keep(board, name);
      },
      async planRestore(id) {
        assertEditable();
        return project.revisions.planRestore(board, id);
      },
      async restore(plan) {
        assertEditable();
        return project.revisions.restore(plan.now.id, plan);
      },
    },
    devices,
    keepImage(dataUrl) {
      return takes('images') ? project.pictures.keep(dataUrl) : Promise.reject(new Error(this.refusal ?? NOT_TAKEN));
    },
    get refusal() {
      return refused() ? TURNED_AWAY : viewer() ? VIEW_ONLY : board ? NOT_TAKEN : NO_BOARD;
    },
    start: tabs.start,
    close() {
      closed = true;
      peers.close();
      unshare();
      stop();
      project.close();
    },
  };
}

/**
 * `next`, with the nodes and lines that did not change kept as the objects `prev` has: read anew from
 * the project, every one is a new object, and the canvas redraws what it is handed anew.
 */
function reuse(prev: Doc | null, next: Doc): Doc {
  if (!prev) return next;
  return { ...next, nodes: reused(prev.nodes, next.nodes), edges: reused(prev.edges, next.edges) };
}

function reused<T extends { id: string }>(prev: readonly T[], next: T[]): T[] {
  const was = new Map(prev.map((x) => [x.id, x]));
  return next.map((x) => {
    const old = was.get(x.id);
    return old && JSON.stringify(old) === JSON.stringify(x) ? old : x;
  });
}
