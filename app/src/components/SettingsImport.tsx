import { createResource, createSignal, For, Show, type JSX } from 'solid-js';
import { api, errorMessage, type SettingsPreview } from '../api';
import { madeLabel, takeUiSettings } from '../lib/settingsFile';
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
      <span>Email settings</span>
      <span class="dot-sep">·</span>
      <Show when={!offer.loading} fallback={<span class="settings-banner-note">Checking…</span>}>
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
                Import these settings…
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
  const chosen = () => p().accounts.map((a) => a.email).filter(ticked);
  const go = async () => {
    setErr(null);
    setBusy(true);
    try {
      const done = await api.settingsImport(props.messageId, chosen(), settings());
      if (settings()) takeUiSettings(done.ui);
      await reloadAccounts(false);
      props.onClose();
      const n = done.added.length;
      showToast({
        kind: 'ok',
        text: n ? `Settings imported. Sign in to the ${n === 1 ? 'account' : `${n} accounts`} added: the sidebar asks for each.` : 'Settings imported.',
      });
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
    <Modal label="Import settings" class="acct-dialog settings-import" onClose={close} focusCard>
      <div class="modal-head">
        <h2>Import these settings?</h2>
        <button class="icon-btn" onClick={close} aria-label="Close">
          <CloseIcon />
        </button>
      </div>
      <div class="acct-dialog-body">
        <Show when={p().accounts.length}>
          <h3>Accounts</h3>
          <div class="si-accounts">
            <For each={p().accounts}>
              {(a) => (
                <Tick on={ticked(a.email)} onChange={(on) => tick(a.email, on)}>
                  <strong>{a.email}</strong>
                  <span class={`si-tag${a.new ? ' new' : ''}`}>{a.new ? 'New' : 'Overwrite'}</span>
                  <Show when={a.servers}>
                    <span class="si-detail">Servers: {a.servers}</span>
                  </Show>
                  <For each={a.notes}>{(n) => <span class="si-detail">{n}</span>}</For>
                </Tick>
              )}
            </For>
          </div>
          <Show when={p().accounts.some((a) => a.new)}>
            <p class="si-note">A new account asks for its sign-in in the sidebar: passwords aren't in the settings.</p>
          </Show>
        </Show>
        <h3>Settings</h3>
        <div class="si-accounts">
          <Tick on={settings()} onChange={setSettings}>
            Signatures, tags, picture rules, privacy choices and window options
          </Tick>
        </div>
        <Show when={p().ownGoogleClient}>
          <p class="si-note">Your own Google client isn't in the settings: enter it again in Settings before signing in with Google.</p>
        </Show>
        <p class="si-note">Ticked replaces what's here; unticked stays as it is.</p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={close}>
          Cancel
        </button>
        <button class="btn primary" disabled={busy() || (!chosen().length && !settings())} onClick={() => void go()}>
          {busy() ? 'Importing…' : 'Import'}
        </button>
      </div>
    </Modal>
  );
}

/** A line of the preview under its box. */
function Tick(props: { on: boolean; onChange: (on: boolean) => void; children: JSX.Element }) {
  return (
    <label class="si-account">
      <input type="checkbox" checked={props.on} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      <span>{props.children}</span>
    </label>
  );
}
