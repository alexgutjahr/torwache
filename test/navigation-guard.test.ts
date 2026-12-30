import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  BLOCKED_PAGE_ARRIVAL_MS,
  createNavigationGuard,
  type Navigation,
} from '../extension/lib/navigation-guard';

const BLOCKED_PAGE = 'chrome-extension://example/blocked.html?host=youtube.com';

const navigation = (url: string, frameId = 0): Navigation => ({ tabId: 7, frameId, url });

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
  const error = guard.end(blocked);
  assert.deepEqual(redirects, ['youtube.com']);

  const settle = async () => {
    await vi.advanceTimersByTimeAsync(BLOCKED_PAGE_ARRIVAL_MS);
    await error;
  };
  return { guard, redirects, blocked, settle };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a slow check cannot redirect a newer allowed navigation', async () => {
  let releaseCheck: () => void = () => undefined;
  const checkReady = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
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
  await guard.end(navigation('https://youtube.com/embed', 2));
  await guard.begin(navigation('chrome://extensions'));
  await guard.end(navigation('chrome-extension://example/options.html'));
  assert.deepEqual(checked, []);
});

test('a server redirect to a blocked host is caught where it ends', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.begin(navigation('https://short.example/abc'));
  await guard.end(navigation('https://youtube.com/watch?v=private'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a navigation that ends on the host it began with is checked once', async () => {
  const { guard, checked } = watchedGuard();
  await guard.begin(navigation('https://example.com/'));
  await guard.end(navigation('https://example.com/start'));
  assert.deepEqual(checked, ['example.com']);
});

test('the end of a navigation is checked when the worker missed its beginning', async () => {
  const { guard, redirects } = watchedGuard();
  await guard.end(navigation('https://youtube.com/'));
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a blocked page that arrives is not requested again', async () => {
  const { guard, redirects, settle } = await interruptedVisit();
  await guard.end(navigation(BLOCKED_PAGE));
  await settle();
  assert.deepEqual(redirects, ['youtube.com']);
});

test('a blocked page that got lost is requested once more, however many errors arrive', async () => {
  const { guard, redirects, blocked, settle } = await interruptedVisit();
  const secondError = guard.end(blocked);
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
