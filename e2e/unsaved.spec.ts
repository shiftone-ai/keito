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

/** The board `left` on screen with the read of `next`, asked for by `ask` (its tab clicked), held up; `finishRead` lets it end, and resolves once it has. */
async function whileNextLoads(context: BrowserContext, request: APIRequestContext, left: string, next: string, node: object = box('n1', 0, '前'), ask = (page: Page) => page.locator('.board-tab', { hasText: next }).click()) {
  for (const id of [left, next])
    await request.put(`/api/boards/${id}`, { headers: { 'If-Match': '*' }, data: { version: 1, id, meta: { title: id, project: left }, nodes: [node], edges: [] } });
  const page = await openBoard(context, left);
  await page.waitForLoadState('networkidle');
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/boards/${next}`, async (route) => {
    await held;
    await route.continue();
  });
  const asked = page.waitForRequest(`**/api/boards/${next}`);
  await ask(page);
  await asked;
  return {
    page,
    finishRead: async () => {
      const read = page.waitForResponse(`**/api/boards/${next}`);
      release();
      await (await read).finished();
    },
    shown: page.locator('.board-tab.on'),
    textLeft: async () => (await (await request.get(`/api/boards/${left}`)).json()).nodes[0].text,
    projectOf: async (id: string) => (await (await request.get(`/api/boards/${id}`)).json()).meta.project,
    titleOf: async (id: string) => (await (await request.get(`/api/boards/${id}`)).json()).meta.title,
  };
}

test('text still being typed on a board is saved when the next board opens', async ({ context, request }) => {
  const { page, finishRead, shown, textLeft } = await whileNextLoads(context, request, 'unsaved-typed', 'unsaved-typed-next');
  await page.locator('#canvas').getByText('前').dblclick({ force: true });
  await page.keyboard.type('入力の途中');
  await expect(page.locator('.text-editor')).toHaveText('入力の途中');
  await finishRead();

  await expect(shown).toContainText('unsaved-typed-next');
  await expect.poll(textLeft).toBe('入力の途中');
});

test('text the IME is still converting holds the next board back until it is converted, and is saved', async ({ context, request }) => {
  const { page, finishRead, shown, textLeft } = await whileNextLoads(context, request, 'unsaved-ime', 'unsaved-ime-next');
  await page.locator('#canvas').getByText('前').dblclick({ force: true });
  const ime = await context.newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'かん', selectionStart: 2, selectionEnd: 2 });
  await finishRead();
  await page.waitForTimeout(500);
  await expect(page.locator('.text-editor')).toHaveText('かん');
  await expect(shown).not.toContainText('unsaved-ime-next');

  await ime.send('Input.imeSetComposition', { text: '漢', selectionStart: 1, selectionEnd: 1 });
  await ime.send('Input.insertText', { text: '漢' });
  await expect(shown).toContainText('unsaved-ime-next');
  await expect.poll(textLeft).toBe('漢');
});

test('a field beside the board keeps the focus when the next board opens', async ({ context, request }) => {
  const { page, finishRead, shown } = await whileNextLoads(context, request, 'unsaved-focus', 'unsaved-focus-next');
  await page.keyboard.press('l');
  const search = page.locator('.library input');
  await expect(search).toBeFocused();
  await page.keyboard.type('PC');
  await finishRead();
  await expect(shown).toContainText('unsaved-focus-next');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('PC');
});

test('a project name still being typed is saved to the board left, not to the next one', async ({ context, request }) => {
  const { page, finishRead, shown, projectOf } = await whileNextLoads(context, request, 'unsaved-project', 'unsaved-project-next');
  const field = page.locator('aside.inspector').getByLabel('案件名');
  await field.fill('P-NEW');
  await finishRead();
  await expect(shown).toContainText('unsaved-project-next');
  await field.blur();
  await page.waitForTimeout(1000);
  expect([await projectOf('unsaved-project'), await projectOf('unsaved-project-next')]).toEqual(['P-NEW', 'unsaved-project']);
});

test('a list cell still being filled in is saved when the next board opens', async ({ context, request }) => {
  const device = { id: 'n1', type: 'device', x: 0, y: 0, w: 160, h: 60, text: '前の機材', maker: '', model: '', category: '', note: '', ports: [] };
  const { page, finishRead, shown, textLeft } = await whileNextLoads(context, request, 'unsaved-cell', 'unsaved-cell-next', device);
  await page.getByRole('button', { name: '機材・ケーブル表' }).click();
  await page.locator('.lists td.editable', { hasText: '前の機材' }).click();
  await page.locator('.lists td.editing input').fill('新しい機材');
  await finishRead();
  await expect(shown).toContainText('unsaved-cell-next');
  await expect.poll(textLeft).toBe('新しい機材');
});

test('a title being typed when the next board opens does not go on into its title', async ({ context, request }) => {
  const { page, finishRead, shown, titleOf } = await whileNextLoads(context, request, 'unsaved-title', 'unsaved-title-next');
  const field = page.locator('aside.inspector').getByLabel('タイトル（図面名称）');
  await field.fill('入力した題');
  await finishRead();
  await expect(shown).toContainText('unsaved-title-next');
  await page.keyboard.type('0');
  await expect(field).toHaveValue('unsaved-title-next');
  await expect(field).not.toBeFocused();
  await expect.poll(() => titleOf('unsaved-title')).toBe('入力した題');
});

test('a deleted board takes no typing while the next one loads', async ({ context, request }) => {
  const { page, finishRead, shown } = await whileNextLoads(context, request, 'unsaved-deleted', 'unsaved-deleted-next', undefined, async (page) => {
    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: 'ボードを削除' }).click();
  });
  await page.locator('#canvas').getByText('前').dblclick({ force: true });
  await expect(page.locator('.text-editor')).toHaveCount(0);
  await finishRead();
  await expect(shown).toContainText('unsaved-deleted-next');
  await page.locator('#canvas').getByText('前').dblclick({ force: true });
  await expect(page.locator('.text-editor')).toBeFocused();
});
