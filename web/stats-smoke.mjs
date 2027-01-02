// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive reading statistics regression: fixed calendar data, all four
// scopes, period navigation, visibility, charts, reports, exports, management
// and the empty-account state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');

const FIXED_TIME = new Date('2026-06-15T23:30:00+08:00');
const at = (value) => new Date(`${value}+08:00`).getTime();

function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return `${m} 分钟`;
}
const compactDuration = (seconds) => duration(seconds).replace(/\s+/g, '');
function count(value) {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10000) return `${(value / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return new Intl.NumberFormat('zh-CN').format(Math.round(value));
}
const compactCount = (chars) => `${count(chars)}字`.replace(/\s+/g, '');

const books = [
  { id: 'b1', title: 'Alpha', author: 'Author A', metadataAuthor: 'Author A', format: 'txt', size: 12000, sha256: 'sha-b1',
    addedAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-15T22:00:00'), lastOpenedAt: at('2026-06-15T22:00:00'),
    totalChars: 10000, status: 'finished', finishedAt: at('2026-06-15T22:00:00'), collectionId: 'c1', tags: ['经典'], deleted: false, dirty: false },
  { id: 'b2', title: 'Beta', author: 'Author B', metadataAuthor: 'Author B', format: 'txt', size: 10000, sha256: 'sha-b2',
    addedAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-15T21:05:00'), lastOpenedAt: at('2026-06-15T21:05:00'),
    totalChars: 8000, status: 'reading', tags: ['科幻'], deleted: false, dirty: false },
  { id: 'b3', title: 'Gamma', author: 'Author A', metadataAuthor: 'Author A', format: 'txt', size: 8000, sha256: 'sha-b3',
    addedAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-14T20:05:00'), lastOpenedAt: at('2026-06-14T20:05:00'),
    totalChars: 6000, status: 'shelved', collectionId: 'c2', deleted: false, dirty: false },
  { id: 'b4', title: 'Delta', author: 'Author C', metadataAuthor: 'Author C', format: 'txt', size: 9000, sha256: 'sha-b4',
    addedAt: at('2026-06-01T00:00:00'), updatedAt: at('2025-11-11T12:00:00'), lastOpenedAt: at('2025-11-11T12:00:00'),
    totalChars: 5000, status: 'finished', finishedAt: at('2025-11-11T12:00:00'), tags: ['传记'], deleted: false, dirty: false },
  { id: 'b5', title: 'Epsilon', author: 'Author D', metadataAuthor: 'Author D', format: 'txt', size: 7000, sha256: 'sha-b5',
    addedAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-01T09:00:00'), totalChars: 3000, status: 'want', tags: ['诗歌'], deleted: false, dirty: false },
];
const collections = [
  { id: 'c1', name: '文学', createdAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-01T00:00:00'), deleted: false, dirty: false },
  { id: 'c2', name: '历史', createdAt: at('2026-06-01T00:00:00'), updatedAt: at('2026-06-01T00:00:00'), deleted: false, dirty: false },
];
const progress = [
  { bookId: 'b1', fraction: 1, updatedAt: at('2026-06-15T22:00:00'), dirty: false },
  { bookId: 'b2', fraction: 0.5, updatedAt: at('2026-06-15T21:05:00'), dirty: false },
  { bookId: 'b3', fraction: 0.1, updatedAt: at('2026-06-14T20:05:00'), dirty: false },
  { bookId: 'b4', fraction: 1, updatedAt: at('2025-11-11T12:00:00'), dirty: false },
];

const rawSessions = [
  // id, book, started, active, chars, dayKey
  ['s1', 'b1', '2026-06-15T09:00:00', 600, 1500, '2026-06-15'],
  ['s2', 'b2', '2026-06-15T21:00:00', 300, 700, '2026-06-15'],
  ['s3', 'b1', '2026-06-14T08:00:00', 1200, 3000, '2026-06-14'],
  ['s4', 'b3', '2026-06-14T20:00:00', 300, 600, '2026-06-14'],
  ['s5', 'b4', '2026-06-10T12:00:00', 1800, 4500, '2026-06-10'],
  ['s6', 'b1', '2026-06-10T13:00:00', 600, 1500, '2026-06-10'],
  ['s7', 'b2', '2026-06-10T14:00:00', 149, 49250, '2026-06-10'], // page-flipping speed, excluded from speed only
  ['s8', 'b5', '2026-06-01T09:00:00', 45, 100, '2026-06-01'], // sub-minute day/book
  ['s9', 'b3', '2026-05-20T10:00:00', 1200, 3000, '2026-05-20'],
  ['s10', 'b4', '2026-03-10T11:00:00', 2400, 6000, '2026-03-10'],
  ['s11', 'b-unknown', '2026-03-11T07:00:00', 300, 0, '2026-03-11'],
  ['s12', 'b1', '2025-11-11T10:00:00', 3600, 9000, '2025-11-11'],
  ['s-future', 'b1', '2026-06-16T09:00:00', 600, 1500, '2026-06-16'], // future session
  ['s-invalid', 'b1', '2026-06-15T10:00:00', 600, 1500, 'not-a-day'],
  ['s-deleted', 'b1', '2026-06-15T15:00:00', 3600, 9000, '2026-06-15'],
];
const sessions = rawSessions.map(([id, bookId, started, activeSeconds, chars, dayKey]) => ({
  id, bookId, startedAt: at(started), endedAt: at(started) + activeSeconds * 1000, activeSeconds, chars, dayKey,
  updatedAt: at(started) + activeSeconds * 1000, dirty: false, ...(id === 's-deleted' ? { deleted: true } : {}),
}));

const rawNotes = [
  ['a1', 'b1', '2026-06-15T10:00:00', 'highlight'],
  ['a2', 'b2', '2026-06-15T21:20:00', 'note'],
  ['a3', 'b1', '2026-06-14T09:00:00', 'highlight'],
  ['a4', 'b4', '2026-06-10T12:30:00', 'highlight'],
  ['a5', 'b1', '2026-05-20T10:30:00', 'highlight'],
  ['a6', 'b4', '2026-03-10T11:30:00', 'highlight'],
  ['a7', 'b1', '2025-11-11T10:30:00', 'highlight'],
  ['a8', 'b1', '2026-06-15T12:00:00', 'highlight'],
];
const annotations = rawNotes.map(([id, bookId, created, type]) => ({
  id, bookId, type, cfi: '', text: id === 'a2' ? '想法内容' : '划线内容',
  ...(id === 'a2' ? { note: '一个想法' } : {}), color: '#0066cc',
  createdAt: at(created), updatedAt: at(created), dirty: false, ...(id === 'a8' ? { deleted: true } : {}),
}));
const rawBookmarks = [
  ['m1', 'b1', '2026-06-15T11:00:00'], ['m2', 'b2', '2026-06-15T21:20:00'],
  ['m3', 'b1', '2026-06-14T09:00:00'], ['m4', 'b1', '2026-06-10T13:00:00'],
  ['m5', 'b1', '2026-05-20T11:00:00'], ['m6', 'b1', '2026-03-10T12:00:00'],
  ['m7', 'b1', '2025-11-11T11:00:00'], ['m8', 'b1', '2026-06-15T12:00:00'],
];
const bookmarks = rawBookmarks.map(([id, bookId, created]) => ({
  id, bookId, cfi: '', fraction: 0.2, createdAt: at(created), updatedAt: at(created), dirty: false,
  ...(id === 'm8' ? { deleted: true } : {}),
}));

const fixture = { books, collections, progress, sessions, annotations, bookmarks };

async function register(page, username) {
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码').fill('disposable-stats-password');
  await page.getByRole('button', { name: '注册并开始阅读' }).click();
  await page.getByRole('heading', { name: '阅读', exact: true }).waitFor();
}

async function injectFixture(page) {
  await page.evaluate(async (data) => {
    const databases = await indexedDB.databases();
    const name = databases.find(database => database.name?.startsWith('iread-account-'))?.name;
    if (!name) throw new Error('missing account database');
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const tx = database.transaction(['books', 'collections', 'progress', 'sessions', 'annotations', 'bookmarks', 'meta'], 'readwrite');
        for (const row of data.books) tx.objectStore('books').put(row);
        for (const row of data.collections) tx.objectStore('collections').put(row);
        for (const row of data.progress) tx.objectStore('progress').put(row);
        for (const row of data.sessions) tx.objectStore('sessions').put(row);
        for (const row of data.annotations) tx.objectStore('annotations').put(row);
        for (const row of data.bookmarks) tx.objectStore('bookmarks').put(row);
        tx.objectStore('meta').put({ key: 'reader-settings', value: JSON.stringify({ readingGoals: { dailyMinutes: 10, weeklyDays: 3, yearlyBooks: 2 } }) });
        tx.oncomplete = () => { database.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      };
    });
    for (const key of Object.keys(localStorage)) if (key.startsWith('iread.readerSettings.')) localStorage.removeItem(key);
  }, fixture);
}

const browser = await launchBrowser();
try {
  const context = await browser.newContext({ baseURL, timezoneId: 'Asia/Shanghai', viewport: { width: 1100, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await register(page, `stats-${Date.now()}`);
  await injectFixture(page);
  await page.reload();
  await page.getByRole('button', { name: '阅读统计', exact: true }).waitFor();
  await page.clock.install({ time: FIXED_TIME });
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();

  const scope = page.locator('.rs-scope-tabs');
  const summary = page.locator('.rs-summary');
  const card = label => summary.locator('.rs-card').filter({ has: page.locator('span', { hasText: new RegExp(`^${label}$`) }) });
  const cardValue = async label => (await card(label).locator('strong').innerText()).trim();
  const cardSmall = async label => (await card(label).locator('small').innerText()).trim();
  const totalTitle = () => summary.locator('.rs-total strong').getAttribute('title');
  const scopeButton = label => scope.getByRole('button', { name: label, exact: true });
  const periodLabel = () => page.locator('.rs-period-nav .rs-scope-label').innerText();
  const clickScope = async label => {
    await scopeButton(label).click();
    await page.waitForFunction(value => document.querySelector('.rs-scope-tabs [aria-pressed="true"]')?.textContent === value, label);
  };
  const waitSeconds = seconds => page.waitForFunction(value => document.querySelector('.rs-summary .rs-total strong')?.getAttribute('title') === `${value} 秒`, seconds);
  const isVisible = selector => page.locator(selector).isVisible();
  const clickPeriod = async (label, expectedSeconds) => {
    await page.getByRole('button', { name: label, exact: true }).click();
    await waitSeconds(expectedSeconds);
  };
  const textOf = async selector => (await page.locator(selector).innerText()).trim();

  // --- default month, then total-scope baseline and layout ---
  await waitSeconds(4994);
  assert.equal(await scopeButton('月').getAttribute('aria-pressed'), 'true', 'stats default to month scope');
  assert.equal(await page.locator('.rs-period-nav').count(), 1, 'default month scope has period navigation');
  assert.equal(await page.locator('.rs-calendar-panel').isVisible(), true, 'default month scope shows the calendar');
  await clickScope('总');
  await waitSeconds(12494);
  assert.equal(await textOf('.rs-subtitle'), '阅读数据截至 2026-06-15');
  assert.equal(await page.locator('.rs-period-nav').count(), 0, 'total scope has no period navigation');
  assert.equal(await scopeButton('总').getAttribute('aria-pressed'), 'true');
  assert.equal(await (await card('累计阅读时长').locator('strong').innerText()).trim(), compactDuration(12494));
  assert.equal(await cardValue('阅读天数'), '7 天');
  assert.equal(await cardSmall('阅读天数'), '连续阅读 2 天');
  assert.equal(await cardValue('累计阅读书籍'), '5 本');
  assert.equal(await cardSmall('累计阅读书籍'), '书架 5 · 已读 2');
  assert.equal(await cardValue('笔记数量'), '7 条');
  assert.equal(await cardSmall('笔记数量'), '划线 6 · 想法 1 · 书签 7');
  assert.equal(await cardValue('阅读字数'), compactCount(79150));
  assert.equal(await cardValue('阅读速度'), '149字/分');
  assert.equal(await cardValue('今日阅读'), compactDuration(900));
  assert.equal(await cardSmall('今日阅读'), '本周累计 15 分钟');
  assert.equal(await cardValue('日均阅读'), compactDuration(12494 / 7));
  assert.equal(await cardValue('连续阅读'), '2 天');
  assert.equal(await cardValue('最长连续'), '2 天');
  assert.equal(await cardValue('读完书籍'), '2 本');
  assert.equal(await cardValue('书签数量'), '7 个');

  const layout = await page.evaluate(() => {
    const rect = element => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, width: box.width }; };
    const summary = document.querySelector('.rs-summary');
    const panels = [...document.querySelectorAll('.reading-stats > .rs-panel')].filter(element => element.offsetParent);
    return {
      summaryWidth: summary.getBoundingClientRect().width,
      panelWidths: panels.map(element => rect(element).width),
      panelGaps: panels.slice(1).map((element, index) => rect(element).top - rect(panels[index]).bottom),
      summaryCards: [...document.querySelectorAll('.rs-summary .rs-card')].map(element => rect(element).width),
    };
  });
  assert.ok(layout.panelWidths.length >= 10, 'all stats panels are rendered in total scope');
  assert.ok(layout.panelWidths.every(width => Math.abs(width - layout.summaryWidth) < 1), 'all top-level stats cards share one width');
  assert.ok(layout.panelGaps.every(gap => Math.abs(gap - 14) < 1.5), 'top-level stats cards share a 14px vertical gap');
  assert.ok(layout.summaryCards.every(width => Math.abs(width - layout.summaryCards[0]) < 1), 'summary metric cards share one width');

  assert.equal(await isVisible('.rs-trend-panel'), false);
  assert.equal(await isVisible('.rs-heatmap-panel'), false);
  assert.equal(await isVisible('.rs-calendar-panel'), false);
  assert.equal(await isVisible('.rs-status-panel'), true);
  assert.equal(await isVisible('.rs-daily-panel'), true);
  assert.equal(await isVisible('.rs-weekday-panel'), true);
  assert.equal(await isVisible('.rs-calendar-note'), true);

  // Goals are current-cycle and must ignore the injected future session.
  const goalRows = await page.locator('.rs-goals-panel .reading-goal-row').allInnerTexts();
  assert.equal(goalRows.length, 3);
  assert.match(goalRows[0], /今日阅读/);
  assert.match(goalRows[0], /15 分钟/);
  assert.match(goalRows[0], /已完成/);
  assert.match(goalRows[1], /本周阅读/);
  assert.match(goalRows[1], /1 天/);
  assert.match(goalRows[1], /还差 2 天/, 'future session must not count toward weekly goals');
  assert.match(goalRows[2], /今年读完/);
  assert.match(goalRows[2], /1 本/);
  assert.match(goalRows[2], /还差 1 本/);

  // Module values in total scope.
  const rankRows = page.locator('.rs-ranking-panel .rs-rank-item');
  assert.equal(await rankRows.count(), 6);
  assert.equal((await rankRows.first().locator('.rs-title').innerText()).trim(), 'Alpha');
  assert.equal((await rankRows.first().locator('.rs-rank-main strong').innerText()).trim(), compactDuration(6000));
  assert.match(await textOf('.rs-overview'), /全部记录 · 3 小时 28 分 · 笔记 7 条/);
  const prefRows = page.locator('.rs-preference-panel .rs-pref-row');
  assert.match(await prefRows.first().innerText(), /文学/);
  assert.match(await prefRows.first().innerText(), /49%/);
  assert.match(await prefRows.first().innerText(), /1 小时 40 分/);
  assert.equal((await page.locator('.rs-author-panel .rs-cloud > span').first().innerText()).trim(), 'Author A');
  assert.ok((await page.locator('.rs-author-panel .rs-cloud').innerText()).includes('未知作者'));
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '10:00');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '平均时长' }).locator('strong').innerText()).trim(), '17分钟');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '平均开始' }).locator('strong').innerText()).trim(), '10:29');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '夜间占比' }).locator('strong').innerText()).trim(), '0%');
  assert.equal((await page.locator('.rs-weekday-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '星期二');
  assert.equal((await page.locator('.rs-status-panel .rs-row').first().innerText()).match(/平均 65%/)?.[0], '平均 65%');
  assert.equal(await page.locator('.rs-status-panel .rs-status-legend > div').count(), 5);
  assert.equal((await page.locator('.rs-books-panel').filter({ hasText: '读完的书' }).locator('.rs-book').count()), 2);
  assert.equal((await page.locator('.rs-books-panel').filter({ hasText: '在读的书' }).locator('.rs-book').count()), 2);
  const daypartTexts = await page.locator('.rs-dayparts-panel .rs-legend > div').allInnerTexts();
  assert.match(daypartTexts[0], /凌晨/); assert.match(daypartTexts[0], /0%/);
  assert.match(daypartTexts[1], /上午/); assert.match(daypartTexts[1], /75%/);
  assert.match(daypartTexts[2], /下午/); assert.match(daypartTexts[2], /20%/);
  assert.match(daypartTexts[3], /晚上/); assert.match(daypartTexts[3], /5%/);
  const dailyBarTitles = await page.locator('.rs-daily-panel .rs-value-bars .rs-bar').evaluateAll(elements => elements.map(element => element.getAttribute('title')));
  assert.ok(dailyBarTitles.includes('<30分：4天'), 'sub-minute day is excluded from daily distribution');
  assert.ok(dailyBarTitles.includes('30-60分：2天'));
  assert.ok(dailyBarTitles.includes('1-2小时：1天'));

  // Detail view uses the selected scope.
  await rankRows.first().locator('.rs-title').click();
  const detail = page.locator('.rs-detail');
  await detail.waitFor();
  assert.match(await detail.innerText(), /Alpha/);
  assert.match(await detail.innerText(), /1 小时 40 分/);
  assert.match(await detail.innerText(), /1.5 万 字/);
  assert.match(await detail.innerText(), /150 字\/分钟/);
  assert.match(await detail.innerText(), /笔记\s*4 条/);
  await detail.getByRole('button', { name: '收起', exact: true }).click();

  // --- exports in total scope ---
  const csvDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 CSV', exact: true }).click();
  const csv = await csvDownload;
  assert.equal(csv.suggestedFilename(), 'iread-stats.csv');
  const csvLines = readFileSync(await csv.path(), 'utf8').trim().split('\n');
  assert.equal(csvLines[0], 'date,activeSeconds,minutes,notes,chars,dailyGoalMinutes,weeklyGoalDays,yearlyGoalBooks');
  assert.equal(csvLines.length, 1 + 8, 'CSV includes every active day, including the sub-minute day');
  assert.ok(csvLines.includes('2026-06-15,900,15.00,2,2200,10,3,2'));
  assert.ok(csvLines.includes('2026-06-14,1500,25.00,1,3600,10,3,2'));
  assert.ok(csvLines.includes('2026-06-10,2549,42.48,1,55250,10,3,2'));
  assert.ok(csvLines.includes('2026-06-01,45,0.75,0,100,10,3,2'));
  const jsonDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 JSON', exact: true }).click();
  const jsonFile = await jsonDownload;
  assert.equal(jsonFile.suggestedFilename(), 'iread-stats.json');
  const payload = JSON.parse(readFileSync(await jsonFile.path(), 'utf8'));
  assert.equal(payload.totals.activeSeconds, 12494);
  assert.equal(payload.totals.readingDays, 7);
  assert.equal(payload.totals.booksRead, 5);
  assert.equal(payload.totals.notes, 7);
  assert.equal(payload.totals.chars, 79150);
  assert.equal(payload.totals.speed, 149);
  assert.equal(payload.days.length, 8);
  assert.equal(payload.books.find(book => book.bookId === 'b1').activeSeconds, 6000);
  assert.equal(payload.books.find(book => book.bookId === 'b2').speed, 140);
  assert.equal(payload.books.find(book => book.bookId === 'b-unknown').title, '书架外的书籍');

  // --- month scope: values, calendar, distribution, period navigation ---
  await clickScope('月');
  await waitSeconds(4994);
  assert.equal(await periodLabel(), '2026 年 6 月');
  assert.equal(await cardValue('阅读时长'), compactDuration(4994));
  assert.equal(await cardValue('阅读天数'), '3 天');
  assert.equal(await cardValue('阅读书籍'), '4 本');
  assert.equal(await cardValue('笔记数量'), '4 条');
  assert.equal(await cardValue('阅读字数'), compactCount(61150));
  assert.equal(await cardValue('阅读速度'), '147字/分');
  assert.equal(await cardValue('日均阅读'), compactDuration(4994 / 3));
  assert.equal(await cardValue('连续阅读'), '2 天');
  assert.equal(await cardValue('最长连续'), '2 天');
  assert.equal(await cardValue('读完书籍'), '1 本');
  assert.equal(await cardValue('书签数量'), '4 个');
  assert.equal(await isVisible('.rs-calendar-panel'), true);
  assert.equal(await isVisible('.rs-heatmap-panel'), false);
  assert.equal(await isVisible('.rs-trend-panel'), false);
  assert.equal(await isVisible('.rs-status-panel'), false);
  assert.equal(await isVisible('.rs-daily-panel'), true);
  assert.equal(await isVisible('.rs-weekday-panel'), true);
  assert.equal(await isVisible('.rs-calendar-note'), true);
  assert.equal(await periodLabel(), '2026 年 6 月');
  assert.equal(await page.getByRole('button', { name: '下个月', exact: true }).isDisabled(), true);
  assert.equal((await page.locator('.rs-ranking-panel .rs-rank-item').first().locator('.rs-title').innerText()).trim(), 'Alpha');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '12:00');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '平均时长' }).locator('strong').innerText()).trim(), '10分钟');
  assert.equal((await page.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '平均开始' }).locator('strong').innerText()).trim(), '11:04');
  const monthDayparts = await page.locator('.rs-dayparts-panel .rs-legend > div').allInnerTexts();
  assert.match(monthDayparts[0], /0%/); assert.match(monthDayparts[1], /37%/);
  assert.match(monthDayparts[2], /51%/); assert.match(monthDayparts[3], /12%/);
  const monthWeekday = page.locator('.rs-weekday-panel .rs-mini-metrics > div');
  assert.equal((await monthWeekday.filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '星期三');
  assert.equal((await monthWeekday.filter({ hasText: '工作日日均' }).locator('strong').innerText()).trim(), '11分钟');
  assert.equal((await monthWeekday.filter({ hasText: '周末日均' }).locator('strong').innerText()).trim(), '12分钟');
  assert.equal((await monthWeekday.filter({ hasText: '阅读天数' }).locator('strong').innerText()).trim(), '3 天');
  const calendarDays = page.locator('.rs-calendar-panel .rs-calendar button');
  assert.equal(await calendarDays.count(), 30);
  assert.equal(await page.locator('.rs-calendar-panel .rs-calendar [aria-current="date"]').getAttribute('aria-label'),
    '2026-06-15，阅读 15 分钟，新增笔记 2 条，书籍：Alpha 10 分钟、Beta 5 分钟，已达成每日目标');
  assert.match(await page.locator('.rs-calendar-panel .rs-calendar button[aria-label^="2026-06-14"]').getAttribute('aria-label'),
    /2026-06-14，阅读 25 分钟，新增笔记 1 条，书籍：Alpha 20 分钟、Gamma 5 分钟，已达成每日目标/);
  assert.match(await page.locator('.rs-calendar-panel .rs-calendar button[aria-label^="2026-06-10"]').getAttribute('aria-label'),
    /2026-06-10，阅读 42 分钟，新增笔记 1 条，书籍：Delta 30 分钟、Alpha 10 分钟、Beta 2 分钟，已达成每日目标/);
  assert.match(await page.locator('.rs-calendar-panel .rs-calendar button[aria-label^="2026-06-01"]').getAttribute('aria-label'),
    /2026-06-01，阅读 45 秒，新增笔记 0 条，书籍：Epsilon 45 秒/);
  assert.equal(await page.locator('.rs-calendar-panel .rs-calendar button[disabled][aria-label^="2026-06-16"]').count(), 1);
  assert.match(await page.locator('.rs-calendar-panel .rs-row').nth(1).innerText(), /本月阅读 1 小时 23 分/);
  assert.match(await page.locator('.rs-selected-day').innerText(), /2026-06-15 · 当天阅读/);
  assert.match(await page.locator('.rs-selected-day').innerText(), /Alpha/);
  await page.locator('.rs-calendar-panel .rs-calendar button[aria-label^="2026-06-14"]').click();
  assert.match(await page.locator('.rs-selected-day').innerText(), /2026-06-14 · 当天阅读/);
  assert.match(await page.locator('.rs-selected-day').innerText(), /Gamma/);

  // Period navigation: previous month, previous year, previous day.
  await clickPeriod('上个月', 1200);
  assert.equal(await periodLabel(), '2026 年 5 月');
  assert.equal(await cardValue('阅读天数'), '1 天');
  assert.equal(await cardValue('阅读书籍'), '1 本');
  assert.equal(await page.locator('.rs-calendar-panel .rs-calendar').count(), 1);
  assert.match(await page.locator('.rs-calendar-panel .rs-calendar [aria-label^="2026-05-20"]').getAttribute('aria-label'), /2026-05-20，阅读 20 分钟/);
  await clickPeriod('下个月', 4994);
  assert.equal(await periodLabel(), '2026 年 6 月');

  await clickScope('年');
  await waitSeconds(8894);
  assert.equal(await periodLabel(), '2026 年');
  assert.equal(await cardValue('阅读天数'), '6 天');
  assert.equal(await cardValue('阅读书籍'), '5 本');
  assert.equal(await cardValue('笔记数量'), '6 条');
  assert.equal(await cardValue('阅读字数'), compactCount(70150));
  assert.equal(await cardValue('阅读速度'), '148字/分');
  assert.equal(await cardValue('日均阅读'), compactDuration(8894 / 6));
  assert.equal(await cardValue('读完书籍'), '1 本');
  assert.equal(await isVisible('.rs-trend-panel'), true);
  assert.equal(await isVisible('.rs-heatmap-panel'), true);
  assert.equal(await isVisible('.rs-calendar-panel'), false);
  assert.equal(await isVisible('.rs-status-panel'), false);
  assert.equal(await page.getByRole('button', { name: '下一年', exact: true }).isDisabled(), true);
  assert.equal((await page.locator('.rs-trend-panel .rs-bar-col').count()), 12);
  const trendTitles = await page.locator('.rs-trend-panel .rs-bar').evaluateAll(elements => elements.map(element => element.getAttribute('title')));
  assert.ok(trendTitles.includes('3月 45 分钟'));
  assert.ok(trendTitles.includes('5月 20 分钟'));
  assert.ok(trendTitles.includes('6月 1 小时 23 分'));
  assert.match(await textOf('.rs-heatmap-panel'), /2026 年阅读足迹/);
  const heatCell = page.locator('.rs-heat-cell[aria-label^="2026-06-15"]');
  assert.equal(await heatCell.getAttribute('aria-label'), '2026-06-15，阅读 15 分钟，已达成每日目标');
  assert.equal(await page.locator('.rs-heat-cell[aria-label^="2026-06-16"]').getAttribute('title'), '2026-06-16：0 秒');
  assert.match(await page.locator('.rs-trend-panel').innerText(), /年度累计 2 小时 28 分 · 阅读 6 天 · 最长连续 2 天/);
  await clickPeriod('上一年', 3600);
  assert.equal(await periodLabel(), '2025 年');
  assert.equal(await cardValue('阅读天数'), '1 天');
  assert.equal(await cardValue('读完书籍'), '1 本');
  await clickPeriod('下一年', 8894);
  assert.equal(await periodLabel(), '2026 年');

  await clickScope('日');
  await waitSeconds(900);
  assert.equal(await periodLabel(), '2026-06-15');
  assert.equal(await card('阅读天数').count(), 0, 'day scope hides reading-days card');
  assert.equal(await card('日均阅读').count(), 0, 'day scope hides daily-average card');
  assert.equal(await card('今日阅读').count(), 0, 'day scope hides duplicate today card');
  assert.equal(await card('连续阅读').count(), 0, 'day scope hides current-streak card');
  assert.equal(await card('最长连续').count(), 0, 'day scope hides longest-streak card');
  assert.equal(await cardValue('阅读书籍'), '2 本');
  assert.equal(await cardValue('笔记数量'), '2 条');
  assert.match(await cardSmall('笔记数量'), /书签 2/);
  assert.equal(await cardValue('阅读字数'), compactCount(2200));
  assert.equal(await cardValue('阅读速度'), '147字/分');
  assert.equal(await cardValue('读完书籍'), '1 本');
  assert.equal(await cardValue('书签数量'), '2 个');
  assert.equal(await isVisible('.rs-trend-panel'), false);
  assert.equal(await isVisible('.rs-heatmap-panel'), false);
  assert.equal(await isVisible('.rs-calendar-panel'), false);
  assert.equal(await isVisible('.rs-daily-panel'), false);
  assert.equal(await isVisible('.rs-weekday-panel'), false);
  assert.equal(await isVisible('.rs-calendar-note'), false);
  assert.equal(await isVisible('.rs-status-panel'), false);
  assert.equal(await isVisible('.rs-goals-panel'), true);
  assert.equal(await isVisible('.rs-ranking-panel'), true);
  assert.equal(await page.getByRole('button', { name: '后一天', exact: true }).isDisabled(), true);
  await clickPeriod('前一天', 1500);
  assert.equal(await periodLabel(), '2026-06-14');
  assert.equal(await cardValue('阅读字数'), compactCount(3600));
  assert.equal(await cardValue('阅读速度'), '144字/分');
  assert.equal(await cardValue('阅读书籍'), '2 本');
  await clickPeriod('后一天', 900);
  assert.equal(await periodLabel(), '2026-06-15');

  await clickScope('总');
  await waitSeconds(12494);

  // --- annual report and report downloads ---
  await page.getByRole('button', { name: '年度报告', exact: true }).click();
  await page.getByRole('heading', { name: /2026 年度阅读报告/ }).waitFor();
  const reportCard = label => page.locator('.report-cards .rs-card').filter({ hasText: label });
  assert.match(await reportCard('年度阅读时长').innerText(), /2 小时 28 分/);
  assert.match(await reportCard('阅读天数').innerText(), /6 天/);
  assert.match(await reportCard('累计阅读书籍').innerText(), /5 本/);
  assert.match(await reportCard('笔记数量').innerText(), /6 条/);
  assert.match(await reportCard('阅读字数').innerText(), /7\s*万\s*字/);
  const reportGoals = await page.locator('.report-goals').innerText();
  assert.match(reportGoals, /每日阅读[\s\S]*5 天达标/);
  assert.match(reportGoals, /每周阅读[\s\S]*0 周达标/);
  assert.match(reportGoals, /年度读完[\s\S]*1\/2 本/);
  assert.equal(await page.getByRole('button', { name: '报告年份', exact: true }).count(), 1);
  const md2026Download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Markdown', exact: true }).click();
  const md2026 = await md2026Download;
  assert.match(md2026.suggestedFilename(), /^iread-report-2026\.md$/);
  const md2026Text = readFileSync(await md2026.path(), 'utf8');
  assert.match(md2026Text, /# 2026 年度阅读报告/);
  assert.match(md2026Text, /- 阅读时长：2 小时 28 分/);
  assert.match(md2026Text, /- 阅读天数：6 天（最长连续 2 天）/);
  assert.match(md2026Text, /- 累计阅读书籍：5 本/);
  assert.match(md2026Text, /《Delta》/);
  const pngDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '保存图片', exact: true }).click();
  const png = await pngDownload;
  assert.match(png.suggestedFilename(), /^iread-report-2026\.png$/);
  assert.equal(readFileSync(await png.path()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await page.getByRole('button', { name: '报告年份', exact: true }).click();
  await page.getByRole('option', { name: '2025 年', exact: true }).click();
  await page.getByRole('heading', { name: /2025 年度阅读报告/ }).waitFor();
  assert.match(await reportCard('年度阅读时长').innerText(), /1 小时/);
  assert.match(await reportCard('阅读天数').innerText(), /1 天/);
  assert.match(await reportCard('累计阅读书籍').innerText(), /1 本/);
  assert.match(await reportCard('笔记数量').innerText(), /1 条/);
  assert.match(await reportCard('阅读字数').innerText(), /9,000 字/);
  assert.match(await page.locator('.report-goals').innerText(), /每日阅读[\s\S]*1 天达标/);
  assert.match(await page.locator('.report-goals').innerText(), /年度读完[\s\S]*1\/2 本/);
  await page.getByRole('button', { name: '返回统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  await waitSeconds(12494);

  // --- module visibility configuration ---
  await page.getByRole('button', { name: '配置统计模块', exact: true }).click();
  const configSheet = page.getByRole('dialog', { name: '统计模块' });
  await configSheet.waitFor();
  const calendarSwitch = configSheet.getByRole('checkbox', { name: '显示阅读日历' });
  await calendarSwitch.uncheck();
  await configSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await clickScope('月');
  await waitSeconds(4994);
  assert.equal(await isVisible('.rs-calendar-panel'), false, 'module setting hides calendar even in month scope');
  assert.equal(await isVisible('.rs-calendar-note'), true);
  await page.getByRole('button', { name: '配置统计模块', exact: true }).click();
  await configSheet.waitFor();
  await configSheet.getByRole('button', { name: '恢复全部模块', exact: true }).click();
  await configSheet.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(await isVisible('.rs-calendar-panel'), true, 'reset restores calendar module');
  await clickScope('总');
  await waitSeconds(12494);

  // --- stats management: merge and delete ---
  await page.getByRole('button', { name: '统计管理', exact: true }).click();
  const manager = page.getByRole('dialog', { name: '统计管理' });
  await manager.waitFor();
  assert.equal(await manager.locator('.rs-manager-row').count(), 6);
  await manager.getByLabel('选择《Beta》').check();
  await manager.getByLabel('选择《Epsilon》').check();
  await manager.getByRole('button', { name: '合并目标', exact: true }).click();
  await page.getByRole('option', { name: /^Beta/ }).click();
  await manager.getByRole('button', { name: '合并到所选书', exact: true }).click();
  const mergeConfirm = page.locator('dialog.dialog-panel[open]');
  await mergeConfirm.getByRole('button', { name: '合并记录', exact: true }).click();
  await manager.getByText(/已把 2 本书的记录合并到《Beta》/).waitFor();
  await manager.getByRole('button', { name: '关闭', exact: true }).click();
  await waitSeconds(12494);
  const betaRank = page.locator('.rs-rank-item').filter({ hasText: 'Beta' });
  assert.equal((await betaRank.locator('.rs-rank-main strong').innerText()).trim(), compactDuration(494));
  assert.equal(await page.locator('.rs-rank-item').count(), 5);
  await page.getByRole('button', { name: '统计管理', exact: true }).click();
  await manager.waitFor();
  await manager.getByLabel('选择《Beta》').check();
  await manager.getByRole('button', { name: '删除所选记录', exact: true }).click();
  const deleteConfirm = page.locator('dialog.dialog-panel[open]');
  await deleteConfirm.getByRole('button', { name: '删除记录', exact: true }).click();
  await manager.getByText(/已删除 1 本书的阅读记录/).waitFor();
  await manager.getByRole('button', { name: '关闭', exact: true }).click();
  await waitSeconds(12000);

  // Reopening the stats page restores both the last scope and selected day.
  await clickScope('日');
  await waitSeconds(600);
  await clickPeriod('前一天', 1500);
  await page.waitForFunction(() => {
    const view = JSON.parse(localStorage.getItem('iread.statsView.v1') || '{}');
    return view.scope === 'day' && view.selected === '2026-06-14';
  });
  await page.getByRole('button', { name: '我的书架', exact: true }).click();
  await page.getByRole('heading', { name: '我的书架' }).waitFor();
  await page.getByRole('button', { name: '阅读统计', exact: true }).click();
  await page.getByRole('heading', { name: '阅读统计' }).waitFor();
  await waitSeconds(1500);
  assert.equal(await scopeButton('日').getAttribute('aria-pressed'), 'true', 'last stats scope is restored');
  assert.equal(await periodLabel(), '2026-06-14', 'last selected day is restored');

  // --- empty account state ---
  const emptyContext = await browser.newContext({ baseURL, viewport: { width: 1100, height: 1000 }, timezoneId: 'Asia/Shanghai' });
  const empty = await emptyContext.newPage();
  const emptyErrors = [];
  empty.on('pageerror', error => emptyErrors.push(error.message));
  await register(empty, `stats-empty-${Date.now()}`);
  await empty.getByRole('button', { name: '阅读统计', exact: true }).click();
  await empty.getByRole('heading', { name: '阅读统计' }).waitFor();
  await empty.locator('.rs-summary .rs-total strong[title="0 秒"]').waitFor();
  assert.equal(await empty.locator('.rs-scope-tabs').getByRole('button', { name: '月', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await empty.locator('.rs-period-nav').count(), 1);
  assert.equal(await empty.locator('.rs-calendar-panel').isVisible(), true);
  assert.equal((await empty.locator('.rs-ranking-panel .rs-empty').innerText()).trim(), '这段时间还没有阅读记录');
  assert.equal((await empty.locator('.rs-goals-panel').innerText()).includes('还没有阅读目标'), true);
  assert.equal((await empty.locator('.rs-weekday-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '—');
  assert.equal((await empty.locator('.rs-weekday-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('small').innerText()).trim(), '暂无数据');
  assert.equal((await empty.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '最常阅读' }).locator('strong').innerText()).trim(), '—');
  assert.equal((await empty.locator('.rs-hours-panel .rs-mini-metrics > div').filter({ hasText: '平均开始' }).locator('strong').innerText()).trim(), '—');
  assert.equal(await empty.getByRole('button', { name: '导出 CSV', exact: true }).isDisabled(), true);
  assert.equal(await empty.getByRole('button', { name: '导出 JSON', exact: true }).isDisabled(), true);
  await emptyContext.close();

  assert.deepEqual(errors, [], 'no page errors');
  assert.deepEqual(emptyErrors, [], 'no page errors in empty account');
  console.log('PASS: stats values, scopes, navigation, modules, calendar, heatmap, exports, report, management and empty state');
} finally {
  await browser.close();
}
