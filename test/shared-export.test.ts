import { rmSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSeed } from '../src/collab/model';
import { workbook } from '../src/export/xlsx';
import { toYaml } from '../src/model/dsl';
import { allIds } from '../src/model/ids';
import { kindOf } from '../src/model/kinds';
import { legendHeight } from '../src/model/legend';
import { TABLES, moveRow } from '../src/model/lists';
import { makeDevice, makeEdge, makeLegend, presetOf } from '../src/model/presets';
import { catalog } from '../src/model/shared';
import type { DeviceNode, Doc, LegendNode } from '../src/model/types';
import { type RunningServer, seedData, startServer, storedEdits, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

let data: string;
let seed: ProjectSeed;
let token: string;
let server: RunningServer;
const sessions: Session[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData('system'));
  server = await startServer(data);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function editor() {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession();
  sessions.push(session);
  const disk = versionedDisk([{ ...blank('local'), meta: { title: 'ローカル', project: '' } }]);
  await session.boot(disk.backend);
  await session.openCollab({ server: server.url, project: seed.id, token });
  const s = () => session.useStore.getState();
  const boards = (): Doc[] => [s().doc, ...s().others].sort((x, y) => (x.id < y.id ? -1 : 1));
  const add = (key: string, x = 0, particulars: Partial<DeviceNode> = {}): DeviceNode => {
    const made = { ...makeDevice(presetOf(key)!, x, 0, allIds(s().doc)), ...particulars };
    s().mutate((d) => ({ ...d, nodes: [...d.nodes, made] }));
    return made;
  };
  const wire = (from: DeviceNode, to: DeviceNode): string => {
    const [out, into] = [from.ports.find((p) => p.side === 'right')!, to.ports.find((p) => p.side === 'left')!];
    const made = makeEdge(allIds(s().doc), { node: from.id, port: out.id }, { node: to.id, port: into.id }, out.signal);
    s().mutate((d) => ({ ...d, edges: [...d.edges, made] }));
    return made.id;
  };
  const addBoard = (title: string, kind: 'system' | 'software'): string => {
    s().collab!.manage.add(title, kind);
    return s().doc.id;
  };
  const entry = (on: string, id: string) => catalog(boards()).find((e) => e.board === on && e.node.id === id)!;
  const stored = () => until(() => s().saving === 'saved' && s().collab?.pending === 0, 5_000, 'the edits to be stored');
  return { session, s, disk, boards, add, wire, addBoard, entry, stored };
}
type Editor = Awaited<ReturnType<typeof editor>>;

const tablesOf = (doc: Doc) => kindOf(doc).lists.map((k) => TABLES[k].make(doc));

async function venue() {
  const a = await editor();
  const b = await editor();
  const pc = a.add('pc', 0, { text: 'メインPC', ip: '10.0.0.1', host: 'main' });
  const display = a.add('display', 400);
  const spare = a.add('pc', 800, { text: '予備PC' });
  const line = a.wire(pc, display);
  const list = TABLES.equipment.make(a.s().doc);
  a.s().setDoc(moveRow(a.s().doc, list, list.refs.findIndex((ids) => ids.includes(spare.id)), 0));
  const software = a.addBoard('ソフト', 'software');
  const app = a.add('swblank');
  a.s().runOn(app.id, a.entry(seed.board.id, pc.id));
  a.s().openBoard(seed.board.id);
  await a.stored();
  await until(() => JSON.stringify(b.boards()) === JSON.stringify(a.boards()), 5_000, 'both editors to show the same');
  return { a, b, pc, display, spare, line, software, app };
}

async function open(e: Editor, name: string, text: string): Promise<Doc> {
  const { boardOfFile } = await import('../src/model/boardFile');
  const before = e.s().doc;
  e.s().newBoard(boardOfFile(name, text));
  await until(() => e.s().doc !== before && !e.s().collab && e.s().saving === 'saved', 5_000, 'the file to be opened');
  return e.s().doc;
}

describe('the lists and exports of a shared project', () => {
  it('lists the same on every screen: shared devices and hosts as they are now, the rows in the order put by hand, no line whose end was taken off', async () => {
    const { a, b, pc, display, software, app } = await venue();
    b.s().updateNode(pc.id, { text: '本番PC', ip: '10.0.0.9' });
    b.s().removeIds([display.id]);
    await until(() => !a.s().doc.nodes.some((n) => n.id === display.id) && a.entry(software, app.id).node.ip === '10.0.0.9', 5_000, 'the changes to reach the other editor');

    expect(a.boards().map(tablesOf)).toEqual(b.boards().map(tablesOf));
    expect(TABLES.equipment.make(a.s().doc).rows.map((r) => r[3])).toEqual(['予備PC', '本番PC', '合計']);
    expect(TABLES.cables.make(a.s().doc).refs.flat()).toEqual([]);
    expect(TABLES.network.make(a.boards().find((d) => d.id === software)!).rows[0]).toEqual(expect.arrayContaining(['main', '10.0.0.9']));
  });

  it('writes a workbook of the state it was started on while another goes on editing', async () => {
    const { a, b, pc, spare } = await venue();
    const start = a.s().doc;
    const rows = TABLES.equipment.make(start).rows;
    const writing = workbook(start);
    b.s().updateNode(pc.id, { text: '別のPC' });
    b.s().removeIds([spare.id]);
    await until(() => !a.s().doc.nodes.some((n) => n.id === spare.id), 5_000, 'the edits of the other');

    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await (await writing).arrayBuffer());
    const names = book.getWorksheet('機材リスト')!.getSheetValues().flatMap((r) => (Array.isArray(r) ? r : [])).filter((v) => rows.some((row) => row.includes(String(v))));
    expect(names).toEqual(expect.arrayContaining(['メインPC', '予備PC']));
    expect(names).not.toContain('別のPC');
  });

  it('has a legend of a board not on screen as tall as its rows there', async () => {
    const a = await editor();
    const board = a.addBoard('裏', 'system');
    const legend = makeLegend(allIds(a.s().doc), 600, 0) as LegendNode;
    a.s().mutate((d) => ({ ...d, nodes: [...d.nodes, legend] }));
    a.wire(a.add('pc', 0, { color: 'blue' }), a.add('display', 400, { color: 'red' }));
    a.s().openBoard(seed.board.id);

    const other = a.s().others.find((d) => d.id === board)!;
    const shown = other.nodes.find((n) => n.id === legend.id) as LegendNode;
    expect(shown.h).toBe(legendHeight(other, shown));
  });

  it.each(['yaml', 'keito.json'])('opens a board exported as .%s as a board of this machine with the same lists, the shared one left as it is', async (kind) => {
    const { a, b, software, pc } = await venue();
    const exported = a.boards();
    const edits = storedEdits(data, seed.id);
    for (const doc of exported) {
      const opened = await open(a, `${doc.meta.title}.${kind}`, kind === 'yaml' ? toYaml(doc) : JSON.stringify(doc));
      expect(opened.id).not.toBe(doc.id);
      expect(opened.meta).toEqual(doc.meta);
      expect(tablesOf(opened)).toEqual(tablesOf(doc));
      expect(a.disk.box.kept.get(opened.id)?.doc.nodes).toEqual(opened.nodes);
      a.s().updateNode(opened.nodes.find((n) => n.type === 'device')!.id, { text: '手元で変更' });
      await a.session.openCollab({ server: server.url, project: seed.id, token });
      a.s().openBoard(doc.id);
      expect(a.s().collab?.project).toBe(seed.id);
    }
    expect(storedEdits(data, seed.id)).toBe(edits);
    expect(b.boards()).toEqual(exported);
    expect(b.entry(software, b.boards().find((d) => d.id === software)!.nodes.find((n) => n.type === 'device')!.id).node.runsOn).toBe(b.entry(seed.board.id, pc.id).node.shared);
  });
});
