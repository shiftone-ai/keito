import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const folder = '壊れた系統図__broken01';
const dir = join(process.env.KEITO_E2E_BOARDS!, folder);

test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('the boards window names the folder of a board that cannot be read, as the window sharing a project does, and the other boards open', async ({ page, request }) => {
  for (const id of ['readable-one', 'readable-two'])
    await request.put(`/api/boards/${id}`, { headers: { 'If-Match': '*' }, data: { version: 1, id, meta: { title: id, project: 'unreadable-boards' }, nodes: [], edges: [] } });
  mkdirSync(dir);
  writeFileSync(join(dir, 'board.json'), '{ "id": "broken01", ');

  await page.goto('/?panel=boards#/b/readable-one');
  const boards = page.locator('.modal.boards');
  await expect(boards.getByRole('status')).toContainText(folder);
  await boards.getByRole('button', { name: 'readable-two' }).click();
  await expect(page).toHaveURL(/#\/b\/readable-two$/);

  await page.locator('.board-switch').click();
  await page.getByRole('menuitem', { name: 'この案件を共有…' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText(folder);
});
