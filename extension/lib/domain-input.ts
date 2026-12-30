import { getPublicSuffix } from 'tldts';

import { isDomain, MAX_HOST_LENGTH } from './domains';

export type ParsedDomain = { domain: string } | { error: string };

/** Accepts anything a person might paste: a URL, host, or host with a port. */
export function parseDomainInput(raw: string): ParsedDomain {
  const input = raw.trim();
  if (!input) return { error: 'Enter a domain.' };
  if (/\s/.test(input)) return { error: 'A domain cannot contain spaces.' };

  const invalid = { error: `"${input}" is not a valid domain.` };
  const bare = input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/+/, '');
  let host: string;
  try {
    // URL strips paths, queries, ports, and userinfo; lowercases; and converts
    // internationalised names to punycode.
    host = new URL(`http://${bare}`).hostname.replace(/\.$/, '');
  } catch {
    return invalid;
  }

  if (!host) return invalid;
  if (host.startsWith('[')) return { error: 'IP addresses in brackets are not supported.' };
  if (host.length > MAX_HOST_LENGTH) return { error: 'That domain is too long.' };

  // "www" is not a subdomain anyone means to distinguish. Store the bare
  // domain, so pasting a www URL cannot produce an entry that misses the site.
  const domain = host.replace(/^www\.(?=.*\.)/, '');
  if (!domain.includes('.')) return { error: 'Use a full domain, like youtube.com.' };
  if (!isDomain(domain)) return invalid;

  // Blocking a suffix such as co.uk would block unrelated sites.
  if (getPublicSuffix(domain, { allowPrivateDomains: true }) === domain) {
    return { error: 'Use a registrable domain, not a public suffix.' };
  }
  return { domain };
}
