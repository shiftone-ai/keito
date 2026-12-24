import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

let page: ReturnType<typeof stubPage>;
beforeAll(() => void (page = stubPage()));
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a board written elsewhere while it is being read in', () => {
  it('keeps the other change and asks, rather than writing over it', async () => {
    const { boot, useStore } = await import('../src/model/store');
    const { backend, box } = versionedDisk([{ ...blank('aaa'), meta: { title: 'A', project: '' } }]);
    page.storage.set('keito:current', 'aaa');
    await boot(backend);
    // Written elsewhere (the command line); coming back to the window reads it in, slowly.
    box.kept.set('aaa', { doc: { ...blank('aaa'), meta: { title: 'A from CLI', project: '' } }, serial: 2 });
    box.delay = 100;
    page.listeners.focus();
    await vi.advanceTimersByTimeAsync(20);
    // An edit made here while it is read in.
    useStore.getState().mutate((d) => ({ ...d, meta: { ...d.meta, title: 'A here' } }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(box.kept.get('aaa')?.doc.meta.title).toBe('A from CLI');
    expect(useStore.getState().saving).toBe('conflict');
  });
});

describe('a board written elsewhere while other things go on in this window', () => {
  const open: { dispose(): void }[] = [];
  afterEach(() => open.splice(0).forEach((s) => s.dispose()));

  const board = (id: string, title = id): Doc => ({ ...blank(id), meta: { title, project: 'P' } });
  const device = (text: string): DeviceNode => ({ id: 'n1', type: 'device', x: 0, y: 0, w: 160, h: 0, text, maker: '', model: '', category: '', note: '', ports: [] });
  async function start(ids: string[]) {
    const { createEditSession } = await import('../src/model/store');
    const session = createEditSession({ page: true, device: null, pictures: null });
    open.push(session);
    const { backend, box } = versionedDisk(ids.map((id) => board(id)));
    page.storage.set('keito:current', ids[0]);
    await session.boot(backend);
    await vi.advanceTimersByTimeAsync(1000);
    /** Another writer's version of a board; the news of it comes when told. */
    const elsewhere = (id: string, title: string) => {
      const serial = box.kept.get(id)!.serial + 1;
      box.kept.set(id, { doc: board(id, title), serial });
      return () => box.notify({ id, serial });
    };
    const state = session.useStore.getState;
    const edit = (text: string) => state().mutate((d) => ({ ...d, nodes: [device(text)] }));
    return { backend, box, elsewhere, state, edit, saveNow: session.saveNow, title: (id: string) => box.kept.get(id)!.doc.meta.title, text: (id: string) => (box.kept.get(id)!.doc.nodes[0] as DeviceNode | undefined)?.text };
  }

  it('goes on asking, and writes nothing, when something else fails meanwhile', async () => {
    const w = await start(['aaa']);
    w.box.delay = 100;
    w.elsewhere('aaa', 'from CLI')();
    await vi.advanceTimersByTimeAsync(20);
    w.edit('here');
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.state().saving).toBe('conflict');

    w.backend.savePresets = async () => { throw new Error('busy'); };
    w.state().savePreset('n1');
    await vi.advanceTimersByTimeAsync(100);
    expect(w.state().saving).toBe('conflict');
    w.edit('here again');
    await vi.advanceTimersByTimeAsync(3000);
    expect(w.title('aaa')).toBe('from CLI');
    expect(w.state().saving).toBe('conflict');
  });

  it('is no conflict when the edit was saved before it, though ⌘S was pressed during the write', async () => {
    const w = await start(['aaa']);
    w.edit('here');
    await vi.advanceTimersByTimeAsync(300);
    w.box.saveDelay = 100;
    await vi.advanceTimersByTimeAsync(250);
    void w.saveNow();
    await vi.advanceTimersByTimeAsync(60);
    expect(w.text('aaa')).toBe('here');
    w.elsewhere('aaa', 'from CLI');
    await vi.advanceTimersByTimeAsync(500);
    expect([w.title('aaa'), w.state().saving]).toEqual(['from CLI', 'saved']);
  });

  /** bbb on screen, written elsewhere since; a read of it for its project, begun before it was opened, ends after that write. */
  async function lateRead() {
    const w = await start(['aaa', 'bbb']);
    w.box.delay = 400;
    w.elsewhere('bbb', 'first')();
    await vi.advanceTimersByTimeAsync(10);
    w.box.delay = 0;
    w.state().openBoard('bbb');
    await vi.advanceTimersByTimeAsync(10);
    expect(w.state().doc.meta.title).toBe('first');
    const news = w.elsewhere('bbb', 'second');
    await vi.advanceTimersByTimeAsync(500);
    return { ...w, news };
  }

  it('is shown once its news comes, after a read begun before it was opened', async () => {
    const w = await lateRead();
    w.news();
    await vi.advanceTimersByTimeAsync(100);
    expect(w.state().doc.meta.title).toBe('second');
    w.edit('here');
    await vi.advanceTimersByTimeAsync(1000);
    expect([w.title('bbb'), w.text('bbb'), w.state().saving]).toEqual(['second', 'here', 'saved']);
  });

  it.each([
    ['saved', async () => void (await vi.advanceTimersByTimeAsync(1000))],
    ['written as the page closes', async () => void (page.listeners.pagehide(), await vi.advanceTimersByTimeAsync(10))],
  ])('is not written over by an edit %s before its news comes', async (_, write) => {
    const w = await lateRead();
    w.edit('here');
    await write();
    expect(w.title('bbb')).toBe('second');
  });

  it.each([
    ['after it is read in', 50],
    ['while it is read in', 5],
  ])('is written on without asking when it says the same, edited %s', async (_, wait) => {
    const w = await start(['aaa']);
    w.box.delay = 20;
    w.elsewhere('aaa', 'aaa')();
    await vi.advanceTimersByTimeAsync(wait);
    w.edit('here');
    await vi.advanceTimersByTimeAsync(1000);
    expect([w.text('aaa'), w.state().saving]).toEqual(['here', 'saved']);
  });
});
