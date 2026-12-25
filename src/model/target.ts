import type { Backend } from '../platform/storage';
import type { RestorePlan } from '../collab/impact';
import type { EditKind } from '../collab/scope';
import type { TextDelta } from './delta';
import type { State } from './store';
import type { Doc, Revision } from './types';

/** An action on a board in this machine's store; `current` turns false once another board is on screen. */
export type StoreAction = (b: Backend, current: () => boolean) => Promise<void>;

/**
 * Where the board on screen is kept, chosen as it is put on screen: this machine's store (show) or a
 * shared project (openCollab). All the session does that depends on it goes through it, by what it
 * is for: editing the board, keeping its edits, the boards beside it, and what only this machine's
 * store keeps. Anything new that writes the board belongs here, not in a check of which board is on
 * screen.
 */
export interface Target {
  edits: Edits;
  saving: Saving;
  boards: Boards;
  /** What only this machine's store keeps of the board; null where the board is kept elsewhere. */
  local: LocalStore | null;
  /** The board's history where its project's server keeps it; null where this machine's store does (see LocalStore). */
  revisions: SharedHistory | null;
  /**
   * Devices being one with devices of the project's other boards, where the project keeps each such
   * device once (a shared project's, see collab/devices.ts); null where the boards keep copies alike
   * (this machine's store, see model/shared.ts).
   */
  devices: DeviceLinks | null;
  /**
   * Keep a picture for the board; resolves to the `src` an image node should hold. Rejects, in words
   * for the user, where the board takes no picture.
   */
  keepImage(dataUrl: string): Promise<string>;
  /**
   * Said when the board is asked for what it does not take: an edit `edits.takes` turns away, or
   * something of this machine's store where it is kept elsewhere. null where it takes all of it.
   */
  refusal: string | null;
  /** Stop: nothing more of the board on screen is done through it. */
  close(): void;
}

/** Editing the board: what it takes, an edit, an operation's beginning, end or calling off, and undo. */
export interface Edits {
  /** Whether it takes an edit of this kind (a tool armed, text typed in, copies made …). It tells the user nothing (see Target.refusal). */
  takes(what: EditKind): boolean;
  /**
   * An edit of the board (setDoc); `record` makes it an operation of its own. `moved`: the nodes
   * known to be the ones it puts elsewhere in the order they are drawn in.
   */
  edit(next: Doc, record: boolean, moved?: ReadonlySet<string>): void;
  /** An operation begins on the board as it is now (checkpoint). */
  begin(): void;
  /** The operation under way has ended. */
  end(): void;
  /** Call off the last step, leaving it to no redo (dropStep): false when there is none. */
  drop(): boolean;
  undo(): void;
  redo(): void;
  /** The board is left for another (as it was before leaving): what is kept here for a return to it. */
  keepSteps(was: State): void;
  /**
   * Type into a text of the board character by character, alongside others typing into it (see
   * TextSession). `joins`: the typing is part of the last step to undo (the box it names, just put
   * down). Null where the field typed into holds the text until it is written whole (a board of this
   * machine), or where the text is not there.
   */
  typeInto(at: TextAt, joins: boolean): TextSession | null;
  /**
   * Hold texts of the board, alongside others typing into them, to change them together once what
   * they become is known (see HeldTexts). Null where the board takes such a text written whole (a
   * board of this machine), or takes no edit.
   */
  holdTexts(ats: readonly TextAt[]): HeldTexts | null;
  /** Grow a shared node for text received during editing, outside this editor's undo history. */
  growSharedText(id: string, height: number): void;
}

/**
 * A text of the board typed by hand, by the id of the node or line it is of: a node's `text`, a
 * device's `note`, a picture's `caption`, a line's `label` or `note`, the name of a device's `port`,
 * or the name a legend gives a `row` (see LegendNode.names). Where it is shown has no part in it.
 */
export type TextAt =
  | { id: string; field: 'text' | 'label' | 'note' | 'caption' }
  | { id: string; field: 'port'; port: string }
  | { id: string; field: 'row'; row: string };

/**
 * Typing into one text, which others may be typing into at the same time: each change goes in as
 * typed, as a delta of the text (see delta.ts). What a field shows of it is ui/typing.ts's.
 */
export interface TextSession {
  /** The text as it is now. */
  value(): string;
  /** A change typed here, made to the text as `value` gives it. Dropped once the text is gone. */
  edit(delta: TextDelta): void;
  /** Hear a change outside `edit` (others' typing, an undo) and whether it was received from another editor. Null once the text is gone. */
  listen(hear: (delta: TextDelta | null, received: boolean) => void): () => void;
  /** Take back the last of what was typed, or put back what was last taken back; others' typing stays. */
  undo(): void;
  redo(): void;
  /** Stop typing. What was typed stays one step to undo, or (`keep` false) is called off with what joined it, leaving nothing to redo; others' typing stays. */
  end(keep: boolean): void;
}

/** Texts of the board filled in from one field, which writes them only when it is left (a cell of the lists). */
export interface HeldTexts {
  /** Change each text by the delta `by` gives for it as it was when held. What others typed since stays; all of it is one step to undo. */
  change(by: (was: string) => TextDelta): void;
  /** Let the texts go. */
  release(): void;
}

/** A device of a board of the project: on which board, as which node. */
export interface DeviceAt {
  board: string;
  node: string;
}

/** Making devices of the board one with devices of the project's other boards, each a step of its own to undo. */
export interface DeviceLinks {
  /** A device of the board becomes one with a device of another board, whose name and particulars it shows. */
  link(node: string, to: DeviceAt): void;
  /** A device of the board stops being one with the others, keeping what it shows as its own; they stay as they are. */
  unlink(node: string): void;
  /** Software runs on a device of another board, taking its host name and IP; or on none, keeping those it shows. */
  runOn(node: string, host: DeviceAt | null): void;
  /** Delete the shared device a device of the board is one with, from every board, once the user agrees to what goes with it. */
  remove(node: string): Promise<void>;
}

/** Keeping the board's edits, and what leaving the board or closing the page waits for. */
export interface Saving {
  /** Write what is pending now; whether all of it is kept. */
  flush(): Promise<boolean>;
  /** ⌘S, or "もう一度" after a failed write: what is pending is written now (it is otherwise written by itself). */
  saveNow(): Promise<void>;
  /** Whether the board may be left: its edits kept, or the user letting go of the rest. */
  leave(): Promise<boolean>;
  /** The page is being closed: whether edits would be lost (the browser asks first). */
  closing(): boolean;
  /** The page is going (pagehide): what can still be written is. */
  exit(): void;
  /**
   * Something done alongside the board (a preset, a state of its history, opening another) failed:
   * the board is marked unsaved only if it is.
   */
  failed(): void;
}

/** The boards beside the board on screen (its tabs). */
export interface Boards {
  /** Open one: false when there is none of that id, which is then one of this machine's. */
  open(id: string): boolean;
  /** Delete one: false when there is none of that id, which is then one of this machine's. */
  remove(id: string): boolean;
  /** Show the board's address. */
  address(id: string): void;
}

/** The history of a shared project's board: the server takes it, and this page reads it, names the board as it is, and has it restored. */
export interface SharedHistory {
  list(): Revision[];
  /** The drawing of one state; null for one no longer kept. */
  load(id: string): Promise<Doc | null>;
  /** Keep the board as it is now, the edit under way included, under a name. Rejects, in words for the user, when it is not kept. */
  keep(name: string): Promise<void>;
  /** What restoring the board to one state does, to be shown before it is asked for; null for a state no longer kept. Rejects, in words for the user, where it cannot be told. */
  planRestore(id: string): Promise<RestorePlan | null>;
  /**
   * Restore the board as planned, as one step to undo: 'changed', nothing done, when the board has
   * changed since in a way the plan does not show. Rejects, in words for the user, when it is not done.
   */
  restore(plan: RestorePlan): Promise<'restored' | 'changed'>;
}

/** What only this machine's store keeps of the board: its history, its project's other boards, and what is written to it elsewhere. */
export interface LocalStore {
  /** Run an action on the board in the store (its history, its project). */
  run(fn: StoreAction): Promise<void>;
  /** The state on screen changed (an edit, another board shown …): what follows from it in the store. */
  changed(s: State, prev: State): void;
  /** Take in the board as the store has it now (written elsewhere meanwhile). */
  pickUp(): void;
  /** Read the other boards of its project, as the store has them. */
  readProject(): Promise<void>;
  /** Bring what is shared with the other boards alike, as last read. */
  reconcile(): void;
}
