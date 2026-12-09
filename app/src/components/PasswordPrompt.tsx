import { createSignal, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { parts, t } from '../locales';
import { AlertIcon, CloseIcon, LockIcon } from './Icons';
import { Modal } from './Modal';

/**
 * Re-enter the password for an account whose saved password the server rejected
 * (sync phase `auth`). Opened from the sidebar status footer's "Fix…" link — never unprompted.
 * Saving verifies with the server, stores it in the keychain and restarts sync.
 */
export function PasswordDialog(props: { account: Account; onClose: () => void }) {
  return (
    <Show
      when={props.account.auth !== 'password'}
      fallback={<PasswordForm account={props.account} onClose={props.onClose} />}
    >
      <SignInAgain account={props.account} onClose={props.onClose} />
    </Show>
  );
}

/**
 * A Microsoft or Google account whose sign-in expired or was revoked: sign in again in the
 * browser (the address is filled in there). Cancel stops waiting for the browser.
 */
function SignInAgain(props: { account: Account; onClose: () => void }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      await (props.account.auth === 'google' ? api.googleSignIn(props.account.id) : api.microsoftSignInAgain(props.account.id));
      props.onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const close = () => (busy() ? void api.cancelSignIn() : props.onClose());
  const who = () => (props.account.auth === 'google' ? 'Google' : 'Microsoft');

  return (
    <Modal label={t('passwordPrompt.signInNeeded')} class="pw-dialog" onClose={close} onBackdrop={() => !busy() && props.onClose()}>
      <div class="modal-head">
        <h2 class="pw-dialog-title">
          <LockIcon size={15} />
          {t('passwordPrompt.signInNeeded')}
        </h2>
        <button class="icon-btn" onClick={close} aria-label={t('common.close')}>
          <CloseIcon />
        </button>
      </div>
      <p class="pw-dialog-text">{parts('passwordPrompt.signInAgain', { provider: who(), email: <strong>{props.account.email}</strong> })}</p>
      <Show when={error()}>
        <div class="form-error" role="alert">
          <AlertIcon size={14} />
          <span>{error()}</span>
        </div>
      </Show>
      <div class="form-actions">
        <button type="button" class="btn secondary" onClick={close}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          class="btn primary"
          onClick={() => void signIn()}
          disabled={busy()}
          ref={(el) => queueMicrotask(() => el.focus())}
        >
          <Show when={busy()} fallback={t('passwordPrompt.signInWith', { provider: who() })}>
            <span class="spinner small on-accent" /> {t('passwordPrompt.finishInBrowser')}
          </Show>
        </button>
      </div>
    </Modal>
  );
}

/** Where a Google account's app passwords are made. */
export const APP_PASSWORDS = 'https://myaccount.google.com/apppasswords';

function PasswordForm(props: { account: Account; onClose: () => void }) {
  const [password, setPassword] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function submit(e: Event) {
    e.preventDefault();
    if (busy() || !password()) return;
    setBusy(true);
    setError(null);
    try {
      await api.updatePassword(props.account.id, password());
      props.onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal label={t('passwordPrompt.passwordNeeded')} class="pw-dialog" onClose={() => !busy() && props.onClose()}>
      <div class="modal-head">
        <h2 class="pw-dialog-title">
          <LockIcon size={15} />
          {t('passwordPrompt.passwordNeeded')}
        </h2>
        <button class="icon-btn" onClick={() => props.onClose()} aria-label={t('common.close')} disabled={busy()}>
          <CloseIcon />
        </button>
      </div>
      <p class="pw-dialog-text">{parts('passwordPrompt.rejected', { email: <strong>{props.account.email}</strong> })}</p>
      <form class="form" onSubmit={submit} novalidate>
        <label class="field">
          <span class="field-label">{props.account.provider === 'gmail' ? t('passwordPrompt.newAppPassword') : t('passwordPrompt.newPassword')}</span>
          <input
            type="password"
            autocomplete="current-password"
            value={password()}
            onInput={(e) => setPassword(e.currentTarget.value)}
            disabled={busy()}
            ref={(el) => queueMicrotask(() => el.focus())}
          />
          <Show when={props.account.provider === 'gmail'}>
            <span class="field-help">
              {parts('passwordPrompt.createAt', {
                link: (
                  <a href={APP_PASSWORDS} target="_blank" rel="noopener noreferrer">
                    {APP_PASSWORDS.replace('https://', '')}
                  </a>
                ),
              })}
            </span>
          </Show>
        </label>
        <Show when={error()}>
          <div class="form-error" role="alert">
            <AlertIcon size={14} />
            <span>{error()}</span>
          </div>
        </Show>
        <div class="form-actions">
          <button type="button" class="btn secondary" onClick={() => props.onClose()} disabled={busy()}>
            {t('common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={busy() || !password()}>
            <Show when={busy()} fallback={t('passwordPrompt.save')}>
              <span class="spinner small on-accent" /> {t('passwordPrompt.checking')}
            </Show>
          </button>
        </div>
      </form>
    </Modal>
  );
}
