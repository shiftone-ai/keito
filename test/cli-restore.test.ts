import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keito-cli-'));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const keito = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'cli/keito.ts', ...args, '--dir', dir], { encoding: 'utf8', stdio: 'pipe' });
const pc = (text: string, x: number, sharedAt: number): DeviceNode => ({ id: 'n1', type: 'device', x, y: 0, w: 160, h: 0, text, maker: '', model: '', category: '', note: '', ports: [], shared: 'pc', sharedAt });
/** The file of a board: the store names the folder after its title. */
const file = (id: string) => fs.readdirSync(dir).map((d) => path.join(dir, d, 'board.json')).find((f) => fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).id === id);
const read = (id: string): Doc => JSON.parse(fs.readFileSync(file(id)!, 'utf8'));
const write = (id: string, node: DeviceNode) => {
  const at = file(id);
  if (!at) fs.mkdirSync(path.join(dir, id));
  fs.writeFileSync(at ?? path.join(dir, id, 'board.json'), JSON.stringify({ ...(at ? read(id) : { ...blank(id), serial: 1, meta: { title: id, project: 'P' } }), nodes: [node] }));
};

it('goes back to the drawing of a state, its shared devices staying as the project has them now', () => {
  write('aaa', pc('old', 0, 1));
  write('bbb', pc('new', 7, 2));
  keito('name', 'aaa', 'v1');
  write('aaa', pc('new', 50, 2));
  keito('restore', 'aaa', 'v1');
  expect(read('aaa').nodes[0]).toMatchObject({ x: 0, text: 'new', sharedAt: 2 });
  expect(read('bbb').nodes[0]).toMatchObject({ x: 7, text: 'new' });
}, 30_000);
