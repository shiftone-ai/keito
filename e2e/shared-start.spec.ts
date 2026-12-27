import { rmSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { makeImage, makeNode } from '../src/model/presets';
import { type RunningServer, administer, seedData, startServer } from '../test/collab';

const BOARD = 'start-plan';

let data: string;
let server: RunningServer;

test.beforeEach(async () => {
  ({ data } = seedData());
  server = await startServer(data);
});

test.afterEach(async ({ request }) => {
  await request.delete(`/api/boards/${BOARD}`);
  await server.kill();
  rmSync(data, { recursive: true, force: true });
});

const shown = (page: Page, text: string) => page.locator('#canvas').getByText(text, { exact: true });
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#2563eb"/></svg>';

test('a project of this machine is shared from the project menu, joined in another browser with its picture, and is still here as it was', async ({ browser, page, request, baseURL }) => {
  const title = '架空の移行';
  const name = 'a1b2c3d4e5f6a1b2c3d4e5f6.svg';
  const taken = new Set<string>();
  const shape = makeNode('rect', 0, 0, taken, '元の図形');
  const nodes = [shape, makeImage(taken, { src: `asset:${name}`, w: 240, h: 120, name: '図面' }, 0, 200)];
  const board = { version: 1, id: BOARD, kind: 'free', meta: { title: '平面', project: title }, nodes, edges: [] };
  const url = `/api/boards/${BOARD}`;
  await request.put(url, { headers: { 'If-Match': '*' }, data: board });
  await request.put(`${url}/assets/${name}`, { data: Buffer.from(picture) });
  const before = await (await request.get(url)).json();

  const link = administer(data, (store) => {
    const project = store.prepareProject();
    return `${baseURL}/#/s/${project}?${new URLSearchParams({ server: server.url, token: store.addGrant(project).token })}`;
  });
  await page.goto(`/#/b/${BOARD}`);
  await expect(shown(page, '元の図形')).toBeVisible();
  await page.locator('.board-switch').click();
  await page.getByRole('menuitem', { name: 'この案件を共有…' }).click();
  await expect(page.getByRole('dialog')).toContainText(`「${title}」のボード 1 枚`);
  await page.getByLabel('参加リンク').fill(link);
  await page.getByRole('button', { name: '共有を始める' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.board-switch')).toHaveText(/（共有中）/);

  const other = await (await browser.newContext()).newPage();
  await other.goto(link);
  await expect(shown(other, '元の図形')).toBeVisible();
  await expect(other.locator('#canvas image[href^="blob:"]')).toHaveCount(1);
  expect(await (await request.get(url)).json()).toEqual(before);

  await request.put(url, { headers: { 'If-Match': '*' }, data: { ...board, nodes: [{ ...shape, text: 'あとの更新' }] } });
  await page.reload();
  await expect(shown(page, '元の図形')).toBeVisible();
  await page.locator('.board-switch').click();
  await page.getByRole('menuitem', { name: title }).click();
  await expect(shown(page, 'あとの更新')).toBeVisible();
  await expect(page.locator('.board-switch')).not.toHaveText(/（共有中）/);
  await expect(shown(other, '元の図形')).toBeVisible();
});
