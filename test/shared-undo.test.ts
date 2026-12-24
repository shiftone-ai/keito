import { describe, expect, it } from 'vitest';
import type { Doc } from '../src/model/types';
import { at, board, device, editorWindows, pc, shared, wait } from './windows';

const start = editorWindows();
const other = () => device('n2', { text: 'own' });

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
    expect(at(w.s().doc, 'n2')?.x).toBe(0);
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
    expect(at(w.s().doc, 'n2')?.x).toBe(0);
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
    expect(at(w.file('aaa'), 'n2')?.x).toBe(0);
    expect(w.names('aaa')).toEqual(['new']);
  });

  it('stay on a software board when the device its software runs on was renamed', async () => {
    const app = device('app', { runsOn: 'pc' });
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
    expect(at(w.file('sss'), 'n2')?.x).toBe(0);
    expect(at(w.file('sss'), 'app')).toMatchObject({ host: 'new' });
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
    expect(at(w.s().doc, 'n1')?.x).toBe(9);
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
