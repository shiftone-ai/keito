import { vi } from 'vitest';
import { Conflict, Gone } from '../src/platform/storage';
import type { Backend, BoardNews } from '../src/platform/storage';
import type { Doc } from '../src/model/types';

/**
 * The store runs in a page: give it just enough of one. Returns the page's event listeners. Timers
 * are fake unless `realTimers` (for talking to a real server).
 */
export function stubPage({ realTimers = false } = {}): { listeners: Record<string, (e?: unknown) => void>; storage: Map<string, string> } {
  const listeners: Record<string, (e?: unknown) => void> = {};
  const handlers = new Map<string, Set<(e?: unknown) => void>>();
  const storage = new Map<string, string>();
  if (!realTimers) vi.useFakeTimers();
  vi.stubGlobal('window', {
    setTimeout, clearTimeout,
    addEventListener: (k: string, f: (e?: unknown) => void) => {
      if (!handlers.has(k)) handlers.set(k, new Set());
      handlers.get(k)!.add(f);
      listeners[k] = (e) => handlers.get(k)?.forEach((hear) => hear(e));
    },
    removeEventListener: (k: string, f: (e?: unknown) => void) => handlers.get(k)?.delete(f),
    alert: () => {}, confirm: () => true,
  });
  // No canvas to measure text on: sizes are worked out as without a page.
  vi.stubGlobal('document', { getElementById: () => null, addEventListener: () => {}, visibilityState: 'visible', createElement: () => ({ getContext: () => null }) });
  const calls = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) };
  // Object.keys(localStorage) lists what it holds.
  vi.stubGlobal('localStorage', new Proxy(calls, {
    ownKeys: () => [...Object.keys(calls), ...storage.keys()],
    getOwnPropertyDescriptor: (_, k) => ({ value: undefined, enumerable: storage.has(String(k)), configurable: true, writable: true }),
  }));
  vi.stubGlobal('location', { hash: '', pathname: '/', search: '' });
  vi.stubGlobal('history', { replaceState: () => {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  return { listeners, storage };
}

/**
 * A folder of boards that, like the real ones, numbers each write and refuses one made on an older
 * version (Conflict) or on a board deleted meanwhile (Gone). `delay` holds up reads, `saveDelay` writes.
 * `another` opens it in another window: each hears of the other's writes 120 ms later.
 */
export function versionedDisk(boards: Doc[]) {
  const kept = new Map<string, { doc: Doc; serial: number }>(boards.map((d) => [d.id, { doc: d, serial: 1 }]));
  const states = new Map<string, Doc>();
  const watchers = new Map<(news: BoardNews) => void, Backend>();
  const box = { kept, delay: 0, saveDelay: 0, notify: (news: BoardNews) => watchers.forEach((_, hear) => hear(news)) };
  const open = (): Backend => {
    const known = new Map<string, number>();
    const backend: Backend = {
      mode: 'server',
      assets: false,
      watch: (hear) => { watchers.set(hear, backend); return () => { watchers.delete(hear); }; },
      assetUrl: (_, src) => src,
      fitsExitSave: () => true,
      exitSave: (doc, on) => void backend.save(doc, false, on).catch(() => {}),
      serialOf: (id) => known.get(id),
      list: async () => [...kept.values()].map(({ doc }) => ({ id: doc.id, title: doc.meta.title, updated: 0, project: doc.meta.project || undefined, kind: doc.kind })),
      load: async (id) => {
        if (box.delay) await new Promise((r) => setTimeout(r, box.delay));
        const k = kept.get(id);
        if (!k) return null;
        known.set(id, k.serial);
        return structuredClone(k.doc);
      },
      save: async (doc, force, on) => {
        if (box.saveDelay) await new Promise((r) => setTimeout(r, box.saveDelay));
        const k = kept.get(doc.id);
        const base = force ? undefined : (on ?? known.get(doc.id));
        if (base !== undefined && !k) throw new Gone();
        if (base !== undefined && k && k.serial !== base) throw new Conflict(k.serial);
        const serial = (k?.serial ?? 0) + 1;
        kept.set(doc.id, { doc, serial });
        known.set(doc.id, serial);
        for (const [hear, window] of watchers) if (window !== backend) setTimeout(() => watchers.has(hear) && hear({ id: doc.id, serial }), 120);
      },
      remove: async (id) => void kept.delete(id),
      unreadable: async () => [],
      trash: async () => [],
      restore: async () => '',
      putAsset: async (_, d) => d,
      saveRevision: async (id, revision, doc) => {
        if (box.saveDelay) await new Promise((r) => setTimeout(r, box.saveDelay));
        states.set(`${id}/${revision}`, doc);
      },
      loadRevision: async (id, revision) => structuredClone(states.get(`${id}/${revision}`) ?? null),
      removeRevision: async (id, revision) => void states.delete(`${id}/${revision}`),
      loadPresets: async () => [],
      savePresets: async () => {},
    };
    return backend;
  };
  return { backend: open(), box, another: open };
}
