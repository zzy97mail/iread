// Two-device conflict smoke: offline edits on two devices must surface a recoverable conflict.
import assert from 'node:assert/strict';
import { chooseCustomOption, launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates an account and changes settings');
const username = `sync-${Date.now()}`;
const password = 'disposable-sync-password';
const browser = await launchBrowser();
try {
  const errors = [];
  const firstCtx = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const first = await firstCtx.newPage();
  first.on('pageerror', e => errors.push(`first: ${e.message}`));
  await first.goto('/');
  await first.getByRole('button', { name: /立即注册/ }).click();
  await first.getByLabel('用户名').fill(username);
  await first.getByLabel('密码').fill(password);
  await first.getByRole('button', { name: '注册并开始阅读' }).click();
  await first.getByRole('heading', { name: '我的书架' }).waitFor();

  const secondCtx = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const second = await secondCtx.newPage();
  second.on('pageerror', e => errors.push(`second: ${e.message}`));
  await second.goto('/');
  await second.getByLabel('用户名').fill(username);
  await second.getByLabel('密码').fill(password);
  await second.getByRole('button', { name: '进入书架', exact: true }).click();
  await second.getByRole('heading', { name: '我的书架' }).waitFor();
  await second.waitForTimeout(500);

  await firstCtx.setOffline(true);
  await secondCtx.setOffline(true);
  // Second device saves first (lower HLC), first device saves later (higher HLC).
  await second.getByRole('button', { name: '我的', exact: true }).click();
  await second.getByRole('button', { name: '阅读设置' }).click();
  await chooseCustomOption(second, '主题', '暖棕');
  await first.getByRole('button', { name: '我的', exact: true }).click();
  await first.getByRole('button', { name: '阅读设置' }).click();
  await chooseCustomOption(first, '主题', '夜间');
  await first.waitForTimeout(300);

  const firstPush = first.waitForResponse(r => r.url().endsWith('/api/sync/push') && r.request().method() === 'POST' && r.ok());
  await firstCtx.setOffline(false);
  await firstPush;
  await first.waitForTimeout(300);

  const secondPush = second.waitForResponse(r => r.url().endsWith('/api/sync/push') && r.request().method() === 'POST' && r.ok());
  await secondCtx.setOffline(false);
  await secondPush;
  await second.waitForTimeout(500);

  await second.getByRole('button', { name: '我的', exact: true }).click();
  await second.getByText('同步冲突').waitFor();
  await second.getByRole('button', { name: '保留本地' }).click();
  await second.getByText('已保留本地版本，正在重新同步').waitFor();
  await second.getByText('同步冲突').waitFor({ state: 'hidden' });
  await second.getByRole('button', { name: '阅读设置' }).click();
  await second.getByRole('heading', { name: '阅读设置' }).waitFor();
  // The keep-local write reaches the UI when the follow-up sync finishes and reloads settings.
  await second.waitForFunction(() => document.querySelector('button[aria-label="主题"]')?.textContent?.includes('暖棕'), null, { timeout: 10000 });
  assert.match(await second.getByRole('button', { name: '主题', exact: true }).innerText(), /暖棕/, 'local setting is kept after recovery');
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: sync conflict visible and keep-local recovery');
} finally {
  await browser.close();
}
