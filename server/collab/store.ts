import type { LostBase } from '../../src/collab/commandRefusal';
import type { ProjectSeed } from '../../src/collab/model';
import type { Role } from '../../src/collab/protocol';
import type { Doc, Revision } from '../../src/model/types';

/** A state put in a board's history, and the ids of those it takes the place of. */
export interface KeptState {
  entry: Revision;
  drawing: Doc;
  drop: readonly string[];
}

/**
 * What the collaboration server keeps of the shared projects: their edits, their invites, and which of
 * their pictures no board uses (the pictures' bytes are kept apart, see PictureEngine), and the history
 * of their boards. A project
 * exists only once it has been initialized (`initProject`): an empty or unknown document is never
 * taken for a new one. A deleted project keeps its state until it is restored. A grant is an invite to
 * one project, with its role: it keeps only the hash of its secret, and stays once revoked. Each call
 * is whole and lasting once it returns; one that throws has changed nothing.
 */
export interface CollabStore {
  /** Make a new project with one board (a free board unless `kind` says) holding one shape, or on a sequence board the diagram one starts with; returns the ids it was given. */
  initProject(input: { title: string; board: string; shape: string; kind?: Doc['kind'] }): ProjectSeed;

  /** Make a place for a project to be started in later (see `startProject`); returns its id. Until then it waits: it has no state, and is never taken for an empty project. */
  prepareProject(): string;

  /** Whether the project is prepared and not started yet (false for one of no such id). */
  isWaiting(id: string): boolean;

  /**
   * Start a waiting project, once and for all, in the state `make` gives. `asked` is what it was asked
   * to start with: 'known' when it was started with the same, 'started' when it was started otherwise.
   * `make` is run in one with the write, and only for a waiting project; when it throws, the project
   * goes on waiting. `refusal` and 'deleted' as for `commit`.
   */
  startProject<R extends string>(project: string, asked: string, make: () => Uint8Array, refusal: () => R | null): 'stored' | 'known' | 'started' | 'deleted' | R;

  /** A new invite to a project (an editor's unless `role` says); the secret is returned this once and kept only as a hash. */
  addGrant(project: string, role?: Role): { id: string; token: string };

  /** The id of the grant whose secret this is, revoked or not; null for none. */
  grantOf(token: string): string | null;

  /** A grant as it stands now; null for none of that id. */
  grant(id: string): { project: string; role: Role; revoked: boolean } | null;

  /** A project's grants, oldest first, the revoked ones included. */
  grants(project: string): { id: string; role: Role; created: string; revoked: string | null }[];

  /** Revoke a grant for good: its secret no longer lets anyone in. False when there is no such grant not yet revoked. */
  revokeGrant(id: string): boolean;

  /** The schema a project's Yjs state is written in, or null for a project never initialized. */
  projectSchema(id: string): number | null;

  /** Whether the project is deleted (false for a project never initialized). */
  isDeleted(id: string): boolean;

  /**
   * Delete a project: clients are turned away from it, and its edits are no longer stored, until it
   * is restored. False when there is no such project not yet deleted.
   */
  deleteProject(id: string): boolean;

  /**
   * Bring a deleted project back as it was when deleted, its pictures unused anew from now (see
   * pictureSweep.ts). False when there is no such deleted project.
   */
  restoreProject(id: string): boolean;

  /** The project's Yjs state as stored, or null for a project never initialized. */
  load(id: string): Uint8Array | null;

  /**
   * Store a committed edit once: 'known' when it was stored before under this op id, 'mismatch' (not
   * stored) when another edit was, 'deleted' (not stored) for a deleted project. An op id stays its
   * edit's after the edit is compacted too. Under an op id kept without what tells its edit from
   * another, the edit is stored, again if it is the one stored before (which changes nothing in the
   * project), and the id is its from then on. `refusal`, run in one with the write (no revoke comes
   * between), says why the edit may not be stored, if it may not: it is then returned, and nothing stored.
   */
  commit<R extends string>(project: string, op: string, update: Uint8Array, refusal?: () => R | null): 'stored' | 'known' | 'mismatch' | 'deleted' | R;

  /**
   * Store once the edit `make` makes for a command, as `commit` does an edit: here the op id is tied
   * to `command`, what was asked, since the edit made for it differs each time. `make` is run in one
   * with the write, and only for an op id not stored before; when it throws, nothing is stored.
   */
  command<R extends string>(project: string, op: string, command: string, make: () => Uint8Array, refusal: () => R | null): 'stored' | 'known' | 'mismatch' | 'deleted' | R;

  /**
   * Replace the stored edits with the whole state they were applied to. `state` must hold every
   * edit stored so far: it is taken from the server's document, to which each edit is applied
   * right after it is stored, with nothing run in between.
   */
  compact(project: string, state: Uint8Array): void;

  /** The pictures of a project marked as used by no board, each with when (ms) it was found so. */
  unusedPictures(project: string): Map<string, number>;

  /** Mark pictures of a project as found, at `found` (ms), to be used by no board. One marked before keeps its time. */
  markUnusedPictures(project: string, names: readonly string[], found: number): void;

  /** Take the mark off pictures of a project. */
  unmarkUnusedPictures(project: string, names: readonly string[]): void;

  /** The states in a board's history (see revisionKeeper.ts), oldest first, without their drawings. */
  revisions(project: string, board: string): Revision[];

  /** The drawing of one state in a board's history; null for none of that id there. */
  revision(project: string, board: string, id: string): Doc | null;

  /** Put a state in a board's history and take off those of it in `drop`, in one. `refusal` and 'deleted' as for `commit`. */
  addRevision<R extends string>(project: string, board: string, state: KeptState, refusal?: () => R | null): 'stored' | 'deleted' | R;

  /**
   * Store, in one, the edit restoring a board of the project and the state it replaces (put in the
   * board's history as by `addRevision`; null for one there already). `make`, run in one with the
   * write, gives them, or why there is nothing to restore: that is then returned, and nothing stored.
   * `refusal` and 'deleted' as for `commit`.
   */
  restoreBoard<F extends string, R extends string>(project: string, board: string, make: () => { update: Uint8Array; replaced: KeptState | null } | F, refusal: () => R | null): 'stored' | 'deleted' | F | R;

  /** Give a state in the history of a board of the project a name. `refusal` and 'deleted' as for `commit`. */
  nameRevision<R extends string>(project: string, id: string, name: string, refusal?: () => R | null): 'stored' | 'deleted' | R;

  /** The names of the pictures the history of a project's boards refers to. */
  revisionPictures(project: string): Set<string>;

  /**
   * Keep a board as it is now, as the state its YAML is edited from (see boardYaml.ts in src/collab),
   * for a limited time (see sqliteStore.ts); returns the token naming it, the same for a state still kept.
   */
  keepYamlBase(project: string, drawing: Doc): string;

  /** The state of a board a token names, or why there is none: `expired-base`, it is no longer kept; `unknown-base`, the token was not given for this board. */
  yamlBase(project: string, board: string, token: string): Doc | LostBase;

  /** Let go of what the store holds open: nothing is asked of it after. */
  close(): void;
}
