import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { api, type ListSort } from '../api';
import {
  conversationScope,
  includeTrash,
  listSort,
  senderPane,
  setSenderPane,
  setConversationScope,
  setIncludeTrash,
  setViewSort,
  viewSort,
  setThreaded,
  viewFilter,
  setViewFilter,
  NO_FILTER,
  filterOn,
  threaded,
  threadedPref,
  searchActive,
} from '../state';

/** Group by conversation on or off from its shortcut (⌘/Ctrl+T, the macOS menu's too): said in a
 *  toast with Undo, as it changes the whole list (and chats show as single messages) and is easy
 *  to press by mistake, as a new tab in another app. The View menu's checkbox says it itself. */
export function toggleThreadedByKey(): void {
  const was = threadedPref();
  setThreaded(!was);
  showToast({
    kind: 'ok',
    text: was ? t('messageList.groupedOff') : t('messageList.groupedOn'),
    action: { label: t('common.undo'), run: () => setThreaded(was) },
  });
}

const SORTS: { id: ListSort; label: string; title: string }[] = [
  { id: 'received', label: t('viewMenu.sorts.received.label'), title: t('viewMenu.sorts.received.title') },
  { id: 'from', label: t('viewMenu.sorts.from.label'), title: t('viewMenu.sorts.from.title') },
  { id: 'to', label: t('viewMenu.sorts.to.label'), title: t('viewMenu.sorts.to.title') },
  { id: 'size', label: t('viewMenu.sorts.size.label'), title: t('viewMenu.sorts.size.title') },
];
import { CheckIcon, SlidersIcon } from './Icons';
import { senderPictures, setSenderPictures } from '../lib/senderIcons';
import { hint } from '../lib/shortcuts';
import { openShortcuts } from './ShortcutsSheet';
import { openSettings } from './Settings';
import { foldAllGroups } from '../lib/groupFolding';
import { platform } from '../lib/platform';
import { t } from '../locales';
import { showToast } from './Toast';

/** Collapse / expand all groups from a group's arrow. */
const ALT_CLICK = t('viewMenu.altClick', { alt: platform === 'macos' ? '⌥' : 'Alt' });

/** Why the conversation choices are off while searching. */
const SEARCH_ORDER = t('viewMenu.searchOrder');

// Module-level so the menu stays open while the list remounts on "Group by conversation".
const [open, setOpen] = createSignal(false);
const [pos, setPos] = createSignal<{ top: number; right: number }>({ top: 0, right: 0 });

/** The button it opened from: the folder's header or the search results' (the folder's stays
 *  mounted, hidden, during a search). */
let anchor: HTMLElement | null = null;
function place() {
  const btn = anchor?.isConnected ? anchor : document.querySelector<HTMLElement>('.list-layer:not(.hidden) .view-menu-btn');
  if (!btn) return;
  const r = btn.getBoundingClientRect();
  setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
}

/** "View" menu: app-wide list/conversation display settings. Overlay only — no layout shift. */
export function ViewMenuButton() {
  return (
    <button
      class="icon-btn toggle view-menu-btn"
      classList={{ open: open() }}
      aria-haspopup="menu"
      aria-expanded={open()}
      title={t('viewMenu.label')}
      aria-label={t('viewMenu.label')}
      onClick={(e) => {
        anchor = e.currentTarget;
        place();
        setOpen((v) => !v);
      }}
    >
      <SlidersIcon />
    </button>
  );
}

function Check(props: { on: boolean; radio?: boolean }) {
  return (
    <span class="vm-check" classList={{ on: props.on, radio: !!props.radio }} aria-hidden="true">
      <Show when={props.on}>{props.radio ? <span class="vm-dot" /> : <CheckIcon size={11} />}</Show>
    </span>
  );
}

export function ViewMenuPopover() {
  let el: HTMLDivElement | undefined;
  createEffect(() => {
    if (!open()) return;
    place();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (el?.contains(t) || t.closest?.('.view-menu-btn')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('resize', place);
    // Clicks in the email body (an iframe) only show up as the window losing focus.
    const onBlur = () => setOpen(false);
    window.addEventListener('blur', onBlur);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      window.removeEventListener('resize', place);
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey, true);
    });
  });

  return (
    <Show when={open()}>
      <Portal>
        <div
          ref={el}
          class="view-menu"
          role="menu"
          aria-label={t('viewMenu.label')}
          style={{ top: `${pos().top}px`, right: `${pos().right}px` }}
        >
          <div class="vm-section">{t('viewMenu.sortBy')}</div>
          <For each={SORTS}>
            {(s) => (
              <button
                role="menuitemradio"
                aria-checked={viewSort() === s.id}
                class="vm-item"
                title={s.title}
                onClick={() => setViewSort(s.id)}
              >
                <Check on={viewSort() === s.id} radio />
                <span class="vm-label">{s.label}</span>
              </button>
            )}
          </For>
          {/* The list's group headers, all at once (one: its arrow; all: ⌥-click one). */}
          <div class="vm-sep" />
          <button role="menuitem" class="vm-item" title={t('viewMenu.collapseAllTitle', { click: ALT_CLICK })} onClick={() => foldAllGroups(true)}>
            <span class="vm-check" aria-hidden="true" />
            <span class="vm-label">{t('viewMenu.collapseAll')}</span>
            <kbd>{ALT_CLICK}</kbd>
          </button>
          <button role="menuitem" class="vm-item" title={t('viewMenu.expandAllTitle', { click: ALT_CLICK })} onClick={() => foldAllGroups(false)}>
            <span class="vm-check" aria-hidden="true" />
            <span class="vm-label">{t('viewMenu.expandAll')}</span>
            <kbd>{ALT_CLICK}</kbd>
          </button>
          <div class="vm-sep" />
          <button
            role="menuitemcheckbox"
            aria-checked={senderPictures()}
            class="vm-item"
            title={t('viewMenu.senderPicturesTitle')}
            onClick={() => setSenderPictures(!senderPictures())}
          >
            <Check on={senderPictures()} />
            <span class="vm-label">{t('viewMenu.senderPictures')}</span>
          </button>
          <div class="vm-sep" />
          <div class="vm-section">{t('viewMenu.show')}</div>
          <For each={[null, false, true] as const}>
            {(read) => (
              <button
                role="menuitemradio"
                aria-checked={viewFilter().read === read}
                class="vm-item"
                onClick={() => setViewFilter({ ...viewFilter(), read })}
              >
                <Check on={viewFilter().read === read} radio />
                <span class="vm-label">{read == null ? t('viewMenu.readAndUnread') : read ? t('viewMenu.readOnly') : t('viewMenu.unreadOnly')}</span>
              </button>
            )}
          </For>
          <button
            role="menuitemcheckbox"
            aria-checked={viewFilter().flagged}
            class="vm-item"
            onClick={() => setViewFilter({ ...viewFilter(), flagged: !viewFilter().flagged })}
          >
            <Check on={viewFilter().flagged} />
            <span class="vm-label">{t('viewMenu.starredOnly')}</span>
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={viewFilter().attachments}
            class="vm-item"
            onClick={() => setViewFilter({ ...viewFilter(), attachments: !viewFilter().attachments })}
          >
            <Check on={viewFilter().attachments} />
            <span class="vm-label">{t('viewMenu.attachmentsOnly')}</span>
          </button>
          <Show when={filterOn(viewFilter())}>
            <button role="menuitem" class="vm-item" onClick={() => setViewFilter(NO_FILTER)}>
              <span class="vm-check" aria-hidden="true" />
              <span class="vm-label">{t('viewMenu.showAll')}</span>
            </button>
          </Show>
          <div class="vm-sep" />
          <button
            role="menuitemcheckbox"
            aria-checked={threaded()}
            aria-disabled={listSort() !== 'received' || searchActive()}
            class="vm-item"
            classList={{ disabled: listSort() !== 'received' || searchActive() }}
            title={
              searchActive()
                ? SEARCH_ORDER
                : listSort() !== 'received'
                ? t('viewMenu.threadedOff')
                : undefined
            }
            onClick={() => listSort() === 'received' && !searchActive() && setThreaded(!threadedPref())}
          >
            <Check on={threaded()} />
            <span class="vm-label">{t('viewMenu.threaded')}</span>
            <kbd>{hint('threaded')}</kbd>
          </button>
          <div class="vm-sep" />
          <div class="vm-section">{t('viewMenu.conversationsShow')}</div>
          <button
            role="menuitemradio"
            aria-checked={conversationScope() === 'folder'}
            aria-disabled={searchActive()}
            class="vm-item"
            classList={{ disabled: searchActive() }}
            title={searchActive() ? SEARCH_ORDER : undefined}
            onClick={() => !searchActive() && setConversationScope('folder')}
          >
            <Check on={conversationScope() === 'folder'} radio />
            <span class="vm-label">{t('viewMenu.thisFolder')}</span>
            <kbd>{hint('scope')}</kbd>
          </button>
          <button
            role="menuitemradio"
            aria-checked={conversationScope() === 'all'}
            aria-disabled={searchActive()}
            class="vm-item"
            classList={{ disabled: searchActive() }}
            title={searchActive() ? SEARCH_ORDER : undefined}
            onClick={() => !searchActive() && setConversationScope('all')}
          >
            <Check on={conversationScope() === 'all'} radio />
            <span class="vm-label">{t('viewMenu.allMail')}</span>
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={includeTrash()}
            aria-disabled={searchActive()}
            class="vm-item"
            classList={{ disabled: searchActive() }}
            title={searchActive() ? SEARCH_ORDER : t('viewMenu.includeTrashTitle')}
            onClick={() => !searchActive() && setIncludeTrash(!includeTrash())}
          >
            <Check on={includeTrash()} />
            <span class="vm-label">{t('viewMenu.includeTrash')}</span>
          </button>
          <div class="vm-sep" />
          <button
            role="menuitemcheckbox"
            aria-checked={senderPane()}
            class="vm-item"
            title={t('viewMenu.senderPanelTitle')}
            onClick={() => setSenderPane(!senderPane())}
          >
            <Check on={senderPane()} />
            <span class="vm-label">{t('viewMenu.senderPanel')}</span>
            <kbd>{hint('sender')}</kbd>
          </button>
          <div class="vm-sep" />
          <button
            role="menuitem"
            class="vm-item"
            onClick={() => {
              setOpen(false);
              openShortcuts();
            }}
          >
            <span class="vm-check" aria-hidden="true" />
            <span class="vm-label">{t('viewMenu.shortcuts')}</span>
            <kbd>{hint('shortcuts')}</kbd>
          </button>
          <button
            role="menuitem"
            class="vm-item"
            onClick={() => {
              setOpen(false);
              openSettings();
            }}
          >
            <span class="vm-check" aria-hidden="true" />
            <span class="vm-label">{t('viewMenu.settings')}</span>
            <kbd>{hint('settings')}</kbd>
          </button>
          <Show when={platform !== 'macos'}>
            <div class="vm-sep" />
            <button
              role="menuitem"
              class="vm-item"
              onClick={() => {
                setOpen(false);
                void api.quitApp();
              }}
            >
              <span class="vm-check" aria-hidden="true" />
              <span class="vm-label">{t('viewMenu.quit')}</span>
              <kbd>{hint('quit')}</kbd>
            </button>
          </Show>
        </div>
      </Portal>
    </Show>
  );
}
