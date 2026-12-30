// SPDX-License-Identifier: AGPL-3.0-only
// Sync diagnostics, offline cache status and full-resync recovery.
import assert from 'node:assert/strict';
import { openShelf, chooseCustomOption, launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`reliability-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-reliability-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles({
    name: '离线状态.txt', mimeType: 'text/plain', buffer: Buffer.from('离线状态测试。\n'.repeat(30)),
  });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden' });

  // The service worker caches the shell and the account page reports it.
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(async () => 'caches' in window && (await caches.keys()).some(key => key.startsWith('iread-web-')), null, { timeout: 20000 });
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByText(/离线应用外壳已缓存/).waitFor({ timeout: 20000 });
  const syncCard = page.locator('.sync-card');
  await syncCard.getByText(/已下载 1 本/).waitFor();
  await syncCard.getByText(/游标 \d+/).waitFor();
  const syncButton = page.getByRole('button', { name: '立即同步', exact: true });
  await syncButton.waitFor();
  await syncButton.click();
  await page.getByText(/待同步 0 条/).waitFor({ timeout: 15000 });

  // An offline edit is visible as pending; recovery pushes it and resumes sync.
  await context.setOffline(true);
  await page.getByRole('button', { name: '阅读偏好', exact: true }).click();
  await page.getByRole('heading', { name: '阅读偏好' }).waitFor();
  await chooseCustomOption(page, '书籍名称来源', '文件名');
  await page.getByRole('button', { name: '返回我的', exact: true }).click();
  await page.getByRole('heading', { name: '我的' }).waitFor();
  await page.getByText(/待同步 [1-9]\d* 条/).waitFor({ timeout: 15000 });
  await context.setOffline(false);
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.includes('重新全量同步'));
    return !!button && !button.disabled;
  });
  await page.getByRole('button', { name: '重新全量同步', exact: true }).click();
  await page.getByText('已重新全量同步', { exact: true }).waitFor({ timeout: 20000 });
  await page.getByText(/待同步 0 条/).waitFor({ timeout: 15000 });

  // Cached boot: a pending /me verification must not block the Home screen.
  let releaseMe = () => {};
  const meGate = new Promise(resolve => { releaseMe = resolve; });
  const mePattern = /\/api\/me$/;
  await page.route(mePattern, async route => { await meGate; await route.continue().catch(() => undefined); });
  await page.reload();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText('正在加载书架…').count(), 0, 'cached data skips the blocking loader');
  releaseMe();
  await page.unroute(mePattern);
  await page.waitForTimeout(200);

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: sync diagnostics, offline cache status and full resync');
} finally {
  await browser.close();
}
