import assert from 'node:assert/strict';
import type { Page } from 'puppeteer';
import { expect, test } from 'vitest';
import type { browser as BrowserApi } from 'wxt/browser';

import { CHROME_TIMEOUT, expectBlockedPage, launchExtension, visit } from '../support/chrome';
import { startSites } from '../support/sites';

declare const chrome: typeof BrowserApi;

interface ExtensionStorage {
  entries?: { version: number; entries: Array<{ domain: string }> };
}

type StorageGetKeys = string | string[] | null | undefined;
type StorageItems = Record<string, unknown>;

async function clickWhenReady(page: Page, selector: string): Promise<void> {
  await page.locator(selector).setTimeout(CHROME_TIMEOUT).click();
}

async function waitUntilEditable(manager: Page): Promise<void> {
  await manager.waitForFunction(
    () => !document.querySelector('#domain')?.hasAttribute('disabled'),
    { timeout: CHROME_TIMEOUT },
  );
}

async function addDomain(manager: Page, domain: string): Promise<void> {
  await waitUntilEditable(manager);
  await manager.type('#domain', domain);
  await manager.click('#add-form button[type="submit"]');
}

/** Waits until the stored list and Chrome's rules both hold this many entries. */
async function waitForEntries(manager: Page, count: number): Promise<void> {
  await manager.waitForFunction(
    async (expected) => {
      const { entries } = await chrome.storage.local.get<ExtensionStorage>('entries');
      const rules = await chrome.declarativeNetRequest.getDynamicRules();
      return (
        entries?.version === 1 &&
        entries.entries.length === expected &&
        rules.length === expected
      );
    },
    { timeout: CHROME_TIMEOUT },
    count,
  );
}

/**
 * Rule state is written by the service worker while the page re-renders the row
 * independently. Waiting only on the rules can hand the next click a node that
 * is about to be replaced, so wait for the row to settle too.
 */
async function toggleEntry(manager: Page, enabled: boolean): Promise<void> {
  await clickWhenReady(manager, '[data-toggle]');
  await manager.waitForFunction(
    async (expected) =>
      document.querySelector('[data-toggle]')?.getAttribute('aria-checked') ===
        String(expected) &&
      (await chrome.declarativeNetRequest.getDynamicRules()).length === Number(expected),
    { timeout: CHROME_TIMEOUT },
    enabled,
  );
}

/** Waits until the manager locks the list, says why, and offers one way to recover. */
async function expectRecovery(manager: Page, button: string, reason: RegExp): Promise<void> {
  await manager.waitForFunction(
    (selector) =>
      !document.querySelector(selector)?.hasAttribute('hidden') &&
      document.querySelector('#domain')?.hasAttribute('disabled'),
    { timeout: CHROME_TIMEOUT },
    button,
  );
  assert.match(await manager.$eval('#enforcing', (node) => node.textContent), reason);
}

test('the unpacked extension manages and enforces a blocklist in Chrome', async () => {
  const { browser, manager } = await launchExtension();
  const at = await startSites();

  await addDomain(manager, 'blocked.test');
  await waitForEntries(manager, 1);

  const blocked = await browser.newPage();
  await visit(blocked, at('blocked.test', '/private?token=sensitive#fragment'));
  await expectBlockedPage(blocked, 'blocked.test');
  assert.equal(await blocked.$eval('#host', (node) => node.textContent), 'blocked.test');

  const launcher = await browser.newPage();
  await launcher.goto(at('safe.test', '/link', at('blocked.test', '/from-link?token=secret')));
  const popup = new Promise<Page | null>((resolve) => launcher.once('popup', resolve));
  await launcher.click('a[target]');
  const linked = await popup;
  assert.ok(linked);
  await expectBlockedPage(linked, 'blocked.test');

  await manager.bringToFront();
  await toggleEntry(manager, false);
  await toggleEntry(manager, true);

  await manager.focus('[data-theme-choice="system"]');
  await manager.keyboard.press('ArrowRight');
  await manager.waitForFunction(() => document.documentElement.dataset.theme === 'dark', {
    timeout: CHROME_TIMEOUT,
  });
  assert.equal(
    await manager.$eval(
      '[data-theme-choice="dark"]',
      (input) => input instanceof HTMLInputElement && input.checked,
    ),
    true,
  );

  await clickWhenReady(manager, '[data-remove]');
  const confirmation = await manager.$eval('[data-remove]', (button) => {
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error('remove control is not a button');
    }
    const state = { label: button.getAttribute('aria-label'), text: button.textContent };
    // Inspect and confirm in one browser task: the button returns to Remove
    // as soon as it loses focus.
    button.click();
    return state;
  });
  assert.deepEqual(confirmation, {
    label: 'Confirm removal of blocked.test',
    text: 'Confirm',
  });
  await waitForEntries(manager, 0);
  await manager.waitForFunction(() => document.activeElement?.id === 'domain', {
    timeout: CHROME_TIMEOUT,
  });
});

test('the manager repairs damaged storage and concurrent tabs preserve every change', async () => {
  const { browser, manager } = await launchExtension();

  await manager.evaluateOnNewDocument(() => {
    const original = chrome.storage.local.get.bind(chrome.storage.local) as (
      keys?: StorageGetKeys,
    ) => Promise<StorageItems>;
    let fail = true;
    Reflect.set(chrome.storage.local, 'get', async (keys?: StorageGetKeys) => {
      if (fail) {
        fail = false;
        throw new Error('simulated initial read failure');
      }
      return original(keys);
    });
  });
  await manager.reload();

  await expectRecovery(manager, '#retry-storage', /could not be loaded/);
  await clickWhenReady(manager, '#retry-storage');
  await addDomain(manager, 'stale.example');
  await waitForEntries(manager, 1);
  await waitUntilEditable(manager);
  await manager.waitForFunction(
    () => document.querySelector('#enforcing')?.textContent.includes('enforcing 1'),
    { timeout: CHROME_TIMEOUT },
  );

  // A damaged or future-version envelope must not leave an uneditable list
  // while Chrome silently keeps enforcing the old rule.
  await manager.evaluate(async () => {
    await chrome.storage.local.set({ entries: { version: 999, entries: [] } });
  });
  await expectRecovery(manager, '#reset-storage', /damaged/);
  const blocked = await browser.newPage();
  await blocked.goto(new URL('/blocked.html?host=stale.example', manager.url()).href);
  const script = await blocked.$eval('script[type="module"]', (node) =>
    node.getAttribute('src'),
  );
  // Importing a module again hands over how its first run ended.
  await blocked.evaluate(`import('${script}').then(() => undefined)`);
  await manager.bringToFront();

  await clickWhenReady(manager, 'aria/Reset blocklist');
  assert.equal(
    await manager.$eval('#reset-storage', (button) => button.textContent),
    'Confirm reset',
  );
  await clickWhenReady(manager, 'aria/Confirm reset');
  await waitForEntries(manager, 0);
  await waitUntilEditable(manager);

  const secondManager = await browser.newPage();
  await secondManager.goto(manager.url());
  await waitUntilEditable(secondManager);

  const managers = [
    { page: manager, domain: 'example.com' },
    { page: secondManager, domain: 'example.org' },
  ];
  for (const { page, domain } of managers) await page.type('#domain', domain);
  await Promise.all(
    managers.map(({ page }) =>
      page.$eval('#add-form', (form) => {
        if (!(form instanceof HTMLFormElement)) throw new Error('add form is missing');
        form.requestSubmit();
      }),
    ),
  );
  for (const { page } of managers) {
    await expect
      .poll(() => page.$eval('#add-form button', (button) => button.hasAttribute('disabled')), {
        timeout: CHROME_TIMEOUT,
      })
      .toBe(false);
  }

  const finalState = await manager.evaluate(async () => {
    const { entries } = await chrome.storage.local.get<ExtensionStorage>('entries');
    return {
      domains: entries?.entries.map(({ domain }) => domain).sort(),
      rules: (await chrome.declarativeNetRequest.getDynamicRules()).length,
    };
  });
  assert.deepEqual(finalState, { domains: ['example.com', 'example.org'], rules: 2 });
});
