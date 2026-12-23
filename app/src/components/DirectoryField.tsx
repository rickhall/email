import { createSignal, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { directories } from '../lib/directory';
import { reloadGoogleStatus } from '../lib/googleContacts';
import { t } from '../locales';

/** Settings › Accounts › Services › Company directory: a work account's coworkers, searched
 *  (lib/directory). A sign-in of its own, so refusing it leaves the mail as it is. */
export function DirectoryField(props: { account: Account }) {
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal<string | null>(null);
  const on = () => directories().includes(props.account.id);
  const change = async (go: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await go();
    } catch (err) {
      setMsg(errorMessage(err));
    }
    await reloadGoogleStatus();
    setBusy(false);
  };
  return (
    <div class="gc-directory">
      <span class="gc-line">
        <span class={on() ? 'st-oneline' : 'st-muted'}>{t(on() ? 'directory.on' : 'directory.off')}</span>
        <button class="link-btn st-field-action" disabled={busy()} onClick={() => void change(() => (on() ? api.directoryDisconnect(props.account.id) : api.directoryConnect(props.account.id)))}>
          {t(on() ? 'directory.turnOff' : 'directory.turnOn')}
        </button>
      </span>
      <Show
        when={busy() && !on()}
        fallback={
          <Show when={msg()} fallback={<Show when={!on()}><span class="st-muted">{t('directory.about')}</span></Show>}>
            <span class="st-status error gc-error">{msg()}</span>
          </Show>
        }
      >
        <span class="st-muted gc-busy">
          {t('googleContacts.waiting')}{' '}
          <button class="link-btn" onClick={() => void api.cancelSignIn()}>
            {t('common.cancel')}
          </button>
          <br />
          {t('googleContacts.outlookApproval')}
        </span>
      </Show>
    </div>
  );
}
