import assert from 'node:assert/strict';
import { join } from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { onTestFinished } from 'vitest';
import type { browser as BrowserApi } from 'wxt/browser';

import type { Entry } from '../../extension/lib/domains';

// Puppeteer evaluates callbacks inside the extension page, where Chrome exposes
// its API as `chrome`. WXT's browser type keeps the tests aligned with the same
// cross-browser API contract used by the extension itself.
declare global {
  const chrome: typeof BrowserApi;
}

interface ExtensionStorage {
  entries?: { version: number; entries: Entry[] };
}

const EXTENSION = join(import.meta.dirname, '..', '..', '.output', 'chrome-mv3');

/**
 * Starts a Chrome with the built extension for the running test and opens the
 * manager in it. Every host name leads to this machine.
 */
export async function launchExtension(): Promise<{ browser: Browser; manager: Page }> {
  const browser = await puppeteer.launch({
    pipe: true,
    enableExtensions: [EXTENSION],
    // Even a fresh profile saves to the Downloads folder of whoever runs the tests.
    downloadBehavior: { policy: 'deny' },
    args: [
      '--host-resolver-rules=MAP * 127.0.0.1',
      // A CI runner has no user namespaces for Chrome's sandbox, so the browser
      // dies on launch without this. Left off locally, where the sandbox works
      // and is worth keeping.
      ...(process.env.CI ? ['--no-sandbox'] : []),
    ],
  });
  onTestFinished(() => browser.close());

  const worker = await browser.waitForTarget(
    (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
  );
  const manager = await browser.newPage();
  await manager.goto(new URL('/options.html', worker.url()).href);
  return { browser, manager };
}

/** Stores a blocklist and waits until Chrome blocks every entry. */
export async function block(
  manager: Page,
  entries: ReadonlyArray<Pick<Entry, 'domain' | 'includeSubdomains'>>,
): Promise<void> {
  await manager.evaluate(async (list) => {
    await chrome.storage.local.set({
      entries: {
        version: 1,
        entries: list.map((entry) => ({ ...entry, id: entry.domain, enabled: true })),
      },
    });
  }, entries);
  await waitForEntries(manager, entries.length);
}

/** Waits until the stored list and Chrome's rules both name this many domains. */
export async function waitForEntries(manager: Page, count: number): Promise<void> {
  await manager.waitForFunction(
    async (expected) => {
      const { entries } = await chrome.storage.local.get<ExtensionStorage>('entries');
      const rules = await chrome.declarativeNetRequest.getDynamicRules();
      const blocked = rules.flatMap(({ condition }) => condition.requestDomains ?? []);
      return (
        entries?.version === 1 &&
        entries.entries.length === expected &&
        blocked.length === expected
      );
    },
    {},
    count,
  );
}

/** Opens an address that Chrome may refuse, which Puppeteer reports as an error. */
export async function visit(page: Page, url: string): Promise<void> {
  await page.goto(url).catch(() => undefined);
}

export async function expectBlockedPage(page: Page, host: string): Promise<void> {
  await page
    .waitForFunction(() => location.pathname.endsWith('/blocked.html'))
    .catch(() => assert.fail(`expected the blocked page for ${host}, got ${page.url()}`));
  // Chrome 123 does not tell Puppeteer about every new address, but the tab knows its own.
  const { protocol, search } = new URL(await page.evaluate(() => location.href));
  assert.equal(protocol, 'chrome-extension:');
  assert.equal(search, `?host=${host}`);
}
