import { createResource, createSignal, For, Show, type JSX } from 'solid-js';
import { api, errorMessage, type SettingsPreview } from '../api';
import { accountDetailsChanged } from '../lib/accountDetails';
import { reloadIdentities } from '../lib/identities';
import { madeLabel, sendSettingsToMyself, takeUiSettings } from '../lib/settingsFile';
import { reloadSignatures } from '../lib/signatures';
import { t } from '../locales';
import { reloadAccounts } from '../state';
import { CloseIcon } from './Icons';
import { Modal } from './Modal';
import { showToast } from './Toast';

/** The attachment that carries settings (`settings_file::FILE_NAME`). */
export const SETTINGS_ATTACHMENT = 'email-settings.json';

/** Above a message carrying settings (#94): import them, or why they can't be. Shown as soon as
 *  the attachment is known, its text filled in when the core has looked, so nothing moves. */
export function SettingsBanner(props: { messageId: number; class?: string }) {
  const [offer] = createResource(
    () => props.messageId,
    (id) => api.settingsOffer(id).catch((e) => ({ preview: null, refused: errorMessage(e) })),
  );
  const [open, setOpen] = createSignal<SettingsPreview | null>(null);
  return (
    <div class={`remote-banner settings-banner ${props.class ?? ''}`}>
      <span>{t('settingsTransfer.name')}</span>
      <span class="dot-sep">·</span>
      <Show when={!offer.loading} fallback={<span class="settings-banner-note">{t('settingsTransfer.banner.checking')}</span>}>
        <Show
          when={offer()?.preview}
          fallback={
            <span class="settings-banner-note" title={offer()?.refused ?? ''}>
              {offer()?.refused ?? ''}
            </span>
          }
        >
          {(p) => (
            <>
              <span>{madeLabel(p().made)}</span>
              <span class="dot-sep">·</span>
              <button class="link-btn" onClick={() => setOpen(p())}>
                {t('settingsTransfer.banner.import')}
              </button>
            </>
          )}
        </Show>
      </Show>
      <Show when={open()}>{(p) => <ImportDialog messageId={props.messageId} preview={p()} onClose={() => setOpen(null)} />}</Show>
    </div>
  );
}

/** What importing would do: a box for each account, new or to overwrite, and one for the rest of
 *  the settings, all ticked, as the point is to set this install up as the other. Ticked, the
 *  file's replace what's here; unticked, it stays as it is. */
function ImportDialog(props: { messageId: number; preview: SettingsPreview; onClose: () => void }) {
  const p = () => props.preview;
  const [unticked, setUnticked] = createSignal<string[]>([]);
  const ticked = (email: string) => !unticked().includes(email);
  const tick = (email: string, on: boolean) => setUnticked(on ? unticked().filter((x) => x !== email) : [...unticked(), email]);
  const [settings, setSettings] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  // A shared mailbox can't be added without the account it opens through.
  const blocked = (a: SettingsPreview['accounts'][number]) =>
    !!a.opensThrough && p().accounts.some((x) => x.new && x.email === a.opensThrough && !ticked(x.email));
  const chosen = () => p().accounts.filter((a) => ticked(a.email) && !blocked(a)).map((a) => a.email);
  const go = async () => {
    setErr(null);
    setBusy(true);
    try {
      // To sign in to: the new accounts (a shared mailbox opens with its account's sign-in).
      // (Counted now: the dialog's preview is gone once it closes.)
      const signIns = p().accounts.filter((a) => a.new && !a.opensThrough && chosen().includes(a.email)).length;
      const done = await api.settingsImport(props.messageId, chosen(), settings());
      if (settings()) takeUiSettings(done.ui);
      // Here and in the other windows (Settings' too, which stays open hidden when closed).
      await Promise.all([reloadAccounts(), reloadSignatures(), reloadIdentities()]);
      accountDetailsChanged();
      props.onClose();
      showToast({ kind: 'ok', text: t('settingsTransfer.preview.done', { count: Math.min(signIns, done.added.length) }) });
      // The window's options are read as it starts: start it again with them.
      if (settings()) setTimeout(() => location.reload(), 1200);
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  const close = () => {
    if (!busy()) props.onClose();
  };
  return (
    <Modal label={t('settingsTransfer.preview.label')} class="acct-dialog settings-import" onClose={close} focusCard>
      <div class="modal-head">
        <h2>{t('settingsTransfer.preview.title')}</h2>
        <button class="icon-btn" onClick={close} aria-label={t('common.close')}>
          <CloseIcon />
        </button>
      </div>
      <div class="acct-dialog-body">
        <Show when={p().accounts.length}>
          <h3>{t('settingsTransfer.preview.accounts')}</h3>
          <div class="si-accounts">
            <For each={p().accounts}>
              {(a) => (
                <Tick on={ticked(a.email) && !blocked(a)} disabled={blocked(a)} onChange={(on) => tick(a.email, on)}>
                  <strong>{a.email}</strong>
                  <span class={`si-tag${a.new ? ' new' : ''}`}>{a.new ? t('settingsTransfer.preview.new') : t('settingsTransfer.preview.overwrite')}</span>
                  <Show when={a.servers}>
                    <span class="si-detail">{t('settingsTransfer.preview.servers', { servers: a.servers ?? '' })}</span>
                  </Show>
                  <Show when={a.opensThrough}>
                    {(through) => <span class="si-detail">{t('settingsTransfer.preview.opensThrough', { account: through() })}</span>}
                  </Show>
                  <For each={a.notes}>{(n) => <span class="si-detail">{n}</span>}</For>
                  <Show when={a.contacts}>
                    <span class="si-detail">
                      {a.contacts === 'outlook' ? t('settingsTransfer.preview.outlookContacts') : t('settingsTransfer.preview.googleContacts')}
                    </span>
                  </Show>
                </Tick>
              )}
            </For>
          </div>
          <Show when={p().accounts.some((a) => a.new)}>
            <p class="si-note">{t('settingsTransfer.preview.signIn')}</p>
          </Show>
        </Show>
        <h3>{t('settingsTransfer.preview.settings')}</h3>
        <div class="si-accounts">
          <Tick on={settings()} onChange={setSettings}>
            {t('settingsTransfer.preview.settingsBox')}
          </Tick>
        </div>
        <Show when={p().ownGoogleClient}>
          <p class="si-note">{t('settingsTransfer.preview.googleClient')}</p>
        </Show>
        <p class="si-note">{t('settingsTransfer.preview.ticked')}</p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={close}>
          {t('common.cancel')}
        </button>
        <button class="btn primary" disabled={busy() || (!chosen().length && !settings())} onClick={() => void go()}>
          {busy() ? t('settingsTransfer.preview.importing') : t('settingsTransfer.preview.import')}
        </button>
      </div>
    </Modal>
  );
}

/** A line of the preview under its box. */
export function Tick(props: { on: boolean; disabled?: boolean; onChange: (on: boolean) => void; children: JSX.Element }) {
  return (
    <label class="si-account" classList={{ disabled: !!props.disabled }}>
      <input type="checkbox" checked={props.on} disabled={props.disabled} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      <span>{props.children}</span>
    </label>
  );
}

/** Settings › General › Another computer: send the settings to yourself. */
export function SendSettings() {
  const [msg, setMsg] = createSignal<string | null>(null);
  const send = async () => {
    setMsg(null);
    setMsg(await sendSettingsToMyself());
  };
  return (
    <div class="st-stack">
      <span class="st-muted">{t('settingsTransfer.send.about')}</span>
      <button class="btn secondary st-send-settings" onClick={() => void send()}>
        {t('settingsTransfer.send.button')}
      </button>
      {/* (Room kept for the line, so nothing moves when it shows.) */}
      <span class="st-status error st-send-settings-error">{msg() ?? ''}</span>
    </div>
  );
}
