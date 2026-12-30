import type { Browser } from 'wxt/browser';

import { isRecord } from './is-record';

/** One row of the blocklist. */
export interface Entry {
  id: string;
  /** Bare, lowercase, punycode hostname. */
  domain: string;
  includeSubdomains: boolean;
  enabled: boolean;
}

export const MAX_HOST_LENGTH = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RULE_PRIORITY = 1;
const FIRST_RULE_ID = 1;
const MAX_COUNTED_LABELS = 16;

/**
 * Not scripts or images: the job is "this site must not open", not "scrub it
 * from other people's pages".
 */
const RESOURCE_TYPES: Browser.declarativeNetRequest.RuleCondition['resourceTypes'] = [
  'main_frame',
  'sub_frame',
];

/** The shape a domain is stored in, whatever was typed to get there. */
export function isDomain(host: string): boolean {
  const labels = host.split('.');
  return (
    host.length <= MAX_HOST_LENGTH &&
    labels.length > 1 &&
    labels.every((label) => LABEL.test(label))
  );
}

/** Takes an entry without the fields of earlier versions, or null if it is damaged. */
export function toEntry(value: unknown): Entry | null {
  if (!isRecord(value)) return null;
  const { id, domain, includeSubdomains, enabled } = value;
  return typeof id === 'string' &&
    id &&
    typeof domain === 'string' &&
    isDomain(domain) &&
    typeof includeSubdomains === 'boolean' &&
    typeof enabled === 'boolean'
    ? { id, domain, includeSubdomains, enabled }
    : null;
}

/** Keeps chrome:// and the extension's own pages out of every caller below. */
export function hostOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.hostname.replace(/\.$/, '') || null;
}

/** A narrow entry still covers www because otherwise it would miss most sites. */
function entryCovers(entry: Entry, host: string): boolean {
  if (entry.includeSubdomains) return isWithin(host, entry.domain);
  return host === entry.domain || host === `www.${entry.domain}`;
}

export function findBlockerForHost(host: string, entries: readonly Entry[]): Entry | null {
  return entries.find((entry) => entry.enabled && entryCovers(entry, host)) ?? null;
}

export function describeScope(entry: Entry): string {
  return entry.includeSubdomains ? `${entry.domain} and its subdomains` : entry.domain;
}

/**
 * Entries of the same shape share a rule, because Chrome limits how many rules
 * there are, but not how many domains a rule names. Ids are positional because
 * the whole dynamic ruleset is replaced at once.
 */
export function buildRules(entries: readonly Entry[]): Browser.declarativeNetRequest.Rule[] {
  const shapes = Map.groupBy(
    entries.filter(({ enabled }) => enabled),
    (entry) => (entry.includeSubdomains ? undefined : withoutSubdomains(entry.domain)),
  );
  return [...shapes].map(([regexFilter, group], index) => ({
    id: index + FIRST_RULE_ID,
    priority: RULE_PRIORITY,
    action: { type: 'block' },
    condition: {
      requestDomains: group.map(({ domain }) => domain),
      resourceTypes: RESOURCE_TYPES,
      regexFilter,
    },
  }));
}

/** Names one domain per active entry, however many of them share a rule. */
export function blockedDomains(rules: readonly Browser.declarativeNetRequest.Rule[]): string[] {
  return rules.flatMap(({ condition }) => condition.requestDomains ?? []);
}

/** Checks the last-known DNR rules when storage is temporarily unavailable. */
export function rulesBlock(
  rules: readonly Browser.declarativeNetRequest.Rule[],
  url: string,
): boolean {
  const { hostname } = new URL(url);
  return rules.some(({ action, condition }) => {
    const { regexFilter, requestDomains, resourceTypes } = condition;
    return (
      action.type === 'block' &&
      (!resourceTypes || resourceTypes.includes('main_frame')) &&
      (!requestDomains || requestDomains.some((domain) => isWithin(hostname, domain))) &&
      (!regexFilter || new RegExp(regexFilter).test(url))
    );
  });
}

function isWithin(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Leaves the domain itself to requestDomains and only counts labels, with www
 * on top. Chrome limits the size of an expression and rejects the whole ruleset
 * over a single one that exceeds it, so spelling out a long domain here would
 * switch off every other entry. A host too deep to count has no subdomains
 * worth telling apart.
 */
function withoutSubdomains(domain: string): string | undefined {
  const labels = domain.split('.').length;
  if (labels > MAX_COUNTED_LABELS) return undefined;
  return `^https?://(?:[^/?#]*@)?(?:www\\.)?(?:[^.]+\\.){${labels - 1}}[^.]+\\.?(?::\\d+)?(?:[/?#]|$)`;
}
