// SPDX-License-Identifier: AGPL-3.0-only
// Reading UI: clean reading state, center-tap top/bottom menus, page chrome,
// per-book theme, live appearance, custom selects, large sliders and note composer.
import assert from 'node:assert/strict';
import { openShelf, chooseCustomOption, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const title = '界面测试';
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true });
  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, 'getBattery', {
        configurable: true,
        value: () => Promise.resolve({ level: 0.73, charging: false }),
      });
    } catch { /* browsers without Battery API can still run the UI */ }
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const setRange = async (locator, value) => {
    await locator.evaluate((element, next) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(element, String(next));
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  };

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`reader-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-reader-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);
  // Login survives closing the tab/page (persistent token, not session-only).
  const reopened = await context.newPage();
  await reopened.goto('/');
  await openShelf(reopened);
  await reopened.close();
  const text = '第一章 测试\n\n' + '阅读界面测试文本，菜单与信息应该安静而清楚。\n'.repeat(160);
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: `阅读《${title}》`, exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.reader-layer.is-opening'));
  await page.waitForTimeout(80);

  // While reading there is only content, page header and page footer.
  await page.locator('.reader-page-header .left').filter({ hasText: '第一章 测试' }).waitFor();
  await page.locator('.reader-page-header .right').filter({ hasText: '73%' }).waitFor();
  await page.waitForFunction(() => /^\d{2}:\d{2}$/.test(document.querySelector('.reader-page-footer .left')?.textContent || ''));
  assert.equal(await page.locator('.reader-bar').isHidden(), true, 'top bar is hidden while reading');
  assert.equal(await page.locator('.reader-menu').count(), 0, 'bottom menu is hidden while reading');
  assert.equal(await page.locator('.reader-reveal').count(), 0, 'there is no floating reveal button');
  assert.equal(await page.locator('.reader-title').count(), 0, 'top bar no longer owns the title');
  await page.locator('.reader-page-header').waitFor({ state: 'visible' });
  await page.locator('.reader-page-footer').waitFor({ state: 'visible' });

  // A center tap reveals the top bar and the bottom menu together.
  const menu = page.locator('.reader-menu');
  const bar = page.locator('.reader-bar');
  const touchBox = await page.locator('.txt-reader-scroll').boundingBox();
  assert.ok(touchBox);
  await page.touchscreen.tap(touchBox.x + touchBox.width / 2, touchBox.y + touchBox.height / 2);
  await menu.waitFor();
  await bar.waitFor({ state: 'visible' });
  assert.equal(await page.locator('.reader-menu-backdrop').evaluate(element => getComputedStyle(element).position), 'fixed');
  await page.getByRole('button', { name: '返回书架', exact: true }).waitFor();
  await page.getByRole('button', { name: '书内搜索', exact: true }).waitFor();
  await page.getByRole('button', { name: '添加当前书签', exact: true }).waitFor();
  await page.getByRole('button', { name: '更多', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '阅读工具', exact: true }).count(), 0, 'old tools button is gone');
  assert.equal(await page.getByRole('button', { name: '目录', exact: true }).count(), 0, 'TOC is in the bottom menu');
  const tabs = await menu.getByRole('tab').allInnerTexts();
  assert.deepEqual(tabs, ['目录', '笔记', '进度', '显示', '更多设置']);
  assert.equal(await menu.getByRole('tab', { name: '显示', exact: true }).getAttribute('aria-selected'), 'true');
  const tts = page.getByRole('button', { name: '听书', exact: true });
  await tts.waitFor();
  const menuBox = await menu.boundingBox();
  const ttsBox = await tts.boundingBox();
  assert.ok(menuBox && ttsBox);
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  assert.ok(Math.abs(menuBox.height - viewportHeight * 0.45) <= 2, `bottom menu is 45% of the page height (${menuBox.height} vs ${viewportHeight * 0.45})`);
  assert.ok(ttsBox.y + ttsBox.height <= menuBox.y, 'TTS floats outside and above the menu');
  const ttsRightGap = (menuBox.x + menuBox.width) - (ttsBox.x + ttsBox.width);
  assert.ok(ttsRightGap >= 10 && ttsRightGap <= 24, 'TTS has breathing room from the screen edge');

  // The top-right more button has its own small popover; the bottom menu stays outside it.
  await page.getByRole('button', { name: '更多', exact: true }).click();
  const more = page.getByRole('menu', { name: '更多操作' });
  await more.getByRole('menuitem', { name: /全屏阅读|退出全屏|沉浸阅读/ }).waitFor();
  assert.equal(await more.getByRole('tab').count(), 0, 'more popover does not contain the bottom menu tabs');
  assert.equal(await menu.getByRole('tab').count(), 5, 'bottom tabs remain independent');
  await page.mouse.click(12, 240);
  await more.waitFor({ state: 'hidden' });

  // A center tap while the menu is open closes both parts again; page chrome stays.
  const textBox = await page.locator('.txt-reader-scroll').boundingBox();
  assert.ok(textBox);
  const scrollBeforeCenter = await page.locator('.txt-reader-scroll').evaluate(element => element.scrollTop);
  await page.mouse.click(textBox.x + textBox.width / 2, textBox.y + textBox.height / 2);
  await bar.waitFor({ state: 'hidden' });
  await menu.waitFor({ state: 'hidden' });
  await page.locator('.reader-page-header').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.txt-reader-scroll').evaluate(element => element.scrollTop), scrollBeforeCenter, 'closing the menu does not turn a page');
  await page.waitForTimeout(450);
  // A tap just inside the center safe zone opens the menu, never flips the page.
  await page.touchscreen.tap(textBox.x + textBox.width * 0.32, textBox.y + textBox.height / 2);
  await menu.waitFor();
  assert.equal(await page.locator('.txt-reader-scroll').evaluate(element => element.scrollTop), scrollBeforeCenter, 'center-zone tap does not flip a page');
  await page.mouse.click(textBox.x + textBox.width / 2, textBox.y + textBox.height / 2);
  await menu.waitFor({ state: 'hidden' });
  await page.waitForTimeout(220);

  // Bookmark toggle and search sheet.
  await revealReader(page);
  await bar.waitFor({ state: 'visible' });
  await menu.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '添加当前书签', exact: true }).click();
  await page.getByRole('button', { name: '移除当前书签', exact: true }).waitFor();
  await page.getByRole('button', { name: '移除当前书签', exact: true }).click();
  await page.getByRole('button', { name: '添加当前书签', exact: true }).waitFor();
  await page.getByRole('button', { name: '书内搜索', exact: true }).click();
  await page.getByRole('searchbox', { name: '书内搜索' }).waitFor();
  await menu.getByRole('button', { name: '完成', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
  await bar.waitFor({ state: 'hidden' });

  // Live appearance changes without recreating the TXT view.
  await revealReader(page);
  await menu.getByRole('tab', { name: '显示', exact: true }).click();
  assert.equal(await menu.getByRole('tab', { name: '显示', exact: true }).evaluate(element => getComputedStyle(element).outlineStyle), 'none', 'pointer tap does not leave a focus ring');
  await page.evaluate(() => { document.querySelector('.txt-reader').dataset.readerSmoke = 'keep'; });
  await setRange(menu.getByLabel('字号'), 22);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.txt-reader')).fontSize === '22px');
  assert.equal(await page.locator('.txt-reader').evaluate(element => element.dataset.readerSmoke), 'keep', 'font change keeps the reader view');
  await setRange(menu.getByLabel('字重'), 700);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.txt-reader')).fontWeight === '700');
  assert.match(await menu.locator('.big-range-value').first().innerText(), /%$/, 'slider value is shown inside the thumb');
  // Slider thumb and track are custom-styled, not a native compact control.
  assert.ok(await menu.getByLabel('字号').evaluate(element => element.getBoundingClientRect().height >= 44), 'font slider has a large touch track');
  await menu.getByRole('button', { name: '主题：夜间', exact: true }).click();
  await page.locator('.reader-shell.theme-night').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content')), '#181818');
  await chooseCustomOption(page, '本书主题', '暖棕');
  await page.locator('.reader-shell.theme-sepia').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content')), '#f5eee2');
  await setRange(menu.getByLabel('阅读亮度'), 80);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.reader-canvas')).filter.includes('brightness'));

  // Progress tab jumps the current book and shows the elapsed/remaining estimate.
  await menu.getByRole('tab', { name: '进度', exact: true }).click();
  const timeEstimate = menu.getByRole('group', { name: '阅读时间估计' });
  await timeEstimate.waitFor();
  await timeEstimate.getByText('已读', { exact: true }).waitFor();
  await timeEstimate.getByText('预计还需', { exact: true }).waitFor();
  assert.match(await timeEstimate.innerText(), /按当前进度和阅读速度估算/);
  await setRange(menu.getByLabel('阅读进度'), 50);
  await page.waitForFunction(() => parseInt(document.querySelector('.reader-progress')?.textContent || '0', 10) > 0);
  assert.ok(await page.locator('.txt-reader-scroll').evaluate(element => element.scrollTop > 0), 'progress slider seeks the TXT reader');

  // More settings use custom selects and configure the page header/footer live.
  await menu.getByRole('tab', { name: '更多设置', exact: true }).click();
  for (const label of ['左右边距', '上边距', '下边距']) {
    assert.equal(await menu.getByLabel(label).getAttribute('min'), '0', `${label} starts from zero`);
  }
  await chooseCustomOption(page, '页头中部', '书名');
  await page.waitForFunction(expected => document.querySelector('.reader-page-header .center')?.textContent === expected, title);
  await chooseCustomOption(page, '页脚右侧', '进度');
  await page.waitForFunction(() => /^\d+%$/.test(document.querySelector('.reader-page-footer .right')?.textContent || ''));
  assert.equal(await menu.locator('select').count(), 0, 'reader menu has no native select');
  await menu.getByRole('button', { name: '完成', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });

  // Selection -> small note composer -> notes tab.
  await page.locator('.txt-reader').evaluate(pre => {
    const start = pre.textContent.indexOf('阅读界面测试文本');
    const range = document.createRange();
    range.setStart(pre.firstChild, start);
    range.setEnd(pre.firstChild, start + 8);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole('button', { name: '写笔记', exact: true }).click();
  const compose = page.getByRole('dialog', { name: '写笔记' });
  await compose.getByRole('textbox', { name: '写下此刻的想法' }).fill('阅读器笔记测试');
  await compose.getByRole('button', { name: '保存笔记', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
  await revealReader(page);
  await page.getByRole('tab', { name: '笔记', exact: true }).click();
  await menu.getByText('阅读器笔记测试', { exact: true }).waitFor();
  await menu.getByRole('button', { name: '完成', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });

  // Per-book theme and page chrome configuration survive reopening.
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();
  await openShelf(page);
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content')), '#121212');
  await page.getByRole('button', { name: `阅读《${title}》`, exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-shell.theme-sepia').waitFor();
  await page.locator('.reader-page-header .center').filter({ hasText: title }).waitFor();
  await page.waitForFunction(() => /^\d+%$/.test(document.querySelector('.reader-page-footer .right')?.textContent || ''));
  assert.equal(await page.locator('.reader-bar').isHidden(), true, 'reopened book starts clean too');
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();

  // Browser back closes the reader to the shelf; reader preferences survive reload.
  await page.getByRole('button', { name: `阅读《${title}》`, exact: true }).click();
  await revealReader(page);
  await menu.getByRole('tab', { name: '显示', exact: true }).click();
  await setRange(menu.getByLabel('行距'), 1.9);
  await page.waitForFunction(() => document.querySelector('.txt-reader')?.style.lineHeight === '1.9');
  await page.evaluate(() => history.back());
  await menu.waitFor({ state: 'hidden' });
  await page.locator('.reader-shell').waitFor();
  await page.evaluate(() => history.back());
  await openShelf(page);
  await page.reload();
  await openShelf(page);
  await page.getByRole('button', { name: `阅读《${title}》`, exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.txt-reader')).fontSize === '22px');
  assert.equal(await page.locator('.txt-reader').evaluate(element => element.style.lineHeight), '1.9', 'reading settings persist locally');
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();

  // Reading appearance is owned by the reader; the global preference page must not duplicate it.
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '阅读偏好', exact: true }).click();
  await page.getByRole('heading', { name: '阅读偏好' }).waitFor();
  await page.getByRole('button', { name: '书籍名称来源', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '主题', exact: true }).count(), 0, 'theme is not duplicated in global settings');
  assert.equal(await page.getByRole('button', { name: '字号', exact: true }).count(), 0, 'font size is not duplicated in global settings');
  assert.equal(await page.getByRole('button', { name: '页头左侧', exact: true }).count(), 0, 'page chrome is not duplicated in global settings');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: clean reading state, center-tap menus, page chrome, custom selects, sliders, per-book theme and note composer');
} finally {
  await browser.close();
}
