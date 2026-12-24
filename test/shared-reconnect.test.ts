import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { type SharedProject, joinProject } from '../src/collab/client';
import { type ProjectSeed, SCHEMA, boardDoc } from '../src/collab/model';
import type { DeviceStore } from '../src/collab/kept';
import type { Role } from '../src/collab/protocol';
import { lookingOnly } from '../src/collab/role';
import { allIds } from '../src/model/ids';
import { makeNode } from '../src/model/presets';
import type { Node } from '../src/model/types';
import { type RunningServer, administer, memoryDevice, seedData, startRelay, startServer, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

let data: string;
let seed: ProjectSeed;
/** The editor's invite of seedData. */
let token: string;
let server: RunningServer;
const sessions: Session[] = [];
const joined: SharedProject[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData());
  server = await startServer(data);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  joined.splice(0).forEach((p) => p.close());
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

/** Someone on a page of their own showing the shared project, keeping its copy in `device` (a page opened again on the same device is handed the same one). */
async function editor(options: { device?: DeviceStore; url?: string; token?: string } = {}) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession({ device: options.device ?? null });
  sessions.push(session);
  const disk = versionedDisk([{ ...blank('local'), meta: { title: 'ローカル', project: '' } }]);
  await session.boot(disk.backend);
  await session.openCollab({ server: options.url ?? server.url, project: seed.id, token: options.token ?? token });
  const s = () => session.useStore.getState();
  const node = (id: string) => s().doc.nodes.find((n) => n.id === id);
  /** Drag a node as the canvas does: an operation begun, moves shown as it goes, committed on letting go. */
  const drag = (id: string, x: number, y: number) => {
    s().checkpoint();
    s().updateNode(id, { x: x / 2, y: y / 2 }, false);
    s().updateNode(id, { x, y }, false);
    s().commitOperation();
  };
  const stored = (ms = 5_000) => until(() => s().saving === 'saved' && s().collab?.pending === 0, ms, 'the edits to be stored');
  const offline = () => until(() => s().collab?.link === 'offline', 5_000, 'the server to be missed');
  const kept = () => until(() => s().collab?.device === 'saved', 5_000, 'the edits to be kept on this device');
  const refused = () => until(() => s().collab?.link === 'refused', 10_000, 'the server to turn this device away');
  return { session, disk, s, node, drag, stored, offline, kept, refused };
}

/** A client of the shared project without a page, once the server has sent it. */
async function client(): Promise<SharedProject> {
  const project = joinProject({ server: server.url, project: seed.id, token });
  joined.push(project);
  await project.ready;
  return project;
}

const at = (n: Pick<Node, 'x' | 'y'> | undefined) => n && { x: n.x, y: n.y };

/** What the server has stored of the project: how many edits it has taken, and where the shape is. */
function onServer() {
  const db = new DatabaseSync(join(data, 'keito-collab.sqlite'), { readOnly: true });
  try {
    const ops = Number(db.prepare('SELECT count(*) AS n FROM ops WHERE project = ?').get(seed.id)?.n);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, administer(data, (store) => store.load(seed.id))!);
    const shape = boardDoc(ydoc, seed.board.id)?.nodes.find((n) => n.id === seed.shape.id);
    return { ops, shape: at(shape), text: shape?.text };
  } finally {
    db.close();
  }
}

/** Make the project's form one this version of the app does not read, as a server of a later version would have it. */
function laterSchema(): void {
  const db = new DatabaseSync(join(data, 'keito-collab.sqlite'));
  try {
    db.prepare('UPDATE projects SET schema = ? WHERE id = ?').run(SCHEMA + 1, seed.id);
  } finally {
    db.close();
  }
}

/** What the server does that turns this device's edits away, the credential the device comes back with, and the reason it is told. */
const turnedAway: [string, () => string, string][] = [
  ['the invite revoked', () => (administer(data, (store) => store.revokeGrant(store.grantOf(token)!)), token), 'revoked'],
  ['a viewer invite', () => administer(data, (store) => store.addGrant(seed.id, 'viewer')).token, 'read-only'],
  ['the project of a later schema', () => (laterSchema(), token), 'schema'],
  ['the project deleted', () => (administer(data, (store) => store.deleteProject(seed.id)), token), 'deleted'],
];

/** An editor who moved the shape to (300, 40) while the server was down, then closed the page: the move kept on `device` only. */
async function movedOffline(device: ReturnType<typeof memoryDevice>): Promise<void> {
  const a = await editor({ device: device.store });
  await server.kill();
  await a.offline();
  a.drag(seed.shape.id, 300, 40);
  await until(() => a.s().collab?.device === 'saved' && a.s().collab?.pending === 1, 5_000, 'the move to be kept on this device');
  a.session.dispose();
}

/** Type メモ at the end of the shape's name, as the board's editor does, and end the typing. */
function typeAtEnd(e: Awaited<ReturnType<typeof editor>>): void {
  const typing = e.s().typeInto({ id: seed.shape.id, field: 'text' }, false)!;
  typing.edit([{ retain: typing.value().length }, { insert: 'メモ' }]);
  typing.end(true);
}

describe('text typed while offline', { timeout: 30_000 }, () => {
  it('is one unsent change however many letters it is, with the box growing for them and an undo as it is typed, each edit after it another, and the same once the page is opened again', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    await server.kill();
    await a.offline();
    const typing = a.s().typeInto({ id: seed.shape.id, field: 'text' }, false)!;
    for (const letter of 'offline-memo') typing.edit([{ retain: typing.value().length }, { insert: letter }]);
    // The box made taller for what was typed, as the board's editor does.
    a.s().updateNode(seed.shape.id, { h: 120 }, false);
    typing.undo();
    typing.redo();
    expect(a.s().collab?.pending).toBe(1);
    typing.end(true);
    expect(a.node(seed.shape.id)).toMatchObject({ h: 120, text: '図形offline-memo' });
    expect(a.s().collab?.pending).toBe(1);
    // Resized with the typing done: no longer part of it.
    a.s().updateNode(seed.shape.id, { h: 130 }, false);
    expect(a.s().collab?.pending).toBe(2);
    a.drag(seed.shape.id, 300, 40);
    expect(a.s().collab?.pending).toBe(3);
    await a.kept();
    a.session.dispose();

    const b = await editor({ device: device.store });
    expect(b.node(seed.shape.id)).toMatchObject({ x: 300, y: 40, h: 130, text: '図形offline-memo' });
    expect(b.s().collab?.pending).toBe(3);
  });

  it('is stored with the other edits once the server is back', async () => {
    const a = await editor({ device: memoryDevice().store });
    const { port } = server;
    await server.kill();
    await a.offline();
    a.drag(seed.shape.id, 300, 40);
    typeAtEnd(a);
    server = await startServer(data, port);
    await a.stored(15_000);
    expect(onServer()).toMatchObject({ shape: { x: 300, y: 40 }, text: '図形メモ' });
  });

  it('comes back with the other edits when the server turns them away and they are taken out', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    const { port } = server;
    await server.kill();
    await a.offline();
    a.drag(seed.shape.id, 300, 40);
    typeAtEnd(a);
    await until(() => a.s().collab?.device === 'saved' && (a.s().collab?.pending ?? 0) > 1, 5_000, 'the move and the typing to be kept on this device');
    a.session.dispose();
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);

    const b = await editor({ device: device.store });
    await b.refused();
    expect(b.node(seed.shape.id)).toMatchObject({ x: 300, y: 40, text: '図形メモ' });
    await b.s().collab!.recover!.copy();
    await until(() => b.s().collab === null, 5_000, 'the copy to be opened');
    expect(b.node(seed.shape.id)).toMatchObject({ x: 300, y: 40, text: '図形メモ' });
  });
});

// A server killed and started again, and a page turned away, take longer than the default 5 s.
describe('edits kept on this device that the server turns away on reconnecting', { timeout: 30_000 }, () => {
  it.each(turnedAway)('are not stored (%s): the project stays on screen with them, saying why, and takes no edit', async (_, turnAway, refusal) => {
    const device = memoryDevice();
    const { port } = server;
    await movedOffline(device);
    const before = onServer();
    const credential = turnAway();
    server = await startServer(data, port);

    const b = await editor({ device: device.store, token: credential });
    await b.refused();
    expect(b.s().collab).toMatchObject({ refusal, pending: 1 });
    expect(b.s().collab?.recover).toBeTruthy();
    expect(at(b.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    b.drag(seed.shape.id, 10, 10);
    expect(at(b.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    expect(onServer()).toEqual(before);
  });

  it('are shown while the page stays open, when the invite was revoked while it was offline', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    const { port } = server;
    await server.kill();
    await a.offline();
    a.drag(seed.shape.id, 300, 40);
    await a.kept();
    const before = onServer();
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);
    await a.refused();
    expect(a.s().collab).toMatchObject({ refusal: 'revoked', pending: 1 });
    expect(at(a.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    expect(onServer()).toEqual(before);
  });

  it('open again after a restart as they were, without asking the server again, and become boards of this machine', async () => {
    const device = memoryDevice();
    const { port } = server;
    await movedOffline(device);
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    const output: string[] = [];
    server = await startServer(data, port, output);
    const asked = () => output.filter((line) => line.includes('connection refused')).length;
    const b = await editor({ device: device.store });
    await b.refused();
    // Given time to try again, it does not.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(asked()).toBe(1);
    b.session.dispose();

    const c = await editor({ device: device.store });
    expect(c.s().collab).toMatchObject({ link: 'refused', refusal: 'revoked', pending: 1 });
    expect(at(c.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    await c.s().collab!.recover!.copy();
    await until(() => c.s().collab === null, 5_000, 'the copy to be opened');
    expect(c.s().doc.meta.project).toBe('共有テスト のコピー');
    expect(at(c.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    const local = [...c.disk.box.kept.values()].map(({ doc }) => doc).find((d) => d.meta.project === '共有テスト のコピー');
    expect(at(local?.nodes.find((n) => n.id === seed.shape.id))).toEqual({ x: 300, y: 40 });
    expect(asked()).toBe(1);
    // Taken out, they are no longer kept as the project's.
    expect(device.kept.size).toBe(0);
  });

  it('taken out while another board is opened meanwhile, leave that board on screen', async () => {
    const device = memoryDevice();
    const { port } = server;
    await movedOffline(device);
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);
    const b = await editor({ device: device.store });
    await b.refused();
    let release = (): void => {};
    const held = new Promise<void>((r) => (release = r));
    const save = b.disk.backend.save;
    b.disk.backend.save = async (doc, force) => {
      await held;
      return save(doc, force);
    };

    const copying = b.s().collab!.recover!.copy();
    b.s().openBoard('local');
    await until(() => b.s().doc.id === 'local', 5_000, 'the board of this machine to be opened');
    release();
    await copying;
    // Given time to open the copy, it does not.
    await new Promise((r) => setTimeout(r, 300));
    expect(b.s().doc.id).toBe('local');
    expect([...b.disk.box.kept.values()].some(({ doc }) => doc.meta.project === '共有テスト のコピー')).toBe(true);
    expect(device.kept.size).toBe(0);
  });

  it('are not let go by taking out a project left with no board', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    const { port } = server;
    await server.kill();
    await a.offline();
    a.s().deleteBoard(seed.board.id);
    await until(() => a.s().collab?.device === 'saved' && a.s().collab?.pending === 1, 5_000, 'the delete to be kept on this device');
    a.session.dispose();
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);

    const b = await editor({ device: device.store });
    await b.refused();
    expect(b.s().collab?.pending).toBe(1);
    await b.s().collab!.recover!.copy();
    expect(b.s().notice).toMatch(/コピーするボードがありません/);
    expect(b.s().collab?.link).toBe('refused');
    expect(device.kept.size).toBe(1);
  });

  it('taken out on one page, take with them those another page of the device kept and closed', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    const b = await editor({ device: device.store });
    const { port } = server;
    await server.kill();
    await Promise.all([a.offline(), b.offline()]);
    a.drag(seed.shape.id, 300, 40);
    await a.kept();
    let put: Node | undefined;
    b.s().mutate((d) => {
      put = makeNode('rect', 0, 0, allIds(d), 'B の図形');
      return { ...d, nodes: [...d.nodes, put] };
    });
    await until(() => b.s().collab?.device === 'saved' && b.s().collab?.pending === 1, 5_000, 'the shape to be kept on this device');
    b.session.dispose();
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);

    await a.refused();
    await until(() => a.s().collab?.pending === 2, 5_000, 'the other page\'s edit to be taken in');
    await a.s().collab!.recover!.copy();
    await until(() => a.s().collab === null, 5_000, 'the copy to be opened');
    expect(at(a.node(seed.shape.id))).toEqual({ x: 300, y: 40 });
    expect(a.node(put!.id)?.text).toBe('B の図形');
    expect(device.kept.size).toBe(0);
  });

  it('are let go for good when let go while this device is still writing them', async () => {
    const device = memoryDevice();
    let release = (): void => {};
    let gate = Promise.resolve();
    /** Its writes written, then held until released, as a write still committing. */
    const slow: DeviceStore = {
      load: (key) => device.store.load(key),
      change: async (key, edit) => {
        await device.store.change(key, edit);
        await gate;
      },
    };
    const a = await editor({ device: slow });
    const { port } = server;
    await server.kill();
    await a.offline();
    a.drag(seed.shape.id, 300, 40);
    await a.kept();
    gate = new Promise((r) => (release = r));
    a.drag(seed.shape.id, 200, 20);
    administer(data, (store) => store.revokeGrant(store.grantOf(token)!));
    server = await startServer(data, port);
    await a.refused();

    const letGo = a.s().collab!.recover!.rejoin();
    release();
    await letGo;
    expect(device.kept.size).toBe(0);
  });

  it('are not sent once the project is restored, and are let go only when asked, the project opening anew from the server', async () => {
    const device = memoryDevice();
    const { port } = server;
    await movedOffline(device);
    administer(data, (store) => store.deleteProject(seed.id));
    server = await startServer(data, port);
    const b = await editor({ device: device.store });
    await b.refused();
    b.session.dispose();
    administer(data, (store) => store.restoreProject(seed.id));
    const before = onServer();

    const c = await editor({ device: device.store });
    expect(c.s().collab).toMatchObject({ link: 'refused', refusal: 'deleted', pending: 1 });
    c.s().collab!.recover!.rejoin();
    await until(() => c.s().collab?.link === 'online', 10_000, 'the project to be opened from the server');
    expect(c.s().collab?.pending).toBe(0);
    expect(at(c.node(seed.shape.id))).toEqual({ x: 0, y: 0 });
    expect(onServer()).toEqual(before);

    // Kept on this device again: it opens while the server is down.
    await c.kept();
    c.session.dispose();
    const down = server.url;
    await server.kill();
    const d = await editor({ device: device.store, url: down });
    expect(d.s().collab?.project).toBe(seed.id);
  });
});

describe('a device the server turns away with nothing of its own unsent', { timeout: 30_000 }, () => {
  it('leaves the project, and keeps a copy of it again once let in', async () => {
    const device = memoryDevice();
    const told = vi.spyOn(window, 'alert');
    const a = await editor({ device: device.store });
    administer(data, (store) => store.deleteProject(seed.id));
    await until(() => a.s().collab === null, 5_000, 'the delete to be heard');
    expect(told).toHaveBeenCalledWith(expect.stringMatching(/この共有案件は削除されています/));
    a.session.dispose();

    administer(data, (store) => store.restoreProject(seed.id));
    const b = await editor({ device: device.store });
    expect(b.s().collab?.link).toBe('online');
    await b.kept();
    b.session.dispose();
    const down = server.url;
    await server.kill();
    const c = await editor({ device: device.store, url: down });
    expect(c.s().collab?.project).toBe(seed.id);
  });
});

describe('a project last opened with a viewer invite', { timeout: 30_000 }, () => {
  const invite = (role: Role) => administer(data, (store) => store.addGrant(seed.id, role));

  /** Someone who opened the project with a viewer's invite, saw the shape moved to (240, 120), then closed the page as the server went down. */
  async function viewed(device: ReturnType<typeof memoryDevice>, credential: string): Promise<void> {
    const v = await editor({ device: device.store, token: credential });
    const a = await editor();
    a.drag(seed.shape.id, 240, 120);
    await a.stored();
    await until(() => v.node(seed.shape.id)?.x === 240, 5_000, "the editor's move to reach the viewer");
    a.session.dispose();
    v.session.dispose();
    await until(() => device.kept.size === 1, 5_000, 'the project to be kept on this device');
    await server.kill();
  }

  it('opens offline as last seen, only to be looked at, and takes no edit', async () => {
    const device = memoryDevice();
    const viewer = invite('viewer').token;
    await viewed(device, viewer);

    const v = await editor({ device: device.store, token: viewer });
    await v.offline();
    expect(v.s().collab).toMatchObject({ project: seed.id, role: 'viewer', pending: 0 });
    expect(lookingOnly(v.s())).toBe(true);
    expect(v.s().collab?.takes('rect')).toBe(false);
    v.drag(seed.shape.id, 10, 10);
    v.s().removeIds([seed.shape.id]);
    expect(at(v.node(seed.shape.id))).toEqual({ x: 240, y: 120 });
    expect(v.s().collab?.pending).toBe(0);
  });

  it.each<[Role, Role]>([['viewer', 'editor'], ['editor', 'viewer']])('changes on screen from %s to %s once the server says so, and opens offline as that after', async (was, now) => {
    const device = memoryDevice();
    const { port } = server;
    await viewed(device, invite(was).token);
    const credential = invite(now).token;
    const b = await editor({ device: device.store, token: credential });
    await b.offline();
    expect(lookingOnly(b.s())).toBe(was === 'viewer');

    server = await startServer(data, port);
    await until(() => b.s().collab?.link === 'online', 15_000, 'the server to let this device in');
    expect(b.s().collab?.role).toBe(now);
    expect(lookingOnly(b.s())).toBe(now === 'viewer');
    b.drag(seed.shape.id, 300, 40);
    await b.stored();
    expect(onServer().shape).toEqual(now === 'editor' ? { x: 300, y: 40 } : { x: 240, y: 120 });
    await b.kept();
    b.session.dispose();
    await server.kill();
    const c = await editor({ device: device.store, token: credential });
    await c.offline();
    expect(lookingOnly(c.s())).toBe(now === 'viewer');
  });

  it('is left once its invite is found revoked, and does not open offline after', async () => {
    const device = memoryDevice();
    const { port } = server;
    const viewer = invite('viewer');
    await viewed(device, viewer.token);
    const v = await editor({ device: device.store, token: viewer.token });
    administer(data, (store) => store.revokeGrant(viewer.id));
    server = await startServer(data, port);
    await until(() => v.s().collab === null, 15_000, 'the revoke to be heard');
    v.session.dispose();
    await server.kill();

    const back = await editor({ device: device.store, token: viewer.token });
    expect(back.s().collab).toBeNull();
    expect(back.s().doc.id).toBe('local');
  });

  it('keeps on this device the edits an editor makes offline on another page of it', async () => {
    const device = memoryDevice();
    const a = await editor({ device: device.store });
    const v = await editor({ device: device.store, token: invite('viewer').token });
    await server.kill();
    await Promise.all([a.offline(), v.offline()]);
    a.drag(seed.shape.id, 300, 40);
    await a.kept();
    // The viewer's page writes the copy once more as it closes: the edit is not turned away by that.
    v.session.dispose();
    await new Promise((r) => setTimeout(r, 100));
    a.session.dispose();

    const b = await editor({ device: device.store });
    expect(b.s().collab).toMatchObject({ pending: 1, refusal: null });
    expect(lookingOnly(b.s())).toBe(false);
  });

  it('opens from a copy kept without a role only when it was kept as editable', async () => {
    const device = memoryDevice();
    await viewed(device, invite('editor').token);
    const [key, { state, pending }] = [...device.kept][0];
    device.kept.set(key, { state, pending, editable: true });
    const a = await editor({ device: device.store });
    expect(a.s().collab?.project).toBe(seed.id);
    expect(lookingOnly(a.s())).toBe(false);
    a.session.dispose();

    device.kept.set(key, { state, pending, editable: false });
    const b = await editor({ device: device.store });
    expect(b.s().collab).toBeNull();
  });
});

describe('an edit made offline on a board deleted meanwhile', { timeout: 30_000 }, () => {
  it('stays inside that board, which stays deleted for everyone, while the edits on the other boards are stored', async () => {
    const relay = await startRelay(server.url);
    try {
      const a = await editor({ device: memoryDevice().store, url: relay.url });
      const other = await client();
      const second = other.addBoard('配線', 'free')!;
      await until(() => a.s().collab?.boards.length === 2, 5_000, 'the second board to reach the editor');
      a.s().openBoard(second);
      let put: Node | undefined;
      a.s().mutate((d) => {
        put = makeNode('rect', 0, 0, allIds(d), '配線の図形');
        return { ...d, nodes: [...d.nodes, put] };
      });
      await a.stored();

      relay.cut();
      await a.offline();
      a.drag(put!.id, 500, 500);
      a.s().openBoard(seed.board.id);
      a.drag(seed.shape.id, 300, 40);
      other.removeBoard(second);
      await until(() => !other.status().pending, 5_000, 'the delete to be stored');

      relay.reopen();
      await a.stored(15_000);
      expect(a.s().collab?.boards.map((b) => b.id)).toEqual([seed.board.id]);

      await server.kill();
      server = await startServer(data);
      const c = await client();
      expect(c.boards().map((b) => b.id)).toEqual([seed.board.id]);
      expect(at(c.board(seed.board.id)?.nodes.find((n) => n.id === seed.shape.id))).toEqual({ x: 300, y: 40 });
      // Restored, by hand, the board holds what was done on it offline.
      c.restoreBoard(second);
      expect(at(c.board(second)?.nodes.find((n) => n.id === put!.id))).toEqual({ x: 500, y: 500 });
    } finally {
      await relay.close();
    }
  });
});
