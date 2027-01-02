// Chapter word count and reading speed: DOM text reports words after a chapter
// is completed; speed is words divided by reading time.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launchBrowser, openShelf, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const text = `第一章 开始\n\n${'甲'.repeat(1000)}\n第二章 继续\n\n${'乙'.repeat(1000)}\n`;
  const firstChapterChars = text.slice(0, text.indexOf('第二章')).replace(/\s+/g, '').length;

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`words-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-words-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles({
    name: '章节字数测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text),
  });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
  await page.locator('.book-card .cover').click();
  await page.locator('.txt-reader').waitFor();
  // Simulate enough reading time for 1005 characters to stay below the plausible speed cap.
  await page.waitForTimeout(30000);
  // Crossing into chapter two completes chapter one; its counted characters
  // are far larger than a zero-progress estimate.
  await page.locator('.txt-reader-scroll').evaluate(element => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) * 0.6;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(400);

  const sessionChars = await page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('sessions', 'readonly');
        const get = tx.objectStore('sessions').getAll();
        get.onerror = () => reject(get.error);
        get.onsuccess = () => {
          database.close();
          resolve(get.result.filter(session => !session.deleted).reduce((sum, session) => sum + (session.chars || 0), 0));
        };
      };
    });
  });
  assert.equal(sessionChars, firstChapterChars, 'first chapter characters are counted once');
  assert.ok(sessionChars > 0, 'a completed chapter produces word count');

  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  const wordCard = page.locator('.rs-card').filter({ hasText: '阅读字数' });
  const speedCard = page.locator('.rs-card').filter({ hasText: '阅读速度' });
  await wordCard.getByText(/1,005字|1005字/).waitFor();
  // Inject a page-flipping session (49k chars in ~2.5 min). It must not be
  // included in the speed average, while the earlier plausible session is.
  await page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    const d = new Date();
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('sessions', 'readwrite');
        tx.objectStore('sessions').put({
          id: 'fast-flip-session', bookId: 'fast-flip-book', startedAt: d.getTime() - 149000, endedAt: d.getTime(),
          activeSeconds: 149, chars: 49250, dayKey: key, updatedAt: d.getTime(), dirty: false,
        });
        tx.oncomplete = () => { database.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
  });
  // Dexie's liveQuery is not notified by a raw IndexedDB write, so reload the
  // app and reopen the stats page to read the injected session.
  await page.reload();
  await openShelf(page);
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  await wordCard.getByText(/5万字|50,255字/).waitFor({ timeout: 5000 });
  const speedText = await speedCard.innerText();
  assert.match(speedText, /\d+字\/分/, 'speed is computed from counted words and reading time');
  assert.ok(speedText !== '—', 'speed is not empty after plausible reading time');
  assert.ok(Number(speedText.match(/(\d+)字\/分/)?.[1]) <= 3000, 'speed below the plausible reading cap');
  // EPUB/FB2-style books count per spine section. The fixture has two sections
  // whose non-whitespace text totals 69 characters.
  await page.getByRole('button', { name: '我的书架', exact: true }).click();
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('./fixtures/smoke-reader.epub', import.meta.url)));
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
  const epubCard = page.locator('.book-card').filter({ hasText: 'iRead smoke fixture' }).first();
  const epubId = await epubCard.getAttribute('data-book-id');
  assert.ok(epubId, 'EPUB book id is available');
  await epubCard.locator('.cover').click();
  await page.locator('foliate-view').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !!document.querySelector('foliate-view')?.lastLocation);
  await page.waitForTimeout(900);
  await page.waitForFunction(() => {
    const renderer = document.querySelector('foliate-view')?.renderer;
    return renderer?.heads?.[0]?.textContent?.trim() && renderer?.feet?.[0]?.textContent?.trim();
  });
  const pageChrome = await page.evaluate(() => {
    const renderer = document.querySelector('foliate-view')?.renderer;
    return {
      margin: Number.parseFloat(renderer?.getAttribute('margin') ?? '0'),
      header: renderer?.heads?.[0]?.textContent?.trim() ?? '',
      footer: renderer?.feet?.[0]?.textContent?.trim() ?? '',
      oldHeader: document.querySelectorAll('.reader-page-header').length,
      oldFooter: document.querySelectorAll('.reader-page-footer').length,
    };
  });
  assert.ok(pageChrome.margin > 0, 'reflowable page margins reserve space for in-page chrome');
  assert.ok(pageChrome.header && pageChrome.footer, 'page header/footer are rendered inside the paginator');
  assert.equal(pageChrome.oldHeader, 0, 'no separate EPUB page header component remains');
  assert.equal(pageChrome.oldFooter, 0, 'no separate EPUB page footer component remains');
  for (let attempt = 0; attempt < 8; attempt++) {
    const atEnd = await page.evaluate(() => {
      const view = document.querySelector('foliate-view');
      return (view?.lastLocation?.fraction ?? 0) >= 0.999;
    });
    if (atEnd) break;
    await page.evaluate(async () => { await document.querySelector('foliate-view')?.next(); });
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(300);
  const epubChars = await page.evaluate(async bookId => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('sessions', 'readonly');
        const get = tx.objectStore('sessions').getAll();
        get.onerror = () => reject(get.error);
        get.onsuccess = () => {
          database.close();
          resolve(get.result.filter(session => !session.deleted && session.bookId === bookId).reduce((sum, session) => sum + (session.chars || 0), 0));
        };
      };
    });
  }, epubId);
  assert.equal(epubChars, 69, 'EPUB sections accumulate their text character counts');
  // The EPUB TOC also shows per-section words and a layout page.
  await page.locator('.book-card').filter({ hasText: 'iRead smoke fixture' }).first().locator('.cover').click();
  await page.locator('foliate-view').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !!document.querySelector('foliate-view')?.lastLocation);
  await revealReader(page);
  await page.getByRole('tab', { name: '目录', exact: true }).click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('.reader-toc button')].find(item => item.getAttribute('aria-label') === 'One');
    return !!button && /36 字/.test(button.textContent || '');
  });
  const one = page.getByRole('button', { name: 'One', exact: true });
  const two = page.getByRole('button', { name: 'Two', exact: true });
  assert.match(await one.innerText(), /36 字/);
  assert.match(await two.innerText(), /33 字/);
  assert.match(await one.innerText(), /P\d+/, 'EPUB TOC shows page');
  await page.keyboard.press('Escape');
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: chapter word count and reading speed');
} finally {
  await browser.close();
}
