import { createSignal, For, onMount, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import {
  accounts,
  ALL_SEARCH_FIELDS,
  folderById,
  SEARCH_FIELDS,
  searchScopeNow,
  searchFieldsNow,
  activeSearchView,
  selectedFolderId,
  setSearchFields,
  setSearchHeaders,
  setSearchScope,
  toggleSearchField,
  type SearchScope,
} from '../state';
import { platform } from '../lib/platform';
import { placeNear, useDismiss } from './Actions';
import type { SearchField } from '../api';
import { CheckIcon, FunnelIcon } from './Icons';

// The search options, in one menu behind an icon after the search field: where to look (All
// accounts, All folders, the current folder), what plain words are matched in (Match in: any
// of them together; it stays open while ticking, ⌥/Alt-click ticks only that one, Everything
// ticks the usual five or unticks them; Headers, a box of its own, off to begin with, adds the
// headers' names and values, as X-Mailer or a calendar's: ⌥/Alt-click looks only there). The funnel is accent-colored while Match in narrows
// the search. (Unread, starred and with attachments only are View options › Show,
// which the results' header has as a folder's does.)

const MENU_W = 230;
const ALT = platform === 'macos' ? '⌥' : 'Alt';

const multi = () => (accounts()?.length ?? 0) > 1;
const scope = (): SearchScope => (searchScopeNow() === 'accounts' && !multi() ? 'all' : searchScopeNow());
const folderName = () => folderById(activeSearchView()?.folderId ?? selectedFolderId())?.displayName ?? 'This folder';
/** The fields plain words are matched in now (a saved search's own, else as chosen). */
const fieldsShown = (): SearchField[] => searchFieldsNow() ?? ALL_SEARCH_FIELDS;
export const scopeLabel = () => (scope() === 'accounts' ? 'All accounts' : scope() === 'all' ? 'All folders' : folderName());
const allFields = () => ALL_SEARCH_FIELDS.every((f) => fieldsShown().includes(f));
/** Match in › Headers is ticked: a saved search's own, while one is open. */
const headersShown = () => (searchFieldsNow() ?? []).includes('headers');
/** The fields that stay ticked when Headers is ticked or unticked (a saved search's become the
 *  search's, as ticking another box does). */
const fieldsBesideHeaders = () => fieldsShown().filter((f) => f !== 'headers');
/** What plain words are matched in: "Everything", the fields ticked ("Subject, Sender"), or
 *  with most of them ticked, those that aren't ("All but Text"); "Nothing". */
export const fieldsLabel = (): string => {
  const on = SEARCH_FIELDS.filter((f) => fieldsShown().includes(f.field)).map((f) => f.label);
  const off = SEARCH_FIELDS.filter((f) => !fieldsShown().includes(f.field)).map((f) => f.label);
  const fields = !off.length ? 'Everything' : !on.length ? '' : on.length > off.length ? `All but ${off.join(', ')}` : on.join(', ');
  if (headersShown()) return fields ? `${fields}, Headers` : 'Headers';
  return fields || 'Nothing';
};
/** The search field's placeholder: what a search will look through, before typing. */
export const searchPlaceholder = () => `Search ${scope() === 'folder' ? folderName() : scopeLabel().toLowerCase()} · ${fieldsLabel().toLowerCase()}`;
/** Match in isn't the usual (Everything, no headers): the funnel is accent-colored (the line
 *  over the results and the placeholder say how). */
const narrowed = () => !allFields() || headersShown();

export function SearchOptions() {
  const [anchor, setAnchor] = createSignal<HTMLElement | null>(null);
  return (
    <>
      <button
        class="icon-btn search-opts"
        classList={{ 'menu-target': !!anchor(), narrowed: narrowed() }}
        aria-label="Search options"
        aria-haspopup="menu"
        aria-expanded={!!anchor()}
        title={`Search options: ${scopeLabel()}${allFields() ? '' : ', some fields'}${headersShown() ? ', headers' : ''}`}
        onClick={(e) => setAnchor(anchor() ? null : e.currentTarget)}
      >
        <FunnelIcon />
      </button>
      <Show when={anchor()}>
        {(a) => (
          <OptionsMenu
            anchor={a()}
            onClose={(refocus) => {
              const el = a();
              setAnchor(null);
              if (refocus) el.focus();
            }}
          />
        )}
      </Show>
    </>
  );
}

function OptionsMenu(props: { anchor: HTMLElement; onClose: (refocus: boolean) => void }) {
  let el: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal(placeNear(props.anchor, MENU_W, 360));
  const reposition = () => {
    const r = props.anchor.getBoundingClientRect();
    const p = placeNear(props.anchor, MENU_W, el?.offsetHeight || 360);
    // Under the button, its right edge at the button's (it's at the band's right).
    setPos({ ...p, left: Math.max(8, Math.min(window.innerWidth - MENU_W - 8, r.right - MENU_W)) });
  };
  useDismiss(() => el, props.anchor, () => props.onClose(false), reposition);
  onMount(() =>
    queueMicrotask(() => {
      reposition();
      el?.querySelector<HTMLElement>('.vm-item')?.focus();
    }),
  );
  // `label` read inside, so a label that changes (the folder's) doesn't make a new item, which
  // would lose the focus (and Esc then goes to the search field).
  const item = (role: 'menuitemradio' | 'menuitemcheckbox', on: () => boolean, label: string | (() => string), title: string, pick: (e: MouseEvent) => void, mark: () => JSX.Element) => (
    <button role={role} aria-checked={on()} class="vm-item" title={title} onClick={pick}>
      <span class="vm-check" classList={{ on: on(), radio: role === 'menuitemradio' }} aria-hidden="true">
        <Show when={on()}>{mark()}</Show>
      </span>
      <span class="vm-label">{typeof label === 'function' ? label() : label}</span>
    </button>
  );
  const radio = (value: SearchScope, label: string | (() => string), title: string) =>
    item('menuitemradio', () => scope() === value, label, title, () => setSearchScope(value), () => <span class="vm-dot" />);
  const check = (on: () => boolean, label: string, title: string, pick: (e: MouseEvent) => void) =>
    item('menuitemcheckbox', on, label, title, pick, () => <CheckIcon size={11} />);
  return (
    <Portal>
      <div
        ref={el}
        class="view-menu match-menu search-opts-menu"
        role="menu"
        aria-label="Search options"
        style={{ left: `${pos().left}px`, top: `${pos().top}px`, right: 'auto', width: `${MENU_W}px` }}
        onKeyDown={(e) => {
          e.stopPropagation();
          const list = [...(el?.querySelectorAll<HTMLElement>('.vm-item') ?? [])];
          const i = list.indexOf(document.activeElement as HTMLElement);
          if (e.key === 'Escape') {
            e.preventDefault();
            props.onClose(true);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
          }
        }}
      >
        <div class="vm-section">Search in</div>
        <Show when={multi()}>{radio('accounts', 'All accounts', "Every account's mail")}</Show>
        {radio('all', 'All folders', "This account's folders")}
        {radio('folder', folderName, 'Only this folder')}
        <div class="vm-sep" />
        <div class="vm-section">Match in</div>
        {/* The usual five: Headers is asked for on its own (it stays as it is). */}
        {check(allFields, 'Everything', 'Look for plain words in all of these but the headers (again: in none, to tick one or two)', () =>
          setSearchFields(allFields() ? [] : ALL_SEARCH_FIELDS),
        )}
        <For each={SEARCH_FIELDS}>
          {(f) =>
            check(
              () => fieldsShown().includes(f.field),
              f.label,
              `Match plain words in ${f.label.toLowerCase()} · ${ALT}-click: only ${f.label.toLowerCase()}`,
              (e) => {
                if (e.altKey) setSearchHeaders(false);
                toggleSearchField(f.field, e.altKey);
              },
            )
          }
        </For>
        {check(
          headersShown,
          'Headers',
          `Also match plain words in the headers, as X-Mailer or a calendar's (not signatures or servers' trail) · ${ALT}-click: only the headers`,
          (e) => {
            const on = !headersShown();
            setSearchFields(e.altKey ? [] : fieldsBesideHeaders());
            setSearchHeaders(e.altKey || on);
          },
        )}
      </div>
    </Portal>
  );
}
