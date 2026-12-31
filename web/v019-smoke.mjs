// v0.19: finished-book reread choice and TOC chapter metadata.
import assert from 'node:assert/strict';
import { launchBrowser, openShelf, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const text = `第一章 开始\n\n${'甲'.repeat(1000)}\n第二章 继续\n\n${'乙'.repeat(1000)}\n`;
  const firstChapterChars = text.slice(0, text.indexOf('第二章')).replace(/\s+/g, '').length;
  const readSessions = () => page.evaluate(async () => {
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
        get.onsuccess = () => { database.close(); resolve(get.result); };
      };
    });
  });
  const readCache = () => page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('bookChapters', 'readonly');
        const get = tx.objectStore('bookChapters').getAll();
        get.onerror = () => reject(get.error);
        get.onsuccess = () => { database.close(); resolve(get.result); };
      };
    });
  });
  const readBook = () => page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction(['books', 'progress'], 'readonly');
        const books = tx.objectStore('books').getAll();
        const progress = tx.objectStore('progress').getAll();
        tx.oncomplete = () => { database.close(); resolve({ books: books.result, progress: progress.result }); };
        tx.onerror = () => reject(tx.error);
      };
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`v019-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-v019-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles({ name: '二刷测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
  await page.locator('.book-card .cover').click();
  await page.locator('.book-open-overlay').waitFor();
  assert.equal(await page.locator('.book-open-overlay').evaluate(element => getComputedStyle(element).perspective), '1400px');
  assert.equal(await page.locator('.book3d-cover').count(), 1, 'cover uses a 3D leaf');
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForTimeout(500);

  await revealReader(page);
  await page.getByRole('tab', { name: '目录', exact: true }).click();
  const firstChapter = page.getByRole('button', { name: '第一章 开始', exact: true });
  const secondChapter = page.getByRole('button', { name: '第二章 继续', exact: true });
  await secondChapter.waitFor();
  assert.match(await firstChapter.innerText(), /1,?005 字/, 'TOC shows chapter word count');
  assert.match(await firstChapter.innerText(), /P\d+/, 'TOC shows chapter page');
  assert.doesNotMatch(await firstChapter.innerText(), /约/, 'TOC page has no approximation prefix');
  assert.match(await secondChapter.innerText(), /1,?005 字/, 'TOC shows second chapter word count');
  // A TOC jump updates position, but does not count the skipped chapter.
  await secondChapter.click();
  await page.waitForTimeout(350);
  await page.evaluate(() => history.back());
  await page.locator('.book-open-overlay.is-closing').waitFor();
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(500);
  const afterJump = await readSessions();
  assert.equal(afterJump.filter(session => !session.deleted).reduce((sum, session) => sum + (session.chars || 0), 0), 0, 'TOC jump does not count a chapter');
  const chapters = await readCache();
  assert.equal(chapters.length, 1, 'chapter index is cached locally');
  assert.equal(chapters[0].totalChars, firstChapterChars * 2, 'cached total words are complete');

  // Mark finished, then the cover asks whether to continue or reread.
  await openShelf(page);
  const card = page.locator('.book-card').first();
  await card.click({ button: 'right' });
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: /标为已读/ }).click();
  await page.waitForTimeout(300);
  await card.locator('.cover').click();
  const prompt = page.getByRole('dialog', { name: '这本书已经读完' });
  await prompt.waitFor();
  await prompt.getByRole('button', { name: '继续原来进度', exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForTimeout(1300);
  assert.equal((await readBook()).books[0].rereading ?? false, false, 'continue keeps original state');
  // Reading a finished book without choosing 二刷 keeps the old progress but
  // does not add chapter words a second time.
  await page.locator('.txt-reader-scroll').evaluate(element => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) * 0.6;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(400);
  assert.equal((await readSessions()).filter(session => !session.deleted).reduce((sum, session) => sum + (session.chars || 0), 0), 0, 'finished normal open does not repeat words');

  await card.locator('.cover').click();
  await page.getByRole('dialog', { name: '这本书已经读完' }).getByRole('button', { name: '从第一章二刷', exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.waitForTimeout(1300);
  assert.equal((await readBook()).books[0].rereading, true, 'reread state is active');
  await page.locator('.txt-reader-scroll').evaluate(element => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) * 0.6;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(500);
  const rereadSessions = await readSessions();
  assert.equal(rereadSessions.filter(session => !session.deleted).reduce((sum, session) => sum + (session.chars || 0), 0), firstChapterChars, 'reread counts the chapter again');
  assert.equal((await readBook()).books[0].status, 'finished', 'reread keeps finished status');

  // Active rereads appear on Home with a badge and continue directly.
  await page.getByRole('button', { name: '阅读首页', exact: true }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  const rereadCard = page.getByRole('button', { name: '继续二刷《二刷测试》', exact: true });
  await rereadCard.waitFor();
  await rereadCard.getByText('二刷', { exact: true }).waitFor();
  await rereadCard.click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('dialog', { name: '这本书已经读完' }).count(), 0, 'active reread continues directly');
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(300);

  // Exit reread from the book action sheet restores the old progress.
  await openShelf(page);
  await card.click({ button: 'right' });
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: /退出二刷/ }).click();
  await page.waitForTimeout(400);
  const afterExit = await readBook();
  assert.equal(afterExit.books[0].rereading ?? false, false, 'exit clears reread state');
  assert.ok((afterExit.progress.find(item => !item.deleted)?.fraction ?? 0) > 0.4, 'exit restores original progress');
  await card.locator('.cover').click();
  const rereadAgain = page.getByRole('dialog', { name: '这本书已经读完' });
  await rereadAgain.waitFor();
  await rereadAgain.getByRole('button', { name: '从第一章二刷', exact: true }).click();
  await page.locator('.txt-reader').waitFor();
  await page.locator('.reader-loading').waitFor({ state: 'hidden' });
  await page.locator('.txt-reader-scroll').evaluate(element => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.waitForTimeout(500);
  const afterReread = await readBook();
  assert.equal(afterReread.books[0].rereading ?? false, false, 'reading to the end ends reread');
  assert.equal(afterReread.books[0].rereadCount, 1, 'completed reread is counted');
  await card.locator('.cover').click();
  const finalPrompt = page.getByRole('dialog', { name: '这本书已经读完' });
  await finalPrompt.waitFor();
  await finalPrompt.getByRole('button', { name: '取消', exact: true }).click();
  await openShelf(page);
  await card.click({ button: 'right' });
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: /阅读档案/ }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  const archive = page.getByRole('region', { name: '单书统计' });
  await archive.waitFor();
  assert.match(await archive.innerText(), /全书字数/);
  assert.match(await archive.innerText(), /当前进度/);
  assert.match(await archive.innerText(), /二刷完成\n1 次/);
  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: reread choice, word accumulation and TOC metadata');
} finally {
  await browser.close();
}
