import { createMemo, createSignal, Show } from 'solid-js';
import { api, errorMessage, type Invite, type InviteAnswer, type MessageDetail } from '../api';
import { cacheClear } from '../lib/body';
import { sendingToast, undoSeconds } from '../lib/compose';
import { clock } from '../lib/format';
import { inviteMoment, invitePast, inviteWhen } from '../lib/inviteTime';
import { intlLocale, t } from '../locales';
import { showToast } from './Toast';

// The card over a message with a meeting invitation: what, when (in the user's own time zone)
// and where, and Accept, Maybe and Decline, each an email to the organizer. Nothing is kept in a
// calendar here: its .ics opens in the system's calendar app.

/** Answers given here since their messages were read, so an open card says so at once. */
const [givenHere, setGivenHere] = createSignal<ReadonlyMap<number, InviteAnswer | null>>(new Map());
/** The last answer to each, while Undo can still take it back. */
const waiting = new Map<number, { qid: number; sendAt: number; before: InviteAnswer | null }>();

const ANSWERS: InviteAnswer[] = ['accepted', 'tentative', 'declined'];

export function InviteCard(props: { detail: MessageDetail; invite: Invite; class?: string }) {
  const inv = () => props.invite;
  const id = () => props.detail.id;
  const [busy, setBusy] = createSignal(false);
  const answered = () => (givenHere().has(id()) ? givenHere().get(id())! : inv().answered);
  const setAnswered = (message: number, a: InviteAnswer | null) => setGivenHere(new Map(givenHere()).set(message, a));
  const when = createMemo(() => inviteWhen(inv().start, inv().end, intlLocale, clock({})));
  const start = () => (inv().start ? inviteMoment(inv().start!) : null);
  // (One that repeats may have times left.)
  const past = () => !inv().repeats && invitePast(inv().start, inv().end, Date.now());
  const organizer = () => inv().organizer?.name || inv().organizer?.addr || '';
  const guest = () => inv().guests[0];
  const file = () => props.detail.attachments.find((a) => a.mime.toLowerCase() === 'text/calendar' || a.name.toLowerCase().endsWith('.ics'));

  const label = () => {
    if (inv().kind === 'cancel') return t('invite.canceled');
    if (inv().kind === 'reply') {
      const name = guest()?.name || guest()?.addr || props.detail.from.name || props.detail.from.addr;
      const a = guest()?.answer;
      return a ? t(`invite.they.${a}`, { name }) : t('invite.theyAnswered', { name });
    }
    if (inv().kind === 'event') return t('invite.event');
    return organizer() ? t('invite.from', { name: organizer() }) : t('invite.invitation');
  };
  const note = () => {
    const a = answered();
    if (a) return t(`invite.you.${a}`);
    return t('invite.goesTo', { to: inv().organizer?.addr ?? '' });
  };
  const guests = () => inv().guests.map((g) => (g.name ? `${g.name} <${g.addr}>` : g.addr) + (g.answer ? ` (${t(`invite.guest.${g.answer}`)})` : ''));

  async function give(a: InviteAnswer) {
    if (busy() || a === answered()) return;
    const message = id();
    let before = answered();
    setBusy(true);
    setAnswered(message, a);
    try {
      // One that hasn't gone yet is replaced: the organizer gets only the last.
      const last = waiting.get(message);
      waiting.delete(message);
      if (last && last.sendAt > Date.now()) {
        const taken = await api.cancelSend(last.qid).then(() => true, () => false);
        if (taken) before = last.before;
      }
      const q = await api.answerInvite(message, a, undoSeconds());
      waiting.set(message, { qid: q.id, sendAt: q.sendAt, before });
      cacheClear();
      sendingToast(q.id, q.sendAt, () => {
        waiting.delete(message);
        setAnswered(message, before);
        cacheClear();
      });
    } catch (e) {
      setAnswered(message, before);
      cacheClear();
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class={`invite ${props.class ?? ''}`} classList={{ off: inv().kind === 'cancel' }} aria-label={t('invite.invitation')} onKeyDown={(e) => e.stopPropagation()}>
      <Show when={start()}>
        {(ms) => (
          <div class="invite-day" aria-hidden="true">
            <span>{new Intl.DateTimeFormat(intlLocale, { month: 'short' }).format(ms())}</span>
            <b>{new Date(ms()).getDate()}</b>
          </div>
        )}
      </Show>
      <div class="invite-text">
        <div class="invite-label">{label()}</div>
        <div class="invite-title">{inv().summary || props.detail.subject}</div>
        <Show when={when()}>
          <div class="invite-when">
            {when()}
            <Show when={inv().repeats}>{(r) => <> · {t(`invite.repeats.${r()}`)}</>}</Show>
            <Show when={inv().oneOfSeries}> · {t('invite.oneOfSeries')}</Show>
          </div>
        </Show>
        <Show when={inv().location}>
          <div class="invite-where">{inv().location}</div>
        </Show>
        <Show when={inv().kind !== 'reply' && inv().guests.length > 1}>
          <div class="invite-guests" title={guests().join('\n')}>
            {t('invite.guests', { count: inv().guests.length })}
          </div>
        </Show>
        <Show when={(inv().answerable && !past()) || file()}>
          <div class="invite-acts">
            <Show when={inv().answerable && !past()}>
              <span class="invite-answers" role="group" aria-label={t('invite.yourAnswer')} aria-busy={busy()}>
                {ANSWERS.map((a) => (
                  <button class="btn secondary" classList={{ on: answered() === a }} aria-pressed={answered() === a} onClick={() => void give(a)}>
                    {t(`invite.${a}`)}
                  </button>
                ))}
              </span>
            </Show>
            <Show when={file()}>
              {(f) => (
                <button
                  class="link-btn"
                  title={t('invite.openTitle')}
                  onClick={() => void api.openAttachment(id(), f().index).catch((e) => showToast({ kind: 'error', text: errorMessage(e) }))}
                >
                  {t('invite.open')}
                </button>
              )}
            </Show>
          </div>
        </Show>
        <Show when={inv().answerable}>
          <div class="invite-note">{past() ? t('invite.past') : note()}</div>
        </Show>
      </div>
    </section>
  );
}
