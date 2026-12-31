// Data portability smoke: full backup/restore across accounts and self-service account deletion.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openShelf, chooseCustomOption, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates and deletes accounts');
const password = 'disposable-data-password';
const errors = [];
const browser = await launchBrowser();

async function register(page, username) {
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);
}

try {
  const userA = `data-a-${Date.now()}`;
  const ctxA = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 }, acceptDownloads: true });
  const a = await ctxA.newPage();
  a.on('pageerror', e => errors.push(`a: ${e.message}`));
  await register(a, userA);
  const text = '第一章 备份\n' + '备份恢复测试段落，换个账号也应该能读回来。\n'.repeat(30);
  await a.locator('input[type=file]').setInputFiles([{ name: '备份测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) }]);
  await a.getByText('已导入 1 本书', { exact: true }).waitFor();
  await a.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });
  await a.getByRole('button', { name: '阅读《备份测试》', exact: true }).click();
  await a.locator('.txt-reader').waitFor();
  await a.locator('.txt-reader').evaluate(pre => {
    const range = document.createRange();
    range.setStart(pre.firstChild, pre.textContent.indexOf('备份恢复测试'));
    range.setEnd(pre.firstChild, pre.textContent.indexOf('备份恢复测试') + 6);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await a.getByRole('button', { name: '划线', exact: true }).click();
  await revealReader(a);
  await a.getByRole('button', { name: '返回书架' }).click();
  await openShelf(a);
  await a.getByRole('button', { name: '我的', exact: true }).click();
  await a.getByRole('button', { name: '阅读偏好' }).click();
  await a.getByRole('heading', { name: '阅读偏好' }).waitFor();
  await chooseCustomOption(a, '书籍名称来源', '文件名');
  await a.getByRole('button', { name: '我的', exact: true }).click();
  await a.getByRole('button', { name: '数据与备份' }).click();
  const [download] = await Promise.all([
    a.waitForEvent('download'),
    a.getByRole('button', { name: '导出备份' }).click(),
  ]);
  const backupPath = await download.path();
  assert.ok(backupPath, 'backup download exists');
  const backup = await readFile(backupPath);
  assert.ok(backup.length > 100, 'backup is not empty');
  await ctxA.close();

  const userB = `data-b-${Date.now()}`;
  const ctxB = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const b = await ctxB.newPage();
  b.on('pageerror', e => errors.push(`b: ${e.message}`));
  await register(b, userB);
  await b.getByRole('button', { name: '我的', exact: true }).click();
  await b.getByRole('button', { name: '数据与备份' }).click();
  const restored = b.waitForEvent('load', { timeout: 30000 });
  const chooserPromise = b.waitForEvent('filechooser');
  await b.getByRole('button', { name: '恢复备份' }).click();
  await b.locator('dialog.dialog-panel').getByRole('button', { name: '选择备份文件', exact: true }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'backup.iread', mimeType: 'application/zip', buffer: backup });
  await restored;
  await openShelf(b);
  await b.getByText('备份测试', { exact: true }).first().waitFor();
  await b.getByRole('button', { name: '我的笔记' }).click();
  await b.locator('.note-item').first().waitFor();
  assert.ok((await b.locator('.note-item blockquote').first().innerText()).includes('备份恢复测试'));
  await b.getByRole('button', { name: '我的', exact: true }).click();
  await b.getByRole('button', { name: '阅读偏好' }).click();
  await b.getByRole('heading', { name: '阅读偏好' }).waitFor();
  assert.match(await b.getByRole('button', { name: '书籍名称来源', exact: true }).innerText(), /文件名/, 'settings restored from backup');
  await ctxB.close();

  const userC = `data-c-${Date.now()}`;
  const ctxC = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const c = await ctxC.newPage();
  c.on('pageerror', e => errors.push(`c: ${e.message}`));
  await register(c, userC);
  await c.getByRole('button', { name: '我的', exact: true }).click();
  await c.getByRole('button', { name: '账号与安全' }).click();
  await c.getByRole('button', { name: '注销账号' }).click();
  const deleteDialog = c.locator('dialog.dialog-panel');
  await deleteDialog.locator('.dialog-input').fill(password);
  await deleteDialog.getByRole('button', { name: '确认注销', exact: true }).click();
  await c.getByRole('button', { name: /立即注册/ }).waitFor();
  const status = await c.evaluate(async ({ username, pass }) => {
    const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: pass }) });
    return res.status;
  }, { username: userC, pass: password });
  assert.equal(status, 401, 'account is gone after self-service deletion');
  await ctxC.close();
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: full backup/restore across accounts and account deletion');
} finally {
  await browser.close();
}
