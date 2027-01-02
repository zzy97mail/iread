// Run only on a fresh, disposable iRead server: this changes the bootstrap password.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseCustomOption, openShelf, launchBrowser } from './test-browser.mjs';

const appVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/, 'Use a disposable local instance');
const initial = 'disposable-admin-password';
const replacement = 'disposable-admin-password-changed';
const name = `test-reader-${Date.now()}`;
const password = 'disposable-reader-password';
const errors = [];
const browser = await launchBrowser();
const button = (root, name) => root.getByRole('button', { name, exact: true });
async function open() {
  const page = await browser.newPage({ baseURL, viewport: { width: 1100, height: 780 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  return page;
}
async function login(page, user, pass) {
  await page.getByLabel('用户名', { exact: true }).fill(user);
  await page.getByLabel('密码', { exact: true }).fill(pass);
  await button(page, '进入书架').click();
}

try {
  const page = await open();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorY), 'none');
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overscrollBehaviorY), 'none');
  await login(page, 'admin', initial);
  await page.getByLabel('当前密码').fill(initial);
  assert.equal(await button(page, '管理控制台').count(), 0);
  await page.getByLabel('新密码', { exact: true }).fill(replacement);
  await page.getByLabel('确认新密码').fill('does-not-match');
  await button(page, '修改密码并重新登录').click();
  await page.getByRole('alert').filter({ hasText: '不一致' }).waitFor();
  await page.getByLabel('确认新密码').fill(replacement);
  await button(page, '修改密码并重新登录').click();
  await button(page, '进入书架').waitFor();
  await login(page, 'admin', replacement);
  await page.waitForFunction(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === '#f5f5f7');
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(245, 245, 247)');
  await button(page, '我的').click();
  await button(page, '存储与缓存').click();
  await page.getByRole('heading', { name: '存储与缓存', exact: true }).waitFor();
  await page.getByText('存储配额', { exact: true }).waitFor();
  await page.getByText('空间构成', { exact: true }).waitFor();
  await page.getByRole('button', { name: '导出账号数据' }).waitFor();
  assert.equal(await page.getByLabel('新目录').count(), 0, 'non-admin storage page has no directory migration');
  assert.equal(await page.getByText('当前账号目录', { exact: true }).count(), 0, 'non-admin storage page has no account path');
  await button(page, '返回我的').click();
  await button(page, '关于 iRead').click();
  const about = page.getByRole('dialog', { name: '关于 iRead' });
  await about.waitFor();
  await about.getByText('当前版本').waitFor();
  await about.getByText(`v${appVersion}`, { exact: true }).waitFor();
  assert.equal(await about.locator('.about-mark img').getAttribute('src'), '/icon.svg');
  await about.getByRole('button', { name: '检查更新' }).click();
  await about.getByText(/当前已是最新版本|发现新版本|检查更新失败/).waitFor();
  await button(about, '关闭').click();
  await button(page, '管理控制台').click();
  const registration = page.getByRole('switch', { name: '自助注册' });
  const initialRegistration = await registration.isChecked();
  async function setRegistration(enabled) {
    if (await registration.isChecked() !== enabled) await registration.click();
    await page.getByRole('switch', { name: '自助注册', checked: enabled }).waitFor();
  }

  const dialog = page.getByRole('dialog');
  const manage = () => button(page, `管理 ${name}`).click();
  const row = page.getByRole('listitem').filter({ hasText: name });
  await button(page, '管理 admin').click();
  assert.equal(await button(dialog, '禁用用户').count(), 0);
  assert.equal(await button(dialog, '删除用户').count(), 0);
  await button(dialog, '取消').click();
  if (!initialRegistration) await setRegistration(true);
  await setRegistration(false);
  try {
    const denied = await page.request.post('/api/auth/register', { data: { username: `${name}-x`, password } });
    assert.equal(denied.status(), 403);
    assert.equal((await denied.json()).error, 'registration_disabled');
    await button(page, '新建用户').click();
    await dialog.getByLabel('用户名').fill(name);
    await dialog.getByLabel('初始密码').fill(password);
    await dialog.getByLabel('配额（GB）').fill('2');
    await button(dialog, '创建用户').click();
    await row.getByText(/\/ 2 GB/).waitFor();
  } finally {
    if (await dialog.isVisible()) await button(dialog, '取消').click();
    await setRegistration(initialRegistration);
  }

  await page.setViewportSize({ width: 375, height: 750 });
  await page.getByLabel('搜索用户名').fill(name);
  assert.equal(await page.locator('.admin-console').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await manage();
  await dialog.getByLabel('配额（GB）').fill('3');
  await button(dialog, '保存修改').click();
  await row.getByText(/\/ 3 GB/).waitFor();
  await manage();
  await button(dialog, '禁用用户').click();
  await button(page.locator('dialog.dialog-panel'), '禁用用户').click();
  await row.getByText('已禁用').waitFor();
  const reader = await open();
  await login(reader, name, password);
  await reader.getByText('账号已被禁用').waitFor();
  await manage();
  await button(dialog, '启用用户').click();
  await row.getByText(/读者 · 正常/).waitFor();
  await login(reader, name, password);
  await openShelf(reader);
  assert.equal(await button(reader, '管理控制台').count(), 0);
  await reader.close();

  await manage();
  await button(dialog, '重置密码').click();
  await button(page.locator('dialog.dialog-panel'), '重置密码').click();
  await dialog.locator('code').waitFor();
  assert.ok((await dialog.locator('code').innerText()).length >= 8);
  await button(dialog, '我已保存').click();
  await row.getByText(/待改密/).waitFor();
  await manage();
  await button(dialog, '删除用户').click();
  const deleteDialog = page.locator('dialog.dialog-panel');
  await deleteDialog.locator('.dialog-input').fill(name);
  await button(deleteDialog, '删除用户').click();
  await page.getByText('没有匹配的用户。').waitFor();
  await button(page, '设备').click();
  await page.getByRole('listitem').filter({ hasText: 'admin' }).first().waitFor();
  await button(page, '存储').click();
  await page.getByText('文件占用').waitFor();
  await page.getByLabel('新目录').waitFor();
  await page.getByRole('heading', { name: '旧后端副本' }).waitFor();
  await page.getByRole('heading', { name: '在线备份' }).waitFor();
  await page.getByRole('button', { name: '检查完整性' }).waitFor();
  await page.getByText(/服务器本地磁盘 ·/).first().waitFor();
  await page.getByRole('heading', { name: '自动备份' }).waitFor();
  await page.getByLabel('启用定时备份').check();
  await page.getByLabel('备份时区').fill('UTC');
  await page.getByRole('button', { name: '保存自动备份策略' }).click();
  await page.getByText('自动备份策略已保存').waitFor();
  await page.getByLabel('启用定时备份').uncheck();
  await page.getByRole('button', { name: '保存自动备份策略' }).click();
  await page.getByText('自动备份策略已保存').waitFor();
  await button(page, '新增后端').click();
  const storageForm = page.getByRole('region', { name: '存储后端配置' });
  await chooseCustomOption(page, '存储类型', '本地磁盘', storageForm);
  await storageForm.getByLabel('本地存储目录').waitFor();
  await chooseCustomOption(page, '存储类型', 'S3 兼容', storageForm);
  await storageForm.getByLabel('S3 访问方式').waitFor();
  await storageForm.getByLabel('开启预签名直下').waitFor();
  await storageForm.getByRole('button', { name: '取消', exact: true }).click();
  await button(page, '审计日志').click();
  await page.getByRole('listitem').filter({ hasText: 'admin_delete_user' }).filter({ hasText: name }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: password change, registration policy, user management, quota, mobile layout, devices, storage, audit');
} finally {
  await browser.close();
}
