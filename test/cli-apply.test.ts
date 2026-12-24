import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { DeviceNode } from '../src/model/types';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keito-cli-'));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const keito = (input: string, ...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'cli/keito.ts', ...args, '--dir', dir], { encoding: 'utf8', stdio: 'pipe', input });
const savedAddresses = (id: string) => {
  const folder = fs.readdirSync(dir).find((d) => d.endsWith(id))!;
  return JSON.parse(fs.readFileSync(path.join(dir, folder, 'board.json'), 'utf8')).nodes.map((n: DeviceNode) => n.ip);
};

it('saves the address of the device software now runs on, on the board of the software it is linked to as well', () => {
  const make = (title: string, kind: string, yaml: string) => keito(yaml, 'new', title, '--project', 'P', '--kind', kind).trim();
  make('gear', 'system', 'devices: [{ id: a, name: A, shared: a, ip: 10.0.0.1 }, { id: b, name: B, shared: b, ip: 10.0.0.3 }]');
  const naming = make('naming', 'software', 'devices: [{ id: app, name: App, shared: app, runsOn: a }]');
  const linked = make('linked', 'software', 'devices: [{ id: app, name: App, shared: app }]');
  keito(keito('', 'show', naming).replace('runsOn: a', 'runsOn: b'), 'apply', naming);
  expect([savedAddresses(naming), savedAddresses(linked)]).toEqual([['10.0.0.3'], ['10.0.0.3']]);
}, 30_000);
