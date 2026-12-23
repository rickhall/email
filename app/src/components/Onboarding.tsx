import { createEffect, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import { api, type AccountDetails } from '../api';
import { t } from '../locales';
import { accounts, setThreaded, threadedPref } from '../state';
import {
  accountAsked,
  accountQueue,
  ask,
  asking,
  markAnswered,
  onboardingEnabled,
  setAskNewAccounts,
  skip,
  stopAskingNow,
  unanswered,
  type Question,
} from '../lib/onboarding';
import { ownKeys, preset, PRESETS, presetHint, resetKeys, setPreset, type PresetId } from '../lib/shortcuts';
import { Modal, openDialogs } from './Modal';
import { Choice, DefaultMailApp, PictureLevels, StartAtLogin, ThemePicker } from './SettingsControls';
import { Field, MarkField, NicknameField } from './Settings';
import { AccountNotificationsTab } from './AccountNotifications';
import { GoogleContactsField } from './GoogleContacts';

// The setup questions (lib/onboarding.ts): a few choices worth making early, each the same
// control as on its Settings page and applied as it's made, so Next through them all changes
// nothing. Asked a moment after the main window has an account and no other dialog is open
// (adding the first account, the Microsoft offer goes first).

/** How long after the window settles they're asked: its mail shows first. */
const DELAY_MS = 1500;

/** The main window's: asks the questions not answered yet, once nothing else is asking. */
export function OnboardingHost() {
  createEffect(() => {
    // (An account just added is asked about first.)
    if (!onboardingEnabled || asking() || accountQueue().length || !accounts()?.length || openDialogs() > 0) return;
    if (!unanswered().length) return;
    const timer = setTimeout(() => ask(unanswered()), DELAY_MS);
    onCleanup(() => clearTimeout(timer));
  });
  return (
    <Show when={asking()} keyed>
      {(qs) => <OnboardingDialog questions={qs} />}
    </Show>
  );
}

function OnboardingDialog(props: { questions: Question[] }) {
  const [at, setAt] = createSignal(0);
  const question = () => props.questions[at()]!;
  const last = () => at() === props.questions.length - 1;
  const next = () => {
    markAnswered(question());
    if (last()) stopAskingNow();
    else setAt(at() + 1);
  };
  // Skipped (Skip, Esc): the rest aren't asked again either (Settings › General asks them).
  const skipRest = () => {
    skip(props.questions.slice(at()));
    stopAskingNow();
  };
  // Keys changed by hand start over with another preset (as in Settings › Keyboard): said while
  // there are any when the questions open, so the note doesn't come and go.
  const hadOwnKeys = ownKeys();
  const choosePreset = (p: PresetId) => {
    if (p === preset()) return;
    setPreset(p);
    resetKeys();
  };
  return (
    <Modal label={t('onboarding.title')} class="setup-questions" onClose={skipRest} onBackdrop={false} focusCard>
      <div class="modal-head">
        <h2>{t('onboarding.title')}</h2>
        <span class="ob-count">{t('onboarding.count', { n: at() + 1, total: props.questions.length })}</span>
      </div>
      <div class="ob-body">
        <Switch>
          <Match when={question() === 'theme'}>
            <h3 class="ob-title">{t('onboarding.theme.title')}</h3>
            <p class="ob-intro">{t('onboarding.theme.intro')}</p>
            <ThemePicker />
          </Match>
          <Match when={question() === 'keys'}>
            <h3 class="ob-title">{t('onboarding.keys.title')}</h3>
            <p class="ob-intro">{t('onboarding.keys.intro')}</p>
            <div class="st-levels" role="radiogroup" aria-label={t('onboarding.keys.title')}>
              <For each={PRESETS}>
                {(p) => (
                  <label class="st-level">
                    <input type="radio" name="ob-preset" checked={preset() === p.id} onChange={() => choosePreset(p.id)} />
                    <span>
                      {p.name}
                      <span class="st-level-note">
                        {t('onboarding.keys.example', {
                          archive: presetHint(p.id, 'archive'),
                          remove: presetHint(p.id, 'delete'),
                          next: presetHint(p.id, 'next'),
                          prev: presetHint(p.id, 'prev'),
                        })}
                      </span>
                    </span>
                  </label>
                )}
              </For>
            </div>
            <Show when={hadOwnKeys}>
              <p class="ob-note">{t('onboarding.keys.own')}</p>
            </Show>
            <div class="ob-gap" />
            <Choice
              checked={threadedPref()}
              onChange={setThreaded}
              label={t('onboarding.keys.conversations')}
              note={t('onboarding.keys.conversationsNote')}
            />
          </Match>
          <Match when={question() === 'pictures'}>
            <h3 class="ob-title">{t('onboarding.pictures.title')}</h3>
            <p class="ob-intro">{t('onboarding.pictures.intro')}</p>
            <PictureLevels />
          </Match>
          <Match when={question() === 'computer'}>
            <h3 class="ob-title">{t('onboarding.computer.title')}</h3>
            <p class="ob-intro">{t('onboarding.computer.intro')}</p>
            <StartAtLogin />
            <div class="ob-gap" />
            <div class="ob-label">{t('settings.general.defaultApp')}</div>
            <DefaultMailApp />
          </Match>
        </Switch>
      </div>
      <div class="form-actions ob-actions">
        <button class="link-btn ob-skip" onClick={skipRest}>
          {t('onboarding.skip')}
        </button>
        {/* Kept in its place on the first question (hidden), so Next doesn't move. */}
        <button class="btn secondary" classList={{ 'ob-hidden': at() === 0 }} disabled={at() === 0} onClick={() => setAt(at() - 1)}>
          {t('onboarding.back')}
        </button>
        <button class="btn primary" onClick={next}>
          {last() ? t('onboarding.done') : t('onboarding.next')}
        </button>
      </div>
    </Modal>
  );
}

/** The main window's: asks about each account added, one at a time, once no other dialog is
 *  open (the Microsoft offer goes first). Its details are read first, so the dialog opens whole. */
export function AccountSetupHost() {
  const [showing, setShowing] = createSignal<AccountDetails | null>(null);
  createEffect(() => {
    const id = accountQueue()[0];
    if (id == null || showing() || openDialogs() > 0) return;
    let gone = false;
    // A moment, so a dialog opened along with the account (the Microsoft offer) is open first.
    const timer = setTimeout(() => {
      void api.accountDetails().then(
        (all) => {
          if (gone) return;
          const d = all.find((x) => x.id === id);
          if (d && openDialogs() === 0) setShowing(d);
          else if (!d) accountAsked(id);
        },
        () => accountAsked(id),
      );
    }, 400);
    onCleanup(() => {
      gone = true;
      clearTimeout(timer);
    });
  });
  const close = (id: number) => {
    setShowing(null);
    accountAsked(id);
  };
  return (
    <Show when={showing()} keyed>
      {(d) => <AccountSetup d={d} onClose={() => close(d.id)} />}
    </Show>
  );
}

/** An account just added: its nickname and marker, its notifications, and for Gmail its contacts,
 *  each as on its page in Settings › Accounts and saved as it's changed. */
function AccountSetup(props: { d: AccountDetails; onClose: () => void }) {
  const account = () => accounts()?.find((a) => a.id === props.d.id);
  const [msg, setMsg] = createSignal<string | null>(null);
  const never = () => {
    setAskNewAccounts(false);
    props.onClose();
  };
  return (
    <Modal label={t('onboarding.account.label')} class="setup-questions account-setup" onClose={props.onClose} onBackdrop={false} focusCard>
      <div class="modal-head">
        <h2>{t('onboarding.account.title', { email: props.d.email })}</h2>
      </div>
      <div class="ob-body">
        <p class="ob-intro">{t('onboarding.account.intro')}</p>
        <Show when={account()}>
          {(a) => (
            <>
              <h3 class="ob-title">{t('onboarding.account.looks')}</h3>
              <NicknameField account={a()} onError={setMsg} />
              <MarkField account={a()} onError={setMsg} />
              <h3 class="ob-title ob-next">{t('onboarding.account.notifications')}</h3>
              <AccountNotificationsTab d={props.d} onError={setMsg} />
              <Show when={a().provider === 'gmail' || (a().auth === 'microsoft' && a().sharedOf == null)}>
                <h3 class="ob-title ob-next">{t('onboarding.account.contacts')}</h3>
                <Field label={a().auth === 'microsoft' ? t('settings.account.outlookContacts') : t('settings.account.googleContacts')}>
                  <GoogleContactsField account={a()} />
                </Field>
              </Show>
            </>
          )}
        </Show>
      </div>
      {/* Always there (no shift): why a change didn't take. */}
      <p class="st-status error ob-msg" classList={{ 'ob-hidden': !msg() }} aria-live="polite">
        {msg() ?? ''}
      </p>
      <div class="form-actions ob-actions">
        <button class="link-btn ob-skip" onClick={never}>
          {t('onboarding.account.dontAsk')}
        </button>
        <button class="btn primary" onClick={props.onClose}>
          {t('onboarding.done')}
        </button>
      </div>
    </Modal>
  );
}
