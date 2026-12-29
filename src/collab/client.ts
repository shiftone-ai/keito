import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import * as Y from 'yjs';
import type { BoardKind } from '../model/kinds';
import type { Doc } from '../model/types';
import { boardPictureNames } from './boardPictures';
import { type SharedBoardInfo, boardLines, boardList, boardNodes, deleteBoard, deletedBoardList, renameBoard, restoreBoard } from './boards';
import { type DeviceLink, linkedTo, shareKey, sharedDevices, writeLink } from './devices';
import type { BoardEdit } from './edits';
import { BoardHistory } from './history';
import type { RestorePlan } from './impact';
import { type DeviceState, type DeviceStore, type KeptProject, keepCopy, turnedAway, viewed } from './kept';
import { type BoardParts, SCHEMA, addStartedBoard, boardDoc, projectTitle, renameProject, writeEdit } from './model';
import { type PictureDevice, projectPictures } from './pictures';
import { projectPresence } from './presence';
import { type RestoreAnswer, type Role, readAccess, readAnswer, readArrival, readLetGo, readRestoreAnswer, readRevised, writeCommit, writeCredential, writeRestore } from './protocol';
import { type LinkRefusal, refusalOf, refusalText } from './refusals';
import { markPutBack } from './pins';
import { planRestore } from './restore';
import { projectRevisions, restoreFailureText } from './revisions';
import { uuid } from '../model/ids';
import type { HeldTexts, TextAt, TextSession } from '../model/target';
import { holdBoardTexts } from './heldTexts';
import { typeIntoBoard } from './typing';
import { editNames, operationsOf } from './unsent';

/** Where a shared project is, and the credential that lets this client in. */
export interface SharedJoin {
  /** The collaboration server, ws:// or wss://. */
  server: string;
  project: string;
  token: string;
}

/**
 * How this client stands with the server. `role`: what the server let this client in to do, null until
 * it has said (the project opened from the copy kept on this device, offline), but for a viewer's
 * copy, opened as 'viewer'; `pending`: edits and pictures (see pictures.ts) made here and not yet
 * confirmed stored (edits, once 'refused', never to be); `failure`: why the last store failed (they
 * are sent again); `refusal`: why the link is 'refused'. `device`: whether the project and its pictures still to be sent are kept on this device
 * as this page holds them (see kept.ts), and `deviceFailure`, why not while it is 'failed'.
 * The edits in `pending` are counted by operation, as the user made them (see unsent.ts).
 */
export interface ShareStatus {
  link: 'connecting' | 'online' | 'offline' | 'refused';
  role: Role | null;
  pending: number;
  failure: string | null;
  refusal: LinkRefusal | null;
  device: DeviceState;
  deviceFailure: string | null;
}

/** A Yjs update failing to store is tried again after these waits, the last one repeated. */
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

/** How long a restore is waited for: a server of a version before restores never answers one. */
const RESTORE_MS = 15_000;

/** How far this client can go back and forth through its own edits of a board. */
export interface Steps {
  undo: boolean;
  redo: boolean;
}

/**
 * A connection to one shared project. Edits are made through it (`edit`, `undo`, `redo`) and kept
 * until the server confirms them stored; an edit that fails to store is sent again, under the same
 * op id, until it is. Updates from others change the Y.Doc and are heard through `listen`; they are
 * never sent back as edits of this client, nor undone by it.
 *
 * The project is kept on `device` as it changes, its unconfirmed edits included (see kept.ts). A
 * project kept there, which the server last let this device edit, opens from there before the server
 * answers, or without it while offline; its unconfirmed edits are sent once the server has let this
 * client in again as an editor. One kept as a viewer's opens the same way, to be looked at only, until
 * the server says otherwise. Turned away (by the server, now or when last asked) with edits not
 * sent, the project stays as this device holds it, 'refused', never sending them, until `discard`:
 * the user takes them out or lets them go. Any other project opens only from the server. Its pictures
 * are kept on `pictureDevice` (see pictures.ts).
 */
export function joinProject(join: SharedJoin, device: DeviceStore | null = null, pictureDevice: PictureDevice | null = null) {
  const ydoc = new Y.Doc();
  /** This page's own edits of the drawing: what its undo takes back. */
  const drawing = Symbol('drawing edit');
  /** Board and project management: committed like the drawing's edits, under an origin of its own so that undoing the drawing never takes it back. */
  const manage = Symbol('board management');
  /** Per board, what this client did there, to be undone: its own drawing edits, nothing else. */
  const histories = new Map<string, Y.UndoManager>();
  const pending = new Map<string, Uint8Array>();
  const names = editNames();
  const listeners = new Set<() => void>();
  const status: Pick<ShareStatus, 'link' | 'role' | 'failure' | 'refusal'> = { link: 'connecting', role: null, failure: null, refusal: null };
  let closed = false;
  /** Whether the project is on screen: read from the server, or from the copy kept on this device. */
  let joined = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  const waiting = new Set<() => void>();
  const notify = (): void => [...waiting, ...listeners].forEach((hear) => hear());
  const pictures = projectPictures(join, pictureDevice, notify);
  const revisions = projectRevisions(join, notify);

  let settle: { resolve: () => void; reject: (e: Error) => void };
  const ready = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // Nobody may be waiting on it (a connection closed before it synced).
  ready.catch(() => {});

  /**
   * The copy kept on this device, one per project, schema and server: a link to the project on
   * another server (an id is no secret) neither opens it nor sends its edits there. Another schema's
   * or server's is a copy of its own, left as it is.
   */
  const copy = keepCopy(device, `${join.project}/${SCHEMA}@${join.server}`, () => ({ state: Y.encodeStateAsUpdate(ydoc), pending: new Map(pending) }), notify);
  /** The copy kept here, as it is put in the Y.Doc: not an edit of this client, nor a change to keep. */
  const fromDevice = Symbol('kept on this device');
  let provider: HocuspocusProvider | null = null;
  /** What this page tells the others in the project of itself, and hears of them, on each connection. */
  const presence = projectPresence();

  /** Put a copy kept on this device in the Y.Doc, its unconfirmed edits with it. */
  function takeIn(kept: KeptProject): void {
    Y.transact(ydoc, () => {
      Y.applyUpdate(ydoc, kept.state);
      for (const [op, update] of kept.pending) {
        pending.set(op, update);
        Y.applyUpdate(ydoc, update);
      }
    }, fromDevice);
  }

  async function start(): Promise<void> {
    const kept = await copy.load();
    if (closed) return;
    if (kept) {
      takeIn(kept);
      joined = true;
      // Not asked again: the server let nothing of it in, and answering now it would not say what to do with the edits it turned away.
      if (turnedAway(kept)) [status.link, status.refusal] = ['refused', kept.refusal ?? 'no-access'];
      if (viewed(kept)) status.role = 'viewer';
      settle.resolve();
      notify();
      if (turnedAway(kept)) return;
    }
    provider = connect();
    presence.attach(provider);
  }

  const connect = (): HocuspocusProvider => new HocuspocusProvider({
    url: join.server,
    name: join.project,
    document: ydoc,
    token: writeCredential({ token: join.token, schema: SCHEMA }),
    onStatus: ({ status: s }) => {
      if (closed || status.link === 'refused') return;
      // Not waited out: the provider would try again for ever, and the page waits on `ready` to show a board.
      if (s === WebSocketStatus.Disconnected && !joined) return refuse('unreachable');
      status.link = s === WebSocketStatus.Connected ? (provider?.isSynced ? 'online' : 'connecting') : s === WebSocketStatus.Connecting ? 'connecting' : 'offline';
      notify();
    },
    onSynced: ({ state }) => {
      if (closed || !state || status.link === 'refused') return;
      status.link = 'online';
      joined = true;
      settle.resolve();
      sendAll();
      copy.changed();
      if (status.role === 'editor') pictures.resumeAfterSync();
      revisions.changed();
      notify();
    },
    onAuthenticationFailed: ({ reason }) => refuse(reason),
    onStateless: ({ payload }) => {
      const gone = readLetGo(payload);
      if (gone) return refuse(gone);
      const role = readAccess(payload);
      if (role) return admit(role);
      const arrived = readArrival(payload);
      if (arrived) return pictures.arrived(arrived);
      const revised = readRevised(payload);
      if (revised) return revisions.changed(revised);
      const restored = readRestoreAnswer(payload);
      if (restored) return restoring.get(restored.ask)?.(restored);
      const answer = readAnswer(payload);
      if (closed || !answer || !pending.has(answer.op)) return;
      // Not kept to send again: the server would turn it away each time.
      if (answer.type === 'refused') return refuse(answer.reason);
      if (answer.type === 'saved') {
        pending.delete(answer.op);
        copy.confirmed(answer.op);
        if (!pending.size) {
          status.failure = null;
          retries = 0;
        }
      } else {
        status.failure = answer.reason;
        retryLater();
      }
      notify();
    },
  });

  function refuse(reason: string): void {
    if (closed || status.link === 'refused') return;
    status.link = 'refused';
    status.refusal = refusalOf(reason);
    settle.reject(new Error(refusalText(status.refusal)));
    clearTimeout(retryTimer);
    provider?.destroy();
    // Not before the project is on screen: this page holds nothing of it.
    if (joined) {
      copy.refused(status.refusal);
      // Not left on the device only: another page of the project here may have kept edits this page never held, and taking out or letting go of the copy takes theirs with it.
      void copy.settled().then((kept) => {
        if (!kept || closed) return;
        takeIn(kept);
        notify();
      });
    }
    notify();
  }

  /**
   * The server let this client in with `role`, which is recorded in the copy kept on this device (see
   * kept.ts): a viewer's does not open as editable again. Unconfirmed edits, made while the server
   * let this device edit, are never sent under a viewer's invite. Holding such edits, the client is
   * turned away 'read-only': they stay on screen, to be taken out.
   */
  function admit(role: Role): void {
    if (closed || status.role === role) return;
    status.role = role;
    copy.admitted(role);
    if (role === 'viewer' && pending.size) return refuse('read-only');
    // Not before the project is on screen: this page holds nothing of it to keep (it is kept once synced).
    if (joined) copy.changed();
    notify();
  }

  /**
   * Whether this client still edits the project: not closed, nor turned away, nor let in as a viewer
   * (an edit then could never be stored).
   */
  const editing = (): boolean => !closed && status.link !== 'refused' && status.role !== 'viewer';

  /** Resolves once the server has stored every edit made here; rejects, in words for the user, when it does not now. */
  function allStored(): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = (): void => {
        if (pending.size && !closed && (status.link === 'online' || status.link === 'connecting') && !status.failure) return;
        waiting.delete(check);
        if (pending.size) reject(new Error('共同編集先にまだ保存されていない変更があります'));
        else resolve();
      };
      waiting.add(check);
      check();
    });
  }

  /** The restores asked for and not yet answered. */
  const restoring = new Map<string, (answer: RestoreAnswer) => void>();

  /** Ask the server for a restore; rejects, in words for the user, when it does not answer. */
  function askRestore(board: string, revision: string, basis: string): Promise<RestoreAnswer> {
    return new Promise((resolve, reject) => {
      if (closed || status.link !== 'online') return reject(new Error('共同編集先に接続していません'));
      const ask = uuid();
      const end = (settle: () => void): void => {
        clearTimeout(timer);
        waiting.delete(check);
        restoring.delete(ask);
        settle();
      };
      const unanswered = (): void => end(() => reject(new Error('共同編集先から応答がないため、戻せたかを確認できません。現在の図を確かめてください')));
      const check = (): void => {
        if (closed || status.link !== 'online') unanswered();
      };
      const timer = setTimeout(unanswered, RESTORE_MS);
      waiting.add(check);
      restoring.set(ask, (answer) => {
        if (answer.type === 'restored') takeInRestore(board, answer.update);
        end(() => resolve(answer));
      });
      provider?.sendStateless(writeRestore({ ask, board, revision, basis }));
    });
  }

  /** Put a restore this client asked for on the board as its own edit, a step to undo, already stored. */
  function takeInRestore(board: string, update: Uint8Array): void {
    tracked(board)?.history.stopCapturing();
    draw(board, (tr) => {
      tr.meta.set(STORED, true);
      Y.applyUpdate(ydoc, update);
    });
  }

  function send(op: string, update: Uint8Array): void {
    // Not while the role is unknown: an edit kept on this device goes out only once the server has said, on this connection, that this client edits.
    if (!closed && status.link === 'online' && status.role === 'editor') provider?.sendStateless(writeCommit(op, update));
  }

  /** Send every unconfirmed edit again, oldest first (the server stores each op id once). */
  function sendAll(): void {
    clearTimeout(retryTimer);
    for (const [op, update] of pending) send(op, update);
  }

  function retryLater(): void {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(sendAll, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
  }

  ydoc.on('update', (update: Uint8Array, origin: unknown, _: Y.Doc, tr: Y.Transaction) => {
    if (!tr.meta.has(STORED) && (origin === drawing || origin === manage || origin instanceof Y.UndoManager)) {
      const op = names.id();
      pending.set(op, update);
      send(op, update);
    }
    if (joined && origin !== fromDevice) copy.changed();
    pictures.usedByBoards(boardPictureNames(ydoc));
    notify();
  });

  /**
   * What a board holds, with its history begun before the first edit here so that the edit is in it.
   * The project's shared devices are in every board's history, which takes in only the edits made on
   * its own board (see draw).
   */
  function tracked(board: string): (BoardParts & { history: Y.UndoManager }) | null {
    const nodes = boardNodes(ydoc, board);
    const lines = boardLines(ydoc, board);
    if (!nodes || !lines) return null;
    const devices = sharedDevices(ydoc);
    let history = histories.get(board);
    // Not kept for nodes or lines made anew (the board taken off and put back): it would take back edits of ones no longer there.
    if (!history || history.scope[0] !== nodes || history.scope[1] !== lines) {
      history?.destroy();
      // Not grouped by how soon edits follow each other: each is a step of its own unless it joins the last (see edit).
      history = new BoardHistory([nodes, lines, devices], {
        trackedOrigins: new Set([drawing]),
        captureTimeout: Infinity,
        captureTransaction: (tr) => tr.origin !== drawing || tr.meta.get(EDITED) === board,
      });
      histories.set(board, history);
    }
    return { nodes, lines, history };
  }

  /** The board a drawing edit is made on (see draw). */
  const EDITED = Symbol('board edited');
  /** Marks an edit of this client the server stored before it was made here: it is not sent. */
  const STORED = Symbol('already stored');
  /** Make an edit of a board as one transaction of this page's drawing, which that board's history alone takes in. */
  const draw = (board: string, write: (tr: Y.Transaction) => void): void =>
    ydoc.transact((tr) => {
      tr.meta.set(EDITED, board);
      write(tr);
    }, drawing);

  /** A drawing edit that is sent as usual, with no board marked for undo (see tracked). */
  const outsideHistory = (write: () => void): void => ydoc.transact(write, drawing);

  function stepping(board: string, step: () => void): void {
    step();
    const nodes = editing() ? boardNodes(ydoc, board) : null;
    if (nodes) outsideHistory(() => markPutBack(nodes));
  }

  void start();

  return {
    /**
     * Resolves once the project has been read from the server, or from the copy kept on this device
     * (see joinProject). Rejects, with what to tell the user, when the server turns the connection away
     * (no grant for the project, another schema) or cannot be reached before then.
     */
    ready,
    status: (): ShareStatus => {
      const p = pictures.status();
      return { ...status, failure: status.failure ?? p.failure, pending: operationsOf(pending.keys()) + p.unsent, device: p.unkept ? 'failed' : p.keeping ? 'saving' : copy.state(), deviceFailure: copy.failure() ?? p.unkept };
    },
    /** The project's pictures: those put on its boards here, and those of others, as this page has them. */
    pictures,
    /** The history of the project's boards (see revisions.ts). */
    revisions: {
      ...revisions,
      /** Have the server keep a board under a name, with every edit made here until now. */
      async keep(board: string, name: string): Promise<void> {
        await allStored();
        await revisions.keep(board, name);
      },
      /** What restoring a board to a state of its history makes of it, every edit made here until now stored; null when the state or the board is gone. */
      async planRestore(board: string, revision: string): Promise<RestorePlan | null> {
        await allStored();
        const then = await revisions.drawing(board, revision);
        const plan = then && planRestore(ydoc, board, then);
        return plan && { revision, now: plan.now, then, after: plan.after, basis: plan.basis };
      },
      /** Have the server restore a board as planned: 'changed', nothing done, when that is no longer what it would do. A step to undo of this client. */
      async restore(board: string, { revision, basis }: RestorePlan): Promise<'restored' | 'changed'> {
        await allStored();
        const answer = await askRestore(board, revision, basis);
        if (answer.type === 'restored') return 'restored';
        if (answer.reason === 'changed') return 'changed';
        throw new Error(restoreFailureText(answer.reason));
      },
    },
    title: (): string => projectTitle(ydoc),
    boards: (): SharedBoardInfo[] => boardList(ydoc),
    /** The deleted boards, which `restoreBoard` brings back. */
    deletedBoards: (): SharedBoardInfo[] => deletedBoardList(ydoc),
    /** A board as it is now; null for one deleted, or not in the project. */
    board: (id: string): Doc | null => boardDoc(ydoc, id),
    /** Who else is in the project, and what this page tells them of itself (see presence.ts). */
    presence: { share: presence.share, peers: presence.peers, listen: presence.listen },
    /** Hear of every change: to the project (here or from others) and to this connection's status. */
    listen(hear: () => void): () => void {
      listeners.add(hear);
      return () => void listeners.delete(hear);
    },
    /** Make an edit of a board, confirmed once stored. Its undo step is new, joined to the last, or skipped. */
    edit(board: string, edit: BoardEdit, undo: 'new' | 'join' | 'skip' = 'new'): void {
      const at = editing() ? tracked(board) : null;
      if (!at) return;
      if (undo === 'new') at.history.stopCapturing();
      const write = () => writeEdit(at, edit);
      if (undo === 'skip') names.edit(false, () => outsideHistory(write));
      else names.edit(undo === 'join', () => draw(board, write));
    },
    /**
     * Link a device of a board to the project's shared devices, or unlink it, or delete a shared
     * device (see writeLink): a step to undo of its own on that board, the other board's device linked
     * to taking part in it. A shared device made of that device to link to is not: undoing the step
     * leaves it to the devices others linked to it meanwhile.
     */
    linkDevice(board: string, link: DeviceLink): void {
      const at = editing() ? tracked(board) : null;
      if (!at) return;
      const there = linkedTo(link);
      const others = there ? boardNodes(ydoc, there.board) : null;
      if (others) at.history.addToScope(others);
      at.history.stopCapturing();
      // Unmarked by a board (see tracked), it is in no board's history.
      const key = there ? ydoc.transact(() => shareKey(ydoc, there), drawing) : null;
      draw(board, () => writeLink(ydoc, at.nodes, link, key));
    },
    /**
     * Take back this client's last edit of a board still to be seen there: what others did since,
     * there or to the same nodes, stays. An edit whose nodes others have taken off is passed over.
     */
    undo(board: string): void {
      if (editing()) stepping(board, () => tracked(board)?.history.undo());
    },
    redo(board: string): void {
      if (editing()) stepping(board, () => tracked(board)?.history.redo());
    },
    steps(board: string): Steps {
      const h = editing() ? histories.get(board) : null;
      return { undo: !!h?.canUndo(), redo: !!h?.canRedo() };
    },
    /**
     * Type into a text of a board (see typing.ts): what is typed is this client's edit of the board, a
     * step to undo of its own or, `joins`, part of its last. Null when the text is not there, or when
     * no longer editing the project.
     * Until it ends, what is typed counts as one operation not yet stored (see unsent.ts).
     */
    typeInto(board: string, at: TextAt, joins: boolean): TextSession | null {
      const parts = editing() ? tracked(board) : null;
      const session = parts && typeIntoBoard(ydoc, board, at, { origin: drawing, transact: (write) => draw(board, write), outsideHistory, history: parts.history, joins, editing });
      return (
        session &&
        names.typing({
          ...session,
          undo: () => stepping(board, session.undo),
          redo: () => stepping(board, session.redo),
          end: (keep) => (keep ? session.end(keep) : stepping(board, () => session.end(keep))),
        })
      );
    },
    /** Hold texts of a board to change them together (see HeldTexts): a step to undo of its own. Null when no longer editing the project. */
    holdTexts(board: string, ats: readonly TextAt[]): HeldTexts | null {
      if (!editing()) return null;
      return holdBoardTexts(ydoc, board, ats, (make) => {
        const at = editing() ? tracked(board) : null;
        if (!at) return;
        at.history.stopCapturing();
        names.edit(false, () => draw(board, make));
      });
    },
    /** Add a board to the project, with what one of its kind starts with; returns its id, or null when no longer editing the project. */
    addBoard(title: string, kind: BoardKind): string | null {
      return editing() ? addStartedBoard(ydoc, { title, kind }, manage) : null;
    },
    renameBoard(id: string, title: string): void {
      if (editing()) renameBoard(ydoc, id, title, manage);
    },
    /** Delete a board for everyone: it stays deleted, whatever is later done on it, until restored. */
    removeBoard(id: string): void {
      if (editing()) deleteBoard(ydoc, id, manage);
    },
    restoreBoard(id: string): void {
      if (editing()) restoreBoard(ydoc, id, manage);
    },
    renameProject(title: string): void {
      if (editing()) renameProject(ydoc, title, manage);
    },
    /**
     * Take the copy the server turned away off this device: its unsent edits have been taken out, or
     * the user lets them go. This page keeps nothing of the project after.
     */
    discard: (): Promise<void> => copy.discard(),
    /** Send unconfirmed edits now rather than at the next retry, and keep the project on this device again if that failed. */
    retry(): void {
      retries = 0;
      sendAll();
      copy.changed();
      pictures.retry();
    },
    /**
     * Disconnect for good. Edits not yet confirmed stay in the copy kept on this device (see
     * `status().device`) and are sent the next time the project is opened here; without one they are let go.
     */
    close(): void {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      listeners.clear();
      waiting.forEach((check) => check());
      revisions.close();
      if (joined) copy.stop();
      histories.forEach((h) => h.destroy());
      pictures.close();
      presence.close();
      provider?.destroy();
      ydoc.destroy();
    },
  };
}

export type SharedProject = ReturnType<typeof joinProject>;
