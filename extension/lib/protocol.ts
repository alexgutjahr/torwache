import { type Entry, toEntries } from './domains';
import { isRecord } from './is-record';

const MESSAGE_VERSION = 2 as const;

export type RuleErrorCode = 'dynamic-rule-limit' | 'regex-rule-limit' | 'rule-update';

export type EntryMutation =
  | { type: 'add'; entry: Entry }
  | { type: 'set-enabled'; id: string; enabled: boolean }
  | { type: 'set-subdomains'; id: string; includeSubdomains: boolean }
  | { type: 'remove'; id: string }
  | { type: 'reset' };

export interface SyncRequest {
  version: typeof MESSAGE_VERSION;
  type: 'sync-rules';
}

export interface MutationRequest {
  version: typeof MESSAGE_VERSION;
  type: 'mutate-entries';
  mutation: EntryMutation;
}

/**
 * The answer to both requests. Only a mutation that could not be stored fails;
 * ruleError says what kept Chrome's rules from following the stored list.
 */
export type WorkerResponse =
  | { version: typeof MESSAGE_VERSION; ok: true; ruleError: RuleErrorCode | null }
  | { version: typeof MESSAGE_VERSION; ok: false };

export function syncRequest(): SyncRequest {
  return { version: MESSAGE_VERSION, type: 'sync-rules' };
}

export function isSyncRequest(value: unknown): value is SyncRequest {
  return hasCurrentVersion(value) && value.type === 'sync-rules';
}

export function mutationRequest(mutation: EntryMutation): MutationRequest {
  return { version: MESSAGE_VERSION, type: 'mutate-entries', mutation };
}

export function parseMutationRequest(value: unknown): MutationRequest | null {
  if (!hasCurrentVersion(value) || value.type !== 'mutate-entries') return null;
  const mutation = parseMutation(value.mutation);
  return mutation ? mutationRequest(mutation) : null;
}

export function success(ruleError: RuleErrorCode | null): WorkerResponse {
  return { version: MESSAGE_VERSION, ok: true, ruleError };
}

export function failure(): WorkerResponse {
  return { version: MESSAGE_VERSION, ok: false };
}

export function parseResponse(value: unknown): WorkerResponse | null {
  if (!hasCurrentVersion(value)) return null;
  if (value.ok === false) return failure();
  if (value.ok !== true) return null;
  return value.ruleError === null || isRuleErrorCode(value.ruleError)
    ? success(value.ruleError)
    : null;
}

function hasCurrentVersion(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.version === MESSAGE_VERSION;
}

function parseMutation(mutation: unknown): EntryMutation | null {
  if (!isRecord(mutation)) return null;
  if (mutation.type === 'reset') return { type: 'reset' };
  if (mutation.type === 'add') {
    const [entry] = toEntries([mutation.entry]);
    return entry ? { type: 'add', entry } : null;
  }
  const { id } = mutation;
  if (typeof id !== 'string' || !id) return null;

  if (mutation.type === 'remove') return { type: 'remove', id };
  if (mutation.type === 'set-enabled' && typeof mutation.enabled === 'boolean') {
    return { type: 'set-enabled', id, enabled: mutation.enabled };
  }
  if (mutation.type === 'set-subdomains' && typeof mutation.includeSubdomains === 'boolean') {
    return {
      type: 'set-subdomains',
      id,
      includeSubdomains: mutation.includeSubdomains,
    };
  }
  return null;
}

function isRuleErrorCode(value: unknown): value is RuleErrorCode {
  return (
    value === 'dynamic-rule-limit' || value === 'regex-rule-limit' || value === 'rule-update'
  );
}
