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
