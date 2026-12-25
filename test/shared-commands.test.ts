import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { type IncomingMessage, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shared } from '../cli/shared';
import type { ProjectSeed } from '../src/collab/model';
import { allIds } from '../src/model/ids';
import { cableTable, networkTable } from '../src/model/lists';
import { makeDevice, presetOf } from '../src/model/presets';
import type { DeviceNode, Doc } from '../src/model/types';
import { type RunningServer, administer, seedData, startServer, storedEdits, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

let data: string;
let seed: ProjectSeed;
let token: string;
let server: RunningServer;
let output: string[];
const sessions: Session[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData('system'));
  output = [];
  server = await startServer(data, 0, output);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function restart(): Promise<void> {
  await server.kill();
  server = await startServer(data, 0, output);
}

async function editor() {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession();
  sessions.push(session);
  await session.boot(versionedDisk([{ ...blank('local'), meta: { title: 'ローカル', project: '' } }]).backend);
  await session.openCollab({ server: server.url, project: seed.id, token });
  const s = () => session.useStore.getState();
  const device = (id: string) => s().doc.nodes.find((n) => n.id === id) as DeviceNode | undefined;
  const add = (key: string): DeviceNode => {
    const made = makeDevice(presetOf(key)!, 300, 0, allIds(s().doc));
    s().mutate((d) => ({ ...d, nodes: [...d.nodes, made] }));
    return made;
  };
  const stored = () => until(() => s().saving === 'saved' && s().collab?.pending === 0, 5_000, 'the edits to be stored');
  return { s, device, add, stored };
}

interface Result {
  code: number | null;
  out: string;
  answer: { ok: boolean; reason?: string; at?: string; op?: string; added?: string; boards?: Doc[]; title?: string; role?: string };
}

const link = (secret = token, project = seed.id, at = server.url): string => `http://localhost:5183/#/s/${project}?${new URLSearchParams({ server: at, token: secret })}`;

async function keito(args: string[], { input = '', given = link() } = {}): Promise<Result> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'cli/keito.ts', 'shared', ...args], { env: { ...process.env, KEITO_SHARED_LINK: given } });
  child.stdin.end(input);
  const [out, err, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'exit') as Promise<[number | null]>]);
  return { code, out: out + err, answer: JSON.parse(out) };
}
const edit = (command: object, { op, given }: { op?: string; given?: string } = {}): Promise<Result> => keito(['edit', ...(op ? ['--op', op] : [])], { input: JSON.stringify({ board: seed.board.id, ...command }), given });

async function saved(command: object): Promise<string> {
  const { code, answer } = await edit(command);
  expect(answer).toMatchObject({ ok: true });
  expect(code).toBe(0);
  return answer.added ?? '';
}

async function boards(): Promise<Doc[]> {
  const { answer } = await keito(['show']);
  return answer.boards!;
}
const boardNow = async (id = seed.board.id): Promise<Doc> => (await boards()).find((b) => b.id === id)!;
const deviceIn = (doc: Doc, id: string): DeviceNode | undefined => doc.nodes.find((n) => n.id === id) as DeviceNode | undefined;

const PC = { text: 'メインPC', ports: [{ name: 'HDMI', side: 'right', signal: 'video' }] };
const MONITOR = { text: 'モニター', ports: [{ name: 'IN', side: 'left', signal: 'video' }] };

describe('the command line on a shared project', () => {
  it('edits devices, ports and lines beside an editor on screen: other items changed at once are all kept, on the board and in its tables, outside the undo of the editor, through a killed server', async () => {
    const a = await editor();
    const pc = a.add('pc');
    await a.stored();

    a.s().updateNode(pc.id, { x: 640, y: 320 });
    const change = edit({ type: 'changeDevice', device: pc.id, set: { text: '本番PC', ip: '10.0.0.5' } });
    a.s().updateNode(pc.id, { color: 'blue' });
    expect((await change).code).toBe(0);
    const monitor = await saved({ type: 'addDevice', device: MONITOR });
    const port = await saved({ type: 'addPort', device: pc.id, port: { name: 'SDI', side: 'right', signal: 'video' } });
    const line = await saved({ type: 'addLine', line: { from: { node: pc.id, port }, to: { node: monitor, port: 'p1' }, length: 5 } });
    await saved({ type: 'changePort', device: pc.id, port, set: { name: 'SDI 1' } });
    await saved({ type: 'changeLine', line, set: { cableId: 'SDI-90', note: '予備' } });
    await until(() => a.s().doc.edges.some((e) => e.cableId === 'SDI-90'), 5_000, 'the line to reach the editor');

    expect(a.device(pc.id)).toMatchObject({ text: '本番PC', ip: '10.0.0.5', x: 640, y: 320, color: 'blue' });
    expect(networkTable(a.s().doc).rows.flat()).toEqual(expect.arrayContaining(['本番PC', '10.0.0.5']));
    expect(cableTable(a.s().doc).rows.flat()).toEqual(expect.arrayContaining(['SDI-90', '予備']));

    a.s().undo();
    expect(a.device(pc.id)?.color).not.toBe('blue');
    expect(a.device(pc.id)).toMatchObject({ text: '本番PC', ip: '10.0.0.5' });
    expect(a.device(monitor)).toBeDefined();
    await a.stored();

    await restart();
    const now = await boardNow();
    expect(deviceIn(now, pc.id)).toMatchObject({ text: '本番PC', ip: '10.0.0.5', x: 640, y: 320 });
    expect(now.edges).toEqual([expect.objectContaining({ id: line, from: { node: pc.id, port }, cableId: 'SDI-90', length: 5, note: '予備' })]);

    await saved({ type: 'removePort', device: pc.id, port });
    expect((await boardNow()).edges).toEqual([]);
    await saved({ type: 'removeDevice', device: monitor });
    expect(deviceIn(await boardNow(), monitor)).toBeUndefined();
  });

  it('links, renames, unlinks and deletes a device shared by boards, and has software run on it', async () => {
    const a = await editor();
    a.s().collab!.manage.add('裏', 'system');
    const back = a.s().doc.id;
    a.s().collab!.manage.add('構成', 'software');
    const software = a.s().doc.id;
    await a.stored();
    const front = await saved({ type: 'addDevice', device: { ...PC, ip: '10.0.0.1' } });
    const twin = await saved({ type: 'addDevice', board: back, device: { text: '仮' } });
    const app = await saved({ type: 'addDevice', board: software, device: { text: 'アプリ' } });

    await saved({ type: 'linkDevice', board: back, device: twin, to: { board: seed.board.id, device: front } });
    await saved({ type: 'runOn', board: software, device: app, host: { board: seed.board.id, device: front } });
    await saved({ type: 'changeDevice', board: back, device: twin, set: { text: '本番PC', ip: '10.0.0.2' } });
    expect(deviceIn(await boardNow(), front)).toMatchObject({ text: '本番PC', ip: '10.0.0.2' });
    expect(deviceIn(await boardNow(software), app)).toMatchObject({ host: '本番PC', ip: '10.0.0.2' });
    expect((await edit({ type: 'changeDevice', board: software, device: app, set: { ip: '10.0.0.9' } })).answer).toMatchObject({ reason: 'invalid', at: 'command.set.ip' });

    await saved({ type: 'unlinkDevice', board: back, device: twin });
    await saved({ type: 'deleteSharedDevice', device: front });
    expect(deviceIn(await boardNow(), front)).toBeUndefined();
    expect(deviceIn(await boardNow(back), twin)).toMatchObject({ text: '本番PC', ip: '10.0.0.2' });
  });

  it('applies a command once however often it is sent under its op id, and refuses another under that id, after a restart too', async () => {
    const add = { type: 'addDevice', device: { ...PC, note: '確認' } };
    const first = await edit(add, { op: 'add-1' });
    const again = await edit({ device: add.device, type: 'addDevice' }, { op: 'add-1' });
    expect(again.answer).toEqual(first.answer);
    const device = first.answer.added!;
    const append = { type: 'changeDevice', device, set: { note: { append: '済み' } } };
    expect((await edit(append, { op: 'note-1' })).code).toBe(0);

    await restart();
    expect((await edit(append, { op: 'note-1' })).code).toBe(0);
    const other = await edit({ type: 'removeDevice', device }, { op: 'note-1' });
    expect(other).toMatchObject({ code: 1, answer: { ok: false, reason: 'mismatch', op: 'note-1' } });
    const doc = await boardNow();
    expect(doc.nodes.filter((n) => n.type === 'device')).toEqual([expect.objectContaining({ id: device, note: '確認済み' })]);
  });

  it('is not told of success when the server dies once the command is stored and before it answers; sent again, the command is applied once', async () => {
    const device = await saved({ type: 'addDevice', device: { ...PC, note: '確認' } });
    const lossy = createServer(async (request: IncomingMessage, response) => {
      await fetch(server.url.replace('ws:', 'http:') + request.url, { method: 'POST', headers: { Authorization: request.headers.authorization! }, body: await text(request) });
      await server.kill();
      response.destroy();
    }).listen(0, '127.0.0.1');
    await once(lossy, 'listening');
    const append = { type: 'changeDevice', device, set: { note: { append: '済み' } } };
    try {
      const lost = await edit(append, { op: 'note-1', given: link(token, seed.id, `ws://127.0.0.1:${(lossy.address() as AddressInfo).port}`) });
      expect(lost).toMatchObject({ code: 1, answer: { ok: false, reason: 'no-answer', op: 'note-1' } });
    } finally {
      lossy.close();
    }
    expect(storedEdits(data, seed.id)).toBe(2);
    server = await startServer(data, 0, output);
    expect((await edit(append, { op: 'note-1' })).code).toBe(0);
    expect(deviceIn(await boardNow(), device)?.note).toBe('確認済み');
  });

  it('fails while the edit cannot be stored, showing it to no one, and is stored when sent again', async () => {
    const a = await editor();
    const add = { type: 'addDevice', device: PC };
    const lock = new DatabaseSync(join(data, 'keito-collab.sqlite'));
    lock.exec('BEGIN EXCLUSIVE');
    try {
      expect(await edit(add, { op: 'add-1' })).toMatchObject({ code: 1, answer: { ok: false, reason: 'failed', op: 'add-1' } });
      expect(a.s().doc.nodes.some((n) => n.type === 'device')).toBe(false);
    } finally {
      lock.exec('COMMIT');
      lock.close();
    }
    const { answer } = await edit(add, { op: 'add-1' });
    await until(() => !!a.device(answer.added!), 5_000, 'the device to reach the editor');
  });

  it('is refused by the invite: none, a viewer, a revoked one and one of another project write nothing, a viewer still reads, and no secret is printed', async () => {
    const { viewer, revoked, elsewhere } = administer(data, (store) => {
      const gone = store.addGrant(seed.id);
      store.revokeGrant(gone.id);
      const other = store.initProject({ title: '別の案件', board: '配置', shape: '図形' });
      return { viewer: store.addGrant(seed.id, 'viewer').token, revoked: gone.token, elsewhere: store.addGrant(other.id).token };
    });
    const add = { type: 'addDevice', device: PC };
    const unsigned = await fetch(`${server.url.replace('ws:', 'http:')}/projects/${seed.id}/commands`, { method: 'POST', body: JSON.stringify({ op: 'x', command: { board: seed.board.id, ...add } }) });
    expect([unsigned.status, await unsigned.json()]).toEqual([403, { ok: false, reason: 'no-access' }]);
    const tries = await Promise.all([viewer, revoked, elsewhere].map((secret) => edit(add, { given: link(secret) })));
    expect(tries.map((t) => [t.code, t.answer.reason])).toEqual([[1, 'read-only'], [1, 'revoked'], [1, 'no-access']]);
    const seen = await keito(['show'], { given: link(viewer) });
    expect(seen).toMatchObject({ code: 0, answer: { role: 'viewer', title: seed.title } });
    expect(seen.answer.boards![0].nodes).toHaveLength(1);
    expect(storedEdits(data, seed.id)).toBe(0);

    await server.kill();
    const printed = [...tries, seen].map((t) => t.out).concat(output).join('\n');
    for (const secret of [token, viewer, revoked, elsewhere]) expect(printed).not.toContain(secret);
  });

  it('refuses what it does not take, naming the field, and writes nothing', async () => {
    const end = { node: seed.shape.id };
    const refused: [object, string, string][] = [
      [{ type: 'changeShape', set: {} }, 'unsupported', 'command.type'],
      [{ type: 'changeDevice', device: seed.shape.id, set: { ip: '10.0.0.1' } }, 'missing', 'command.device'],
      [{ type: 'addDevice', board: 'nowhere', device: PC }, 'missing', 'command.board'],
      [{ type: 'addDevice', device: { ...PC, watts: '120' } }, 'malformed', 'command.device.watts'],
      [{ type: 'addDevice', device: { ...PC, shared: 'key' } }, 'malformed', 'command.device.shared'],
      [{ type: 'addLine', line: { from: end, to: end } }, 'invalid', 'command.line.to'],
      [{ type: 'changeDevice', device: 'pc', set: { text: null } }, 'required', 'command.set.text'],
      [{ type: 'addDevice', device: { ...PC, text: ' ' } }, 'required', 'command.device.text'],
      [{ type: 'changeDevice', device: 'pc', set: { x: null } }, 'required', 'command.set.x'],
      [{ type: 'changePort', device: 'pc', port: 'p1', set: { signal: null } }, 'required', 'command.set.signal'],
      [{ type: 'changeLine', line: 'line', set: { to: null } }, 'required', 'command.set.to'],
    ];
    const answers = await Promise.all(refused.map(([command]) => edit(command)));
    expect(answers.map((a) => [a.code, a.answer.reason, a.answer.at])).toEqual(refused.map(([, reason, at]) => [1, reason, at]));
    expect(storedEdits(data, seed.id)).toBe(0);
  });

  it('empties a note, a port name and a label given null', async () => {
    const pc = await saved({ type: 'addDevice', device: { ...PC, note: '確認' } });
    const monitor = await saved({ type: 'addDevice', device: { ...MONITOR, note: null } });
    const line = await saved({ type: 'addLine', line: { from: { node: pc, port: 'p1' }, to: { node: monitor, port: 'p1' }, label: '映像', note: '予備' } });
    await saved({ type: 'changeDevice', device: pc, set: { note: null } });
    await saved({ type: 'changePort', device: pc, port: 'p1', set: { name: null } });
    await saved({ type: 'changeLine', line, set: { label: null, note: null } });
    const now = await boardNow();
    expect(deviceIn(now, pc)).toMatchObject({ text: PC.text, note: '', ports: [{ id: 'p1', name: '' }] });
    expect(deviceIn(now, monitor)?.note).toBe('');
    expect(now.edges).toEqual([expect.objectContaining({ id: line, label: '', note: '' })]);
  });

  it('answers every wrong use as JSON with exit code 2, naming what is wrong', async () => {
    const wrong: [string[], string, string?][] = [
      [['boards', 'extra'], 'arguments'],
      [['show', seed.board.id, 'extra'], 'arguments'],
      [['show', '--json'], 'arguments'],
      [['help', 'extra'], 'arguments'],
      [['nothing'], 'command'],
      [['edit', '--op'], '--op'],
      [['edit', '--op', ''], '--op'],
      [['boards', '--op', 'x'], '--op'],
      [['boards', '--dir'], 'arguments'],
      [['edit', 'nowhere.json'], 'file'],
      [['boards'], 'KEITO_SHARED_LINK', ''],
      [['boards'], 'KEITO_SHARED_LINK', link(token, seed.id, 'ftp://127.0.0.1')],
      [['boards'], 'KEITO_SHARED_LINK', link(token, seed.id, 'localhost:1235')],
    ];
    const results = await Promise.all(wrong.map(([args, , given]) => keito(args, { given })));
    expect(results.map((r) => [r.code, r.answer.reason, r.answer.at])).toEqual(wrong.map(([, at]) => [2, 'usage', at]));
  });

  it('takes an edit without a file on a terminal for a wrong use, reading nothing', async () => {
    const printed = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const terminal = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.stubEnv('KEITO_SHARED_LINK', link());
    const input = vi.fn(async () => '');
    try {
      expect(await shared(['edit'], input)).toBe(2);
      expect(JSON.parse(String(printed.mock.lastCall![0]))).toMatchObject({ ok: false, reason: 'usage', at: 'file' });
      expect(input).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      printed.mockRestore();
      if (terminal) Object.defineProperty(process.stdin, 'isTTY', terminal);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});
