import { describe, expect, it, vi } from 'vitest';
import { board, editorWindows, pc, shared, wait } from './windows';

const start = editorWindows();

async function edited() {
  const w = await start(...['a', 'b', 'c', 'd'].map((id) => board(id)));
  await wait(1000);
  w.box.delay = 300;
  w.box.saveDelay = 200;
  w.s().updateNode('n1', { text: 'new' });
  return w;
}

describe('a board deleted just after a shared device was edited on it', () => {
  it.each([
    [0, 300],
    [750, 0],
  ])('leaves the edit on every other board when deleted %i ms later, each read taking %i ms', async (ms, delay) => {
    const w = await edited();
    w.box.delay = delay;
    await wait(ms);
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.names('b', 'c', 'd')).toEqual(['new', 'new', 'new']);
    expect(w.box.kept.has('a')).toBe(false);
    expect(w.s().doc.id).toBe('b');
  });

  it('leaves the edit on every other board when they were still being read, and one is opened meanwhile', async () => {
    const w = await start(...['a', 'b', 'c', 'd'].map((id) => board(id)));
    await wait(1000);
    w.box.delay = 300;
    w.s().openBoard('b');
    await wait(310);
    expect(w.s().doc.id).toBe('b');
    w.s().updateNode('n1', { text: 'new' });
    await wait(550);
    expect(w.s().saving).toBe('saved');
    w.s().deleteBoard('b');
    await wait(10);
    w.s().openBoard('c');
    await wait(10_000);
    expect(w.names('a', 'c', 'd')).toEqual(['new', 'new', 'new']);
    expect(w.box.kept.has('b')).toBe(false);
    expect(w.s().doc.id).toBe('c');
  });

  it('stays, with the edit, when another board cannot be written, and can be deleted once it can', async () => {
    const w = await edited();
    const alert = vi.spyOn(window, 'alert');
    const save = w.backend.save;
    let broken = true;
    w.backend.save = async (doc, ...rest) => {
      if (broken && doc.id === 'd') throw new Error('store unavailable');
      return save(doc, ...rest);
    };
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(alert).toHaveBeenCalledOnce();
    expect(w.s()).toMatchObject({ deleting: null, saving: 'saved', doc: { id: 'a' } });
    expect(w.names('a', 'd')).toEqual(['new', 'old']);

    broken = false;
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.names('b', 'c', 'd')).toEqual(['new', 'new', 'new']);
    expect(w.box.kept.has('a')).toBe(false);
  });

  it('stays, for the user to settle, when the device was changed on another board meanwhile', async () => {
    const w = await edited();
    w.box.kept.set('b', { doc: board('b', [shared({ text: 'theirs', sharedAt: Date.now() + 5000 })]), serial: 2 });
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.box.kept.has('a')).toBe(true);
    expect(w.s()).toMatchObject({ deleting: null, saving: 'conflict' });
    expect(pc(w.s().doc)?.text).toBe('new');
  });
});
