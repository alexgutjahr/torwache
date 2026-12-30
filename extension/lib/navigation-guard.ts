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

/** All that is left of a navigation once its address is reduced to the host. */
type HostOnly<T extends Navigation> = Omit<T, 'url'> & { host: string | null };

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
 */
export function createNavigationGuard({ isBlocked, showBlockedPage }: GuardDependencies) {
  const tabs = new Map<number, Tab>();

  function tabOf(tabId: number): Tab {
    const tab = tabs.get(tabId) ?? { underway: 0 };
    tabs.set(tabId, tab);
    return tab;
  }

  async function begin(navigation: HostOnly<Navigation>): Promise<void> {
    if (!isTopLevel(navigation)) return;
    const { tabId, host } = navigation;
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
  async function end(navigation: HostOnly<NavigationEnd>): Promise<void> {
    if (!isTopLevel(navigation)) return;
    const { tabId, host, documentId, error } = navigation;
    const tab = tabOf(tabId);
    const aborted = error === 'net::ERR_ABORTED';
    // Chrome also reports that the open page stopped loading. That ends no navigation.
    // Only an error page can be followed by another one with the same id.
    if (error && documentId === tab.page?.documentId && (aborted || !tab.page.failed)) return;

    tab.underway = Math.max(tab.underway - 1, 0);
    if (aborted) return;

    const page = { documentId, host, failed: error !== undefined };
    // The newest navigation got where it was headed, so nothing else is underway. That
    // corrects the count, because Chrome sometimes reports a cancelled navigation as
    // if only the open page had stopped loading.
    if (host === tab.newest?.host) tab.underway = 0;
    tab.page = page;
    // Any other error can mean that an open page lost its connection. The guard does not
    // recognise that page if Chrome has stopped this script since it opened.
    if (error && error !== 'net::ERR_BLOCKED_BY_CLIENT') return;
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
    begin: (navigation: Navigation): Promise<void> => begin(withoutAddress(navigation)),
    end: (navigation: NavigationEnd): Promise<void> => end(withoutAddress(navigation)),
    forget: (tabId: number): boolean => tabs.delete(tabId),
  };
}

/**
 * An async function holds on to its arguments until it is done. Paths, queries,
 * fragments, and credentials must not wait there, so it only gets to see the host.
 */
function withoutAddress<T extends Navigation>({ url, ...navigation }: T): HostOnly<T> {
  return { ...navigation, host: hostOf(url) };
}

function isTopLevel({ tabId, frameId }: HostOnly<Navigation>): boolean {
  return frameId === 0 && tabId >= 0;
}
