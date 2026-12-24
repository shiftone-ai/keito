import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNode } from '../src/model/presets';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

beforeEach(() => void stubPage());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Two boards, A on screen and just given a name, each write taking 100 ms: B is opened before the name is kept. */
async function nameThenLeave() {
  const { createEditSession } = await import('../src/model/store');
  const shape = makeNode('rect', 0, 0, new Set());
  const { backend, box } = versionedDisk([{ ...blank('aaa'), meta: { title: 'A', project: '' }, nodes: [shape] }, { ...blank('bbb'), meta: { title: 'B', project: '' } }]);
  const session = createEditSession();
  const alert = vi.fn();
  window.alert = alert;
  await session.boot(backend);
  const state = session.useStore.getState;
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  box.saveDelay = 100;
  state().nameState('先方提出');
  state().openBoard('bbb');
  await wait(10);
  expect(state().doc.id).toBe('bbb');
  return { session, backend, box, state, wait, alert, shape, names: () => box.kept.get('aaa')?.doc.revisions?.map((r) => r.name).filter(Boolean) };
}

describe('a name given to a state just before another board is opened', () => {
  it('stays in the history when the board is opened again while the name is written, and edited', async () => {
    const { session, box, state, wait, shape, names } = await nameThenLeave();
    try {
      await wait(140);
      state().openBoard('aaa');
      await wait(200);
      expect(state().doc.id).toBe('aaa');
      state().updateNode(shape.id, { x: 300 });
      await wait(3000);
      expect(state().saving).toBe('saved');
      expect(box.kept.get('aaa')?.doc.nodes[0].x).toBe(300);
      expect(names()).toEqual(['先方提出']);
    } finally {
      session.dispose();
    }
  });

  it('stays in the history when the board opened again was being read before the name is written', async () => {
    const { session, box, state, wait, shape, names } = await nameThenLeave();
    try {
      await wait(80);
      box.delay = 150;
      state().openBoard('aaa');
      await wait(20);
      box.delay = 0;
      await wait(1000);
      expect(state().doc.id).toBe('aaa');
      state().updateNode(shape.id, { x: 300 });
      await wait(3000);
      expect(state().saving).toBe('saved');
      expect(names()).toEqual(['先方提出']);
    } finally {
      session.dispose();
    }
  });

  it('goes into the history as written elsewhere meanwhile', async () => {
    const { session, box, wait, names } = await nameThenLeave();
    try {
      await wait(140);
      const { doc, serial } = box.kept.get('aaa')!;
      box.kept.set('aaa', { doc: { ...doc, meta: { ...doc.meta, title: 'External A' } }, serial: serial + 1 });
      await wait(1000);
      expect(names()).toEqual(['先方提出']);
      expect(box.kept.get('aaa')?.doc.meta.title).toBe('External A');
    } finally {
      session.dispose();
    }
  });

  it('is said not to be kept when the board cannot be written', async () => {
    const { session, box, wait, alert, state } = await nameThenLeave();
    try {
      box.kept.delete('aaa');
      await wait(1000);
      expect(alert).toHaveBeenCalledOnce();
      expect(state().saving).toBe('saved');
    } finally {
      session.dispose();
    }
  });
});
