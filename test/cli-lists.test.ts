import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keito-cli-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const keito = (input: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'cli/keito.ts', ...args, '--dir', dir], { encoding: 'utf8', input });

describe('software whose host changed its address in the file of another board', () => {
  let software = '';
  beforeAll(() => {
    const make = (title: string, kind: string, yaml: string) => keito(yaml, 'new', title, '--project', 'P', '--kind', kind).stdout.trim();
    const system = make('gear', 'system', 'devices: [{ id: pc, name: PC, shared: pc, ip: 10.0.0.9 }]');
    software = make('apps', 'software', 'devices: [{ id: app, name: App, runsOn: pc }, { id: db, name: DB, ip: 10.0.0.77 }]');
    const file = path.join(dir, fs.readdirSync(dir).find((d) => d.endsWith(system))!, 'board.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('10.0.0.9', '10.0.0.77'));
  }, 30_000);

  it('is listed with the new address', () => {
    const { rows } = JSON.parse(keito('', 'lists', software, 'network', '--json').stdout);
    expect(rows.map((r: string[]) => [r[0], r[2]])).toEqual([['App', '10.0.0.77'], ['DB', '10.0.0.77']]);
  }, 30_000);

  it('is checked with the new address, which another device has too', () => {
    const { status, stdout } = keito('', 'check', software);
    expect(status).toBe(1);
    expect(stdout).toContain('10.0.0.77 がほかの機材と同じです');
  }, 30_000);

  it('goes into the workbook with the new address', async () => {
    const out = path.join(dir, 'lists.xlsx');
    keito('', 'xlsx', software, '-o', out);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(out);
    const cells = (wb.getWorksheet('ネットワーク')!.getSheetValues() as unknown[][]).flat();
    expect(cells).toContain('10.0.0.77');
    expect(cells).not.toContain('10.0.0.9');
  }, 30_000);
});
