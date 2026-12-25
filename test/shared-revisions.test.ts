import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Server } from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pictureStore } from '../server/collab/pictureStore';
import { revisionKeeper } from '../server/collab/revisionKeeper';
import { collabServer } from '../server/collab/server';
import { openSqliteStore } from '../server/collab/sqliteStore';
import type { CollabStore } from '../server/collab/store';
import type { ProjectSeed } from '../src/collab/model';
import { revisionAddress } from '../src/collab/revisionProtocol';
import { allIds } from '../src/model/ids';
import { makeDevice, makeImage, presetOf } from '../src/model/presets';
import { catalog } from '../src/model/shared';
import type { Doc, Revision } from '../src/model/types';
import { seedData, storedEdits, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';
import { memoryEngine } from './pictureEngine';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

const DAY = 86_400_000;
const SETTLE = 400;
let data: string;
let seed: ProjectSeed;
let token: string;
let store: CollabStore;
let server: Server;
const sessions: Session[] = [];
const told: string[] = [];

async function start(settleMs = SETTLE, port = 0): Promise<void> {
  store = openSqliteStore(join(data, 'keito-collab.sqlite'));
  server = collabServer(store, { port, address: '127.0.0.1', pictures: pictureStore(memoryEngine(), { perProject: Infinity }), keepUnusedMs: DAY, settleMs });
  await server.listen();
}
async function stop(): Promise<void> {
  await server.destroy();
  store.close();
}
const url = (): string => `ws://127.0.0.1:${server.address.port}`;

beforeEach(async () => {
  stubPage({ realTimers: true });
  told.length = 0;
  window.alert = (text: string) => void told.push(text);
  ({ data, seed, token } = seedData('system'));
  await start();
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await stop();
  rmSync(data, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Someone on a page of their own, showing the shared project. */
async function person(credential = token) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession({ device: null, pictures: null });
  sessions.push(session);
  await session.boot(versionedDisk([blank('local')]).backend);
  await session.openCollab({ server: url(), project: seed.id, token: credential });
  const s = () => session.useStore.getState();
  const x = (doc: Doc = s().doc) => doc.nodes.find((n) => n.id === seed.shape.id)?.x;
  const move = (to: number) => s().updateNode(seed.shape.id, { x: to });
  const list = () => s().collab!.revisions!.list;
  const stored = () => until(() => s().saving === 'saved' && !s().collab?.pending, 5_000, 'the edits to be stored');
  const named = async (name: string): Promise<Revision> => {
    s().nameState(name);
    await until(() => list().some((r) => r.name === name), 5_000, `${name} to be listed`);
    return list().find((r) => r.name === name)!;
  };
  const view = async (id: string) => {
    s().viewRevision(id);
    await until(() => s().viewing?.entry.id === id, 5_000, 'the state to be shown');
    return s().viewing!.doc;
  };
  return { session, s, x, move, list, stored, named, view };
}

const board = () => seed.board.id;
const kept = (): Revision[] => store.revisions(seed.id, board());
const xOf = (r: Revision): number | undefined => store.revision(seed.id, board(), r.id)?.nodes.find((n) => n.id === seed.shape.id)?.x;

async function asked(project: string, of: string, secret: string | null, id?: string, name?: string) {
  const res = await fetch(revisionAddress(url(), project, of, id), { headers: secret === null ? {} : { Authorization: `Bearer ${secret}` }, ...(name === undefined ? {} : { method: 'POST', body: JSON.stringify({ name }) }) });
  return { status: res.status, ...((await res.json()) as { reason?: string; revisions?: Revision[]; revision?: Revision; drawing?: Doc }) };
}

describe("the history of a shared project's board", () => {
  it('gets one state each time everyone has stopped editing, however many are connected, after the state it was opened in, and gives the same after the server starts again', async () => {
    const people = [await person(), await person(), await person()];
    const [a, b] = people;
    a.move(100);
    await a.stored();
    b.move(200);
    await b.stored();
    expect(kept().map(xOf)).toEqual([0]);
    await until(() => kept().length === 2, 5_000, 'the pause to be kept');
    await new Promise((resolve) => setTimeout(resolve, SETTLE * 2));
    expect(kept().map(xOf)).toEqual([0, 200]);
    await until(() => people.every((p) => p.list().length === 2), 5_000, 'everyone to hear of it');

    const before = kept();
    const drawings = before.map((r) => store.revision(seed.id, board(), r.id));
    const { port } = server.address;
    await stop();
    await start(SETTLE, port);
    const c = await person();
    await until(() => c.list().length === 2, 5_000, 'the history to be read');
    expect(c.list()).toEqual(before);
    expect((await asked(seed.id, board(), token, before[1].id)).drawing).toEqual(drawings[1]);
  });

  it('keeps what a shared device and a picture showed then, whatever board they are changed on since', async () => {
    const a = await person();
    const b = await person();
    const add = (): string => {
      const made = makeDevice(presetOf('pc')!, 300, 0, allIds(a.s().doc));
      a.s().mutate((d) => ({ ...d, nodes: [...d.nodes, { ...made, text: '受付PC', ip: '192.168.0.10' }] }));
      return made.id;
    };
    const pc = add();
    const src = `shared:${'a'.repeat(24)}.png`;
    a.s().mutate((d) => ({ ...d, nodes: [...d.nodes, makeImage(allIds(d), { src, w: 40, h: 20, name: '図' }, 500, 0)] }));
    a.s().collab!.manage.add('裏', 'system');
    const twin = add();
    a.s().linkTo(twin, catalog([a.s().doc, ...a.s().others]).find((e) => e.board === board() && e.node.id === pc)!);
    await a.stored();
    const submitted = await b.named('提出');
    await until(() => kept().at(-1)?.id === submitted.id && !!store.revisions(seed.id, a.s().doc.id).length, 5_000, 'both boards to be kept');

    a.s().updateNode(twin, { text: '配信PC', ip: '10.0.0.1' });
    await until(() => kept().length > 0 && kept().at(-1)!.id !== submitted.id, 5_000, 'the board showing the device to be kept anew');
    expect(kept().at(-1)!.summary).toBe('機材 変更1');
    const then = await b.view(submitted.id);
    expect(then.nodes.find((n) => n.id === pc)).toMatchObject({ text: '受付PC', ip: '192.168.0.10' });
    expect(then.nodes.find((n) => n.type === 'image')).toMatchObject({ src });
    expect(b.s().doc.nodes.find((n) => n.id === pc)).toMatchObject({ text: '配信PC', ip: '10.0.0.1' });
  });

  it('keeps the source of a sequence diagram as it was then, and shows it while the source goes on being typed', async () => {
    const a = await person();
    const b = await person();
    a.s().collab!.manage.add('起動手順', 'sequence');
    const sequenceBoard = a.s().doc.id;
    const [diagram] = a.s().doc.nodes;
    await until(() => !!b.s().collab?.boards.some((x) => x.id === sequenceBoard), 5_000, 'the board to reach the other editor');
    b.s().openBoard(sequenceBoard);
    const typing = a.s().typeInto({ id: diagram.id, field: 'text' }, false)!;
    typing.edit([{ insert: 'PC -> PJ: 確認\n' }]);
    await a.stored();
    const then = a.s().doc.nodes;
    const { id, summary } = await a.named('提出');
    typing.edit([{ insert: 'PC -> PJ: 続き\n' }]);
    await until(() => b.list().some((r) => r.id === id), 5_000, 'the state to be listed');
    expect(summary).toBeTruthy();
    expect((await b.view(id)).nodes).toEqual(then);
    expect(a.s().doc.nodes[0].text).toBe(`PC -> PJ: 続き\n${then[0].text}`);
    expect((await asked(seed.id, sequenceBoard, token, id)).drawing?.nodes).toEqual(then);
  });

  it('is named with the edit just made in it, read by someone else without changing the project, while the board goes on being edited', async () => {
    const [a, b] = [await person(), await person()];
    b.move(50);
    await b.stored();
    await until(() => a.x() === 50, 5_000, "b's move to reach a");
    a.move(100);
    const submitted = await a.named('提出');
    await until(() => b.list().some((r) => r.name === '提出'), 5_000, 'b to hear of the name');
    const edits = storedEdits(data, seed.id);

    expect(b.x(await b.view(submitted.id))).toBe(100);
    b.move(999);
    b.s().undo();
    expect(b.s().collab).toMatchObject({ undo: true, redo: false });
    a.move(300);
    await until(() => b.x() === 300, 5_000, "a's move to reach b's board");
    expect(b.x(b.s().viewing!.doc)).toBe(100);
    expect(storedEdits(data, seed.id)).toBe(edits + 1);

    b.s().exitRevision();
    expect(b.s().viewing).toBeNull();
    expect(b.x()).toBe(300);
    expect(b.s().collab).toMatchObject({ undo: true, redo: false });
  });

  it('keeps one state for one name of an unchanged board, and both names two people give it', async () => {
    const [a, b] = [await person(), await person()];
    await a.named('提出');
    await a.named('提出');
    await b.named('確定');
    expect(kept().map((r) => r.name)).toEqual(['提出', '確定']);
  });

  it('keeps every named state, the last 20 others, and before them one a day for 30 days', () => {
    const now = Date.now();
    const doc: Doc = { ...blank(board()) };
    const add = (id: string, ago: number, name?: string) => store.addRevision(seed.id, board(), { entry: { id, at: new Date(now - ago).toISOString(), summary: '', source: 'auto', hash: id, ...(name ? { name } : {}) }, drawing: doc, drop: [] });
    const noon = now - (now % DAY) + DAY / 2;
    add('old-named', 90 * DAY, '提出');
    add('old', 40 * DAY);
    add('day-first', now - (noon - 5 * DAY));
    add('day-last', now - (noon - 5 * DAY + 60_000));
    for (let i = 20; i > 0; i--) add(`recent-${i}`, i * 1000);
    const keeper = revisionKeeper(store, () => {});
    expect(keeper.name(seed.id, board(), '確定', () => null)).toMatchObject({ name: '確定' });
    expect(kept().map((r) => r.id).slice(0, 3)).toEqual(['old-named', 'day-last', 'recent-20']);
    expect(kept()).toHaveLength(23);
  });

  it('is given only to an invite to the project not revoked, and named only by an editor', async () => {
    const viewer = store.addGrant(seed.id, 'viewer');
    const { revision } = await asked(seed.id, board(), token, undefined, '提出');
    expect(revision).toMatchObject({ name: '提出' });
    expect(await asked(seed.id, board(), viewer.token)).toMatchObject({ status: 200, revisions: [{ name: '提出' }] });
    expect(await asked(seed.id, board(), viewer.token, revision!.id)).toMatchObject({ status: 200, drawing: { id: board() } });
    expect(await asked(seed.id, board(), viewer.token, undefined, '閲覧者')).toEqual({ status: 403, ok: false, reason: 'read-only' });

    const other = store.initProject({ title: '別の案件', board: '配置', shape: '図形' });
    const stranger = store.addGrant(other.id).token;
    const refused = { status: 403, ok: false, reason: 'no-access' };
    expect(await asked(seed.id, board(), stranger)).toEqual(refused);
    expect(await asked(seed.id, board(), stranger, revision!.id)).toEqual(refused);
    expect(await asked(seed.id, board(), stranger, undefined, '別人')).toEqual(refused);
    expect(await asked(other.id, board(), stranger)).toEqual({ status: 200, ok: true, revisions: [] });
    expect(await asked(other.id, board(), stranger, revision!.id)).toEqual({ status: 404, ok: false, reason: 'missing' });
    expect(await asked(other.id, board(), stranger, undefined, '別人')).toEqual({ status: 404, ok: false, reason: 'missing' });

    store.revokeGrant(viewer.id);
    expect(await asked(seed.id, board(), viewer.token)).toEqual({ status: 403, ok: false, reason: 'revoked' });
    expect(await asked(seed.id, board(), viewer.token, revision!.id)).toEqual({ status: 403, ok: false, reason: 'revoked' });
    store.revokeGrant(store.grantOf(token)!);
    expect(await asked(seed.id, board(), token, undefined, '取り消し後')).toEqual({ status: 403, ok: false, reason: 'revoked' });
    expect(kept()).toHaveLength(1);
  });

  it('is neither read nor named without an invite or with a secret of none, nor by an editor once the project is deleted', async () => {
    const { revision } = await asked(seed.id, board(), token, undefined, '提出');
    const every = (secret: string | null) => Promise.all([asked(seed.id, board(), secret), asked(seed.id, board(), secret, revision!.id), asked(seed.id, board(), secret, undefined, '確定')]);
    const refused = (reason: string) => Array(3).fill({ status: 403, ok: false, reason });
    expect(await every(null)).toEqual(refused('no-access'));
    expect(await every('not-an-invite')).toEqual(refused('no-access'));

    store.deleteProject(seed.id);
    expect(await every(token)).toEqual(refused('deleted'));
    expect(kept().map((r) => r.name)).toEqual(['提出']);
  });

  it('tells whoever names a state that it was not stored, and keeps a pause once it can be, the edits stored all the same', async () => {
    const a = await person();
    const failing = vi.spyOn(store, 'addRevision').mockImplementation(() => {
      throw new Error('disk full');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    a.s().nameState('提出');
    await until(() => told.length > 0, 5_000, 'the failure to be told');
    expect(told[0]).toContain('共同編集先で履歴を読み書きできませんでした');
    a.move(100);
    await a.stored();
    await until(() => failing.mock.calls.length >= 3, 5_000, 'the pause to fail to be kept');
    expect(kept()).toEqual([]);
    failing.mockRestore();
    await until(() => kept().length === 1, 5_000, 'the pause to be kept');
    expect(kept().map(xOf)).toEqual([100]);
  });

  it('is kept for a project of a database made before there was any, whose board stays as it was', async () => {
    const stored = store.load(seed.id);
    await stop();
    const db = new DatabaseSync(join(data, 'keito-collab.sqlite'));
    db.exec('DROP TABLE revisions');
    db.close();
    await start();
    expect(store.load(seed.id)).toEqual(stored);
    const a = await person();
    a.move(100);
    await until(() => kept().length === 2, 5_000, 'the pause to be kept');
    expect(kept().map(xOf)).toEqual([0, 100]);
  });
});
