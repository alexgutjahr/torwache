import assert from 'node:assert/strict';
import type { Page } from 'puppeteer';
import { test } from 'vitest';

import {
  block,
  expectBlockedPage,
  launchExtension,
  visit,
  waitForEntries,
} from '../support/chrome';
import { startSites } from '../support/sites';

async function addDomain(manager: Page, domain: string): Promise<void> {
  await manager.locator('#domain').fill(domain);
  await manager.locator('#add-form button').click();
}

/**
 * The rules can follow a change before the page has rendered the row again.
 * Waiting only on the rules can hand the next click a node that is about to be
 * replaced, so wait for the row to settle too.
 */
async function toggleEntry(manager: Page, enabled: boolean): Promise<void> {
  await manager.locator('[data-toggle]').click();
  await manager.waitForFunction(
    async (expected) =>
      document.querySelector('[data-toggle]')?.getAttribute('aria-checked') ===
        String(expected) &&
      (await chrome.declarativeNetRequest.getDynamicRules()).length === Number(expected),
    {},
    enabled,
  );
}

/** Waits until the manager locks the list, says why, and offers one way to recover. */
async function expectRecovery(manager: Page, button: string, reason: RegExp): Promise<void> {
  await manager.waitForSelector('#domain:disabled');
  await manager.waitForSelector(button, { visible: true });
  assert.match(await manager.$eval('#enforcing', (node) => node.textContent), reason);
}

const hasFocus = (manager: Page, selector: string): Promise<boolean | undefined> =>
  manager.evaluate((expected) => document.activeElement?.matches(expected), selector);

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
  await manager.waitForSelector('[data-theme="dark"]');
  await manager.waitForSelector('[data-theme-choice="dark"]:checked');

  await manager.locator('[data-remove]').click();
  const confirmation = await manager.$eval('button[data-remove]', (button) => {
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
  await manager.waitForFunction(() => document.activeElement?.id === 'domain');
});

test('a change leaves the keyboard focus where it was made', async () => {
  const { manager } = await launchExtension();
  await manager.locator('#domain').fill('blocked.test');

  for (const { control, key, changed } of [
    { control: '#domain', key: 'Enter', changed: ':placeholder-shown' },
    { control: '[data-toggle]', key: 'Space', changed: '[aria-checked="false"]' },
    { control: '[data-scope]', key: 'Space', changed: ':not(:checked)' },
  ] as const) {
    await manager.focus(control);
    await manager.keyboard.press(key);
    await manager.waitForFunction(
      (selector) => document.querySelector(selector),
      {},
      `${control}${changed}:enabled`,
    );
    assert.ok(await hasFocus(manager, control), `${control} lost the focus`);
  }

  // Whoever has clicked elsewhere does not want the focus back when another page changes the list.
  await manager.mouse.click(1, 1);
  await block(manager, [{ domain: 'elsewhere.test', includeSubdomains: true }]);
  await manager.waitForSelector('[data-domain]::-p-text(elsewhere.test)');
  assert.ok(await hasFocus(manager, 'body'));
});

test('a report on one change raises no alarm about the next one', async () => {
  const { manager } = await launchExtension();
  await addDomain(manager, 'blocked.test');
  await manager.waitForSelector('#enforcing::-p-text(enforcing 1)');

  const alarmed = await manager.evaluate(async () => {
    const hold = (lock: string) =>
      new Promise<() => void>((held) => {
        void navigator.locks.request(lock, () => new Promise<void>(held));
      });
    const click = async (selector: string) => {
      let control: HTMLElement | null = null;
      while (!(control = document.querySelector(`${selector}:enabled`))) {
        await new Promise(requestAnimationFrame);
      }
      control.click();
    };

    // The first report has to wait for the rules, and the second change for the list.
    const releaseRules = await hold('rules');
    await click('[data-scope]');
    const releaseEntries = await hold('entries');
    await click('[data-toggle]');
    releaseRules();
    await navigator.locks.request('rules', () => undefined);
    await chrome.declarativeNetRequest.getDynamicRules();
    const alert = document.querySelector('#status-dot[data-alert]');
    releaseEntries();
    return alert !== null;
  });
  assert.equal(alarmed, false);
  await manager.waitForSelector('#enforcing::-p-text(enforcing 0)');
});

test('the manager repairs damaged storage and concurrent tabs preserve every change', async () => {
  const { browser, manager } = await launchExtension();

  await manager.evaluateOnNewDocument(() => {
    const { local } = chrome.storage;
    const get = local.get.bind(local);
    let failures = 0;
    local.get = async () => {
      if (failures === 2) return get();
      // Slow enough for Chrome to take the focus from the hidden button.
      for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame);
      document.title = `failed ${++failures}`;
      throw new Error('simulated read failure');
    };
  });
  await manager.reload();

  await manager.waitForFunction(() => document.title === 'failed 1');
  await expectRecovery(manager, '#retry-storage', /could not be loaded/);
  await manager.focus('#retry-storage');
  await manager.keyboard.press('Enter');
  await manager.waitForFunction(() => document.title === 'failed 2');
  await expectRecovery(manager, '#retry-storage', /could not be loaded/);
  assert.ok(await hasFocus(manager, '#retry-storage'));
  await manager.keyboard.press('Enter');
  await addDomain(manager, 'stale.example');
  await manager.waitForSelector('#enforcing::-p-text(enforcing 1)');

  // A damaged or future-version envelope must not leave an uneditable list
  // while Chrome silently keeps enforcing the old rule. Here it turns up while
  // the page still waits to report on the list before it, and that late report
  // must not take away the way to recover.
  await manager.evaluate(async () => {
    await navigator.locks.request('rules', async () => {
      for (const version of [1, 999]) {
        await chrome.storage.local.set({ entries: { version, entries: [] } });
      }
    });
    await navigator.locks.request('rules', () => undefined);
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

  await manager.locator('aria/Reset blocklist').click();
  assert.equal(
    await manager.$eval('#reset-storage', (button) => button.textContent),
    'Confirm reset',
  );
  await manager.locator('aria/Confirm reset').click();
  await waitForEntries(manager, 0);
  await manager.waitForSelector('#domain:enabled');

  const secondManager = await browser.newPage();
  await secondManager.goto(manager.url());
  await secondManager.waitForSelector('#domain:enabled');

  const managers = [
    { page: manager, domain: 'example.com' },
    { page: secondManager, domain: 'example.org' },
  ];
  for (const { page, domain } of managers) await page.type('#domain', domain);
  await Promise.all(
    managers.map(({ page }) => page.$eval('form', (form) => form.requestSubmit())),
  );
  for (const { page } of managers) {
    await page.bringToFront();
    await page.waitForSelector('#enforcing::-p-text(enforcing 2)');
    const listed = await page.$$eval('#list [data-domain]', (nodes) =>
      nodes.map((node) => node.textContent),
    );
    assert.deepEqual(listed.sort(), ['example.com', 'example.org']);
  }
});
