import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

let page: ReturnType<typeof stubPage>;
const open: { dispose(): void }[] = [];
beforeAll(() => void (page = stubPage()));
afterEach(() => open.splice(0).forEach((s) => s.dispose()));
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const device = (doc: Doc, id = 'n1') => doc.nodes.find((n) => n.id === id) as DeviceNode;

/** Board aaa with a state kept as 'v1' (n1 at 0, named old), then moved to 50; bbb has the same shared n1, and n2 is aaa's own. */
async function start() {
  const { createEditSession, shownDoc } = await import('../src/model/store');
  const node = (id: string, p: Partial<DeviceNode> = {}): DeviceNode => ({ id, type: 'device', x: 0, y: 0, w: 160, h: 0, text: 'old', maker: '', model: '', category: '', note: '', ports: [], ...p });
  const shared = node('n1', { shared: 'pc', sharedAt: 1 });
  const { backend, box } = versionedDisk([
    { ...blank('aaa'), meta: { title: 'aaa', project: 'P' }, nodes: [shared, node('n2')] },
    { ...blank('bbb'), meta: { title: 'bbb', project: 'P' }, nodes: [shared] },
  ]);
  const session = createEditSession({ page: true, device: null, pictures: null });
  open.push(session);
  page.storage.set('keito:current', 'aaa');
  await session.boot(backend);
  await wait(1000);
  const s = session.useStore.getState;
  s().nameState('v1');
  await wait(1000);
  s().updateNode('n1', { x: 50 });
  await wait(1500);
  const v1 = s().doc.revisions!.find((r) => r.name === 'v1')!.id;
  /** The next reads of older states take this long. */
  const slowStates = (ms: number) => {
    const load = backend.loadRevision;
    vi.spyOn(backend, 'loadRevision').mockImplementation(async (...at) => {
      await new Promise((r) => setTimeout(r, ms));
      return load(...at);
    });
  };
  return {
    backend, s, v1, slowStates,
    shown: () => shownDoc(s()),
    file: (id = 'aaa') => box.kept.get(id)!.doc,
    box,
    look: async () => {
      s().viewRevision(v1);
      await wait(100);
      expect(s().viewing).toBeTruthy();
    },
    /** Another writer changes a board's title (and the name of its n1), and this window hears of it. */
    elsewhere: (id: string, title: string, name?: string) => {
      const { doc, serial } = box.kept.get(id)!;
      const nodes = doc.nodes.map((n) => (name && n.id === 'n1' ? { ...n, text: name, sharedAt: Date.now() } : n)) as Doc['nodes'];
      box.kept.set(id, { doc: { ...doc, meta: { ...doc.meta, title }, nodes }, serial: serial + 1 });
      box.notify({ id, serial: serial + 1 });
    },
  };
}

describe('an older state on screen', () => {
  it('leaves the board and its undo steps as they were', async () => {
    const w = await start();
    await w.look();
    expect(device(w.shown()).x).toBe(0);
    w.s().undo();
    w.s().updateNode('n1', { x: 7 });
    w.s().exitRevision();
    expect(device(w.shown()).x).toBe(50);
    w.s().undo();
    expect(device(w.shown()).x).toBe(0);
  });

  it('keeps an edit made while it was being read', async () => {
    const w = await start();
    w.slowStates(100);
    w.s().viewRevision(w.v1);
    await wait(10);
    w.s().updateNode('n1', { x: 9 });
    await wait(200);
    expect(w.s().viewing).toBeTruthy();
    w.s().exitRevision();
    await wait(2000);
    expect([device(w.shown()).x, device(w.file()).x]).toEqual([9, 9]);
  });

  it('is not opened once the user went back to the board while it was being read', async () => {
    const w = await start();
    await w.look();
    w.slowStates(300);
    w.s().viewRevision(w.v1);
    await wait(10);
    w.s().exitRevision();
    w.s().updateNode('n1', { x: 9 });
    await wait(1000);
    expect(w.s().viewing).toBeNull();
    expect([device(w.shown()).x, device(w.file()).x]).toEqual([9, 9]);
  });

  it('is never what overwrites a change made elsewhere', async () => {
    const w = await start();
    w.slowStates(100);
    w.s().viewRevision(w.v1);
    await wait(10);
    w.s().updateNode('n1', { x: 9 });
    await wait(150);
    w.elsewhere('aaa', 'elsewhere');
    await wait(1000);
    expect(w.s()).toMatchObject({ viewing: {}, saving: 'conflict' });
    w.s().resolveConflict('overwrite');
    await wait(1000);
    expect(device(w.file()).x).toBe(9);
  });

  it('gives way to the board as written elsewhere meanwhile', async () => {
    const w = await start();
    await w.look();
    w.elsewhere('aaa', 'elsewhere');
    await wait(1000);
    w.s().exitRevision();
    expect(w.shown().meta.title).toBe('elsewhere');
    w.s().updateNode('n1', { x: 9 });
    await wait(1000);
    expect(w.file().meta.title).toBe('elsewhere');
  });

  it('takes in a shared device renamed elsewhere meanwhile, so that a later edit does not bring its old name back', async () => {
    const w = await start();
    await w.look();
    w.elsewhere('aaa', 'aaa', 'elsewhere');
    w.elsewhere('bbb', 'bbb', 'elsewhere');
    await wait(1000);
    w.s().exitRevision();
    await wait(3000);
    w.s().updateNode('n1', { ip: '10.0.0.9' });
    await wait(3000);
    expect(['aaa', 'bbb'].map((id) => device(w.file(id)))).toMatchObject([
      { text: 'elsewhere', ip: '10.0.0.9' },
      { text: 'elsewhere', ip: '10.0.0.9' },
    ]);
    expect(w.s().saving).toBe('saved');
  });

  it('keeps a name given meanwhile once another board is opened', async () => {
    const w = await start();
    await w.look();
    w.s().renameRevision(w.v1, 'handed in');
    w.s().openBoard('bbb');
    await wait(1000);
    expect(w.s().doc.id).toBe('bbb');
    expect(w.file().revisions?.map((r) => r.name)).toContain('handed in');
  });
});

describe('going back to an older state', () => {
  it("brings back the drawing, and keeps the shared devices' newer particulars, here and on the other boards", async () => {
    const w = await start();
    w.s().updateNode('n1', { text: 'new' });
    w.s().updateNode('n2', { text: 'new' });
    await wait(3000);
    await w.look();
    w.s().restoreRevision();
    await wait(3000);
    expect(device(w.shown())).toMatchObject({ x: 0, text: 'new' });
    expect(device(w.shown(), 'n2').text).toBe('old');
    w.s().updateNode('n1', { ip: '10.0.0.2' });
    await wait(3000);
    expect(['aaa', 'bbb'].map((id) => device(w.file(id)).text)).toEqual(['new', 'new']);
    w.s().undo();
    w.s().undo();
    expect(device(w.shown())).toMatchObject({ x: 50, text: 'new' });
  });

  it('is not followed by another state that was still being read', async () => {
    const w = await start();
    await w.look();
    w.slowStates(300);
    w.s().viewRevision(w.s().doc.revisions!.at(-1)!.id);
    await wait(10);
    w.s().restoreRevision();
    await wait(1000);
    expect(w.s().viewing).toBeNull();
    expect(device(w.shown()).x).toBe(0);
  });

  it('is called off by an edit made after leaving that state', async () => {
    const w = await start();
    await w.look();
    w.elsewhere('aaa', 'elsewhere');
    await wait(1000);
    w.box.saveDelay = 200;
    w.s().restoreRevision();
    await wait(10);
    w.s().exitRevision();
    w.s().updateNode('n1', { x: 9 });
    await wait(3000);
    expect([device(w.shown()).x, device(w.file()).x]).toEqual([9, 9]);
  });
});

describe('an edit made during a wait', () => {
  it('is one undo away after the version written elsewhere is taken in', async () => {
    const w = await start();
    w.elsewhere('aaa', 'elsewhere');
    w.s().updateNode('n1', { x: 60 });
    await wait(1000);
    expect(w.s().saving).toBe('conflict');
    w.box.delay = 100;
    w.s().resolveConflict('reload');
    await wait(10);
    w.s().updateNode('n1', { y: 7 });
    await wait(1000);
    expect(w.shown().meta.title).toBe('elsewhere');
    w.s().undo();
    expect(device(w.shown())).toMatchObject({ x: 60, y: 7 });
  });

  it('is written to the board left for a new one', async () => {
    const w = await start();
    w.box.delay = 100;
    w.s().newBoard();
    await wait(20);
    w.s().updateNode('n1', { x: 9 });
    await wait(3000);
    expect(w.s().doc.id).not.toBe('aaa');
    expect(device(w.file()).x).toBe(9);
  });
});
