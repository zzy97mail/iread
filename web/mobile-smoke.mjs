// Mobile shell smoke: more menus, dialogs, sliders and narrow-width overflow.
import assert from 'node:assert/strict';
import { launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; this test creates an account and uploads data');
const browser = await launchBrowser();
try {
  const errors = [];
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`mobile-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-mobile-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '全部', exact: true }).evaluate(element => getComputedStyle(element).borderTopWidth), '0px', 'active shelf filter has no grey box');
  assert.equal(await page.getByRole('button', { name: '全部', exact: true }).evaluate(element => getComputedStyle(element).webkitTapHighlightColor), 'rgba(0, 0, 0, 0)', 'browser tap highlight is disabled');

  // Mobile header has one "more" button instead of the desktop action row.
  const shelfMore = page.getByRole('button', { name: '书架操作', exact: true });
  await shelfMore.waitFor();
  assert.equal(await page.getByLabel('排序方式').count(), 0, 'desktop sort select is hidden on mobile');
  assert.equal(await page.getByRole('button', { name: '导入文件夹', exact: true }).count(), 0, 'desktop folder button is hidden on mobile');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  const shelfSheet = page.getByRole('dialog', { name: '书架操作' });
  await shelfSheet.waitFor();
  await shelfSheet.getByRole('button', { name: /导入书籍/ }).waitFor();
  await shelfSheet.getByRole('button', { name: /导入文件夹/ }).waitFor();
  await shelfSheet.getByRole('button', { name: /新建分类/ }).waitFor();
  await shelfSheet.getByRole('group', { name: '排序方式' }).waitFor();
  await shelfSheet.getByRole('group', { name: '书架布局' }).waitFor();

  // Import from the sheet.
  const chooserPromise = page.waitForEvent('filechooser');
  await shelfSheet.getByRole('button', { name: /导入书籍/ }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: '手机测试.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章 手机\n' + '手机端测试。\n'.repeat(20)) });
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('手机测试', { exact: true }).first().waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });

  // Book cards open edit/status/remove with a long press on phones.
  const bookCard = page.locator('.book-card').filter({ hasText: '手机测试' }).first();
  const cardBox = await bookCard.boundingBox();
  assert.ok(cardBox, 'book card has a bounding box');
  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + Math.min(cardBox.height / 2, 90));
  await page.mouse.down();
  await page.waitForTimeout(720);
  await page.mouse.up();
  const bookSheet = page.getByRole('dialog', { name: '书籍操作' });
  await bookSheet.waitFor();
  await bookSheet.getByRole('button', { name: /编辑书籍信息/ }).waitFor();
  await bookSheet.getByRole('button', { name: /标为已读/ }).waitFor();
  await bookSheet.getByRole('button', { name: /删除书籍/ }).waitFor();
  await bookSheet.getByRole('button', { name: '关闭', exact: true }).click();

  await shelfMore.click();
  await page.getByRole('group', { name: '书架布局' }).getByRole('button', { name: '三列', exact: true }).click();
  await page.locator('.shelf-layout-three').waitFor();
  assert.equal(await page.locator('.book-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 3, 'three-column shelf layout');
  await shelfMore.click();
  await page.getByRole('group', { name: '排序方式' }).getByRole('button', { name: '作者', exact: true }).click();
  await shelfMore.click();
  await page.getByRole('group', { name: '排序方向' }).getByRole('button', { name: '升序', exact: true }).click();

  // Create a category through the prompt dialog, then delete it through the confirm dialog.
  await shelfMore.click();
  await page.getByRole('dialog', { name: '书架操作' }).getByRole('button', { name: /新建分类/ }).click();
  const prompt = page.locator('dialog.dialog-panel');
  await prompt.waitFor();
  await prompt.locator('.dialog-input').fill('手机分类');
  await prompt.getByRole('button', { name: '创建', exact: true }).click();
  await page.getByRole('button', { name: '打开分类：手机分类', exact: true }).waitFor();
  await page.locator('.category-card').filter({ hasText: '手机分类' }).first().click({ button: 'right' });
  const categorySheet = page.getByRole('dialog', { name: '分类操作' });
  await categorySheet.getByRole('button', { name: /新建子分类/ }).click();
  const childPrompt = page.locator('dialog.dialog-panel');
  await childPrompt.waitFor();
  await childPrompt.locator('.dialog-input').fill('手机子分类');
  await childPrompt.getByRole('button', { name: '创建', exact: true }).click();
  assert.equal(await page.locator('.book-grid .category-card').count(), 1, 'category folder and unclassified book share one grid');
  assert.equal(await page.locator('.book-grid .book-card').count(), 1, 'unclassified book is next to the folder');
  const moveCard = page.locator('.book-card').first();
  const moveBox = await moveCard.boundingBox();
  assert.ok(moveBox, 'book card has a bounding box');
  await page.mouse.move(moveBox.x + moveBox.width / 2, moveBox.y + Math.min(moveBox.height / 2, 90));
  await page.mouse.down();
  await page.waitForTimeout(720);
  await page.mouse.up();
  const cardMoveSheet = page.getByRole('dialog', { name: '书籍操作' });
  await cardMoveSheet.getByRole('button', { name: /移动到分类/ }).click();
  const picker = page.getByRole('dialog', { name: '移动到分类' });
  await picker.waitFor();
  await picker.getByRole('button', { name: '手机子分类', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.book-card'));
  await page.getByText('共 1 本', { exact: true }).waitFor();
  await shelfMore.click();
  await page.getByRole('dialog', { name: '书架操作' }).getByRole('button', { name: /分类管理/ }).click();
  const manager = page.getByRole('dialog', { name: '分类管理' });
  await manager.getByRole('heading', { name: '分类管理' }).waitFor();
  await manager.getByText('2 个分类', { exact: true }).waitFor();
  await manager.getByText('手机子分类', { exact: true }).waitFor();
  await manager.getByRole('button', { name: '搜索分类', exact: true }).click();
  await manager.getByRole('textbox', { name: '搜索分类' }).fill('子');
  assert.equal(await manager.getByText('手机子分类', { exact: true }).count(), 1, 'category search finds nested category');
  await manager.getByRole('textbox', { name: '搜索分类' }).fill('');
  await manager.getByRole('button', { name: '收起全部', exact: true }).click();
  assert.equal(await manager.getByText('手机子分类', { exact: true }).count(), 0, 'collapse all hides child categories');
  await manager.getByRole('button', { name: '展开全部', exact: true }).click();
  await manager.getByText('手机子分类', { exact: true }).waitFor();
  await manager.getByRole('button', { name: '返回书架', exact: true }).click();
  await page.locator('.category-card').filter({ hasText: '手机分类' }).first().click({ button: 'right' });
  await categorySheet.getByRole('button', { name: /删除分类/ }).click();
  const confirm = page.locator('dialog.dialog-panel');
  await confirm.waitFor();
  await confirm.getByRole('button', { name: '删除分类', exact: true }).click();
  await page.waitForFunction(() => !document.body.innerText.includes('手机分类'));

  // Notes export lives in the title menu; empty data disables the items.
  await page.getByRole('button', { name: '我的笔记', exact: true }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  await page.getByRole('button', { name: '笔记操作', exact: true }).click();
  const notesSheet = page.getByRole('dialog', { name: '笔记操作' });
  await notesSheet.waitFor();
  const noteMarkdown = notesSheet.getByRole('button', { name: /导出 Markdown/ });
  await noteMarkdown.waitFor();
  assert.equal(await noteMarkdown.isDisabled(), true, 'empty notes export is disabled');
  await notesSheet.getByRole('button', { name: /导出 CSV/ }).waitFor();
  await notesSheet.getByRole('button', { name: /导出 JSON/ }).waitFor();
  await notesSheet.getByRole('button', { name: '关闭', exact: true }).click();

  // Stats export lives in the title menu too.
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByText('累计阅读时长').waitFor();
  await page.getByRole('button', { name: '统计操作', exact: true }).click();
  const statsSheet = page.getByRole('dialog', { name: '统计操作' });
  await statsSheet.waitFor();
  await statsSheet.getByRole('button', { name: /导出 CSV/ }).waitFor();
  await statsSheet.getByRole('button', { name: /导出 JSON/ }).waitFor();
  await statsSheet.getByRole('button', { name: '关闭', exact: true }).click();

  // Settings sliders are tall enough for touch and stay inside the viewport.
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '阅读设置' }).click();
  await page.getByRole('heading', { name: '阅读设置' }).waitFor();
  const ranges = page.locator('.setting-item.setting-range input[type=range]');
  assert.ok(await ranges.count() >= 3, 'three range settings exist');
  const slider = await ranges.first().boundingBox();
  assert.ok(slider && slider.height >= 44, 'slider touch height is at least 44px');
  await page.getByLabel('首行缩进').waitFor();
  assert.equal(await noOverflow(), true, '390px settings has no horizontal overflow');

  // Narrow phone: pages must not overflow horizontally.
  await page.setViewportSize({ width: 320, height: 780 });
  await page.getByRole('button', { name: '我的书架', exact: true }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  assert.equal(await noOverflow(), true, '320px shelf has no horizontal overflow');
  await page.getByRole('button', { name: '我的笔记', exact: true }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  assert.equal(await noOverflow(), true, '320px notes has no horizontal overflow');
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByText('累计阅读时长').waitFor();
  assert.notEqual(await page.locator('.rs-cards').first().evaluate(element => getComputedStyle(element).rowGap), '0px', 'stats cards have spacing');
  assert.equal(await noOverflow(), true, '320px stats has no horizontal overflow');
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('heading', { name: '我的' }).waitFor();
  assert.equal(await noOverflow(), true, '320px account has no horizontal overflow');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: mobile more sheets, dialogs, sliders and 320px layout');
} finally {
  await browser.close();
}
