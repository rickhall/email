import { createSignal, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import {
  api,
  errorMessage,
  type Action,
  type Addr,
  type ListCounts,
  type MessageDetail,
  type MessageSummary,
  type UnsubscribeMethod,
  type UnsubscribeOffer,
  type UnsubscribeOutcome,
} from '../api';
import { accounts, folderById } from '../state';
import { cacheClear } from '../lib/body';
import { longDate } from '../lib/format';
import { describeLink } from '../lib/linkCheck';
import { advancePastRemoved, UNDO_WINDOW_MS } from '../lib/actions';
import { confirmDialog } from './Actions';
import { WORDS as LINK_WORDS } from './LinkPeek';
import { hideToast, showToast } from './Toast';
import { t } from '../locales';

// The Unsubscribe button beside a newsletter's sender (#117), in the reader and a conversation's
// cards: it leaves the list by the message's own List-Unsubscribe headers, best method first
// (the core's `unsubscribe`, which reads them again itself). Its slot is always there, as wide
// as its longest label, so nothing in the header moves when it shows or changes.

/** Lists unsubscribed from here since their messages were read (their key: the List-Id in
 *  brackets, else the sender's address), so an open card or the reader says so at once. */
const [doneHere, setDoneHere] = createSignal<ReadonlyMap<string, number>>(new Map());

const hostOf = (url: string | null) => {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return url ?? '';
  }
};

export function UnsubscribeButton(props: { messageId: number; detail: MessageDetail | null; from: Addr; folderId: number }) {
  const offer = () => (props.detail?.id === props.messageId ? props.detail.unsubscribe ?? null : null);
  const key = (o: UnsubscribeOffer) => (o.listId ? `<${o.listId}>` : props.from.addr.toLowerCase());
  const doneAt = () => {
    const o = offer();
    return o ? doneHere().get(key(o)) ?? o.unsubscribed : null;
  };
  const [busy, setBusy] = createSignal(false);
  const [tip, setTip] = createSignal<{ top: number; right: number } | null>(null);
  const [counts, setCounts] = createSignal<ListCounts | null>(null);
  let btn: HTMLButtonElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = 0;

  /** The tooltip, a moment after the pointer (or the keyboard) comes: the counts are worked out
   *  as it opens, from what's stored here. */
  const openTip = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      setCounts(null);
      setTip({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
      const my = ++asked;
      api.unsubscribeCounts(props.messageId).then(
        (c) => {
          if (my === asked && tip()) setCounts(c);
        },
        () => {},
      );
    }, 300);
  };
  const closeTip = () => {
    clearTimeout(timer);
    asked++;
    setTip(null);
  };
  onCleanup(() => clearTimeout(timer));

  const sender = () => (props.from.name ? `${props.from.name} <${props.from.addr}>` : props.from.addr);
  const account = () => {
    const id = folderById(props.folderId)?.accountId;
    return accounts()?.find((a) => a.id === id)?.email ?? '';
  };

  async function run(o: UnsubscribeOffer, method: UnsubscribeMethod = o.method) {
    if (busy()) return;
    const host = hostOf(o.https);
    let text: string;
    let ok = t('unsubscribe.ok');
    if (method === 'oneClick') text = t('unsubscribe.confirmOneClick', { sender: sender(), host });
    else if (method === 'mailto') text = t('unsubscribe.confirmMailto', { sender: sender(), to: o.mailto ?? '', account: account() });
    else {
      // The page is checked as a link in the message is (lib/linkCheck.ts).
      const info = describeLink(o.https ?? '', '', LINK_WORDS, { sender: props.from.addr });
      const extra = info.warning ?? info.note;
      text = t('unsubscribe.confirmLink', { sender: sender(), host: info.host || host }) + (extra ? ` ${extra}` : '');
      ok = t('unsubscribe.openPage');
    }
    if (!(await confirmDialog(text, ok))) return;
    setBusy(true);
    try {
      const r = await api.unsubscribe(props.messageId, method);
      if (!r.ok) {
        failed(o, r);
        return;
      }
      setDoneHere(new Map(doneHere()).set(key(o), Math.floor(Date.now() / 1000)));
      // Its messages read again say "Unsubscribed" too.
      cacheClear();
      await afterwards(o, method);
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  /** A one-click request that failed: why, and the message's other way, if it has one. */
  function failed(o: UnsubscribeOffer, r: UnsubscribeOutcome) {
    const host = hostOf(o.https);
    const text =
      r.failure === 'offline'
        ? t('unsubscribe.offline', { host })
        : r.failure === 'refused'
          ? t('unsubscribe.refused', { host, status: String(r.status ?? '') })
          : r.failure === 'timeout'
            ? t('unsubscribe.timeout', { host })
            : t('unsubscribe.failed', { host, detail: r.detail ?? '' });
    const other = o.mailto
      ? { label: t('unsubscribe.tryMailto'), run: () => void run(o, 'mailto') }
      : o.https
        ? { label: t('unsubscribe.tryLink'), run: () => void run(o, 'link') }
        : undefined;
    showToast({ kind: 'error', text, action: other, ms: 12_000 });
  }

  /** Done: say so, and offer to move the sender's mail (Trash and Spam left out) out of the way. */
  async function afterwards(o: UnsubscribeOffer, method: UnsubscribeMethod) {
    const name = props.from.name || props.from.addr;
    const text =
      method === 'oneClick'
        ? t('unsubscribe.doneOneClick', { sender: name })
        : method === 'mailto'
          ? t('unsubscribe.doneMailto', { to: o.mailto ?? '' })
          : t('unsubscribe.doneLink', { sender: name });
    const page = await api.senderMessages({ messageId: props.messageId }, 0, 2000).catch(() => null);
    const mail = page?.messages ?? [];
    const count = mail.length;
    showToast({
      kind: 'ok',
      text,
      actions: count
        ? [
            { label: t('unsubscribe.trashAll', { count }), run: () => void moveAll({ kind: 'trash' }, mail) },
            { label: t('unsubscribe.archiveAll', { count }), run: () => void moveAll({ kind: 'archive' }, mail) },
          ]
        : undefined,
      ms: 12_000,
    });
  }

  return (
    <span class="unsub-slot">
      {/* Every label in one place, the one shown visible: the slot is as wide as the longest. */}
      <button
        ref={btn}
        class="link-btn unsub-btn"
        classList={{ done: doneAt() != null, off: !offer() }}
        disabled={!offer()}
        aria-hidden={!offer()}
        tabIndex={offer() ? 0 : -1}
        aria-label={doneAt() != null ? t('unsubscribe.done') : t('unsubscribe.label')}
        aria-busy={busy()}
        onClick={(e) => {
          // (In a card, the header around it folds the message.)
          e.stopPropagation();
          closeTip();
          const o = offer();
          if (o) void run(o);
        }}
        onKeyDown={(e) => e.stopPropagation()}
        onPointerEnter={openTip}
        onPointerLeave={closeTip}
        onFocus={openTip}
        onBlur={closeTip}
      >
        <span class="unsub-labels">
          <span classList={{ on: !busy() && doneAt() == null }}>{t('unsubscribe.button')}</span>
          <span classList={{ on: !busy() && doneAt() != null }}>{t('unsubscribe.done')}</span>
          <span classList={{ on: busy() }}>{t('unsubscribe.working')}</span>
        </span>
      </button>
      <Show when={tip() && offer() ? tip() : null}>
        {(p) => (
          <Portal>
            <div class="unsub-tip" role="tooltip" style={{ top: `${p().top}px`, right: `${p().right}px` }}>
              <Show when={doneAt()}>
                {(at) => (
                  <div class="unsub-tip-since">
                    {t('unsubscribe.since', { date: longDate(at()) })} {t('unsubscribe.again')}
                  </div>
                )}
              </Show>
              <div class="unsub-tip-counts">
                <Show when={counts()} fallback={t('unsubscribe.counting')}>
                  {(c) =>
                    t('unsubscribe.counts', {
                      messages: c().byList ? t('unsubscribe.fromList', { count: c().messages }) : t('unsubscribe.fromSender', { count: c().messages }),
                      read: t('unsubscribe.read', { count: c().read }),
                    })
                  }
                </Show>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </span>
  );
}

/** Move a sender's mail to Trash or the Archive, as the sender panel does: one action per folder
 *  it's in, made together, one Undo for all; what's open moves on to the next row first. */
async function moveAll(action: Action, mail: MessageSummary[]) {
  const byFolder = new Map<number, number[]>();
  for (const m of mail) byFolder.set(m.folderId, [...(byFolder.get(m.folderId) ?? []), m.id]);
  let putBack: (() => void) | null = null;
  let settled = () => {};
  try {
    const adv = await advancePastRemoved(mail).catch(() => null);
    putBack = adv?.putBack ?? null;
    settled = adv?.settled ?? settled;
    const started = Date.now();
    const results = await Promise.all([...byFolder].map(([folderId, ids]) => api.applyAction(action, ids, folderId)));
    settled();
    const ops = results.filter((r) => r.opId != null && r.undoable).map((r) => r.opId!);
    if (!results.some((r) => r.changed)) putBack?.();
    const undoLeft = ops.length ? started + UNDO_WINDOW_MS - 300 - Date.now() : 0;
    const n = mail.length;
    const toast = showToast({
      kind: 'ok',
      text: action.kind === 'archive' ? t('senderPane.archived', { count: n }) : t('senderPane.deleted', { count: n }),
      action:
        undoLeft >= 1000
          ? {
              label: t('common.undo'),
              run: () => {
                hideToast(toast);
                void Promise.all(ops.map((op) => api.undoAction(op))).then(
                  () => putBack?.(),
                  (e) => showToast({ kind: 'error', text: errorMessage(e) }),
                );
              },
            }
          : undefined,
      ms: undoLeft >= 1000 ? undoLeft : 5000,
    });
  } catch (e) {
    settled();
    putBack?.();
    showToast({ kind: 'error', text: errorMessage(e) });
  }
}
