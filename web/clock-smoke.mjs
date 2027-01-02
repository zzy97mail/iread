// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { openShelf, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ baseURL, timezoneId: 'Asia/Shanghai' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.goto('/');
  await click('还没有账户？立即注册');
  await page.getByLabel('用户名').fill('clock-' + Date.now());
  await page.getByLabel('密码').fill('disposable-clock-password');
  await click('注册并开始阅读');
  await openShelf(page);
  await page.getByText('↻ 同步', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await page.getByText('离线 · 等待联网').waitFor();
  await page.clock.install({ time: new Date('2026-01-30T23:58:00+08:00') });
  await page.clock.pauseAt(new Date('2026-01-30T23:59:15+08:00'));
  await page.locator('input[type=file]').setInputFiles({ name: '计时.txt', mimeType: 'text/plain', buffer: Buffer.from('时光\n'.repeat(300)) });
  await click('阅读《计时》');
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.clock.runFor(150000); // 45 + 75 seconds; last 30 seconds idle
  await page.keyboard.press('PageDown');
  await page.clock.runFor(5000);
  await revealReader(page);
  await page.clock.runFor(20000); // tool panel time must not count
  await click('返回书架');
  await page.clock.resume(); // Dexie liveQuery schedules its first query via a timer.
  await click('阅读统计');
  await page.locator('.rs-scope-tabs').getByRole('button', { name: '月', exact: true }).click();
  await page.locator('.rs-total strong[title="125 秒"]').waitFor({ timeout: 5000 }).catch(async () => {
    throw new Error(`Expected 125 seconds, got ${await page.locator('body').innerText()}; ${errors}`);
  });
  assert.match(await page.locator('.rs-calendar [aria-current=date]').getAttribute('aria-label'), /2026-01-31，阅读 1 分钟/);
  await page.locator('.rs-calendar [aria-label^="2026-01-30，阅读 45 秒"]').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: reading clock checkpoints, midnight split, idle pause, keyboard resume and tool panel pause');
} finally { await browser.close(); }
