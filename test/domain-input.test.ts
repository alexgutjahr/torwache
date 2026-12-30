import assert from 'node:assert/strict';
import { test } from 'vitest';

import { parseDomainInput } from '../extension/lib/domain-input';

test('a public suffix cannot be added, whether a registry or a host runs it', () => {
  for (const suffix of ['co.uk', 'github.io', 'www.github.io']) {
    assert.deepEqual(parseDomainInput(suffix), {
      error: 'Use a registrable domain, not a public suffix.',
    });
  }
});

test('domains below a public suffix and IP addresses can be added', () => {
  const cases = {
    'project.github.io': 'project.github.io',
    'https://www.example.co.uk/shop': 'example.co.uk',
    '1.2.3.4': '1.2.3.4',
  };
  for (const [input, domain] of Object.entries(cases)) {
    assert.deepEqual(parseDomainInput(input), { domain }, `for ${input}`);
  }
});

test('input that is no domain keeps the reason it was refused for', () => {
  assert.deepEqual(parseDomainInput(' '), { error: 'Enter a domain.' });
  assert.deepEqual(parseDomainInput('com'), { error: 'Use a full domain, like youtube.com.' });
});

test('parseDomainInput strips everything that is not the host', () => {
  const cases = {
    'youtube.com': 'youtube.com',
    '  YouTube.COM  ': 'youtube.com',
    'https://www.youtube.com/watch?v=abc#t=1': 'youtube.com',
    'http://youtube.com/': 'youtube.com',
    '//youtube.com': 'youtube.com',
    'youtube.com:8080': 'youtube.com',
    'user:pw@youtube.com': 'youtube.com',
    'youtube.com.': 'youtube.com',
    'news.ycombinator.com': 'news.ycombinator.com',
    '1.2.3.4': '1.2.3.4',
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.deepEqual(parseDomainInput(input), { domain: expected }, `for ${input}`);
  }
});

test('parseDomainInput drops a leading www, but never the whole domain', () => {
  assert.deepEqual(parseDomainInput('www.youtube.com'), { domain: 'youtube.com' });
  assert.deepEqual(parseDomainInput('WWW.YouTube.com/feed'), { domain: 'youtube.com' });
  // only when something sensible is left
  assert.deepEqual(parseDomainInput('www.com'), { domain: 'www.com' });
  // and only the leading label
  assert.deepEqual(parseDomainInput('a.www.example.com'), { domain: 'a.www.example.com' });
});

test('parseDomainInput converts internationalised names to punycode', () => {
  assert.deepEqual(parseDomainInput('münchen.de'), { domain: 'xn--mnchen-3ya.de' });
});

test('parseDomainInput rejects input that is not a domain', () => {
  for (const bad of ['', '   ', 'youtube', 'you tube.com', '...', 'a..b', '-x.com', 'x-.com']) {
    assert.ok('error' in parseDomainInput(bad), `expected "${bad}" to be rejected`);
  }
});

test('an extension id cannot be added as a domain', () => {
  assert.ok('error' in parseDomainInput('abcdefghijklmnopabcdefghijklmnop'));
  assert.ok(
    'error' in
      parseDomainInput('chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html'),
  );
});
