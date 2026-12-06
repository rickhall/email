import { createEffect, createSignal, on, Show } from 'solid-js';
import { api, errorMessage, type Account } from '../api';
import { accounts, folderById, reloadAccounts } from '../state';
import { Modal } from './Modal';
import { showToast } from './Toast';

// Exchange's IMAP keeps no tags or snooze times of other programs: a Microsoft account keeps them
// through Microsoft Graph, which takes its own permission (a second sign-in, which a work
// account's administrator may have to approve, so it isn't asked for with the mail's). It's
// set for each computer, and nothing on one says what another has, so it's offered: when the
// account is added, once on each computer for an account without it, and when tags or snooze
// are used on one. "Not now" is remembered (Settings › Accounts › Services turns it on later).

/** Why it's offered: just added, never asked on this computer, or tags/snooze wanted now. An
 *  account whose mail must go through Graph (`mailGraph`: Microsoft won't open it the usual
 *  way) is asked whatever the reason, in its own words. */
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

/** Accounts whose mail waits for Graph, asked about while the app runs. */
const askedNow = new Set<number>();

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
      // Its mail can't come in without it: asked at once (once each time the app runs).
      const blocked = list.find((a) => needsGraph(a) && a.mailGraph && !askedNow.has(a.id));
      if (blocked) {
        askedNow.add(blocked.id);
        offerGraph(blocked, 'needed');
        return;
      }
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
      showToast({
        kind: 'ok',
        text: props.account.mailGraph ? `${props.account.email}'s mail is coming in` : `Tags and snooze are on for ${props.account.email}`,
      });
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
    <Modal label={props.account.mailGraph ? 'Allow Email to read this mailbox' : 'Tags and snooze'} class="graph-offer" onClose={close} onBackdrop={false} focusCard>
      <div class="modal-head">
        <h2>{props.account.mailGraph ? `One more step for ${props.account.email}` : `Keep tags and snooze for ${props.account.email}?`}</h2>
      </div>
      <Show when={props.account.mailGraph}>
        <div class="acct-dialog-body">
          <p>
            <strong>Microsoft doesn’t let Email open this mailbox the usual way.</strong> Email can read it another
            way Microsoft offers, with your permission: sign in once more in your browser and allow it.
          </p>
          <p>Your mail then comes in as usual, and tags and snooze work too.</p>
          <p class="st-muted">A work account may need your administrator’s approval.</p>
          <Show when={err()}>
            <p class="st-acct-msg error">{err()}</p>
          </Show>
        </div>
      </Show>
      <div class="acct-dialog-body" hidden={props.account.mailGraph}>
        <Show when={props.why === 'needed'}>
          <p>
            <strong>Tags and snooze aren’t on for this account on this computer.</strong>
          </p>
        </Show>
        <Show when={props.why === 'startup'}>
          <p>
            <strong>Tags and snooze aren’t on for this account on this computer,</strong> so any set on another
            computer don’t show here.
          </p>
        </Show>
        <p>
          Outlook doesn’t keep other programs’ tags or snooze times over IMAP. With your permission, Email keeps them
          through Microsoft Graph instead: the same on each computer you use Email on, and tags show as Outlook
          categories.
        </p>
        <p class="st-muted">
          It takes one more Microsoft sign-in, in your browser; a work account may need your administrator’s approval.
          You can also turn it on later in Settings › Accounts › Services.
        </p>
        <Show when={err()}>
          <p class="st-acct-msg error">{err()}</p>
        </Show>
      </div>
      <div class="form-actions">
        {/* (while Microsoft's page is open too: it stops waiting for it) */}
        <button class="btn secondary" onClick={close}>
          Not now
        </button>
        <button class="btn primary swap" classList={{ busy: waiting() }} disabled={waiting()} onClick={() => void turnOn()}>
          <span aria-hidden={waiting()}>{props.account.mailGraph ? 'Allow…' : 'Turn on…'}</span>
          <span aria-hidden={!waiting()}>
            <span class="spinner small on-accent" /> Waiting for Microsoft…
          </span>
        </button>
      </div>
    </Modal>
  );
}
