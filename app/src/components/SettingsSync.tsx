import { createEffect, createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { errorMessage, type SettingsChange, type SettingsSyncMode } from '../api';
import { longDate, timeOfDay } from '../lib/format';
import { answerSettings, reviewingSettings, reviewSettings, setReviewingSettings, setSettingsSync, settingsStanding, watchSettingsSync } from '../lib/settingsSync';
import { t } from '../locales';
import { accounts } from '../state';
import { CloseIcon } from './Icons';
import { Modal } from './Modal';
import { Select } from './Select';
import { Tick } from './SettingsImport';

// The settings kept in step between the user's computers (#146; lib/settingsSync.ts): the
// choices in Settings, the line in the sidebar when changes wait for the user, and what they
// would do here.

const MODES: { value: SettingsSyncMode; label: string }[] = [
  { value: 'auto', label: t('settingsSync.auto') },
  { value: 'ask', label: t('settingsSync.ask') },
  { value: 'ignore', label: t('settingsSync.ignore') },
];
const NOTES: Record<SettingsSyncMode, string> = {
  auto: t('settingsSync.autoNote'),
  ask: t('settingsSync.askNote'),
  ignore: t('settingsSync.ignoreNote'),
};

/** Settings › General › Another computer: the account that keeps them, and what this computer
 *  does with those changed on another. */
export function SettingsSyncChoices() {
  onMount(watchSettingsSync);
  const [err, setErr] = createSignal<string | null>(null);
  const now = settingsStanding;
  const on = () => now()?.account != null;
  const choose = (account: string | null, mode: SettingsSyncMode) => {
    setErr(null);
    setSettingsSync(account, mode).catch((e) => setErr(errorMessage(e)));
  };
  // (A shared mailbox is others' too.)
  const options = createMemo(() => [
    { value: '', label: t('settingsSync.off') },
    ...(accounts() ?? []).filter((a) => a.sharedOf == null).map((a) => ({ value: a.email, label: a.email })),
  ]);
  const problem = () => err() ?? (on() ? (now()?.error ?? null) : null);
  const status = () => {
    const s = now();
    if (problem()) return problem()!;
    if (!s?.account) return '';
    if (s.offer) return s.offer.by ? t('settingsSync.waitingFrom', { computer: s.offer.by }) : t('settingsSync.waiting');
    return s.checked ? t('settingsSync.inStep', { time: timeOfDay(s.checked / 1000) }) : t('settingsSync.checking');
  };
  return (
    <div class="st-stack st-settings-sync">
      <span class="st-muted">{t('settingsSync.about')}</span>
      <label class="st-sync-line">
        <span>{t('settingsSync.keptIn')}</span>
        <Select
          value={now()?.account ?? ''}
          options={options()}
          onChange={(v) => choose(v || null, now()?.mode ?? 'ask')}
          label={t('settingsSync.keptIn')}
          class="st-sync-account"
        />
      </label>
      <label class="st-sync-line">
        <span>{t('settingsSync.whenChanged')}</span>
        <Select
          value={now()?.mode ?? 'ask'}
          options={MODES}
          onChange={(v) => choose(now()?.account ?? null, v)}
          label={t('settingsSync.whenChanged')}
          class="st-sync-mode"
          disabled={!on()}
        />
      </label>
      <span class="st-muted st-field-note st-sync-note">{NOTES[now()?.mode ?? 'ask']}</span>
      {/* (Room kept for the line and its button, so nothing moves when they show.) */}
      <div class="st-sync-status">
        <span class="st-status" classList={{ error: !!problem() }} title={status()}>
          {status()}
        </span>
        <Show when={on() && now()?.offer}>
          <button class="btn secondary" onClick={reviewSettings}>
            {t('settingsSync.review')}
          </button>
        </Show>
      </div>
    </div>
  );
}

/** At the sidebar's foot, while changes from another computer wait. */
export function SettingsSyncRow(props: { compact?: boolean }) {
  return (
    <Show when={settingsStanding()?.offer}>
      {(o) => (
        <button
          class="sf-row sf-update sf-settings"
          title={o().by ? t('settingsSync.waitingFrom', { computer: o().by! }) : t('settingsSync.waiting')}
          aria-label={t('settingsSync.row')}
          onClick={reviewSettings}
        >
          <span class="sf-icon" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2 5h12M11 2l3 3-3 3" />
              <path d="M14 11H2M5 8l-3 3 3 3" />
            </svg>
          </span>
          <Show when={!props.compact}>
            <span class="sf-text">{t('settingsSync.row')}</span>
          </Show>
        </button>
      )}
    </Show>
  );
}

/** What the window's options are called, several under one name. */
const OPTIONS: Record<string, string> = {
  'ui.theme': t('settingsSync.options.theme'),
  'ui.language': t('settingsSync.options.language'),
  'ui.keyPreset': t('settingsSync.options.keys'),
  'ui.keys': t('settingsSync.options.keys'),
  'ui.threaded': t('settingsSync.options.list'),
  'ui.listSort': t('settingsSync.options.list'),
  'ui.conversationScope': t('settingsSync.options.list'),
  'ui.includeTrash': t('settingsSync.options.list'),
  'ui.searchSort': t('settingsSync.options.search'),
  'ui.searchScope': t('settingsSync.options.search'),
  'ui.searchIn': t('settingsSync.options.search'),
  'ui.searchTrash': t('settingsSync.options.search'),
  'ui.favoriteFolders': t('settingsSync.options.favorites'),
  'ui.savedSearches': t('settingsSync.options.favorites'),
  'ui.pinFavorites': t('settingsSync.options.favorites'),
  'ui.showSenderAddress': t('settingsSync.options.senders'),
  'ui.showRecipientAddresses': t('settingsSync.options.senders'),
  'ui.senderPictureLevel': t('settingsSync.options.senders'),
  'ui.senderPictureLast': t('settingsSync.options.senders'),
  'ui.senderPane': t('settingsSync.options.senders'),
  'notify.newMail': t('settingsSync.options.notifications'),
  'notify.whileInUse': t('settingsSync.options.notifications'),
  'notify.details': t('settingsSync.options.notifications'),
  'notify.dockCount': t('settingsSync.options.notifications'),
  'send.undoSeconds': t('settingsSync.options.sending'),
  'send.chatEnter': t('settingsSync.options.sending'),
  'updates.auto': t('settingsSync.options.updates'),
  'ai.model': t('settingsSync.options.ai'),
};

/** The changes waiting, for the user to use or leave. */
export function SettingsSyncDialog() {
  return (
    <Show when={reviewingSettings() && settingsStanding()?.offer != null}>
      <Review onClose={() => setReviewingSettings(false)} />
    </Show>
  );
}

function Review(props: { onClose: () => void }) {
  // As it was opened: a turn meanwhile doesn't change what's being read (an answer to what's
  // been replaced since isn't taken: it's offered anew).
  const [offer, setOffer] = createSignal(settingsStanding()!.offer!);
  const [unticked, setUnticked] = createSignal<string[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const newer = () => settingsStanding()?.offer?.save !== offer().save;
  createEffect(() => {
    // Changed again there: these are shown instead, and answered anew.
    const next = settingsStanding()?.offer;
    if (next && newer() && !busy()) setOffer(next);
  });
  const of = (kind: SettingsChange['kind']) => offer().changes.filter((c) => c.kind === kind);
  const added = () => of('newAccount').filter((c) => !unticked().includes(c.name)).map((c) => c.name);
  const names = (kind: SettingsChange['kind']) =>
    of(kind)
      .map((c) => (c.removed ? t('settingsSync.removed', { name: c.name }) : c.name))
      .join(', ');
  const options = () => [
    ...new Set([
      ...of('option').map((c) => OPTIONS[c.name] ?? t('settingsSync.options.more')),
      ...(of('choice').length ? [t('settingsSync.options.privacy')] : []),
    ]),
  ];
  const lines = () =>
    [
      { title: t('settingsSync.signatures'), text: names('signature') },
      { title: t('settingsSync.tags'), text: names('tag') },
      { title: t('settingsSync.pictureRules'), text: names('pictureRule') },
      { title: t('settingsSync.forgotten'), text: names('forgottenAddress') },
      { title: t('settingsSync.optionsTitle'), text: options().join(', ') },
    ].filter((l) => l.text);
  const answer = async (take: boolean) => {
    setErr(null);
    setBusy(true);
    try {
      if (await answerSettings(offer().save, take, added())) props.onClose();
      else setErr(t('settingsSync.changedAgain'));
    } catch (e) {
      setErr(errorMessage(e));
    }
    setBusy(false);
  };
  const close = () => {
    if (!busy()) props.onClose();
  };
  const from = () => offer().by ?? t('settingsSync.anotherComputer');
  return (
    <Modal label={t('settingsSync.title', { computer: from() })} class="acct-dialog settings-import settings-sync" onClose={close} focusCard>
      <div class="modal-head">
        <h2>{offer().joining ? t('settingsSync.joinTitle', { computer: from() }) : t('settingsSync.title', { computer: from() })}</h2>
        <button class="icon-btn" onClick={close} aria-label={t('common.close')}>
          <CloseIcon />
        </button>
      </div>
      <div class="acct-dialog-body">
        <p class="si-note">
          {offer().joining ? t('settingsSync.joinIntro') : t('settingsSync.intro')} {t('settingsSync.saved', { date: longDate(offer().made / 1000) })}
        </p>
        <Show when={of('newAccount').length}>
          <h3>{t('settingsSync.newAccounts')}</h3>
          <div class="si-accounts">
            <For each={of('newAccount')}>
              {(c) => (
                <Tick
                  on={!unticked().includes(c.name)}
                  onChange={(on) => setUnticked(on ? unticked().filter((x) => x !== c.name) : [...unticked(), c.name])}
                >
                  <strong>{c.name}</strong>
                  <Show when={c.detail}>
                    <span class="si-detail">{c.detail}</span>
                  </Show>
                </Tick>
              )}
            </For>
          </div>
          <p class="si-note">{t('settingsTransfer.preview.signIn')}</p>
        </Show>
        <Show when={of('account').length + of('servers').length + of('sendAs').length}>
          <h3>{t('settingsSync.accounts')}</h3>
          <ul class="sy-list">
            <For each={of('account')}>{(c) => <li>{t('settingsSync.account', { email: c.name })}</li>}</For>
            <For each={of('servers')}>{(c) => <li>{t('settingsSync.servers', { email: c.name, servers: c.detail ?? '' })}</li>}</For>
            <For each={of('sendAs')}>
              {(c) => <li>{c.detail ? t('settingsSync.sendAs', { email: c.name, addresses: c.detail }) : t('settingsSync.sendAsNone', { email: c.name })}</li>}
            </For>
          </ul>
        </Show>
        <For each={lines()}>
          {(l) => (
            <>
              <h3>{l.title}</h3>
              <p class="sy-line">{l.text}</p>
            </>
          )}
        </For>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={() => void answer(false)}>
          {t('settingsSync.keep')}
        </button>
        <button class="btn primary" disabled={busy()} onClick={() => void answer(true)}>
          {t('settingsSync.use')}
        </button>
      </div>
    </Modal>
  );
}
