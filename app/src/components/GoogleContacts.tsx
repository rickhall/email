import { intlLocale, parts, t } from '../locales';
import { createSignal, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { reloadCards } from '../lib/addressBook';
import { googleLink, googleReady, googleStatus, reloadGoogleStatus, syncGoogle } from '../lib/googleContacts';
import { confirmDialog } from './Actions';

// Settings › Accounts › Google Contacts or Outlook contacts: connect a Gmail (or Workspace) or
// Microsoft account's contacts to the address book. Google's needs an OAuth client of the user's own the first time (docs/GOOGLE.md), the
// same one that signs in to Gmail (`GoogleClientForm`, also in the add-account form).

const ago = (when: number) => {
  const s = Math.max(0, Date.now() / 1000 - when);
  if (s < 60) return t('googleContacts.ago.justNow');
  if (s < 3600) return t('googleContacts.ago.minutes', { n: Math.round(s / 60) });
  if (s < 86400) return t('googleContacts.ago.hours', { n: Math.round(s / 3600) });
  return new Date(when * 1000).toLocaleDateString(intlLocale);
};

/** The user's own Google OAuth client, asked for the first time it's needed. Not a <form>: it
 *  also sits inside the add-account form (Enter in a field saves it). */
export function GoogleClientForm(props: { onDone: () => void; onCancel?: () => void }) {
  const [id, setId] = createSignal('');
  const [secret, setSecret] = createSignal('');
  const [msg, setMsg] = createSignal<string | null>(null);
  const save = async (e: Event) => {
    e.preventDefault();
    if (!id().trim()) return;
    try {
      await api.setGoogleClient(id().trim(), secret().trim());
      await reloadGoogleStatus();
      props.onDone();
    } catch (err) {
      setMsg(errorMessage(err));
    }
  };
  return (
    <div class="gc-client" onKeyDown={(e) => e.key === 'Enter' && e.target instanceof HTMLInputElement && void save(e)}>
      <p class="st-muted">
        {parts('googleContacts.client.about', { kind: <b>{t('googleContacts.client.desktopApp')}</b> })}{' '}
        <a href="https://github.com/rickhall/email/blob/main/docs/GOOGLE.md" target="_blank" rel="noreferrer">
          {t('googleContacts.client.howTo')}
        </a>
      </p>
      <input class="st-input" type="text" placeholder={t('googleContacts.client.idPlaceholder')} aria-label={t('googleContacts.client.idLabel')} spellcheck={false} value={id()} onInput={(e) => setId(e.currentTarget.value)} />
      <input class="st-input" type="password" placeholder={t('googleContacts.client.secretPlaceholder')} aria-label={t('googleContacts.client.secretLabel')} autocomplete="off" value={secret()} onInput={(e) => setSecret(e.currentTarget.value)} />
      <span class="gc-actions">
        <button class="btn primary" type="button" onClick={(e) => void save(e)} disabled={!id().trim()}>
          {t('googleContacts.client.save')}
        </button>
        <Show when={props.onCancel}>
          <button class="btn secondary" type="button" onClick={() => props.onCancel?.()}>
            {t('common.cancel')}
          </button>
        </Show>
      </span>
      <Show when={msg()}>
        <span class="st-status error">{msg()}</span>
      </Show>
    </div>
  );
}

/** The account card's Google Contacts row (Gmail accounts), or Outlook contacts (Microsoft's). */
export function GoogleContactsField(props: { account: Account }) {
  const [busy, setBusy] = createSignal<string | null>(null);
  const [msg, setMsg] = createSignal<string | null>(null);
  const [askClient, setAskClient] = createSignal(false);
  if (!googleStatus()) void reloadGoogleStatus(false);
  const link = () => googleLink(props.account.id);
  const outlook = () => props.account.auth === 'microsoft';

  async function connect() {
    if (!outlook() && !googleReady()) {
      setAskClient(true);
      return;
    }
    setBusy(t('googleContacts.waiting'));
    setMsg(null);
    try {
      const email = outlook() ? await api.outlookContactsConnect(props.account.id).then(() => props.account.email) : await api.googleConnect(props.account.id);
      await reloadCards();
      await reloadGoogleStatus();
      if (email.toLowerCase() !== props.account.email.toLowerCase()) setMsg(t('googleContacts.connectedAs', { email, account: props.account.email }));
    } catch (err) {
      setMsg(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  async function disconnect() {
    const l = link();
    if (!l) return;
    const ok = await confirmDialog(
      t(outlook() ? 'googleContacts.disconnectOutlook' : 'googleContacts.disconnectConfirm', { email: l.googleEmail, count: l.count }),
      t('googleContacts.disconnect'),
    );
    if (!ok) return;
    await api.googleDisconnect(props.account.id).catch((e) => setMsg(errorMessage(e)));
    await reloadCards();
    await reloadGoogleStatus();
  }
  async function syncNow() {
    setBusy(t('googleContacts.syncing'));
    setMsg(null);
    await syncGoogle(props.account.id);
    setBusy(null);
  }

  return (
    <div class="gc">
      <Show
        when={link()}
        fallback={
          <Show
            when={!askClient()}
            fallback={
              <GoogleClientForm
                onDone={() => {
                  setAskClient(false);
                  void connect();
                }}
                onCancel={() => setAskClient(false)}
              />
            }
          >
            <span class="gc-line">
              <span class="st-muted">{t('googleContacts.notConnected')}</span>
              <button class="link-btn st-field-action" disabled={!!busy()} onClick={() => void connect()}>
                {t('googleContacts.connect')}
              </button>
            </span>
          </Show>
        }
      >
        {(l) => (
          <span class="gc-linked">
            <span class="gc-line">
            <span class="st-oneline">
              {t('googleContacts.contacts', { count: l().count })}
              <Show when={l().googleEmail.toLowerCase() !== props.account.email.toLowerCase()}>
                {' '}
                {t('googleContacts.ofEmail', { email: l().googleEmail })}
              </Show>
              <Show when={l().synced && !l().error}>
                <span class="st-muted"> {t('googleContacts.synced', { when: ago(l().synced!) })}</span>
              </Show>
            </span>
            <span class="gc-actions st-field-action">
              <Show
                when={/connect again/i.test(l().error ?? '')}
                fallback={
                  <button class="link-btn" disabled={!!busy()} onClick={() => void syncNow()}>
                    {t('googleContacts.syncNow')}
                  </button>
                }
              >
                <button class="link-btn" disabled={!!busy()} onClick={() => void connect()}>
                  {t('googleContacts.connectAgain')}
                </button>
              </Show>
              <button class="link-btn" disabled={!!busy()} onClick={() => void disconnect()}>
                {t('googleContacts.disconnect')}
              </button>
            </span>
            </span>
            <Show when={l().error}>
              <span class="st-status error gc-error">{l().error}</span>
            </Show>
          </span>
        )}
      </Show>
      <Show when={busy()}>
        <span class="st-muted gc-busy">
          {busy()}
          <Show when={busy() === t('googleContacts.waiting')}>
            {' '}
            <button class="link-btn" onClick={() => void api.cancelSignIn()}>
              {t('common.cancel')}
            </button>
            <Show when={outlook()}>
              <br />
              {t('googleContacts.outlookApproval')}
            </Show>
          </Show>
        </span>
      </Show>
      <Show when={msg()}>
        <span class="st-status error">{msg()}</span>
      </Show>
    </div>
  );
}

/** The user's own Google client, to forget it (Settings › Accounts, under the accounts). */
export function GoogleClientNote() {
  if (!googleStatus()) void reloadGoogleStatus(false);
  const forget = async () => {
    if (
      !(await confirmDialog(
        googleStatus()?.builtIn ? t('googleContacts.forgetConfirm.builtIn') : t('googleContacts.forgetConfirm.own'),
        t('googleContacts.forget'),
      ))
    )
      return;
    await api.setGoogleClient(null, null);
    await reloadGoogleStatus();
  };
  return (
    <Show when={googleStatus()?.clientId}>
      {(id) => (
        <p class="st-muted gc-client-note">
          {googleStatus()?.builtIn
            ? t('googleContacts.note.usesInstead', { id: id().split('-')[0] ?? '' })
            : t('googleContacts.note.uses', { id: id().split('-')[0] ?? '' })}{' '}
          <button class="link-btn" onClick={() => void forget()}>
            {t('googleContacts.note.forgetIt')}
          </button>
        </p>
      )}
    </Show>
  );
}
