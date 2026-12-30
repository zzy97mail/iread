// SPDX-License-Identifier: AGPL-3.0-only
// Reading outputs: TTS text extraction, share card, Obsidian export and annual report.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { strFromU8, unzipSync } from 'fflate';
import { chooseCustomOption, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 }, acceptDownloads: true });
  await context.addInitScript(() => {
    window.__spoken = [];
    const fake = {
      speak(utterance) {
        window.__spoken.push(utterance.text);
        window.setTimeout(() => utterance.onend?.(), 20);
      },
      cancel() {},
      pause() {},
      resume() {},
      getVoices() { return []; },
    };
    try { Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true }); }
    catch {
      if (window.speechSynthesis) {
        window.speechSynthesis.speak = fake.speak;
        window.speechSynthesis.cancel = fake.cancel;
      }
    }
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`content-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-content-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();

  const text = '第一章 开始\n\n阅读让时间留下痕迹。\n' + '这是用于年度报告和分享卡片的测试文本。\n'.repeat(30);
  await page.locator('input[type=file]').setInputFiles({ name: '年度内容.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '阅读《年度内容》' }).click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForTimeout(1300);

  await page.locator('.txt-reader').evaluate(pre => {
    const range = document.createRange();
    const start = pre.textContent.indexOf('阅读让时间留下痕迹');
    range.setStart(pre.firstChild, start);
    range.setEnd(pre.firstChild, start + 9);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await revealReader(page);
  await page.getByRole('tab', { name: '笔记', exact: true }).click();
  await page.getByText('标注 · 1', { exact: true }).waitFor();
  await page.getByRole('button', { name: '听书', exact: true }).click();
  await page.waitForFunction(() => (window.__spoken?.length ?? 0) > 0);
  assert.match((await page.evaluate(() => window.__spoken.join(''))), /阅读让时间留下痕迹/, 'TTS receives the current chapter text');
  await page.getByRole('button', { name: '返回书架', exact: true }).click();

  // Share a note as a PNG card.
  await page.getByRole('button', { name: '我的笔记', exact: true }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  const note = page.locator('.note-item').filter({ hasText: '阅读让时间' }).first();
  await note.waitFor();
  const cardDownload = page.waitForEvent('download');
  await note.getByRole('button', { name: '分享', exact: true }).click();
  const card = await cardDownload;
  assert.match(card.suggestedFilename(), /\.png$/);
  const cardBytes = readFileSync(await card.path());
  assert.equal(cardBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'share card is a PNG');

  // Export an Obsidian vault and inspect the zip.
  const zipDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Obsidian', exact: true }).click();
  const zip = await zipDownload;
  assert.match(zip.suggestedFilename(), /^iread-obsidian-.*\.zip$/);
  const files = unzipSync(new Uint8Array(readFileSync(await zip.path())));
  const bookFiles = Object.keys(files).filter(name => name.startsWith('books/') && name.endsWith('.md'));
  assert.ok(bookFiles.length > 0, 'Obsidian zip has a book markdown file');
  const markdown = bookFiles.map(name => strFromU8(files[name])).join('\n');
  assert.match(markdown, /阅读让时间留下痕迹/);
  assert.match(markdown, /title: "年度内容"/);

  // Annual report page and both downloads.
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByText('累计阅读时长').waitFor();
  await page.getByRole('button', { name: '年度报告', exact: true }).click();
  await page.getByRole('heading', { name: /年度阅读报告$/ }).waitFor();
  await page.getByLabel('报告年份').waitFor();
  const imageDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '保存图片', exact: true }).click();
  const image = await imageDownload;
  assert.match(image.suggestedFilename(), /^iread-report-\d{4}\.png$/);
  assert.equal(readFileSync(await image.path()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const mdDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Markdown', exact: true }).click();
  const report = await mdDownload;
  assert.match(report.suggestedFilename(), /^iread-report-\d{4}\.md$/);
  const reportText = readFileSync(await report.path(), 'utf8');
  assert.match(reportText, /# \d{4} 年度阅读报告/);
  assert.match(reportText, /年度书单/);

  // Night and OLED themes re-color the app shell, not just the reader.
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '阅读设置', exact: true }).click();
  await chooseCustomOption(page, '主题', '夜间');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.app-shell')).backgroundColor === 'rgb(18, 18, 18)');
  await chooseCustomOption(page, '主题', '纯黑');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.app-shell')).backgroundColor === 'rgb(0, 0, 0)');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: TTS, share card, Obsidian export and annual report');
} finally {
  await browser.close();
}
