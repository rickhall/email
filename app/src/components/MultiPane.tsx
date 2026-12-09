import { createResource, For, onCleanup, Show } from 'solid-js';
import { api, events, type SelectionInfo } from '../api';
import { forwardAsAttachments } from '../lib/compose';
import { fmtSize } from '../lib/format';
import { DRAG } from '../lib/platform';
import { label, MOD } from '../lib/shortcuts';
import { conversationMode } from '../lib/actions';
import { folderById, picked, selectedFolderId, setPicked } from '../state';
import { HeaderActions, type ActionTarget } from './Actions';
import { MailIcon } from './Icons';
import { parts, t } from '../locales';

// In the reader's place while several rows are picked (⌘/Ctrl-click, ⇧-click, Select All):
// what's picked, and the actions for all of them at once (eM Client's).

/** How many subjects to list under the count. */
const LISTED = 40;

/** Several picked: what the buttons need to know, and with search results from several
 *  folders, which folder each is in ([folder, ids]). */
type Picked = SelectionInfo & { folderId: number; spread?: [number, number[]][] };

/** One selection's info from several folders' (in the order given). */
function merged(parts: SelectionInfo[]): SelectionInfo {
  const snoozes = parts.map((p) => p.snoozedUntil).filter((t): t is number => t != null);
  return {
    ids: parts.flatMap((p) => p.ids),
    anyUnread: parts.some((p) => p.anyUnread),
    allFlagged: parts.length > 0 && parts.every((p) => p.allFlagged),
    tagSets: parts.flatMap((p) => p.tagSets),
    snoozedUntil: snoozes.length ? Math.max(...snoozes) : null,
    size: parts.reduce((n, p) => n + p.size, 0),
    sizes: parts.flatMap((p) => p.sizes),
    subjects: parts.flatMap((p) => p.subjects),
  };
}

/** `search`: the rows picked are search results (messages), each acted on in the folder it
 *  shows in (`folderId`: the search's folder, null for all of them). */
export function MultiPane(props: { search?: { folderId: number | null } }) {
  const key = () => {
    const items = [...picked()];
    if (props.search) return { search: true as const, scope: props.search.folderId, items, threaded: false };
    const f = selectedFolderId();
    return f == null ? null : { search: false as const, folderId: f, items, threaded: conversationMode() };
  };
  const [info, { refetch }] = createResource(key, async (k): Promise<Picked | undefined> => {
    if (!k.search) return { ...(await api.selectionInfo(k.folderId, k.items, k.threaded)), folderId: k.folderId };
    const byFolder = new Map<number, number[]>();
    for (const [id, f] of await api.resultFolders(k.items, k.scope)) byFolder.set(f, [...(byFolder.get(f) ?? []), id]);
    const spread = [...byFolder];
    if (!spread.length) return undefined;
    const parts = await Promise.all(spread.map(([f, ids]) => api.selectionInfo(f, ids, false)));
    return { ...merged(parts), folderId: spread[0]![0], spread };
  });
  // Read, starred or tagged meanwhile: the bar follows.
  const un = events.onMessagesChanged(() => void refetch());
  onCleanup(() => void un.then((f) => f()));

  const target = (): ActionTarget | null => {
    const i = info.latest;
    const k = key();
    if (!i || !k || i.ids.length === 0) return null;
    const accountId = folderById(i.folderId)?.accountId;
    return {
      ids: i.ids,
      folderId: i.folderId,
      spread: i.spread,
      anyUnread: i.anyUnread,
      starId: null,
      starIds: i.ids,
      replyId: null,
      starred: i.allFlagged,
      advance: false,
      tagSets: i.tagSets,
      snoozedUntil: i.snoozedUntil,
      items: k.items,
      forwardAll: () =>
        accountId != null && forwardAsAttachments(accountId, i.ids.map((id, n) => ({ id, subject: i.subjects[n] ?? '', size: i.sizes[n] ?? 0 }))),
    };
  };
  const rows = () => picked().size;
  const conversations = () => conversationMode() && !props.search;

  return (
    <section class="reader multi-pane" aria-label={t('multiPane.label')} tabIndex={-1}>
      <header class="reader-band" data-tauri-drag-region={DRAG}>
        <h1 class="reader-subject">
          {conversations() ? t('multiPane.conversations', { count: rows() }) : t('multiPane.messages', { count: rows() })}
        </h1>
        <div class="band-meta" data-tauri-drag-region={DRAG}>
          <Show when={info.latest}>
            {(i) => (
              <span>
                <Show when={conversations()}>{t('multiPane.messagesIn', { count: i().ids.length })}</Show>
                {fmtSize(i().size)}
              </span>
            )}
          </Show>
          <HeaderActions target={target()} />
        </div>
      </header>
      <div class="multi-body">
        <MailIcon size={40} class="icon empty-icon" />
        <div class="multi-hint">
          {parts('multiPane.hint', { esc: <kbd>{label('Escape').join('')}</kbd>, mod: MOD })}
        </div>
        <Show when={info.latest}>
          {(i) => (
            <ul class="multi-list">
              <For each={i().subjects.slice(0, LISTED)}>{(s) => <li>{s || t('common.noSubject')}</li>}</For>
              <Show when={i().subjects.length > LISTED}>
                <li class="multi-more">{t('multiPane.more', { count: i().subjects.length - LISTED })}</li>
              </Show>
            </ul>
          )}
        </Show>
        <button class="link-btn" onClick={() => setPicked([])}>
          {t('multiPane.clear')}
        </button>
      </div>
    </section>
  );
}
