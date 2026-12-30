import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  failure,
  isSyncRequest,
  mutationRequest,
  parseMutationRequest,
  parseResponse,
  success,
  syncRequest,
} from '../extension/lib/protocol';

const entry = {
  id: 'youtube',
  domain: 'youtube.com',
  includeSubdomains: true,
  enabled: true,
};

test('a sync request is versioned and unknown messages are rejected', () => {
  assert.equal(isSyncRequest(syncRequest()), true);
  assert.equal(isSyncRequest({ type: 'sync-rules' }), false);
  assert.equal(isSyncRequest({ ...syncRequest(), version: 1 }), false);
});

test('a mutation request is validated for every supported intent', () => {
  for (const mutation of [
    { type: 'add', entry },
    { type: 'set-enabled', id: entry.id, enabled: false },
    { type: 'set-subdomains', id: entry.id, includeSubdomains: false },
    { type: 'remove', id: entry.id },
    { type: 'reset' },
  ] as const) {
    const request = mutationRequest(mutation);
    assert.deepEqual(parseMutationRequest(request), request);
  }

  const { version, type } = mutationRequest({ type: 'reset' });
  for (const mutation of [
    undefined,
    { type: 'unknown', id: entry.id },
    { type: 'add', entry: { ...entry, domain: 'https://youtube.com/' } },
    { type: 'remove', id: '' },
    { type: 'set-enabled', id: entry.id, enabled: 'yes' },
    { type: 'set-subdomains', id: entry.id },
  ]) {
    assert.equal(parseMutationRequest({ version, type, mutation }), null);
  }
});

test('a response is validated for every outcome', () => {
  for (const response of [
    success(null),
    success('dynamic-rule-limit'),
    success('regex-rule-limit'),
    success('rule-update'),
    failure(),
  ]) {
    assert.deepEqual(parseResponse(response), response);
  }

  const { version } = failure();
  for (const response of [
    undefined,
    { ok: true, ruleError: null },
    { version },
    { version, ok: true },
    { version, ok: true, ruleError: 'private stack trace' },
  ]) {
    assert.equal(parseResponse(response), null);
  }
});
