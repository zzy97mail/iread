// SPDX-License-Identifier: AGPL-3.0-only
// Large upload regression: a lost chunk response must resume from the server's
// acknowledged offset, and the progress state must be visible while uploading.
import assert from 'node:assert/strict';
import { openShelf, launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ baseURL, viewport: { width: 1100, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`upload-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-upload-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);

  const offsets = [];
  let failedFirstChunk = false;
  await page.route(url => /^\/api\/uploads\/[^/]+$/.test(url.pathname), async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const offset = Number(new URL(route.request().url()).searchParams.get('offset') || 0);
    offsets.push(offset);
    if (!failedFirstChunk && offset === 0) {
      failedFirstChunk = true;
      // Let the UI paint progress before the response is lost.
      await page.waitForTimeout(700);
      const stored = await route.fetch();
      assert.ok(stored.ok(), `first chunk status ${stored.status()}`);
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  const bytes = 5 * 1024 * 1024 + 17;
  await page.locator('input[type=file]').setInputFiles({ name: '断点续传.txt', mimeType: 'text/plain', buffer: Buffer.alloc(bytes, 65) });
  const book = page.getByRole('button', { name: '阅读《断点续传》' });
  await book.waitFor();
  await page.getByText('↻ 同步', { exact: true }).click();
  await page.locator('.upload-progress').waitFor();
  assert.match(await page.locator('.upload-progress').innerText(), /正在上传《断点续传》/);
  await page.locator('.sync-error').filter({ hasText: '未同步内容已保留' }).waitFor();
  assert.equal(await page.locator('.upload-progress').count(), 0, 'progress disappears after the failed sync');
  await page.getByRole('button', { name: '重试同步', exact: true }).click();
  await page.getByRole('button', { name: '↻ 同步', exact: true }).waitFor({ timeout: 30000 });
  assert.equal(offsets.filter(offset => offset === 0).length, 1, 'the failed chunk is not resent after resume');
  assert.ok(offsets.some(offset => offset === 4 * 1024 * 1024), 'resume starts at the server-acknowledged chunk boundary');
  assert.ok(offsets.every(offset => offset % (4 * 1024 * 1024) === 0), 'all retried chunks are aligned to the session chunk size');
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: upload session progress and lost-chunk resume');
} finally {
  await browser.close();
}
