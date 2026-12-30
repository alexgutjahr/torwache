import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';

import { blockedPageUrl } from '../lib/blocked-page';
import { type Entry, findBlockerForHost, rulesBlock } from '../lib/domains';
import { createNavigationGuard, type Navigation } from '../lib/navigation-guard';
import { readEntries, syncRules, watchEntries } from '../lib/store';

/**
 * Blocking has two layers. declarativeNetRequest handles requests at the
 * network boundary, including while the worker sleeps. webNavigation catches
 * navigations a site's own service worker serves from CacheStorage before they
 * reach that boundary.
 */
export default defineBackground(() => {
  let cachedEntries: Promise<Entry[]> | undefined;

  function entriesForNavigation(): Promise<Entry[]> {
    cachedEntries ??= readEntries().catch((error: unknown) => {
      cachedEntries = undefined;
      throw error;
    });
    return cachedEntries;
  }

  function syncInBackground(): void {
    void syncRules().catch((error: unknown) =>
      console.error('Could not update block rules.', error),
    );
  }

  const navigationGuard = createNavigationGuard({
    isBlocked: async (host) => {
      try {
        return findBlockerForHost(host, await entriesForNavigation()) !== null;
      } catch (error) {
        // DNR cannot intercept a response supplied by a site's service worker.
        // When storage is unavailable, preserve the last-known enforced state
        // instead of allowing a CacheStorage response through by default.
        console.error('Could not read the blocklist for navigation.', error);
        return rulesBlock(
          await browser.declarativeNetRequest.getDynamicRules(),
          `https://${host}/`,
        );
      }
    },
    showBlockedPage: (tabId, host) => browser.tabs.update(tabId, { url: blockedPageUrl(host) }),
  });

  // MV3 workers are terminated between events, so every listener is registered
  // synchronously. The cache is only a performance aid; storage is authoritative.
  browser.runtime.onInstalled.addListener(syncInBackground);
  browser.runtime.onStartup.addListener(syncInBackground);

  watchEntries(
    (entries) => {
      cachedEntries = Promise.resolve(entries);
      syncInBackground();
    },
    (error) => {
      cachedEntries = undefined;
      console.error('Could not read the updated blocklist.', error);
    },
  );

  browser.action.onClicked.addListener(() => void browser.runtime.openOptionsPage());

  const navigationEnded = (navigation: Navigation): void =>
    runNavigationCheck(navigationGuard.end(navigation));
  browser.webNavigation.onBeforeNavigate.addListener((navigation) =>
    runNavigationCheck(navigationGuard.begin(navigation)),
  );
  // Unfiltered, because nothing else tells that the blocked page itself arrived.
  browser.webNavigation.onCommitted.addListener(navigationEnded);
  browser.webNavigation.onErrorOccurred.addListener((navigation) => {
    if (navigation.error === 'net::ERR_BLOCKED_BY_CLIENT') navigationEnded(navigation);
  });
  browser.tabs.onRemoved.addListener((tabId) => navigationGuard.forget(tabId));

  function runNavigationCheck(check: Promise<void>): void {
    void check.catch((error: unknown) => console.error('Could not check navigation.', error));
  }
});
