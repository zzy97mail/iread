// Library smoke: tags, tag filter, drag-and-drop import, cloud upload and permanent deletion.
import assert from 'node:assert/strict';
import { launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates an account and uploads data');
const username = `library-${Date.now()}`;
const password = 'disposable-library-password';
const browser = await launchBrowser();
try {
  const errors = [];
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();

  const text = name => `第一章 ${name}\n` + `${name}的测试正文，用于验证书库管理。\n`.repeat(20);
  await page.locator('input[type=file]').setInputFiles([
    { name: '标签测试一.txt', mimeType: 'text/plain', buffer: Buffer.from(text('标签测试一')) },
    { name: '标签测试二.txt', mimeType: 'text/plain', buffer: Buffer.from(text('标签测试二')) },
  ]);
  await page.getByText('已导入 2 本书', { exact: true }).waitFor();
  await page.getByText('已导入 2 本书', { exact: true }).waitFor({ state: 'hidden' });

  // Edit tags and filter by tag.
  await page.locator('.book-card').filter({ hasText: '标签测试一' }).first().getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑书籍信息' });
  await dialog.waitFor();
  await page.getByLabel('编辑标签').fill('文学，测试');
  await dialog.getByRole('button', { name: '保存' }).click();
  await page.getByText('书籍信息已更新').waitFor();
  await page.getByText('书籍信息已更新').waitFor({ state: 'hidden' });
  const tagSelect = page.getByLabel('按标签筛选');
  await tagSelect.waitFor();
  await tagSelect.selectOption({ label: '文学' });
  assert.equal(await page.locator('.book-card').count(), 1, 'tag filter narrows the shelf');
  await tagSelect.selectOption('all');

  // Drag and drop a book onto the shelf.
  const dataTransfer = await page.evaluateHandle((body) => {
    const dt = new DataTransfer();
    dt.items.add(new File([body], '拖拽测试.txt', { type: 'text/plain' }));
    return dt;
  }, text('拖拽测试'));
  await page.locator('.shelf-page').dispatchEvent('drop', { dataTransfer });
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('拖拽测试', { exact: true }).first().waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });

  // Upload files, then remove one book permanently and check server blobs shrink.
  await page.getByText('↻ 同步', { exact: true }).click();
  await page.getByText('同步完成', { exact: true }).waitFor({ timeout: 30000 });
  const blobCount = () => page.evaluate(async () => {
    const token = sessionStorage.getItem('iread.token');
    const res = await fetch('/api/blobs', { headers: { Authorization: `Bearer ${token}` } });
    return (await res.json()).blobs.length;
  });
  assert.equal(await blobCount(), 3, 'three books uploaded');
  await page.locator('.book-card').filter({ hasText: '标签测试一' }).first().getByRole('button', { name: '编辑', exact: true }).click();
  await dialog.waitFor();
  const deleted = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/blobs/') && r.ok());
  await dialog.getByRole('button', { name: '彻底删除' }).click();
  await page.locator('dialog.dialog-panel').getByRole('button', { name: '彻底删除', exact: true }).click();
  await deleted;
  await page.getByText('已彻底删除', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.body.innerText.includes('标签测试一'));
  assert.equal(await blobCount(), 2, 'cloud blob deleted with the book');
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: tags, drag-drop import and permanent book deletion');
} finally {
  await browser.close();
}
