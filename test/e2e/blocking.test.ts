import assert from 'node:assert/strict';
import { test } from 'vitest';

import { block, expectBlockedPage, launchExtension, visit } from '../support/chrome';
import { startSites } from '../support/sites';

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

  // In one tab, because neither a blocked page nor a navigation that brings no
  // page may hide where the next one ends.
  const page = await browser.newPage();
  for (const host of ['online.localhost', 'cached.localhost']) {
    for (const url of [at(host), at('short.localhost', '/redirect', at(host))]) {
      await page.goto(at('safe.localhost'));
      await visit(page, at('safe.localhost', '/nothing'));
      await visit(page, url);
      await expectBlockedPage(page, host);
    }
  }

  await cached.reload().catch(() => undefined);
  await expectBlockedPage(cached, 'cached.localhost');
});

test('a page stays open when its site gets blocked, until it navigates', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  const open = await browser.newPage();
  const loaded = visit(open, at('blocked.test', '/unfinished'));
  await open.waitForFunction(() => document.title === 'unfinished');
  await block(manager, [{ domain: 'blocked.test', includeSubdomains: true }]);

  // Chrome reports a lost connection the way it reports a navigation that failed.
  const other = await browser.newPage();
  await visit(other, at('safe.test', '/break'));
  await loaded;
  await visit(other, at('blocked.test'));
  await expectBlockedPage(other, 'blocked.test');
  assert.equal(await open.title(), 'unfinished');

  await visit(open, open.url());
  await expectBlockedPage(open, 'blocked.test');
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

  // Two presses are enough unless the machine is so slow that the page is requested twice.
  for (let presses = 0; presses < 5 && page.url() !== start; presses++) {
    await page.evaluate(() => {
      document.title = 'left';
      history.back();
    });
    // Back ends on the link or on a blocked page that loads anew.
    await page.waitForFunction(
      (url) =>
        location.href === url ||
        (location.pathname.endsWith('/blocked.html') && document.title !== 'left'),
      {},
      start,
    );
  }
  assert.equal(page.url(), start);
});

test('a narrow entry blocks its host in every spelling and leaves other subdomains open', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  // Chrome takes no more than 1,000 rules with an expression, and no long expression.
  const longDomain = `${'a'.repeat(60)}.${'b'.repeat(60)}.example`;
  const others = Array.from({ length: 1_000 }, (_, index) => `site${index}.example`);
  await block(
    manager,
    [...others, longDomain, 'narrow.test'].map((domain) => ({
      domain,
      includeSubdomains: false,
    })),
  );

  const page = await browser.newPage();
  const framed = async (host: string): Promise<string> => {
    await page.goto(at('safe.test', '/frame', at(host)));
    const frame = await page.waitForFrame((candidate) => candidate !== page.mainFrame());
    return frame.title();
  };

  for (const host of [
    'narrow.test',
    'www.narrow.test',
    'narrow.test.',
    'site999.example',
    longDomain,
  ]) {
    assert.notEqual(await framed(host), 'opened', `${host} opened in a frame`);
    await visit(page, at(host));
    await expectBlockedPage(page, host.replace(/\.$/, ''));
  }

  assert.equal(await framed('other.narrow.test'), 'opened');
  await page.goto(at('other.narrow.test'));
  assert.equal(await page.title(), 'opened');
});
