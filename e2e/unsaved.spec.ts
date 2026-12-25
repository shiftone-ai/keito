import { type APIRequestContext, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { makeNode } from '../src/model/presets';

const box = (id: string, x: number, text: string) => ({ ...makeNode('rect', x, 0, new Set()), id, text });

/** Close a tab right after moving 自分の箱, 相手の箱 moved elsewhere at the same moment; another tab keeps the browser open. */
async function closeOnMove(context: BrowserContext, request: APIRequestContext, id: string): Promise<{ boxes(): Promise<{ x: number }[]>; asked: string[] }> {
  const url = `/api/boards/${id}`;
  const write = (doc: object) => request.put(url, { headers: { 'If-Match': '*' }, data: doc });
  await write({ version: 1, id, meta: { title: id, project: '' }, nodes: [box('n1', 0, '自分の箱'), box('n2', 300, '相手の箱')], edges: [] });
  await context.newPage();
  const page = await openBoard(context, id);
  const asked: string[] = [];
  page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
  const read = async () => (await request.get(url)).json();
  // The first edit sends the board's state to its history: done with before the moment that matters.
  await page.locator('#canvas').getByText('自分の箱').click({ force: true });
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await read()).nodes[0].x).toBe((box('n1', 0, '').x) + 1);
  await expect(page.locator('.save-state')).toHaveText('フォルダに保存済み');
  const doc = await read();
  await page.keyboard.press('Shift+ArrowRight');
  await write({ ...doc, nodes: [doc.nodes[0], { ...doc.nodes[1], x: 500 }] });
  await Promise.all([page.waitForEvent('close'), page.close({ runBeforeUnload: true })]);
  return { boxes: async () => (await read()).nodes, asked };
}

async function openBoard(context: BrowserContext, id: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/#/b/${id}`);
  await expect(page.locator('.save-state')).toHaveText('フォルダに保存済み');
  return page;
}

const banner = (page: Page) => page.getByRole('region', { name: '保存されていない変更' });

test('a move the tab was closed on while the board was written elsewhere is offered next time, and brought back beside the other change', async ({ context, request }) => {
  const { boxes, asked } = await closeOnMove(context, request, 'unsaved-restore');
  expect(asked).toEqual([]);
  const [mine] = await boxes();
  const page = await openBoard(context, 'unsaved-restore');
  await expect(banner(page)).toBeVisible();
  await banner(page).getByRole('button', { name: '復元' }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await boxes()).map((n) => n.x)).toEqual([mine.x + 10, 500]);
  await expect(page.locator('.save-state')).toHaveText('フォルダに保存済み');
  await page.reload();
  await expect(page.locator('.save-state')).toHaveText('フォルダに保存済み');
  await expect(banner(page)).toHaveCount(0);
});

test('such a move is offered until it is let go, which is asked about first', async ({ context, request }) => {
  const { boxes } = await closeOnMove(context, request, 'unsaved-discard');
  const before = await boxes();
  const page = await openBoard(context, 'unsaved-discard');
  await banner(page).getByRole('button', { name: '破棄' }).click();
  await expect(banner(page)).toBeVisible();
  await page.reload();
  page.once('dialog', (d) => void d.accept());
  await banner(page).getByRole('button', { name: '破棄' }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.save-state')).toHaveText('フォルダに保存済み');
  await expect(banner(page)).toHaveCount(0);
  expect(await boxes()).toEqual(before);
});

test('text still being typed on a board is saved when the next board opens', async ({ context, request }) => {
  const [left, next] = ['unsaved-left', 'unsaved-next'];
  for (const id of [left, next])
    await request.put(`/api/boards/${id}`, { headers: { 'If-Match': '*' }, data: { version: 1, id, meta: { title: id, project: 'unsaved-switch' }, nodes: [box('n1', 0, '前')], edges: [] } });
  const page = await openBoard(context, left);
  await page.waitForLoadState('networkidle');
  let finishRead = () => {};
  const read = new Promise<void>((resolve) => { finishRead = resolve; });
  await page.route(`**/api/boards/${next}`, async (route) => {
    await read;
    await route.continue();
  });
  const asked = page.waitForRequest(`**/api/boards/${next}`);
  await page.locator('.board-tab', { hasText: next }).click();
  await asked;
  await page.locator('#canvas').getByText('前').dblclick({ force: true });
  await page.keyboard.type('入力の途中');
  await expect(page.locator('.text-editor')).toHaveText('入力の途中');
  finishRead();

  await expect(page.locator('.board-tab.on')).toContainText(next);
  await expect.poll(async () => (await (await request.get(`/api/boards/${left}`)).json()).nodes[0].text).toBe('入力の途中');
});
