import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
import { setShowRecipientAddresses, setShowSenderAddress, showRecipientAddresses, showSenderAddress } from '../lib/addresses';
import { Portal } from 'solid-js/web';
import { AiAppsSection } from './AiApps';
import { GoogleClientNote, GoogleContactsField } from './GoogleContacts';
import { DirectoryField } from './DirectoryField';
import { googleStatus } from '../lib/googleContacts';
import { BrowserSignIn, SwitchToGoogle } from './AccountSignIn';
import { attachmentSearch, domainRules, httpPictures, setAttachmentSearch, setDomainRules, setHttpPictures } from '../lib/privacy';
import { chatEnter, setChatEnter, setUndoSeconds, undoSeconds, UNDO_SECONDS, type ChatEnter } from '../lib/compose';
import { pinFavorites, setPinFavorites } from '../lib/favorites';
import { SWIPE_ACTIONS, type SwipeAction } from '../lib/swipe';
import { setSwipeFlip, setSwipeLeft, setSwipeOn, setSwipeRight, swipeFlip, swipeLeft, swipeOn, swipeRight } from '../lib/swipeActions';
import { SendSettings } from './SettingsImport';
import { accountLogo, logoFromFile, setAccountLogo } from '../lib/accountLogos';
import {
  bindKey,
  COMMANDS,
  isDefault,
  keysOf,
  label,
  MOD,
  preset,
  presetName,
  PRESETS,
  recordKey,
  resetKeys,
  setPreset,
  unbindKey,
  type Command,
} from '../lib/shortcuts';
import { ChevronIcon, CloseIcon, TrashIcon } from './Icons';
import { api, errorMessage, events, type Account, type AccountDetails, type AccountStorage, type AttachmentCounts } from '../api';
import { loadAccountsOnly, accountMark, accounts, notifyDetails, notifyInUse, notifyNewMail, reloadAccounts, setAddingAccount, setNotifyDetails, setNotifyInUse, setNotifyNewMail, folderById, selectedFolderId, accountName } from '../state';
import { MARK_COLORS } from '../lib/accountMarks';
import { AccountTools, StopSharedDialog } from './AccountTools';
import { AccountNotificationsTab, EachAccountNote, notificationsTabTitle } from './AccountNotifications';
import { askCompact, compacted, offerCompact, WORTH_COMPACTING } from './Compact';
import { fmtSize, loadPref, savePref, smartDate } from '../lib/format';
import { AccountDot } from './FolderSwitcher';
import { SignaturesSection } from './SignatureSettings';
import { SendAsGroup } from './SendAs';
import { autoUpdates, checkForUpdate, restartToUpdate, setAutoUpdates, updateStatus, watchUpdateStatus } from '../lib/updates';
import { AiSection } from './AiSettings';
import { platform } from '../lib/platform';
import { phone } from '../lib/phone';
import { Modal } from './Modal';
import { askAgain, askNewAccounts, setAskNewAccounts } from '../lib/onboarding';
import { Choice, DefaultMailApp, PictureLevels, StartAtLogin, ThemePicker } from './SettingsControls';
import { broadcast, endBoot, focusThisWindow, isSettingsWindow, onBroadcast, openSettingsWindow, requestCloseThisWindow, type SettingsAt } from '../lib/windows';
import { isTauri } from '../api';
import { ToastHost } from './Toast';
import { ConfirmHost, confirmDialog } from './Actions';
import { ContextMenuHost } from './ContextMenu';
import { CompactHost } from './Compact';
import { LANGUAGES, language, t } from '../locales';
import { languageChoice, setLanguageChoice } from '../lib/language';
import { Select } from './Select';
import { accountDetailsChanged, accountDetailsTurn } from '../lib/accountDetails';

// Settings: sections on the left, the chosen one on the right (each with its own heading,
// scrolling and buttons). Fixed size, so switching sections never moves the dialog.

export type SettingsSection = 'general' | 'accounts' | 'signatures' | 'ai' | 'aiapps' | 'notifications' | 'keyboard' | 'troubleshooting';
const SECTIONS: { id: SettingsSection; title: string }[] = [
  { id: 'general', title: t('settings.sections.general') },
  { id: 'accounts', title: t('settings.sections.accounts') },
  { id: 'signatures', title: t('settings.sections.signatures') },
  { id: 'ai', title: t('settings.sections.ai') },
  { id: 'aiapps', title: t('settings.sections.aiapps') },
  { id: 'notifications', title: t('settings.sections.notifications') },
  { id: 'keyboard', title: t('settings.sections.keyboard') },
  { id: 'troubleshooting', title: t('settings.sections.troubleshooting') },
];
/** Not on a phone: other programs can't reach the app there, and there's no keyboard to set up. */
const NOT_ON_PHONE: SettingsSection[] = ['aiapps', 'keyboard'];

const [open, setOpen] = createSignal(false);
const [section, setSectionSig] = createSignal<SettingsSection>(loadPref<SettingsSection>('ui.settingsSection', 'accounts'));
const setSection = (s: SettingsSection) => {
  setSectionSig(s);
  savePref('ui.settingsSection', s);
};
let returnFocus: HTMLElement | null = null;
/** Settings › Accounts: the account whose page is shown (each has one, listed under Accounts
 *  in the sidebar); null: the list of them. Opening Settings starts at the account viewed. */
const [accountPage, setAccountPage] = createSignal<number | null>(null);

/** Settings › Accounts › an account's page, at its Identity tab (from elsewhere in Settings: a
 *  signature's "Used by", where an address's signatures are chosen). */
export function showAccountPage(accountId: number): void {
  setSection('accounts');
  setAccountPage(accountId);
  setAccountTab('identity');
}

/** `SettingsAt.at` for an account's Services tab. */
const SERVICES = 'services';
/** Settings › Accounts › an account's page, at its Services tab (where its contacts are connected). */
export function openAccountServices(accountId: number): void {
  if (inWindow() && !isSettingsWindow) {
    void openSettingsWindow({ at: SERVICES, accountId }).catch((e) => console.warn('open_settings', e));
    return;
  }
  openSettings('accounts');
  setAccountPage(accountId);
  setAccountTab(SERVICES);
}

/** Settings in a window of its own (the desktop app, on this branch: the proof of concept);
 *  the browser preview, which the tests drive, keeps the dialog, and a phone has only the one
 *  window. */
const inWindow = () => isTauri && !phone();

/** Open Settings (at `at`, else where it was last). */
export function openSettings(at?: SettingsSection): void {
  if (inWindow() && !isSettingsWindow) {
    const accountId = folderById(selectedFolderId())?.accountId ?? (accounts()?.length === 1 ? accounts()![0]!.id : null);
    void openSettingsWindow({ at: at ?? null, accountId }).catch((e) => console.warn('open_settings', e));
    return;
  }
  if (at) setSection(at);
  if (open()) return;
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setAccountPage(folderById(selectedFolderId())?.accountId ?? (accounts()?.length === 1 ? accounts()![0]!.id : null));
  setOpen(true);
}
function close() {
  setPresetMenu(false);
  setRecording(null);
  setStatus(null);
  setOpen(false);
  queueMicrotask(() => returnFocus?.focus({ preventScroll: true }));
}

// ------------------------------------------------------------- keyboard

/** Commands whose keys are part of something else (tag positions, popups, attachment list). */
const LOCKED = new Set(['tag-n', 'tag-clear', 'escape', 'search-help', 'search-clear', 'att-open', 'att-save', 'att-save-all']);

const descOf = (id: string) => COMMANDS.flatMap((s) => s.items).find((c) => c.id === id)?.desc ?? id;

/** Command waiting for a key press. */
const [recording, setRecording] = createSignal<string | null>(null);
/** One line under the shortcut list: what the last change did, or why a key was refused. */
const [status, setStatus] = createSignal<{ text: string; error?: boolean } | null>(null);

function Keycaps(props: { k: string }) {
  return (
    <span class="sc-combo">
      <For each={label(props.k)}>{(cap) => <kbd>{cap}</kbd>}</For>
    </span>
  );
}

/** While recording, the next key press is the new shortcut. Returns true if handled. */
function recordKeyPress(e: KeyboardEvent, refocus: () => void): boolean {
  const id = recording();
  if (!id) return false;
  e.preventDefault();
  if (e.key === 'Escape') {
    setRecording(null);
    setStatus(null);
    return true;
  }
  const r = recordKey(e);
  if (!r) return true; // a modifier on its own: keep waiting
  if (!r.ok) {
    setStatus({ text: r.reason, error: true });
    return true;
  }
  const from = bindKey(id, r.key);
  setRecording(null);
  refocus();
  const keys = label(r.key).join(' ');
  setStatus({
    text: from
      ? t('settings.keyboard.status.moved', { keys, command: descOf(id), from: descOf(from) })
      : t('settings.keyboard.status.added', { keys, command: descOf(id) }),
  });
  return true;
}

function ShortcutRow(p: { cmd: Command }) {
  const locked = LOCKED.has(p.cmd.id);
  return (
    <div class="st-row" classList={{ recording: recording() === p.cmd.id }}>
      <span class="st-desc">
        {p.cmd.desc}
        {/* beside the name (not in a column of its own): no empty space when unchanged, and
            the keys don't move when it appears */}
        <Show when={!isDefault(p.cmd.id)}>
          <button
            class="link-btn st-default"
            onClick={() => {
              resetKeys(p.cmd.id);
              setStatus({ text: t('settings.keyboard.status.reset', { command: p.cmd.desc, preset: presetName() }) });
            }}
          >
            {t('settings.keyboard.default')}
          </button>
        </Show>
      </span>
      <span class="st-keys">
        <For each={keysOf(p.cmd.id)}>
          {(k) => (
            <span class="st-key">
              <Keycaps k={k} />
              <Show when={!locked}>
                <button
                  class="st-x"
                  aria-label={t('settings.keyboard.removeKey', { keys: label(k).join(' ') })}
                  title={t('settings.remove')}
                  onClick={() => {
                    unbindKey(p.cmd.id, k);
                    setStatus({ text: t('settings.keyboard.status.removed', { keys: label(k).join(' '), command: p.cmd.desc }) });
                  }}
                >
                  <CloseIcon size={8} />
                </button>
              </Show>
            </span>
          )}
        </For>
        <For each={p.cmd.fixed ?? []}>
          {(k) => (
            <span class="st-key fixed" title={t('settings.keyboard.fixed')}>
              <Keycaps k={k} />
            </span>
          )}
        </For>
        <Show when={!locked}>
          <Show
            when={recording() === p.cmd.id}
            fallback={
              <button
                class="st-add"
                title={t('settings.keyboard.addKey')}
                aria-label={t('settings.keyboard.addKeyFor', { command: p.cmd.desc })}
                onClick={() => {
                  setRecording(p.cmd.id);
                  setStatus({ text: t('settings.keyboard.status.press', { command: p.cmd.desc }) });
                }}
              >
                +
              </button>
            }
          >
            <span class="st-listen">{t('settings.keyboard.pressKey')}</span>
          </Show>
        </Show>
      </span>
    </div>
  );
}

/** The footer's "Restore defaults" menu: which client's keys to start over from. */
const [presetMenu, setPresetMenu] = createSignal(false);

/** The search over the shortcut list: words that must all be in a command's name, its
 *  section's or its keys (as shown: "⌘ K", "Shift"). */
const [keySearch, setKeySearch] = createSignal('');
const keyWords = () => keySearch().toLowerCase().split(/\s+/).filter(Boolean);
function keyMatches(sec: { title: string }, cmd: Command): boolean {
  const words = keyWords();
  if (!words.length) return true;
  const hay = [cmd.desc, sec.title, ...keysOf(cmd.id).flatMap((k) => label(k))].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

type InputTab = 'keyboard' | 'trackpad';
const [inputTab, setInputTab] = createSignal<InputTab>('keyboard');

/** Settings › Keyboard and trackpad: the shortcuts, and what swiping a message does. */
function InputSection() {
  const tabs: { id: InputTab; title: string }[] = [
    { id: 'keyboard', title: t('settings.input.keyboard') },
    { id: 'trackpad', title: t('settings.input.trackpad') },
  ];
  let bar!: HTMLDivElement;
  const onTabKey = (e: KeyboardEvent) => {
    const i = tabs.findIndex((x) => x.id === inputTab());
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]!;
    setInputTab(next.id);
    bar.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)?.focus();
  };
  return (
    <div class="st-input-page">
      <div class="st-tabs st-input-tabs" role="tablist" aria-label={t('settings.input.tabsLabel')} ref={bar} onKeyDown={onTabKey}>
        <For each={tabs}>
          {(x) => (
            <button
              class="st-tab"
              role="tab"
              data-tab={x.id}
              aria-selected={inputTab() === x.id}
              tabIndex={inputTab() === x.id ? 0 : -1}
              classList={{ on: inputTab() === x.id }}
              onClick={() => setInputTab(x.id)}
            >
              {x.title}
            </button>
          )}
        </For>
      </div>
      <Show when={inputTab() === 'keyboard'} fallback={<TrackpadSection />}>
        <KeyboardSection />
      </Show>
    </div>
  );
}

/** Sideways swipes over a message in the list: two fingers on a trackpad, one on a Magic Mouse. */
function TrackpadSection() {
  return (
    <div class="st-body">
      <Field label={t('settings.trackpad.swipe')} class="st-field-top">
        <Choice checked={swipeOn()} onChange={setSwipeOn} label={t('settings.trackpad.enable')} note={t('settings.trackpad.enableNote')} />
      </Field>
      <Field label={t('settings.trackpad.left')} class="st-field-top">
        <Select value={swipeLeft()} options={SWIPE_OPTIONS} onChange={setSwipeLeft} label={t('settings.trackpad.left')} disabled={!swipeOn()} />
      </Field>
      <Field label={t('settings.trackpad.right')} class="st-field-top">
        <Select value={swipeRight()} options={SWIPE_OPTIONS} onChange={setSwipeRight} label={t('settings.trackpad.right')} disabled={!swipeOn()} />
      </Field>
      <Field label={t('settings.trackpad.direction')} class="st-field-top">
        <Choice checked={swipeFlip()} onChange={setSwipeFlip} label={t('settings.trackpad.flip')} note={t('settings.trackpad.flipNote')} />
      </Field>
    </div>
  );
}

function KeyboardSection() {
  let menuEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!presetMenu()) return;
    const onDown = (e: MouseEvent) => {
      if (!menuEl?.contains(e.target as Node)) setPresetMenu(false);
    };
    document.addEventListener('mousedown', onDown, true);
    onCleanup(() => document.removeEventListener('mousedown', onDown, true));
  });
  return (
    <>
      <div class="st-body st-keys-body">
        <p class="st-note">
          {t('settings.keyboard.basedOn', { preset: presetName(), mod: MOD })}
        </p>
        <input
          class="st-input st-keys-search"
          type="search"
          placeholder={t('settings.keyboard.search')}
          aria-label={t('settings.keyboard.search')}
          value={keySearch()}
          // (Esc empties it first, then closes Settings: Settings' own key handler.)
          onInput={(e) => setKeySearch(e.currentTarget.value)}
        />
        <For each={COMMANDS}>
          {(sec) => (
            <Show when={sec.items.some((c) => keyMatches(sec, c))}>
              <section class="st-section">
                <h4>{sec.title}</h4>
                <For each={sec.items.filter((c) => keyMatches(sec, c))}>{(cmd) => <ShortcutRow cmd={cmd} />}</For>
              </section>
            </Show>
          )}
        </For>
        <Show when={!COMMANDS.some((sec) => sec.items.some((c) => keyMatches(sec, c)))}>
          <p class="st-muted">{t('settings.keyboard.noMatch', { words: keySearch().trim() })}</p>
        </Show>
      </div>
      <div class="st-foot">
        <span class="st-status" classList={{ error: !!status()?.error }} aria-live="polite">
          {status()?.text ?? ''}
        </span>
        <div class="st-restore" ref={menuEl}>
          <button
            class="btn secondary"
            aria-haspopup="menu"
            aria-expanded={presetMenu()}
            onClick={() => setPresetMenu((v) => !v)}
          >
            {t('settings.keyboard.restore')}
            <ChevronIcon size={11} />
          </button>
          <Show when={presetMenu()}>
            <div class="view-menu st-restore-menu" role="menu" aria-label={t('settings.keyboard.restore')}>
              <div class="vm-section">{t('settings.keyboard.startOver')}</div>
              <For each={PRESETS}>
                {(p) => (
                  <button
                    role="menuitemradio"
                    aria-checked={preset() === p.id}
                    class="vm-item"
                    onClick={() => {
                      setPreset(p.id);
                      resetKeys();
                      setRecording(null);
                      setPresetMenu(false);
                      setStatus({ text: t('settings.keyboard.status.allReset', { preset: p.name }) });
                    }}
                  >
                    <span class="vm-check" classList={{ on: preset() === p.id, radio: true }} aria-hidden="true">
                      <Show when={preset() === p.id}>
                        <span class="vm-dot" />
                      </Show>
                    </span>
                    <span class="vm-label">{t('settings.keyboard.presetKeys', { preset: p.name })}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------- accounts

const PROVIDER: Record<string, string> = { gmail: 'Gmail', outlook: 'Outlook', imap: 'IMAP' };

/** The account's marker: a letter and a colour, each automatic unless set; saved as changed. */
/** The marker's color: one swatch, the chosen color, that opens a panel of the others. */
function MarkColor(props: { account: Account; onPick: (color: string | null) => void }) {
  const [open, setOpen] = createSignal(false);
  const [at, setAt] = createSignal({ top: 0, left: 0 });
  let btn!: HTMLButtonElement;
  let panel: HTMLDivElement | undefined;
  const mark = () => accountMark(props.account);
  const chosen = () => MARK_COLORS.find((c) => c.name === props.account.markColor);
  const colorOf = (c: (typeof MARK_COLORS)[number]) => `hsl(${c.hue} ${c.sat}% 52%)`;
  const colorName = (c: (typeof MARK_COLORS)[number]) => t(`markColors.${c.name}`);
  const toggle = () => {
    const r = btn.getBoundingClientRect();
    setAt({ top: r.bottom + 6, left: r.left });
    setOpen((v) => !v);
  };
  const choose = (color: string | null) => {
    setOpen(false);
    props.onPick(color);
    btn.focus();
  };
  createEffect(() => {
    if (!open()) return;
    queueMicrotask(() => panel?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panel?.contains(t) && !btn.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Only the panel closes, not Settings.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.focus();
    };
    const close = () => setOpen(false);
    // A scroll closes it only if it moved the button away from the panel: a scroll reported
    // late, from before it opened, leaves it be.
    const onScroll = () => {
      const r = btn.getBoundingClientRect();
      if (Math.abs(r.bottom + 6 - at().top) > 1 || Math.abs(r.left - at().left) > 1) setOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', onScroll, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', onScroll, true);
    });
  });
  return (
    <>
      <button
        ref={btn}
        type="button"
        class="st-color-btn"
        aria-haspopup="true"
        aria-expanded={open()}
        aria-label={t('settings.account.markerColorIs', { color: (chosen() ? colorName(chosen()!) : t('settings.account.automatic')) })}
        title={t('settings.account.markerColorIs', { color: (chosen() ? colorName(chosen()!) : t('settings.account.automatic')) })}
        onClick={toggle}
      >
        <span class="st-swatch big" classList={{ auto: !chosen() }} style={{ background: chosen() ? colorOf(chosen()!) : mark().autoColor }}>
          {chosen() ? '' : t('settings.account.automaticLetter')}
        </span>
        <ChevronIcon size={10} />
      </button>
      <Show when={open()}>
        <Portal>
          <div ref={panel} class="st-color-panel" style={{ top: `${at().top}px`, left: `${at().left}px` }} role="radiogroup" aria-label={t('settings.account.markerColor')}>
            <button
              class="st-swatch auto"
              role="radio"
              aria-checked={!props.account.markColor}
              title={t('settings.account.automaticTitle')}
              aria-label={t('settings.account.automatic')}
              style={{ background: mark().autoColor }}
              onClick={() => choose(null)}
            >
              {t('settings.account.automaticLetter')}
            </button>
            <For each={MARK_COLORS}>
              {(c) => (
                <button
                  class="st-swatch"
                  role="radio"
                  aria-checked={props.account.markColor === c.name}
                  title={colorName(c)}
                  aria-label={colorName(c)}
                  style={{ background: colorOf(c) }}
                  onClick={() => choose(c.name)}
                />
              )}
            </For>
          </div>
        </Portal>
      </Show>
    </>
  );
}

/** The account's nickname, how the app names it (the sidebar, favorites, its marker's letter);
 *  empty: its address. Not the name its mail goes out under: that's in the addresses table.
 *  Saved when changed. */
export function NicknameField(props: { account: Account; onError: (text: string) => void }) {
  return (
    <Field label={t('settings.account.nickname')}>
      <input
        class="st-input"
        type="text"
        placeholder={props.account.email}
        value={props.account.nickname ?? ''}
        aria-label={t('settings.account.nickname')}
        onChange={(e) => {
          const nickname = e.currentTarget.value.trim();
          void api.setAccountNickname(props.account.id, nickname || null).then(
            () => reloadAccounts(),
            (err) => props.onError(errorMessage(err)),
          );
        }}
      />
      <span class="st-muted st-field-note">{t('settings.account.nicknameNote')}</span>
    </Field>
  );
}

export function MarkField(props: { account: Account; onError: (text: string) => void }) {
  const mark = () => accountMark(props.account);
  const save = async (letter: string | null, color: string | null) => {
    try {
      await api.setAccountMark(props.account.id, letter, color);
      await reloadAccounts();
    } catch (err) {
      props.onError(errorMessage(err));
    }
  };
  const pick = (color: string | null) => void save(props.account.markLetter, color);
  let picInput!: HTMLInputElement;
  return (
    <Field label={t('settings.account.marker')}>
      <input
        class="st-input st-mark-letter"
        type="text"
        maxLength={1}
        spellcheck={false}
        aria-label={t('settings.account.markerLetter')}
        title={t('settings.account.markerLetterTitle')}
        placeholder={mark().autoLetter}
        value={props.account.markLetter ?? ''}
        onInput={(e) => {
          const el = e.currentTarget;
          const l = [...el.value.trim()].pop()?.toUpperCase() ?? '';
          el.value = l;
          void save(l || null, props.account.markColor);
        }}
      />
      <MarkColor account={props.account} onPick={pick} />
      {/* or a picture of its own, in the same marker */}
      <span class="st-mark-pic st-field-action">
        <Show when={accountLogo(props.account.id)}>
          <AccountDot account={props.account} size={22} />
        </Show>
        <button class="link-btn" onClick={() => picInput.click()}>
          {accountLogo(props.account.id) ? t('settings.account.changePicture') : t('settings.account.usePicture')}
        </button>
        <Show when={accountLogo(props.account.id)}>
          <button class="link-btn" onClick={() => void setAccountLogo(props.account.id, null).catch((e) => props.onError(errorMessage(e)))}>
            {t('settings.remove')}
          </button>
        </Show>
        <input
          ref={picInput}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
          hidden
          aria-label={t('settings.account.pictureFor', { email: props.account.email })}
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (!f) return;
            void logoFromFile(f)
              .then((url) => setAccountLogo(props.account.id, url))
              .catch((err) => props.onError(errorMessage(err)));
          }}
        />
      </span>
    </Field>
  );
}

/** Microsoft accounts: their mail through Microsoft Graph or IMAP (`set_mail_graph`), switched
 *  after a confirmation that says what it takes; Graph's sign-in first when it isn't allowed. */
function MailWayField(props: { account: Account; onMessage: (m: { text: string; error?: boolean } | null) => void }) {
  const [waiting, setWaiting] = createSignal(false);
  const toGraph = () => !props.account.mailGraph;
  const change = async () => {
    const email = props.account.email;
    // Its shared mailboxes go with it, named.
    const names = (accounts() ?? [])
      .filter((a) => a.sharedOf === props.account.id)
      .map((a) => a.email)
      .join(', ');
    const shared = names ? ' ' + (toGraph() ? t('settings.account.mailWay.sharedGraph', { names }) : t('settings.account.mailWay.sharedImap', { names })) : '';
    const ok = await confirmDialog(
      (toGraph() ? t('settings.account.mailWay.confirmGraph', { email }) : t('settings.account.mailWay.confirmImap', { email })) + shared,
      t('settings.account.mailWay.switch'),
    );
    if (!ok) return;
    props.onMessage(null);
    setWaiting(true);
    try {
      await api.setMailGraph(props.account.id, toGraph());
      props.onMessage({ text: t('settings.account.mailWay.switched', { email }) });
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    } finally {
      // (A shared mailbox Graph won't open is an error after the rest moved.)
      await reloadAccounts();
      setWaiting(false);
    }
  };
  return (
    <Field label={t('settings.account.mailWay.label')}>
      <span class="st-mail-way">{props.account.mailGraph ? t('settings.account.mailWay.graph') : t('settings.account.mailWay.imap')}</span>
      <Show
        when={!waiting()}
        fallback={
          <>
            <span class="st-muted">{t('settings.account.graph.waiting')}</span>
            <button class="link-btn st-field-action" onClick={() => void api.cancelSignIn()}>
              {t('common.cancel')}
            </button>
          </>
        }
      >
        <button class="link-btn st-field-action" onClick={() => void change()}>
          {props.account.mailGraph ? t('settings.account.mailWay.toImap') : t('settings.account.mailWay.toGraph')}
        </button>
      </Show>
    </Field>
  );
}

/** Microsoft accounts: tags and snooze through Microsoft Graph (Exchange keeps no keywords). */
function GraphField(props: { account: Account; onMessage: (m: { text: string; error?: boolean } | null) => void }) {
  const [waiting, setWaiting] = createSignal(false);
  const turnOn = async () => {
    props.onMessage(null);
    setWaiting(true);
    try {
      await api.enableGraph(props.account.id);
      await reloadAccounts();
      props.onMessage({ text: t('settings.account.graph.done') });
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    } finally {
      setWaiting(false);
    }
  };
  const turnOff = async () => {
    props.onMessage(null);
    try {
      await api.disableGraph(props.account.id);
      await reloadAccounts();
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    }
  };
  return (
    <Field label={t('settings.account.graph.label')}>
      <Show
        when={props.account.graph}
        fallback={
          <>
            <span class="st-muted" title={t('settings.account.graph.why')}>
              {waiting() ? t('settings.account.graph.waiting') : t('settings.account.graph.off')}
            </span>
            <Show
              when={!waiting()}
              fallback={
                <button class="link-btn st-field-action" onClick={() => void api.cancelSignIn()}>
                  {t('common.cancel')}
                </button>
              }
            >
              <button class="link-btn st-field-action" onClick={() => void turnOn()}>
                {t('settings.account.graph.turnOn')}
              </button>
            </Show>
          </>
        }
      >
        <span>{t('settings.account.graph.on')}</span>
        <button class="link-btn st-field-action" onClick={() => void turnOff()}>
          {t('settings.account.graph.turnOff')}
        </button>
      </Show>
    </Field>
  );
}

/** Microsoft 365 accounts: the shared mailboxes opened through it (Settings › Accounts › the
 *  account › Identity, after its addresses). One is added by its address (Microsoft has no list of
 *  those an account can open), checked by opening it with the account's sign-in; the trash can
 *  stops using one, after a confirmation (nothing changes on the server). */
function SharedMailboxes(props: { account: Account; onMessage: (m: { text: string; error?: boolean } | null) => void }) {
  const rows = () => (accounts() ?? []).filter((a) => a.sharedOf === props.account.id);
  const [busy, setBusy] = createSignal(false);
  const [address, setAddress] = createSignal('');
  const [stopping, setStopping] = createSignal<Account | null>(null);
  const add = async (e: Event) => {
    e.preventDefault();
    const a = address().trim();
    if (!a || busy()) return;
    setBusy(true);
    props.onMessage(null);
    try {
      await api.addSharedMailbox(props.account.id, a);
      await reloadAccounts();
      setAddress('');
      // Reading is proven (it was opened); sending isn't until a message goes.
      props.onMessage({ text: t('settings.account.shared.added', { email: a }) });
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsGroup title={t('settings.account.shared.title')} class="st-shared">
      <span class="st-muted">{t('settings.account.shared.about', { email: props.account.email })}</span>
      <Show when={rows().length > 0}>
        <div class="st-shared-list">
          <For each={rows()}>
            {(m) => (
              <div class="st-shared-row">
                <span class="st-shared-addr" title={m.email}>
                  {m.email}
                </span>
                <button class="icon-btn" title={t('settings.account.shared.stop')} aria-label={t('settings.account.shared.stopNamed', { email: m.email })} onClick={() => setStopping(m)}>
                  <TrashIcon />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={stopping()}>{(m) => <StopSharedDialog account={m()} onClose={() => setStopping(null)} onDone={() => {}} />}</Show>
      <form class="st-pw st-shared-add" onSubmit={(e) => void add(e)}>
        <input
          class="st-input"
          type="email"
          placeholder={t('settings.account.shared.placeholder')}
          aria-label={t('settings.account.shared.address')}
          value={address()}
          onInput={(e) => setAddress(e.currentTarget.value)}
        />
        <button class="link-btn" type="submit" disabled={!address().trim() || busy()}>
          {busy() ? t('settings.account.shared.adding') : t('settings.account.shared.add')}
        </button>
      </form>
    </SettingsGroup>
  );
}

/** Where the account's mail goes out (Settings › Accounts › Connection): shown, changed in place
 *  once a test sign-in works (nothing is sent), or back to the usual one for its IMAP server.
 *  Not set (a server of one's own where none was found): open to fill in. */
/** An account's outgoing server. `fixed`: a Microsoft sign-in, which only Microsoft's server takes,
 *  so it isn't changed (one changed before can still go back to the usual one). */
function SmtpField(props: { d: AccountDetails; fixed?: boolean; onMessage: (m: { text: string; error?: boolean } | null) => void }) {
  const [server, setServer] = createSignal({ host: props.d.smtpHost, port: props.d.smtpPort, usual: props.d.smtpDefault });
  const [editing, setEditing] = createSignal(!props.d.smtpHost && !props.fixed);
  const [host, setHost] = createSignal(props.d.smtpHost ?? '');
  const [port, setPort] = createSignal(String(props.d.smtpPort ?? 465));
  const [busy, setBusy] = createSignal(false);
  const portNum = () => {
    const n = Number(port().trim());
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : NaN;
  };
  const save = async (e: Event) => {
    e.preventDefault();
    const h = host().trim();
    if (!h || Number.isNaN(portNum()) || busy()) return;
    setBusy(true);
    props.onMessage(null);
    try {
      await api.changeSmtpServer(props.d.id, h, portNum());
      accountDetailsChanged();
      setServer({ host: h, port: portNum(), usual: false });
      setEditing(false);
      props.onMessage({ text: t('settings.account.smtp.goesOut', { server: `${h}:${portNum()}` }) });
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  const useUsual = async () => {
    const usual = props.d.smtpUsual;
    if (!usual || busy()) return;
    setBusy(true);
    props.onMessage(null);
    try {
      await api.changeSmtpServer(props.d.id, null, null);
      accountDetailsChanged();
      const [h, p] = usual.split(':');
      setServer({ host: h ?? usual, port: Number(p) || 465, usual: true });
      setHost(h ?? '');
      setPort(p ?? '465');
      props.onMessage({ text: t('settings.account.smtp.goesOutAgain', { server: usual }) });
    } catch (err) {
      props.onMessage({ text: errorMessage(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    setEditing(false);
    setHost(server().host ?? '');
    setPort(String(server().port ?? 465));
    props.onMessage(null);
  };
  return (
    <Field label={t('settings.account.smtp.label')}>
      <Show
        when={editing()}
        fallback={
          <span class="st-signin">
            {server().host}:{server().port}
            <Show when={!props.fixed}>
              <span class="dot-sep">·</span>
              <button class="link-btn" onClick={() => (setEditing(true), props.onMessage(null))}>
                {t('settings.account.smtp.change')}
              </button>
            </Show>
            <Show when={!server().usual && props.d.smtpUsual}>
              <span class="dot-sep">·</span>
              <button class="link-btn" disabled={busy()} onClick={() => void useUsual()}>
                {t('settings.account.smtp.useUsual')}
              </button>
            </Show>
          </span>
        }
      >
        <form class="st-smtp" onSubmit={save}>
          <span class="st-pw">
            <input
              class="st-input st-smtp-host"
              type="text"
              placeholder={t('settings.account.smtp.placeholder')}
              aria-label={t('settings.account.smtp.server')}
              autocapitalize="off"
              spellcheck={false}
              value={host()}
              ref={(el) => server().host && queueMicrotask(() => el.focus())}
              onInput={(e) => setHost(e.currentTarget.value)}
            />
            <input
              class="st-input st-smtp-port"
              type="text"
              inputmode="numeric"
              placeholder="465"
              aria-label={t('settings.account.smtp.port')}
              classList={{ invalid: Number.isNaN(portNum()) }}
              value={port()}
              onInput={(e) => setPort(e.currentTarget.value)}
            />
            {/* (Both labels take the same room: the button doesn't change size while testing.) */}
            <button class="btn primary st-smtp-save" type="submit" disabled={!host().trim() || Number.isNaN(portNum()) || busy()}>
              <span classList={{ hide: busy() }}>{t('settings.account.smtp.save')}</span>
              <span classList={{ hide: !busy() }}>{t('settings.account.smtp.testing')}</span>
            </button>
            <Show when={server().host}>
              <button class="btn secondary" type="button" disabled={busy()} onClick={cancel}>
                {t('common.cancel')}
              </button>
            </Show>
          </span>
          <span class="st-smtp-note">
            <Show when={!server().host}>{t('settings.account.smtp.notSet', { host: props.d.imapHost })}</Show>
            {t('settings.account.smtp.ports')}
          </span>
        </form>
      </Show>
    </Field>
  );
}

export function Field(props: { label: string; class?: string; children: JSX.Element }) {
  return (
    <div class={props.class ? `st-field ${props.class}` : 'st-field'}>
      <span class="st-field-label">{props.label}</span>
      <span class="st-field-value">{props.children}</span>
    </div>
  );
}

// Space per account: counted the first time Settings › Accounts is shown in a session (seconds
// on a cold disk, so in the background), kept for the session, recounted on request.
const [storage, setStorage] = createSignal<AccountStorage[] | null>(null);
const [counting, setCounting] = createSignal(false);
const [storageError, setStorageError] = createSignal(false);
function countStorage() {
  if (counting()) return;
  setCounting(true);
  setStorageError(false);
  api
    .accountStorage()
    .then(setStorage, () => setStorageError(true))
    .finally(() => setCounting(false));
}

// Messages with attachments per account, counted when Settings › Accounts opens and again as
// downloads progress (at most once a second while it's open).
const [attachmentCounts, setAttachmentCounts] = createSignal<AttachmentCounts[] | null>(null);
function recountAttachments() {
  api.attachmentCounts().then(setAttachmentCounts, (e) => console.warn('attachment_counts', e));
}
let recountTimer: ReturnType<typeof setTimeout> | undefined;
function recountSoon() {
  if (recountTimer) return;
  recountTimer = setTimeout(() => {
    recountTimer = undefined;
    recountAttachments();
  }, 1000);
}

/** An account's page in Settings › Accounts: who you are (marker, addresses), how it connects,
 *  what's kept on this computer, what it's connected to, how it notifies; Export and Remove at the foot. */
function AccountPage(props: { d: AccountDetails }) {
  const stored = () => storage()?.find((s) => s.accountId === props.d.id);
  const [keep, setKeep] = createSignal(props.d.keepAttachments);
  const counts = () => attachmentCounts()?.find((x) => x.accountId === props.d.id);
  const [removing, setRemoving] = createSignal(false);
  /** After "Keep attachments", in brackets: what keeping costs, what's coming down, or what's
   *  here; nothing while counting or when no message has attachments. */
  const offlineSize = () => {
    const c = counts();
    if (!c) return '';
    const here = () => t('settings.account.offlineSize.here', { size: fmtSize(c.keptBytes) });
    if (removing()) return t('settings.account.offlineSize.removing');
    if (keep()) return c.missing > 0 ? t('settings.account.offlineSize.downloading', { size: fmtSize(c.missingBytes) }) : c.kept > 0 ? here() : '';
    // Not kept: what's here can be removed (a separate step); otherwise what keeping would cost.
    if (c.kept > 0) return here();
    return c.missing > 0 ? t('settings.account.offlineSize.about', { size: fmtSize(c.missingBytes) }) : '';
  };
  const remove = () => {
    setRemoving(true);
    setMsg(null);
    api
      .removeAttachments(props.d.id)
      // Done shows in place: the note turns to "Enable to download…" and Storage recounts (no
      // extra line under the card). Their space comes back on compacting: offered now.
      .then(() => offerCompact())
      .catch((err) => setMsg({ text: errorMessage(err), error: true }))
      .finally(() => {
        setRemoving(false);
        recountAttachments();
        countStorage();
      });
  };
  const account = () => (accounts() ?? []).find((a) => a.id === props.d.id);
  const [editing, setEditing] = createSignal(false);
  const [pw, setPw] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal<{ text: string; error?: boolean } | null>(null);
  const save = async (e: Event) => {
    e.preventDefault();
    if (!pw() || busy()) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.updatePassword(props.d.id, pw());
      setEditing(false);
      setPw('');
      setMsg({ text: t('settings.account.passwordUpdated') });
    } catch (err) {
      setMsg({ text: errorMessage(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  // The name mail from the account's own address is sent under (edited in Send as); the
  // address alone is stored as the address itself.
  const [name, setName] = createSignal(props.d.displayName === props.d.email ? '' : props.d.displayName);
  // A shared mailbox has no sign-in or services of its own: they're its parent's.
  const own = () => account()?.sharedOf == null;
  const hasServices = () => own() && (account()?.provider === 'gmail' || account()?.auth === 'microsoft');
  const hasShared = () => own() && account()?.auth === 'microsoft';
  // A shared mailbox's servers and sign-in are its account's, so it has no Connection tab: its
  // Identity tab says whose sign-in it opens through.
  const tabs = () => ACCOUNT_TABS.filter((t) => (t.id !== 'services' || hasServices()) && (t.id !== 'connection' || own()));
  // The tab picked last (on any account's page), or the first when this one hasn't it.
  const tab = () => (tabs().some((t) => t.id === accountTab()) ? accountTab() : 'identity');
  let bar!: HTMLDivElement;
  const onTabKey = (e: KeyboardEvent) => {
    const list = tabs();
    const i = list.findIndex((t) => t.id === tab());
    const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : null;
    if (to == null) return;
    e.preventDefault();
    const next = list[(to + list.length) % list.length]!;
    setAccountTab(next.id);
    bar.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)?.focus();
  };
  return (
    <div class="st-acct">
      <div class="st-tabs" role="tablist" aria-label={t('settings.account.tabsLabel')} ref={bar} onKeyDown={onTabKey}>
        <For each={tabs()}>
          {(t) => (
            <button
              class="st-tab"
              role="tab"
              data-tab={t.id}
              aria-selected={tab() === t.id}
              tabIndex={tab() === t.id ? 0 : -1}
              classList={{ on: tab() === t.id }}
              onClick={() => setAccountTab(t.id)}
            >
              {t.title}
            </button>
          )}
        </For>
      </div>
      <div class="st-tab-panel" role="tabpanel" aria-label={tabs().find((t) => t.id === tab())?.title}>
        <Switch>
          <Match when={tab() === 'identity'}>
            <Show when={account()}>{(a) => <NicknameField account={a()} onError={(text) => setMsg({ text, error: true })} />}</Show>
            <Show when={account()}>{(a) => <MarkField account={a()} onError={(text) => setMsg({ text, error: true })} />}</Show>
            <Show when={account() ? parentOf(account()!) : undefined}>
              {(p) => (
                <Field label={t('settings.account.signIn')}>
                  <span>
                    {t('settings.account.through', { email: p().email })}{' '}
                    <button class="link-btn" onClick={() => setAccountPage(p().id)}>
                      {t('settings.account.goThere')}
                    </button>
                  </span>
                </Field>
              )}
            </Show>
            {/* Its addresses, then (Microsoft 365) the mailboxes opened through its sign-in: each
                under a heading of its own, as they're different things. */}
            <SettingsGroup title={t('settings.account.sendAs')} class="st-sendas">
              <SendAsGroup accountId={props.d.id} email={props.d.email} name={name()} onRename={setName} />
            </SettingsGroup>
            <Show when={hasShared() ? account() : undefined}>{(a) => <SharedMailboxes account={a()} onMessage={setMsg} />}</Show>
          </Match>
          <Match when={tab() === 'connection'}>
            <Show when={account()?.auth === 'microsoft' && own() ? account() : undefined}>
              {(a) => <MailWayField account={a()} onMessage={setMsg} />}
            </Show>
            <Show when={!account()?.mailGraph}>
              <Field label={t('settings.account.incoming')}>
                {props.d.imapHost}:{props.d.imapPort}
              </Field>
            </Show>
            <SmtpField d={props.d} fixed={account()?.auth === 'microsoft'} onMessage={setMsg} />
            <Show when={account()?.auth !== 'password' && own() ? account() : undefined}>
              {(a) => (
                <Field label={t('settings.account.signIn')}>
                  <BrowserSignIn account={a()} onMessage={setMsg} />
                </Field>
              )}
            </Show>
            <Show when={(account()?.auth ?? 'password') === 'password'}>
            <Field label={t('settings.account.password')}>
              <Show
                when={editing()}
                fallback={
                  <span class="st-signin">
                    <button class="link-btn" onClick={() => (setEditing(true), setMsg(null))}>
                      {t('settings.account.updatePassword')}
                    </button>
                    <Show when={props.d.provider === 'gmail' ? account() : undefined}>{(a) => <SwitchToGoogle account={a()} onMessage={setMsg} />}</Show>
                  </span>
                }
              >
                <form class="st-pw" onSubmit={save}>
                  <input
                    class="st-input"
                    type="password"
                    placeholder={t('settings.account.appPassword')}
                    autocomplete="current-password"
                    value={pw()}
                    ref={(el) => queueMicrotask(() => el.focus())}
                    onInput={(e) => setPw(e.currentTarget.value)}
                  />
                  <button class="btn primary st-pw-save" type="submit" disabled={!pw() || busy()}>
                    {t('settings.save')}
                  </button>
                  <button class="btn secondary" type="button" onClick={() => (setEditing(false), setPw(''))}>
                    {t('common.cancel')}
                  </button>
                </form>
              </Show>
            </Field>
            </Show>
          </Match>
          <Match when={tab() === 'storage'}>
            <Field label={t('settings.account.mail')}>
              {/* the row is there from the start; its text arrives when counted */}
              <span class="st-oneline">
                <Show
                  when={stored()}
                  fallback={<span class="st-muted">{storageError() ? t('settings.account.cantCount') : t('settings.account.counting')}</span>}
                >
                  {(s) => (
                    <>
                      {t('settings.accounts.local', { messages: t('settings.accounts.messages', { count: s().messages }), size: fmtSize(s().localBytes) })}
                      <span class="st-muted">{t('settings.account.onServer', { size: fmtSize(s().serverBytes) })}</span>
                    </>
                  )}
                </Show>
              </span>
              {/* same label while counting (the old figures stay until the new ones are in) */}
              <button class="link-btn st-field-action" disabled={counting()} onClick={countStorage}>
                {t('settings.account.recount')}
              </button>
            </Field>
            <Field label={t('settings.account.offline')}>
              <label class="st-check">
                <input
                  type="checkbox"
                  checked={keep()}
                  disabled={removing()}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setKeep(on);
                    api.setKeepAttachments(props.d.id, on).then(() => (recountAttachments(), accountDetailsChanged()), (err) => {
                      setKeep(!on);
                      setMsg({ text: errorMessage(err), error: true });
                    });
                  }}
                />
                {t('settings.account.keepAttachments')}
                <Show when={offlineSize()}>
                  <span class="st-muted">({offlineSize()})</span>
                </Show>
              </label>
              {/* removing is its own step, offered only once attachments aren't kept */}
              <Show when={!keep() && !removing() && (counts()?.kept ?? 0) > 0}>
                <button class="link-btn st-field-action" onClick={remove}>
                  {t('settings.remove')}
                </button>
              </Show>
            </Field>
          </Match>
          <Match when={tab() === 'services'}>
            <div class="st-services">
              <Show when={account()?.auth === 'microsoft' ? account() : undefined}>
                {(a) => <GraphField account={a()} onMessage={setMsg} />}
              </Show>
              <Show when={account()?.provider === 'gmail' ? account() : undefined}>
                {(a) => (
                  <Field label={t('settings.account.googleContacts')}>
                    <GoogleContactsField account={a()} />
                  </Field>
                )}
              </Show>
              <Show when={account()?.auth === 'microsoft' && account()?.sharedOf == null ? account() : undefined}>
                {(a) => (
                  <Field label={t('settings.account.outlookContacts')}>
                    <GoogleContactsField account={a()} />
                  </Field>
                )}
              </Show>
              {/* Last: which accounts have one is known a moment later, and nothing above moves. */}
              <Show when={googleStatus()?.directories?.some((d) => d.accountId === props.d.id) ? account() : undefined}>
                {(a) => (
                  <Field label={t('settings.account.companyDirectory')}>
                    <DirectoryField account={a()} />
                  </Field>
                )}
              </Show>
            </div>
          </Match>
          <Match when={tab() === 'notifications'}>
            <AccountNotificationsTab d={props.d} onError={(text) => setMsg({ text, error: true })} />
          </Match>
        </Switch>
      </div>
      <Show when={msg()}>{(m) => <p class="st-acct-msg" classList={{ error: !!m().error }}>{m().text}</p>}</Show>
      <div class="st-acct-foot">
        <AccountTools account={props.d} />
      </div>
    </div>
  );
}

/** The account a shared mailbox is opened through (None: not a shared mailbox). */
function parentOf(a: Account): Account | undefined {
  return a.sharedOf == null ? undefined : (accounts() ?? []).find((p) => p.id === a.sharedOf);
}

/** An account page's tabs. */
type AccountTab = 'identity' | 'connection' | 'storage' | 'services' | 'notifications';
const ACCOUNT_TABS: { id: AccountTab; title: string }[] = [
  { id: 'identity', title: t('settings.account.tabs.identity') },
  { id: 'connection', title: t('settings.account.tabs.connection') },
  { id: 'storage', title: t('settings.account.tabs.storage') },
  // Gmail's and Microsoft's accounts only
  { id: 'services', title: t('settings.account.tabs.services') },
  { id: 'notifications', title: notificationsTabTitle },
];
/** The tab shown: the same one as you go from account to account. */
const [accountTab, setAccountTab] = createSignal<AccountTab>('identity');

/** What an account holds, for its row in the overview ("" until counted). */
function storedSummary(id: number): string {
  const st = storage()?.find((s) => s.accountId === id);
  return st ? t('settings.accounts.local', { messages: t('settings.accounts.messages', { count: st.messages }), size: fmtSize(st.localBytes) }) : '';
}

/** Under the accounts: what Email's data takes on disk, and Compact… when deleted mail's space
 *  can come back. Read each time the list is shown, and after compacting. */
function DiskSpace() {
  const [usage] = createResource(
    () => ({ n: compacted() }),
    () => api.diskUsage().catch(() => null),
  );
  return (
    <p class="st-muted st-disk">
      <Show when={usage()} fallback={'\u00a0'}>
        {(u) => (
          <>
            <Show when={u().reclaimableBytes >= WORTH_COMPACTING} fallback={t('settings.accounts.disk', { size: fmtSize(u().bytes) })}>
              {t('settings.accounts.diskReclaim', { size: fmtSize(u().bytes), reclaimable: fmtSize(u().reclaimableBytes) })}{' '}
              <button class="link-btn" onClick={() => askCompact(u())}>
                {t('settings.accounts.compact')}
              </button>
            </Show>
          </>
        )}
      </Show>
    </p>
  );
}

function AccountsSection() {
  // Fetched again when the accounts change (a shared mailbox added here: its page opens), and
  // when one's details are saved (a page opened again shows them).
  const [details] = createResource(() => `accounts:${(accounts() ?? []).map((a) => a.id).join(',')}:${accountDetailsTurn()}`, () => api.accountDetails());
  if (storage() == null) countStorage();
  recountAttachments();
  // Sync progress (bodies coming down) changes the counts: follow it while shown.
  const unlisten = events.onSyncStatus(recountSoon);
  onCleanup(() => {
    clearTimeout(recountTimer);
    recountTimer = undefined;
    void unlisten.then((un) => un());
  });
  // in the user's order (as in the sidebar)
  const ordered = () => {
    const d = details() ?? [];
    return (accounts() ?? []).map((a) => d.find((x) => x.id === a.id)).filter((x): x is AccountDetails => !!x);
  };
  // The chosen account's page; none (or one since removed): the list of them.
  const current = () => ordered().find((d) => d.id === accountPage());
  return (
    <div class="st-body">
      {/* Keyed by the account, not its details: fetched again (an account added), the page
          stays, with what it's saying. */}
      <Show
        when={current()?.id}
        keyed
        fallback={
          <>
            <div class="st-acct-list">
              <For each={ordered()}>
                {(d) => {
                  const account = () => (accounts() ?? []).find((a) => a.id === d.id);
                  return (
                    <button class="st-acct-row" onClick={() => setAccountPage(d.id)}>
                      <Show when={account()}>{(a) => <AccountDot account={a()} size={20} />}</Show>
                      <span class="st-acct-email" title={d.email}>
                        {d.email}
                      </span>
                      <span class="st-acct-sum">{storedSummary(d.id)}</span>
                      <span class="st-acct-type">
                        {(() => {
                          const p = account() ? parentOf(account()!) : undefined;
                          return p ? t('settings.shared') : (PROVIDER[d.provider] ?? d.provider);
                        })()}
                      </span>
                      <span class="st-acct-chev" aria-hidden="true">
                        <ChevronIcon size={12} />
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>
            <DiskSpace />
            <GoogleClientNote />
          </>
        }
      >
        {(_id: number) => {
          // Its last details while it closes (the account just removed: they're gone first).
          const d = createMemo<AccountDetails>((prev) => current() ?? prev, current()!);
          return <AccountPage d={d()} />;
        }}
      </Show>
      <Show when={details.error}>
        <p class="st-acct-msg error">{errorMessage(details.error)}</p>
      </Show>
    </div>
  );
}

// ------------------------------------------------------------- troubleshooting

/** Settings › Keyboard and trackpad › Trackpad: what a swipe can do. */
const SWIPE_OPTIONS = SWIPE_ACTIONS.map((a: SwipeAction) => ({ value: a, label: t(`settings.trackpad.actions.${a}`) }));

/** A titled part of a settings page, with a line above it after the first. */
function SettingsGroup(props: { title: string; class?: string; children: JSX.Element }) {
  return (
    <section class={props.class ? `st-sect ${props.class}` : 'st-sect'}>
      <h4 class="st-sect-title">{props.title}</h4>
      {props.children}
    </section>
  );
}

const UNDO_OPTIONS = UNDO_SECONDS.map((n) => ({
  value: n as number,
  label: n === 0 ? t('settings.general.undoOff') : t('settings.general.undoSeconds', { n }),
}));

const CHAT_ENTER_OPTIONS: { value: ChatEnter; label: string }[] = [
  { value: 'send', label: t('settings.general.chatEnterSend') },
  { value: 'newline', label: t('settings.general.chatEnterLine') },
];

function GeneralSection() {
  return (
    <div class="st-body">
      <SettingsGroup title={t('settings.general.language')}>
        <Field label="" class="st-field-top">
          {/* Each named in itself; choosing one starts the windows again in it. */}
          <Select
            value={languageChoice()}
            options={LANGUAGES.map((l) => ({ value: l.id, label: l.name }))}
            onChange={setLanguageChoice}
            label={t('settings.general.language')}
            class="st-language"
          />
          <Show when={language !== 'en'}>
            <span class="st-muted st-field-note">{t('settings.general.languageDraft')}</span>
          </Show>
        </Field>
      </SettingsGroup>
      <SettingsGroup title={t('settings.general.startup')}>
        <Show when={!phone()}>
          <Field label={t('settings.general.atLogin')} class="st-field-top">
            <StartAtLogin />
          </Field>
        </Show>
        <Field label={t('settings.general.setupQuestions')} class="st-field-top">
          <div class="st-stack">
            <button class="btn secondary" onClick={askAgain}>
              {t('settings.general.askAgain')}
            </button>
            <span class="st-muted st-field-note">{t('settings.general.askAgainNote')}</span>
          </div>
        </Field>
        <Field label={t('settings.general.newAccounts')} class="st-field-top">
          <Choice
            checked={askNewAccounts()}
            onChange={setAskNewAccounts}
            label={t('settings.general.askNewAccounts')}
            note={t('settings.general.askNewAccountsNote')}
          />
        </Field>
      </SettingsGroup>
      <SettingsGroup title={t('settings.general.appearance')}>
        <div class="st-field st-field-top">
          <span class="st-field-label">{t('settings.general.theme')}</span>
          <ThemePicker />
        </div>
        <Field label={t('settings.general.addresses')}>
          <label class="st-check">
            <input type="checkbox" checked={showSenderAddress()} onChange={(e) => setShowSenderAddress(e.currentTarget.checked)} />
            {t('settings.general.senderAddress')}
          </label>
          {/* Off, only the name shows: anyone can write any name (#104). */}
          <Show when={!showSenderAddress()}>
            <span class="st-muted st-field-note">{t('settings.general.senderAddressOff')}</span>
          </Show>
        </Field>
        <Field label="">
          <label class="st-check">
            <input type="checkbox" checked={showRecipientAddresses()} onChange={(e) => setShowRecipientAddresses(e.currentTarget.checked)} />
            {t('settings.general.recipientAddresses')}
          </label>
        </Field>
        <Field label={t('settings.general.favorites')}>
          <label class="st-check">
            <input type="checkbox" checked={pinFavorites()} onChange={(e) => setPinFavorites(e.currentTarget.checked)} />
            {t('settings.general.pinFavorites')}
          </label>
        </Field>
      </SettingsGroup>
      <SettingsGroup title={t('settings.general.privacy')}>
        {/* How far pictures may be looked up: each level contacts more senders' websites. View
            options switches between Off and the level chosen here. */}
        <div class="st-field st-field-top">
          <span class="st-field-label">{t('settings.general.senderPictures')}</span>
          <PictureLevels />
        </div>
        <RemoteSenders />
        <Field label={t('settings.general.insecurePictures')} class="st-field-top st-divided">
          <Choice
            checked={httpPictures()}
            onChange={(on) => void setHttpPictures(on)}
            label={t('settings.general.httpPictures')}
            note={t('settings.general.httpPicturesNote')}
          />
        </Field>
        <Field label={t('settings.general.search')} class="st-field-top st-divided">
          <Choice
            checked={attachmentSearch()}
            onChange={(on) => void setAttachmentSearch(on)}
            label={t('settings.general.attachmentSearch')}
            note={t('settings.general.attachmentSearchNote')}
          />
        </Field>
        <Field label={t('settings.general.notifications')} class="st-field-top st-divided">
          <Choice
            checked={notifyDetails()}
            onChange={setNotifyDetails}
            label={t('settings.general.notifyDetails')}
            note={t('settings.general.notifyDetailsNote')}
          />
        </Field>
        <Show when={updateStatus()?.supported}>
          <Field label={t('settings.general.updates')} class="st-field-top st-divided">
            <Choice
              checked={autoUpdates()}
              onChange={setAutoUpdates}
              label={t('settings.general.lookForUpdates')}
              note={t('settings.general.updatesNote')}
            />
          </Field>
        </Show>
      </SettingsGroup>
      <SettingsGroup title={t('settings.general.sending')}>
        <Field label={t('settings.general.undoSend')} class="st-field-top">
          <div class="st-stack">
            <Select
              value={undoSeconds()}
              options={UNDO_OPTIONS}
              onChange={setUndoSeconds}
              label={t('settings.general.undoSend')}
              class="st-undo-send"
            />
            <span class="st-muted st-field-note">{t('settings.general.undoNote')}</span>
          </div>
        </Field>
        <Field label={t('settings.general.chatEnter')} class="st-field-top">
          <div class="st-stack">
            <Select
              value={chatEnter()}
              options={CHAT_ENTER_OPTIONS}
              onChange={setChatEnter}
              label={t('settings.general.chatEnter')}
              class="st-chat-enter"
            />
            <span class="st-muted st-field-note">
              {chatEnter() === 'send'
                ? t('settings.general.chatEnterSendNote')
                : t('settings.general.chatEnterLineNote', { keys: MOD === '⌘' ? '⌘↵' : 'Ctrl+Enter' })}
            </span>
          </div>
        </Field>
      </SettingsGroup>
      <Show when={!phone()}>
        <SettingsGroup title={t('settings.general.emailLinks')}>
          <Field label={t('settings.general.defaultApp')}>
            <DefaultMailApp />
          </Field>
        </SettingsGroup>
      </Show>
      <SettingsGroup title={t('settings.general.anotherComputer')}>
        <Field label={t('settings.general.settings')} class="st-field-top">
          <SendSettings />
        </Field>
      </SettingsGroup>
    </div>
  );
}

/** Senders (and "@domain"s) whose remote images always load ("Always load…" in the reader). */
function RemoteSenders() {
  /** The main window forgets what it read with the rule on (lib/body.ts). */
  const removeRemoteSender = async (addr: string) => {
    await api.setRemoteSender(addr, false);
    broadcast('setting-changed', { name: 'remoteSenders' });
  };
  const [list, { refetch }] = createResource(() => api.remoteSenders().catch(() => [] as string[]));
  return (
    <Field label={t('settings.general.remoteImages')} class="st-field-top st-divided">
      <div class="st-remote">
        <Choice
          checked={domainRules()}
          onChange={(on) => void setDomainRules(on)}
          label={t('settings.general.domainRules')}
          note={t('settings.general.domainRulesNote')}
        />
        <Show when={(list() ?? []).length > 0} fallback={<span class="st-muted">{t('settings.general.noRemoteSenders')}</span>}>
          <ul class="st-remote-senders">
            <li class="st-muted">{t('settings.general.alwaysLoaded')}</li>
            <For each={list()}>
              {(addr) => (
                <li>
                  <span>
                    {addr}
                    <Show when={addr.startsWith('@') && !domainRules()}>
                      <span class="st-muted" title={t('settings.general.ruleOffTitle')}>{t('settings.general.ruleOff')}</span>
                    </Show>
                  </span>
                  <button class="link-btn" aria-label={t('settings.general.stopLoading', { address: addr })} onClick={() => void removeRemoteSender(addr).then(refetch)}>
                    {t('settings.remove')}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Field>
  );
}

function NotificationsSection() {
  const [testSent, setTestSent] = createSignal(false);
  return (
    <div class="st-body">
      <Field label={t('settings.notifications.newMail')}>
        <label class="st-check">
          <input type="checkbox" checked={notifyNewMail()} onChange={(e) => setNotifyNewMail(e.currentTarget.checked)} />
          {t('settings.notifications.show')}
        </label>
      </Field>
      <Field label="">
        <label class="st-check">
          <input
            type="checkbox"
            checked={notifyInUse()}
            disabled={!notifyNewMail()}
            onChange={(e) => setNotifyInUse(e.currentTarget.checked)}
          />
          {t('settings.notifications.inUse')}
        </label>
      </Field>
      <Field label="">
        <label class="st-check">
          <input
            type="checkbox"
            checked={notifyDetails()}
            disabled={!notifyNewMail()}
            onChange={(e) => setNotifyDetails(e.currentTarget.checked)}
          />
          {t('settings.notifications.details')}
        </label>
      </Field>
      <Field label="">
        <span class="st-muted">{t('settings.notifications.system')}</span>
      </Field>
      <Field label="">
        <EachAccountNote />
      </Field>
      <Field label="">
        <span class="st-muted">{testSent() ? t('settings.notifications.testSent') : t('settings.notifications.testAbout')}</span>
        <button
          class="link-btn st-field-action"
          onClick={() => api.testNotification().then(() => setTestSent(true), () => setTestSent(true))}
        >
          {t('settings.notifications.test')}
        </button>
      </Field>
    </div>
  );
}

function updateText(): string {
  const s = updateStatus();
  if (!s) return '';
  if (s.checking) return t('settings.troubleshooting.update.checking');
  if (s.ready) return t('settings.troubleshooting.update.ready', { version: s.ready });
  if (s.error) return t('settings.troubleshooting.update.error', { error: s.error });
  if (s.checked) return t('settings.troubleshooting.update.upToDate', { when: smartDate(s.checked) });
  return t('settings.troubleshooting.update.schedule');
}

function TroubleshootingSection() {
  const [version] = createResource(() => api.appVersion().catch(() => ''));
  const [msg, setMsg] = createSignal<string | null>(null);
  const act = (f: () => Promise<void>) => () => void f().catch((e) => setMsg(errorMessage(e)));
  return (
    <div class="st-body">
      <Field label={t('settings.troubleshooting.version')}>{version() ?? ''}</Field>
      <Field label={t('settings.troubleshooting.updates')}>
        <Show
          when={updateStatus()?.supported}
          fallback={
            <span class="st-muted" classList={{ 'st-unknown': !updateStatus() }}>
              {updateStatus()?.flatpak ? t('settings.troubleshooting.flatpak') : t('settings.troubleshooting.builtHere')}
            </span>
          }
        >
          <label class="st-check">
            <input type="checkbox" checked={autoUpdates()} onChange={(e) => setAutoUpdates(e.currentTarget.checked)} />
            {t('settings.general.lookForUpdates')}
          </label>
        </Show>
      </Field>
      <Show when={updateStatus()?.supported}>
        <Field label="">
          <span class="st-muted st-update-state">{updateText()}</span>
          <Show
            when={updateStatus()?.ready}
            fallback={
              <button class="link-btn st-field-action" disabled={!!updateStatus()?.checking} onClick={() => void checkForUpdate()}>
                {t('settings.troubleshooting.checkNow')}
              </button>
            }
          >
            <button class="link-btn st-field-action" onClick={act(() => restartToUpdate())}>
              {t('settings.troubleshooting.restart')}
            </button>
          </Show>
        </Field>
      </Show>
      <Field label={t('settings.troubleshooting.log')}>
        <span class="st-muted">{t('settings.troubleshooting.logNote')}</span>
        <button class="link-btn st-field-action" onClick={act(() => api.showLog())}>
          {t('settings.troubleshooting.showFile')}
        </button>
      </Field>
      <Field label={t('settings.troubleshooting.dataFolder')}>
        <span class="st-muted">{t('settings.troubleshooting.dataFolderNote')}</span>
        <button class="link-btn st-field-action" onClick={act(() => api.showDataDir())}>
          {t('settings.troubleshooting.showFolder')}
        </button>
      </Field>
      <Field label={t('settings.troubleshooting.devtools')}>
        <span class="st-muted">{t('settings.troubleshooting.devtoolsNote')}</span>
        <button class="link-btn st-field-action" onClick={act(() => api.openDevtools(true))}>
          {t('settings.troubleshooting.devtoolsMain')}
        </button>
        <button class="link-btn st-field-action" onClick={act(() => api.openDevtools(false))}>
          {t('settings.troubleshooting.devtoolsSettings')}
        </button>
      </Field>
      <Show when={msg()}>
        <p class="st-acct-msg error">{msg()}</p>
      </Show>
    </div>
  );
}

// ------------------------------------------------------------- the dialog

/** Esc inside Settings: what's open in it closes first. False: leave the key to what has the
 *  focus; true: taken; null: nothing open (the dialog closes, a window stays). */
function escapeInside(e: KeyboardEvent): boolean | null {
  // A shortcut being recorded takes the key (`SettingsBody`).
  if (recording()) return false;
  // And a form that Esc empties first (an address being added), while something's typed.
  const esc = e.target instanceof Element ? e.target.closest('[data-esc-empties]') : null;
  if (esc && [...esc.querySelectorAll('input')].some((i) => i.value)) return false;
  if (presetMenu()) setPresetMenu(false);
  // The shortcuts' search empties first.
  else if (section() === 'keyboard' && keySearch()) setKeySearch('');
  else return null;
  return true;
}

/** Settings as a dialog over the mail. */
function Panel() {
  let card!: HTMLDivElement;
  // Esc, while Settings is the dialog on top: closes it, or what's open in it first.
  const onEscape = (e: KeyboardEvent): boolean => {
    const r = escapeInside(e);
    if (r !== null) return r;
    close();
    return true;
  };
  return (
    <Modal label={t('settings.title')} class="settings" ref={(el) => (card = el)} onClose={close} onEscape={onEscape} focusCard>
      <SettingsBody focus={() => card.focus({ preventScroll: true })} onClose={close} />
    </Modal>
  );
}

/** Settings' sections and pages: in the dialog (`onClose`), or filling a window of its own. */
function SettingsBody(props: { focus: () => void; onClose?: () => void }) {
  onMount(() => {
    // (Not closed when the window loses focus: a file dialog — a picture for a marker or a
    // signature — takes it, and Settings must be there when it's chosen.)
    // Capture on the window: while a shortcut is being recorded the key is the shortcut (and
    // reaches nothing else, even with focus fallen out of Settings). Other keys go where
    // they're typed (the password field…).
    const onKey = (e: KeyboardEvent) => {
      if (recordKeyPress(e, props.focus)) e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => window.removeEventListener('keydown', onKey, true));
  });

  // The account whose page is shown (one since removed: the list again).
  const accountShown = () => (accounts() ?? []).find((a) => a.id === accountPage());
  /** The accounts with a page of their own in the list; a shared mailbox goes under its parent. */
  const topAccounts = () => (accounts() ?? []).filter((a) => a.sharedOf == null || !(accounts() ?? []).some((p) => p.id === a.sharedOf));
  const sharedOf = (id: number) => (accounts() ?? []).filter((a) => a.sharedOf === id);
  const [collapsed, setCollapsed] = createSignal<number[]>([]);
  const title = () => SECTIONS.find((s) => s.id === section())?.title ?? '';
  return (
    <>
      <nav class="st-nav" aria-label={t('settings.sectionsLabel')}>
        <h2>{t('settings.title')}</h2>
        <For each={SECTIONS.filter((s) => !phone() || !NOT_ON_PHONE.includes(s.id))}>
          {(s) => (
            <>
              <button
                class="st-nav-item"
                classList={{ on: section() === s.id && !(s.id === 'accounts' && accountShown()) }}
                aria-current={section() === s.id && !(s.id === 'accounts' && accountShown()) ? 'page' : undefined}
                onClick={() => {
                  setRecording(null);
                  setSection(s.id);
                  if (s.id === 'accounts') setAccountPage(null);
                }}
              >
                {s.title}
              </button>
              {/* Each account has a page of its own, listed under Accounts. */}
              <Show when={s.id === 'accounts'}>
                <For each={topAccounts()}>
                  {(a) => {
                    const kids = () => sharedOf(a.id);
                    const open = () => !collapsed().includes(a.id) || kids().some((k) => k.id === accountShown()?.id);
                    const item = (x: Account, shared: boolean) => {
                      const on = () => section() === 'accounts' && accountShown()?.id === x.id;
                      return (
                        <button
                          class="st-nav-acct"
                          classList={{ on: on(), shared }}
                          aria-current={on() ? 'page' : undefined}
                          title={shared ? t('settings.nav.sharedTitle', { email: x.email, account: a.email }) : x.email}
                          onClick={() => {
                            setRecording(null);
                            setSection('accounts');
                            setAccountPage(x.id);
                          }}
                        >
                          <AccountDot account={x} size={14} />
                          <span class="st-nav-acct-email">{accountName(x)}</span>
                        </button>
                      );
                    };
                    return (
                      <>
                        <div class="st-nav-row">
                          {item(a, false)}
                          <Show when={kids().length > 0}>
                            <button
                              class="disclosure st-nav-fold"
                              classList={{ open: open() }}
                              aria-expanded={open()}
                              aria-label={open() ? t('settings.nav.hideShared', { email: a.email }) : t('settings.nav.showShared', { email: a.email })}
                              onClick={() => setCollapsed((c) => (c.includes(a.id) ? c.filter((i) => i !== a.id) : [...c, a.id]))}
                            >
                              <ChevronIcon size={12} />
                            </button>
                          </Show>
                        </div>
                        <Show when={open()}>
                          <For each={kids()}>{(k) => item(k, true)}</For>
                        </Show>
                      </>
                    );
                  }}
                </For>
              </Show>
            </>
          )}
        </For>
      </nav>
      <div class="st-pane">
        <header class="st-pane-head">
          <Show when={section() === 'accounts' ? accountShown() : undefined} fallback={<h3>{title()}</h3>}>
            {(a) => (
              <h3 class="st-acct-title">
                <span class="st-acct-name" title={accountName(a())}>
                  {accountName(a())}
                </span>
                <Show when={a().nickname?.trim()}>
                  <span class="st-acct-addr" title={a().email}>
                    {a().email}
                  </span>
                </Show>
                {/* A shared mailbox: said so here (its account is named in Connection). */}
                <span class="st-acct-type">{a().sharedOf != null ? t('settings.sharedMailbox') : (PROVIDER[a().provider] ?? a().provider)}</span>
              </h3>
            )}
          </Show>
          <div class="st-head-actions">
            {/* In the title bar, not after the accounts: there without scrolling past them. */}
            <Show when={section() === 'accounts'}>
              <button
                class="btn secondary"
                onClick={() => {
                  // Adding an account happens over the mail: from a window of its own, there.
                  if (props.onClose) {
                    props.onClose();
                    setAddingAccount(true);
                  } else broadcast('add-account', {});
                }}
              >
                {t('settings.addAccount')}
              </button>
            </Show>
            <Show when={props.onClose}>
              {(onClose) => (
                <button class="icon-btn" onClick={onClose()} aria-label={t('common.close')}>
                  <CloseIcon />
                </button>
              )}
            </Show>
          </div>
        </header>
        <Switch>
          <Match when={section() === 'general'}>
            <GeneralSection />
          </Match>
          <Match when={section() === 'accounts'}>
            <AccountsSection />
          </Match>
          <Match when={section() === 'signatures'}>
            <SignaturesSection />
          </Match>
          <Match when={section() === 'ai'}>
            <AiSection />
          </Match>
          <Match when={section() === 'aiapps'}>
            <AiAppsSection />
          </Match>
          <Match when={section() === 'notifications'}>
            <NotificationsSection />
          </Match>
          <Match when={section() === 'keyboard'}>
            <InputSection />
          </Match>
          <Match when={section() === 'troubleshooting'}>
            <TroubleshootingSection />
          </Match>
        </Switch>
      </div>
    </>
  );
}

// The main window adds an account when Settings' window asks (it's done over the mail).
if (!isSettingsWindow) {
  onBroadcast('add-account', () => {
    focusThisWindow();
    setAddingAccount(true);
  });
}

/** Show `to` (Settings' window: as it opens, and when it's asked for again). */
function showAt(to: SettingsAt) {
  if (to.at && SECTIONS.some((x) => x.id === to.at)) setSection(to.at as SettingsSection);
  setAccountPage(to.accountId);
  if (to.at === SERVICES) {
    setSection('accounts');
    setAccountTab(SERVICES);
  }
}

/** The whole page of Settings' window. */
export function SettingsWindow() {
  let root!: HTMLDivElement;
  const first = (window as unknown as { __SETTINGS_AT?: SettingsAt }).__SETTINGS_AT;
  const q = new URLSearchParams(location.search);
  showAt(first ?? { at: q.get('at'), accountId: q.has('account') ? Number(q.get('account')) : null });
  onBroadcast('settings-show', showAt);
  // Its own window: the update status isn't the main window's, so it asks for it and follows it.
  void watchUpdateStatus();
  onMount(() => {
    // The outline index.html drew goes once the accounts are listed (under Accounts: the nav
    // items after them would move down as they came).
    void loadAccountsOnly()
      .catch((e) => console.warn('accounts', e))
      .then(() => {
        endBoot();
        requestAnimationFrame(() => void api.settingsShown().catch(() => {}));
      });
    // Esc closes what's open in it; the window itself stays. Ctrl/⌘+W closes it (hides it), as
    // a compose window's does: on Linux and Windows nothing else would.
    const onKey = (e: KeyboardEvent) => {
      if ((platform === 'macos' ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        requestCloseThisWindow();
        return;
      }
      if (e.key !== 'Escape' || document.querySelector('.modal-backdrop')) return;
      if (escapeInside(e)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });
  return (
    <div class="settings settings-window" ref={root} tabIndex={-1}>
      <SettingsBody focus={() => root.focus({ preventScroll: true })} />
      <ToastHost />
      <ConfirmHost />
      <ContextMenuHost />
      <CompactHost />
    </div>
  );
}

export function SettingsHost() {
  return (
    <Show when={open()}>
      <Panel />
    </Show>
  );
}
