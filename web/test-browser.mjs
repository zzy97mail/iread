import { chromium, firefox } from '@playwright/test';

export async function launchBrowser() {
  const engine = process.env.IREAD_TEST_ENGINE === 'firefox' ? firefox : chromium;
  const browser = await engine.launch({ executablePath: process.env.IREAD_TEST_BROWSER || undefined });
  console.log(engine.name(), browser.version());
  return browser;
}
