import { batch, onCleanup } from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import { api, events, type MessageSummary } from '../api';
import { t } from '../locales';

export const PAGE_SIZE = 200;

interface ListState<T> {
  /** null until the first page has answered. */
  total: number | null;
  pages: Record<number, T[] | undefined>;
  error: string | null;
  /** A reset() is in flight: the rows on screen belong to the previous source. */
  pending: boolean;
}

export interface MessageListHooks {
  /** After any page lands in the store. */
  onPageLoaded?: () => void;
  /** Right before a `messages-changed` invalidation (capture scroll anchors here). */
  onInvalidate?: () => void;
  /** Right after a reset() result has been applied (same task, before paint). */
  onReset?: () => void;
}

export type PageFetcher<T> = (offset: number, limit: number) => Promise<{ total: number; items: T[] }>;

/**
 * Lazily paged, offset-keyed list (messages or threads) for one folder.
 * Must be created inside a reactive owner (component) — it subscribes to
 * `messages-changed` and cleans up with the owner.
 */
export function createPagedList<T extends { id: number }>(
  folderId: number | null,
  initialFetcher: PageFetcher<T>,
  hooks: MessageListHooks = {},
) {
  const [state, setState] = createStore<ListState<T>>({ total: null, pages: {}, error: null, pending: false });
  let fetcher = initialFetcher;
  /** true while a reset() is waiting for its first page; old rows stay on screen meanwhile */
  let resetting = false;
  /** generation bumps on reset (another source) so late responses from before are dropped */
  let gen = 0;
  const inflight = new Map<number, number>();
  /** Pages changed again while their fetch was in flight: fetched once more when it lands. */
  const stale = new Set<number>();
  /** The pages of the rows on screen. */
  let visPages: number[] = [0];
  let disposed = false;

  const pageOf = (i: number) => Math.floor(i / PAGE_SIZE);

  async function fetchPage(p: number) {
    const g = gen;
    inflight.set(p, g);
    try {
      const res = await fetcher(p * PAGE_SIZE, PAGE_SIZE);
      if (disposed || g !== gen) return;
      batch(() => {
        setState('error', null);
        if (res.total !== state.total) {
          setState('total', res.total);
          // Drop pages that now lie past the end.
          const maxPage = pageOf(Math.max(0, res.total - 1));
          setState(
            'pages',
            produce((pages) => {
              for (const k of Object.keys(pages)) if (Number(k) > maxPage) delete pages[Number(k)];
            }),
          );
        }
        setState('pages', p, reconcile(res.items, { key: 'id' }) as never);
      });
      hooks.onPageLoaded?.();
    } catch (e) {
      if (!disposed && g === gen) {
        console.error('list_messages failed', e);
        setState('error', typeof e === 'string' ? e : t('messageList.couldNotLoad'));
      }
    } finally {
      if (inflight.get(p) === g) {
        inflight.delete(p);
        if (stale.delete(p) && !disposed) void fetchPage(p);
      }
    }
  }

  function ensure(p: number) {
    if (p < 0 || resetting) return;
    if (state.total != null && p * PAGE_SIZE >= Math.max(state.total, 1)) return;
    if (state.pages[p] !== undefined || inflight.has(p)) return;
    void fetchPage(p);
  }

  function visiblePages(): number[] {
    return visPages;
  }

  /** Called by the view whenever the rows it renders change: their indexes. Only their pages
   *  are fetched (and kept on a refresh), not every page between the first and the last: with
   *  collapsed groups on screen, those can span most of the folder. */
  function setVisibleRows(rows: number[]) {
    const pages = [...new Set(rows.filter((i) => i >= 0).map(pageOf))].sort((a, b) => a - b);
    visPages = pages.length ? pages : [0];
    for (const p of visPages) ensure(p);
  }

  /** Data changed underneath us: refetch what's on screen, forget the rest. Keeps stale rows visible meanwhile. */
  function invalidate() {
    if (resetting) {
      reset(fetcher); // the pending reset would be stale; restart it
      return;
    }
    hooks.onInvalidate?.();
    const keep = new Set(visiblePages());
    setState(
      'pages',
      produce((pages) => {
        for (const k of Object.keys(pages)) if (!keep.has(Number(k))) delete pages[Number(k)];
      }),
    );
    // A page already being fetched isn't dropped and fetched again: its answer is newer than
    // what's on screen and is shown when it comes, then fetched once more. (Dropping it, a
    // sync reporting changes faster than a fetch takes, as after days away, kept the list on
    // what it showed at launch.)
    for (const p of keep) {
      if (inflight.has(p)) stale.add(p);
      else void fetchPage(p);
    }
  }

  /**
   * Switch to a new source (e.g. a new search query) without flicker: keep showing the
   * current rows and total until the new first page arrives, then swap everything in one
   * batch. Older responses are dropped.
   */
  function reset(next: PageFetcher<T>) {
    fetcher = next;
    gen++;
    inflight.clear();
    stale.clear();
    resetting = true;
    setState('pending', true);
    const g = gen;
    next(0, PAGE_SIZE).then(
      (res) => {
        if (disposed || g !== gen) return;
        resetting = false;
        batch(() => {
          setState('pages', reconcile({ 0: res.items } as Record<number, T[] | undefined>, { key: 'id' }));
          setState('total', res.total);
          setState('error', null);
          setState('pending', false);
          hooks.onReset?.();
        });
      },
      (e) => {
        if (disposed || g !== gen) return;
        resetting = false;
        console.error('list reset failed', e);
        batch(() => {
          setState('error', typeof e === 'string' ? e : t('messageList.couldNotLoad'));
          setState('pending', false);
        });
      },
    );
  }

  /**
   * Drop rows locally, ahead of the refetch that will confirm it (own actions: the row goes
   * and the rows below move up in the same update). Rows shift up within the run of loaded
   * pages holding them; later pages are forgotten (refetched when shown). Returns how many went.
   */
  function remove(ids: ReadonlySet<number>): number {
    const keys = Object.keys(state.pages)
      .map(Number)
      .filter((k) => state.pages[k] !== undefined)
      .sort((a, b) => a - b);
    let removed = 0;
    batch(() => {
      setState(
        'pages',
        produce((pages) => {
          for (let i = 0; i < keys.length; ) {
            // a run of consecutive loaded pages
            let j = i;
            while (j + 1 < keys.length && keys[j + 1] === keys[j]! + 1) j++;
            const run = keys.slice(i, j + 1);
            if (removed > 0) {
              // shifted by earlier removals, with unknown rows moving in from the gap
              for (const k of run) delete pages[k];
            } else {
              const rows = run.flatMap((k) => pages[k]!);
              const kept = rows.filter((r) => !ids.has(r.id));
              removed = rows.length - kept.length;
              if (removed > 0) run.forEach((k, n) => (pages[k] = kept.slice(n * PAGE_SIZE, (n + 1) * PAGE_SIZE)));
            }
            i = j + 1;
          }
        }),
      );
      if (removed > 0 && state.total != null) setState('total', Math.max(0, state.total - removed));
    });
    return removed;
  }

  /** Put a row back at `index` (undo of `remove`), the same way. False if its page isn't loaded. */
  function insert(item: T, index: number): boolean {
    const p = pageOf(index);
    if (state.pages[p] === undefined || indexOfId(item.id) >= 0) return false;
    const keys = Object.keys(state.pages)
      .map(Number)
      .filter((k) => state.pages[k] !== undefined)
      .sort((a, b) => a - b);
    batch(() => {
      setState(
        'pages',
        produce((pages) => {
          let lo = p;
          let hi = p;
          while (pages[lo - 1] !== undefined) lo--;
          while (pages[hi + 1] !== undefined) hi++;
          const run = keys.filter((k) => k >= lo && k <= hi);
          const rows = run.flatMap((k) => pages[k]!);
          rows.splice(index - lo * PAGE_SIZE, 0, item);
          // the run's last row moves into an unloaded page: dropped, refetched with it
          run.forEach((k, n) => (pages[k] = rows.slice(n * PAGE_SIZE, (n + 1) * PAGE_SIZE)));
          for (const k of keys) if (k > hi) delete pages[k];
        }),
      );
      if (state.total != null) setState('total', state.total + 1);
    });
    return true;
  }

  function row(i: number): T | undefined {
    return state.pages[pageOf(i)]?.[i % PAGE_SIZE];
  }

  /** Index of a loaded message, or -1. Untracked-ish linear scan over loaded pages only. */
  function indexOfId(id: number): number {
    for (const [k, page] of Object.entries(state.pages)) {
      if (!page) continue;
      const j = page.findIndex((m) => m.id === id);
      if (j >= 0) return Number(k) * PAGE_SIZE + j;
    }
    return -1;
  }

  /** The row at `i`, fetching just its page if needed (undefined if gone/superseded). */
  async function rowAt(i: number): Promise<T | undefined> {
    const p = pageOf(i);
    if (state.pages[p] === undefined && !disposed) await fetchPage(p);
    return row(i);
  }

  const unlistenP = events.onMessagesChanged(({ folderIds }) => {
    // folderId null = results span folders (search): any change may affect them.
    if (folderId == null || folderIds.includes(folderId)) invalidate();
  });
  // Subscribing takes a round trip, and the first page is fetched meanwhile: a change in between
  // would never be heard (right after launch, the Inbox's new mail arrives just then). Look
  // again once listening.
  void unlistenP.then(() => {
    if (!disposed) invalidate();
  });
  onCleanup(() => {
    disposed = true;
    void unlistenP.then((un) => un());
  });

  // Kick off the first page immediately.
  ensure(0);

  return {
    state,
    row,
    indexOfId,
    setVisibleRows,
    invalidate,
    remove,
    insert,
    reset,
    rowAt,
  };
}

export function createMessageList(folderId: number, hooks: MessageListHooks = {}) {
  return createPagedList<MessageSummary>(
    folderId,
    (offset, limit) => api.listMessages(folderId, offset, limit).then((r) => ({ total: r.total, items: r.messages })),
    hooks,
  );
}


export type MessageListModel = ReturnType<typeof createMessageList>;
