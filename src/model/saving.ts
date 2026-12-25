import { ask, tell } from '../platform/io';
import { type Backend, type BoardInfo, Conflict, Gone, dropUnsaved, keepUnsaved, newWriter } from '../platform/storage';
import { fingerprint } from './history';
import { fitLegends } from './legend';
import type { State } from './store';
import type { Saving } from './target';
import type { Doc } from './types';

/** What the saving of a board of this machine's store needs of the edit session. */
export interface SavingHost {
  get(): State;
  set(change: Partial<State> | ((s: State) => Partial<State>)): void;
  /** The store, once connected. */
  backend(): Backend | null;
  /** Whether the session still runs. */
  active(): boolean;
  /** A check that stays true while the board on screen is the one it was taken for (the session's scope). */
  scope(): () => boolean;
  say(text: string): void;
  /**
   * What goes out before a flush writes the board itself: the state it was opened in into its
   * history, and the shared things edited here to the project's other boards.
   */
  beforeFlush(): Promise<void>;
  /** What is done before the board is left: its state kept in its history. */
  beforeLeave(): Promise<void>;
  /** Whether shared things edited here are still on their way to the project's other boards, or held back until a conflict is settled. */
  sendingShared(): boolean;
  /** Whether nothing in `doc` is the user's to lose: it only took in shared things from the other boards. */
  onlyTaken(doc: Doc): boolean;
  /** Take in the board as the store has it now. */
  pickUp(): void;
}

/** The saving of a board of this machine's store, and what the rest of the session tells it. */
export interface LocalSaving extends Saving {
  /** Write `doc` once the writes sent before it are answered. */
  persist(doc: Doc): Promise<void>;
  /**
   * The board was written or deleted elsewhere since it was read here: nothing more goes out until the
   * user settles it (see resolveConflict), not even a save already waiting to fire.
   */
  enterConflict(kind: 'conflict' | 'gone'): void;
  /** Autosave shortly after every change. */
  autosave(s: State, prev: State): void;
  /** The board as the store holds it, as last read from or written to it. */
  stored(): Doc | null;
  /** The store holds `doc` now, at the version last read or written (read from it, or written over it by the user's choice). */
  setStored(doc: Doc): void;
  /** The version `stored` was read or written at (see Backend.serialOf). */
  storedAt(): number | undefined;
  /** A board put on screen as the store holds it: nothing of the board before is written or tried again. */
  reset(doc: Doc): void;
  /** The write waiting for the board on screen goes nowhere (the board is being deleted). */
  cancel(): void;
  stop(): void;
}

const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

/**
 * Writing a board of this machine's store: shortly after each edit, one write at a time, tried again
 * after a failure, and held once the board was written or deleted elsewhere until the user settles
 * it (see resolveConflict).
 */
export function localSaving(host: SavingHost): LocalSaving {
  /** The doc as last read from or written to storage; equal to the current doc means nothing to save. */
  let stored: Doc | null = null;
  /**
   * The version `stored` was read or written at. Not asked of the store at each write: a read of the
   * board for its project, begun before it was opened, moves the store's own on without the screen.
   */
  let storedAt: number | undefined;
  let timer: number | undefined;
  /**
   * Writes go out one after another. Two at once would both be made on the same version of the
   * board, and the second be refused as if the board had been changed elsewhere.
   */
  let writing: Promise<void> = Promise.resolve();
  /** Writes sent and not yet answered. */
  let inFlight = 0;
  /** The last of those writes: the same doc is not written once more after it. */
  let last: { doc: Doc; done: Promise<void> } | null = null;
  /** This page, by which it knows what it kept in the browser from what others did. */
  const page = newWriter();
  /** The board this page kept in the browser as it was closing. */
  let kept: string | null = null;
  let retryTimer = 0;
  let retries = 0;

  function setStored(doc: Doc): void {
    stored = doc;
    storedAt = host.backend()?.serialOf?.(doc.id);
    if (host.get().doc === doc) letGo();
  }

  /** What this page kept is saved, or the user has let it go: only a page closed for good leaves it to the next. */
  function letGo(): void {
    if (kept) dropUnsaved(page, kept, host.backend()?.folder);
    kept = null;
  }

  function persist(doc: Doc): Promise<void> {
    if (last?.doc === doc) return last.done;
    const b = host.backend();
    const current = host.scope();
    inFlight++;
    const done = writing.then(() => b && current() ? write(b, doc, current) : undefined).finally(() => {
      inFlight--;
      if (last?.done === done) last = null;
    });
    last = { doc, done };
    writing = done.catch(() => {});
    return done;
  }

  /**
   * A write that failed for no lasting reason (the folder busy with another writer, the dev server
   * restarting, a moment offline) is tried again a little later, longer each time, until one goes
   * through. Refusals the user has to settle (conflict, gone) are left to them.
   */
  function retryLater(): void {
    clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      const s = host.get();
      if (s.saving === 'error' && s.ready && s.doc !== stored) void persist(s.doc);
    }, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
  }

  function enterConflict(kind: 'conflict' | 'gone'): void {
    clearTimeout(timer);
    const { deleting, doc } = host.get();
    if (deleting === doc.id) return;
    host.set({ saving: kind });
  }

  async function write(b: Backend, doc: Doc, current: () => boolean): Promise<void> {
    if (!current()) return;
    // A write already sent may finish after its board is closed; its result belongs to that board.
    const here = () => current() && host.get().doc.id === doc.id;
    // Once the board is in conflict, only the user's choice writes it (a save queued before goes nowhere).
    const held = host.get().saving;
    if (here() && (held === 'conflict' || held === 'gone')) return;
    if (here()) host.set({ saving: 'saving' });
    try {
      await b.save(doc, false, storedAt);
      if (!host.active()) return;
      const info: BoardInfo = { id: doc.id, title: doc.meta.title, updated: Date.now(), project: doc.meta.project || undefined, kind: doc.kind };
      host.set((s) => ({ boards: [info, ...s.boards.filter((x) => x.id !== doc.id)] }));
      if (!current()) return;
      setStored(doc);
      retries = 0;
      clearTimeout(retryTimer);
      if (here()) host.set({ saving: host.get().doc === doc ? 'saved' : 'saving', saveError: null });
    } catch (e) {
      if (!here()) return console.error(e);
      // Written or deleted elsewhere since it was read here: the user settles it (see resolveConflict).
      if (e instanceof Conflict) return host.onlyTaken(host.get().doc) ? host.pickUp() : enterConflict('conflict');
      if (e instanceof Gone) return void enterConflict('gone');
      console.error(e);
      host.set({ saving: 'error', saveError: e instanceof Error ? e.message : String(e) });
      retryLater();
    }
  }

  async function saveNow(): Promise<void> {
    const current = host.scope();
    clearTimeout(retryTimer);
    clearTimeout(timer);
    retries = 0;
    const s = host.get();
    const pending = s.doc !== stored;
    if (s.saving === 'error' && s.ready && pending) await persist(s.doc).catch(() => {});
    else await flush();
    if (current() && host.get().saving === 'saved') host.say(pending ? '保存しました' : '保存済みです（変更は自動で保存されます）');
  }

  async function flush(): Promise<boolean> {
    const current = host.scope();
    clearTimeout(timer);
    await host.beforeFlush();
    if (!current()) return false;
    clearTimeout(timer);
    const { doc, ready, saving } = host.get();
    // A conflict is never settled unasked.
    if (ready && saving !== 'conflict' && saving !== 'gone' && doc !== stored) await persist(doc);
    else await writing;
    if (!current()) return false;
    const s = host.get();
    return !s.ready || (s.doc === stored && s.saving !== 'conflict' && s.saving !== 'gone' && s.saving !== 'error');
  }

  /**
   * Its state kept in its history, the board on screen may be left once its changes are written, or
   * the user lets go of those that cannot be (changed or deleted elsewhere, or the store unreachable).
   * This includes edits made while a write is under way.
   */
  async function leave(): Promise<boolean> {
    const current = host.scope();
    await host.beforeLeave();
    if (!current()) return false;
    do {
      if (await flush()) return true;
      if (!current()) return false;
    } while (host.get().saving === 'saving');
    const saving = host.get().saving;
    if (saving === 'conflict') {
      await tell('このボードはほかの場所で更新されています。先に上の「読み込む」か「この画面で上書き」を選んでください。');
      return false;
    }
    const why = saving === 'gone' ? 'このボードはほかの場所で削除されています。' : 'このボードの変更を保存できていません。';
    return ask(`${why}\n保存されていない変更を捨てて、切り替えますか？`);
  }

  const unsaved = (): Doc | null => {
    const { doc, ready } = host.get();
    return ready && doc !== stored ? doc : null;
  };

  /**
   * Closing within the autosave delay: what the store can take as the page goes is written then (see
   * exit); a board it cannot, or changes that cannot be written at all (changed or deleted
   * elsewhere, a failed write), make the browser ask before they are lost.
   */
  function closing(): boolean {
    const doc = unsaved();
    const b = host.backend();
    if (!b) return false;
    // What goes to the other boards cannot be sent as the page goes: it asks, and finishes sending meanwhile.
    if (host.sendingShared()) return void flush(), true;
    if (!doc) return false;
    const stuck = ['conflict', 'gone', 'error'].includes(host.get().saving);
    // A write still under way: the one sent on leaving would be made on the version before it and be
    // refused, the last edits lost. The page asks, and finishes writing meanwhile.
    if (!stuck && !inFlight && b.fitsExitSave(doc)) return false;
    if (!stuck) void flush();
    return true;
  }

  /** Whether the write made as the page goes is taken is never heard: what it carries is kept in the browser too. */
  function keep(doc: Doc): void {
    const base = stored && fitLegends(stored);
    if (!base || fingerprint(base) === fingerprint(doc) || host.onlyTaken(doc)) return letGo();
    try {
      keepUnsaved({ page, at: new Date().toISOString(), doc, base }, host.backend()?.folder);
      kept = doc.id;
    } catch (e) {
      console.error(e);
    }
  }

  function exit(): void {
    const doc = unsaved();
    const b = host.backend();
    if (!doc) letGo();
    if (!doc || !b) return;
    if (b.mode === 'server') keep(doc);
    if (['conflict', 'gone'].includes(host.get().saving)) return;
    b.exitSave(doc, storedAt);
  }

  function autosave(s: State, prev: State): void {
    if (!s.ready || s.doc === prev.doc || s.doc === stored || s.saving === 'conflict' || s.saving === 'gone') return;
    clearTimeout(timer);
    if (s.saving !== 'saving') host.set({ saving: 'saving' });
    timer = window.setTimeout(() => void persist(host.get().doc), 500);
  }

  function stop(): void {
    clearTimeout(timer);
    clearTimeout(retryTimer);
  }

  return {
    persist,
    enterConflict,
    saveNow,
    flush,
    leave,
    closing,
    exit,
    autosave,
    failed(): void {
      const { doc, saving } = host.get();
      if (doc !== stored && saving !== 'conflict' && saving !== 'gone') host.set({ saving: 'error' });
    },
    stored: () => stored,
    setStored,
    storedAt: () => storedAt,
    reset(doc) {
      letGo();
      setStored(doc);
      retries = 0;
      stop();
    },
    cancel(): void {
      clearTimeout(timer);
    },
    stop,
  };
}
