import { readFileSync, rmSync } from 'node:fs';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import JSZip from 'jszip';
import type { Doc } from '../src/model/types';
import { type RunningServer, seedData, startServer } from '../test/collab';

let data: string;
let server: RunningServer;
let project: string;
let token: string;

test.beforeEach(async () => {
  const seeded = seedData('system');
  ({ data, token } = seeded);
  project = seeded.seed.id;
  server = await startServer(data);
});

test.afterEach(async () => {
  await server.kill();
  rmSync(data, { recursive: true, force: true });
});

async function openLink(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/#/s/${project}?${new URLSearchParams({ server: server.url, token })}`);
  await expect(page.locator('.board-switch')).toHaveText(/（共有中）/);
  return page;
}
const newBrowser = async (browser: Browser) => openLink(await browser.newContext());

async function insertPicture(page: Page): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.toolbar button[aria-label="画像・SVG を埋め込む"]').click();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#ff00ff"/></svg>';
  await (await chooser).setFiles({ name: '図面.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });
  await expect(page.locator('#canvas image[href^="blob:"]')).toHaveCount(1);
  await expect(page.locator('.save-state')).toHaveText('共同編集先に保存済み');
}

const panel = (page: Page) => page.locator('.modal');
async function openExport(page: Page, tab: string): Promise<void> {
  if (!(await panel(page).isVisible())) await page.locator('.export-btn').click();
  await panel(page).getByRole('button', { name: tab, exact: true }).click();
}
async function saved(page: Page, button: string): Promise<Buffer> {
  const download = page.waitForEvent('download');
  await panel(page).getByRole('button', { name: button, exact: true }).click();
  return readFileSync(await (await download).path());
}

async function openFile(page: Page, file: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'ファイルを開く' }).click();
  await (await chooser).setFiles({ name: '図面.keito.json', mimeType: 'application/json', buffer: Buffer.from(file) });
}

const showsPictureColour = (page: Page, png: Buffer) =>
  page.evaluate(async (data) => {
    const img = new Image();
    img.src = data;
    await img.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, img.width, img.height).data;
    for (let i = 0; i < px.length; i += 4) if (px[i] === 255 && px[i + 1] === 0 && px[i + 2] === 255) return true;
    return false;
  }, `data:image/png;base64,${png.toString('base64')}`);

test('a shared board is exported with its pictures in every form while another moves things on it, and its file opens as a board of this machine that stays after a reload', async ({ browser }) => {
  const a = await newBrowser(browser);
  const b = await newBrowser(browser);
  await insertPicture(a);
  await expect(b.locator('#canvas image[href^="blob:"]')).toHaveCount(1);
  await b.locator('#canvas image[href^="blob:"]').click();
  let editing = true;
  const edits = (async () => {
    for (let i = 0; editing; i++) await b.keyboard.press(i % 8 < 4 ? 'ArrowRight' : 'ArrowLeft', { delay: 20 });
  })();

  await openExport(a, '画像');
  await expect(panel(a).locator('.error')).toHaveCount(0);
  const svg = (await saved(a, 'SVG を保存')).toString();
  expect(svg).toContain('href="data:image/svg+xml;');
  expect(await showsPictureColour(a, await saved(a, 'PNG を保存'))).toBe(true);

  await openExport(a, 'PDF');
  await a.evaluate(() => {
    const print = (frame: HTMLIFrameElement) => (frame.contentWindow!.print = () => void (document.body.dataset.printed = frame.contentDocument!.body.innerHTML));
    new MutationObserver((changes) => changes.forEach((c) => c.addedNodes.forEach((n) => n instanceof HTMLIFrameElement && print(n)))).observe(document.body, { childList: true });
  });
  await panel(a).getByRole('button', { name: /^PDF にする/ }).click();
  await expect(a.locator('body')).toHaveAttribute('data-printed', /href="data:image\/svg\+xml;/);

  await openExport(a, '表（Excel / CSV）');
  expect(Object.keys((await JSZip.loadAsync(await saved(a, 'Excel に書き出す'))).files)).toContain('xl/workbook.xml');

  await openExport(a, 'データ');
  expect((await saved(a, 'YAML を保存')).toString()).toContain('図面');
  const file = (await saved(a, 'keito ファイルを保存')).toString();
  expect(file).not.toContain(token);
  const doc = JSON.parse(file) as Doc;
  expect(Object.keys(doc).sort()).toEqual(['edges', 'id', 'meta', 'nodes', 'version']);
  expect(doc.nodes.find((n) => n.type === 'image')).toMatchObject({ src: expect.stringMatching(/^data:image\/svg\+xml;/) });
  editing = false;
  await edits;

  await panel(a).getByRole('button', { name: '×' }).click();
  await openFile(a, file);
  await expect(a.locator('.board-switch')).not.toHaveText(/（共有中）/);
  await expect(a.locator('.save-state')).toHaveText('フォルダに保存済み');
  expect(a.url()).not.toContain(doc.id);
  await a.reload();
  await expect(a.locator('#canvas image[href*="/assets/"]')).toHaveCount(1);
  await expect(b.locator('#canvas image[href^="blob:"]')).toHaveCount(1);
});

test('an export says which pictures of a shared board it lacks, and has them once they can be fetched', async ({ browser }) => {
  const a = await newBrowser(browser);
  await insertPicture(a);
  const context = await browser.newContext();
  await context.route(/\/pictures\//, (route) => route.abort());
  const b = await openLink(context);
  await expect(b.locator('#canvas .picture-state')).toHaveCount(1);

  await openExport(b, '画像');
  await expect(panel(b).locator('.error')).toContainText('画像 1 枚を取得できていません');
  await saved(b, 'SVG を保存');
  await expect(panel(b).locator('.info')).toHaveText('SVG を保存しました。画像 1 枚は入っていません。');
  await openExport(b, 'データ');
  const lacking = JSON.parse((await saved(b, 'keito ファイルを保存')).toString()) as Doc;
  expect(lacking.nodes.map((n) => n.type)).not.toContain('image');
  await expect(panel(b).locator('.info')).toContainText('画像 1 枚は入っていません。');

  await context.unroute(/\/pictures\//);
  await expect(panel(b).locator('.error')).toHaveCount(0, { timeout: 20_000 });
  const whole = JSON.parse((await saved(b, 'keito ファイルを保存')).toString()) as Doc;
  expect(whole.nodes.map((n) => n.type)).toContain('image');
  await expect(panel(b).locator('.info')).toHaveText('keito ファイルを保存しました。');
});

test('the whole shared project is exported as keito files with the pictures of a board not on screen', async ({ browser }) => {
  const a = await newBrowser(browser);
  await insertPicture(a);
  await a.locator('.board-tab.add').click();
  await a.locator('.new-board .kind-card', { hasText: '自由ボード' }).click();
  await a.locator('.new-board input').fill('照明');
  await a.locator('.new-board button', { hasText: '追加する' }).click();
  await expect(a.locator('.board-tab.on')).toHaveText('照明');
  await expect(a.locator('#canvas image')).toHaveCount(0);

  await openExport(a, 'データ');
  await panel(a).getByRole('button', { name: /^案件まるごと/ }).click();
  const zip = await JSZip.loadAsync(await saved(a, 'keito ファイルをまとめて保存（ZIP）'));
  expect(Object.keys(zip.files).sort()).toEqual(['照明.keito.json', '配置.keito.json']);
  const doc = JSON.parse(await zip.file('配置.keito.json')!.async('string')) as Doc;
  expect(doc.nodes.filter((n) => n.type === 'image')).toEqual([expect.objectContaining({ src: expect.stringMatching(/^data:image\/svg\+xml;/) })]);
});

test('a board of this machine left with a reference to a picture of a shared project is saved to a file without it, as the export says', async ({ page }) => {
  const image = { id: 'img1', type: 'image', x: 0, y: 0, w: 240, h: 120, text: '図面', src: `shared:${'0'.repeat(24)}.svg` };
  const note = { id: 't1', type: 'text', x: 0, y: 200, w: 160, h: 40, text: 'メモ' };
  await page.goto('/');
  await openFile(page, JSON.stringify({ version: 1, id: 'old', meta: { title: '以前の書き出し', project: '' }, nodes: [image, note], edges: [] }));
  await expect(page.locator('#canvas .picture-state')).toHaveCount(1);

  await openExport(page, 'データ');
  await expect(panel(page).locator('.error')).toContainText('その画像を除いて保存します');
  const doc = JSON.parse((await saved(page, 'keito ファイルを保存')).toString()) as Doc;
  expect(doc.nodes.map((n) => n.id)).toEqual(['t1']);
});
