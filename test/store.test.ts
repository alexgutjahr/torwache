import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';

import type { Entry } from '../extension/lib/domains';
import {
  applyEntryMutation,
  mutateEntries,
  newEntry,
  readEntries,
  rulesMatch,
  StoredEntriesError,
  syncRules,
  watchEntries,
} from '../extension/lib/store';

const entry = (domain: string, enabled = true, includeSubdomains = true): Entry => ({
  id: domain,
  domain,
  includeSubdomains,
  enabled,
});

const stored = (entries: Entry[]) => ({ entries: { version: 1, entries } });

const { local } = fakeBrowser.storage;

type UpdateRules = (change: Browser.declarativeNetRequest.UpdateRuleOptions) => Promise<void>;

/** Adds dynamic rules to WXT's in-memory browser, which keeps storage but no rules. */
function fakeDynamicRules() {
  let rules: Browser.declarativeNetRequest.Rule[] = [];
  const getDynamicRules = async () => structuredClone(rules);
  const updateDynamicRules = vi.fn<UpdateRules>(
    async ({ removeRuleIds = [], addRules = [] }) => {
      rules = rules
        .filter(({ id }) => !removeRuleIds.includes(id))
        .concat(structuredClone(addRules));
    },
  );
  Object.assign(fakeBrowser.declarativeNetRequest, { getDynamicRules, updateDynamicRules });
  return { rules: getDynamicRules, update: updateDynamicRules };
}

let { rules, update } = fakeDynamicRules();
beforeEach(() => {
  fakeBrowser.reset();
  ({ rules, update } = fakeDynamicRules());
});

test('readEntries treats a missing blocklist as empty', async () => {
  assert.deepEqual(await readEntries(), []);
});

test('readEntries discards the pre-release bare array instead of migrating it', async () => {
  await local.set({ entries: [entry('old.example')] });
  assert.deepEqual(await readEntries(), []);
  assert.deepEqual(await local.get(null), {});
});

test('readEntries rejects unknown and damaged storage', async () => {
  for (const entries of [
    'not an array',
    { version: 2, entries: [] },
    { version: 1, entries: [entry('youtube.com'), { domain: 'half.com' }] },
  ]) {
    await local.set({ entries });
    await assert.rejects(readEntries(), StoredEntriesError);
  }
});

test('a saved list survives a round trip in its versioned envelope', async () => {
  await mutateEntries({ type: 'add', entry: entry('youtube.com') });
  assert.deepEqual(await local.get(null), stored([entry('youtube.com')]));
  assert.deepEqual(await readEntries(), [entry('youtube.com')]);
});

test('watchEntries tells a new list from a damaged one and ignores other keys', async () => {
  const onEntries = vi.fn<(entries: Entry[]) => void>();
  const onUnreadable = vi.fn<(error: unknown) => void>();
  watchEntries(onEntries, onUnreadable);

  await local.set({ unrelated: true });
  await local.set(stored([entry('youtube.com')]));
  await local.set({ entries: { version: 2, entries: [] } });

  assert.deepEqual(onEntries.mock.calls, [[[entry('youtube.com')]]]);
  assert.equal(onUnreadable.mock.calls.length, 1);
  assert.ok(onUnreadable.mock.calls[0]?.[0] instanceof StoredEntriesError);
});

test('newEntry starts switched on and carries the chosen scope', () => {
  const created = newEntry('youtube.com', false);
  assert.equal(created.domain, 'youtube.com');
  assert.equal(created.includeSubdomains, false);
  assert.equal(created.enabled, true);
  assert.match(created.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(created).sort(), [
    'domain',
    'enabled',
    'id',
    'includeSubdomains',
  ]);
});

test('small mutations preserve changes made from another manager view', async () => {
  const first = entry('first.example');
  const second = entry('second.example');

  await mutateEntries({ type: 'add', entry: first });
  await mutateEntries({ type: 'add', entry: second });
  await mutateEntries({ type: 'set-enabled', id: first.id, enabled: false });
  await mutateEntries({ type: 'set-subdomains', id: second.id, includeSubdomains: false });

  assert.deepEqual(await readEntries(), [
    { ...second, includeSubdomains: false },
    { ...first, enabled: false },
  ]);
});

test('mutations made at the same time wait for each other', async () => {
  const added = ['first.example', 'second.example', 'third.example'].map((domain) =>
    entry(domain),
  );
  await Promise.all(added.map((one) => mutateEntries({ type: 'add', entry: one })));
  assert.deepEqual(await readEntries(), added.toReversed());
});

test('duplicate and missing-entry mutations are harmless no-ops', () => {
  const current = [entry('youtube.com')];
  assert.equal(
    applyEntryMutation(current, { type: 'add', entry: current[0] as Entry }),
    current,
  );
  assert.equal(applyEntryMutation(current, { type: 'remove', id: 'missing' }), current);
  assert.equal(
    applyEntryMutation(current, {
      type: 'set-enabled',
      id: current[0]?.id ?? '',
      enabled: true,
    }),
    current,
  );
});

test('only a reset touches a damaged list, and it repairs the list', async () => {
  const damaged = { entries: { version: 999, entries: 'damaged' } };
  await local.set(damaged);

  await assert.rejects(
    mutateEntries({ type: 'add', entry: entry('youtube.com') }),
    StoredEntriesError,
  );
  assert.deepEqual(await local.get(null), damaged);

  await mutateEntries({ type: 'reset' });
  assert.deepEqual(await local.get(null), stored([]));
});

test('syncRules hands Chrome the domains of the active entries', async () => {
  await local.set(stored([entry('youtube.com'), entry('paused.com', false)]));
  await syncRules();

  const [rule, ...others] = await rules();
  assert.deepEqual(others, []);
  assert.deepEqual(rule?.condition.requestDomains, ['youtube.com']);
  assert.equal(rule.action.type, 'block');
});

test('syncRules writes once, however many contexts ask for it', async () => {
  await local.set(stored([entry('youtube.com')]));
  await Promise.all([syncRules(), syncRules()]);
  await syncRules();
  assert.equal(update.mock.calls.length, 1);
});

test('syncRules clears rules for entries that are gone', async () => {
  await local.set(stored([entry('youtube.com')]));
  await syncRules();
  assert.equal((await rules()).length, 1);

  await local.set(stored([]));
  await syncRules();
  assert.deepEqual(await rules(), []);
});

test('syncRules reports a refused update and does not block the next one', async () => {
  await local.set(stored([entry('youtube.com')]));
  update.mockRejectedValueOnce(new Error('refused'));
  await assert.rejects(syncRules(), /refused/);

  await syncRules();
  assert.equal((await rules()).length, 1);
});

test('rulesMatch compares rule content instead of counts', async () => {
  await local.set(stored([entry('youtube.com')]));
  await syncRules();
  const wrong = await rules();
  const [wrongRule] = wrong;
  assert.ok(wrongRule);
  wrongRule.condition.requestDomains = ['reddit.com'];

  assert.equal(rulesMatch(await rules(), await rules()), true);
  assert.equal(rulesMatch(wrong, await rules()), false);
});
