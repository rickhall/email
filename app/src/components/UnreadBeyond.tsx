import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { accountName, accounts, mutedAccount } from '../state';
import { fmtNum } from '../lib/format';
import { t } from '../locales';

/** The marks (see `unreadBeyond`) for a folder's row, button or an account's folded header: an
 *  Inbox's unread count, unless its account is muted. */
export function unreadMark(accountId: number, unread: number) {
  return unread > 0 && !mutedAccount(accountId) ? { 'data-unread': unread } : {};
}

/**
 * Unread mail in accounts scrolled out of the sidebar's or rail's sight: "↑ 3 unread" at the top
 * edge, "↓ 3 unread" at the bottom, over the list (it takes no room, so nothing moves when it
 * comes or goes). A click brings the nearest such account into view.
 *
 * What it counts is marked in the list: each element showing an account's Inbox count carries
 * `data-unread` (the count) and `data-account-id` (see `unreadMark`). An account is out of sight
 * when none of its marked elements is in view; muted accounts aren't marked (Next unread passes
 * them by too).
 */
export function unreadBeyond(props: { scroller: () => HTMLElement | undefined; compact?: boolean }) {
  type Side = { n: number; names: string[]; nearest: HTMLElement | null };
  const none: Side = { n: 0, names: [], nearest: null };
  const [above, setAbove] = createSignal<Side>(none);
  const [below, setBelow] = createSignal<Side>(none);
  let frame = 0;
  const measure = () => {
    frame = 0;
    const el = props.scroller();
    if (!el) return;
    const view = el.getBoundingClientRect();
    // By account: in view if any of its marks is; else above or below by its marks' place.
    const byAccount = new Map<string, { n: number; seen: boolean; up: HTMLElement | null; down: HTMLElement | null }>();
    for (const m of el.querySelectorAll<HTMLElement>('[data-unread][data-account-id]')) {
      const id = m.dataset.accountId!;
      const n = Number(m.dataset.unread) || 0;
      const r = m.getBoundingClientRect();
      const a = byAccount.get(id) ?? { n: 0, seen: false, up: null, down: null };
      a.n = Math.max(a.n, n);
      if (r.bottom <= view.top + 2) a.up = m;
      else if (r.top >= view.bottom - 2) a.down ??= m;
      else a.seen = true;
      byAccount.set(id, a);
    }
    const up: Side = { n: 0, names: [], nearest: null };
    const down: Side = { n: 0, names: [], nearest: null };
    const name = (id: string) => {
      const a = (accounts() ?? []).find((x) => String(x.id) === id);
      return a ? accountName(a) : '';
    };
    for (const [id, a] of byAccount) {
      if (a.seen || a.n === 0) continue;
      const side = a.up ? up : down;
      const at = (a.up ?? a.down)!;
      side.n += a.n;
      side.names.push(`${name(id)} (${fmtNum(a.n)})`);
      // The nearest: the lowest above, the highest below.
      const top = at.getBoundingClientRect().top;
      if (!side.nearest || (side === up ? top > side.nearest.getBoundingClientRect().top : top < side.nearest.getBoundingClientRect().top)) side.nearest = at;
    }
    setAbove(up);
    setBelow(down);
  };
  const soon = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  onMount(() => {
    const el = props.scroller();
    if (!el) return;
    el.addEventListener('scroll', soon, { passive: true });
    const resize = new ResizeObserver(soon);
    resize.observe(el);
    const changes = new MutationObserver(soon);
    changes.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-unread'] });
    soon();
    onCleanup(() => {
      el.removeEventListener('scroll', soon);
      resize.disconnect();
      changes.disconnect();
      if (frame) cancelAnimationFrame(frame);
    });
  });
  const pill = (side: () => Side, up: boolean) => (
    <div class="unread-beyond" classList={{ up, down: !up, compact: !!props.compact }}>
      <Show when={side().n > 0}>
        <button
          class="unread-beyond-pill"
          title={t(up ? 'sidebar.unreadAboveIn' : 'sidebar.unreadBelowIn', { accounts: side().names.join(', ') })}
          aria-label={t(up ? 'sidebar.unreadAbove' : 'sidebar.unreadBelow', { count: side().n })}
          onClick={() => side().nearest?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })}
        >
          {up ? '↑' : '↓'}
          <span class="unread-beyond-n">{props.compact ? (side().n > 99 ? '99+' : String(side().n)) : t('sidebar.unreadCount', { count: side().n })}</span>
        </button>
      </Show>
    </div>
  );
  return { top: pill(above, true), bottom: pill(below, false) };
}
