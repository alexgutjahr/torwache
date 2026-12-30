import assert from 'node:assert/strict';
import { join } from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { onTestFinished } from 'vitest';
import type { browser as BrowserApi } from 'wxt/browser';

import type { Entry } from '../../extension/lib/domains';

// Puppeteer evaluates callbacks inside the extension page, where Chrome exposes
// its API as `chrome`. WXT's browser type keeps the tests aligned with the same
// cross-browser API contract used by the extension itself.
declare const chrome: typeof BrowserApi;

const EXTENSION = join(import.meta.dirname, '..', '..', '.output', 'chrome-mv3');

/**
 * Chrome startup, MV3 service-worker wakeups, navigation interception, and
 * declarativeNetRequest writes can all stall briefly under load. Keep one
 * generous deadline for those browser operations so a fast assertion is not
 * made flaky by the machine running it.
 */
export const CHROME_TIMEOUT = 20_000;

/**
 * Starts a Chrome with the built extension for the running test and opens the
 * manager in it. Every host name leads to this machine.
 */
export async function launchExtension(): Promise<{ browser: Browser; manager: Page }> {
  const browser = await puppeteer.launch({
    pipe: true,
    enableExtensions: [EXTENSION],
    args: [
      '--host-resolver-rules=MAP * 127.0.0.1',
      // A CI runner has no user namespaces for Chrome's sandbox and a small
      // /dev/shm, so the browser dies on launch without these. Left off
      // locally, where the sandbox works and is worth keeping.
      ...(process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ],
  });
  onTestFinished(() => browser.close());

  const worker = await browser.waitForTarget(
    (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
    { timeout: CHROME_TIMEOUT },
  );
  const manager = await browser.newPage();
  await manager.goto(new URL('/options.html', worker.url()).href);
  return { browser, manager };
}

/** Stores a blocklist and waits until Chrome enforces a rule for every entry. */
export async function block(
  manager: Page,
  entries: ReadonlyArray<Pick<Entry, 'domain' | 'includeSubdomains'>>,
): Promise<void> {
  await manager.evaluate(
    async (list) => {
      await chrome.storage.local.set({
        entries: {
          version: 1,
          entries: list.map((entry) => ({ ...entry, id: entry.domain, enabled: true })),
        },
      });
    },
    [...entries],
  );
  await manager.waitForFunction(
    async (count) => (await chrome.declarativeNetRequest.getDynamicRules()).length === count,
    { timeout: CHROME_TIMEOUT },
    entries.length,
  );
}

/** Opens an address that Chrome may refuse, which Puppeteer reports as an error. */
export async function visit(page: Page, url: string): Promise<void> {
  await page.goto(url, { timeout: CHROME_TIMEOUT }).catch(() => undefined);
}

export async function expectBlockedPage(page: Page, host: string): Promise<void> {
  await page
    .waitForFunction(() => location.pathname.endsWith('/blocked.html'), {
      timeout: CHROME_TIMEOUT,
    })
    .catch(() => assert.fail(`expected the blocked page for ${host}, got ${page.url()}`));
  const { protocol, search } = new URL(page.url());
  assert.equal(protocol, 'chrome-extension:');
  assert.equal(search, `?host=${host}`);
}
