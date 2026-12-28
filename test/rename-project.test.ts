import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entry } from '../src/model/shared';
import type { State } from '../src/model/store';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

const device = (): DeviceNode => ({ id: 'n1', type: 'device', x: 0, y: 0, w: 160, h: 0, text: 'old', maker: '', model: '', category: '', note: '', ports: [], shared: 'k', sharedAt: 1 });
const board = (id: string): Doc => ({ ...blank(id), meta: { title: id, project: 'P' }, nodes: [device(), { ...device(), id: 'n2', shared: undefined, sharedAt: undefined }] });

/** Boards of the project P, the first on screen, on a disk where each write takes a while. */
async function project(ids: string[], saveDelay: number) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession({ device: null, pictures: null });
  const { backend, box } = versionedDisk(ids.map(board));
  await session.boot(backend);
  await vi.advanceTimersByTimeAsync(1000);
  box.saveDelay = saveDelay;
  const kept = (id: string) => box.kept.get(id)!.doc;
  return { session, state: session.useStore.getState, box, project: (id: string) => kept(id).meta.project, projects: () => ids.map((id) => kept(id).meta.project), device: (id: string) => kept(id).nodes[0] as DeviceNode };
}

describe('renaming a project whose boards take a while to write', () => {
  const open: { dispose(): void }[] = [];
  beforeEach(() => void stubPage());
  afterEach(() => {
    open.splice(0).forEach((s) => s.dispose());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['is being written', 'ccc'],
    ['is still to be written', 'ddd'],
  ])('renames a board opened midway, read while it %s, and keeps the new name at its next edit', async (_, id) => {
    const p = await project(['aaa', 'bbb', 'ccc', 'ddd'], 300);
    open.push(p.session);
    p.state().renameProject('P', 'Q');
    await vi.advanceTimersByTimeAsync(10);
    p.state().openBoard(id);
    await vi.advanceTimersByTimeAsync(5000);
    expect(p.state().doc.id).toBe(id);
    expect(p.projects()).toEqual(['Q', 'Q', 'Q', 'Q']);

    p.state().updateNode('n1', { x: 90 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(p.device(id).x).toBe(90);
    expect(p.projects()).toEqual(['Q', 'Q', 'Q', 'Q']);
  });

  it('renames the board shown in place of one deleted meanwhile', async () => {
    const p = await project(['aaa', 'bbb', 'ccc'], 300);
    open.push(p.session);
    p.state().renameProject('P', 'Q');
    await vi.advanceTimersByTimeAsync(10);
    p.state().deleteBoard('aaa');
    await vi.advanceTimersByTimeAsync(5000);
    expect(p.state().doc.id).toBe('bbb');
    p.state().updateNode('n1', { x: 90 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(p.device('bbb').x).toBe(90);
    expect([p.project('bbb'), p.project('ccc')]).toEqual(['Q', 'Q']);
  });

  it('writes a shared device edited just before its board is deleted to all the others', async () => {
    const p = await project(['aaa', 'bbb', 'ccc', 'ddd'], 300);
    open.push(p.session);
    p.state().renameProject('P', 'Q');
    await vi.advanceTimersByTimeAsync(10);
    p.state().updateNode('n1', { text: 'new' });
    p.state().deleteBoard('aaa');
    await vi.advanceTimersByTimeAsync(6000);
    expect(p.state().doc.id).toBe('bbb');
    expect(['bbb', 'ccc', 'ddd'].map((id) => p.device(id).text)).toEqual(['new', 'new', 'new']);
  });

  it.each([
    ['linked to', (s: State, to: Entry) => s.linkTo('n2', to)],
    ['run on', (s: State, to: Entry) => s.runOn('n2', to)],
  ])('renames a board one of whose devices is %s meanwhile', async (_, act) => {
    const p = await project(['aaa', 'bbb', 'ccc', 'ddd'], 300);
    open.push(p.session);
    const node = p.state().others.find((d) => d.id === 'bbb')!.nodes[1] as DeviceNode;
    p.state().renameProject('P', 'Q');
    await vi.advanceTimersByTimeAsync(10);
    act(p.state(), { board: 'bbb', boardTitle: 'bbb', kind: 'system', node });
    await vi.advanceTimersByTimeAsync(6000);
    expect(p.projects()).toEqual(['Q', 'Q', 'Q', 'Q']);
    expect((p.box.kept.get('bbb')!.doc.nodes[1] as DeviceNode).shared).toBeTruthy();
  });

  it.each([
    ['after the renaming', 5000],
    ['during the renaming', 100],
  ])('writes a shared device edited %s through to the other boards', async (_, wait) => {
    const p = await project(['aaa', 'bbb', 'ccc', 'ddd'], 400);
    open.push(p.session);
    p.state().renameProject('P', 'Q');
    await vi.advanceTimersByTimeAsync(wait);
    p.state().updateNode('n1', { text: 'new' });
    await vi.advanceTimersByTimeAsync(6000);
    expect(p.projects()).toEqual(['Q', 'Q', 'Q', 'Q']);
    expect(['bbb', 'ccc', 'ddd'].map((id) => p.device(id).text)).toEqual(['new', 'new', 'new']);
  });
});
