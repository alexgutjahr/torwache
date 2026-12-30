import type { Browser } from 'wxt/browser';
import { browser } from 'wxt/browser';

import { buildRules, type Entry, toEntry } from './domains';
import { isRecord } from './is-record';

const ENTRIES_KEY = 'entries';
const ENTRIES_VERSION = 1 as const;
const CHROME_DEFAULT_RULE_PRIORITY = 1;

export type EntryMutation =
  | { type: 'add'; entry: Entry }
  | { type: 'set-enabled'; id: string; enabled: boolean }
  | { type: 'set-subdomains'; id: string; includeSubdomains: boolean }
  | { type: 'remove'; id: string }
  | { type: 'reset' };

interface StoredEntries {
  version: typeof ENTRIES_VERSION;
  entries: readonly Entry[];
}

export class StoredEntriesError extends Error {
  constructor() {
    super('The stored blocklist has an unsupported or damaged format.');
    this.name = 'StoredEntriesError';
  }
}

export async function readEntries(): Promise<Entry[]> {
  const stored = await browser.storage.local.get(ENTRIES_KEY);
  const value = stored[ENTRIES_KEY];

  // Pre-release builds stored a bare array. There are no released users to
  // migrate, so discard that development-only shape instead.
  if (Array.isArray(value)) {
    await browser.storage.local.remove(ENTRIES_KEY);
    return [];
  }

  return entriesFromStorage(value);
}

async function writeEntries(entries: readonly Entry[]): Promise<void> {
  const value: StoredEntries = { version: ENTRIES_VERSION, entries };
  await browser.storage.local.set({ [ENTRIES_KEY]: value });
}

function entriesFromStorage(value: unknown): Entry[] {
  if (value === undefined) return [];

  if (isRecord(value) && value.version === ENTRIES_VERSION && Array.isArray(value.entries)) {
    const entries = value.entries.map(toEntry);
    if (entries.every((entry) => entry !== null)) return entries;
  }

  throw new StoredEntriesError();
}

/** Reports every change to the stored list: what it is now, or why it cannot be read. */
export function watchEntries(
  onEntries: (entries: Entry[]) => void,
  onUnreadable: (error: unknown) => void,
): void {
  browser.storage.local.onChanged.addListener(({ [ENTRIES_KEY]: changed }) => {
    if (!changed) return;

    let entries: Entry[];
    try {
      entries = entriesFromStorage(changed.newValue);
    } catch (error) {
      onUnreadable(error);
      return;
    }
    onEntries(entries);
  });
}

export function newEntry(domain: string, includeSubdomains: boolean): Entry {
  return {
    id: crypto.randomUUID(),
    domain,
    includeSubdomains,
    enabled: true,
  };
}

/**
 * Applies one intent to the latest stored list. Keeping mutations small avoids
 * one manager tab overwriting changes made by another tab from an older view.
 */
export function applyEntryMutation(
  current: readonly Entry[],
  mutation: EntryMutation,
): readonly Entry[] {
  switch (mutation.type) {
    case 'add':
      return current.some(
        (entry) => entry.id === mutation.entry.id || entry.domain === mutation.entry.domain,
      )
        ? current
        : [mutation.entry, ...current];
    case 'set-enabled':
      return updateEntry(current, mutation.id, (entry) =>
        entry.enabled === mutation.enabled ? entry : { ...entry, enabled: mutation.enabled },
      );
    case 'set-subdomains':
      return updateEntry(current, mutation.id, (entry) =>
        entry.includeSubdomains === mutation.includeSubdomains
          ? entry
          : { ...entry, includeSubdomains: mutation.includeSubdomains },
      );
    case 'remove': {
      const next = current.filter((entry) => entry.id !== mutation.id);
      return next.length === current.length ? current : next;
    }
    case 'reset':
      return [];
  }
}

/** Applies a mutation to fresh storage, one at a time across every open manager. */
export async function mutateEntries(mutation: EntryMutation): Promise<void> {
  await navigator.locks.request('entries', async () => {
    // A reset has to work on a damaged list.
    const current = mutation.type === 'reset' ? [] : await readEntries();
    const next = applyEntryMutation(current, mutation);
    if (next !== current) await writeEntries(next);
  });
}

function updateEntry(
  current: readonly Entry[],
  id: string,
  update: (entry: Entry) => Entry,
): readonly Entry[] {
  const index = current.findIndex((entry) => entry.id === id);
  if (index < 0) return current;
  const updated = update(current[index] as Entry);
  if (updated === current[index]) return current;

  const next = [...current];
  next[index] = updated;
  return next;
}

/** Brings Chrome's rules in line with the stored list, one context at a time. */
export async function syncRules(): Promise<void> {
  await navigator.locks.request('rules', async () => {
    const desired = buildRules(await readEntries());
    const existing = await browser.declarativeNetRequest.getDynamicRules();
    if (rulesMatch(existing, desired)) return;
    await browser.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: existing.map(({ id }) => id),
      addRules: desired,
    });
  });
}

/** Compares exact torwache-owned content, not merely the number of rules. */
export function rulesMatch(
  actual: readonly Browser.declarativeNetRequest.Rule[],
  expected: readonly Browser.declarativeNetRequest.Rule[],
): boolean {
  return signature(actual) === signature(expected);
}

/** Ignores defaults Chrome adds when rules are read back. */
function signature(rules: readonly Browser.declarativeNetRequest.Rule[]): string {
  return JSON.stringify(
    [...rules]
      .sort((a, b) => a.id - b.id)
      .map((rule) => [
        rule.id,
        rule.priority ?? CHROME_DEFAULT_RULE_PRIORITY,
        rule.action.type,
        rule.condition.requestDomains ?? null,
        rule.condition.regexFilter ?? null,
        rule.condition.resourceTypes ?? null,
      ]),
  );
}
