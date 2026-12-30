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
const LOST_CONNECTION = 'net::ERR_INCOMPLETE_CHUNKED_ENCODING';
const A_WHILE_MS = 5000;

const navigation = (url: string, frameId = 0): Navigation => ({ tabId: 7, frameId, url });

/** A navigation that ended on a page. */
const page = (url: string, frameId = 0): NavigationEnd => ({
  ...navigation(url, frameId),
  documentId: crypto.randomUUID(),
});

/** A navigation that ended on Chrome's error page. */
const errorPage = (url: string): NavigationEnd => ({
  ...page(url),
  error: 'net::ERR_BLOCKED_BY_CLIENT',
});

/** A navigation that ended without a page: a download, or one that was cancelled. */
const nothing = (url: string): NavigationEnd => ({
  ...navigation(url),
  documentId: NO_DOCUMENT,
  error: 'net::ERR_ABORTED',
});

/** Lets everything happen that does not need time to pass. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Blocks youtube.com, records what the guard asks for, and reports navigations one by one. */
function watchedGuard({ refusals = 0 } = {}) {
  const checked: string[] = [];
  const redirects: string[] = [];
  const guard = createNavigationGuard({
    isBlocked: async (host) => {
      checked.push(host);
      return host.endsWith('youtube.com');
    },
    showBlockedPage: async (_tabId, host) => {
      redirects.push(host);
      if (redirects.length <= refusals) throw new Error('refused');
    },
  });
  const begin = async (url: string, frameId?: number) => {
    void guard.begin(navigation(url, frameId));
    await settle();
  };
  const end = async (navigationEnd: NavigationEnd) => {
    void guard.end(navigationEnd);
    await settle();
  };
  const open = async (url: string) => {
    const opened = page(url);
    await begin(url);
    await end(opened);
    return opened;
  };
  return { checked, redirects, begin, end, open, forget: guard.forget };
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

test('a page that arrives during a slow check is replaced once', async () => {
  const checks: PromiseWithResolvers<boolean>[] = [];
  const redirects: string[] = [];
  const guard = createNavigationGuard({
    isBlocked: () => {
      const check = Promise.withResolvers<boolean>();
      checks.push(check);
      return check.promise;
    },
    showBlockedPage: async (_tabId, host) => redirects.push(host),
  });

  void guard.begin(navigation('https://youtube.com/'));
  void guard.end(errorPage('https://youtube.com/'));
  for (const { resolve } of checks.toReversed()) {
    resolve(true);
    await settle();
  }
  assert.equal(checks.length, 2);
  assert.deepEqual(redirects, ['youtube.com']);
});

test('the guard passes only the blocked hostname to the page', async () => {
  const { begin, redirects } = watchedGuard();
  await begin('https://m.youtube.com/watch?v=private#history');
  assert.deepEqual(redirects, ['m.youtube.com']);
});

test('a check that goes on does not hold on to its event and the address in it', async () => {
  const { promise: forever } = Promise.withResolvers<boolean>();
  const guard = createNavigationGuard({
    isBlocked: () => forever,
    showBlockedPage: () => forever,
  });
  const events = [guard.begin, guard.end].map((report) => {
    const event = page('https://youtube.com/watch?v=private');
    void report(event);
    return new WeakRef(event);
  });

  await settle();
  assert.ok(globalThis.gc);
  globalThis.gc();
  assert.deepEqual(
    events.map((event) => event.deref()),
    [undefined, undefined],
  );
});

test('subframes and pages without a web host are ignored', async () => {
  const { begin, end, checked } = watchedGuard();
  await begin('https://youtube.com/embed', 2);
  await end(page('https://youtube.com/embed', 2));
  await begin('chrome://extensions');
  await end(page('chrome-extension://example/options.html'));
  assert.deepEqual(checked, []);
});

test('a server redirect to a blocked host is caught where it ends', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await end(errorPage('https://youtube.com/watch?v=private'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('the end of a navigation is checked when the worker missed its beginning', async () => {
  const { end, redirects } = watchedGuard();
  await end(page('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('the end of a navigation is checked when the check at its beginning failed', async () => {
  let readable = false;
  const redirects: string[] = [];
  const guard = createNavigationGuard({
    isBlocked: async () => {
      if (!readable) throw new Error('unreadable');
      return true;
    },
    showBlockedPage: async (_tabId, host) => redirects.push(host),
  });
  await assert.rejects(guard.begin(navigation('https://youtube.com/')), /unreadable/);
  readable = true;
  void guard.end(errorPage('https://youtube.com/'));
  await settle();
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a page from before its site was blocked may lose its connection', async () => {
  const { end, checked } = watchedGuard();
  await end({ ...page('https://youtube.com/'), error: LOST_CONNECTION });
  assert.deepEqual(checked, []);
});

test('a navigation that brings no page leaves the open one alone', async () => {
  const { begin, end, open, checked } = watchedGuard();
  await open('https://example.com/');
  checked.length = 0;
  await begin('https://files.example/');
  await end(nothing('https://files.example/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(checked, ['files.example']);
});

test('a blocked page that arrives is not requested again', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://youtube.com/');
  await end(errorPage('https://youtube.com/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  await end(page(BLOCKED_PAGE));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a blocked page that got lost is requested again', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://youtube.com/');
  await end(errorPage('https://youtube.com/'));
  await end(nothing(BLOCKED_PAGE));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  await end(page(BLOCKED_PAGE));
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
});

test('a blocked page that Chrome refuses is requested again', async () => {
  const { begin, end, redirects } = watchedGuard({ refusals: 1 });
  await begin('https://short.example/abc');
  await end(errorPage('https://youtube.com/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
});

test('a download that cancels the blocked page does not keep a blocked site open', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await end(page('https://youtube.com/'));
  await begin('https://example.com/file');
  await end(nothing(BLOCKED_PAGE));
  await end(nothing('https://example.com/file'));
  await vi.advanceTimersByTimeAsync(300);
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
});

test('a server that does not answer does not keep a blocked site open', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await begin('https://hangs.example/');
  await end(page('https://youtube.com/'));
  await vi.advanceTimersByTimeAsync(1000);
  assert.deepEqual(redirects, [], 'a slow server gets a moment to answer');
  await vi.advanceTimersByTimeAsync(1000);
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a slow blocked page is not cancelled over and over by the next request', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await end(page('https://youtube.com/'));
  await vi.advanceTimersByTimeAsync(60_000);
  assert.ok(redirects.length < 10, `requested ${redirects.length} times in a minute`);
});

test('the error of an abandoned navigation cannot cancel a newer one', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await begin('https://slow.example/');
  await end(errorPage('https://youtube.com/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  await end(page('https://slow.example/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(redirects, []);
});

test('an abandoned navigation counts when the newer one brings no page', async () => {
  const late = page('https://youtube.com/');
  const download = nothing('https://example.com/file');
  for (const ends of [
    [late, download],
    [download, late],
  ]) {
    const { begin, end, redirects } = watchedGuard();
    await begin('https://short.example/abc');
    await begin(download.url);
    for (const navigationEnd of ends) await end(navigationEnd);
    await vi.advanceTimersByTimeAsync(300);
    assert.deepEqual(redirects, ['youtube.com']);
  }
});

test('an open page that stops loading ends no navigation', async () => {
  for (const error of ['net::ERR_ABORTED', LOST_CONNECTION]) {
    const { begin, end, open, redirects } = watchedGuard();
    const opened = await open('https://example.com/');
    await begin('https://short.example/abc');
    await begin('https://example.org/');
    await end({ ...opened, error });
    await end(errorPage('https://youtube.com/'));
    await end(page('https://example.org/'));
    await vi.advanceTimersByTimeAsync(A_WHILE_MS);
    assert.deepEqual(redirects, []);
  }
});

test('a navigation ends even if its error page keeps the document of the last one', async () => {
  const { begin, end, redirects } = watchedGuard();
  const failed = { ...page('https://example.com/'), error: 'net::ERR_EMPTY_RESPONSE' };
  await begin(failed.url);
  await end(failed);
  await begin('https://short.example/abc');
  await end({ ...errorPage('https://youtube.com/'), documentId: failed.documentId });
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a page that arrives where the tab was headed corrects the count', async () => {
  const { begin, end, open, redirects } = watchedGuard();
  const opened = await open('https://example.com/');
  // Chrome can report a cancelled navigation with the document that is still open.
  await begin('https://example.com/next');
  await end({ ...opened, url: 'https://example.com/next', error: 'net::ERR_ABORTED' });
  await open('https://example.org/');
  await begin('https://short.example/abc');
  await end(errorPage('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a cancelled blocked page does not end the navigation that is still underway', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://youtube.com/');
  await end(nothing(BLOCKED_PAGE));
  await begin('https://example.com/');
  await end(errorPage('https://youtube.com/'));
  await end(page('https://example.com/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a late page does not change which site the blocked page names', async () => {
  const { begin, end, redirects } = watchedGuard();
  await begin('https://short.example/abc');
  await begin('https://m.youtube.com/');
  await end(errorPage('https://youtube.com/'));
  await end(nothing('https://m.youtube.com/'));
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  await end(page(BLOCKED_PAGE));
  assert.deepEqual(redirects, ['m.youtube.com']);
});

test('a closed tab leaves nothing behind that could redirect it', async () => {
  const { begin, end, forget, redirects } = watchedGuard();
  await begin('https://youtube.com/');
  await end(nothing(BLOCKED_PAGE));
  await end(page('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
  await end(nothing(BLOCKED_PAGE));
  forget(7);
  await vi.advanceTimersByTimeAsync(A_WHILE_MS);
  assert.deepEqual(redirects, ['youtube.com', 'youtube.com']);
});
