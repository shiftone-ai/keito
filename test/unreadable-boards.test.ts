import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { store } from '../server/store';

let root = '';
beforeEach(() => void (root = fs.mkdtempSync(path.join(os.tmpdir(), 'keito-unreadable-'))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('names the folders of the boards that cannot be read, apart from those that can', () => {
  const s = store(root);
  s.write({ version: 1, id: 'aaa111', meta: { title: '配置図' }, nodes: [], edges: [] }, undefined);
  const broken = { '系統図__bbb222': '{ "id": "bbb222", ', '配線図__ccc333': '{ "version": 1 }' };
  for (const [folder, text] of Object.entries(broken)) {
    fs.mkdirSync(path.join(root, folder));
    fs.writeFileSync(path.join(root, folder, 'board.json'), text);
  }
  fs.mkdirSync(path.join(root, '資料'));

  expect(s.unreadable().sort()).toEqual(Object.keys(broken).sort());
  expect(s.list().map((b) => b.id)).toEqual(['aaa111']);
  for (const [folder, text] of Object.entries(broken)) expect(fs.readFileSync(path.join(root, folder, 'board.json'), 'utf8')).toBe(text);
});
