import type { Browser } from 'wxt/browser';
import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';

import { blockedPageUrl } from '../lib/blocked-page';
import { type Entry, findBlockerForHost, rulesBlockHost } from '../lib/domains';
import { createNavigationGuard, type Navigation } from '../lib/navigation-guard';
import {
  type EntryMutation,
  failure,
  isSyncRequest,
  parseMutationRequest,
  success,
  type WorkerResponse,
} from '../lib/protocol';
import {
  mutateEntries,
  RuleCapacityError,
  readEntries,
  syncRules,
  watchEntries,
} from '../lib/store';

/**
 * Blocking has two layers. declarativeNetRequest handles requests at the
 * network boundary, including while the worker sleeps. webNavigation catches
 * navigations a site's own service worker serves from CacheStorage before they
 * reach that boundary.
 */
export default defineBackground(() => {
  let cachedEntries: Promise<Entry[]> | undefined;
  let mutationQueue = Promise.resolve();
  let ruleSyncQueue = Promise.resolve();

  function entriesForNavigation(): Promise<Entry[]> {
    cachedEntries ??= readEntries().catch((error: unknown) => {
      cachedEntries = undefined;
      throw error;
    });
    return cachedEntries;
  }

  function scheduleRuleSync(): Promise<void> {
    const operation = ruleSyncQueue.then(syncRules);
    ruleSyncQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function scheduleMutation(mutation: EntryMutation): Promise<Entry[]> {
    const operation = mutationQueue.then(() => mutateEntries(mutation));
    mutationQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function syncInBackground(): void {
    void scheduleRuleSync().catch((error: unknown) =>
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
        return rulesBlockHost(await browser.declarativeNetRequest.getDynamicRules(), host);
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

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedSender(sender)) return false;

    const mutationRequest = parseMutationRequest(message);
    if (mutationRequest) {
      void handleMutation(mutationRequest.mutation).then(sendResponse);
      return true;
    }

    if (!isSyncRequest(message)) return false;

    void handleSync().then(sendResponse);
    // Callback responses are supported by the declared Chrome 123 floor.
    return true;
  });

  const navigationEnded = (navigation: Navigation): void =>
    runNavigationCheck(navigationGuard.end(navigation));
  browser.webNavigation.onBeforeNavigate.addListener((navigation) =>
    runNavigationCheck(navigationGuard.begin(navigation)),
  );
  browser.webNavigation.onCommitted.addListener(navigationEnded);
  browser.webNavigation.onErrorOccurred.addListener((navigation) => {
    if (navigation.error === 'net::ERR_BLOCKED_BY_CLIENT') navigationEnded(navigation);
  });
  browser.tabs.onRemoved.addListener((tabId) => navigationGuard.forget(tabId));

  function isTrustedSender(sender: Browser.runtime.MessageSender): boolean {
    return (
      sender.id === browser.runtime.id &&
      typeof sender.url === 'string' &&
      sender.url.startsWith(browser.runtime.getURL(''))
    );
  }

  async function handleSync(): Promise<WorkerResponse> {
    try {
      await scheduleRuleSync();
      return success(null);
    } catch (error) {
      return success(error instanceof RuleCapacityError ? error.code : 'rule-update');
    }
  }

  async function handleMutation(mutation: EntryMutation): Promise<WorkerResponse> {
    try {
      cachedEntries = Promise.resolve(await scheduleMutation(mutation));
    } catch (error) {
      console.error('Could not save the blocklist.', error);
      return failure();
    }
    return handleSync();
  }

  function runNavigationCheck(check: Promise<void>): void {
    void check.catch((error: unknown) => console.error('Could not check navigation.', error));
  }
});
