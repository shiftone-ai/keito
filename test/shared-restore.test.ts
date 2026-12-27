import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Server } from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { type PictureStore, pictureStore } from '../server/collab/pictureStore';
import { pictureSweep } from '../server/collab/pictureSweep';
import { collabServer } from '../server/collab/server';
import { openSqliteStore } from '../server/collab/sqliteStore';
import type { CollabStore } from '../server/collab/store';
import { boardLines, boardNodes } from '../src/collab/boards';
import { type BoardEdit, noEdit } from '../src/collab/edits';
import { restoreImpact } from '../src/collab/impact';
import { type ProjectSeed, SCHEMA, boardDoc, seedProject, writeEdit } from '../src/collab/model';
import { pictureAddress } from '../src/collab/pictureRef';
import { type RestoreAnswer, readRestoreAnswer, writeCredential, writeRestore } from '../src/collab/protocol';
import { planRestore } from '../src/collab/restore';
import { allIds } from '../src/model/ids';
import { makeDevice, makeEdge, makeImage, makeLegend, makeNode, presetOf } from '../src/model/presets';
import { catalog } from '../src/model/shared';
import type { DeviceNode, Doc, Node, Revision } from '../src/model/types';
import { seedData, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';
import { memoryEngine, nameOf, picture } from './pictureEngine';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

const DAY = 86_400_000;
let data: string;
let seed: ProjectSeed;
let token: string;
let store: CollabStore;
let pictures: PictureStore;
let server: Server;
const sessions: Session[] = [];

async function start(port = 0): Promise<void> {
  store = openSqliteStore(join(data, 'keito-collab.sqlite'));
  server = collabServer(store, { port, address: '127.0.0.1', pictures, keepUnusedMs: DAY, settleMs: DAY });
  await server.listen();
}
async function stop(): Promise<void> {
  await server.destroy();
  store.close();
}
const url = (): string => `ws://127.0.0.1:${server.address.port}`;

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData('system'));
  pictures = pictureStore(memoryEngine(), { perProject: Infinity });
  await start();
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await stop();
  rmSync(data, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function person(credential = token) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession({ device: null, pictures: null });
  sessions.push(session);
  await session.boot(versionedDisk([blank('local')]).backend);
  await session.openCollab({ server: url(), project: seed.id, token: credential });
  const s = () => session.useStore.getState();
  const stored = () => until(() => s().saving === 'saved' && !s().collab?.pending, 5_000, 'the edits to be stored');
  const put = <T extends Node>(make: (ids: Set<string>) => T): T => {
    const made = make(allIds(s().doc));
    s().mutate((d) => ({ ...d, nodes: [...d.nodes, made] }));
    return made;
  };
  const device = (text: string, more: Partial<DeviceNode> = {}): DeviceNode => put((ids) => ({ ...makeDevice(presetOf('pc')!, 300, 0, ids), text, ...more }));
  const named = async (name: string): Promise<Revision> => {
    s().nameState(name);
    const list = () => s().collab!.revisions!.list;
    await until(() => list().some((r) => r.name === name), 5_000, `${name} to be listed`);
    return list().find((r) => r.name === name)!;
  };
  const view = async (id: string): Promise<void> => {
    await until(() => !!s().collab?.revisions?.list.some((r) => r.id === id), 5_000, 'the state to be listed');
    s().viewRevision(id);
    await until(() => s().viewing?.entry.id === id, 5_000, 'the state to be shown');
  };
  const plan = async (id: string) => (await session.planRestore(id))!;
  const at = (id: string): Node | undefined => s().doc.nodes.find((n) => n.id === id);
  return { session, s, stored, put, device, named, view, plan, at };
}

const board = () => seed.board.id;
const history = (): Revision[] => store.revisions(seed.id, board());
function storedBoard(id = board()): Doc | null {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, store.load(seed.id)!);
  return boardDoc(ydoc, id);
}

describe('restoring a shared board to a state of its history', () => {
  it('puts everything the board held back as it was, keeps what it replaced in the history, and is one step to undo', async () => {
    const [a, b] = [await person(), await person()];
    const out = a.device('卓', { note: '予備あり', ip: '10.0.0.1' });
    const into = a.device('PA', { x: 900 });
    const line = makeEdge(allIds(a.s().doc), { node: out.id, port: out.ports.find((p) => p.side === 'right')!.id }, { node: into.id, port: into.ports.find((p) => p.side === 'left')!.id }, 'network');
    const sticky = a.put((ids) => makeNode('sticky', 0, 300, ids, '搬入 8 時'));
    const image = a.put((ids) => makeImage(ids, { src: `shared:${'a'.repeat(24)}.png`, w: 40, h: 20, name: '図' }, 500, 0));
    a.s().mutate((d) => ({ ...d, edges: [{ ...line, label: '幹線' }], listOrder: { devices: [into.id, out.id] } }));
    await a.stored();
    const then = a.s().doc;
    const { id } = await a.named('提出');

    a.s().mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== into.id && n.id !== image.id), edges: [] }));
    a.s().updateNode(sticky.id, { x: 77, color: 'pink' } as Partial<Node>);
    a.s().typeInto({ id: sticky.id, field: 'text' }, false)!.edit([{ insert: '変更: ' }]);
    a.s().typeInto({ id: out.id, field: 'note' }, false)!.edit([{ delete: 2 }]);
    a.s().mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === out.id && n.type === 'device' ? { ...n, ip: undefined, ports: [...n.ports.slice(1)].reverse() } : n)).reverse(), listOrder: undefined }));
    const extra = a.device('あとから足した PC');
    await a.stored();
    const replaced = a.s().doc;

    await a.view(id);
    const plan = await a.plan(id);
    expect(restoreImpact(plan).changes.devices).toContainEqual({ kind: '削除', what: extra.text });
    expect(await a.session.restoreShared(plan)).toBe('restored');
    expect(a.s().viewing).toBeNull();
    expect(a.s().doc).toEqual(then);
    expect(storedBoard()).toEqual(store.revision(seed.id, board(), id));
    await until(() => JSON.stringify(b.s().doc) === JSON.stringify(then), 5_000, 'the restore to reach the other editor');
    expect(history().slice(-2).map((r) => [r.name, r.source])).toEqual([['提出', 'auto'], [undefined, 'restore']]);
    expect(store.revision(seed.id, board(), history().at(-1)!.id)).toEqual(plan.now);

    a.s().undo();
    expect(a.s().doc).toEqual(replaced);
    a.s().redo();
    await a.stored();
    expect(a.s().doc).toEqual(then);

    const { port } = server.address;
    await stop();
    await start(port);
    expect((await person()).s().doc).toEqual(then);
  });

  it('puts the source of a sequence diagram and the names of a legend back', async () => {
    const a = await person();
    const diagram = a.put((ids) => makeNode('sequence', 0, 0, ids, 'PC -> PJ: 起動'));
    const legend = a.put((ids) => makeLegend(ids, 0, 500));
    a.s().typeInto({ id: legend.id, field: 'row', row: 'network' }, false)!.edit([{ insert: '制御 LAN' }]);
    await a.stored();
    const then = a.s().doc;
    const { id } = await a.named('提出');
    a.s().typeInto({ id: diagram.id, field: 'text' }, false)!.edit([{ insert: 'PJ -> PC: 応答\n' }]);
    a.s().typeInto({ id: legend.id, field: 'row', row: 'network' }, false)!.edit([{ delete: 3 }]);
    a.s().typeInto({ id: legend.id, field: 'row', row: 'hdmi' }, false)!.edit([{ insert: '映像' }]);
    expect(await a.session.restoreShared(await a.plan(id))).toBe('restored');
    expect(a.s().doc).toEqual(then);
  });

  it('shows shared devices as they are now, makes one no longer there a device of the board alone, and leaves the other boards as others edit them', async () => {
    const [a, b] = [await person(), await person()];
    const [kept, gone] = [a.device('受付PC', { ip: '10.0.0.1' }), a.device('配信PC', { ip: '10.0.0.2' })];
    a.s().collab!.manage.add('裏', 'system');
    const back = a.s().doc.id;
    const twins = [kept, gone].map((of) => {
      const twin = a.device('仮');
      a.s().linkTo(twin.id, catalog([a.s().doc, ...a.s().others]).find((e) => e.board === board() && e.node.id === of.id)!);
      return twin;
    });
    a.s().openBoard(board());
    await a.stored();
    const { id } = await a.named('提出');

    await until(() => !!b.s().others.find((d) => d.id === back)?.nodes.some((n) => n.id === twins[1].id), 5_000, 'the other board to reach b');
    b.s().openBoard(back);
    b.s().updateNode(twins[0].id, { text: '受付PC 2 号', ip: '10.0.0.9' });
    window.confirm = () => true;
    b.s().deleteSharedDevice(twins[1].id);
    await until(() => !b.at(twins[1].id), 5_000, 'the shared device to be deleted');
    b.device('配信PC');
    await b.stored();
    await until(() => !a.at(gone.id) && (a.at(kept.id) as DeviceNode).ip === '10.0.0.9', 5_000, "b's edits to reach a");
    a.s().updateNode(kept.id, { x: 5 });
    const others = b.s().doc;

    const plan = await a.plan(id);
    expect(restoreImpact(plan)).toMatchObject({ orphaned: ['配信PC'], unlinked: [], linked: [] });
    expect(await a.session.restoreShared(plan)).toBe('restored');
    expect(a.s().notice).toContain('配信PC');
    expect(a.at(kept.id)).toMatchObject({ x: kept.x, text: '受付PC 2 号', ip: '10.0.0.9' });
    expect((a.at(kept.id) as DeviceNode).shared).toBeTruthy();
    expect(a.at(gone.id)).toMatchObject({ text: '配信PC', ip: '10.0.0.2' });
    expect((a.at(gone.id) as DeviceNode).shared).toBeUndefined();
    expect(storedBoard(back)).toEqual(others);
  });

  it('says which devices are linked again, and which are no longer, by a restore to before or after they were linked', async () => {
    const a = await person();
    a.s().collab!.manage.add('ソフト', 'software');
    const software = a.s().doc.id;
    a.s().openBoard(board());
    const [pc, app] = [a.device('受付PC', { ip: '10.0.0.1' }), 'app'];
    a.s().openBoard(software);
    a.put(() => ({ ...makeDevice(presetOf('pc')!, 0, 0, new Set()), id: app, text: '受付アプリ' }));
    const alone = await a.named('つなぐ前');
    a.s().runOn(app, catalog([a.s().doc, ...a.s().others]).find((e) => e.node.id === pc.id)!);
    const running = await a.named('つないだ後');
    expect(restoreImpact(await a.plan(alone.id))).toMatchObject({ orphaned: [], unlinked: ['受付アプリ'], linked: [] });
    expect(await a.session.restoreShared(await a.plan(alone.id))).toBe('restored');
    expect((a.at(app) as DeviceNode).runsOn).toBeUndefined();
    expect(restoreImpact(await a.plan(running.id))).toMatchObject({ orphaned: [], unlinked: [], linked: ['受付アプリ'] });
    expect(await a.session.restoreShared(await a.plan(running.id))).toBe('restored');
    expect(a.at(app)).toMatchObject({ host: '受付PC', ip: '10.0.0.1' });

    a.s().openBoard(board());
    window.confirm = () => true;
    a.s().deleteSharedDevice(pc.id);
    await until(() => !a.at(pc.id), 5_000, 'the shared device to be deleted');
    a.s().openBoard(software);
    const orphaning = await a.plan(running.id);
    expect(restoreImpact(orphaning).orphaned).toEqual(['受付アプリ']);
    expect(await a.session.restoreShared(orphaning)).toBe('restored');
    expect(a.at(app)).toMatchObject({ host: '受付PC', ip: '10.0.0.1' });
    expect((a.at(app) as DeviceNode).runsOn).toBeUndefined();
  });

  it('is not done once the board or a shared device on it has changed since it was shown, and is once it is shown anew', async () => {
    const [a, b] = [await person(), await person()];
    const { id } = await a.named('提出');
    a.s().updateNode(seed.shape.id, { x: 100 });
    await a.stored();
    const shown = await a.plan(id);
    await until(() => b.at(seed.shape.id)?.x === 100, 5_000, "a's move to reach b");
    const late = b.device('直前に足した PC');
    await b.stored();
    const before = storedBoard();
    expect(await a.session.restoreShared(shown)).toBe('changed');
    expect(storedBoard()).toEqual(before);
    expect(history()).toHaveLength(1);
    await until(() => !!a.at(late.id), 5_000, "b's device to reach a");
    const anew = await a.plan(id);
    expect(restoreImpact(anew).changes.devices).toEqual([{ kind: '削除', what: late.text }]);
    expect(await a.session.restoreShared(anew)).toBe('restored');
    expect(a.at(seed.shape.id)?.x).toBe(0);
    expect(store.revision(seed.id, board(), history().at(-1)!.id)).toEqual(before);
  });

  it('is done as shown while others edit other boards', async () => {
    const [a, b] = [await person(), await person()];
    const { id } = await a.named('提出');
    a.s().updateNode(seed.shape.id, { x: 100 });
    const plan = await a.plan(id);
    b.s().collab!.manage.add('裏', 'system');
    const back = b.s().doc.id;
    b.device('裏の PC');
    await b.stored();
    expect(await a.session.restoreShared(plan)).toBe('restored');
    expect(storedBoard(back)).toEqual(b.s().doc);
  });

  it('is refused by the server to a viewer, whatever the page shows', async () => {
    const a = await person();
    const { id } = await a.named('提出');
    a.s().updateNode(seed.shape.id, { x: 100 });
    const { basis } = await a.plan(id);
    const viewer = store.addGrant(seed.id, 'viewer').token;
    const answers: RestoreAnswer[] = [];
    const provider = new HocuspocusProvider({
      url: url(),
      name: seed.id,
      document: new Y.Doc(),
      token: writeCredential({ token: viewer, schema: SCHEMA }),
      onSynced: () => provider.sendStateless(writeRestore({ ask: '1', board: board(), revision: id, basis })),
      onStateless: ({ payload }) => {
        const answer = readRestoreAnswer(payload);
        if (answer) answers.push(answer);
      },
    });
    await until(() => answers.length > 0, 5_000, 'the server to answer');
    provider.destroy();
    expect(answers).toEqual([{ type: 'unrestored', ask: '1', reason: 'read-only' }]);
    expect(storedBoard()?.nodes[0].x).toBe(100);
    expect(history()).toHaveLength(1);

    const page = await person(viewer);
    await expect(page.plan(id)).rejects.toThrow('閲覧のみの招待では編集できません');
  });

  it('changes nothing when the state it replaces or the restore itself cannot be stored, and says so', async () => {
    const a = await person();
    const { id } = await a.named('提出');
    a.s().updateNode(seed.shape.id, { x: 100 });
    const plan = await a.plan(id);
    const before = store.load(seed.id);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new DatabaseSync(join(data, 'keito-collab.sqlite'));
    for (const table of ['revisions', 'updates']) {
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      await expect(a.session.restoreShared(plan)).rejects.toThrow('共同編集先で履歴を読み書きできませんでした');
      db.exec('DROP TRIGGER full');
      expect(store.load(seed.id)).toEqual(before);
      expect(history()).toHaveLength(1);
      expect(a.at(seed.shape.id)?.x).toBe(100);
    }
    db.close();
    expect(await a.session.restoreShared(plan)).toBe('restored');
  });

  it('shows a picture only the history referred to, which stays once that state is gone from it', async () => {
    const a = await person();
    const bytes = picture('会場図');
    const name = nameOf(bytes);
    const fetched = () => fetch(pictureAddress(url(), seed.id, name), { headers: { Authorization: `Bearer ${token}` } });
    await fetch(pictureAddress(url(), seed.id, name), { method: 'PUT', body: new Uint8Array(bytes), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/svg+xml' } });
    const image = a.put((ids) => makeImage(ids, { src: `shared:${name}`, w: 40, h: 20, name: '図' }, 500, 0));
    const { id } = await a.named('提出');
    a.s().mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== image.id) }));
    await a.stored();
    const sweep = pictureSweep(store, pictures, 1);
    await sweep.run(Date.now());
    await sweep.run(Date.now() + DAY);
    expect(await a.session.restoreShared(await a.plan(id))).toBe('restored');
    expect(a.at(image.id)).toMatchObject({ src: `shared:${name}` });
    vi.spyOn(store, 'revisionPictures').mockReturnValue(new Set());
    await sweep.run(Date.now() + 2 * DAY);
    await sweep.run(Date.now() + 3 * DAY);
    const res = await fetched();
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(bytes));
  });
});

describe('what a restore makes of a board edited at the same time', () => {
  function project() {
    const ydoc = new Y.Doc();
    const id = 'board';
    seedProject(ydoc, { id: 'p', title: '案件', board: { id, title: '配置' }, shape: { id: 'one', text: '図形', x: 0, y: 0, w: 10, h: 10 } });
    const edit = (change: Partial<BoardEdit>, on = ydoc) => on.transact(() => writeEdit({ nodes: boardNodes(on, id)!, lines: boardLines(on, id)! }, { ...noEdit(), ...change }));
    const shape = (of: string): Node => ({ id: of, type: 'shape', shape: 'rect', color: 'white', x: 0, y: 0, w: 10, h: 10, text: of });
    const board = (on = ydoc) => boardDoc(on, id)!;
    return { ydoc, id, edit, shape, board };
  }

  it('has none of the lines the drawing left out come back with the node they lacked', () => {
    const { ydoc, id, edit, shape, board } = project();
    edit({ add: [{ node: shape('two'), back: false }] });
    const then = board();
    edit({ lines: { ...noEdit().lines, add: [makeEdge(new Set(), { node: 'one' }, { node: 'two' }, 'flow')] } });
    edit({ remove: new Set(['two']) });
    expect(board().edges).toEqual([]);
    Y.applyUpdate(ydoc, planRestore(ydoc, id, then)!.update);
    expect(board()).toEqual(then);
  });

  it('has nothing it took off brought back by an edit made of it elsewhere before hearing of the restore', () => {
    const { ydoc, id, edit, shape, board } = project();
    const then = board();
    edit({ add: [{ node: shape('two'), back: false }] });
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(ydoc));
    edit({ set: new Map([['two', { x: 50, y: 50 }], ['one', { color: 'red' }]]) }, elsewhere);
    const { update } = planRestore(ydoc, id, then)!;
    Y.applyUpdate(ydoc, update);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(elsewhere));
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(ydoc));
    expect(board().nodes).toEqual([{ ...then.nodes[0], color: 'red' }]);
    expect(board(elsewhere)).toEqual(board());
  });
});
