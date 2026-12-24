import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Backend } from '../src/platform/storage';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

let page: ReturnType<typeof stubPage>;
const open: { dispose(): void }[] = [];
beforeAll(() => void (page = stubPage()));
afterEach(() => {
  open.splice(0).forEach((s) => s.dispose());
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const pc = (doc: Doc) => doc.nodes.find((n) => n.id === 'n1') as DeviceNode | undefined;
const shared = (p: Partial<DeviceNode> = {}): DeviceNode => ({ id: 'n1', type: 'device', x: 0, y: 0, w: 160, h: 0, text: 'old', ip: 'old', maker: '', model: '', category: '', note: '', ports: [], shared: 'pc', sharedAt: 1, ...p });
const other = (p: Partial<DeviceNode> = {}): DeviceNode => shared({ id: 'n2', text: 'own', shared: undefined, sharedAt: undefined, ...p });
const board = (id: string, nodes = [shared()], project = 'P'): Doc => ({ ...blank(id), meta: { title: id, project }, nodes });

/** A folder with a window on the first of `boards`. */
async function start(...boards: Doc[]) {
  const { createEditSession } = await import('../src/model/store');
  const { backend, box, another } = versionedDisk(boards);
  const windowOn = async (id: string, on: Backend) => {
    const session = createEditSession({ page: true, device: null, pictures: null });
    open.push(session);
    page.storage.set('keito:current', id);
    await session.boot(on);
    await wait(500);
    return session.useStore.getState;
  };
  const file = (id: string) => box.kept.get(id)!.doc;
  /** Write a board as the command line would, on the version the file has now. */
  const elsewhere = (id: string, change: (d: Doc) => Doc) => {
    const { doc, serial } = box.kept.get(id)!;
    box.kept.set(id, { doc: change(doc), serial: serial + 1 });
    box.notify({ id, serial: serial + 1 });
  };
  return { file, elsewhere, s: await windowOn(boards[0].id, backend), windowOn: (id: string) => windowOn(id, another()), names: (...ids: string[]) => ids.map((id) => pc(file(id))?.text) };
}

const at = (doc: Doc, id: string) => doc.nodes.find((n) => n.id === id)?.x;

describe('the undo steps of a board', () => {
  it('stay when a shared device was edited on another board, which keeps its new name', async () => {
    const w = await start(board('aaa', [shared(), other()]), board('bbb'));
    w.s().updateNode('n2', { x: 5 });
    await wait(1500);
    w.s().openBoard('bbb');
    await wait(500);
    w.s().updateNode('n1', { text: 'new' });
    await wait(2000);
    w.s().openBoard('aaa');
    await wait(500);
    w.s().undo();
    await wait(3000);
    expect(at(w.s().doc, 'n2')).toBe(0);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('stay when another window edited a shared device', async () => {
    const w = await start(board('aaa', [shared(), other()]), board('bbb'));
    const second = await w.windowOn('bbb');
    w.s().updateNode('n2', { x: 5 });
    await wait(1500);
    second().updateNode('n1', { text: 'new' });
    await wait(3000);
    expect(pc(w.s().doc)?.text).toBe('new');
    w.s().undo();
    await wait(3000);
    expect(at(w.s().doc, 'n2')).toBe(0);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('stay when the file of the board on screen was given the new name first', async () => {
    const w = await start(board('aaa', [shared(), other()]));
    w.s().updateNode('n2', { x: 5 });
    await wait(1500);
    w.elsewhere('aaa', (d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'n1' ? { ...n, text: 'new', sharedAt: Date.now() } : n)) as Doc['nodes'] }));
    await wait(1000);
    expect(pc(w.s().doc)?.text).toBe('new');
    w.s().undo();
    await wait(2000);
    expect(at(w.file('aaa'), 'n2')).toBe(0);
    expect(w.names('aaa')).toEqual(['new']);
  });

  it('stay on a software board when the device its software runs on was renamed', async () => {
    const app = shared({ id: 'app', text: 'app', shared: undefined, sharedAt: undefined, runsOn: 'pc' });
    const w = await start({ ...board('sss', [app, other()]), kind: 'software' }, board('aaa'));
    w.s().updateNode('n2', { x: 5 });
    await wait(1500);
    w.s().openBoard('aaa');
    await wait(500);
    w.s().updateNode('n1', { text: 'new' });
    await wait(2000);
    w.s().openBoard('sss');
    await wait(500);
    w.s().undo();
    await wait(2000);
    expect(at(w.file('sss'), 'n2')).toBe(0);
    expect(w.file('sss').nodes.find((n) => n.id === 'app')).toMatchObject({ host: 'new' });
  });

  it('are let go of when anything else of the board was changed elsewhere', async () => {
    const w = await start(board('aaa', [shared(), other()]), board('bbb'));
    w.s().updateNode('n2', { x: 5 });
    await wait(1500);
    w.s().openBoard('bbb');
    await wait(500);
    w.elsewhere('aaa', (d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'n1' ? { ...n, x: 9 } : n)) }));
    await wait(500);
    w.s().openBoard('aaa');
    await wait(500);
    expect(at(w.s().doc, 'n1')).toBe(9);
    expect(w.s().past).toEqual([]);
  });

  it('take back a rename though the address of the device was changed elsewhere since, which stays', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { text: 'new' });
    await wait(3000);
    w.elsewhere('bbb', (d) => ({ ...d, nodes: [{ ...pc(d)!, ip: 'new', sharedAt: Date.now() }] }));
    await wait(2000);
    expect(pc(w.s().doc)?.ip).toBe('new');
    w.s().undo();
    await wait(3000);
    for (const id of ['aaa', 'bbb']) expect(pc(w.file(id))).toMatchObject({ text: 'old', ip: 'new' });
  });
});
