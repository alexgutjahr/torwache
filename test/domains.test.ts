import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  blockedDomains,
  buildRules,
  describeScope,
  type Entry,
  findBlockerForHost,
  hostOf,
  rulesBlock,
  toEntry,
} from '../extension/lib/domains';

const entry = (domain: string, includeSubdomains = true, enabled = true): Entry => ({
  id: domain,
  domain,
  includeSubdomains,
  enabled,
});

test('toEntry refuses anything that is not a well formed entry', () => {
  const good = entry('youtube.com');
  for (const bad of [
    undefined,
    null,
    42,
    {},
    { domain: 'youtube.com' },
    { ...good, id: '' },
    { ...good, enabled: 'yes' },
    { ...good, includeSubdomains: undefined },
    { ...good, domain: 'YouTube.com' },
    { ...good, domain: 'youtube' },
    { ...good, domain: 'münchen.de' },
    { ...good, domain: 'https://youtube.com/' },
    { ...good, domain: `${'a'.repeat(64)}.com` },
    { ...good, domain: `${'a.'.repeat(126)}com` },
  ]) {
    assert.equal(toEntry(bad), null);
  }
  assert.deepEqual(toEntry({ ...good, createdAt: 0 }), good, 'legacy fields are removed');
});

test('a saved entry stays valid when its domain becomes a public suffix', () => {
  assert.deepEqual(toEntry(entry('github.io')), entry('github.io'));
});

test('hostOf only accepts http(s)', () => {
  assert.equal(hostOf('https://m.youtube.com/feed'), 'm.youtube.com');
  assert.equal(hostOf('chrome://extensions'), null);
  assert.equal(hostOf('chrome-extension://abc/blocked.html'), null);
  assert.equal(hostOf('about:blank'), null);
  assert.equal(hostOf('not a url'), null);
});

test('subdomain scope matches on label boundaries only', () => {
  const covers = (blocked: Entry, host: string) => findBlockerForHost(host, [blocked]) !== null;

  const wide = entry('youtube.com', true);
  assert.ok(covers(wide, 'youtube.com'));
  assert.ok(covers(wide, 'm.youtube.com'));
  assert.ok(covers(wide, 'a.b.youtube.com'));
  assert.ok(!covers(wide, 'notyoutube.com'));
  assert.ok(!covers(wide, 'youtube.com.evil.example'));

  const exact = entry('youtube.com', false);
  assert.ok(covers(exact, 'youtube.com'));
  assert.ok(!covers(exact, 'm.youtube.com'));
  // www is the same site, so a narrow entry still covers it
  assert.ok(covers(exact, 'www.youtube.com'));
  assert.ok(!covers(exact, 'www.m.youtube.com'));
});

test('a paused entry blocks nothing', () => {
  const entries = [entry('youtube.com', true, false), entry('reddit.com')];
  assert.equal(findBlockerForHost('m.youtube.com', entries), null);
  assert.equal(findBlockerForHost('old.reddit.com', entries)?.domain, 'reddit.com');
});

test('describeScope says what an entry covers', () => {
  assert.equal(describeScope(entry('youtube.com', true)), 'youtube.com and its subdomains');
  assert.equal(describeScope(entry('youtube.com', false)), 'youtube.com');
});

test('buildRules blocks every active entry in pages and frames, ids from 1', () => {
  const rules = buildRules([
    entry('youtube.com', true),
    entry('paused.com', true, false),
    entry('reddit.com', false),
  ]);

  assert.equal(rules.length, 2);
  assert.deepEqual(
    rules.map((rule) => rule.id),
    [1, 2],
  );
  assert.ok(rules.every((rule) => rule.action.type === 'block'));
  assert.ok(
    rules.every((rule) => {
      const types = rule.condition.resourceTypes ?? [];
      return types.includes('main_frame') && types.includes('sub_frame');
    }),
  );

  assert.deepEqual(
    rules.map((rule) => rule.condition.requestDomains),
    [['youtube.com'], ['reddit.com']],
  );
  assert.equal(rules[0]?.condition.regexFilter, undefined);
  assert.ok(rules[1]?.condition.regexFilter);
});

test('entries share rules, so a long list stays below the rule limits of Chrome', () => {
  const entries = Array.from({ length: 5_000 }, (_, index) =>
    entry(`site${index}.example`, index % 2 === 0),
  );
  const rules = buildRules(entries);
  assert.equal(rules.length, 2);
  assert.deepEqual(blockedDomains(rules).sort(), entries.map(({ domain }) => domain).sort());
});

test('a narrow rule matches its host and www, and no other subdomain', () => {
  const blocks = (domain: string, url: string) =>
    rulesBlock(buildRules([entry(domain, false)]), url);
  for (const url of [
    'https://youtube.com/',
    'http://youtube.com/watch?v=1',
    'https://youtube.com',
    'https://youtube.com:8443/x',
    'https://youtube.com?q=1',
    'https://www.youtube.com/',
    'https://www.youtube.com/watch?v=1',
    'https://me:secret@youtube.com/',
  ]) {
    assert.ok(blocks('youtube.com', url), `expected to block ${url}`);
  }

  for (const url of [
    'https://m.youtube.com/',
    'https://www.m.youtube.com/',
    'https://m.youtube.com/a.b/c.d?r=https://youtube.com/',
    'https://me@m.youtube.com/',
    'https://wwwyoutube.com/',
    'https://www.youtube.com.evil.example/',
    'https://youtube.com.evil.example/',
    'https://notyoutube.com/',
    'https://evil.example/?r=https://youtube.com/',
  ]) {
    assert.ok(!blocks('youtube.com', url), `expected NOT to block ${url}`);
  }

  assert.ok(blocks('news.example.co.uk', 'https://www.news.example.co.uk/'));
  assert.ok(!blocks('news.example.co.uk', 'https://old.news.example.co.uk/'));
  assert.ok(blocks('1.2.3.4', 'http://1.2.3.4/'));
});

test('the expression of a narrow rule does not grow with its domain', () => {
  const expression = (domain: string) =>
    buildRules([entry(domain, false)])[0]?.condition.regexFilter;
  assert.equal(expression(`${'a'.repeat(63)}.${'b'.repeat(63)}.com`), expression('a.b.com'));

  const tooDeepToCount = Array.from({ length: 40 }, () => 'a').join('.');
  assert.equal(expression(tooDeepToCount), undefined);
});

test('last-known rules can safely answer navigation checks when storage is unavailable', () => {
  const rules = buildRules([entry('youtube.com', true), entry('reddit.com', false)]);

  assert.equal(rulesBlock(rules, 'https://m.youtube.com/'), true);
  assert.equal(rulesBlock(rules, 'https://notyoutube.com/'), false);
  assert.equal(rulesBlock(rules, 'https://reddit.com/'), true);
  assert.equal(rulesBlock(rules, 'https://www.reddit.com/'), true);
  assert.equal(rulesBlock(rules, 'https://old.reddit.com/'), false);
  assert.equal(rulesBlock(rules, 'https://example.com/'), false);
});

test('the rules of an earlier version still answer until they are replaced', () => {
  const [rule] = buildRules([entry('reddit.com', false)]);
  assert.ok(rule);
  rule.condition = { regexFilter: '^https?://(?:www\\.)?reddit\\.com(?::\\d+)?(?:[/?#]|$)' };

  assert.equal(rulesBlock([rule], 'https://www.reddit.com/'), true);
  assert.equal(rulesBlock([rule], 'https://old.reddit.com/'), false);
});
