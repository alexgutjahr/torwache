import { hostOf } from './domains';

export interface Navigation {
  tabId: number;
  frameId: number;
  url: string;
}

interface Visit {
  host: string | null;
  replaced: boolean;
}

interface GuardDependencies {
  isBlocked: (host: string) => Promise<boolean>;
  showBlockedPage: (tabId: number, host: string) => Promise<unknown>;
}

export const BLOCKED_PAGE_ARRIVAL_MS = 250;

/**
 * Follows the latest top-level navigation per tab so a slow storage read for
 * navigation A cannot redirect navigation B. Only the hostname survives
 * synchronously; paths, queries, fragments, and credentials are never retained
 * across a wait.
 */
export function createNavigationGuard({ isBlocked, showBlockedPage }: GuardDependencies) {
  const visits = new Map<number, Visit>();

  function begin(navigation: Navigation): Promise<void> {
    if (!isTopLevel(navigation)) return Promise.resolve();
    return check(navigation.tabId, hostOf(navigation.url));
  }

  /**
   * Takes the page or the error page a navigation ended on. Chrome does not
   * announce a server redirect as a navigation of its own, so this is the first
   * sight of a host that another one redirected to.
   */
  function end(navigation: Navigation): Promise<void> {
    if (!isTopLevel(navigation)) return Promise.resolve();
    const { tabId } = navigation;
    const host = hostOf(navigation.url);
    const visit = visits.get(tabId);
    if (visit?.host !== host) return check(tabId, host);
    return visit.replaced ? ensureReplaced(tabId, visit) : Promise.resolve();
  }

  async function check(tabId: number, host: string | null): Promise<void> {
    const visit: Visit = { host, replaced: false };
    visits.set(tabId, visit);
    if (!host || !(await isBlocked(host)) || visits.get(tabId) !== visit) return;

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
    if (visits.get(tabId) === visit) await check(tabId, visit.host);
  }

  return {
    begin,
    end,
    forget: (tabId: number): boolean => visits.delete(tabId),
  };
}

function isTopLevel({ tabId, frameId }: Navigation): boolean {
  return frameId === 0 && tabId >= 0;
}
