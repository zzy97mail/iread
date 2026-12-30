import { chromium, firefox } from '@playwright/test';

export async function launchBrowser() {
  const engine = process.env.IREAD_TEST_ENGINE === 'firefox' ? firefox : chromium;
  const browser = await engine.launch({ executablePath: process.env.IREAD_TEST_BROWSER || undefined });
  console.log(engine.name(), browser.version());
  return browser;
}

/** In v0.16 reading shows only content + page header/footer; center tap reveals both menus. */
export async function revealReader(page) {
  const bar = page.locator('.reader-bar');
  if (await bar.isVisible().catch(() => false)) return;
  let frame = null;
  let best = -1;
  for (const candidate of page.frames().filter(item => item !== page.mainFrame())) {
    const info = await candidate.evaluate(() => ({
      length: document.body?.innerText?.trim().length ?? 0,
      width: window.innerWidth,
      height: window.innerHeight,
    })).catch(() => null);
    if (!info || !info.width || !info.height) continue;
    if (info.length > best) { best = info.length; frame = candidate; }
  }
  if (frame) {
    await frame.evaluate(() => {
      const init = {
        bubbles: true, cancelable: true, pointerType: 'mouse', button: 0,
        pointerId: 1, isPrimary: true,
        clientX: window.innerWidth / 2, clientY: window.innerHeight / 2,
      };
      document.body.dispatchEvent(new PointerEvent('pointerdown', init));
      document.body.dispatchEvent(new PointerEvent('pointerup', init));
      document.body.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, clientX: window.innerWidth / 2, clientY: window.innerHeight / 2,
      }));
    }).catch(() => {});
  } else {
    const pre = page.locator('.txt-reader');
    const box = await pre.boundingBox();
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
  await bar.waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('.reader-menu').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
}

/** Open an in-app CustomSelect and choose an option by its visible label. */
export async function chooseCustomOption(page, triggerName, optionName, scope = page) {
  await scope.getByRole('button', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: optionName, exact: true }).click();
}


/** v0.17 opens on the Reading home page; navigate to the shelf when a test needs it. */
export async function openShelf(page) {
  const heading = page.getByRole('heading', { name: '我的书架' });
  if (await heading.isVisible().catch(() => false)) return;
  await page.getByRole('button', { name: '我的书架', exact: true }).first().click();
  await heading.waitFor();
}
