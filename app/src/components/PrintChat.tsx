import { For, Show, type JSX } from 'solid-js';
import type { MessageDetail, MessageSummary } from '../api';
import { chatEdits, chatReactions, chatTexts, chatVersions } from '../lib/chatTexts';
import { fmtSize, longDay, timeOfDay } from '../lib/format';
import { t } from '../locales';
import { BubbleText, textOf } from './ChatText';

// A chat (#131) as it prints: a compact transcript, not bubbles, which would leave half the page
// empty. Under each day's date, each message's sender, time and text, as the chat shows them:
// without quotes and signatures, an edited one's newest text, reactions at the end of the
// message they're on.

export function PrintChat(props: {
  /** The user's own name for it, if it has one. */
  name: string | null;
  subject: string;
  /** Its messages, oldest first, and each one's body. */
  list: MessageSummary[];
  details: ReadonlyMap<number, MessageDetail>;
  /** The messages with a layout of their own (a newsletter): printed as mail, by `body`. */
  designed: ReadonlySet<number>;
  body: (d: MessageDetail) => JSX.Element;
}) {
  // (All of it is in before it's drawn, so there's nothing to follow.)
  const { list, details } = props;
  const whole = new Map([...details].map(([id, d]) => [id, textOf(d)]));
  const shown = chatTexts(list, (id) => whole.get(id));
  const reactions = chatReactions(list, shown);
  const edits = chatEdits(list);
  const sender = (m: MessageSummary) => m.fromName || m.fromAddr;

  const days: { day: string; said: MessageSummary[] }[] = [];
  for (const m of list) {
    if (m.edits != null || reactions.has(m.id)) continue;
    const day = longDay(m.date);
    if (days[days.length - 1]?.day !== day) days.push({ day, said: [] });
    days[days.length - 1]!.said.push(m);
  }

  /** Everyone in it: who wrote, then who else it went to. */
  const people = () => {
    const names = new Map<string, string>();
    for (const m of list) names.set(m.fromAddr.toLowerCase(), sender(m));
    for (const d of details.values())
      for (const a of [...d.to, ...d.cc]) if (!names.has(a.addr.toLowerCase())) names.set(a.addr.toLowerCase(), a.name || a.addr);
    return [...new Set(names.values())].join(', ');
  };

  /** A message's reactions by emoji, in the order they came, and who sent each. */
  const reactionsOn = (id: number) => {
    const out = new Map<string, string[]>();
    for (const m of list) {
      const r = reactions.get(m.id);
      if (r?.on !== id) continue;
      const names = out.get(r.emoji) ?? [];
      if (!names.includes(sender(m))) out.set(r.emoji, [...names, sender(m)]);
    }
    return [...out].map(([emoji, names]) => `${emoji} ${names.join(', ')}`);
  };

  const Said = (p: { m: MessageSummary }) => {
    const id = p.m.id;
    const d = details.get(id);
    const versions = chatVersions(p.m, shown, edits) ?? [];
    const on = reactionsOn(id);
    return (
      <div class="print-said">
        <span class="print-said-by">
          <b>{sender(p.m)}</b> <time>{timeOfDay(p.m.date)}</time>
          <Show when={versions.length > 1}> · {t('chat.edited')}</Show>
        </span>
        <Show when={d && versions.length < 2 && props.designed.has(id)} fallback={<BubbleText text={versions[versions.length - 1]?.text ?? ''} />}>
          {props.body(d!)}
        </Show>
        <Show when={on.length > 0}>
          <For each={on}>{(r) => <>{'\u00A0 '}<span class="print-said-reaction">{r}</span></>}</For>
        </Show>
        <For each={d?.attachments ?? []}>{(a) => <div class="print-said-file">{`📎 ${a.name} (${fmtSize(a.size)})`}</div>}</For>
      </div>
    );
  };

  return (
    <>
      <h1 class="print-subject print-chat-name">{props.name ?? props.subject}</h1>
      <p class="print-people">
        <Show when={props.name}>{t('chat.subjectIs', { subject: props.subject })} · </Show>
        {people()}
      </p>
      <For each={days}>
        {(x) => (
          <section class="print-day">
            <h2>{x.day}</h2>
            <For each={x.said}>{(m) => <Said m={m} />}</For>
          </section>
        )}
      </For>
    </>
  );
}
