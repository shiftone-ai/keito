import { rmSync } from 'node:fs';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { type RunningServer, administer, seedData, startServer } from '../test/collab';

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

async function open(browser: Browser, credential = token): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`/#/s/${project}?${new URLSearchParams({ server: server.url, token: credential })}`);
  await expect(page.locator('.board-switch')).toHaveText(/（共有中）/);
  return page;
}

/** How far right the shape stands on screen, each page fitting the board to its window as it is opened. */
const place = async (page: Page): Promise<number> => (await page.locator('#canvas').getByText('図形', { exact: true }).boundingBox())!.x;

async function nudge(page: Page): Promise<void> {
  const at = (await page.locator('#canvas').getByText('図形', { exact: true }).boundingBox())!;
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await expect(page.locator('.save-state')).toHaveText('共同編集先に保存済み');
}

test('a state an editor names is listed for a viewer, who looks at it while the board goes on being edited and comes back to it as it is; only the editor is offered to restore it', async ({ browser }) => {
  const editor = await open(browser);
  const viewer = await open(browser, administer(data, (store) => store.addGrant(project, 'viewer')).token);
  const before = await place(editor);

  await editor.locator('.revisions h4 button', { hasText: '名前を付けて残す' }).click();
  await editor.locator('.rev-form input').fill('提出');
  await editor.locator('.rev-form input').press('Enter');
  const named = (page: Page) => page.locator('.rev.named', { hasText: '提出' });
  await expect(named(editor)).toHaveCount(1);
  await expect(named(viewer)).toHaveCount(1);
  await expect(viewer.locator('.revisions h4 button')).toHaveCount(0);

  await named(viewer).getByRole('button', { name: '開く' }).click();
  await expect(viewer.locator('.rev-banner')).toContainText('「提出」を表示中');
  await expect(viewer.locator('.rev-banner button')).toHaveText(['今との違い', '現在の図に戻る']);
  const submitted = await place(viewer);
  await nudge(editor);
  await expect.poll(() => place(editor)).toBeGreaterThan(before);
  await viewer.locator('.rev-banner button', { hasText: '今との違い' }).click();
  await expect(viewer.locator('.modal.compare')).toContainText('変わっていません');
  await viewer.keyboard.press('Escape');
  expect(await place(viewer)).toBe(submitted);

  await viewer.locator('.rev-banner button', { hasText: '現在の図に戻る' }).click();
  await expect(viewer.locator('.rev-banner')).toHaveCount(0);

  await expect(editor.getByRole('button', { name: '元に戻す' })).toBeEnabled();
  await named(editor).getByRole('button', { name: '開く' }).click();
  await expect(editor.locator('.rev-banner button')).toHaveText(['今との違い', 'この時点に戻す', '現在の図に戻る']);
  await expect(editor.getByRole('button', { name: '元に戻す' })).toBeDisabled();
  await editor.locator('.rev-banner button', { hasText: '現在の図に戻る' }).click();
  await expect(editor.getByRole('button', { name: '元に戻す' })).toBeEnabled();
});

test('an editor restores a state after seeing what it changes, asked again when someone edits the board meanwhile, and takes it back with one undo', async ({ browser }) => {
  const [editor, other] = [await open(browser), await open(browser)];
  await editor.locator('.revisions h4 button', { hasText: '名前を付けて残す' }).click();
  await editor.locator('.rev-form input').fill('提出');
  await editor.locator('.rev-form input').press('Enter');
  const shapes = (page: Page) => page.locator('#canvas').getByText('図形', { exact: true });
  const duplicate = async (page: Page): Promise<void> => {
    await shapes(page).last().click({ force: true });
    await page.keyboard.press('ControlOrMeta+d');
    await page.keyboard.press('Escape');
  };
  await duplicate(editor);
  await expect(shapes(other)).toHaveCount(2);

  await editor.locator('.rev.named', { hasText: '提出' }).getByRole('button', { name: '開く' }).click();
  await editor.locator('.rev-banner button', { hasText: 'この時点に戻す' }).click();
  const asked = editor.locator('.modal.compare');
  await expect(asked).toContainText('削除 1');
  await duplicate(other);
  await expect(other.locator('.save-state')).toHaveText('共同編集先に保存済み');
  await asked.getByRole('button', { name: 'この内容に戻す' }).click();
  await expect(asked).toContainText('ボードか共有機材が変わりました');
  await expect(asked).toContainText('削除 2');
  await expect(shapes(other)).toHaveCount(3);

  await asked.getByRole('button', { name: 'この内容に戻す' }).click();
  await expect(editor.locator('.rev-banner')).toHaveCount(0);
  await expect(editor.locator('.rev', { hasText: '戻す前' })).toHaveCount(1);
  await expect(shapes(editor)).toHaveCount(1);
  await expect(shapes(other)).toHaveCount(1);
  await editor.getByRole('button', { name: '元に戻す' }).click();
  await expect(shapes(editor)).toHaveCount(3);
  await expect(shapes(other)).toHaveCount(3);
});

test('a picture only the history still had is shown again once its state is restored, in a browser that never had it too', async ({ browser }) => {
  const editor = await open(browser);
  const picture = (page: Page) => page.locator('#canvas image[href^="blob:"]');
  const chooser = editor.waitForEvent('filechooser');
  await editor.locator('.toolbar button[aria-label="画像・SVG を埋め込む"]').click();
  await (await chooser).setFiles({ name: '配置図.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#2563eb"/></svg>') });
  await expect(picture(editor)).toHaveCount(1);
  await expect(editor.locator('.save-state')).toHaveText('共同編集先に保存済み');
  await editor.keyboard.press('Escape');
  await editor.locator('.revisions h4 button', { hasText: '名前を付けて残す' }).click();
  await editor.locator('.rev-form input').fill('提出');
  await editor.locator('.rev-form input').press('Enter');
  await expect(editor.locator('.rev.named', { hasText: '提出' })).toHaveCount(1);
  await picture(editor).click();
  await editor.keyboard.press('Delete');
  await expect(picture(editor)).toHaveCount(0);

  await editor.locator('.rev.named', { hasText: '提出' }).getByRole('button', { name: '開く' }).click();
  await editor.locator('.rev-banner button', { hasText: 'この時点に戻す' }).click();
  await editor.locator('.modal.compare').getByRole('button', { name: 'この内容に戻す' }).click();
  await expect(editor.locator('.rev-banner')).toHaveCount(0);
  await expect(picture(editor)).toHaveCount(1);
  await expect(picture(await open(browser))).toHaveCount(1);
});

test('a question about restoring goes away with the board someone else deletes, and is not asked of the next state opened', async ({ browser }) => {
  const [editor, other] = [await open(browser), await open(browser)];
  const tabs = (page: Page) => page.locator('.board-tabs .board-tab:not(.add)');
  const keep = async (name: string): Promise<void> => {
    await editor.locator('.revisions h4 button', { hasText: '名前を付けて残す' }).click();
    await editor.locator('.rev-form input').fill(name);
    await editor.locator('.rev-form input').press('Enter');
    await expect(editor.locator('.rev.named', { hasText: name })).toHaveCount(1);
  };
  const look = (name: string) => editor.locator('.rev.named', { hasText: name }).getByRole('button', { name: '開く' }).click();
  await keep('提出');
  await editor.locator('.board-tab.add').click();
  await editor.locator('.new-board .kind-card', { hasText: '自由ボード' }).click();
  await editor.locator('.new-board input').fill('照明');
  await editor.locator('.new-board input').press('Enter');
  await expect(tabs(editor)).toHaveCount(2);
  await expect(editor.locator('.rev.named')).toHaveCount(0);
  await keep('客席案');

  await tabs(editor).filter({ hasText: '配置' }).click();
  await look('提出');
  await expect(editor.locator('.rev-banner')).toContainText('「提出」を表示中');
  await editor.locator('.rev-banner button', { hasText: 'この時点に戻す' }).click();
  await expect(editor.locator('.modal.compare')).toBeVisible();
  other.on('dialog', (d) => void d.accept());
  await other.locator('.topbar button', { hasText: 'ボードを削除' }).click();
  await expect(tabs(editor)).toHaveText(['照明']);
  await expect(editor.locator('.modal.compare')).toHaveCount(0);

  await look('客席案');
  await expect(editor.locator('.rev-banner')).toContainText('「客席案」を表示中');
  await expect(editor.locator('.modal.compare')).toHaveCount(0);
});
