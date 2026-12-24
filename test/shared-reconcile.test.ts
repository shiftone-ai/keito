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
  return { box, backend, file, s: await windowOn(boards[0].id, backend), windowOn: (id: string) => windowOn(id, another()), names: (...ids: string[]) => ids.map((id) => pc(file(id))?.text) };
}

describe('a shared device edited on one board', () => {
  it('reaches the other boards though they were still being read', async () => {
    const w = await start(board('aaa'), board('bbb'), board('ccc'));
    w.box.delay = 1000;
    w.s().openBoard('bbb');
    await wait(1100);
    expect(w.s().doc.id).toBe('bbb');
    w.s().updateNode('n1', { text: 'new' });
    await wait(10_000);
    expect(w.names('aaa', 'bbb', 'ccc')).toEqual(['new', 'new', 'new']);
  });

  it('reaches a board that could not be written at first', async () => {
    const w = await start(board('aaa'), board('bbb'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const save = w.backend.save;
    let busy = true;
    vi.spyOn(w.backend, 'save').mockImplementation(async (doc, ...rest) => {
      if (doc.id === 'bbb' && busy) throw new Error('busy');
      return save(doc, ...rest);
    });
    w.s().updateNode('n1', { text: 'new' });
    await wait(1500);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'old']);
    busy = false;
    await wait(10_000);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('reaches a board that could not be read at first', async () => {
    const w = await start(board('aaa'), board('bbb'), board('ccc'));
    const load = w.backend.load;
    let busy = true;
    vi.spyOn(w.backend, 'load').mockImplementation(async (id) => {
      if (id === 'ccc' && busy) throw new Error('busy');
      return load(id);
    });
    w.s().openBoard('bbb');
    await wait(500);
    w.s().updateNode('n1', { text: 'new' });
    await wait(5000);
    expect(w.names('aaa', 'bbb', 'ccc')).toEqual(['new', 'new', 'old']);
    busy = false;
    await wait(20_000);
    expect(w.names('aaa', 'bbb', 'ccc')).toEqual(['new', 'new', 'new']);
  });

  it('stays off the boards of the project just left', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.box.delay = 500;
    w.s().mutate((d) => ({ ...d, meta: { ...d.meta, project: 'Q' } }));
    w.s().updateNode('n1', { text: 'new' });
    await wait(5000);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'old']);
  });

  it('goes nowhere once let go of for the version written elsewhere', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { text: 'mine' });
    w.box.kept.set('aaa', { doc: { ...board('aaa'), meta: { title: 'elsewhere', project: 'P' } }, serial: 9 });
    w.box.notify({ id: 'aaa', serial: 9 });
    await wait(2000);
    expect(w.s().saving).toBe('conflict');
    w.s().resolveConflict('reload');
    await wait(3000);
    expect(w.names('aaa', 'bbb')).toEqual(['old', 'old']);
  });

  it('goes nowhere either when let go of while another board was being read to be written', async () => {
    const w = await start(board('aaa'), board('bbb'));
    const load = w.backend.load;
    vi.spyOn(w.backend, 'load').mockImplementation(async (id) => {
      if (id === 'bbb') await new Promise((r) => setTimeout(r, 1000));
      return load(id);
    });
    w.s().updateNode('n1', { text: 'mine' });
    await wait(810);
    w.s().updateNode('n1', { ip: 'mine' });
    w.box.kept.set('aaa', { doc: board('aaa'), serial: 9 });
    w.box.notify({ id: 'aaa', serial: 9 });
    await wait(50);
    expect(w.s().saving).toBe('conflict');
    w.s().resolveConflict('reload');
    await wait(10_000);
    expect(w.names('aaa', 'bbb')).toEqual(['old', 'old']);
  });

  it('is no edit of this window any more once the device is linked anew to another board', async () => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('bbb');
    w.s().updateNode('n1', { text: 'mine' });
    await wait(100);
    w.s().unlink('n1');
    await wait(100);
    w.s().linkTo('n1', { kind: 'system', board: 'bbb', boardTitle: 'bbb', node: pc(w.file('bbb'))! });
    await wait(2000);
    other().updateNode('n1', { text: 'theirs' });
    await wait(5000);
    expect([w.s().saving, ...w.names('aaa', 'bbb')]).toEqual(['saved', 'theirs', 'theirs']);
  });

  it('is not asked about when the page closes with no other board in the project', async () => {
    const w = await start(board('aaa'));
    w.s().updateNode('n1', { text: 'new' });
    await wait(600);
    expect(w.names('aaa')).toEqual(['new']);
    const preventDefault = vi.fn();
    page.listeners.beforeunload({ preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('is asked about when the page closes before the other boards have it', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { text: 'new' });
    const preventDefault = vi.fn();
    page.listeners.beforeunload({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    await wait(100);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('is asked about when the page closes while a board could not be written, which is tried once more', async () => {
    const w = await start(board('aaa'), board('bbb'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const save = w.backend.save;
    let busy = true;
    vi.spyOn(w.backend, 'save').mockImplementation(async (doc, ...rest) => {
      if (doc.id === 'bbb' && busy) throw new Error('busy');
      return save(doc, ...rest);
    });
    w.s().updateNode('n1', { text: 'new' });
    await wait(1500);
    busy = false;
    const preventDefault = vi.fn();
    page.listeners.beforeunload({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    await wait(100);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('is asked about when the page closes before the other boards are read, and reaches them', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.box.delay = 1000;
    w.s().openBoard('bbb');
    await wait(1100);
    w.s().updateNode('n1', { text: 'new' });
    await wait(900);
    const preventDefault = vi.fn();
    page.listeners.beforeunload({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    await wait(4000);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });

  it('wins over a change marked by a clock ahead of this one', async () => {
    const ahead = [shared({ sharedAt: Date.now() + 3_600_000 })];
    const w = await start(board('aaa', ahead), board('bbb', ahead));
    w.s().updateNode('n1', { text: 'new' });
    await wait(3000);
    w.s().openBoard('bbb');
    await wait(1000);
    expect([pc(w.s().doc)?.text, ...w.names('aaa', 'bbb')]).toEqual(['new', 'new', 'new']);
  });

  it('has the name back on every board once the rename and the move before it are undone', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { x: 50 });
    w.s().updateNode('n1', { text: 'new' });
    await wait(3000);
    w.s().undo();
    w.s().undo();
    await wait(3000);
    expect([pc(w.s().doc)?.x, ...w.names('aaa', 'bbb')]).toEqual([0, 'old', 'old']);
  });

  it('is not given its old name back by undoing its deletion', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().removeIds(['n1']);
    await wait(1000);
    w.s().openBoard('bbb');
    await wait(500);
    w.s().updateNode('n1', { text: 'new' });
    await wait(3000);
    w.s().openBoard('aaa');
    await wait(500);
    w.s().undo();
    w.s().updateNode('n1', { ip: 'new' });
    await wait(3000);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
  });
});

describe('boards that differ in what they share', () => {
  it('are left alone when neither copy says it is newer, however many windows are open', async () => {
    const bare = (text: string) => [shared({ text, sharedAt: undefined })];
    const software: Doc = { ...board('ccc', [shared({ id: 'app', shared: undefined, sharedAt: undefined, runsOn: 'pc' })]), kind: 'software' };
    const w = await start(board('aaa', bare('one')), board('bbb', bare('two')), software);
    await w.windowOn('bbb');
    await wait(10_000);
    expect(w.names('aaa', 'bbb')).toEqual(['one', 'two']);
    expect(w.box.kept.get('ccc')!.serial).toBe(1);
  });

  it('are not written again and again after one of them is deleted elsewhere', async () => {
    const w = await start(board('aaa'), board('bbb'), board('ccc'));
    w.box.kept.delete('bbb');
    const load = vi.spyOn(w.backend, 'load');
    w.s().updateNode('n1', { text: 'new' });
    await wait(3000);
    const reads = load.mock.calls.length;
    await wait(30_000);
    expect(w.names('ccc')).toEqual(['new']);
    expect(load.mock.calls.length).toBe(reads);
  });
});

describe('one device shown in two windows', () => {
  it('are taken in from a board that could not be read at first', async () => {
    const w = await start(board('aaa'), board('ccc'), board('bbb', [shared({ text: 'newer', sharedAt: 5 })], 'Q'));
    w.box.kept.set('bbb', { doc: board('bbb', [shared({ text: 'newer', sharedAt: 5 })]), serial: 9 });
    const load = w.backend.load;
    let failures = 1;
    vi.spyOn(w.backend, 'load').mockImplementation(async (id) => {
      if (id === 'bbb' && failures-- > 0) throw new Error('busy');
      return load(id);
    });
    w.box.notify({ id: 'bbb', serial: 9 });
    await wait(10_000);
    expect(failures).toBeLessThan(1);
    expect(pc(w.s().doc)?.text).toBe('newer');
  });

  it('is updated in the window that has no edit of its own without a question', async () => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('bbb');
    w.s().updateNode('n1', { text: 'new' });
    await wait(5000);
    expect(other()).toMatchObject({ saving: 'saved' });
    expect(pc(other().doc)?.text).toBe('new');
  });

  it('takes in a later edit without a question once the first is on every board, though its write was said to fail', async () => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('bbb');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const save = w.backend.save;
    let lost = true;
    vi.spyOn(w.backend, 'save').mockImplementation(async (doc, ...rest) => {
      await save(doc, ...rest);
      if (doc.id !== 'bbb' || !lost) return;
      lost = false;
      throw new Error('no answer');
    });
    w.s().updateNode('n1', { text: 'new' });
    await wait(10_000);
    expect(lost).toBe(false);
    other().updateNode('n1', { text: 'newer' });
    await wait(5000);
    expect([w.s().saving, pc(w.s().doc)?.text]).toEqual(['saved', 'newer']);
  });

  /** Whether a window asked, its own edit still on its screen; else both edits are on both boards. */
  const nothingLost = (w: Awaited<ReturnType<typeof start>>, windows: [() => ReturnType<typeof w.s>, Partial<DeviceNode>][]) => {
    const asking = windows.filter(([s]) => s().saving === 'conflict');
    for (const [s, edit] of asking) expect(pc(s().doc)).toMatchObject(edit);
    if (!asking.length) for (const id of ['aaa', 'bbb']) for (const [, edit] of windows) expect(pc(w.file(id))).toMatchObject(edit);
  };

  it.each([0, 50, 150, 250, 300, 700])('loses neither of two edits %i ms apart without a question', async (gap) => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('bbb');
    w.s().updateNode('n1', { text: 'new' });
    await wait(gap);
    other().updateNode('n1', { ip: 'new' });
    await wait(8000);
    nothingLost(w, [[w.s, { text: 'new' }], [other, { ip: 'new' }]]);
  });

  it.each([{ text: 'theirs' }, { ip: 'theirs' }])('loses neither of two edits without a question while the other boards are still being read (%o)', async (theirs) => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('aaa');
    w.box.delay = 1000;
    w.s().openBoard('bbb');
    await wait(1100);
    w.s().updateNode('n1', { text: 'mine' });
    await wait(100);
    other().updateNode('n1', theirs);
    await wait(15_000);
    nothingLost(w, [[w.s, { text: 'mine' }], [other, theirs]]);
  });

  it('is asked about when the page closes with the question still open, though the board itself is saved', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { text: 'mine' });
    await wait(600);
    expect(w.names('aaa')).toEqual(['mine']);
    w.box.kept.set('bbb', { doc: board('bbb', [shared({ text: 'theirs', sharedAt: Date.now() })]), serial: 9 });
    await wait(3000);
    expect(w.s().saving).toBe('conflict');
    const preventDefault = vi.fn();
    page.listeners.beforeunload({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(w.names('aaa', 'bbb')).toEqual(['mine', 'theirs']);
  });

  it('takes the version of the window told to keep its own, on every board', async () => {
    const w = await start(board('aaa'), board('bbb'));
    const other = await w.windowOn('bbb');
    w.s().updateNode('n1', { text: 'new' });
    await wait(100);
    other().updateNode('n1', { ip: 'new' });
    await wait(5000);
    expect(w.s().saving).toBe('conflict');
    w.s().resolveConflict('overwrite');
    await wait(5000);
    expect(w.names('aaa', 'bbb')).toEqual(['new', 'new']);
    expect([w.s().saving, other().saving, pc(other().doc)?.text]).toEqual(['saved', 'saved', 'new']);
  });
});
