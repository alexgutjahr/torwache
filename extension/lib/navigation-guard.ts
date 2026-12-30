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

/** What a tab shows. */
interface Page {
  documentId: string;
  host: string | null;
  /** Chrome shows its error page instead of the site. */
  failed: boolean;
}

interface Tab {
  /** Navigations that have begun and not ended, those to the blocked page included. */
  underway: number;
  /** Where the newest of them is headed. A slow check compares it to notice that it is outdated. */
  newest?: { host: string | null };
  page?: Page;
}

interface GuardDependencies {
  isBlocked: (host: string) => Promise<boolean>;
  showBlockedPage: (tabId: number, host: string) => Promise<unknown>;
}

const FIRST_PAUSE_MS = 250;
/** How long a blocked site may stay open because something else is still loading. */
const PATIENCE_MS = 1000;

/**
 * Replaces every blocked site that a tab navigates to with the blocked page. The
 * user can have changed their mind in the meantime, so the guard counts what is
 * underway and only replaces a page at once if nothing newer can still do that.
 * Paths, queries, fragments, and credentials are never retained across a wait.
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
    const { tabId, url } = navigation;
    const host = hostOf(url);
    const tab = tabOf(tabId);
    const visit = { host };
    tab.underway++;
    tab.newest = visit;

    if (host && (await isBlocked(host)) && tabs.get(tabId)?.newest === visit) {
      await requestBlockedPage(tab, tabId, host);
    }
  }

  /**
   * Chrome does not announce a server redirect as a navigation of its own, so the
   * page it brings is the first sight of a host that another one redirected to.
   */
  async function end(navigation: NavigationEnd): Promise<void> {
    if (!isTopLevel(navigation)) return;
    const { tabId, url, documentId, error } = navigation;
    const tab = tabOf(tabId);
    const aborted = error === 'net::ERR_ABORTED';
    // The open page is aborted, too, when it stops loading. That ends no navigation.
    if (aborted && documentId === tab.page?.documentId) return;

    tab.underway = Math.max(tab.underway - 1, 0);
    if (aborted) return;

    const page = { documentId, host: hostOf(url), failed: error !== undefined };
    // The newest navigation got where it was headed, so nothing else is underway. That
    // corrects the count, because Chrome sometimes reports a cancelled navigation as
    // if only the open page had stopped loading.
    if (page.host === tab.newest?.host) tab.underway = 0;
    tab.page = page;
    await replaceIfBlocked(tab, tabId, page);
  }

  /**
   * Looks again until the page is gone, because any navigation can cancel the
   * blocked page and then bring nothing itself. The pauses grow to leave a slow
   * blocked page the time to arrive.
   */
  async function replaceIfBlocked(tab: Tab, tabId: number, page: Page): Promise<void> {
    const { host, failed } = page;
    const arrival = Date.now();
    let pause = FIRST_PAUSE_MS;
    while (host && (await isBlocked(host)) && tabs.get(tabId)?.page === page) {
      // What is still underway normally replaces this page. Chrome's error page can
      // wait for that, a blocked site only for a moment.
      const isOverdue = !failed && Date.now() - arrival > PATIENCE_MS;
      if (tab.underway === 0 || isOverdue) await requestBlockedPage(tab, tabId, host);
      await new Promise((resolve) => setTimeout(resolve, pause));
      pause *= 2;
    }
  }

  /** Counts the blocked page as well, because Chrome reports its end, but not its beginning. */
  async function requestBlockedPage(tab: Tab, tabId: number, host: string): Promise<void> {
    tab.underway++;
    tab.newest = { host: null };
    try {
      await showBlockedPage(tabId, host);
    } catch {
      // Chrome refused, for example because the tab closed, so nothing began.
      tab.underway--;
    }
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
