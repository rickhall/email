import { createResource, createSignal, For, Show } from 'solid-js';
import { api, errorMessage, type SettingsPreview } from '../api';
import { currentUiSettings, madeLabel, takeUiSettings, uiChangeNames } from '../lib/settingsFile';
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
    (id) => api.settingsOffer(id, currentUiSettings()).catch((e) => ({ preview: null, refused: errorMessage(e) })),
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

/** What importing would do, and the two choices where something here differs. */
function ImportDialog(props: { messageId: number; preview: SettingsPreview; onClose: () => void }) {
  const p = () => props.preview;
  const [keepAccounts, setKeepAccounts] = createSignal(true);
  const [keepApp, setKeepApp] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const appDiffers = () => p().appChanges.length > 0 || p().uiChanges.length > 0;
  const nothing = () => !p().add.length && !p().changes.length && !appDiffers() && !p().additions.length;
  const go = async () => {
    setErr(null);
    setBusy(true);
    try {
      const done = await api.settingsImport(props.messageId, keepAccounts(), keepApp(), currentUiSettings());
      takeUiSettings(done.ui);
      await reloadAccounts(false);
      props.onClose();
      const n = done.added.length;
      showToast({
        kind: 'ok',
        text: n ? `Settings imported. Sign in to the ${n === 1 ? 'account' : `${n} accounts`} added: the sidebar asks for each.` : 'Settings imported.',
      });
      // The window's options are read as it starts: start it again with them.
      if (Object.keys(done.ui).length) setTimeout(() => location.reload(), 1200);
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
        <Show when={nothing()}>
          <p>They're the same as here: nothing to import.</p>
        </Show>
        <Show when={p().add.length}>
          <h3>Accounts to add</h3>
          <ul class="si-list">
            <For each={p().add}>
              {(a) => (
                <li>
                  <strong>{a.email}</strong> · {a.signIn}
                  <Show when={a.servers}>
                    <div class="si-servers">Servers: {a.servers}</div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <p class="si-note">Each asks for its sign-in in the sidebar: passwords aren't in the settings.</p>
        </Show>
        <Show when={p().changes.length}>
          <h3>Accounts already here</h3>
          <ul class="si-list">
            <For each={p().changes}>
              {(c) => (
                <li>
                  <strong>{c.email}</strong>
                  <For each={c.changes}>{(x) => <div class="si-change">{x.what}: {x.here} → {x.file}</div>}</For>
                </li>
              )}
            </For>
          </ul>
          <Choice name="si-accounts" keep={keepAccounts()} onChange={setKeepAccounts} />
        </Show>
        <Show when={appDiffers()}>
          <h3>Settings that differ</h3>
          <ul class="si-list">
            <For each={p().appChanges}>{(x) => <li>{x.what}: {x.here} → {x.file}</li>}</For>
            <For each={uiChangeNames(p().uiChanges)}>{(name) => <li>{name}</li>}</For>
          </ul>
          <Choice name="si-app" keep={keepApp()} onChange={setKeepApp} />
        </Show>
        <Show when={p().additions.length}>
          <h3>Added</h3>
          <ul class="si-list">
            <For each={p().additions}>{(a) => <li>{a}</li>}</For>
          </ul>
        </Show>
        <Show when={p().ownGoogleClient}>
          <p class="si-note">Your own Google client isn't in the settings: enter it again in Settings before signing in with Google.</p>
        </Show>
        <p class="si-note">Nothing here is removed, and no sign-in changes.</p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={close}>
          Cancel
        </button>
        <button class="btn primary" disabled={busy() || nothing()} onClick={() => void go()}>
          {busy() ? 'Importing…' : 'Import'}
        </button>
      </div>
    </Modal>
  );
}

function Choice(props: { name: string; keep: boolean; onChange: (keep: boolean) => void }) {
  return (
    <div class="si-choice" role="radiogroup">
      <label>
        <input type="radio" name={props.name} checked={props.keep} onChange={() => props.onChange(true)} />
        Keep what's here
      </label>
      <label>
        <input type="radio" name={props.name} checked={!props.keep} onChange={() => props.onChange(false)} />
        Use these
      </label>
    </div>
  );
}
