import { isBlockedPage } from './blocked-page';
import { hostOf } from './domains';

export interface Navigation {
  tabId: number;
  frameId: number;
  url: string;
}

export interface NavigationEnd extends Navigation {
  documentId: string;
  error?: string;
}

/** Where a tab is headed, or where it turned out to be. */
interface Visit {
  host: string | null;
  replaced: boolean;
}

/** What a tab shows, which can be Chrome's error page. */
interface Page {
  documentId: string;
  host: string | null;
  checked: boolean;
}

interface Tab {
  /** Navigations that have begun and not ended. */
  underway: number;
  visit?: Visit;
  page?: Page;
}

interface GuardDependencies {
  isBlocked: (host: string) => Promise<boolean>;
  showBlockedPage: (tabId: number, host: string) => Promise<unknown>;
}

const BLOCKED_PAGE_ARRIVAL_MS = 250;

/**
 * Follows the latest top-level navigation per tab so a slow storage read for
 * navigation A cannot redirect navigation B. Only the hostname survives
 * synchronously; paths, queries, fragments, and credentials are never retained
 * across a wait.
 */
export function createNavigationGuard({ isBlocked, showBlockedPage }: GuardDependencies) {
  const tabs = new Map<number, Tab>();

  function tabOf(tabId: number): Tab {
    const tab = tabs.get(tabId) ?? { underway: 0 };
    tabs.set(tabId, tab);
    return tab;
  }

  async function begin(navigation: Navigation): Promise<void> {
    if (!isTopLevel(navigation)) return;
    tabOf(navigation.tabId).underway++;
    await check(navigation.tabId, hostOf(navigation.url));
  }

  /**
   * Compares the page a tab ends on with the visit that was checked. Chrome does
   * not announce a server redirect as a navigation of its own, so this is the
   * first sight of a host that another one redirected to.
   */
  async function end(navigation: NavigationEnd): Promise<void> {
    if (!isTopLevel(navigation)) return;
    const { tabId, url, documentId, error } = navigation;
    const tab = tabOf(tabId);
    const aborted = error === 'net::ERR_ABORTED';
    // The open page is aborted, too, when it stops loading. That ends no navigation.
    if (aborted && documentId === tab.page?.documentId) return;

    // Chrome never announces the blocked page, so its end does not count.
    if (!isBlockedPage(url)) tab.underway = Math.max(tab.underway - 1, 0);
    if (!aborted) {
      tab.page = { documentId, host: hostOf(url), checked: false };
      // The newest navigation got where it was headed, which ends all others.
      if (tab.page.host === tab.visit?.host) tab.underway = 0;
    }
    // A navigation can bring its page although a newer one has begun. That page
    // only stays if the newer one, a download for example, brings none.
    const { page, visit } = tab;
    if (tab.underway > 0 || !page || page.checked) return;

    page.checked = true;
    if (visit?.replaced && page.host) await ensureReplaced(tabId, visit);
    else if (visit?.host !== page.host) await check(tabId, page.host);
  }

  async function check(tabId: number, host: string | null): Promise<void> {
    const visit: Visit = { host, replaced: false };
    tabOf(tabId).visit = visit;
    if (!host || !(await isBlocked(host)) || !isLatest(tabId, visit)) return;

    visit.replaced = true;
    try {
      await showBlockedPage(tabId, host);
    } catch {
      // The tab closed or navigated again after the final check.
    }
  }

  /** The blocked page can lose to the navigation it was sent to replace. */
  async function ensureReplaced(tabId: number, visit: Visit): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, BLOCKED_PAGE_ARRIVAL_MS));
    if (isLatest(tabId, visit)) await check(tabId, visit.host);
  }

  function isLatest(tabId: number, visit: Visit): boolean {
    return tabs.get(tabId)?.visit === visit;
  }

  return {
    begin,
    end,
    forget: (tabId: number): boolean => tabs.delete(tabId),
  };
}

function isTopLevel({ tabId, frameId }: Navigation): boolean {
  return frameId === 0 && tabId >= 0;
}
