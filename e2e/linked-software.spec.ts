import { expect, test } from '@playwright/test';
import { makeDevice, presetOf } from '../src/model/presets';

test('software linked to one that names its host shows the address of that host, with nowhere to type another', async ({ page, request }) => {
  const device = (id: string, p: object) => ({ ...makeDevice(presetOf('pc')!, 0, 0, new Set()), id, text: id, sharedAt: 1, ...p });
  const write = (id: string, kind: string, node: object) =>
    request.put(`/api/boards/${id}`, { headers: { 'If-Match': '*' }, data: { version: 1, id, kind, meta: { title: id, project: 'linked-software' }, nodes: [node], edges: [] } });
  await write('linked-gear', 'system', device('host', { shared: 'host', ip: '10.0.0.1' }));
  await write('linked-naming', 'software', device('app', { shared: 'app', runsOn: 'host' }));
  await write('linked-plain', 'software', device('app', { shared: 'app' }));

  await page.goto('/#/b/linked-plain');
  await page.locator('#canvas').getByText('app', { exact: true }).click({ force: true });
  const inspector = page.locator('.inspector');
  await expect(inspector.getByText('ホスト名 host／IP 10.0.0.1')).toBeVisible();
  await expect(inspector.getByLabel('動作ホストの IP')).toHaveCount(0);
  await expect(inspector.getByRole('option', { name: /指定しない/ })).toHaveCount(0);

  await page.locator('.topbar').getByRole('button', { name: '通信一覧' }).click();
  await page.getByRole('button', { name: /ネットワーク/ }).click();
  const cell = page.locator('td', { hasText: '10.0.0.1' });
  await expect(cell).toBeVisible();
  await expect(cell).not.toHaveClass(/editable/);
});
