import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entryFor } from '../src/model/history';
import type { Doc, Edge, Node, Port } from '../src/model/types';
import { stubPage, versionedDisk } from './page';
import { at, board, device, shared, wait } from './windows';

let page: ReturnType<typeof stubPage>;
let shut: (() => void)[];
beforeEach(() => {
  page = stubPage();
  shut = [];
});
afterEach(() => {
  shut.forEach((f) => f());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A folder of boards, and the pages opened on it one after another. */
async function folder(...boards: Doc[]) {
  const { createEditSession } = await import('../src/model/store');
  const { box, another } = versionedDisk(boards);
  const open = async (folder = '/boards') => {
    const session = createEditSession({ page: true, device: null, pictures: null });
    shut.push(() => session.dispose());
    page.storage.set('keito:current', boards[0].id);
    await session.boot({ ...another(), folder });
    await wait(500);
    const s = session.useStore.getState;
    /** Close the page as the browser does; whether it asks first. */
    const close = async () => {
      const preventDefault = vi.fn();
      page.listeners.beforeunload({ preventDefault });
      page.listeners.pagehide();
      session.dispose();
      await wait(10);
      return preventDefault.mock.calls.length > 0;
    };
    return { s, close };
  };
  const file = () => box.kept.get(boards[0].id)!.doc;
  /** Write the first board as the command line does, on the version the file has, its state before that into the history; the news is slow to come. */
  const elsewhere = (change: (d: Doc) => Doc) => {
    const { doc, serial } = box.kept.get(boards[0].id)!;
    box.kept.set(doc.id, { doc: { ...change(doc), revisions: [...(doc.revisions ?? []), entryFor(doc, null, `r${serial}`)] }, serial: serial + 1 });
  };
  const kept = () => [...page.storage.keys()].filter((k) => k.startsWith('keito:unsaved:'));
  return { box, open, file, elsewhere, kept };
}

const place = (d: Doc) => at(d, 'n1')?.x;
const moved = (id: string, x: number) => (d: Doc): Doc => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, x } : n)) });
const withNode = (node: Node) => (d: Doc): Doc => ({ ...d, nodes: [...d.nodes, node] });
const cable = (to: Edge['to']): Edge => ({ id: 'e1', from: { node: 'n1' }, to, signal: 'video', label: '', length: null, arrow: 'none', note: '' });
const port = (id: string): Port => ({ id, name: id, side: 'left', signal: 'video' });
const two = () => board('aaa', [device('n1'), device('n2')], '');

describe('an edit the page closes on while the board is written elsewhere', () => {
  /** n1 moved here and the page closed at once, n2 moved elsewhere before the news of it. */
  async function closedOn() {
    const f = await folder(two());
    const first = await f.open();
    first.s().mutate(moved('n1', 40));
    f.elsewhere(moved('n2', 70));
    expect(await first.close()).toBe(false);
    expect(place(f.file())).toBe(0);
    return f;
  }

  it('is offered when the board is opened next, and brought back beside the change made elsewhere', async () => {
    const f = await closedOn();
    const next = await f.open();
    expect(next.s().unsaved).toHaveLength(1);
    expect(place(next.s().doc)).toBe(0);
    next.s().restoreUnsaved();
    await wait(1000);
    expect([place(f.file()), at(f.file(), 'n2')?.x]).toEqual([40, 70]);
    expect([next.s().unsaved, f.kept()]).toEqual([[], []]);
    next.s().undo();
    expect([place(next.s().doc), at(next.s().doc, 'n2')?.x]).toEqual([0, 70]);
  });

  it('is offered again until it is brought back or let go', async () => {
    const f = await closedOn();
    await (await f.open()).close();
    const next = await f.open();
    expect(next.s().unsaved).toHaveLength(1);
    next.s().discardUnsaved();
    expect([next.s().unsaved, f.kept(), place(f.file())]).toEqual([[], [], 0]);
  });

  it('is neither offered nor let go of on a copy of the board in another folder', async () => {
    const f = await closedOn();
    f.elsewhere(moved('n1', 40));
    await (await f.open('/copy')).close();
    expect(f.kept()).toHaveLength(1);
    f.elsewhere(moved('n1', 0));
    expect((await f.open('/copy')).s().unsaved).toEqual([]);
    expect((await f.open()).s().unsaved).toHaveLength(1);
  });

  it('stays offered until what was brought back is saved, and is brought back once however often asked', async () => {
    const f = await folder(two());
    const first = await f.open();
    first.s().mutate(withNode(device('n3', { text: 'mine' })));
    f.elsewhere(withNode(device('n3', { text: 'theirs' })));
    await first.close();
    const next = await f.open();
    f.elsewhere(moved('n2', 90));
    next.s().restoreUnsaved();
    next.s().restoreUnsaved();
    await wait(1000);
    expect([next.s().saving, next.s().unsaved.length, f.kept().length]).toEqual(['conflict', 1, 1]);
    expect(next.s().notice).not.toEqual(expect.stringContaining('復元しました'));
    next.s().restoreUnsaved();
    next.s().resolveConflict('overwrite');
    await wait(1000);
    expect(f.file().nodes.map((n) => 'text' in n && n.text)).toEqual(['old', 'old', 'theirs', 'mine']);
    expect([next.s().unsaved, f.kept()]).toEqual([[], []]);
    expect(next.s().notice).toContain('復元しました');
  });

  it('stays when it is a cable whose device is gone, until it is let go', async () => {
    const f = await folder(two());
    const first = await f.open();
    first.s().mutate((d) => ({ ...d, edges: [cable({ node: 'n2' })] }));
    f.elsewhere((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== 'n2') }));
    await first.close();
    const next = await f.open();
    expect(next.s().unsaved).toHaveLength(1);
    next.s().restoreUnsaved();
    await wait(1000);
    expect([f.file().edges, next.s().unsaved.length, f.kept().length]).toEqual([[], 1, 1]);
  });

  it('is brought back with its cable though a device was added under the same id elsewhere', async () => {
    const f = await folder(two());
    const first = await f.open();
    first.s().mutate((d) => ({ ...withNode(device('n3', { ports: [port('p1')] }))(d), edges: [cable({ node: 'n3', port: 'p1' })] }));
    f.elsewhere(withNode(device('n3', { text: 'theirs' })));
    await first.close();
    const next = await f.open();
    next.s().restoreUnsaved();
    await wait(1000);
    expect(f.file().edges.map((e) => at(f.file(), e.to.node)?.text)).toEqual(['old']);
    expect([next.s().unsaved, f.kept()]).toEqual([[], []]);
  });

  it('is brought back though a shared device was changed elsewhere later', async () => {
    const f = await folder(board('aaa', [shared()], ''));
    const first = await f.open();
    first.s().updateNode('n1', { text: 'mine' });
    f.elsewhere((d) => ({ ...d, nodes: [shared({ text: 'theirs', ip: 'theirs', sharedAt: Date.now() + 5000 })] }));
    await first.close();
    const next = await f.open();
    next.s().restoreUnsaved();
    await wait(1000);
    expect([at(f.file(), 'n1')?.text, at(f.file(), 'n1')?.ip]).toEqual(['mine', 'theirs']);
  });
});

describe('an edit saved as the page closed', () => {
  it.each([
    ['', (d: Doc) => d],
    [', though the same was changed elsewhere since', moved('n1', 90)],
  ])('is not offered when the board is opened next%s', async (_, change) => {
    const f = await folder(two());
    const first = await f.open();
    first.s().mutate(moved('n1', 40));
    await first.close();
    expect(place(f.file())).toBe(40);
    await wait(1000);
    f.elsewhere(change);
    const next = await f.open();
    expect([next.s().unsaved, f.kept()]).toEqual([[], []]);
  });

  it('is let go of by the page itself when it is still there', async () => {
    const f = await folder(two());
    const { s } = await f.open();
    s().mutate(moved('n1', 40));
    await wait(400);
    f.box.saveDelay = 100;
    await wait(150);
    page.listeners.pagehide();
    expect(f.kept()).toHaveLength(1);
    await wait(500);
    expect([s().saving, f.kept()]).toEqual(['saved', []]);
  });
});
