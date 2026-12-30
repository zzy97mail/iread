// Library smoke: tags, tag filter, drag-and-drop import, cloud upload and permanent deletion.
import assert from 'node:assert/strict';
import { openShelf, launchBrowser } from './test-browser.mjs';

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
  await openShelf(page);

  const text = name => `第一章 ${name}\n` + `${name}的测试正文，用于验证书库管理。\n`.repeat(20);
  await page.locator('input[type=file]').setInputFiles([
    { name: '标签测试一.txt', mimeType: 'text/plain', buffer: Buffer.from(text('标签测试一')) },
    { name: '标签测试二.txt', mimeType: 'text/plain', buffer: Buffer.from(text('标签测试二')) },
  ]);
  await page.getByText('已导入 2 本书', { exact: true }).waitFor();
  await page.getByText('已导入 2 本书', { exact: true }).waitFor({ state: 'hidden' });

  // Desktop opens per-book actions with a right click.
  await page.locator('.book-card').filter({ hasText: '标签测试一' }).first().click({ button: 'right' });
  const bookSheet = page.getByRole('dialog', { name: '书籍操作' });
  await bookSheet.getByRole('button', { name: /编辑书籍信息/ }).click();
  const dialog = page.getByRole('dialog', { name: '编辑书籍信息' });
  await dialog.waitFor();
  await page.getByLabel('编辑标签').fill('文学，测试');
  await dialog.getByRole('button', { name: '保存' }).click();
  await page.getByText('书籍信息已更新').waitFor();
  await page.getByText('书籍信息已更新').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('group', { name: '标签筛选' }).getByRole('button', { name: '文学', exact: true }).click();
  assert.equal(await page.locator('.book-card').count(), 1, 'tag filter narrows the shelf');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('group', { name: '标签筛选' }).getByRole('button', { name: '全部标签', exact: true }).click();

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

  // Removing only the local cache keeps the shelf entry and cloud blob.
  await page.locator('.book-card').filter({ hasText: '标签测试二' }).first().click({ button: 'right' });
  const localBookSheet = page.getByRole('dialog', { name: '书籍操作' });
  await localBookSheet.getByRole('button', { name: /删除书籍/ }).click();
  const localDelete = page.getByRole('dialog', { name: '删除书籍' });
  await localDelete.getByRole('radio', { name: /仅删除本机缓存/ }).check();
  await localDelete.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByText('已删除本机缓存，云端文件和其他设备不受影响', { exact: true }).waitFor();
  await page.waitForTimeout(400);
  assert.equal(await blobCount(), 3, 'local cache deletion keeps the cloud blob');
  const localBook = page.locator('.book-card').filter({ hasText: '标签测试二' }).first();
  await localBook.waitFor();
  assert.equal(await localBook.getAttribute('data-source'), 'server', 'book remains on shelf as a cloud entry after local cache deletion');
  await localBook.click({ button: 'right' });
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: /下载到本机/ }).waitFor();
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('.book-card').filter({ hasText: '标签测试一' }).first().click({ button: 'right' });
  await bookSheet.getByRole('button', { name: /编辑书籍信息/ }).click();
  await dialog.waitFor();
  const deleted = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/blobs/') && r.ok());
  await dialog.getByRole('button', { name: '删除书籍…' }).click();
  const deleteSheet = page.getByRole('dialog', { name: '删除书籍' });
  await deleteSheet.getByRole('radio', { name: /删除本机缓存和云端/ }).check();
  await deleteSheet.getByRole('button', { name: '确认删除', exact: true }).click();
  await deleted;
  await page.getByText('已删除本机和云端文件，阅读记录已保留', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.body.innerText.includes('标签测试一'));
  assert.equal(await blobCount(), 2, 'cloud blob deleted with the book');
  assert.equal(await page.locator('.app-shell').evaluate(el => getComputedStyle(el).userSelect), 'none', 'app chrome disables native text selection');
  assert.ok(await page.evaluate(() => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.querySelector('.app-shell')?.dispatchEvent(event);
    return event.defaultPrevented;
  }), 'native browser context menu is suppressed');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('group', { name: '书架布局' }).getByRole('button', { name: '四列', exact: true }).click();
  assert.equal(await page.locator('.book-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 4, 'four-column desktop shelf layout');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('group', { name: '排序方式' }).getByRole('button', { name: '作者', exact: true }).click();
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('group', { name: '排序方向' }).getByRole('button', { name: '升序', exact: true }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem('iread.shelfSort')), 'author');
  assert.equal(await page.evaluate(() => localStorage.getItem('iread.shelfSortDir')), 'asc');
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: tags, drag-drop import and permanent book deletion');
} finally {
  await browser.close();
}
