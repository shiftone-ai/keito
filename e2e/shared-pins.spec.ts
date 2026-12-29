import { rmSync } from 'node:fs';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { type RunningServer, seedData, startServer } from '../test/collab';

let data: string;
let server: RunningServer;
let project: string;
let token: string;

test.beforeEach(async () => {
  const seeded = seedData('sequence');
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
  const page = Object.assign(await context.newPage(), { errors: [] as string[] });
  page.on('dialog', (d) => void d.accept());
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(`/#/s/${project}?${new URLSearchParams({ server: server.url, token })}`);
  await saved(page);
  return page;
}

const saved = (page: Page) => expect(page.locator('.save-state')).toHaveText('共同編集先に保存済み');
const drawn = (page: Page, text: string) => page.locator('#canvas').getByText(text, { exact: true });
const source = (page: Page) => page.locator('.inspector .seq-source textarea');
const about = (page: Page) => page.locator('.comments-panel li.comment .pin');

async function above(page: Page, comment: string, item: string): Promise<number> {
  const [a, b] = await Promise.all([drawn(page, comment).boundingBox(), drawn(page, item).boundingBox()]);
  return Math.round(b!.y - a!.y);
}

async function typeBefore(page: Page, line: string, text: string): Promise<void> {
  await source(page).focus();
  await source(page).evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(el.value.indexOf(at), el.value.indexOf(at)), line);
  await page.keyboard.type(text);
}

test('a comment put on an item of a sequence diagram stays on it in both browsers as both add lines above it, and each says so once the item is gone', async ({ browser }) => {
  const [a, b] = await Promise.all([openLink(browser), openLink(browser)]);
  const row = (await drawn(a, '再生開始 (OSC)').boundingBox())!;
  await a.locator('.toolbar button[aria-label^="付箋"]').click();
  await a.mouse.click(row.x - 60, row.y + row.height / 2);
  await a.keyboard.type('音量も確認');
  await a.keyboard.press('Escape');
  await a.keyboard.press('Escape');
  await saved(a);
  await expect(drawn(b, '音量も確認')).toHaveCount(1);
  const apart = await above(a, '音量も確認', '再生開始 (OSC)');

  for (const page of [a, b]) {
    const title = (await drawn(page, '起動シーケンス').boundingBox())!;
    await page.mouse.click(title.x + title.width / 2, title.y + title.height / 2);
  }
  await Promise.all([typeBefore(a, 'PC -> PJ', 'PC -> PJ: 準備\n'), typeBefore(b, 'PJ --> PC', 'PC -> PJ: 入力切替\n')]);
  for (const page of [a, b]) {
    for (const text of ['準備', '入力切替']) await expect(drawn(page, text)).toHaveCount(1);
    await saved(page);
    expect(await above(page, '音量も確認', '再生開始 (OSC)')).toBe(apart);
    await page.locator('.topbar button', { hasText: 'コメント' }).click();
    await expect(about(page)).toHaveText('起動シーケンス › 制御PC → コンテンツサーバー: 再生開始 (OSC)');
  }

  await source(b).focus();
  await source(b).evaluate((el: HTMLTextAreaElement, line) => el.setSelectionRange(el.value.indexOf(line), el.value.indexOf(line) + line.length), 'PC -> SV: 再生開始 (OSC)\n');
  await b.keyboard.press('Delete');
  for (const page of [a, b]) await expect(about(page)).toHaveText('対象の処理が消えました');
  await b.keyboard.press('ControlOrMeta+z');
  for (const page of [a, b]) await expect(about(page)).toHaveText('起動シーケンス › 制御PC → コンテンツサーバー: 再生開始 (OSC)');
  expect([...a.errors, ...b.errors]).toEqual([]);
});
