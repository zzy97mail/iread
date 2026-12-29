// SPDX-License-Identifier: AGPL-3.0-only
// Account security smoke: user-visible sessions, revoking another device, and login throttling.
import assert from 'node:assert/strict';
import { launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const username = `security-${Date.now()}`;
const password = 'disposable-security-password';
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();

  // Create a second session for the same account from another device.
  const loginResponse = await fetch(new URL('/api/auth/login', baseURL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'security-device-b', 'X-Device-Name': 'Laptop B', 'X-Device-Platform': 'linux' },
    body: JSON.stringify({ username, password, deviceId: 'security-device-b', deviceName: 'Laptop B', platform: 'linux' }),
  });
  assert.equal(loginResponse.status, 200);
  const secondToken = (await loginResponse.json()).token;
  assert.ok(secondToken);

  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '设备与登录', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: '设备与登录' });
  await sheet.waitFor();
  await sheet.locator('.session-item').filter({ hasText: 'Laptop B' }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 2);
  assert.equal(await sheet.locator('.session-item').filter({ hasText: '当前设备' }).getByRole('button', { name: '撤销', exact: true }).count(), 0, 'current device cannot be revoked from the list');
  await sheet.locator('.session-item').filter({ hasText: 'Laptop B' }).getByRole('button', { name: '撤销', exact: true }).click();
  const confirm = page.locator('dialog.dialog-panel');
  await confirm.waitFor();
  await confirm.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByText('已撤销 1 个会话').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 1);
  const me = await fetch(new URL('/api/me', baseURL), { headers: { Authorization: `Bearer ${secondToken}`, 'X-Device-Id': 'security-device-b' } });
  assert.equal(me.status, 401, 'revoked device token is rejected');

  // Throttle repeated wrong passwords for one username+IP after five attempts.
  const throttleUser = `throttle-${Date.now()}`;
  const codes = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await fetch(new URL('/api/auth/login', baseURL), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: throttleUser, password: 'wrong-password' }),
    });
    codes.push(response.status);
    if (attempt === 5) assert.equal(response.status, 429, 'fifth bad login is throttled');
  }
  assert.deepEqual(codes.slice(0, 4), [401, 401, 401, 401]);
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: user devices, session revocation and login throttling');
} finally {
  await browser.close();
}
