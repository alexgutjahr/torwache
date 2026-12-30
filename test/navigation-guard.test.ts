import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { blockedPageUrl } from '../extension/lib/blocked-page';
import {
  createNavigationGuard,
  type Navigation,
  type NavigationEnd,
} from '../extension/lib/navigation-guard';

const BLOCKED_PAGE = blockedPageUrl('youtube.com');
const NO_DOCUMENT = '0'.repeat(32);

const navigation = (url: string, frameId = 0): Navigation => ({ tabId: 7, frameId, url });

/** A navigation that ended on a page, or on Chrome's error page. */
const page = (url: string, frameId = 0): NavigationEnd => ({
  ...navigation(url, frameId),
  documentId: crypto.randomUUID(),
});

/** A navigation that ended without one: a download, or one that was cancelled. */
const nothing = (url: string): NavigationEnd => ({
  ...navigation(url),
  documentId: NO_DOCUMENT,
  error: 'net::ERR_ABORTED',
});

/** Blocks youtube.com and records what the guard asks for. */
function watchedGuard() {
  const checked: string[] = [];
  const redirects: string[] = [];
  const guard = createNavigationGuard({
    isBlocked: async (host) => {
      checked.push(host);
      return host.endsWith('youtube.com');
    },
    showBlockedPage: async (_tabId, host) => redirects.push(host),
  });
  return { guard, checked, redirects };
}

/** Visits youtube.com up to Chrome's error, which can arrive before the blocked page does. */
async function interruptedVisit() {
  const { guard, redirects } = watchedGuard();
  const blocked = navigation('https://youtube.com/');
  await guard.begin(blocked);
  const error = guard.end(page(blocked.url));
  assert.deepEqual(redirects, ['youtube.com']);

  const settle = async () => {
    await vi.runAllTimersAsync();
    await error;
  };
  return { guard, redirects, blocked, settle };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a slow check cannot redirect a newer allowed navigation', async () => {
  const { promise: checkReady, resolve: releaseCheck } = Promise.withResolvers<void>();
  const redirects: string[] = [];
  const guard = createNavigationGuard({
    isBlocked: async (host) => {
      await checkReady;
      return host.endsWith('youtube.com');
    },
    showBlockedPage: async (_tabId, host) => redirects.push(host),
  });

  const stale = guard.begin(navigation('https://youtube.com/watch?v=private'));
  const current = guard.begin(navigation('https://example.com/'));
  releaseCheck();
  await Promise.all([stale, current]);

  assert.deepEqual(redirects, []);
});

test('the guard passes only the blocked hostname to the page', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://m.youtube.com/watch?v=private#history'));
  assert.deepEqual(redirects, ['m.youtube.com']);
});

test('subframes and pages without a web host are ignored', async () => {
  const { guard, checked } = watchedGuard();
  await guard.begin(navigation('https://youtube.com/embed', 2));
  await guard.end(page('https://youtube.com/embed', 2));
  await guard.begin(navigation('chrome://extensions'));
  await guard.end(page('chrome-extension://example/options.html'));
  assert.deepEqual(checked, []);
});

test('a server redirect to a blocked host is caught where it ends', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://short.example/abc'));
  await guard.end(page('https://youtube.com/watch?v=private'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a navigation that ends on the host it began with is checked once', async () => {
  const { guard, checked } = watchedGuard();
  await guard.begin(navigation('https://example.com/'));
  await guard.end(page('https://example.com/start'));
  assert.deepEqual(checked, ['example.com']);
});

test('an abandoned navigation that still brings its page cannot replace a newer one', async () => {
  const { guard, redirects } = watchedGuard();
  const open = page('https://example.com/');
  await guard.begin(open);
  await guard.end(open);

  await guard.begin(navigation('https://short.example/abc'));
  await guard.begin(navigation('https://example.org/'));
  // The page that was open reports that it stopped loading. That ends no navigation.
  await guard.end({ ...open, error: 'net::ERR_ABORTED' });
  await guard.end(page('https://youtube.com/'));
  await guard.end(page('https://example.org/'));
  assert.deepEqual(redirects, []);
});

test('a blocked page that was cancelled does not count as the end of a navigation', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://youtube.com/'));
  await guard.end(nothing(BLOCKED_PAGE));
  await guard.begin(navigation('https://example.com/'));
  await guard.end(page('https://youtube.com/'));
  await guard.end(page('https://example.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('an abandoned navigation counts when the newer one brings no page', async () => {
  const late = page('https://youtube.com/');
  const download = nothing('https://example.com/file');
  for (const ends of [
    [late, download],
    [download, late],
  ]) {
    const { guard, redirects } = watchedGuard();
    await guard.begin(navigation('https://short.example/abc'));
    await guard.begin(download);
    for (const end of ends) await guard.end(end);
    assert.deepEqual(redirects, ['youtube.com']);
  }
});

test('a late page does not change which site the blocked page names', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://short.example/abc'));
  await guard.begin(navigation('https://m.youtube.com/'));
  await guard.end(page('https://youtube.com/'));
  const cancelled = guard.end(nothing('https://m.youtube.com/'));
  await vi.advanceTimersByTimeAsync(10);
  await guard.end(page(BLOCKED_PAGE));
  await vi.runAllTimersAsync();
  await cancelled;
  assert.deepEqual(redirects, ['m.youtube.com']);
});

test('a navigation ends even if its error page keeps the document of the last one', async () => {
  const { guard, redirects } = watchedGuard();
  const failed = { ...page('https://example.com/'), error: 'net::ERR_EMPTY_RESPONSE' };
  await guard.begin(failed);
  await guard.end(failed);
  await guard.begin(navigation('https://short.example/abc'));
  await guard.end({ ...failed, url: 'https://youtube.com/' });
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a page that arrives where the tab was headed leaves nothing underway', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://never-ends.example/'));
  await guard.begin(navigation('https://example.com/'));
  await guard.end(page('https://example.com/'));
  await guard.begin(navigation('https://short.example/abc'));
  await guard.end(page('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a navigation that brings no page leaves the open one alone', async () => {
  const { guard, checked } = watchedGuard();
  await guard.begin(navigation('https://example.com/'));
  await guard.end(page('https://example.com/'));
  await guard.begin(navigation('https://files.example/'));
  await guard.end(nothing('https://files.example/'));
  assert.deepEqual(checked, ['example.com', 'files.example']);
});

test('the end of a navigation is checked when the worker missed its beginning', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.end(page('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a blocked page that arrives is not requested again', async () => {
  const { guard, redirects, settle } = await interruptedVisit();
  await guard.end(page(BLOCKED_PAGE));
  await settle();
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a blocked page that got lost is requested once more, however many errors arrive', async () => {
  const { guard, redirects, blocked, settle } = await interruptedVisit();
  const secondError = guard.end(page(blocked.url));
  await settle();
  await secondError;
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
});

test('a lost blocked page cannot replace a newer navigation', async () => {
  const { guard, redirects, settle } = await interruptedVisit();
  await guard.begin(navigation('https://example.com/'));
  await settle();
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a closed tab leaves nothing behind that could redirect it', async () => {
  const { guard, redirects, blocked, settle } = await interruptedVisit();
  guard.forget(blocked.tabId);
  await settle();
  assert.deepEqual(redirects, ['youtube.com']);
});
