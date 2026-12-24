import { describe, expect, it, vi } from 'vitest';
import type { DeviceNode, Doc } from '../src/model/types';
import { at, board, device, editorWindows, pc, shared, wait } from './windows';

const start = editorWindows();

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
    w.elsewhere('aaa', (d) => ({ ...d, meta: { ...d.meta, title: 'elsewhere' } }));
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
    expect(w.closing()).toBe(false);
  });

  it('is asked about when the page closes before the other boards have it', async () => {
    const w = await start(board('aaa'), board('bbb'));
    w.s().updateNode('n1', { text: 'new' });
    expect(w.closing()).toBe(true);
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
    expect(w.closing()).toBe(true);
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
    expect(w.closing()).toBe(true);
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
  it('are brought alike and then left alone when neither copy says it is newer, however many windows are open', async () => {
    const bare = (text: string, ip: string) => [shared({ text, ip, sharedAt: undefined })];
    const software: Doc = { ...board('ccc', [shared({ id: 'app', shared: undefined, sharedAt: undefined, runsOn: 'pc' })]), kind: 'software' };
    const w = await start(board('aaa', bare('one', '10.0.0.1')), board('bbb', bare('two', '10.0.0.2')), software);
    await w.windowOn('bbb');
    await wait(10_000);
    expect(w.names('aaa', 'bbb')).toEqual(['one', 'one']);
    expect(['aaa', 'bbb'].map((id) => pc(w.file(id))?.ip)).toEqual(['10.0.0.1', '10.0.0.1']);
    expect(at(w.file('ccc'), 'app')).toMatchObject({ host: 'one', ip: '10.0.0.1' });
    const serials = () => [...w.box.kept.values()].map((k) => k.serial);
    const settled = serials();
    await wait(30_000);
    expect(serials()).toEqual(settled);
  });

  it('keep what only one of them has when neither copy says it is newer', async () => {
    const w = await start(board('aaa', [shared({ ip: undefined, maker: 'maker', sharedAt: undefined })]), board('bbb', [shared({ ip: '10.0.0.2', sharedAt: undefined })]));
    await wait(5000);
    for (const id of ['aaa', 'bbb']) expect(pc(w.file(id))).toMatchObject({ maker: 'maker', ip: '10.0.0.2' });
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

describe('software shared by two boards, one of which names the device it runs on', () => {
  const software = (id: string, p: Partial<DeviceNode> = {}): Doc => ({ ...board(id, [device('app', { shared: 'app', sharedAt: 1, ...p })]), kind: 'software' });
  const addresses = (w: Awaited<ReturnType<typeof start>>) => ['bbb', 'ccc'].map((id) => at(w.file(id), 'app')?.ip);

  it('has the new address of the device on both boards once it is changed', async () => {
    const w = await start(board('aaa'), software('bbb', { runsOn: 'pc' }), software('ccc'));
    w.s().updateNode('n1', { ip: 'new' });
    await wait(5000);
    expect(addresses(w)).toEqual(['new', 'new']);
  });

  it('has the address of another device on both boards once it runs on that one', async () => {
    const other = device('n2', { shared: 'pc2', sharedAt: 1, ip: 'other' });
    const w = await start(software('bbb', { runsOn: 'pc' }), software('ccc'), board('aaa', [shared(), other]));
    w.s().runOn('app', { board: 'aaa', boardTitle: 'aaa', kind: undefined, node: other });
    await wait(5000);
    expect(addresses(w)).toEqual(['other', 'other']);
  });

  it('has it on a board left with the old address once that is opened', async () => {
    const w = await start(software('ccc'), software('bbb', { runsOn: 'pc', ip: 'new' }), board('aaa', [shared({ ip: 'new', sharedAt: 2 })]));
    await wait(5000);
    expect(addresses(w)).toEqual(['new', 'new']);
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
    expect(w.closing()).toBe(true);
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
