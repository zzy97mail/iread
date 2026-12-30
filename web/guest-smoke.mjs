// Guest mode smoke: use the local library without an account, then register and merge.
import assert from 'node:assert/strict';
import { launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates an account and uploads data');
const username = `guest-${Date.now()}`;
const password = 'disposable-guest-password';
const browser = await launchBrowser();
try {
  const errors = [];
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  await page.getByRole('button', { name: '先不登录，本地阅读', exact: true }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  const text = '第一章 离线\n' + '本地阅读测试段落，登录之后应该完整保留。\n'.repeat(30);
  await page.locator('input[type=file]').setInputFiles([{ name: '离线测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) }]);
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '阅读《离线测试》', exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.txt-reader').evaluate(pre => {
    const range = document.createRange();
    range.setStart(pre.firstChild, pre.textContent.indexOf('本地阅读测试'));
    range.setEnd(pre.firstChild, pre.textContent.indexOf('本地阅读测试') + 6);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '登录以同步' }).click();
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.getByText('离线测试', { exact: true }).first().waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('iread.guest')), null, 'guest mode flag cleared after merge');
  await page.getByRole('button', { name: '我的笔记' }).click();
  await page.locator('.note-item').first().waitFor();
  assert.ok((await page.locator('.note-item blockquote').first().innerText()).includes('本地阅读测试'));
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: guest local library and account merge');
} finally {
  await browser.close();
}
