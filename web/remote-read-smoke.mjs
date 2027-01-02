// Remote read regression: PDF/EPUB open through Range reads, not a full GET,
// and an explicit download still saves the complete file for offline use.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openShelf, revealReader, launchBrowser } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.match(new URL(baseURL).hostname, /^(127\.0\.0\.1|localhost)$/);
const username = `remote-read-${Date.now()}`;
const password = 'disposable-remote-read-password';
const browser = await launchBrowser();
try {
  const errors = [];
  const firstContext = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const first = await firstContext.newPage();
  first.on('pageerror', error => errors.push(`first: ${error.message}`));
  await first.goto('/');
  await first.getByRole('button', { name: /立即注册/ }).click();
  await first.getByLabel('用户名').fill(username);
  await first.getByLabel('密码').fill(password);
  await first.getByRole('button', { name: '注册并开始阅读' }).click();
  await openShelf(first);
  await first.locator('input[type=file]').setInputFiles([
    fileURLToPath(new URL('fixtures/lamp.pdf', import.meta.url)),
    fileURLToPath(new URL('fixtures/smoke-reader.epub', import.meta.url)),
  ]);
  await first.getByText('已导入 2 本书', { exact: true }).waitFor();
  await first.getByText('已导入 2 本书', { exact: true }).waitFor({ state: 'hidden' });
  await first.getByText('↻ 同步', { exact: true }).click();
  await first.getByText('同步完成', { exact: true }).waitFor({ timeout: 30000 });

  const secondContext = await browser.newContext({ baseURL, viewport: { width: 1100, height: 800 } });
  const second = await secondContext.newPage();
  second.on('pageerror', error => errors.push(`second: ${error.message}`));
  const requests = [];
  second.on('request', request => {
    if (request.url().includes('/api/blobs/')) {
      requests.push({ method: request.method(), range: request.headers()['range'] || '', url: request.url() });
    }
  });
  let forceDirectFailure = false;
  let forcedDirectAttempts = 0;
  await second.route(url => url.pathname.endsWith('/download-ticket'), async route => {
    if (!forceDirectFailure) {
      await route.continue();
      return;
    }
    const original = await route.fetch();
    if (!original.ok()) {
      await route.fulfill({ status: original.status() });
      return;
    }
    const ticket = await original.json();
    if (ticket.transfer !== 'proxy') {
      await route.fulfill({ json: ticket });
      return;
    }
    forcedDirectAttempts++;
    await route.fulfill({
      json: { ...ticket, transfer: 'direct', url: `${baseURL}/api/health?forced-direct=1`, expiresAt: Date.now() + 60_000 },
    });
  });
  await second.goto('/');
  await second.getByLabel('用户名').fill(username);
  await second.getByLabel('密码').fill(password);
  await second.getByRole('button', { name: '进入书架', exact: true }).click();
  await openShelf(second);

  const pdfCover = second.locator('.book-card[data-format="pdf"] .cover').first();
  const epubCover = second.locator('.book-card[data-format="epub"] .cover').first();
  await pdfCover.waitFor();
  await epubCover.waitFor();

  // A remote PDF opens directly, without downloading the whole blob first.
  await pdfCover.click();
  await second.locator('foliate-view').waitFor({ timeout: 30000 });
  await second.waitForFunction(() => document.querySelector('foliate-view')?.renderer?.getContents?.()
    .some(content => content.doc?.body?.textContent?.includes('River page 1')), null, { timeout: 30000 });

  // A remote EPUB uses the zip.js range reader and remains readable.
  await revealReader(second);
  await second.getByRole('button', { name: '返回书架', exact: true }).click();
  await second.locator('.reader-shell').waitFor({ state: 'hidden' });
  await openShelf(second);
  forceDirectFailure = true;
  await epubCover.click();
  await second.locator('foliate-view').waitFor({ timeout: 30000 });
  let epubReady = false;
  for (let i = 0; i < 200 && !epubReady; i++) {
    for (const frame of second.frames().filter(frame => frame !== second.mainFrame())) {
      if (await frame.getByRole('heading', { name: 'Smoke test chapter one', exact: true }).isVisible().catch(() => false)) {
        epubReady = true;
        break;
      }
    }
    if (epubReady) break;
    const failure = await second.locator('.reader-loading[role=alert]').textContent({ timeout: 100 }).catch(() => null);
    if (failure) throw new Error(failure);
    await second.waitForTimeout(150);
  }
  assert.ok(epubReady, 'remote EPUB rendered its first chapter');

  assert.ok(requests.some(request => request.method === 'POST' && request.url.endsWith('/download-ticket')), 'remote open requests a transfer ticket');
  assert.ok(forcedDirectAttempts > 0, 'a failing direct URL is attempted before proxy fallback');
  assert.ok(requests.some(request => request.method === 'GET' && request.range.startsWith('bytes=')), 'remote open uses Range GET');
  assert.ok(!requests.some(request => request.method === 'GET' && !request.range), 'streaming open does not issue a full GET');

  // Returning from the streamed books must not leave a full local copy.
  await revealReader(second);
  await second.getByRole('button', { name: '返回书架', exact: true }).click();
  await second.locator('.reader-shell').waitFor({ state: 'hidden' });
  await openShelf(second);
  await second.waitForFunction(() => document.querySelector('.book-card[data-format="pdf"]')?.getAttribute('data-source') === 'server');
  await second.waitForFunction(() => document.querySelector('.book-card[data-format="epub"]')?.getAttribute('data-source') === 'server');

  // Explicit download still uses the full verified path and enables offline use.
  await epubCover.click({ button: 'right' });
  const sheet = second.getByRole('dialog', { name: '书籍操作' });
  await sheet.waitFor();
  await sheet.getByRole('button', { name: /下载到本机/ }).click();
  await second.getByText('已下载到本机', { exact: true }).waitFor({ timeout: 30000 });
  await second.waitForFunction(() => document.querySelector('.book-card[data-format="epub"]')?.getAttribute('data-source') === 'local');
  assert.ok(requests.some(request => request.method === 'GET' && !request.range), 'explicit download performs a full GET');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS: remote PDF/EPUB Range reads and explicit download');
} finally {
  await browser.close();
}
