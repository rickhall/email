import { createSignal, For, onMount, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import {
  accounts,
  ALL_SEARCH_FIELDS,
  folderById,
  SEARCH_FIELDS,
  searchFields,
  searchHeaders,
  searchScope,
  selectedFolderId,
  setSearchFields,
  setSearchHeaders,
  setSearchScope,
  toggleSearchField,
  type SearchScope,
} from '../state';
import { platform } from '../lib/platform';
import { placeNear, useDismiss } from './Actions';
import { CheckIcon, FunnelIcon } from './Icons';

// The search options, in one menu behind an icon after the search field: where to look (All
// accounts, All folders, the current folder), what plain words are matched in (Match in: any
// of them together; it stays open while ticking, ⌥/Alt-click ticks only that one, Everything
// ticks them all or unticks them all, Headers with them; Headers, off to begin with, adds every
// header's name and value, as X-Mailer or a calendar's: ⌥/Alt-click looks only there). The funnel is accent-colored while Match in narrows
// the search. (Unread, starred and with attachments only are View options › Show,
// which the results' header has as a folder's does.)

const MENU_W = 230;
const ALT = platform === 'macos' ? '⌥' : 'Alt';

const multi = () => (accounts()?.length ?? 0) > 1;
const scope = (): SearchScope => (searchScope() === 'accounts' && !multi() ? 'all' : searchScope());
const folderName = () => folderById(selectedFolderId())?.displayName ?? 'This folder';
export const scopeLabel = () => (scope() === 'accounts' ? 'All accounts' : scope() === 'all' ? 'All folders' : folderName());
const allFields = () => ALL_SEARCH_FIELDS.every((f) => searchFields().includes(f));
/** Match in › Headers is ticked. */
const headersShown = () => searchHeaders();
/** The fields that stay ticked when Headers is ticked or unticked. */
const fieldsBesideHeaders = () => searchFields();
/** What plain words are matched in: "Everything", the fields ticked ("Subject, Sender"), or
 *  with most of them ticked, those that aren't ("All but Text"); "Nothing". */
export const fieldsLabel = (): string => {
  const on = SEARCH_FIELDS.filter((f) => searchFields().includes(f.field)).map((f) => f.label);
  const off = SEARCH_FIELDS.filter((f) => !searchFields().includes(f.field)).map((f) => f.label);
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
  const item = (role: 'menuitemradio' | 'menuitemcheckbox', on: () => boolean, label: string, title: string, pick: (e: MouseEvent) => void, mark: () => JSX.Element) => (
    <button role={role} aria-checked={on()} class="vm-item" title={title} onClick={pick}>
      <span class="vm-check" classList={{ on: on(), radio: role === 'menuitemradio' }} aria-hidden="true">
        <Show when={on()}>{mark()}</Show>
      </span>
      <span class="vm-label">{label}</span>
    </button>
  );
  const radio = (value: SearchScope, label: string, title: string) =>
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
        {radio('folder', folderName(), 'Only this folder')}
        <div class="vm-sep" />
        <div class="vm-section">Match in</div>
        {check(allFields, 'Everything', 'Look for plain words everywhere, the headers too (again: nowhere, to tick one or two)', () => {
          // The headers with the rest: on with them, off with them.
          const on = !allFields();
          setSearchFields(on ? ALL_SEARCH_FIELDS : []);
          setSearchHeaders(on);
        })}
        <For each={SEARCH_FIELDS}>
          {(f) =>
            check(
              () => searchFields().includes(f.field),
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
          `Also match plain words in every header, as X-Mailer or a calendar's · ${ALT}-click: only the headers`,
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
