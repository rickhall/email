import { createEffect, createSignal, on, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { parts, t } from '../locales';
import { accounts, folderById, reloadAccounts } from '../state';
import { asking } from '../lib/onboarding';
import { Modal } from './Modal';
import { showToast } from './Toast';

// Exchange's IMAP keeps no tags or snooze times of other programs: a Microsoft account keeps them
// through Microsoft Graph, which takes its own permission (a second sign-in, which a work
// account's administrator may have to approve, so it isn't asked for with the mail's). It's
// set for each computer, and nothing on one says what another has, so it's offered: when the
// account is added, once on each computer for an account without it, and when tags or snooze
// are used on one. "Not now" is remembered (Settings › Accounts › Services turns it on later).
//
// A Microsoft account whose mail is still on IMAP (added before mail went through Graph, or
// where Graph wasn't allowed then) is asked once instead whether to get its mail through Graph:
// that brings tags and snooze too, so it isn't offered them as well. Settings › Accounts › the
// account › Connection switches it later.

/** Why it's offered: just added, never asked on this computer, tags/snooze wanted now, or the
 *  mail itself to go through Graph (once). */
type Why = 'added' | 'startup' | 'needed' | 'switch';

const ASKED_KEY = 'graph.offered';
const SWITCH_ASKED_KEY = 'graph.switchOffered';
const asked = (key = ASKED_KEY): string[] => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]') as string[];
  } catch {
    return [];
  }
};
const markAsked = (email: string, key = ASKED_KEY) => {
  const all = asked(key);
  if (!all.includes(email.toLowerCase())) localStorage.setItem(key, JSON.stringify([...all, email.toLowerCase()]));
};

/** A Microsoft account whose own mail is on IMAP (a shared mailbox goes with its account). */
function onImap(a: Account): boolean {
  return a.auth === 'microsoft' && !a.mailGraph && a.sharedOf == null;
}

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
  if (request() || !(why === 'switch' ? onImap(account) : needsGraph(account))) return;
  markAsked(account.email);
  // Just added on IMAP, Graph not allowed: asking to switch would only fail the same way.
  if (why === 'switch' || why === 'added') markAsked(account.email, SWITCH_ASKED_KEY);
  setRequest({ account, why });
}

/** The main window's: the offer, and once per account on this computer, a while after start. */
export function GraphOfferHost() {
  // Not over the setup questions (Onboarding.tsx): once they're answered.
  createEffect(
    on([accounts, asking], ([list, questions]) => {
      if (!list || request() || questions) return;
      // Its mail through Graph first (tags and snooze come with it); else tags and snooze.
      const toSwitch = list.find((a) => onImap(a) && !asked(SWITCH_ASKED_KEY).includes(a.email.toLowerCase()));
      const next = toSwitch ?? list.find((a) => needsGraph(a) && !asked().includes(a.email.toLowerCase()));
      if (next)
        setTimeout(() => {
          // As it is by now: switched to Graph (or removed) meanwhile, there's nothing to offer;
          // nor if it was asked meanwhile (just added: this began before that question).
          const now = (accounts() ?? []).find((a) => a.id === next.id);
          const done = asked(toSwitch ? SWITCH_ASKED_KEY : ASKED_KEY).includes(next.email.toLowerCase());
          if (now && !done && !asking()) offerGraph(now, toSwitch ? 'switch' : 'startup');
        }, 3000);
    }),
  );
  return (
    <Show when={request()} keyed>
      {(r) =>
        r.why === 'switch' ? (
          <SwitchDialog account={r.account} onClose={() => setRequest(null)} />
        ) : (
          <GraphDialog account={r.account} why={r.why} onClose={() => setRequest(null)} />
        )
      }
    </Show>
  );
}

/** Its mail through Microsoft Graph: as Settings › Accounts › Connection › Mail through does,
 *  its shared mailboxes with it. */
function SwitchDialog(props: { account: Account; onClose: () => void }) {
  const [waiting, setWaiting] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const shared = () => (accounts() ?? []).filter((a) => a.sharedOf === props.account.id).map((a) => a.email);
  const sw = async () => {
    setErr(null);
    setWaiting(true);
    try {
      await api.setMailGraph(props.account.id, true);
      await reloadAccounts();
      props.onClose();
      showToast({ kind: 'ok', text: t('settings.account.mailWay.switched', { email: props.account.email }) });
    } catch (e) {
      // (Its own mail may have switched, its shared mailboxes not: the accounts say which.)
      await reloadAccounts();
      setErr(errorMessage(e));
    } finally {
      setWaiting(false);
    }
  };
  const close = () => {
    if (waiting()) void api.cancelSignIn();
    props.onClose();
  };
  return (
    <Modal label={t('graphOffer.switchLabel')} class="graph-offer" onClose={close} onBackdrop={false} focusCard>
      <div class="modal-head">
        <h2>{t('graphOffer.switchTitle', { email: props.account.email })}</h2>
      </div>
      <div class="acct-dialog-body">
        <p>{t('graphOffer.switchWhy')}</p>
        <p>{t('graphOffer.switchScan')}</p>
        <Show when={shared().length}>
          <p>{t('settings.account.mailWay.sharedImap', { names: shared().join(', ') })}</p>
        </Show>
        <p class="st-muted">{props.account.graph ? t('graphOffer.switchLater') : t('graphOffer.switchSignIn')}</p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        <button class="btn secondary" onClick={close}>
          {t('graphOffer.notNow')}
        </button>
        <button class="btn primary swap" classList={{ busy: waiting() }} disabled={waiting()} onClick={() => void sw()}>
          <span aria-hidden={waiting()}>{t('settings.account.mailWay.switch')}</span>
          <span aria-hidden={!waiting()}>
            <span class="spinner small on-accent" /> {t('graphOffer.waiting')}
          </span>
        </button>
      </div>
    </Modal>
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
