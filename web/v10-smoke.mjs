// v0.10 feature smoke: interface font, highlight colors, notes jump-to-source, e-ink refresh interval.
// Run only against a disposable local instance (creates an account and uploads data).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openShelf, chooseCustomOption, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; the test creates and syncs an account and books');
const password = 'disposable-v10-password';
const username = `v10-${Date.now()}`;
const health = await fetch(new URL('/api/health', baseURL));
assert.equal(health.status, 200);
const browser = await launchBrowser();
try {
  const errors = [];
  const context = await browser.newContext({ baseURL, viewport: { width: 1200, height: 820 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);

  const text = '第一章 开端\n' + '这是一段原创的阅读测试文字。\n'.repeat(120) + '第二章 继续\n' + '河流流向远方。\n'.repeat(160) + '河流[末页].';
  await page.locator('input[type=file]').setInputFiles([{ name: '标注测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) }]);
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });

  // 1) interface font: upload a real font, select it as 界面字体, it applies to the app shell.
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '字体管理' }).click();
  await page.getByRole('heading', { name: '字体管理' }).waitFor();
  const defaultShell = await page.locator('.app-shell').evaluate(el => getComputedStyle(el).fontFamily);
  assert.ok(!/iRead-/.test(defaultShell), 'shell uses system font by default');
  const fontPath = process.env.IREAD_TEST_FONT || (process.platform === 'win32'
    ? 'C:/Windows/Fonts/arial.ttf'
    : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
  assert.ok(existsSync(fontPath), `测试字体不存在：${fontPath}（可用 IREAD_TEST_FONT 指定）`);
  const fontName = basename(fontPath, extname(fontPath));
  await page.locator('input[type=file][accept*=".ttf"]').setInputFiles(fontPath);
  await page.getByText(`已导入字体 ${fontName}`).waitFor();
  await chooseCustomOption(page, '界面字体', fontName);
  await page.waitForFunction(() => /iRead-/.test(getComputedStyle(document.querySelector('.app-shell')).fontFamily));
  await page.waitForTimeout(400);
  assert.match(await page.locator('.app-shell').evaluate(el => getComputedStyle(el).fontFamily), /iRead-/, 'ui font applied to shell');

  // 2) e-ink refresh interval lives in the reader's More panel and persists.
  await page.getByRole('button', { name: '我的书架', exact: true }).first().click();
  await page.locator('.book-card').first().locator('.cover').click();
  await page.locator('.txt-reader').waitFor();
  await revealReader(page);
  let menu = page.locator('.reader-menu');
  await menu.getByRole('tab', { name: '更多设置', exact: true }).click();
  await page.getByLabel('墨水屏适配').check();
  await chooseCustomOption(page, '墨水屏刷新间隔', '每 4 页', menu);
  await menu.getByRole('button', { name: '完成', exact: true }).click();
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.reload();
  await openShelf(page);
  assert.match(await page.locator('.app-shell').evaluate(el => getComputedStyle(el).fontFamily), /iRead-/, 'ui font survives reload');
  await page.locator('.book-card').first().locator('.cover').click();
  await page.locator('.txt-reader').waitFor();
  await revealReader(page);
  menu = page.locator('.reader-menu');
  await menu.getByRole('tab', { name: '更多设置', exact: true }).click();
  assert.match(await page.getByRole('button', { name: '墨水屏刷新间隔', exact: true }).innerText(), /每 4 页/, 'e-ink refresh interval persists');
  await menu.getByRole('button', { name: '完成', exact: true }).click();

  // 3) reader: pick the rose swatch, highlight, verify the colored registry, then reload.
  const selectText = async (needle, length) => page.locator('.txt-reader').evaluate((pre, [text, len]) => {
    const start = pre.textContent.indexOf(text);
    const range = document.createRange();
    range.setStart(pre.firstChild, start);
    range.setEnd(pre.firstChild, start + len);
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  }, [needle, length]);
  await selectText('河流流向远方', 6);
  await page.getByRole('button', { name: '玫瑰', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '玫瑰', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await page.waitForFunction(() => CSS.highlights.get('iread-line-rose')?.size === 1);
  assert.equal(await page.evaluate(() => CSS.highlights.get('iread-lines')?.size), 0, 'no gold highlight for a rose mark');
  // second highlight with default gold.
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await selectText('原创的阅读测试', 5);
  await page.getByRole('button', { name: '琥珀', exact: true }).click();
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await page.waitForFunction(() => CSS.highlights.get('iread-lines')?.size === 1);
  // reload keeps colors
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.locator('.book-card').first().locator('.cover').click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForFunction(() => CSS.highlights.get('iread-line-rose')?.size === 1 && CSS.highlights.get('iread-lines')?.size === 1);
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();

  // 4) notes page: colors exposed, "查看原文" opens the reader at the annotation.
  await page.getByRole('button', { name: '我的笔记' }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  await page.locator('.note-item').first().waitFor();
  assert.equal(await page.locator('.note-item').count(), 2);
  assert.ok(await page.locator('.note-item[data-color="rose"] .note-locate').isVisible(), 'rose note has locate button');
  // "查看原文" on the rose mark: the reader opens and the mark is revealed in place.
  await page.locator('.note-item[data-color="rose"] .note-locate').click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForFunction(() => CSS.highlights.get('iread-match')?.size === 1);
  const scrolled = await page.locator('.txt-reader-scroll').evaluate(scroller => scroller.scrollTop);
  assert.ok(scrolled > 0, 'reader scrolled to the annotation position');
  const revealed = await page.evaluate(() => {
    const pre = document.querySelector('.txt-reader');
    const hit = CSS.highlights.get('iread-match');
    const range = [...(hit ?? [])][0];
    return range ? range.toString() : '';
  });
  assert.ok(revealed.includes('河流流向远方'), `revealed text is the annotated passage, got: ${revealed}`);
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();

  // 5) the same "查看原文" jump for a streamed EPUB mark: annotate chapter one, move away, reopen.
  await page.getByRole('button', { name: '我的书架', exact: true }).first().click();
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles([fileURLToPath(new URL('./fixtures/smoke-reader.epub', import.meta.url))]);
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });
  await page.locator('.book-card').filter({ hasText: 'iRead smoke fixture' }).locator('.cover').click();
  const frameWith = async text => {
    for (let i = 0; i < 80; i++) {
      for (const frame of page.frames().filter(frame => frame !== page.mainFrame())) {
        if (await frame.getByRole('heading', { name: text, exact: true }).isVisible().catch(() => false)) return frame;
      }
      await page.waitForTimeout(100);
    }
    throw new Error(`EPUB did not show ${text}`);
  };
  const one = await frameWith('Smoke test chapter one');
  await one.getByText('The study lamp is on.', { exact: true }).evaluate(node => {
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const selection = node.ownerDocument.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
  });
  await page.getByRole('button', { name: '划线', exact: true }).click();
  const overlayCount = async count => page.waitForFunction(expected => {
    const view = document.querySelector('foliate-view');
    return view?.renderer?.getContents?.()[0]?.overlayer?.element?.childElementCount === expected;
  }, count);
  await overlayCount(1);
  await page.keyboard.press('PageDown');
  await frameWith('Smoke test chapter two');
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.getByRole('button', { name: '我的笔记' }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  await page.locator('.note-item').filter({ hasText: 'The study lamp is on.' }).locator('.note-locate').click();
  await frameWith('Smoke test chapter one');
  await overlayCount(1);
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: v0.10 ui font, highlight colors, notes locate, e-ink refresh setting');
} finally {
  await browser.close();
}
