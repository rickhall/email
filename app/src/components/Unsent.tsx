import { createEffect, createMemo, createResource, createSignal, onCleanup, Show } from 'solid-js';
import { api, errorMessage, events } from '../api';
import { editScheduled, goingNow, reopen, sendScheduledNow, undoSendNow } from '../lib/compose';
import { t } from '../locales';
import { AlertIcon, ClockIcon } from './Icons';
import { fmtSendAt } from '../lib/format';
import { SendLaterMenu } from './Snooze';
import { showToast } from './Toast';

/** What became of a message of ours that couldn't be sent, while it's open: why, and sending it
 *  again or taking it back to edit. `failed`: its row says it wasn't sent (its place is kept from
 *  the start, the reason comes a moment later). */
function createUnsent(messageId: number, failed: () => boolean) {
  const [state, setState] = createSignal<'sending' | 'sent' | null>(null);
  // Asked again when any send fails: this one may have, while it's open.
  const [asked, setAsked] = createSignal(0);
  const [info] = createResource(asked, () => api.unsent(messageId).catch(() => null));
  let qid: number | null = null;
  const off = [
    events.onSendFailed(({ id }) => {
      if (id === qid) setState(null);
      setAsked((n) => n + 1);
    }),
    events.onMessageSent(({ id }) => id === qid && setState('sent')),
  ];
  onCleanup(() => off.forEach((o) => void o.then((f) => f())));
  const fail = (e: unknown) => showToast({ kind: 'error', text: errorMessage(e) });
  return {
    state,
    info: () => info.latest ?? null,
    /** Not sent, or sent again from here: what's shown stays until the message is closed. */
    shown: () => state() != null || (info.state === 'ready' ? info() != null : info.latest != null || failed()),
    again() {
      const i = info.latest;
      if (!i) return;
      qid = i.id;
      setState('sending');
      api.sendAgain(i.id).catch((e) => {
        setState(null);
        setAsked((n) => n + 1);
        fail(e);
      });
    },
    edit() {
      const i = info.latest;
      if (i) void api.cancelSend(i.id).then(reopen, fail);
    },
  };
}

/** Over a message of ours that couldn't be sent: why, with Send again and Edit. Sent again, it
 *  says how that goes in the same place, so the message under it doesn't move. */
export function UnsentBanner(props: { messageId: number; failed: boolean; class?: string }) {
  const u = createUnsent(props.messageId, () => props.failed);
  return (
    <Show when={u.shown()}>
      <div class={`remote-banner unsent-banner ${props.class ?? ''}`} classList={{ failed: u.state() == null }} role="status">
        <Show when={u.state() == null} fallback={<span>{t(u.state() === 'sent' ? 'composer.sent' : 'composer.sending')}</span>}>
          <AlertIcon size={14} />
          <span class="unsent-what">{t('messageList.notSent')}</span>
          <span class="unsent-why" title={u.info()?.reason}>
            {u.info()?.reason}
          </span>
          <button class="link-btn" disabled={!u.info()} onClick={() => u.again()}>
            {t('composer.sendAgain')}
          </button>
          <Show when={u.info()?.editable}>
            <span class="dot-sep">·</span>
            <button class="link-btn" onClick={() => u.edit()}>
              {t('composer.edit')}
            </button>
          </Show>
        </Show>
      </div>
    </Show>
  );
}

/** Messages something is being done to, by the bar below. Not in the bar itself: it comes and goes
 *  as mail changes, and a second click would do it twice. */
const [acting, setActing] = createSignal<ReadonlySet<number>>(new Set());

/** Over a message of ours to be sent later (#26): when, with Send now, Change time and Edit.
 *  `sendAt`: what its row says, to start with. Once it goes, it says so in the same place. It may
 *  wait on the server, where a change takes a few seconds. */
export function ScheduledBanner(props: { messageId: number; folderId?: number; sendAt?: number | null; class?: string }) {
  // Asked again as mail changes: the reader keeps the row it opened.
  const [asked, setAsked] = createSignal(0);
  const [info] = createResource(
    () => (props.sendAt ? [asked()] : null),
    () => api.scheduled(props.messageId).catch(() => null),
  );
  const nowFrom = () => goingNow().get(props.messageId);
  /** Its queue entry, once known (one from another computer gets one with Send now). */
  let qid: number | null = null;
  createEffect(() => (qid = nowFrom()?.qid ?? (info.latest?.id || qid)));
  const [gone, setGone] = createSignal<'sent' | 'failed' | null>(null);
  const off = [
    events.onMessagesChanged(() => setAsked((n) => n + 1)),
    events.onMessageSent(({ id }) => id === qid && setGone('sent')),
    // (Why, and Send again: `UnsentBanner`.)
    events.onSendFailed(({ id }) => id === qid && setGone('failed')),
  ];
  onCleanup(() => off.forEach((o) => void o.then((f) => f())));
  /** Shown from its row's word on; it was to be sent later, so it stays as that changes. */
  const shown = createMemo((was: boolean) => was || !!props.sendAt, false);
  const at = () => (info.latest === undefined ? props.sendAt : info.latest?.sendAt);
  /** Its time, kept once it has none any more. */
  const lastAt = createMemo((was: number) => at() ?? was, 0);
  // It has none: it's going out (Send now, or its time came), or it was taken back (Edit, Undo).
  const sentNow = () => !!nowFrom();
  const undoable = () => (nowFrom()?.until ?? 0) > 0;
  const going = () => gone() === 'sent' || sentNow() || lastAt() <= Date.now() / 1000;
  const [menu, setMenu] = createSignal<HTMLElement | null>(null);
  // One thing at a time.
  const busy = () => acting().has(props.messageId);
  const run = (what: () => Promise<unknown>) => {
    const id = props.messageId;
    if (busy()) return;
    setActing(new Set([...acting(), id]));
    void what()
      .catch((e) => showToast({ kind: 'error', text: errorMessage(e) }))
      .finally(() => setActing(new Set([...acting()].filter((x) => x !== id))));
  };
  /** What it says once there's nothing to do about it. Its time came: this computer sends it, and
   *  says so once it has, or another one does. */
  const went = () =>
    gone() === 'sent' ? t('composer.sent') : sentNow() ? t('composer.sending') : t('sendLater.goesOut', { when: fmtSendAt(lastAt()) });
  return (
    <Show when={shown() && gone() !== 'failed' && (at() || going())}>
      <div class={`remote-banner scheduled-banner ${props.class ?? ''}`} role="status">
        <Show when={!busy()} fallback={<span class="spinner" />}>
          <ClockIcon size={14} />
        </Show>
        <Show when={!sentNow() && at()} fallback={
          <>
            <span>{went()}</span>
            <Show when={undoable()}>
              <span class="dot-sep">·</span>
              <button class="link-btn" onClick={() => undoSendNow(props.messageId)}>
                {t('common.undo')}
              </button>
            </Show>
          </>
        }>
          {(when) => (
            <>
              <span class="scheduled-when">{t('sendLater.goesOut', { when: fmtSendAt(when()) })}</span>
              <button class="link-btn" disabled={busy()} onClick={() => sendScheduledNow(props.messageId, when())}>
                {t('sendLater.now')}
              </button>
              <span class="dot-sep">·</span>
              <button class="link-btn" disabled={busy()} aria-haspopup="menu" onClick={(e) => setMenu(menu() ? null : e.currentTarget)}>
                {t('sendLater.change')}
              </button>
              <span class="dot-sep">·</span>
              <button class="link-btn" disabled={busy()} onClick={() => run(() => editScheduled(props.messageId, props.folderId, when()))}>
                {t('composer.edit')}
              </button>
              <Show when={menu()}>
                {(anchor) => (
                  <SendLaterMenu
                    anchor={anchor()}
                    current={when()}
                    onPick={(to) => {
                      setMenu(null);
                      run(() => api.rescheduleSend(props.messageId, to * 1000));
                    }}
                    onClose={(refocus) => {
                      const a = menu();
                      setMenu(null);
                      if (refocus) a?.focus();
                    }}
                  />
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </Show>
  );
}

/** The same on a chat's bubble, after its "Not sent". */
export function UnsentActions(props: { messageId: number }) {
  const u = createUnsent(props.messageId, () => true);
  return (
    <Show when={u.state() == null && u.info()}>
      {(i) => (
        <>
          <span class="dot-sep">·</span>
          <button type="button" class="chat-undo" title={i().reason} onClick={() => u.again()}>
            {t('composer.sendAgain')}
          </button>
          <Show when={i().editable}>
            <span class="dot-sep">·</span>
            <button type="button" class="chat-undo" onClick={() => u.edit()}>
              {t('composer.edit')}
            </button>
          </Show>
        </>
      )}
    </Show>
  );
}
