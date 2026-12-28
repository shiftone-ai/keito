import { describe, expect, it, vi } from 'vitest';
import type { Backend } from '../src/platform/storage';
import { board, device, editorWindows, pc, shared, wait } from './windows';

const start = editorWindows();

async function edited() {
  const w = await start(...['a', 'b', 'c', 'd'].map((id) => board(id)));
  await wait(1000);
  w.box.delay = 300;
  w.box.saveDelay = 200;
  w.s().updateNode('n1', { text: 'new' });
  return w;
}

/** Makes one board fail to be read or written until the returned function is called. */
function breakBoard(backend: Backend, op: 'load' | 'save', id: string) {
  const { load, save } = backend;
  const unavailable = async () => {
    throw new Error('store unavailable');
  };
  if (op === 'load') backend.load = (x) => (x === id ? unavailable() : load(x));
  else backend.save = (doc, ...rest) => (doc.id === id ? unavailable() : save(doc, ...rest));
  return () => void Object.assign(backend, { load, save });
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
    const repair = breakBoard(w.backend, 'save', 'd');
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(alert).toHaveBeenCalledOnce();
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('「d」に反映できていないため、ボードを削除しませんでした。少し待ってからもう一度削除してください。'));
    expect(w.s()).toMatchObject({ deleting: null, saving: 'saved', doc: { id: 'a' } });
    expect(w.names('a', 'd')).toEqual(['new', 'old']);

    repair();
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.names('b', 'c', 'd')).toEqual(['new', 'new', 'new']);
    expect(w.box.kept.has('a')).toBe(false);
  });

  it('stays, for the user to settle, when the device was changed on another board meanwhile', async () => {
    const w = await edited();
    const alert = vi.spyOn(window, 'alert');
    w.box.kept.set('b', { doc: board('b', [shared({ text: 'theirs', sharedAt: Date.now() + 5000 })]), serial: 2 });
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.box.kept.has('a')).toBe(true);
    expect(w.s()).toMatchObject({ deleting: null, saving: 'conflict' });
    expect(pc(w.s().doc)?.text).toBe('new');

    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.box.kept.has('a')).toBe(true);
    expect(alert).toHaveBeenCalledTimes(2);
    for (const [text] of alert.mock.calls) expect(text).toContain('先に上の「読み込む」か「この画面で上書き」を選んでください。');
  });

  it('can be deleted once the others can be written, when it was deleted elsewhere meanwhile', async () => {
    const w = await edited();
    const repair = breakBoard(w.backend, 'save', 'd');
    w.box.kept.delete('a');
    await wait(10_000);
    expect(w.s().saving).toBe('gone');
    expect(w.names('d')).toEqual(['old']);

    repair();
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.names('b', 'c', 'd')).toEqual(['new', 'new', 'new']);
    expect(w.s().doc.id).toBe('b');
  });
});

describe('a board deleted just after it was opened', () => {
  const unsent = () => board('a', [shared({ text: 'new', sharedAt: 2 })]);
  const opened = async (...boards: Parameters<typeof start>) => {
    const w = await start(board('z', [], 'Q'), ...boards);
    w.box.delay = 100;
    w.s().openBoard('a');
    await wait(110);
    expect(w.s().doc.id).toBe('a');
    return w;
  };

  it.each([
    ['are being read', 0],
    ['are about to be written', 400],
  ])('leaves an edit only it has on every other board, when they %s', async (_, ms) => {
    const w = await opened(unsent(), board('b'), board('c'));
    await wait(ms);
    expect(w.names('b', 'c')).toEqual(['old', 'old']);
    w.s().deleteBoard('a');
    await wait(10_000);
    expect(w.names('b', 'c')).toEqual(['new', 'new']);
    expect(w.box.kept.has('a')).toBe(false);
  });

  it('stays when another board cannot be read, and can be deleted once it can', async () => {
    const w = await opened(unsent(), board('b'));
    const alert = vi.spyOn(window, 'alert');
    const repair = breakBoard(w.backend, 'load', 'b');
    w.s().deleteBoard('a');
    await wait(1000);
    expect(w.box.kept.has('a')).toBe(true);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('ほかのボードを読み込めず、共有機材の変更を反映できたか確認できないため、ボードを削除しませんでした。少し待ってからもう一度削除してください。'));

    repair();
    w.s().deleteBoard('a');
    await wait(1000);
    expect(w.names('b')).toEqual(['new']);
    expect(w.box.kept.has('a')).toBe(false);
  });

  it('goes at once when it has no shared device', async () => {
    const w = await opened(board('a', [device('n1')]), board('b'));
    w.s().deleteBoard('a');
    await wait(0);
    expect(w.box.kept.has('a')).toBe(false);
  });
});
