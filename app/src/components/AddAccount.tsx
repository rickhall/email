import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { api, errorMessage, type Account, type Provider } from '../api';
import { AlertIcon, ChevronIcon, CloseIcon, MailIcon } from './Icons';
import { DRAG } from '../lib/platform';
import { googleReady, reloadGoogleStatus } from '../lib/googleContacts';
import { GoogleClientForm } from './GoogleContacts';
import { Modal } from './Modal';
import { APP_PASSWORDS } from './PasswordPrompt';
import { parts, t } from '../locales';

function isGmail(email: string) {
  const d = email.split('@')[1]?.trim().toLowerCase() ?? '';
  return d === 'gmail.com' || d === 'googlemail.com';
}

export function AddAccountForm(props: { onAdded: (a: Account) => void; onCancel?: () => void; autofocus?: boolean }) {
  const [email, setEmail] = createSignal('');
  const [password, setPassword] = createSignal('');
  const [displayName, setDisplayName] = createSignal('');
  const [host, setHost] = createSignal('');
  const [port, setPort] = createSignal('');
  const [smtpHost, setSmtpHost] = createSignal('');
  const [smtpPort, setSmtpPort] = createSignal('');
  const [advanced, setAdvanced] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  /** Whose service the address is on (asked a moment after typing stops). */
  const [provider, setProvider] = createSignal<Provider | null>(null);
  let detectTimer: ReturnType<typeof setTimeout> | undefined;
  let detectSeq = 0;
  onCleanup(() => clearTimeout(detectTimer));
  const onEmail = (v: string) => {
    setEmail(v);
    clearTimeout(detectTimer);
    const seq = ++detectSeq;
    const addr = v.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(addr)) {
      setProvider(null);
      return;
    }
    detectTimer = setTimeout(() => {
      api.detectProvider(addr).then(
        (p) => {
          if (seq !== detectSeq) return;
          // Detection lands after a pause, often once Tab has moved on to the password field:
          // if that field gives way to the Microsoft note, the cursor goes on to the next field.
          const inPassword = passwordEl != null && document.activeElement === passwordEl;
          setProvider(p);
          if (inPassword && browser()) displayNameEl.focus();
        },
        () => {},
      );
    }, 400);
  };
  let passwordEl: HTMLInputElement | undefined;
  let displayNameEl!: HTMLInputElement;
  /** Microsoft accounts sign in on Microsoft's page (unless a server is set by hand): found by
   *  the address's DNS, or chosen on the form when that misses (`viaMicrosoft`). */
  const [viaMicrosoft, setViaMicrosoft] = createSignal<boolean | null>(null);
  const microsoft = () => (viaMicrosoft() ?? provider() === 'outlook') && !host().trim();
  /** Gmail and Google Workspace (by its MX records) can sign in on Google's page instead of with
   *  an app password: with the app's own Google client (release builds), else the user's, so
   *  in a build without the app's that's the way only once the user has one, unless they ask. */
  const gmail = () => (provider() === 'gmail' || isGmail(email())) && !host().trim();
  const [viaGoogle, setViaGoogle] = createSignal<boolean | null>(null);
  const hasClient = () => googleReady();
  const google = () => gmail() && (viaGoogle() ?? hasClient());
  /** signing in in the browser */
  const browser = () => microsoft() || google();
  onMount(() => void reloadGoogleStatus(false));

  const asPort = (v: string) => {
    const p = v.trim();
    if (!p) return null;
    const n = Number(p);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : NaN;
  };
  const portNum = () => asPort(port());
  const smtpPortNum = () => asPort(smtpPort());
  const canSubmit = () =>
    !busy() &&
    email().includes('@') &&
    (microsoft() || (google() ? hasClient() : password().length > 0)) &&
    !Number.isNaN(portNum()) &&
    !Number.isNaN(smtpPortNum());

  async function submit(e: Event) {
    e.preventDefault();
    if (!canSubmit()) return;
    setBusy(true);
    setError(null);
    try {
      if (microsoft()) {
        props.onAdded(await api.addMicrosoftAccount(email().trim(), displayName().trim() || null));
        return;
      }
      if (google()) {
        props.onAdded(await api.addGoogleAccount(email().trim(), displayName().trim() || null));
        return;
      }
      const acc = await api.addAccount({
        email: email().trim(),
        password: password(),
        displayName: displayName().trim() || null,
        imapHost: host().trim() || null,
        imapPort: portNum(),
        smtpHost: smtpHost().trim() || null,
        smtpPort: smtpPortNum(),
      });
      props.onAdded(acc);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form class="form" onSubmit={submit} novalidate>
      <label class="field">
        <span class="field-label">{t('addAccount.email')}</span>
        <input
          type="email"
          autocomplete="username"
          placeholder={t('addAccount.emailPlaceholder')}
          value={email()}
          onInput={(e) => onEmail(e.currentTarget.value)}
          ref={(el) => props.autofocus && queueMicrotask(() => el.focus())}
          required
        />
      </label>
      {/* Microsoft, Google: the same slot says where the sign-in happens */}
      <Show
        when={!browser()}
        fallback={
          <div class="field">
            <span class="field-label">{t('addAccount.signIn')}</span>
            <Show
              when={google()}
              fallback={
                <>
                  <div class="field-note">{t('addAccount.onMicrosoftPage')}</div>
                  <Show when={viaMicrosoft()}>
                    <span class="field-help">
                      <button type="button" class="link-btn" onClick={() => setViaMicrosoft(false)}>
                        {t('addAccount.usePassword')}
                      </button>
                    </span>
                  </Show>
                </>
              }
            >
              <div class="field-note">{t('addAccount.onGooglePage')}</div>
              <span class="field-help">
                <button type="button" class="link-btn" onClick={() => setViaGoogle(false)}>
                  {t('addAccount.useAppPassword')}
                </button>
              </span>
              <Show when={!hasClient()}>
                <GoogleClientForm onDone={() => undefined} />
              </Show>
            </Show>
          </div>
        }
      >
        <label class="field">
          <span class="field-label">{t('addAccount.password')}</span>
          <input
            ref={passwordEl}
            type="password"
            autocomplete="current-password"
            placeholder={gmail() ? t('addAccount.appPassword') : t('addAccount.password')}
            value={password()}
            onInput={(e) => setPassword(e.currentTarget.value)}
            required
          />
          <Show when={gmail()}>
            <span class="field-help">
              {parts('addAccount.gmailHelp', {
                link: (
                  <a href={APP_PASSWORDS} target="_blank" rel="noopener noreferrer">
                    {APP_PASSWORDS.replace('https://', '')}
                  </a>
                ),
                google: (
                  <button type="button" class="link-btn" onClick={() => setViaGoogle(true)}>
                    {t('addAccount.signInWithGoogle')}
                  </button>
                ),
              })}
            </span>
          </Show>
          {/* Always there (not once detection misses), so nothing appears under the cursor. */}
          <Show when={!gmail()}>
            <span class="field-help">
              {parts('addAccount.outlook', {
                microsoft: (
                  <button type="button" class="link-btn" onClick={() => setViaMicrosoft(true)}>
                    {t('addAccount.signInWithMicrosoft')}
                  </button>
                ),
              })}
            </span>
          </Show>
        </label>
      </Show>
      <label class="field">
        <span class="field-label">
          {t('addAccount.yourName')} <span class="optional">{t('addAccount.optional')}</span>
        </span>
        <input
          ref={displayNameEl}
          type="text"
          autocomplete="name"
          placeholder={t('addAccount.namePlaceholder')}
          value={displayName()}
          onInput={(e) => setDisplayName(e.currentTarget.value)}
        />
        <div class="field-hint">{t('addAccount.nameHint')}</div>
      </label>

      <button type="button" class="advanced-toggle" onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced()}>
        <span class="disclosure" classList={{ open: advanced() }}>
          <ChevronIcon size={12} />
        </span>
        {t('addAccount.advanced')}
      </button>
      <Show when={advanced()}>
        <div class="field-row">
          <label class="field grow">
            <span class="field-label">{t('addAccount.imapHost')}</span>
            <input
              type="text"
              placeholder={t('addAccount.imapPlaceholder')}
              autocapitalize="off"
              spellcheck={false}
              value={host()}
              onInput={(e) => setHost(e.currentTarget.value)}
            />
          </label>
          <label class="field port">
            <span class="field-label">{t('addAccount.port')}</span>
            <input
              type="text"
              inputmode="numeric"
              placeholder="993"
              value={port()}
              classList={{ invalid: Number.isNaN(portNum()) }}
              onInput={(e) => setPort(e.currentTarget.value)}
            />
          </label>
        </div>
        <div class="field-row">
          <label class="field grow">
            <span class="field-label">{t('addAccount.smtpHost')}</span>
            <input
              type="text"
              placeholder={t('addAccount.smtpPlaceholder')}
              autocapitalize="off"
              spellcheck={false}
              value={smtpHost()}
              onInput={(e) => setSmtpHost(e.currentTarget.value)}
            />
          </label>
          <label class="field port">
            <span class="field-label">{t('addAccount.port')}</span>
            <input
              type="text"
              inputmode="numeric"
              placeholder="465"
              value={smtpPort()}
              classList={{ invalid: Number.isNaN(smtpPortNum()) }}
              onInput={(e) => setSmtpPort(e.currentTarget.value)}
            />
          </label>
        </div>
        <div class="field-hint">{t('addAccount.ports')}</div>
      </Show>

      <Show when={error()}>
        <div class="form-error" role="alert">
          <AlertIcon size={14} />
          <span>{error()}</span>
        </div>
      </Show>

      <div class="form-actions">
        {/* while the browser sign-in is open, Cancel stops waiting for it */}
        <Show when={props.onCancel || (busy() && browser())}>
          <button
            type="button"
            class="btn secondary"
            onClick={() => (busy() && browser() ? void api.cancelSignIn() : props.onCancel?.())}
            disabled={busy() && !browser()}
          >
            {t('common.cancel')}
          </button>
        </Show>
        <button type="submit" class="btn primary" disabled={!canSubmit()}>
          <Show when={busy()} fallback={microsoft() ? t('addAccount.continueMicrosoft') : google() ? t('addAccount.continueGoogle') : t('addAccount.add')}>
            <span class="spinner small on-accent" /> {browser() ? t('addAccount.finishInBrowser') : t('addAccount.connecting')}
          </Show>
        </button>
      </div>
    </form>
  );
}

export function Onboarding(props: { onAdded: (a: Account) => void }) {
  return (
    <div class="onboarding" data-tauri-drag-region={DRAG}>
      <div class="card">
        <div class="card-hero">
          <div class="hero-icon">
            <MailIcon size={28} />
          </div>
          <h1>{t('addAccount.welcome')}</h1>
          <p>{t('addAccount.welcomeText')}</p>
        </div>
        <AddAccountForm onAdded={props.onAdded} autofocus />
      </div>
    </div>
  );
}

export function AddAccountModal(props: { onAdded: (a: Account) => void; onClose: () => void }) {
  return (
    <Modal label={t('addAccount.label')} onClose={props.onClose}>
      <div class="modal-head">
        <h2>{t('addAccount.title')}</h2>
        <button class="icon-btn" onClick={props.onClose} aria-label={t('common.close')}>
          <CloseIcon />
        </button>
      </div>
      <AddAccountForm onAdded={props.onAdded} onCancel={props.onClose} autofocus />
    </Modal>
  );
}
