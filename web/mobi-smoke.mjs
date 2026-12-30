// MOBI / AZW3 sample smoke: import, open and render first chapter, then return to shelf.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates an account and imports books');
const browser = await launchBrowser();
try {
  const errors = [];
  const page = await browser.newPage({ baseURL, viewport: { width: 1100, height: 800 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`mobi-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-mobi-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  const files = ['sample-mobi.mobi', 'sample-azw3.azw3'].map(name => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)));
  await page.locator('input[type=file]').setInputFiles(files);
  await page.getByText('已导入 2 本书', { exact: true }).waitFor();
  await page.getByText('已导入 2 本书', { exact: true }).waitFor({ state: 'hidden' });
  for (const format of ['mobi', 'azw3']) {
    await page.locator(`.book-card[data-format="${format}"] .cover`).click();
    await page.locator('foliate-view').waitFor();
    await page.waitForFunction(() => {
      const view = document.querySelector('foliate-view');
      const contents = view?.renderer?.getContents?.() ?? [];
      return contents.some(({ doc }) => doc?.body?.textContent?.includes('沿溪过石桥'));
    }, undefined, { timeout: 15000 });
    assert.ok((await page.locator('.reader-progress').textContent() || '').length > 0);
    await revealReader(page);
    await page.getByRole('button', { name: '返回书架' }).click();
    await page.getByRole('heading', { name: '我的书架' }).waitFor();
  }
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: MOBI and AZW3 samples import and render');
} finally {
  await browser.close();
}
