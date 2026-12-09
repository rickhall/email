import { createEffect, createSignal, on, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { parts, t } from '../locales';
import { accounts, folderById, reloadAccounts } from '../state';
import { Modal } from './Modal';
import { showToast } from './Toast';

// Exchange's IMAP keeps no tags or snooze times of other programs: a Microsoft account keeps them
// through Microsoft Graph, which takes its own permission (a second sign-in, which a work
// account's administrator may have to approve, so it isn't asked for with the mail's). It's
// set for each computer, and nothing on one says what another has, so it's offered: when the
// account is added, once on each computer for an account without it, and when tags or snooze
// are used on one. "Not now" is remembered (Settings › Accounts › Services turns it on later).

/** Why it's offered: just added, never asked on this computer, or tags/snooze wanted now. */
type Why = 'added' | 'startup' | 'needed';

const ASKED_KEY = 'graph.offered';
const asked = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(ASKED_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
};
const markAsked = (email: string) => {
  const all = asked();
  if (!all.includes(email.toLowerCase())) localStorage.setItem(ASKED_KEY, JSON.stringify([...all, email.toLowerCase()]));
};

/** A Microsoft account that could keep tags and snooze but doesn't (not a shared mailbox:
 *  that's its account's). */
export function needsGraph(a: Account | undefined): boolean {
  return !!a && a.auth === 'microsoft' && !a.graph && a.sharedOf == null;
}

/** The account (one only) of these folders' mail that needs Graph for tags and snooze. */
export function graphMissing(folderIds: number[]): Account | undefined {
  const ids = new Set(folderIds.map((f) => folderById(f)?.accountId));
  if (ids.size !== 1) return undefined;
  const a = (accounts() ?? []).find((x) => ids.has(x.id));
  return needsGraph(a) ? a : undefined;
}

const [request, setRequest] = createSignal<{ account: Account; why: Why } | null>(null);

/** Offer it for this account now (asked for, or just added). */
export function offerGraph(account: Account, why: Why): void {
  if (!needsGraph(account) || request()) return;
  markAsked(account.email);
  setRequest({ account, why });
}

/** The main window's: the offer, and once per account on this computer, a while after start. */
export function GraphOfferHost() {
  createEffect(
    on(accounts, (list) => {
      if (!list || request()) return;
      const next = list.find((a) => needsGraph(a) && !asked().includes(a.email.toLowerCase()));
      if (next) setTimeout(() => offerGraph(next, 'startup'), 3000);
    }),
  );
  return (
    <Show when={request()} keyed>
      {(r) => <GraphDialog account={r.account} why={r.why} onClose={() => setRequest(null)} />}
    </Show>
  );
}

function GraphDialog(props: { account: Account; why: Why; onClose: () => void }) {
  const [waiting, setWaiting] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const turnOn = async () => {
    setErr(null);
    setWaiting(true);
    try {
      await api.enableGraph(props.account.id);
      await reloadAccounts();
      props.onClose();
      showToast({ kind: 'ok', text: t('graphOffer.done', { email: props.account.email }) });
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setWaiting(false);
    }
  };
  // Closing while Microsoft's page is open stops waiting for it.
  const close = () => {
    if (waiting()) void api.cancelSignIn();
    props.onClose();
  };
  return (
    <Modal label={t('graphOffer.label')} class="graph-offer" onClose={close} onBackdrop={false} focusCard>
      <div class="modal-head">
        <h2>{t('graphOffer.title', { email: props.account.email })}</h2>
      </div>
      <div class="acct-dialog-body">
        <Show when={props.why === 'needed'}>
          <p>
            <strong>{t('graphOffer.notOn')}</strong>
          </p>
        </Show>
        <Show when={props.why === 'startup'}>
          <p>{parts('graphOffer.startup', { lead: <strong>{t('graphOffer.startupLead')}</strong> })}</p>
        </Show>
        <p>{t('graphOffer.why')}</p>
        <p class="st-muted">{t('graphOffer.signIn')}</p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        {/* (while Microsoft's page is open too: it stops waiting for it) */}
        <button class="btn secondary" onClick={close}>
          {t('graphOffer.notNow')}
        </button>
        <button class="btn primary swap" classList={{ busy: waiting() }} disabled={waiting()} onClick={() => void turnOn()}>
          <span aria-hidden={waiting()}>{t('graphOffer.turnOn')}</span>
          <span aria-hidden={!waiting()}>
            <span class="spinner small on-accent" /> {t('graphOffer.waiting')}
          </span>
        </button>
      </div>
    </Modal>
  );
}
