import { parse } from 'tldts';

import { normalizeDomain, type ParsedDomain } from './domains';

/**
 * Refuses a public suffix such as co.uk, which would block unrelated sites.
 * Only for new entries: the list of suffixes grows with every update, and a
 * saved entry must stay valid when its domain joins it.
 */
export function parseDomainInput(raw: string): ParsedDomain {
  const parsed = normalizeDomain(raw);
  if ('error' in parsed) return parsed;

  const { domain, isIp } = parse(parsed.domain, { allowPrivateDomains: true });
  if (domain === null && !isIp) {
    return { error: 'Use a registrable domain, not a public suffix.' };
  }
  return parsed;
}
