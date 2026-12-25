import { rmSync } from 'node:fs';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { type RunningServer, seedData, startServer } from '../test/collab';

let data: string;
let server: RunningServer;
let project: string;
let token: string;

test.beforeEach(async () => {
  const seeded = seedData('free');
  ({ data, token } = seeded);
  project = seeded.seed.id;
  server = await startServer(data);
});

test.afterEach(async () => {
  await server.kill();
  rmSync(data, { recursive: true, force: true });
});

async function openLink(browser: Browser): Promise<Page & { errors: string[] }> {
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = Object.assign(await context.newPage(), { errors: [] as string[] });
  page.on('dialog', (d) => void d.accept());
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(`/#/s/${project}?${new URLSearchParams({ server: server.url, token })}`);
  await saved(page);
  return page;
}

const saved = (page: Page) => expect(page.locator('.save-state')).toHaveText('共同編集先に保存済み');
const tab = (page: Page, title: string) => page.locator('.board-tabs .board-tab:not(.add)').filter({ hasText: title });
const drawn = (page: Page, text: string) => page.locator('#canvas').getByText(text, { exact: true });
const source = (page: Page) => page.locator('.inspector .seq-source textarea');

async function openSource(page: Page): Promise<void> {
  const title = (await drawn(page, '起動シーケンス').boundingBox())!;
  await page.mouse.click(title.x + title.width / 2, title.y + title.height / 2);
  await source(page).focus();
  await source(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
}

test('two browsers write one sequence diagram at once: each draws what both typed, a line not finished stops neither, undo takes back one’s own, and the typing ends when the other takes the diagram off', async ({ browser }) => {
  const [a, b] = await Promise.all([openLink(browser), openLink(browser)]);
  await a.locator('.board-tab.add').click();
  await a.locator('.new-board .kind-card', { hasText: 'シーケンス図' }).click();
  await a.locator('.new-board input[placeholder^="ボードの名前"]').fill('起動手順');
  await a.locator('.new-board input[placeholder^="ボードの名前"]').press('Enter');
  await tab(b, '起動手順').click();
  await openSource(a);
  await openSource(b);

  await a.keyboard.press('Enter');
  await a.keyboard.type('PC -> ');
  await expect(source(b)).toHaveValue(/\nPC -> $/);
  await expect(drawn(b, '再生中')).toHaveCount(1);

  await source(b).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await b.evaluate((pasted) => navigator.clipboard.writeText(pasted), 'PJ -> SV: 貼り付け\r\nSV --> PJ: 二行目\r\n');
  await b.keyboard.press('ControlOrMeta+V');
  await expect(source(a)).toHaveValue(/^PJ -> SV: 貼り付け\nSV --> PJ: 二行目\ntitle/);

  const ime = await a.context().newCDPSession(a);
  await a.keyboard.type('PJ: ');
  await ime.send('Input.imeSetComposition', { text: 'かん', selectionStart: 2, selectionEnd: 2 });
  await ime.send('Input.imeSetComposition', { text: '完了', selectionStart: 2, selectionEnd: 2 });
  await ime.send('Input.insertText', { text: '完了' });
  for (const page of [a, b]) for (const text of ['貼り付け', '二行目', '完了', '再生中']) await expect(drawn(page, text)).toHaveCount(1);

  await a.keyboard.press('Escape');
  await a.keyboard.press('ControlOrMeta+z');
  await expect(drawn(b, '完了')).toHaveCount(0);
  await expect(drawn(a, '貼り付け')).toHaveCount(1);

  await a.keyboard.press('Delete');
  await expect(source(b)).toHaveCount(0);
  await b.keyboard.type('xyz');
  for (const page of [a, b]) {
    await expect(drawn(page, '起動シーケンス')).toHaveCount(0);
    await saved(page);
  }
  expect([...a.errors, ...b.errors]).toEqual([]);
});
