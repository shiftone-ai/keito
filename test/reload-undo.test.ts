import { describe, expect, it } from 'vitest';
import { pinLabel } from '../src/model/comments';
import type { DeviceNode, Doc, Edge, StickyNode } from '../src/model/types';
import { at, board, device, editorWindows, pc, shared, wait } from './windows';

const start = editorWindows();
const titled = (title: string) => (d: Doc): Doc => ({ ...d, meta: { ...d.meta, title } });
const changed = (id: string, p: Partial<DeviceNode>) => (d: Doc): Doc => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) as Doc['nodes'] });
const line = (id: string, from: Edge['from'], to: string): Edge => ({ id, from, to: { node: to }, signal: 'data', label: '', length: null, arrow: 'none', note: '' });
const port = (id: string): DeviceNode['ports'][number] => ({ id, name: id, side: 'right', signal: 'data' });

type Window = Awaited<ReturnType<typeof start>>;
/** `here` edited on this page and `elsewhere` in the file at the same time, then the file's version read in. */
async function reloaded(w: Window, here: (w: Window) => void, elsewhere: (d: Doc) => Doc) {
  here(w);
  w.elsewhere('aaa', elsewhere);
  await wait(1500);
  expect(w.s().saving).toBe('conflict');
  w.s().resolveConflict('reload');
  await wait(1000);
  return w;
}
const own = () => board('aaa', [device('n1'), device('n2')], '');
const moved = (w: Window) => w.s().updateNode('n1', { x: 5 });
const undone = async (w: Window) => {
  w.s().undo();
  await wait(1500);
  return w.file('aaa');
};

describe('undoing after the version written elsewhere was read in', () => {
  it('brings back what was changed here, and keeps what was changed there', async () => {
    const w = await reloaded(await start(own()), moved, (d) => titled('elsewhere')(changed('n1', { text: 'new' })(changed('n2', { x: 9 })(d))));
    const file = await undone(w);
    expect(file.meta.title).toBe('elsewhere');
    expect(pc(file)).toMatchObject({ x: 5, text: 'new' });
    expect(at(file, 'n2')?.x).toBe(9);
  });

  it('settles what both changed as it was here', async () => {
    const w = await reloaded(await start(own()), moved, changed('n1', { x: 99 }));
    expect(pc(await undone(w))?.x).toBe(5);
  });

  it('keeps devices added and deleted there', async () => {
    const w = await reloaded(await start(own()), moved, (d) => ({ ...d, nodes: [d.nodes[0], device('n3')] }));
    expect((await undone(w)).nodes.map((n) => n.id)).toEqual(['n1', 'n3']);
  });

  it('brings back a device changed here and deleted there, and deletes again one deleted here and changed there', async () => {
    const w = await reloaded(
      await start(own()),
      (w) => {
        moved(w);
        w.s().removeIds(['n2']);
      },
      (d) => ({ ...changed('n2', { x: 9 })(d), nodes: changed('n2', { x: 9 })(d).nodes.slice(1) }),
    );
    expect((await undone(w)).nodes.map((n) => [n.id, n.x])).toEqual([['n1', 5]]);
  });

  it('leaves out a line made here to a device deleted there', async () => {
    const w = await reloaded(await start(own()), (w) => w.s().mutate((d) => ({ ...d, edges: [line('e1', { node: 'n1' }, 'n2')], signalColors: { data: '#111111' } })), (d) => ({ ...d, nodes: d.nodes.slice(0, 1) }));
    const file = await undone(w);
    expect(file.edges).toEqual([]);
    expect(file.signalColors).toEqual({ data: '#111111' });
  });

  it('has the ports added to one device on both sides, and the line drawn there to one of them', async () => {
    const w = await reloaded(
      await start(own()),
      (w) => w.s().updateNode('n1', { ports: [port('p1')] }),
      (d) => ({ ...changed('n1', { ports: [port('p2')] })(d), edges: [line('e1', { node: 'n1', port: 'p2' }, 'n2')] }),
    );
    const file = await undone(w);
    expect(pc(file)?.ports.map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(file.edges.map((e) => e.id)).toEqual(['e1']);
  });

  it('has both of two devices added at once under one id, each with its own line', async () => {
    const add = (text: string) => (d: Doc): Doc => ({ ...d, nodes: [...d.nodes, device('dev1', { text })], edges: [line('e1', { node: 'n1' }, 'dev1')] });
    const w = await reloaded(await start(own()), (w) => w.s().mutate(add('mine')), add('theirs'));
    const file = await undone(w);
    expect(file.edges.map((e) => at(file, e.to.node)?.text).sort()).toEqual(['mine', 'theirs']);
    expect(new Set(file.edges.map((e) => e.id)).size).toBe(2);
  });

  it('has both of two ports added to one device at once under one id, each with its own line', async () => {
    const add = (name: string) => (d: Doc): Doc => ({ ...changed('n1', { ports: [{ ...port('p1'), name }] })(d), edges: [line(name, { node: 'n1', port: 'p1' }, 'n2')] });
    const w = await reloaded(await start(own()), (w) => w.s().mutate(add('mine')), add('theirs'));
    const file = await undone(w);
    expect(file.edges.map((e) => [e.id, pc(file)?.ports.find((p) => p.id === e.from.port)?.name]).sort()).toEqual([['mine', 'mine'], ['theirs', 'theirs']]);
  });

  it('leaves out a line drawn there to a port deleted here', async () => {
    const w = await reloaded(
      await start(board('aaa', [device('n1', { ports: [port('p1')] }), device('n2')], '')),
      (w) => w.s().updateNode('n1', { ports: [] }),
      (d) => ({ ...d, edges: [line('e1', { node: 'n1', port: 'p1' }, 'n2')] }),
    );
    expect((await undone(w)).edges).toEqual([]);
  });

  it('has what was added behind the others here behind them', async () => {
    const w = await reloaded(await start(own()), (w) => w.s().mutate((d) => ({ ...d, nodes: [device('back'), ...d.nodes, device('front')] })), (d) => ({ ...titled('elsewhere')(d), nodes: [...d.nodes, device('n3')] }));
    expect((await undone(w)).nodes.map((n) => n.id)).toEqual(['back', 'n1', 'n2', 'n3', 'front']);
  });

  it('keeps a comment made there on its message, with one put before it here', async () => {
    const sequence = (...messages: string[]) => ({ id: 's1', type: 'sequence' as const, x: 0, y: 0, w: 400, h: 300, text: ['participant A', 'participant B', ...messages.map((m) => `A->>B: ${m}`)].join('\n') });
    const w = await reloaded(
      await start(board('aaa', [sequence('one', 'two')], '')),
      (w) => w.s().mutate((d) => ({ ...d, nodes: [sequence('zero', 'one', 'two')] })),
      (d) => ({ ...d, nodes: [...d.nodes, { id: 'c1', type: 'sticky', x: 10, y: 10, w: 100, h: 60, text: '?', on: { seq: 's1', item: 0, sig: 'x', dx: 10, dy: 0 } }] as Doc['nodes'] }),
    );
    const file = await undone(w);
    const comment = file.nodes.find((n) => n.id === 'c1') as StickyNode;
    expect(pinLabel(file, comment)?.text).toContain('one');
  });

  it('brings back which device was put in front here', async () => {
    const w = await reloaded(await start(own()), (w) => w.s().mutate((d) => ({ ...d, nodes: [...d.nodes].reverse() })), titled('elsewhere'));
    expect((await undone(w)).nodes.map((n) => n.id)).toEqual(['n2', 'n1']);
  });

  it('still brings it back after the board was written elsewhere once more', async () => {
    const w = await reloaded(await start(own()), moved, titled('one'));
    w.elsewhere('aaa', titled('two'));
    await wait(1000);
    const file = await undone(w);
    expect([pc(file)?.x, file.meta.title]).toEqual([5, 'two']);
  });

  it('still brings it back after another version was read in over text being typed', async () => {
    const w = await reloaded(await start(own()), moved, titled('one'));
    w.s().setEditing('n2');
    w.elsewhere('aaa', titled('two'));
    await wait(1000);
    expect(w.s().saving).toBe('conflict');
    w.s().setEditing(null);
    w.s().resolveConflict('reload');
    await wait(1000);
    const file = await undone(w);
    expect([pc(file)?.x, file.meta.title]).toEqual([5, 'two']);
  });

  it('still brings it back, once undone and redone, after the board was written elsewhere once more', async () => {
    const w = await reloaded(await start(own()), moved, titled('one'));
    await undone(w);
    w.s().redo();
    await wait(1500);
    w.elsewhere('aaa', titled('two'));
    await wait(1000);
    const file = await undone(w);
    expect([pc(file)?.x, file.meta.title]).toEqual([5, 'two']);
  });

  it('still brings it back after a shared device was renamed on another board, and the board was written elsewhere once more', async () => {
    const w = await reloaded(await start(board('aaa', [shared(), device('n2')]), board('bbb')), (w) => w.s().updateNode('n2', { x: 5 }), titled('one'));
    w.s().openBoard('bbb');
    await wait(500);
    w.s().updateNode('n1', { text: 'new' });
    await wait(2000);
    w.s().openBoard('aaa');
    await wait(500);
    w.elsewhere('aaa', titled('two'));
    await wait(1000);
    const file = await undone(w);
    expect([at(file, 'n2')?.x, pc(file)?.text, file.meta.title]).toEqual([5, 'new', 'two']);
  });

  it('still brings back the edits of two versions read in, after the board was written elsewhere once more', async () => {
    const w = await reloaded(await start(own()), moved, titled('one'));
    await reloaded(w, (w) => w.s().updateNode('n2', { x: 7 }), titled('two'));
    w.elsewhere('aaa', titled('three'));
    await wait(1000);
    const second = await undone(w);
    expect([at(second, 'n2')?.x, second.meta.title]).toEqual([7, 'three']);
    const first = await undone(w);
    expect([pc(first)?.x, first.meta.title]).toEqual([5, 'three']);
  });

  it('has the signal types added on both sides of a board that had none', async () => {
    const add = (id: string) => (d: Doc): Doc => ({ ...d, signals: [{ id, label: id, prefix: 'S', color: '#111111' }] });
    const w = await reloaded(await start(own()), (w) => w.s().mutate(add('mine')), add('theirs'));
    expect((await undone(w)).signals?.map((x) => x.id).sort()).toEqual(['mine', 'theirs']);
  });

  it('takes back the last colour chosen here, and keeps one chosen there', async () => {
    const w = await reloaded(
      await start({ ...own(), signalColors: { data: '#111111' } }),
      (w) => w.s().mutate((d) => ({ ...d, signalColors: undefined })),
      (d) => ({ ...d, signalColors: { ...d.signalColors, video: '#222222' } }),
    );
    expect((await undone(w)).signalColors).toEqual({ video: '#222222' });
  });

  it('leaves deleted the last signal type, deleted there, and has the one added here', async () => {
    const type = (id: string) => ({ id, label: id, prefix: 'S', color: '#111111' });
    const w = await reloaded(
      await start({ ...own(), signals: [type('one')] }),
      (w) => w.s().mutate((d) => ({ ...d, signals: [type('one'), type('two')] })),
      (d) => ({ ...d, signals: undefined }),
    );
    expect((await undone(w)).signals?.map((x) => x.id)).toEqual(['two']);
  });

  it('can be redone', async () => {
    const w = await reloaded(await start(own()), moved, titled('elsewhere'));
    await undone(w);
    w.s().redo();
    await wait(1500);
    expect([pc(w.file('aaa'))?.x, w.file('aaa').meta.title]).toEqual([0, 'elsewhere']);
  });
});

describe('a shared device changed on both sides', () => {
  /** `mine` edited here and `theirs` on every board, then read in and undone. */
  async function both(mine: Partial<DeviceNode>, theirs: Partial<DeviceNode>, later: 'mine' | 'theirs') {
    const w = await start(board('aaa'), board('bbb'));
    const there = Date.now() + (later === 'theirs' ? 10 : -10);
    for (const id of ['bbb', 'aaa']) {
      if (id === 'aaa') w.s().updateNode('n1', mine);
      w.elsewhere(id, changed('n1', { ...theirs, sharedAt: there }));
    }
    await wait(2000);
    expect(w.s().saving).toBe('conflict');
    w.s().resolveConflict('reload');
    await wait(2000);
    w.s().undo();
    await wait(3000);
    return ['aaa', 'bbb'].map((id) => pc(w.file(id)));
  }

  it('has the name given here and the address given there, on every board', async () => {
    for (const n of await both({ text: 'mine' }, { ip: 'theirs' }, 'theirs')) expect(n).toMatchObject({ text: 'mine', ip: 'theirs' });
  });

  it('keeps the newer name, given there, while its move here is brought back', async () => {
    const [here, there] = await both({ text: 'mine', x: 5 }, { text: 'theirs' }, 'theirs');
    expect(here).toMatchObject({ text: 'theirs', x: 5 });
    expect(there).toMatchObject({ text: 'theirs' });
  });

  it('gets the newer name back, given here', async () => {
    for (const n of await both({ text: 'mine' }, { text: 'theirs' }, 'mine')) expect(n).toMatchObject({ text: 'mine' });
  });

  it('still has its name given here brought back, once undone and redone, after the board was written elsewhere once more', async () => {
    const w = await reloaded(await start(board('aaa'), board('bbb')), (w) => w.s().updateNode('n1', { text: 'mine' }), titled('one'));
    await undone(w);
    w.s().redo();
    await wait(3000);
    w.elsewhere('aaa', titled('two'));
    await wait(1000);
    w.s().undo();
    await wait(3000);
    expect([...w.names('aaa', 'bbb'), w.file('aaa').meta.title]).toEqual(['mine', 'mine', 'two']);
  });

  it('keeps the name given there when only something else was changed here', async () => {
    const w = await start(board('aaa', [shared(), device('n2')]), board('bbb'));
    await reloaded(w, (w) => w.s().updateNode('n2', { x: 5 }), changed('n1', { text: 'theirs', sharedAt: Date.now() }));
    w.s().undo();
    await wait(3000);
    expect(at(w.file('aaa'), 'n2')?.x).toBe(5);
    expect(w.names('aaa', 'bbb')).toEqual(['theirs', 'theirs']);
  });
});
