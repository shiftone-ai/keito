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
  answer: { ok: boolean; reason?: string; at?: string; op?: string; added?: string; boards?: Doc[]; conflicts?: Told[]; title?: string; role?: string; detail?: string };
}

interface Told {
  at: string;
  kind: string;
  base?: unknown;
  yaml?: unknown;
  now?: unknown;
}

const link = (secret = token, project = seed.id, at = server.url): string => `http://localhost:5183/#/s/${project}?${new URLSearchParams({ server: at, token: secret })}`;

async function run(args: string[], { input = '', given = link() } = {}): Promise<Omit<Result, 'answer'>> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'cli/keito.ts', 'shared', ...args], { env: { ...process.env, KEITO_SHARED_LINK: given } });
  child.stdin.end(input);
  const [out, err, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'exit') as Promise<[number | null]>]);
  return { code, out: out + err };
}
async function keito(...given: Parameters<typeof run>): Promise<Result> {
  const { code, out } = await run(...given);
  return { code, out, answer: JSON.parse(out) };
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

async function yamlNow(board = seed.board.id): Promise<string> {
  const { code, out } = await run(['yaml', board]);
  expect(code).toBe(0);
  return out;
}
const apply = (yaml: string, { op, given, board = seed.board.id }: { op?: string; given?: string; board?: string } = {}): Promise<Result> => keito(['apply', board, ...(op ? ['--op', op] : [])], { input: yaml, given });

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
      [['yaml'], 'board'],
      [['apply'], 'board'],
      [['apply', seed.board.id, 'nowhere.yaml'], 'file'],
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

describe('a shared board as YAML edited away from it', () => {
  it('changes what the YAML changed alone, keeping what an editor on screen changed since, under the same ids, once however often it is sent', async () => {
    const a = await editor();
    const pc = a.add('pc');
    const monitor = await saved({ type: 'addDevice', device: MONITOR });
    await a.stored();
    const port = deviceIn(await boardNow(), pc.id)!.ports.find((p) => p.signal === 'video')!;
    const cable = await saved({ type: 'addLine', line: { from: { node: pc.id, port: port.id }, to: { node: monitor, port: 'p1' } } });
    const yaml = await yamlNow();

    a.s().updateNode(pc.id, { x: 640, y: 320, ip: '10.0.0.5' });
    const other = a.add('pc');
    await a.stored();
    const edited = yaml
      .replace(`name: ${pc.text}`, 'name: 本番PC')
      .replace(`name: ${port.name}, type: video`, 'name: SDI, type: video')
      .replace('    type: video\n', '    type: video\n    length: 5\n')
      .replace('devices:', 'devices:\n  - name: 予備\n    note: 控え');
    expect(await apply(edited, { op: 'yaml-1' })).toMatchObject({ code: 0, answer: { ok: true, status: 'saved', op: 'yaml-1' } });
    await until(() => a.device(pc.id)?.text === '本番PC', 5_000, 'the YAML to reach the editor');

    const now = a.s().doc;
    expect(a.device(pc.id)).toMatchObject({ x: 640, y: 320, ip: '10.0.0.5' });
    expect(a.device(pc.id)!.ports.find((p) => p.id === port.id)?.name).toBe('SDI');
    expect(a.device(other.id)).toBeDefined();
    expect(now.edges).toEqual([expect.objectContaining({ id: cable, from: { node: pc.id, port: port.id }, length: 5 })]);

    await restart();
    expect((await apply(edited, { op: 'yaml-1' })).code).toBe(0);
    expect((await boardNow()).nodes.filter((n) => n.text === '予備')).toHaveLength(1);
  });

  it('applies nothing when the same item, a device or what is connected changed since, telling of each', async () => {
    const [pc, gone, spare] = [await saved({ type: 'addDevice', device: PC }), await saved({ type: 'addDevice', device: { text: '仮' } }), await saved({ type: 'addDevice', device: MONITOR })];
    const yaml = await yamlNow();
    const a = await editor();
    a.s().updateNode(pc, { ip: '10.0.0.5' });
    a.s().mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== gone) }));
    await a.stored();
    await saved({ type: 'addLine', line: { from: { node: pc, port: 'p1' }, to: { node: spare, port: 'p1' } } });
    const [before, stored] = [await boardNow(), storedEdits(data, seed.id)];

    const withoutSpare = yaml.replace(new RegExp(`  - id: ${spare}\\n(    .*\\n)+`), '');
    const edited = withoutSpare.replace('name: メインPC', 'name: 本番PC\n    ip: 10.0.0.9').replace('name: 仮', 'name: 仮 2');
    const refused = await apply(edited);
    expect(refused).toMatchObject({ code: 1, answer: { ok: false, reason: 'conflict' } });
    expect(refused.answer.conflicts).toHaveLength(3);
    expect(refused.answer.conflicts).toEqual(
      expect.arrayContaining([
        { at: `devices.${pc}.ip`, kind: 'changed', base: null, yaml: '10.0.0.9', now: '10.0.0.5' },
        { at: `devices.${gone}`, kind: 'deleted' },
        { at: expect.stringMatching(/^cables\..*\.to$/), kind: 'connected' },
      ]),
    );
    expect(await boardNow()).toEqual(before);
    expect(storedEdits(data, seed.id)).toBe(stored);
  });

  it('takes one row of a list out of the order the YAML gave it', async () => {
    const [pc, monitor] = [await saved({ type: 'addDevice', device: PC }), await saved({ type: 'addDevice', device: MONITOR })];
    const order = (yaml: string, ids: string) => yaml.replace(/listOrder:\n {2}equipment: .*\n/, '').replace('devices:', `listOrder:\n  equipment: [ ${ids} ]\ndevices:`);
    expect((await apply(order(await yamlNow(), `${monitor}, ${pc}`))).code).toBe(0);
    expect((await boardNow()).listOrder).toEqual({ equipment: [monitor, pc] });
    expect((await apply(order(await yamlNow(), monitor))).code).toBe(0);
    expect((await boardNow()).listOrder).toEqual({ equipment: [monitor] });
  });

  it('leaves the places of the other rows as they are when it takes one out: a row brought back by undo stands where it did', async () => {
    const a = await editor();
    const [x, y, z] = [a.add('pc'), a.add('pc'), a.add('pc')].map((d) => d.id);
    a.s().mutate((d) => ({ ...d, listOrder: { equipment: [x, y, z] } }));
    a.s().mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== y) }));
    await a.stored();
    const yaml = await yamlNow();
    expect(yaml).toContain(`equipment: [ ${x}, ${z} ]`);
    expect((await apply(yaml.replace(`equipment: [ ${x}, ${z} ]`, `equipment: [ ${z} ]`))).code).toBe(0);
    await until(() => a.s().doc.listOrder?.equipment.length === 1, 5_000, 'the YAML to reach the editor');
    a.s().undo();
    await a.stored();
    expect((await boardNow()).listOrder).toEqual({ equipment: [y, z] });
  });

  it('lets one of two YAMLs changing one item at once in, and refuses the other', async () => {
    await saved({ type: 'addDevice', device: PC });
    const yaml = await yamlNow();
    const results = await Promise.all(['A', 'B'].map((name) => apply(yaml.replace('name: メインPC', `name: ${name}`))));
    expect(results.map((r) => r.answer.reason ?? 'saved').sort()).toEqual(['conflict', 'saved']);
  });

  it('refuses YAML of no state, of one the board never had and of one no longer kept, writing nothing, while one applied before is still answered saved', async () => {
    const elsewhere = administer(data, (store) => {
      const other = store.initProject({ title: '別の案件', board: '配置', shape: '図形', kind: 'system' });
      return { board: other.board.id, given: link(store.addGrant(other.id).token, other.id) };
    });
    const yaml = await yamlNow();
    const edited = yaml.replace('text: 図形', 'text: 別名');
    expect((await apply(edited, { op: 'yaml-1' })).code).toBe(0);
    const stored = storedEdits(data, seed.id);

    expect(await apply(edited.replace(/^base: .*\n/, ''))).toMatchObject({ code: 1, answer: { reason: 'no-base' } });
    expect(await apply(edited.replace(/^base: .*/, 'base: made-up'))).toMatchObject({ code: 1, answer: { reason: 'unknown-base' } });
    expect(await apply(edited, elsewhere)).toMatchObject({ code: 1, answer: { reason: 'unknown-base' } });

    const db = new DatabaseSync(join(data, 'keito-collab.sqlite'));
    db.prepare('UPDATE yaml_bases SET read_at = ?').run(new Date(Date.now() - 8 * 86_400_000).toISOString());
    db.close();
    expect(await apply(edited)).toMatchObject({ code: 1, answer: { reason: 'expired-base' } });
    expect((await apply(edited, { op: 'yaml-1' })).code).toBe(0);
    await yamlNow();
    expect(await apply(edited)).toMatchObject({ code: 1, answer: { reason: 'expired-base' } });
    expect(storedEdits(data, seed.id)).toBe(stored);
  });

  it('is given to those who may see the project, and applied for those who may edit it', async () => {
    const { viewer, elsewhere } = administer(data, (store) => ({
      viewer: store.addGrant(seed.id, 'viewer').token,
      elsewhere: store.addGrant(store.initProject({ title: '別の案件', board: '配置', shape: '図形' }).id).token,
    }));
    const seen = await run(['yaml', seed.board.id], { given: link(viewer) });
    expect(seen.code).toBe(0);
    expect(await apply(seen.out.replace('text: 図形', 'text: 別名'), { given: link(viewer) })).toMatchObject({ code: 1, answer: { reason: 'read-only' } });
    expect(await keito(['yaml', seed.board.id], { given: link(elsewhere) })).toMatchObject({ code: 1, answer: { reason: 'no-access' } });
    expect(await keito(['yaml', 'nowhere'])).toMatchObject({ code: 1, answer: { reason: 'missing', at: 'board' } });
  });

  it('refuses two rows of one shared device given two names, writing nothing, and takes one of them changed for both', async () => {
    const a = await editor();
    a.s().collab!.manage.add('別', 'system');
    const back = a.s().doc.id;
    await a.stored();
    const front = await saved({ type: 'addDevice', device: PC });
    const twins = [await saved({ type: 'addDevice', board: back, device: { text: '仮 1' } }), await saved({ type: 'addDevice', board: back, device: { text: '仮 2' } })];
    for (const device of twins) await saved({ type: 'linkDevice', board: back, device, to: { board: seed.board.id, device: front } });
    const yaml = await yamlNow(back);
    const before = await boards();
    const renamed = (names: string[]): string => names.reduce((text, name, i) => text.replace(`id: ${twins[i]}\n    name: メインPC`, `id: ${twins[i]}\n    name: ${name}`), yaml);
    const refused = await apply(renamed(['甲', '乙']), { board: back });
    expect(refused).toMatchObject({ code: 1, answer: { reason: 'invalid', at: `command.yaml.devices.${twins[0]}.name` } });
    expect(refused.answer.detail).toContain(twins[1]);
    expect(await boards()).toEqual(before);
    expect((await apply(renamed(['甲']), { board: back })).code).toBe(0);
    expect((await boardNow(back)).nodes.map((n) => n.text)).toEqual(['甲', '甲']);
  });

  it('changes a board of every kind of thing, software running on another board\'s device among them', async () => {
    const a = await editor();
    a.s().collab!.manage.add('構成', 'software');
    const board = a.s().doc.id;
    await a.stored();
    const front = await saved({ type: 'addDevice', device: { ...PC, ip: '10.0.0.1' } });
    const app = await saved({ type: 'addDevice', board, device: { text: 'アプリ' } });
    await saved({ type: 'runOn', board, device: app, host: { board: seed.board.id, device: front } });
    const more = 'shapes:\n  - { text: 付箋, shape: sticky }\n  - { text: 見出し, shape: text, pos: [0, 500], size: [100, 40] }\nareas:\n  - { name: 室, rect: [0, 0, 900, 900] }\nlegends:\n  - { names: { "#ea7a2e": 映像 } }\nsequences:\n  - text: |\n      A -> B: x\n';
    expect((await apply((await yamlNow(board)) + more, { board })).answer).toMatchObject({ ok: true });
    const yaml = await yamlNow(board);
    expect((await apply(yaml, { board })).answer).toMatchObject({ ok: true });
    const edited = yaml.replace('name: アプリ', 'name: 配信').replace('text: 付箋', 'text: 済み\n    done: true').replace('映像', '画').replace('A -> B: x', 'A -> B: y').replace('title: 凡例', 'title: 線');
    expect((await apply(edited, { board })).answer).toMatchObject({ ok: true });
    expect((await boardNow(board)).nodes.map((n) => n.text).sort()).toEqual(['A -> B: y\n', '室', '済み', '線', '見出し', '配信'].sort());
    expect(deviceIn(await boardNow(board), app)).toMatchObject({ host: 'メインPC', ip: '10.0.0.1' });
  });

  it('refuses a setting of the board, a link and YAML that cannot be read, naming them', async () => {
    await saved({ type: 'addDevice', device: PC });
    const yaml = await yamlNow();
    const answers = await Promise.all([yaml.replace(/^title: .*$/m, 'title: 別名'), yaml.replace('name: メインPC', 'name: メインPC\n    shared: key'), `${yaml}cables: none\n`].map((edited) => apply(edited)));
    expect(answers.map((r) => [r.answer.reason, r.answer.at])).toEqual([['unsupported', 'command.yaml.title'], ['unsupported', expect.stringMatching(/\.shared$/)], ['malformed', 'command.yaml']]);
  });

  it('refuses a line added or changed to one the board does not allow, naming it, and leaves alone one there already', async () => {
    const a = await editor();
    const [pc, monitor] = [await saved({ type: 'addDevice', device: { ...PC, ports: [...PC.ports, { name: 'LAN', side: 'left', signal: 'lan' }] } }), await saved({ type: 'addDevice', device: MONITOR })];
    await until(() => !!a.device(monitor), 5_000, 'the devices to reach the editor');
    a.s().mutate((d) => ({
      ...d,
      nodes: [...d.nodes, { id: 'key', type: 'legend', x: 0, y: 900, w: 200, h: 64, text: '凡例' }],
      edges: [...d.edges, { id: 'old', from: { node: pc, port: 'p1' }, to: { node: monitor, side: 'top' }, signal: 'video', label: '', note: '', length: null, arrow: 'none' }],
    }));
    await a.stored();
    const yaml = await yamlNow();
    const withCable = (cable: string): string => yaml.replace('cables:\n', `cables:\n  - { ${cable} }\n`);
    const refused = await Promise.all(
      [
        withCable(`id: loop, from: ${pc}.HDMI, to: ${pc}.LAN`),
        withCable(`id: legend, from: ${pc}.HDMI, to: key`),
        withCable(`from: ${pc}.HDMI, to: ${monitor}, toSide: top`),
        yaml.replace('    type: video\n', '    type: lan\n'),
        yaml.replace(`to: ${monitor}\n`, 'to: key\n'),
      ].map((edited) => apply(edited)),
    );
    expect(refused.map((r) => [r.answer.reason, r.answer.at])).toEqual([
      ['invalid', 'command.yaml.cables.loop.to'],
      ['invalid', 'command.yaml.cables.legend.to'],
      ['invalid', 'command.yaml.cables[0].to.port'],
      ['invalid', 'command.yaml.cables.old.to.port'],
      ['invalid', 'command.yaml.cables.old.to'],
    ]);
    expect((await apply(yaml.replace('    type: video\n', '    type: video\n    length: 5\n'))).code).toBe(0);
    expect((await boardNow()).edges).toEqual([expect.objectContaining({ id: 'old', length: 5 })]);
  });
});
