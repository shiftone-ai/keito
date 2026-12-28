import { rmSync } from 'node:fs';
import { join as path } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedJoin } from '../src/collab/client';
import { SCHEMA } from '../src/collab/model';
import { pictureAddress, sharedName, sharedSrc } from '../src/collab/pictureRef';
import { type StartAnswer, startAddress } from '../src/collab/startProtocol';
import { makeDevice, makeEdge, makeImage, makeNode, presetOf } from '../src/model/presets';
import { sampleBoards } from '../src/model/sample';
import type { DeviceNode, Doc, ImageNode, Node } from '../src/model/types';
import { assetOf } from '../src/platform/storage';
import { type RunningServer, administer, memoryDevice, seedData, startServer, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

const TITLE = '架空の展示';
const PAST_AUTOSAVE_MS = 1_500;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><text y="15">配置図</text></svg>';
const PICTURE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG)}`;

let data: string;
let server: RunningServer;
let said: string[];
const sessions: Session[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  said = [];
  Object.assign(window, { alert: (text: string) => void said.push(text) });
  ({ data } = seedData());
  server = await startServer(data);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function restart(): Promise<void> {
  await server.kill();
  server = await startServer(data, server.port);
}

/** A place prepared for a project, and an invite to it. */
function prepared(role: 'editor' | 'viewer' = 'editor'): SharedJoin {
  return administer(data, (store) => {
    const project = store.prepareProject();
    return { server: server.url, project, token: store.addGrant(project, role).token };
  });
}
const waits = (join: SharedJoin): boolean => administer(data, (store) => store.isWaiting(join.project));

/** A project of one machine with a board of every kind: the sample's three, and a free one with a picture, a line, an order of its lists, two devices of one name that are not one device, and a copy of a device shared with the system diagram. */
function project(): Doc[] {
  const boards = sampleBoards().map((b, i): Doc => ({ ...b, id: `board-${i}`, meta: { ...b.meta, project: TITLE } }));
  const taken = new Set<string>();
  const sticky = makeNode('sticky', 0, 0, taken, '上の\n付箋');
  const shape = makeNode('rect', 300, 0, taken, '下の図形');
  const picture = makeImage(taken, { src: PICTURE, w: 40, h: 20, name: '配置図' }, 0, 300);
  const [one, two] = [600, 900].map((x) => ({ ...makeDevice(presetOf('pc')!, x, 0, taken), text: '同じ名前のPC' }));
  const copy: Node = { ...boards[0].nodes.find((n) => n.type === 'device' && n.shared)!, id: 'copy', x: 1200, y: 0 };
  const free: Doc = {
    ...blank('board-free'),
    kind: 'free',
    meta: { title: '配置', project: TITLE },
    nodes: [shape, picture, two, one, copy, sticky],
    edges: [{ ...makeEdge(taken, { node: sticky.id }, { node: shape.id }, 'video'), label: '投影' }],
    listOrder: { gear: [two.id, one.id] },
    labelSize: 16,
  };
  return [...boards, free];
}

async function page(boards: Doc[] = [{ ...blank('elsewhere'), meta: { title: 'ローカル', project: '' } }]) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession({ device: memoryDevice().store, pictures: null });
  sessions.push(session);
  const disk = versionedDisk(boards);
  await session.boot(disk.backend);
  const s = () => session.useStore.getState();
  const open = async (id: string) => {
    s().openLocalBoard(id);
    await until(() => !s().collab && s().doc.id === id, 5_000, `${id} to be opened`);
  };
  /** The project's boards as this page has them, by id. */
  const shared = () => new Map([s().doc, ...s().others].map((d) => [d.id, d]));
  const stored = () => until(() => s().saving === 'saved' && s().collab?.pending === 0, 5_000, 'the edits to be stored');
  return { session, s, open, shared, stored, disk: disk.box };
}

const post = async (join: SharedJoin, boards: Doc[], title = TITLE): Promise<StartAnswer> => {
  const res = await fetch(startAddress(join.server, join.project), { method: 'POST', headers: { Authorization: `Bearer ${join.token}` }, body: JSON.stringify({ schema: SCHEMA, title, boards }) });
  return (await res.json()) as StartAnswer;
};
const onlyText = (id: string, text: string): Doc => ({ ...blank(id), meta: { title: id, project: TITLE }, nodes: [makeNode('rect', 0, 0, new Set(), text)] });
const drawn = ({ sharedAt: _, src: __, ...rest }: Node & { sharedAt?: number; src?: string }): object => JSON.parse(JSON.stringify(rest));
const textOf = (doc: Doc | undefined): string[] => (doc?.nodes ?? []).map((n) => n.text);

describe('sharing a project of this machine', () => {
  it('brings boards of every kind over under the ids they have, with their pictures, and leaves those here as they were', async () => {
    const boards = project();
    const before = structuredClone(boards);
    const a = await page(boards);
    await a.open('board-free');
    const versions = () => [...a.disk.kept.values()].map((k) => k.serial);
    const was = versions();
    const join = prepared();
    expect(await a.session.shareProject(join)).toBe(true);
    expect(said).toEqual([]);

    const b = await page();
    expect(await b.session.openCollab(join)).toBe(true);
    expect(b.s().doc.meta.project).toBe(TITLE);
    const now = b.shared();
    expect([...now.keys()].sort()).toEqual(boards.map((x) => x.id).sort());
    for (const board of before) {
      const there = now.get(board.id)!;
      expect(there.kind).toBe(board.kind);
      expect(there.meta.title).toBe(board.meta.title);
      expect(there.nodes.map(drawn)).toEqual(board.nodes.map(drawn));
      expect(there.edges).toEqual(board.edges);
      expect(there.signals).toEqual(board.signals);
      expect(there.labelSize).toBe(board.labelSize);
    }
    expect(now.get('board-free')!.listOrder).toEqual(before.at(-1)!.listOrder);
    const picture = now.get('board-free')!.nodes.find((n): n is ImageNode => n.type === 'image')!;
    const kept = await fetch(pictureAddress(join.server, join.project, sharedName(picture.src)!), { headers: { Authorization: `Bearer ${join.token}` } });
    expect(await kept.text()).toBe(SVG);

    expect([...a.disk.kept.values()].map((k) => k.doc)).toEqual(before);
    expect(versions()).toEqual(was);
  });

  it('makes one device of the copies of a shared one, and never of two devices with one name', async () => {
    const boards = project();
    const join = prepared();
    const a = await page(boards);
    await a.open('board-0');
    expect(await a.session.shareProject(join)).toBe(true);
    const devices = () => [...a.shared().values()].flatMap((d) => d.nodes.filter((n): n is DeviceNode => n.type === 'device'));
    a.s().openBoard('board-free');
    a.s().updateNode('copy', { text: '改名したPC' } as Partial<Node>);
    await a.stored();
    expect(devices().filter((d) => d.text === '改名したPC')).toHaveLength(2);

    const [one, two] = a.s().doc.nodes.filter((n) => n.text === '同じ名前のPC');
    a.s().updateNode(one.id, { text: '片方だけ' } as Partial<Node>);
    await a.stored();
    expect(a.s().doc.nodes.find((n) => n.id === two.id)!.text).toBe('同じ名前のPC');
  });

  it('keeps the boards here and the shared ones of the same ids apart, whichever is edited', async () => {
    const boards = project();
    const join = prepared();
    const a = await page(boards);
    await a.open('board-0');
    expect(await a.session.shareProject(join)).toBe(true);
    const before = structuredClone([...a.disk.kept.values()]);
    const device = a.s().doc.nodes.find((n) => n.type === 'device' && n.shared)!;
    a.s().updateNode(device.id, { text: '共有側の名前' } as Partial<Node>);
    await a.stored();

    const writtenElsewhere = { ...a.disk.kept.get('board-free')!.doc, nodes: [] };
    a.disk.kept.set('board-free', { doc: writtenElsewhere, serial: 9 });
    a.disk.notify({ id: 'board-free', serial: 9 });
    a.disk.notify({ id: 'board-0', serial: 9 });
    await a.open('board-0');
    expect(a.s().doc.nodes.find((n) => n.id === device.id)!.text).toBe(device.text);
    await new Promise((r) => setTimeout(r, PAST_AUTOSAVE_MS));
    expect([...a.disk.kept.values()]).toEqual(before.map((k) => (k.doc.id === 'board-free' ? { doc: writtenElsewhere, serial: 9 } : k)));

    a.s().updateNode(device.id, { text: '手元の名前' } as Partial<Node>);
    await until(() => textOf(a.disk.kept.get('board-0')!.doc).includes('手元の名前'), 5_000, 'the board here to be saved');
    const b = await page();
    await b.session.openCollab(join);
    expect(textOf(b.shared().get('board-0'))).toContain('共有側の名前');
    expect(textOf(b.shared().get('board-0'))).not.toContain('手元の名前');
    expect(b.shared().get('board-free')!.nodes).toHaveLength(6);
  });

  it('says so and shares nothing when a picture cannot be read or the server is gone; the project starts once asked again', async () => {
    const boards = project();
    const join = prepared();
    const a = await page(boards);
    await a.open('board-free');
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new TypeError('fetch failed');
      return real(input, init);
    });
    expect(await a.session.shareProject(join)).toBe(false);
    expect(said.at(-1)).toContain('元の案件は変わっていません');
    expect(waits(join)).toBe(true);
    expect(a.s().collab).toBeNull();
    a.s().updateNode(a.s().doc.nodes[0].id, { text: '失敗のあとの編集' } as Partial<Node>);
    await until(() => textOf(a.disk.kept.get('board-free')!.doc).includes('失敗のあとの編集'), 5_000, 'the board here to be saved');

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const answered = await real(input, init);
      if (init?.method === 'POST') throw new TypeError('answer lost');
      return answered;
    });
    expect(await a.session.shareProject(join)).toBe(false);
    expect(said.at(-1)).toContain('確認できません');
    expect(waits(join)).toBe(false);

    vi.stubGlobal('fetch', real);
    expect(await a.session.shareProject(join)).toBe(true);
    expect(textOf(a.shared().get('board-free')).filter((t) => t === '失敗のあとの編集')).toHaveLength(1);
  });

  it('says so and shares nothing when the board on screen can no longer be read', async () => {
    const boards = project();
    const join = prepared();
    const a = await page(boards);
    await a.open('board-free');
    a.disk.kept.delete('board-free');
    expect(await a.session.shareProject(join)).toBe(false);
    expect(said.at(-1)).toContain('ボード「配置」を読み込めません');
    expect(waits(join)).toBe(true);
  });

  it('starts nothing and stays on screen when it is called off, or another board opened, while the pictures are sent', async () => {
    const real = globalThis.fetch;
    const elsewhere = { ...blank('elsewhere'), meta: { title: '別のボード', project: '別の案件' } };
    for (const leave of ['close', 'move']) {
      vi.stubGlobal('fetch', real);
      const join = prepared();
      const a = await page([...project(), elsewhere]);
      await a.open('board-free');
      const closed = new AbortController();
      const sent: string[] = [];
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        sent.push(init?.method ?? 'GET');
        const answered = await real(input, init);
        if (init?.method === 'PUT') await (leave === 'close' ? closed.abort() : a.open('elsewhere'));
        return answered;
      });
      expect(await a.session.shareProject(join, closed.signal)).toBe(false);
      expect(sent).toContain('PUT');
      expect(sent).not.toContain('POST');
      expect(waits(join)).toBe(true);
      expect(a.s().collab).toBeNull();
      expect(a.s().doc.id).toBe(leave === 'close' ? 'board-free' : 'elsewhere');
      expect(said).toEqual([]);
    }
  });

  it('tells that the project started, without opening it, when it is called off once the server was asked', async () => {
    const join = prepared();
    const a = await page(project());
    await a.open('board-0');
    const closed = new AbortController();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const answered = await real(input, init);
      if (init?.method === 'POST') closed.abort();
      return answered;
    });
    expect(await a.session.shareProject(join, closed.signal)).toBe(false);
    expect(waits(join)).toBe(false);
    expect(a.s().collab).toBeNull();
    expect(said).toEqual([expect.stringContaining('共有は始まっています')]);
  });

  it('tells that the project started, staying on screen, when it is called off or another board opened while the project is being joined', async () => {
    const real = globalThis.fetch;
    const elsewhere = { ...blank('elsewhere'), meta: { title: '別のボード', project: '別の案件' } };
    for (const leave of ['close', 'move']) {
      vi.stubGlobal('fetch', real);
      said.length = 0;
      const join = prepared();
      const a = await page([...project(), elsewhere]);
      await a.open('board-0');
      const closed = new AbortController();
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const answered = await real(input, init);
        if (init?.method !== 'POST') return answered;
        const answer: unknown = await answered.json();
        return { ok: true, status: 200, json: async () => (setTimeout(() => void (leave === 'close' ? closed.abort() : a.open('elsewhere'))), answer) };
      });
      expect(await a.session.shareProject(join, closed.signal)).toBe(false);
      expect(waits(join)).toBe(false);
      expect(a.s().collab).toBeNull();
      expect(said).toEqual([expect.stringContaining('共有は始まっています')]);
    }
  });

  it('tells of a server that cannot start projects and of a refusal it does not know, apart from an answer that never came', async () => {
    const join = prepared();
    const a = await page(project());
    await a.open('board-0');
    const real = globalThis.fetch;
    const answeringStart = (answer: () => Promise<Response>) => vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => (init?.method === 'POST' ? answer() : real(input, init)));
    const toldOf = async (answer: () => Promise<Response>) => {
      answeringStart(answer);
      expect(await a.session.shareProject(join)).toBe(false);
      return said.at(-1)!.split('\n\n')[0];
    };
    expect(await toldOf(() => real(`${server.url.replace(/^ws/, 'http')}/an-earlier-version`, { method: 'POST' }))).toContain('サーバーの更新');
    for (const status of [413, 502]) expect(await toldOf(async () => new Response('<h1>nginx</h1>', { status }))).toContain('確認できません');
    for (const reason of ['method', 'added-later']) expect(await toldOf(async () => Response.json({ ok: false, reason }))).not.toBe('');
  });

  it('holds each thing once for two who join at once and edit it together, and for one who joins after a restart', async () => {
    const boards = project();
    const join = prepared();
    const a = await page(boards);
    await a.open('board-free');
    expect(await a.session.shareProject(join)).toBe(true);
    const [b, c] = await Promise.all([page(), page()]);
    expect(await Promise.all([b, c].map((p) => p.session.openCollab(join)))).toEqual([true, true]);
    for (const p of [b, c]) p.s().openBoard('board-free');
    const [shape] = boards.at(-1)!.nodes;
    const type = (p: typeof b, at: number, text: string) => {
      const typing = p.s().typeInto({ id: shape.id, field: 'text' }, false)!;
      typing.edit([...(at ? [{ retain: at }] : []), { insert: text }]);
      typing.end(true);
    };
    type(b, 0, 'B');
    type(c, shape.text.length, 'C');
    c.s().updateNode(shape.id, { x: 480 } as Partial<Node>);
    const typed = `B${shape.text}C`;
    await Promise.all([b.stored(), c.stored()]);
    const seen = (p: typeof b) => p.s().doc.nodes.find((n) => n.id === shape.id)!;
    await until(() => [b, c].every((p) => seen(p).text === typed && seen(p).x === 480), 5_000, 'both edits to reach both');

    await restart();
    const d = await page();
    expect(await d.session.openCollab(join)).toBe(true);
    for (const board of boards) {
      const wanted = board.nodes.map((n) => drawn(n.id === shape.id && board.id === 'board-free' ? { ...n, text: typed, x: 480 } : n));
      expect(d.shared().get(board.id)!.nodes.map(drawn)).toEqual(wanted);
    }
  });

  it('shares an empty board, joined at once by two and again after a restart as the one empty board, which both then edit', async () => {
    const join = prepared();
    const a = await page([{ ...blank('board-empty'), meta: { title: '空のボード', project: TITLE } }]);
    expect(await a.session.shareProject(join)).toBe(true);
    const [b, c] = await Promise.all([page(), page()]);
    expect(await Promise.all([b, c].map((p) => p.session.openCollab(join)))).toEqual([true, true]);
    for (const p of [b, c]) {
      expect(p.s().collab!.boards.map((x) => x.id)).toEqual(['board-empty']);
      expect(p.s().doc.nodes).toEqual([]);
    }
    b.s().mutate((d) => ({ ...d, nodes: [...d.nodes, makeNode('rect', 0, 0, new Set(), 'Bの図形')] }));
    await until(() => textOf(c.s().doc).includes('Bの図形'), 5_000, 'the edit of one to reach the other');
    c.s().updateNode(c.s().doc.nodes[0].id, { x: 480 } as Partial<Node>);
    await until(() => b.s().doc.nodes[0].x === 480, 5_000, 'the edit of the other to come back');
    await Promise.all([b.stored(), c.stored()]);

    await restart();
    const d = await page();
    expect(await d.session.openCollab(join)).toBe(true);
    expect(d.s().collab!.boards).toHaveLength(1);
    expect(textOf(d.s().doc)).toEqual(['Bの図形']);
  });
});

describe('the start of a prepared project on the server', () => {
  it('is made once of starts sent together, sent again, and sent again after a restart', async () => {
    const join = prepared();
    const sent = [onlyText('board-a', '一度だけ')];
    expect(await Promise.all([1, 2, 3, 4].map(() => post(join, sent)))).toEqual(Array(4).fill({ ok: true }));
    await restart();
    expect(await post(join, sent)).toEqual({ ok: true });
    expect(await post(join, [])).toEqual({ ok: false, reason: 'started' });
    const a = await page();
    await a.session.openCollab(join);
    expect(textOf(a.s().doc)).toEqual(['一度だけ']);
    const db = new DatabaseSync(path(data, 'keito-collab.sqlite'), { readOnly: true });
    expect({ ...db.prepare("SELECT schema, initialized_at <> '' AS initialized FROM projects WHERE id = ?").get(join.project) }).toEqual({ schema: SCHEMA, initialized: 1 });
    db.close();
  });

  it('takes one of two different starts sent together, whole', async () => {
    const join = prepared();
    const answers = await Promise.all([post(join, [onlyText('board-a', 'Aの案件')]), post(join, [onlyText('board-b', 'Bの案件')])]);
    expect(answers.filter((x) => x.ok)).toHaveLength(1);
    expect(answers).toContainEqual({ ok: false, reason: 'started' });
    const a = await page();
    await a.session.openCollab(join);
    expect(a.s().collab!.boards.map((b) => b.id)).toEqual([answers[0].ok ? 'board-a' : 'board-b']);
  });

  it('makes a project of its own of each, of the same title and board ids too', async () => {
    const [one, two] = [prepared(), prepared()];
    expect(await post(one, [onlyText('board-a', '一つ目')])).toEqual({ ok: true });
    expect(await post(two, [onlyText('board-a', '二つ目')])).toEqual({ ok: true });
    const a = await page();
    await a.session.openCollab(one);
    expect(textOf(a.s().doc)).toEqual(['一つ目']);
    await a.session.openCollab(two);
    expect(textOf(a.s().doc)).toEqual(['二つ目']);
  });

  it('is an empty project, not one that waits, when it has no boards', async () => {
    const join = prepared();
    const a = await page();
    expect(await a.session.openCollab(join)).toBe(false);
    expect(said).toHaveLength(1);
    expect(await post(join, [])).toEqual({ ok: true });
    expect(await post(join, [onlyText('board-a', 'あとから')])).toEqual({ ok: false, reason: 'started' });
    expect(await a.session.openCollab(join)).toBe(true);
    expect(a.s().collab!.boards).toEqual([]);
  });

  it('writes nothing of a start that fails while it is stored, and takes it once it can be', async () => {
    const join = prepared();
    const sent = [onlyText('board-a', '一度だけ')];
    const db = new DatabaseSync(path(data, 'keito-collab.sqlite'));
    db.exec("CREATE TRIGGER full BEFORE INSERT ON ops BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(await post(join, sent)).toEqual({ ok: false, reason: 'failed' });
    expect(waits(join)).toBe(true);
    db.exec('DROP TRIGGER full');
    db.close();
    await restart();
    expect(waits(join)).toBe(true);
    expect(await post(join, sent)).toEqual({ ok: true });
  });

  it('is refused, the project going on waiting, to a viewer, without a picture, and for software running on another device on each board', async () => {
    const viewer = prepared('viewer');
    expect(await post(viewer, [onlyText('board-a', '図形')])).toEqual({ ok: false, reason: 'read-only' });
    expect(waits(viewer)).toBe(true);

    const join = prepared();
    const { name } = (await assetOf(PICTURE))!;
    const picture = { ...onlyText('board-a', ''), nodes: [makeImage(new Set(), { src: sharedSrc(name), w: 40, h: 20, name: '図' }, 0, 0)] };
    expect(await post(join, [picture])).toEqual({ ok: false, reason: 'pictures' });

    const on = (id: string, host: string): Doc => {
      const pc = (key: string): DeviceNode => ({ ...makeDevice(presetOf('pc')!, 0, 0, new Set()), id: key, shared: `sh_${key}` });
      return { ...onlyText(id, ''), nodes: [pc('pc1'), pc('pc2'), { ...pc('app'), text: '再生アプリ', runsOn: `sh_${host}` }] };
    };
    expect(await post(join, [on('board-a', 'pc1'), on('board-b', 'pc2')])).toEqual({ ok: false, reason: 'hosts-differ', at: '再生アプリ（board-a・board-b）' });
    expect(waits(join)).toBe(true);
    expect(await post(join, [on('board-a', 'pc1'), on('board-b', 'removed')])).toEqual({ ok: true });
  });
});
