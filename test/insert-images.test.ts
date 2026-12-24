import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedData, startServer, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

/** Pictures being read: each waits here until let go. */
let decoding: (() => void)[] = [];
/** Pictures being written to a board's folder: each waits here until let go. */
let writing: { board: string; done: () => void }[] = [];
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  decoding = [];
  writing = [];
  vi.resetModules();
  stubPage({ realTimers: true });
  vi.stubGlobal('Image', class {
    naturalWidth = 40;
    naturalHeight = 20;
    onload = () => {};
    set src(_: string) {
      decoding.push(() => this.onload());
    }
  });
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.unstubAllGlobals();
});

const svg = (name: string): File => new File([`<svg xmlns="http://www.w3.org/2000/svg"><text>${name}</text></svg>`], `${name}.svg`, { type: 'image/svg+xml' });

/** The page's editor on board A of a folder that has B too. */
async function open() {
  const { defaultSession: session, useStore } = await import('../src/model/store');
  const { insertImages } = await import('../src/canvas/Canvas');
  const { backend, box } = versionedDisk(['aaa', 'bbb'].map((id) => ({ ...blank(id), meta: { title: id, project: '' } })));
  backend.assets = true;
  backend.putAsset = (board) => new Promise((resolve) => writing.push({ board, done: () => resolve(`asset:${writing.length}.svg`) }));
  localStorage.setItem('keito:current', 'aaa');
  await session.boot(backend);
  cleanups.push(() => session.dispose());
  const s = () => useStore.getState();
  const images = () => s().doc.nodes.filter((n) => n.type === 'image').map((n) => n.id);
  const go = async (id: string) => {
    s().openBoard(id);
    await until(() => s().doc.id === id, 5_000, `${id} to open`);
  };
  const decoded = async () => {
    await until(() => decoding.length > 0, 5_000, 'a picture to be read');
    decoding.shift()!();
  };
  const reachWrite = async () => {
    await decoded();
    await until(() => writing.length > 0, 5_000, 'a picture to be written');
  };
  const written = () => writing.shift()!.done();
  /** The board on screen with something selected and a tool armed, as the user has it; checks both stayed, nothing was added, and the user was told. */
  const settleHere = () => {
    s().select(['here']);
    s().setTool('text');
    const { doc } = s();
    return () => {
      expect(s().doc).toBe(doc);
      expect(s()).toMatchObject({ selection: ['here'], tool: 'text' });
      expect(s().notice).toBeTruthy();
    };
  };
  return { session, s, box, insertImages, images, go, decoded, reachWrite, written, settleHere };
}

/** `open`, with a shared project of two boards to join. */
async function openWithShared() {
  const { data, seed, token } = seedData();
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const server = await startServer(data);
  cleanups.push(() => server.kill());
  const e = await open();
  const join = () => e.session.openCollab({ server: server.url, project: seed.id, token });
  return { ...e, join, shared: seed.board.id };
}

describe('adding pictures', () => {
  it('puts them on the board, selected, each a step to undo', async () => {
    const e = await open();
    e.s().setTool('text');
    const adding = e.insertImages([svg('1'), svg('2')]);
    for (let i = 0; i < 2; i++) {
      await e.reachWrite();
      e.written();
    }
    await adding;
    expect(e.images()).toHaveLength(2);
    expect(e.s()).toMatchObject({ selection: e.images(), tool: 'select', notice: null });
    e.s().undo();
    expect(e.images()).toHaveLength(1);
  });

  it('is called off by another board opened while a picture is read', async () => {
    const e = await open();
    const adding = e.insertImages([svg('1')]);
    await until(() => decoding.length > 0, 5_000, 'the picture to be read');
    await e.go('bbb');
    const untouched = e.settleHere();
    await e.decoded();
    await adding;
    untouched();
    expect(writing).toEqual([]);
  });

  it('is called off by another board opened while a picture is written, those already added staying where they are', async () => {
    const e = await open();
    const adding = e.insertImages([svg('1'), svg('2'), svg('3')]);
    await e.reachWrite();
    e.written();
    await e.reachWrite();
    expect(writing.map((w) => w.board)).toEqual(['aaa']);
    await e.go('bbb');
    const untouched = e.settleHere();
    e.written();
    await adding;
    untouched();
    expect(decoding).toEqual([]);
    await e.go('aaa');
    expect(e.images()).toHaveLength(1);
    expect(e.box.kept.get('aaa')!.doc.nodes).toHaveLength(1);
    expect(e.box.kept.get('bbb')!.doc.nodes).toHaveLength(0);
  });

  it('is called off once the board was left, even if it is open again', async () => {
    const e = await open();
    const adding = e.insertImages([svg('1')]);
    await e.reachWrite();
    await e.go('bbb');
    await e.go('aaa');
    const untouched = e.settleHere();
    e.written();
    await adding;
    untouched();
  });

  it('is called off by going from a board of this machine to a shared project, and back', async () => {
    const e = await openWithShared();
    const toShared = e.insertImages([svg('1')]);
    await e.reachWrite();
    expect(await e.join()).toBe(true);
    let untouched = e.settleHere();
    e.written();
    await toShared;
    untouched();

    const toLocal = e.insertImages([svg('2')]);
    await until(() => decoding.length > 0, 5_000, 'the picture to be read');
    await e.go('aaa');
    untouched = e.settleHere();
    await e.decoded();
    await toLocal;
    untouched();
  });

  it("is called off by another tab of a shared project, even if the board's own is open again", async () => {
    const e = await openWithShared();
    await e.join();
    e.s().collab!.manage.add('音響', 'system');
    const other = e.s().doc.id;
    for (const last of [e.shared, other]) {
      const adding = e.insertImages([svg('1')]);
      await until(() => decoding.length > 0, 5_000, 'the picture to be read');
      await e.go(e.shared);
      await e.go(last);
      const untouched = e.settleHere();
      await e.decoded();
      await adding;
      untouched();
      await e.go(other);
    }
  });
});
