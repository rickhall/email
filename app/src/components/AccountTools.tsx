import { t, parts } from '../locales';
import { createResource, createSignal, Show, type JSX } from 'solid-js';
import { api, errorMessage } from '../api';
import { cancelExport, exportNow, startExport } from '../lib/exports';
import { fmtSize } from '../lib/format';
import { pickFolder } from '../lib/windows';
import { accounts, onAccountRemoved, accountName, foldersByAccount } from '../state';
import { CloseIcon } from './Icons';
import { showToast } from './Toast';
import { Modal } from './Modal';
import { offerCompact } from './Compact';

// Settings › Accounts: exporting an account's mail, and removing an account from this computer.

type Acct = { id: number; email: string };

/** The shared mailboxes opened through an account (they go when it does). */
const sharedThrough = (id: number) => (accounts() ?? []).filter((a) => a.sharedOf === id);
/** A shared mailbox (opened through another account's sign-in). */
const isShared = (id: number) => (accounts() ?? []).find((a) => a.id === id)?.sharedOf != null;

function Dialog(props: { title: string; onClose: () => void; children: JSX.Element }) {
  return (
    <Modal label={props.title} class="acct-dialog" onClose={props.onClose} focusCard>
      <div class="modal-head">
        <h2>{props.title}</h2>
        <button class="icon-btn" onClick={props.onClose} aria-label={t('common.close')}>
          <CloseIcon />
        </button>
      </div>
      {props.children}
    </Modal>
  );
}

/** Taking a shared mailbox out of the account list: its mail here goes, the server is untouched. */
export function StopSharedDialog(props: { account: Acct; onClose: () => void; onDone: () => void }) {
  const [err, setErr] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const stop = async () => {
    setErr(null);
    setBusy(true);
    try {
      await api.removeAccount(props.account.id);
      await onAccountRemoved(props.account.id);
      props.onDone();
      props.onClose();
      showToast({ kind: 'ok', text: t('accountTools.stopShared.done', { email: props.account.email }) });
      void offerCompact();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  const close = () => {
    if (!busy()) props.onClose();
  };
  return (
    <Dialog title={t('accountTools.stopShared.title', { email: props.account.email })} onClose={close}>
      <div class="acct-dialog-body">
        <p>{t('accountTools.stopShared.leaves')}</p>
        <p>
          <strong>{t('accountTools.serverUnchanged')}</strong> {t('accountTools.stopShared.server')}
        </p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={close}>
          {t('common.cancel')}
        </button>
        <button class="btn danger" disabled={busy()} onClick={() => void stop()}>
          {busy() ? t('accountTools.stopShared.stopping') : t('accountTools.stopShared.stop')}
        </button>
      </div>
    </Dialog>
  );
}

/** What the export will do (download first?), then a folder to put it in. */
export function ExportDialog(props: { account: Acct; onClose: () => void }) {
  const [plan] = createResource(() => api.exportPlan(props.account.id));
  const [err, setErr] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const go = async () => {
    setErr(null);
    const dir = await pickFolder(t('accountTools.export.pickFolder'));
    if (!dir) return;
    setBusy(true);
    try {
      await startExport(props.account.id, dir);
      props.onClose();
      showToast({ kind: 'ok', text: t('accountTools.export.started') });
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={t('accountTools.export.title', { name: accountName(props.account) })} onClose={props.onClose}>
      <div class="acct-dialog-body">
        <Show when={plan()} fallback={<p class="st-muted">{plan.error ? errorMessage(plan.error) : t('accountTools.export.counting')}</p>}>
          {(p) => (
            <>
              <p>
                {t('accountTools.export.what', { count: p().messages })}
              </p>
              <Show
                when={p().toDownload > 0}
                fallback={<p>{t('accountTools.export.nothingToDownload')}</p>}
              >
                <p>
                  {parts('accountTools.export.download', {
                    incomplete: <strong>{t('accountTools.export.incomplete', { count: p().toDownload })}</strong>,
                    size: fmtSize(p().downloadBytes),
                  })}
                </p>
              </Show>
              <p class="st-muted">
                {t('accountTools.export.background')}
              </p>
            </>
          )}
        </Show>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" onClick={props.onClose}>
          {t('common.cancel')}
        </button>
        <button class="btn primary" disabled={!plan() || busy() || !!exportNow()} onClick={() => void go()}>
          {t('accountTools.export.go')}
        </button>
      </div>
    </Dialog>
  );
}

/** How many messages of the account wait to be sent later. */
const scheduledIn = (accountId: number) => (foldersByAccount[accountId] ?? []).reduce((n, f) => n + f.scheduled, 0);

/** What removing takes away (and what it doesn't), with a way to export first. */
export function RemoveDialog(props: { account: Acct; onClose: () => void; onExport: () => void }) {
  const [plan] = createResource(() => api.exportPlan(props.account.id).catch(() => null));
  const [err, setErr] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const remove = async () => {
    setErr(null);
    setBusy(true);
    try {
      await api.removeAccount(props.account.id);
      await onAccountRemoved(props.account.id);
      props.onClose();
      showToast({ kind: 'ok', text: t('accountTools.remove.done', { name: accountName(props.account) }) });
      // Its space is free inside Email's data: offer to give it back to the disk.
      void offerCompact();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  // Removing can't be stopped part-way: the dialog stays until it's done.
  const close = () => {
    if (!busy()) props.onClose();
  };
  return (
    <Dialog title={t('accountTools.remove.title', { name: accountName(props.account) })} onClose={close}>
      <div class="acct-dialog-body">
        <p>
          {plan() ? t('accountTools.remove.deletedCount', { count: plan()!.messages }) : t('accountTools.remove.deleted')}
        </p>
        {/* They open through its sign-in, so they can't stay without it. */}
        <Show when={sharedThrough(props.account.id).length > 0}>
          <p>
            {t('accountTools.remove.shared', {
              count: sharedThrough(props.account.id).length,
              emails: sharedThrough(props.account.id)
                .map((a) => a.email)
                .join(', '),
            })}
          </p>
        </Show>
        {/* Those to be sent later (#26) are only here. */}
        <Show when={scheduledIn(props.account.id) > 0}>
          <p>{t('sendLater.removing', { count: scheduledIn(props.account.id) })}</p>
        </Show>
        <p>
          <strong>{t('accountTools.serverUnchanged')}</strong> {t('accountTools.remove.server')}
        </p>
        {/* While removing, this line says what's happening; both share one place, so nothing moves. */}
        <div class="swap">
          <p class="st-muted" aria-hidden={busy()}>
            {parts('accountTools.remove.exportFirst', {
              link: (
                <button class="link-btn" tabIndex={busy() ? -1 : 0} onClick={props.onExport}>
                  {t('accountTools.remove.exportIt')}
                </button>
              ),
            })}
          </p>
          <p class="st-muted" role="status" aria-hidden={!busy()}>
            {plan() ? t('accountTools.remove.deletingCount', { count: plan()!.messages }) : t('accountTools.remove.deleting')}
          </p>
        </div>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" disabled={busy()} onClick={close}>
          {t('common.cancel')}
        </button>
        <button class="btn danger swap" classList={{ busy: busy() }} disabled={busy()} onClick={() => void remove()}>
          <span aria-hidden={busy()}>{t('accountTools.remove.button')}</span>
          <span aria-hidden={!busy()}>
            <span class="spinner small on-accent" /> {t('accountTools.remove.removing')}
          </span>
        </button>
      </div>
    </Dialog>
  );
}

/** The account card's action row, at its foot: Export (or an export's progress) and Remove. */
export function AccountTools(props: { account: Acct }) {
  const [dialog, setDialog] = createSignal<'export' | 'remove' | null>(null);
  const mine = () => (exportNow()?.accountId === props.account.id ? exportNow() : null);
  return (
    <>
      <div class="st-acct-actions">
        <Show
          when={mine()}
          fallback={
            <button
              class="link-btn"
              disabled={!!exportNow()}
              title={t('accountTools.exportTitle')}
              onClick={() => setDialog('export')}
            >
              {t('accountTools.exportButton')}
            </button>
          }
        >
          {(s) => (
            <span class="st-acct-exporting">
              <span class="st-muted">
                {t('accountTools.exporting', {
                  progress: s().total > 0 ? t('accountTools.progress', { done: s().done, total: s().total }) : t('accountTools.starting'),
                })}
              </span>
              <button class="link-btn" onClick={cancelExport}>
                {t('accountTools.stopExport')}
              </button>
            </span>
          )}
        </Show>
        {/* A shared mailbox isn't an account of its own: it's stopped being used, not removed. */}
        <button class="link-btn danger-link" onClick={() => setDialog('remove')}>
          {isShared(props.account.id) ? t('accountTools.stopUsing') : t('accountTools.removeAccount')}
        </button>
      </div>
      <Show when={dialog() === 'export'}>
        <ExportDialog account={props.account} onClose={() => setDialog(null)} />
      </Show>
      <Show when={dialog() === 'remove'}>
        <Show
          when={isShared(props.account.id)}
          fallback={<RemoveDialog account={props.account} onClose={() => setDialog(null)} onExport={() => setDialog('export')} />}
        >
          <StopSharedDialog account={props.account} onClose={() => setDialog(null)} onDone={() => {}} />
        </Show>
      </Show>
    </>
  );
}
