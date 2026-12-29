// v0.9 feature smoke: custom fonts, notes page, collection + metadata editing, e-ink options.
// Run only against a disposable local instance (creates an account and uploads data).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL || 'http://127.0.0.1:8787';
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/,
  'Use a disposable local instance; the test creates and syncs an account and books');
const password = 'disposable-v09-password';
const username = `v09-${Date.now()}`;
const health = await fetch(new URL('/api/health', baseURL));
assert.equal(health.status, 200);
const browser = await launchBrowser();
try {
  const errors = [];
  const context = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept(d.type() === 'prompt' ? '我的合集' : undefined));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();

  // import a TXT book
  const text = '第一章 开端\n' + '这是一段原创的阅读测试文字。\n'.repeat(60) + '第二章 继续\n' + '河流流向远方。\n'.repeat(60) + '河流[末页].';
  await page.locator('input[type=file]').setInputFiles([{ name: '功能测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) }]);
  await page.getByText('已导入 1 本书', { exact: true }).waitFor();
  await page.getByText('已导入 1 本书', { exact: true }).waitFor({ state: 'hidden' });

  // collection create + assign via metadata editor
  await page.getByRole('button', { name: '新建合集' }).click();
  const createCollection = page.getByRole('dialog', { name: '新建合集' });
  await createCollection.locator('.dialog-input').fill('我的合集');
  await createCollection.getByRole('button', { name: '创建', exact: true }).click();
  await page.getByLabel('按合集筛选').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('select[aria-label="按合集筛选"] option').length === 2);
  assert.equal(await page.getByLabel('按合集筛选').locator('option').count(), 2, 'collection created');
  await page.locator('.book-card').first().getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑书籍信息' });
  await dialog.waitFor();
  await page.getByLabel('编辑书名').fill('改名后的书');
  await page.getByLabel('编辑作者').fill('测试作者');
  await page.getByLabel('归属合集').selectOption({ label: '我的合集' });
  await dialog.getByRole('button', { name: '保存' }).click();
  await page.getByText('书籍信息已更新').waitFor();
  await page.getByText('改名后的书').first().waitFor();
  // filter by collection keeps the book visible
  await page.getByLabel('按合集筛选').selectOption({ label: '我的合集' });
  assert.equal(await page.locator('.book-card').count(), 1);
  await page.getByLabel('按合集筛选').selectOption({ label: '全部合集' });
  // back to edit and extract embedded metadata (no embedded metadata in txt, title kept)
  await page.locator('.book-card').first().getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: '从文件读取' }).click();
  await page.getByText('文件中没有可用的标题、作者或封面', { exact: false }).waitFor();
  await page.getByRole('button', { name: '取消' }).click();

  // custom font upload (real system font file)
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '阅读设置' }).click();
  await page.getByRole('heading', { name: '阅读设置' }).waitFor();
  const fontPath = process.env.IREAD_TEST_FONT || (process.platform === 'win32'
    ? 'C:/Windows/Fonts/arial.ttf'
    : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
  assert.ok(existsSync(fontPath), `测试字体不存在：${fontPath}（可用 IREAD_TEST_FONT 指定）`);
  const fontName = basename(fontPath, extname(fontPath));
  await page.locator('input[type=file][accept*=".ttf"]').setInputFiles(fontPath);
  await page.getByText(`已导入字体 ${fontName}`).waitFor();
  await page.locator('.font-list li').first().waitFor();
  await page.getByLabel('正文字体').selectOption({ label: fontName });
  await page.waitForTimeout(300);
  await page.getByLabel('墨水屏适配').check();
  await page.getByLabel('沉浸阅读').check();
  await page.waitForTimeout(300);
  // settings persist across reload
  await page.reload();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('button', { name: '阅读设置' }).click();
  await page.locator('.font-list li').first().waitFor();
  assert.equal(await page.getByLabel('墨水屏适配').isChecked(), true);
  assert.equal(await page.getByLabel('沉浸阅读').isChecked(), true);
  assert.equal(await page.getByLabel('正文字体').inputValue(), 'custom', 'custom font stays selected after reload');
  assert.equal(await page.getByLabel('正文字体').locator('option:checked').innerText(), fontName);
  // font binary synced to server
  const token = await page.evaluate(() => sessionStorage.getItem('iread.token'));
  assert.ok(token, 'token present');
  const list = await fetch(new URL('/api/blobs?kind=font', baseURL), { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.ok(JSON.stringify(body).includes(`${fontName}.ttf`), 'font uploaded to server');

  // reader with custom font + eink/immersive classes
  await page.getByRole('button', { name: '我的书架', exact: true }).first().click();
  await page.locator('.book-card').first().locator('.cover').click();
  await page.locator('.txt-reader').waitFor();
  const shellClass = await page.locator('.reader-shell').getAttribute('class');
  assert.match(shellClass, /eink/);
  assert.match(shellClass, /immersive/);
  assert.equal(await page.locator('.reader-bar').isHidden(), true, 'immersive mode hides the toolbar');
  assert.equal(await page.getByRole('button', { name: '显示工具栏' }).isVisible(), true, 'reveal button is available');
  const family = await page.locator('.txt-reader').evaluate(el => getComputedStyle(el).fontFamily);
  assert.match(family, /iRead-/, 'custom font applied to txt reader');
  // tap-to-turn: click right area scrolls down; center tap reveals chrome
  const box = await page.locator('.txt-reader').boundingBox();
  await page.mouse.click(box.x + box.width * 0.9, box.y + box.height / 2);
  await page.waitForFunction(() => document.querySelector('.txt-reader').scrollTop > 0);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.getByRole('button', { name: '返回书架' }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.reader-bar').isVisible(), true, 'center tap reveals toolbar');
  // fullscreen button enters fullscreen and hides the toolbar again
  await page.getByRole('button', { name: '全屏阅读' }).click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await page.waitForFunction(() => document.querySelector('.reader-bar')?.hasAttribute('hidden'));
  await page.getByRole('button', { name: '显示工具栏' }).click();
  await page.getByRole('button', { name: '退出全屏' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '退出全屏' }).click();
  await page.waitForFunction(() => !document.fullscreenElement);
  // React re-renders on the fullscreenchange event: immersive setting hides chrome again.
  await page.waitForFunction(() => document.querySelector('.reader-bar')?.hasAttribute('hidden'));
  assert.equal(await page.locator('.reader-shell').getAttribute('class').then(c => c.includes('immersive')), true, 'immersive setting still hides chrome after leaving fullscreen');
  // select text and highlight; notes page shows it
  await page.locator('.txt-reader').evaluate(pre => {
    const range = document.createRange();
    range.setStart(pre.firstChild, pre.textContent.indexOf('河流流向远方'));
    range.setEnd(pre.firstChild, pre.textContent.indexOf('河流流向远方') + 6);
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  });
  await page.getByRole('button', { name: '划线', exact: true }).click();
  await page.waitForFunction(() => CSS.highlights.get('iread-lines')?.size === 1);
  // immersive mode: reveal the toolbar again (selection toolbar dismissed first)
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.getByRole('button', { name: '返回书架' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.getByRole('button', { name: '我的笔记' }).click();
  await page.getByRole('heading', { name: '我的笔记' }).waitFor();
  await page.locator('.note-item').first().waitFor();
  assert.ok((await page.locator('.note-item blockquote').innerText()).includes('河流流向远方'));
  await page.getByLabel('搜索笔记内容').fill('不存在的内容');
  await page.getByText('没有符合条件的笔记').waitFor();
  await page.getByLabel('搜索笔记内容').fill('河流');
  await page.locator('.note-item').first().waitFor();
  // back in reader, eink flash appears only at interval; check no animation
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: v0.9 fonts, notes, collections, metadata, e-ink options');
} finally {
  await browser.close();
}
