import { browser } from 'wxt/browser';

import { query } from '../../lib/dom';
import { parseDomainInput } from '../../lib/domain-input';
import { blockedDomains, buildRules, describeScope, type Entry } from '../../lib/domains';
import {
  applyEntryMutation,
  type EntryMutation,
  mutateEntries,
  newEntry,
  readEntries,
  rulesMatch,
  StoredEntriesError,
  syncRules,
  watchEntries,
} from '../../lib/store';

const MAX_STAGGERED_ROWS = 10;
const ROW_STAGGER_MS = 30;

interface ButtonText {
  text: string;
  /** The accessible name where the text alone does not say what the button acts on. */
  label?: string | null;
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
let entries: readonly Entry[] = [];
let loaded = false;
let saving = false;
/** What has the focus, or had it until it was disabled, hidden, or replaced. */
let focused: HTMLElement | undefined;

const manifest = browser.runtime.getManifest();
buildEl.textContent = `${manifest.name} ${manifest.version} \u00b7 ${browser.runtime.id}`;
query(document, '#website', HTMLAnchorElement).href = manifest.homepage_url ?? '';

watchEntries(
  (latest) => {
    entries = latest;
    loaded = true;
    render();
    if (!saving) void reportEnforcement();
  },
  (error) => {
    loaded = false;
    showStorageLoadError(error);
    render();
  },
);

retryButton.addEventListener('click', () => void initialise());
confirmTwice(resetButton, { text: 'Confirm reset' }, () => void resetBlocklist());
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
  void save({ type: 'add', entry: newEntry(parsed.domain, subsBox.checked) });
});

input.addEventListener('input', () => {
  errorEl.textContent = '';
  input.removeAttribute('aria-invalid');
});

document.addEventListener('focusin', ({ target }) => {
  if (target instanceof HTMLElement) focused = target;
});
// Whoever clicks beside the controls gives the focus up. A click on a control sets it again.
document.addEventListener('pointerdown', () => {
  focused = undefined;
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

  const readable = await load();
  render();
  if (!readable) return;
  input.focus();
  await reportEnforcement();
}

/** Takes over the stored list, or says why it cannot be read and how to recover. */
async function load(): Promise<boolean> {
  try {
    entries = await readEntries();
    loaded = true;
  } catch (error) {
    loaded = false;
    showStorageLoadError(error);
  }
  return loaded;
}

async function save(mutation: EntryMutation): Promise<void> {
  if (saving) return;

  const previous = entries;
  saving = true;
  entries = applyEntryMutation(entries, mutation);
  render();

  let stored = true;
  try {
    await mutateEntries(mutation);
  } catch (error) {
    console.error('Could not save the blocklist.', error);
    stored = false;
    entries = previous;
  }
  // Another manager may have changed the list in the meantime.
  const readable = await load();
  saving = false;
  render();

  if (mutation.type === 'add') {
    if (stored) input.value = '';
    else fail('That domain could not be saved. Try again.');
  }
  if (!readable) return;
  if (stored) await reportEnforcement();
  else showStatus('Your blocklist could not be saved. Try again.', true);
}

async function resetBlocklist(): Promise<void> {
  showStatus('Resetting your blocklist…', true, resetButton);
  await save({ type: 'reset' });
  input.focus();
}

/** Asks Chrome what it is enforcing instead of trusting the page state. */
async function reportEnforcement(): Promise<void> {
  const reported = entries;
  const rules = await syncRules()
    .then(() => browser.declarativeNetRequest.getDynamicRules())
    .catch(() => null);
  // The list may have become unreadable by now, and the way to recover has to stay.
  // If it has changed, a newer message follows.
  if (!loaded || entries !== reported) return;
  if (!rules) {
    return showStatus(
      "Chrome's block rules could not be updated or verified. Reload the extension and try again.",
      true,
    );
  }

  const { length } = blockedDomains(rules);
  const enforced = `${length} block ${length === 1 ? 'rule' : 'rules'}`;
  if (rulesMatch(rules, buildRules(entries))) {
    return showStatus(`Chrome is enforcing ${enforced}`);
  }
  showStatus(
    `Chrome's ${enforced} does not match this list. Reload the extension from chrome://extensions.`,
    true,
  );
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

const THEME_KEY = 'theme';
const THEMES = ['light', 'system', 'dark'] as const;
type Theme = (typeof THEMES)[number];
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
  const disabled = !loaded || saving;
  input.disabled = disabled;
  subsBox.disabled = disabled;
  submitButton.disabled = disabled;
  retryButton.disabled = saving;
  resetButton.disabled = saving;
  listEl.replaceChildren(...entries.map(renderRow));
  emptyEl.classList.toggle('hidden', !loaded || entries.length > 0);
  renderCounts();
  restoreFocus();
}

/** Gives the focus back to the same control, or to the input if its row is gone. */
function restoreFocus(): void {
  const key = focused?.dataset.key;
  const control = key
    ? (listEl.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) ?? input)
    : focused;
  // A control that is still disabled or hidden refuses, and the next render asks again.
  if (control !== document.activeElement) control?.focus();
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
  remove.ariaLabel = `Remove ${entry.domain}`;
  confirmTwice(remove, { text: 'Confirm', label: `Confirm removal of ${entry.domain}` }, () => {
    alreadyAnimated.delete(entry.id);
    void save({ type: 'remove', id: entry.id });
  });
  return row;
}

/** Two clicks ensure one misplaced click cannot drop an entry or the whole list. */
function confirmTwice(
  button: HTMLButtonElement,
  armed: ButtonText,
  onConfirm: () => void,
): void {
  const idle: ButtonText = { text: button.textContent, label: button.ariaLabel };
  const show = ({ text, label = null }: ButtonText): void => {
    button.textContent = text;
    button.ariaLabel = label;
  };
  const disarm = (): void => {
    delete button.dataset.armed;
    show(idle);
  };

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
