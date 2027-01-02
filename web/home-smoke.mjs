// SPDX-License-Identifier: AGPL-3.0-only
// v0.17 Home page, reading goals, finishedAt and goal-aware reports.
import assert from 'node:assert/strict';
import { launchBrowser, openShelf, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ baseURL, timezoneId: 'Asia/Shanghai', viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`home-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-home-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  assert.equal(await page.locator('.primary-nav button').first().innerText(), '阅读', 'home is first tab');

  // Set the three goals from the Reading settings page.
  await page.locator('.reading-goals-setup').click();
  await page.getByRole('heading', { name: '阅读目标' }).waitFor();
  await page.locator('input[aria-label="每日阅读分钟"]').fill('15');
  await page.waitForTimeout(120);
  await page.locator('input[aria-label="每周阅读天数"]').fill('3');
  await page.waitForTimeout(120);
  await page.locator('input[aria-label="每年读完书籍"]').fill('2');
  await page.waitForTimeout(120);
  await page.getByRole('button', { name: '返回阅读' }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.locator('.reading-goal-row').first().waitFor();
  assert.equal(await page.locator('.reading-goal-row').count(), 3, 'all three goals visible');

  // Import a book, read it, and confirm it appears in the horizontal Home row.
  await openShelf(page);
  await page.locator('input[type=file]').setInputFiles({ name: '首页测试.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章\n\n首页继续阅读测试。\n'.repeat(60)) });
  await page.getByText('已导入 1 本书').waitFor();
  await page.getByText('已导入 1 本书').waitFor({ state: 'hidden' });
  await page.locator('.book-card .cover').click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForTimeout(250);
  await revealReader(page);
  await page.getByRole('button', { name: '返回书架' }).click();
  await page.getByRole('button', { name: '阅读首页', exact: true }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.locator('.home-book-card').first().waitFor();
  assert.equal(await page.locator('.home-reading-scroll').evaluate(element => getComputedStyle(element).overflowX), 'auto', 'reading row scrolls horizontally');
  assert.equal(await page.locator('.home-reading .home-section-head').count(), 0, 'reading heading row removed');
  assert.equal(await page.locator('.home-book-card strong').count(), 0, 'home covers have no title/author/progress text');
  const firstCover = await page.locator('.home-book-card').first().boundingBox();
  assert.ok(firstCover && firstCover.x >= 12, 'first home cover is inset from the screen edge');
  await page.locator('.home-book-card').first().click();
  await page.locator('.txt-reader').waitFor();
  await page.waitForFunction(() => !!history.state?.ireadBackGuard);
  await page.evaluate(() => history.back());
  await page.locator('.reader-shell').waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.waitForFunction(() => !history.state?.ireadBackGuard);

  // Add a qualifying session for today, then verify daily goal and calendar markers.
  const bookId = await page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const name = dbs.find(db => db.name?.startsWith('iread-'))?.name;
    if (!name) throw new Error('missing local database');
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('books', 'readonly');
        const get = tx.objectStore('books').getAll();
        get.onsuccess = () => {
          const book = get.result[0];
          const tx2 = database.transaction('sessions', 'readwrite');
          const now = new Date();
          const dayKey = now.toLocaleDateString('sv-SE');
          const start = now.getTime() - 900000;
          tx2.objectStore('sessions').put({
            id: 'home-goal-session', bookId: book.id, startedAt: start, endedAt: start + 900000,
            activeSeconds: 900, chars: 1000, dayKey, updatedAt: Date.now(),
          });
          tx2.oncomplete = () => { database.close(); resolve(book.id); };
          tx2.onerror = () => reject(tx2.error);
        };
      };
    });
  });
  assert.ok(bookId, 'book id available');
  await page.reload();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.waitForTimeout(300);
  assert.match(await page.locator('.reading-goal-row').filter({ hasText: '今日阅读' }).innerText(), /15 分钟 \/ 15 分钟|已完成/);

  // Mark finished from the shelf and verify the yearly finished goal.
  await openShelf(page);
  await page.locator('.book-card').first().click({ button: 'right' });
  await page.getByRole('dialog', { name: '书籍操作' }).getByRole('button', { name: /标为已读/ }).click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: '阅读首页', exact: true }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.waitForTimeout(200);
  assert.match(await page.locator('.reading-goal-row').filter({ hasText: '今年读完' }).innerText(), /1 本 \/ 2 本/);

  // This year's finished books card sits at the bottom of Home.
  const finishedCard = page.locator('.home-finished');
  await finishedCard.waitFor();
  assert.match(await finishedCard.locator('.home-finished-count').innerText(), /1\s*\/\s*2/);
  assert.equal(await finishedCard.locator('.home-finished-book').count(), 1, 'finished cover is shown');
  assert.match(await finishedCard.locator('.home-finished-stats').innerText(), /15 分钟/, 'year reading time is shown');
  assert.match(await finishedCard.locator('.home-finished-stats').innerText(), /1000 字/, 'year characters are shown');
  // Time/characters on this card belong to the finished books, not to all books read this year.
  await page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction('sessions', 'readwrite');
        const dayKey = new Date().toLocaleDateString('sv-SE');
        const start = Date.now() - 3600000;
        tx.objectStore('sessions').put({
          id: 'home-unfinished-session', bookId: 'not-finished-book', startedAt: start, endedAt: start + 3600000,
          activeSeconds: 3600, chars: 5000, dayKey, updatedAt: Date.now(),
        });
        tx.oncomplete = () => { database.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
  });
  await page.waitForTimeout(350);
  assert.match(await finishedCard.locator('.home-finished-stats').innerText(), /15 分钟/, 'unfinished books do not add time to the finished card');
  assert.match(await finishedCard.locator('.home-finished-stats').innerText(), /1000 字/, 'unfinished books do not add words to the finished card');

  // The finished card's title/expand control opens the annual report.
  await page.getByRole('button', { name: '查看今年阅读报告', exact: true }).click();
  await page.getByRole('heading', { name: /年度阅读报告/ }).waitFor();
  await page.getByRole('button', { name: '返回统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  await page.getByRole('button', { name: '阅读首页', exact: true }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();

  // Browser back closes overlays/subpages, then returns from My to Home; Home has no guard so the next back can background the app.
  await page.getByRole('button', { name: '我的', exact: true }).click();
  await page.getByRole('heading', { name: '我的' }).waitFor();
  await page.waitForFunction(() => !!history.state?.ireadBackGuard);
  await page.getByRole('button', { name: '阅读目标', exact: true }).click();
  await page.getByRole('heading', { name: '阅读目标' }).waitFor();
  await page.evaluate(() => history.back());
  await page.getByRole('heading', { name: '我的' }).waitFor();
  await page.getByRole('button', { name: '数据与备份', exact: true }).click();
  await page.getByRole('dialog', { name: '数据与备份' }).waitFor();
  await page.evaluate(() => history.back());
  await page.getByRole('dialog', { name: '数据与备份' }).waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '我的' }).waitFor();
  await page.evaluate(() => history.back());
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
  await page.waitForFunction(() => !history.state?.ireadBackGuard);

  // Stats goal module, goal markers and annual report goals.
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  const statsScope = page.locator('.rs-scope-tabs');
  await page.locator('.rs-goals-panel .reading-goal-row').first().waitFor();
  assert.equal(await page.locator('.rs-goals-panel .reading-goal-row').count(), 3, 'stats goal module shows all goals');
  assert.equal(await statsScope.getByRole('button', { name: '月', exact: true }).getAttribute('aria-pressed'), 'true', 'stats default to month scope');
  assert.equal(await page.locator('.rs-period-nav').count(), 1, 'month scope has period navigation');
  await statsScope.getByRole('button', { name: '月', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '上个月' }).count(), 1, 'month scope has a previous-month control');
  assert.ok(await page.locator('.rs-calendar button.is-goal-met').count() > 0, 'calendar marks goal days');
  const calendarBox = await page.locator('.rs-calendar-panel').boundingBox();
  const rhythmBox = await page.locator('.rs-calendar-note').boundingBox();
  assert.ok(calendarBox && rhythmBox && Math.abs(rhythmBox.y - (calendarBox.y + calendarBox.height) - 14) < 1.5, 'calendar and rhythm cards use the same 14px gap');
  assert.equal(await page.locator('.rs-heatmap-panel').isVisible(), false, 'heatmap is hidden in month scope');
  await statsScope.getByRole('button', { name: '年', exact: true }).click();
  await page.getByRole('button', { name: '上一年' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '下一年' }).isDisabled(), true, 'next year is disabled in the current year');
  assert.ok(await page.locator('.rs-heat-cell.is-goal-met').count() > 0, 'heatmap marks goal days');
  assert.equal(await page.locator('.rs-calendar-panel').isVisible(), false, 'calendar is hidden in year scope');
  const currentYearLabel = await page.locator('.rs-period-nav .rs-scope-label').innerText();
  await page.getByRole('button', { name: '上一年' }).click();
  await page.waitForFunction(before => document.querySelector('.rs-period-nav .rs-scope-label')?.textContent !== before, currentYearLabel);
  await page.getByRole('button', { name: '下一年' }).click();
  await page.waitForFunction(before => document.querySelector('.rs-period-nav .rs-scope-label')?.textContent === before, currentYearLabel);
  await statsScope.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: '前一天' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '后一天' }).isDisabled(), true, 'next day is disabled for today');
  const currentDayLabel = await page.locator('.rs-period-nav .rs-scope-label').innerText();
  await page.getByRole('button', { name: '前一天' }).click();
  await page.waitForFunction(before => document.querySelector('.rs-period-nav .rs-scope-label')?.textContent !== before, currentDayLabel);
  await page.getByRole('button', { name: '后一天' }).click();
  await page.waitForFunction(before => document.querySelector('.rs-period-nav .rs-scope-label')?.textContent === before, currentDayLabel);
  assert.equal(await page.locator('.rs-summary .rs-card').filter({ hasText: '阅读天数' }).count(), 0, 'day summary has no reading-days card');
  assert.equal(await page.locator('.rs-summary .rs-card').filter({ hasText: '日均阅读' }).count(), 0, 'day summary has no daily-average card');
  assert.equal(await page.locator('.rs-calendar-panel').isVisible(), false, 'calendar is hidden in day scope');
  await statsScope.getByRole('button', { name: '总', exact: true }).click();
  assert.equal(await page.locator('.rs-period-nav').count(), 0, 'total scope has no period navigation');
  await page.getByRole('button', { name: '统计操作', exact: true }).click();
  await page.getByRole('button', { name: /年度报告/ }).click();
  await page.locator('.report-goals').waitFor();
  assert.match(await page.locator('.report-goals').innerText(), /年度读完/);
  assert.deepEqual(errors, []);
  console.log('PASS: reading Home, horizontal covers, goals, finishedAt and annual goal report');
} finally { await browser.close(); }
