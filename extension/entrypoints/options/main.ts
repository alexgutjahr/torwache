import { browser } from 'wxt/browser';

import { query } from '../../lib/dom';
import { parseDomainInput } from '../../lib/domain-input';
import { buildRules, describeScope, type Entry } from '../../lib/domains';
import {
  type EntryMutation,
  mutationRequest,
  parseResponse,
  type RuleErrorCode,
  syncRequest,
} from '../../lib/protocol';
import {
  applyEntryMutation,
  newEntry,
  readEntries,
  rulesMatch,
  StoredEntriesError,
  watchEntries,
} from '../../lib/store';

type Theme = 'light' | 'system' | 'dark';
const MAX_STAGGERED_ROWS = 10;
const ROW_STAGGER_MS = 30;

const RULE_ERRORS: Record<RuleErrorCode, string> = {
  'dynamic-rule-limit':
    'Chrome has reached its block-rule limit. Remove an entry before adding another.',
  'regex-rule-limit':
    'Chrome has reached its narrow-rule limit. Enable subdomains or remove an entry.',
  'rule-update':
    "Chrome's block rules could not be updated or verified. Reload the extension and try again.",
};

interface ButtonText {
  text: string;
  /** The accessible name where the text alone does not say what the button acts on. */
  label?: string;
}

const form = query(document, '#add-form', HTMLFormElement);
const input = query(document, '#domain', HTMLInputElement);
const subsBox = query(document, '#subs', HTMLInputElement);
const errorEl = query(document, '#error', HTMLParagraphElement);
const listEl = query(document, '#list', HTMLUListElement);
const emptyEl = query(document, '#empty', HTMLDivElement);
const countsEl = query(document, '#counts', HTMLParagraphElement);
const template = query(document, '#row-template', HTMLTemplateElement);
const buildEl = query(document, '#build', HTMLParagraphElement);
const enforcingEl = query(document, '#enforcing', HTMLSpanElement);
const statusDot = query(document, '#status-dot', HTMLSpanElement);
const submitButton = query(form, 'button[type="submit"]', HTMLButtonElement);
const retryButton = query(document, '#retry-storage', HTMLButtonElement);
const resetButton = query(document, '#reset-storage', HTMLButtonElement);

const alreadyAnimated = new Set<string>();
let entries: Entry[] = [];
let loaded = false;
let saving = false;
let focusInputWhenReady = false;

const manifest = browser.runtime.getManifest();
buildEl.textContent = `${manifest.name} ${manifest.version} \u00b7 ${browser.runtime.id}`;
query(document, '#website', HTMLAnchorElement).href = manifest.homepage_url ?? '';

watchEntries(
  (latest) => {
    entries = latest;
    loaded = true;
    render();
    if (!saving) void requestRuleSync().then(reportEnforcement);
  },
  (error) => {
    loaded = false;
    showStorageLoadError(error);
    render();
  },
);

retryButton.addEventListener('click', () => void initialise());
confirmTwice(
  resetButton,
  { text: 'Reset blocklist' },
  { text: 'Confirm reset' },
  () => void resetBlocklist(),
);
void initialise();

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!loaded || saving) return;

  const parsed = parseDomainInput(input.value);
  if ('error' in parsed) return fail(parsed.error);
  if (entries.some((entry) => entry.domain === parsed.domain)) {
    return fail(`${parsed.domain} is already on the list.`);
  }

  errorEl.textContent = '';
  input.removeAttribute('aria-invalid');
  void save({ type: 'add', entry: newEntry(parsed.domain, subsBox.checked) }, input.value);
});

input.addEventListener('input', () => {
  errorEl.textContent = '';
  input.removeAttribute('aria-invalid');
});

function fail(message: string): void {
  errorEl.textContent = message;
  input.setAttribute('aria-invalid', 'true');
  input.select();
}

async function initialise(): Promise<void> {
  if (saving) return;
  loaded = false;
  render();
  showStatus('Loading your blocklist…');

  try {
    entries = await readEntries();
  } catch (error) {
    loaded = false;
    render();
    showStorageLoadError(error);
    return;
  }

  loaded = true;
  render();
  input.focus();
  await reportEnforcement(await requestRuleSync());
}

async function save(mutation: EntryMutation, submittedDomain?: string): Promise<void> {
  if (!loaded || saving) return;

  const previous = entries;
  saving = true;
  entries = [...applyEntryMutation(entries, mutation)];
  render();

  let ruleError: RuleErrorCode | null;
  try {
    ruleError = await requestEntryMutation(mutation);
    // Read after the worker acknowledges the mutation. A second manager may
    // have committed another mutation before this page handles its response;
    // this read cannot overwrite that newer storage event with an older reply.
    entries = await readEntries();
  } catch {
    let loadError: unknown;
    try {
      entries = await readEntries();
    } catch (error) {
      entries = previous;
      loaded = false;
      loadError = error;
    }
    saving = false;
    render();
    if (submittedDomain !== undefined) {
      input.value = submittedDomain;
      fail('That domain could not be saved. Try again.');
    }
    if (loaded) showStatus('Your blocklist could not be saved. Try again.', true);
    else showStorageLoadError(loadError);
    return;
  }

  if (submittedDomain !== undefined) input.value = '';
  saving = false;
  render();
  await reportEnforcement(ruleError);
}

/** The worker's answer that a change to the stored list failed. */
class MutationError extends Error {}

/** Resolves to what kept Chrome's rules from following the change, if anything did. */
async function requestEntryMutation(mutation: EntryMutation): Promise<RuleErrorCode | null> {
  const response = parseResponse(await browser.runtime.sendMessage(mutationRequest(mutation)));
  if (!response?.ok) throw new MutationError();
  return response.ruleError;
}

/** Resolves to what kept Chrome's rules from following the list, if anything did. */
async function requestRuleSync(): Promise<RuleErrorCode | null> {
  const response = parseResponse(
    await browser.runtime.sendMessage(syncRequest()).catch(() => null),
  );
  return response?.ok ? response.ruleError : 'rule-update';
}

/** Asks Chrome what it is enforcing instead of trusting the page state. */
async function reportEnforcement(ruleError: RuleErrorCode | null): Promise<void> {
  if (ruleError) return showStatus(RULE_ERRORS[ruleError], true);

  const rules = await browser.declarativeNetRequest.getDynamicRules().catch(() => null);
  if (!rules) return showStatus(RULE_ERRORS['rule-update'], true);

  const enforced = count(rules.length, 'block rule');
  if (rulesMatch(rules, buildRules(entries))) showStatus(`Chrome is enforcing ${enforced}`);
  else {
    showStatus(
      `Chrome's ${enforced} does not match this list. Reload the extension from chrome://extensions.`,
      true,
    );
  }
}

function showStorageLoadError(error: unknown): void {
  if (error instanceof StoredEntriesError) {
    showStatus(
      'Your stored blocklist is damaged or from an unsupported version.',
      true,
      resetButton,
    );
  } else showStatus('Your blocklist could not be loaded.', true, retryButton);
}

function showStatus(message: string, alert = false, recovery?: HTMLButtonElement): void {
  retryButton.hidden = recovery !== retryButton;
  resetButton.hidden = recovery !== resetButton;
  enforcingEl.textContent = message;
  statusDot.toggleAttribute('data-alert', alert);
  enforcingEl.classList.toggle('text-danger', alert);
}

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

const THEME_KEY = 'theme';
const THEMES = ['light', 'system', 'dark'] as const;
const themeChoices = THEMES.map((choice) =>
  query(document, `[data-theme-choice="${choice}"]`, HTMLInputElement),
);

function applyTheme(choice: Theme): void {
  if (choice === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;

  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // The choice applies now even if localStorage is unavailable.
  }

  for (const choiceInput of themeChoices) {
    choiceInput.checked = choiceInput.value === choice;
  }
}

for (const choiceInput of themeChoices) {
  choiceInput.addEventListener('change', () => {
    if (choiceInput.checked) applyTheme(themeFrom(choiceInput.value));
  });
}
applyTheme(themeFrom(document.documentElement.dataset.theme));

function themeFrom(value: string | undefined): Theme {
  return THEMES.find((theme) => theme === value) ?? 'system';
}

function render(): void {
  const active = document.activeElement;
  const focusKey = active instanceof HTMLElement ? active.dataset.key : undefined;

  const disabled = !loaded || saving;
  input.disabled = disabled;
  subsBox.disabled = disabled;
  submitButton.disabled = disabled;
  retryButton.disabled = saving;
  resetButton.disabled = saving;
  listEl.replaceChildren(...entries.map(renderRow));
  emptyEl.classList.toggle('hidden', !loaded || entries.length > 0);
  renderCounts();

  if (!focusKey) {
    if (focusInputWhenReady && !input.disabled) {
      focusInputWhenReady = false;
      input.focus();
    }
    return;
  }
  const replacement = listEl.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
  if (replacement instanceof HTMLElement) {
    focusInputWhenReady = false;
    replacement.focus();
  } else if (input.disabled) focusInputWhenReady = true;
  else {
    focusInputWhenReady = false;
    input.focus();
  }
}

function renderCounts(): void {
  countsEl.replaceChildren();
  if (!loaded || !entries.length) return;

  const active = entries.filter((entry) => entry.enabled).length;
  const countElement = document.createElement('span');
  countElement.className = 'font-medium text-fg';
  countElement.textContent = `${active} of ${entries.length}`;
  countsEl.append(countElement, ' active');
}

function renderRow(entry: Entry, index: number): HTMLLIElement {
  const fragment = template.content.cloneNode(true);
  if (!(fragment instanceof DocumentFragment)) throw new Error('expected row fragment');
  const row = query(fragment, 'li', HTMLLIElement);
  const card = query(row, '[data-card]', HTMLDivElement);
  const domain = query(row, '[data-domain]', HTMLParagraphElement);
  const scope = query(row, '[data-scope]', HTMLInputElement);
  const toggle = query(row, '[data-toggle]', HTMLButtonElement);
  const remove = query(row, '[data-remove]', HTMLButtonElement);

  if (alreadyAnimated.has(entry.id)) row.classList.remove('animate-rise');
  else {
    alreadyAnimated.add(entry.id);
    row.style.animationDelay = `${Math.min(index, MAX_STAGGERED_ROWS) * ROW_STAGGER_MS}ms`;
  }

  card.toggleAttribute('data-off', !entry.enabled);
  card.title = entry.enabled
    ? `Blocking ${describeScope(entry)}`
    : `${entry.domain} is switched off and loads normally`;
  domain.textContent = entry.domain;

  scope.dataset.key = `${entry.id}:scope`;
  scope.checked = entry.includeSubdomains;
  scope.disabled = !loaded || saving;
  scope.setAttribute('aria-label', `Include subdomains of ${entry.domain}`);
  scope.addEventListener('change', () => {
    void save({ type: 'set-subdomains', id: entry.id, includeSubdomains: scope.checked });
  });

  toggle.dataset.key = `${entry.id}:toggle`;
  toggle.disabled = !loaded || saving;
  toggle.setAttribute('aria-checked', String(entry.enabled));
  toggle.setAttribute('aria-label', `Block ${entry.domain}`);
  toggle.addEventListener('click', () => {
    void save({ type: 'set-enabled', id: entry.id, enabled: !entry.enabled });
  });

  remove.dataset.key = `${entry.id}:remove`;
  remove.disabled = !loaded || saving;
  confirmTwice(
    remove,
    { text: 'Remove', label: `Remove ${entry.domain}` },
    { text: 'Confirm', label: `Confirm removal of ${entry.domain}` },
    () => {
      alreadyAnimated.delete(entry.id);
      void save({ type: 'remove', id: entry.id });
    },
  );
  return row;
}

/** Two clicks ensure one misplaced click cannot drop an entry or the whole list. */
function confirmTwice(
  button: HTMLButtonElement,
  idle: ButtonText,
  armed: ButtonText,
  onConfirm: () => void,
): void {
  const show = ({ text, label = text }: ButtonText): void => {
    button.textContent = text;
    button.setAttribute('aria-label', label);
  };
  const disarm = (): void => {
    delete button.dataset.armed;
    show(idle);
  };

  disarm();
  button.addEventListener('click', () => {
    if (button.dataset.armed === undefined) {
      button.dataset.armed = '';
      show(armed);
      return;
    }
    disarm();
    onConfirm();
  });
  button.addEventListener('blur', disarm);
  button.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') disarm();
  });
}

async function resetBlocklist(): Promise<void> {
  if (saving) return;
  saving = true;
  render();
  enforcingEl.textContent = 'Resetting your blocklist…';

  let ruleError: RuleErrorCode | null;
  try {
    ruleError = await requestEntryMutation({ type: 'reset' });
    entries = await readEntries();
    loaded = true;
  } catch (error) {
    loaded = false;
    // A reset that failed leaves the damaged list behind, and the way to repair it.
    showStorageLoadError(error instanceof MutationError ? new StoredEntriesError() : error);
    saving = false;
    render();
    return;
  }

  saving = false;
  render();
  input.focus();
  await reportEnforcement(ruleError);
}
