import assert from 'node:assert/strict';
import type { Page } from 'puppeteer';
import { test } from 'vitest';

import { block, expectBlockedPage, launchExtension, visit } from '../support/chrome';
import { startSites } from '../support/sites';

async function blockedPagesInHistory(page: Page): Promise<number> {
  const session = await page.createCDPSession();
  const { entries } = await session.send('Page.getNavigationHistory');
  return entries.filter(({ url }) => url.includes('/blocked.html')).length;
}

test('a blocked site stays closed however a navigation reaches it', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  // A site that answers from its own service worker never becomes a network
  // request, so it has to be opened once before it is blocked.
  const cached = await browser.newPage();
  await cached.goto(at('cached.localhost', '/install'));
  await cached.waitForFunction(() => document.title === 'installed');
  await cached.goto(at('cached.localhost'));
  assert.equal(await cached.title(), 'opened offline');

  await block(manager, [
    { domain: 'cached.localhost', includeSubdomains: true },
    { domain: 'online.localhost', includeSubdomains: true },
  ]);

  for (const host of ['online.localhost', 'cached.localhost']) {
    const typed = await browser.newPage();
    await visit(typed, at(host));
    await expectBlockedPage(typed, host);

    const redirected = await browser.newPage();
    await visit(redirected, at('short.localhost', '/redirect', at(host)));
    await expectBlockedPage(redirected, host);
    assert.equal(await blockedPagesInHistory(redirected), 1);
  }

  await cached.reload().catch(() => undefined);
  await expectBlockedPage(cached, 'cached.localhost');
});

test('the way back leads out of the blocked page', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  await block(manager, [{ domain: 'blocked.test', includeSubdomains: true }]);

  const page = await browser.newPage();
  const start = at('safe.test', '/link', at('blocked.test'));
  await page.goto(start);
  await page.click('a');
  await expectBlockedPage(page, 'blocked.test');
  assert.equal(await blockedPagesInHistory(page), 1);

  for (let presses = 0; presses < 2 && page.url() !== start; presses++) {
    await page.evaluate(() => history.back());
    await page
      .waitForFunction((url) => location.href === url, { timeout: 2_000 }, start)
      .catch(() => undefined);
  }
  assert.equal(page.url(), start);
});

test('a narrow entry blocks its host in every spelling and leaves other subdomains open', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  const longDomain = `${'a'.repeat(60)}.${'b'.repeat(60)}.example`;
  await block(manager, [
    { domain: longDomain, includeSubdomains: false },
    { domain: 'narrow.test', includeSubdomains: false },
  ]);

  const page = await browser.newPage();
  const framed = async (host: string): Promise<string> => {
    await page.goto(at('safe.test', '/frame', at(host)));
    const frame = await page.waitForFrame((candidate) => candidate !== page.mainFrame());
    return frame.title();
  };

  for (const host of ['narrow.test', 'www.narrow.test', 'narrow.test.', longDomain]) {
    assert.notEqual(await framed(host), 'opened', `${host} opened in a frame`);
    await visit(page, at(host));
    await expectBlockedPage(page, host.replace(/\.$/, ''));
  }

  assert.equal(await framed('other.narrow.test'), 'opened');
  await page.goto(at('other.narrow.test'));
  assert.equal(await page.title(), 'opened');
});
