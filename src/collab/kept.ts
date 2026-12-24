/**
 * The copy of a shared project kept on this device, so that the project opens again after a reload,
 * a restart or offline, with the edits made here that the server has not confirmed. Where it is kept
 * is the platform's (see DeviceStore); what is kept, and when it is written, is this module's.
 */
import * as Y from 'yjs';
import { isQuotaError } from '../platform/storage';
import type { Role } from './protocol';
import type { LinkRefusal } from './refusals';

/** A shared project as this device keeps it. */
export interface KeptProject {
  /** The project's Yjs state as this device holds it, its edits not yet confirmed included. */
  state: Uint8Array;
  /** This device's edits the server has not confirmed stored, oldest first, by op id (as committed). */
  pending: Map<string, Uint8Array>;
  /**
   * Whether the server let this device edit the project: false in a viewer's copy (see viewed), and
   * once it turned the device away. The copy is then left as it is, its unconfirmed edits unsent,
   * for the user to take out or let go.
   */
  editable: boolean;
  /** What the server last said this device may do in the project; absent in a copy kept before it was recorded. */
  role?: Role;
  /** Why the server turned the device away (see client.ts); absent in a viewer's copy, and in one turned away before it was kept. */
  refusal?: LinkRefusal;
}

/** Whether a copy is a viewer's: opened to be looked at, offline too. It holds no edits, or it is one turned away. */
export const viewed = (kept: KeptProject): boolean => !kept.editable && kept.role === 'viewer' && !kept.refusal && !kept.pending.size;

/** Whether a copy is one the server turned away. */
export const turnedAway = (kept: KeptProject): boolean => !kept.editable && !viewed(kept);

/**
 * Where this device keeps its copies of shared projects, by key. `change` hands `edit` the copy kept
 * now and writes what it returns (null takes the copy off the device), as one write that no other
 * page's change of the same key comes between; it rejects when the write fails (the device full, its
 * storage blocked).
 */
export interface DeviceStore {
  load(key: string): Promise<KeptProject | null>;
  change(key: string, edit: (kept: KeptProject | null) => KeptProject | null): Promise<void>;
}

/**
 * Whether what this page holds is kept on the device: `saved`, as it is now; `saving`, a write under
 * way; `failed`, the last write failed (and what is not confirmed lives only in this page);
 * `none`, this page keeps nothing (no device store).
 */
export type DeviceState = 'saved' | 'saving' | 'failed' | 'none';

/** What this page holds of the project, to be kept. */
type Held = Pick<KeptProject, 'state' | 'pending'>;

/** What the server has told this page: why it was turned away, what it may do, and whether that is still to be recorded in the copy. */
interface Told {
  refusal: LinkRefusal | null;
  role: Role | null;
  unrecorded: boolean;
}

/**
 * The role to record in the copy. Once recorded by the page told it, it is not written again with
 * each change: a viewer's page would take the copy from an editor's page of the project on this
 * device. Edits made here say this page edits, whatever another page recorded since.
 */
function roleOf(kept: KeptProject | null, held: Held, told: Told): Role | undefined {
  if (told.role && (told.unrecorded || !kept)) return told.role;
  return kept?.role === 'viewer' && held.pending.size ? 'editor' : kept?.role;
}

/** A failure to write as the user is told it. */
function reasonOf(e: unknown): string {
  if (isQuotaError(e)) return '端末の空き容量が足りません';
  return e instanceof Error ? e.message || e.name : String(e);
}

/**
 * What is kept once this page's `held` is written over `kept`; null for nothing. Another page of the
 * project on this device may have written its own edits there: they are kept beside this page's, not
 * written over; and a page the server turned away (`told.refusal`) has the copy stay so, whatever a
 * page still open writes after, as long as it holds an edit not sent. A viewer's copy holding such
 * edits is one turned away too ('read-only').
 */
function merged(kept: KeptProject | null, held: Held, told: Told, confirmed: Set<string>): KeptProject | null {
  const pending = new Map([...(kept?.pending ?? [])].filter(([op]) => !confirmed.has(op)));
  for (const [op, update] of held.pending) pending.set(op, update);
  const role = roleOf(kept, held, told);
  const away = !!told.refusal || (!!kept && turnedAway(kept));
  // Not kept turned away with nothing unsent: there is nothing in it to take out, and kept it would keep this device from keeping the project once let in again.
  if (away && !pending.size) return null;
  const state = kept ? Y.mergeUpdates([kept.state, held.state]) : held.state;
  const copy = { state, pending, ...(role ? { role } : {}) };
  if (away) return { ...copy, editable: false, refusal: told.refusal ?? kept?.refusal };
  if (role !== 'viewer') return { ...copy, editable: true };
  return { ...copy, editable: false, ...(pending.size ? { refusal: 'read-only' } : {}) };
}

/**
 * Keep the project `key` on the device as this page holds it (`hold` reads that). Each `changed`
 * writes it again, one write at a time: changes made during a write go in the next one. A failed
 * write stays failed until one succeeds: the next change tries again. `notify` is called whenever
 * `state` changes.
 */
export function keepCopy(device: DeviceStore | null, key: string, hold: () => Held, notify: () => void) {
  let store = device;
  let state: DeviceState = store ? 'saved' : 'none';
  let failure: string | null = null;
  let writing: Promise<void> | null = null;
  let dirty = false;
  /** As far as this page has heard (a viewer's copy opened from: as another page, or this one before, had). */
  let told: Told = { refusal: null, role: null, unrecorded: false };
  /** Ops confirmed here, to be taken out of the copy by the next write. */
  const confirmed = new Set<string>();
  /** What this page held when it stopped: written in place of what it holds no more. */
  let last: Held | null = null;

  async function write(): Promise<void> {
    if (!store) return;
    dirty = false;
    const held = last ?? hold();
    const gone = new Set(confirmed);
    const heard = told;
    let kept = true;
    try {
      await store.change(key, (copy) => {
        const next = merged(copy, held, heard, gone);
        kept = !!next;
        return next;
      });
      gone.forEach((op) => confirmed.delete(op));
      // Not when told anew during the write: that is still to be recorded.
      if (told === heard) told = { ...told, unrecorded: false };
      if (!kept) [store, state, failure] = [null, 'none', null];
      else if (!dirty) [state, failure] = ['saved', null];
    } catch (e) {
      [state, failure] = ['failed', reasonOf(e)];
    }
    writing = dirty && store ? write() : null;
    notify();
  }

  function changed(): void {
    if (!store) return;
    dirty = true;
    if (writing) return;
    // Not said to be saving while failed: it is not kept until a write succeeds.
    if (state !== 'failed') state = 'saving';
    writing = write();
  }

  return {
    /**
     * The copy kept on the device, to open the project from; null for none, and for one that cannot
     * be read. A viewer's copy is to be looked at only (see viewed). A copy the server turned away
     * (see turnedAway) comes back as it is, its edits unsent, for the user to take out or let go (see
     * discard); only the server, answering again, says whether this device may edit. One turned away
     * with nothing unsent is taken off the device.
     */
    async load(): Promise<KeptProject | null> {
      let kept: KeptProject | null;
      try {
        kept = (await store?.load(key)) ?? null;
      } catch (e) {
        [state, failure] = ['failed', reasonOf(e)];
        return null;
      }
      if (kept && viewed(kept)) told = { ...told, role: 'viewer' };
      if (!kept || !turnedAway(kept) || kept.pending.size) return kept;
      // Not left (kept so by an earlier version): it would keep this device from keeping the project once let in (see merged). Not told when it cannot be taken off: the next open tries again.
      await store?.change(key, (now) => (now && turnedAway(now) && !now.pending.size ? null : now)).catch(() => {});
      return null;
    },
    changed,
    /** The server let this page in with `role`: recorded in the copy by the next write (see changed). */
    admitted(role: Role): void {
      told = { ...told, role, unrecorded: true };
    },
    /**
     * The server turned this page away, for `reason`: the copy is kept as one not to open again as
     * editable (see load), so that edits the server refused are not taken offline either, nor sent.
     */
    refused(reason: LinkRefusal): void {
      told = { ...told, refusal: reason };
      changed();
    },
    /**
     * Take a copy the server turned away off the device (its edits taken out, or let go), once the
     * writes under way are done; one let in since, by another page, stays. Nothing is kept after.
     */
    async discard(): Promise<void> {
      // Not stopped before the writes under way are done: the refusal queued behind one would go unwritten, and the copy, left editable, be taken for one let in since.
      while (writing) await writing;
      const was = store;
      [store, state, failure] = [null, 'none', null];
      await was?.change(key, (kept) => (kept && turnedAway(kept) ? null : kept));
      notify();
    },
    /**
     * The copy kept on the device once the writes under way are done, with what other pages of the
     * project on this device kept there beside this page's (see merged); null for none, and for one
     * that cannot be read.
     */
    async settled(): Promise<KeptProject | null> {
      while (writing) await writing;
      return (await store?.load(key).catch(() => null)) ?? null;
    },
    /** An op the server confirmed stored: it leaves the copy. */
    confirmed(op: string): void {
      confirmed.add(op);
      changed();
    },
    state: (): DeviceState => state,
    failure: (): string | null => failure,
    /** Write what this page holds once more, as it is now, and nothing after. */
    stop(): void {
      if (last) return;
      last = hold();
      changed();
    },
  };
}
