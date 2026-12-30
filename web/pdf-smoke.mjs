// SPDX-License-Identifier: AGPL-3.0-only
// Fixed-layout PDF smoke: page progress, selection marks, survival on reopen,
// PDF search, bookmarks and annotation jump from the notes page.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, viewport: { width: 1000, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.status() >= 400) console.warn(response.status(), response.url()); });

  const hasMarks = () => page.waitForFunction(() =>
    document.querySelector('foliate-view')?.renderer?.getContents?.()
      .some(c => c.doc?.querySelectorAll('#iread-pdf-marks > div').length > 0), { timeout: 60000 });
  const waitPdf = () => page.waitForFunction(() =>
    document.querySelector('foliate-view')?.renderer?.getContents?.()
      .some(c => c.doc?.body?.textContent?.includes('River page 1')), { timeout: 60000 });

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`pdf-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-pdf-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('fixtures/lamp.pdf', import.meta.url)));
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden' });
  await page.locator('.book-card .cover').click();
  await page.locator('foliate-view').waitFor();
  await waitPdf();
  await page.locator('.reader-page-header').waitFor();
  assert.match(await page.locator('.reader-page-header').innerText(), /第 1 页/, 'PDF header shows page number');

  // Select the text layer and create an underline/note mark.
  await page.evaluate(() => {
    const view = document.querySelector('foliate-view');
    const doc = view.renderer.getContents().map(c => c.doc).find(d => d?.body?.textContent?.includes('River page 1'));
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('.textLayer'));
    const selection = doc.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    doc.dispatchEvent(new Event('selectionchange'));
  });
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await hasMarks();
  const firstMarkCount = await page.evaluate(() => {
    const view = document.querySelector('foliate-view');
    return view.renderer.getContents().map(c => c.doc).filter(Boolean)
      .reduce((sum, doc) => sum + doc.querySelectorAll('#iread-pdf-marks > div').length, 0);
  });
  assert.ok(firstMarkCount > 0, 'PDF mark overlay exists');

  // Search in the text layer and jump to a result.
  await revealReader(page);
  await page.getByRole('button', { name: '书内搜索', exact: true }).click();
  await page.getByRole('searchbox', { name: '书内搜索' }).fill('River');
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await page.locator('.search-hit').first().waitFor({ timeout: 60000 });
  assert.match(await page.locator('.book-search small').innerText(), /找到 \d+ 处/);
  await page.locator('.search-hit').first().click();
  await page.waitForTimeout(300);
  assert.equal(await page.getByRole('searchbox', { name: '书内搜索' }).count(), 0, 'tools panel closes after search jump');

  // Bookmark follows the PDF page.
  await revealReader(page);
  await page.getByRole('button', { name: '添加当前书签', exact: true }).click();
  await page.getByRole('button', { name: '移除当前书签', exact: true }).waitFor();

  // Reopen the book and confirm persisted marks are rendered without a new click.
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.locator('.book-card .cover').click();
  await page.locator('foliate-view').waitFor();
  await waitPdf();
  await hasMarks();

  // Notes page can jump back to the PDF mark.
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();
  await page.getByRole('button', { name: '我的笔记', exact: true }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  const note = page.locator('.note-item').filter({ hasText: 'River page 1' }).first();
  await note.waitFor();
  await note.getByRole('button', { name: '查看原文', exact: true }).click();
  await page.locator('foliate-view').waitFor();
  await waitPdf();
  await hasMarks();
  assert.match(await page.locator('.reader-page-header').innerText(), /第 1 页/, 'notes jump reopens PDF page');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: PDF page progress, marks, search, bookmark and notes jump');
} finally {
  await browser.close();
}
