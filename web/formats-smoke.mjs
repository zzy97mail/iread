import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openShelf, launchBrowser, revealReader } from './test-browser.mjs';

const baseURL = process.env.IREAD_TEST_URL;
assert.equal(new URL(baseURL).hostname, '127.0.0.1');
const browser = await launchBrowser();
const page = await browser.newPage({ baseURL, viewport: { width: 450, height: 800 } });
const errors = [];
page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
page.on('response', response => { if (response.status() >= 400) console.warn(response.status(), response.url()); });
const button = name => page.getByRole('button', { name, exact: true });
const files = ['river.fb2', 'stream.fbz', 'bridge.cbz', 'lamp.pdf', 'head-image.epub'];
try {
  await page.goto('/');
  await page.getByRole('button', { name: /立即注册/ }).click();
  await page.getByLabel('用户名').fill(`formats-${Date.now()}`);
  await page.getByLabel('密码').fill('disposable-format-password');
  await button('注册并开始阅读').click();
  await openShelf(page);
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '书架操作', exact: true }).click();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(files.map(name => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url))));
  await page.getByText('已导入 5 本书').waitFor();
  for (const file of files) {
    const [name, ext] = file.split('.');
    // These fixtures now import with their embedded metadata titles; format is stable.
    const read = page.locator(`.book-card[data-format="${ext}"] .cover`);
    const visible = async index => {
      try {
        await page.waitForFunction(({ ext, index }) => {
          const view = document.querySelector('foliate-view');
          const content = view?.renderer?.getContents?.() ?? [];
          if (view?.lastLocation?.section?.current !== index) return false;
          return content.some(({ doc }) => {
            if (!doc?.body) return false;
            if (ext === 'pdf') return doc.querySelector('#canvas canvas')?.width > 0 && doc.body.textContent.includes(`River page ${index+1}`);
            if (ext === 'cbz') return doc.images[0]?.naturalWidth === (index ? 320 : 300);
            return doc.body.textContent.includes(index ? '桥边有一盏灯。' : '沿溪过石桥。');
          });
        }, { ext, index }, { timeout: 6000 });
      } catch (error) {
        console.error(file, index, await page.evaluate(() => {
          const view = document.querySelector('foliate-view');
          return [document.body.innerText, view?.lastLocation?.section, view?.renderer?.getContents?.().map(({doc}) => doc?.body?.innerText)];
        }));
        throw error;
      }
    };
    await read.click(); await visible(0);
    await page.locator('.reader-loading').waitFor({ state: 'hidden' });
    await page.waitForTimeout(80);
    let headMargin = null;
    if (ext === 'epub') {
      await page.waitForFunction(() => {
        const renderer = document.querySelector('foliate-view')?.renderer;
        const image = renderer?.getContents?.()[0]?.doc?.querySelector('.iread-bleed-image');
        return renderer?.hasAttribute('head-overlay')
          && Number.parseFloat(renderer?.getAttribute('head-margin') || '0') > 0
          && Number.parseFloat(renderer?.getAttribute('foot-margin') || '0') > 0
          && renderer?.heads?.[0]?.style.display === 'none'
          && Math.abs(image?.getBoundingClientRect().top ?? -1) < 0.5;
      }, null, { timeout: 6000 });
      headMargin = await page.evaluate(() => document.querySelector('foliate-view')?.renderer?.getAttribute('head-margin'));
    }
    await page.keyboard.press('PageDown'); await visible(1);
    if (ext === 'epub') {
      await page.waitForFunction(expected => {
        const renderer = document.querySelector('foliate-view')?.renderer;
        return renderer?.getAttribute('head-margin') === expected
          && renderer?.heads?.[0]?.style.display === 'grid'
          && !!renderer?.heads?.[0]?.textContent?.trim();
      }, headMargin, { timeout: 6000 });
    }
    await revealReader(page);
    await button('返回书架').click();
    await page.locator('.reader-shell').waitFor({ state: 'hidden' });
    await read.click(); await visible(1);
    await page.locator('.reader-loading').waitFor({ state: 'hidden' });
    await page.waitForTimeout(80);
    await page.waitForFunction(() => !document.querySelector('.reader-layer.is-opening'), { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(160);
    await page.keyboard.press('PageUp'); await visible(0);
    await revealReader(page);
    await button('返回书架').click();
    await page.locator('.reader-shell').waitFor({ state: 'hidden' });
    console.log('PASS: import, render, forward, resume, back:', file);
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
