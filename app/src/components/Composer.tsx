import { Select } from './Select';
import { createEffect, createMemo, createSelector, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type { JSX } from 'solid-js';
import { Editor, Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Image from '@tiptap/extension-image';
import CodeBlock from '@tiptap/extension-code-block';
import Heading from '@tiptap/extension-heading';
import { Color, FontFamily, TextStyle } from '@tiptap/extension-text-style';
import Highlight from '@tiptap/extension-highlight';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { mergeAttributes } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { DOMParser as PMDOMParser, Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { pastedPictures, scalePicture } from '../lib/pictures';
import { autoLinks } from '../lib/textParts';
import { CELL_STYLE, HEAD_STYLE, TABLE_STYLE, withoutLayoutTables } from '../lib/tables';
import type { Addr, DirectoryPerson } from '../api';
import { accounts } from '../state';
import {
  addFiles,
  attachedBytes,
  closeUnchanged,
  compose,
  deleteAndClose,
  discardChanges,
  editing,
  hasContent,
  isAddress,
  parseAddresses,
  saveAndClose,
  send,
  leave,
  leaving,
  takeBack,
  unscheduleAndClose,
  taking,
  untouchedQuote,
  updateCompose,
  type ComposeState,
} from '../lib/compose';
import { switchRecipients, type ReplyRecipients } from '../lib/recipients';
import { api } from '../api';
import { clipboardText, onCloseRequested, onFileDrop, pickFiles, setWindowTitle } from '../lib/windows';
import { GMAIL_LIMIT } from '../lib/compose';
import { MOD } from '../lib/shortcuts';
import { DRAG, platform } from '../lib/platform';
import { confirmDialog } from './Actions';
import { fmtSendAt } from '../lib/format';
import { SendLaterMenu } from './Snooze';
import { ChevronIcon, ClockIcon, CloseIcon, ForwardIcon, HighlighterIcon, LinkIcon, MailIcon, PaperclipIcon, ReplyAllIcon, ReplyIcon, SmileIcon, TableIcon, TrashIcon } from './Icons';
import { AutoHeightFrame } from './AutoHeightFrame';
import { buildSrcdoc } from './Reader';
import { fmtSize } from '../lib/format';
import { showToast } from './Toast';
import { defaultSignature, loadSignatures, signatureById, sigs } from '../lib/signatures';
import { directoryFor, enough, searchDirectory, stillMatches } from '../lib/directory';
import { googleStatus, reloadGoogleStatus } from '../lib/googleContacts';
import { identities, identityById, loadIdentities } from '../lib/identities';
import { AiPanel } from './AiPanel';
import { Modal } from './Modal';
import { QuoteBlock, blockId, lettingGo, quoteStart } from './QuoteBlock';
import { splitQuote } from '../lib/quoteBlocks';
import { t } from '../locales';
import { EmojiPicker } from './EmojiPicker';
import { createEmojiSuggest } from './EmojiSuggest';
import { namedEmoji, rememberEmoji } from '../lib/emoji';
import { TableMenu } from './TableMenu';

/** The quoted original under the text: read-only, at the composer's margins. */
const QUOTE_FRAME_CSS = 'html{overflow-y:hidden}body{padding:0 0 12px}';

// ------------------------------------------------------------- address field

/** A chip as text for editing: "Name <addr>" or the address. */
const chipText = (a: Addr) => (a.name ? `${a.name} <${a.addr}>` : a.addr);

/** To/Cc/Bcc: typed addresses become chips on Enter, comma, semicolon, Tab or leaving the field
 *  (Enter with nothing typed goes on to the next field); Backspace or ← at the start picks the
 *  chip before (Backspace or Delete again removes it, a double-click or Enter edits it);
 *  people from your mail, then the From account's company directory if it's turned on, are
 *  suggested as you type (↑/↓, Enter or Tab to pick, Esc to close,
 *  Shift+Delete or × to stop suggesting one). */
function AddressField(props: {
  label: string;
  list: Addr[];
  onChange: (l: Addr[]) => void;
  /** the From account */
  account: number;
  autofocus?: boolean;
  /** what's typed but not (yet) a chip, for Send to check */
  onTyping?: (text: string, focus: () => void) => void;
}) {
  let input!: HTMLInputElement;
  const [text, setTextRaw] = createSignal('');
  const setText = (t: string) => {
    setTextRaw(t);
    props.onTyping?.(t, () => input.focus());
  };
  /** Left with text that isn't an address: shown in red, still editable. */
  const [invalid, setInvalid] = createSignal(false);
  /** Where the text goes back in: the chip being edited keeps its place (null = at the end).
   *  The input moves there with CSS `order`, so it's the same element and keeps focus. */
  const [at, setAt] = createSignal<number | null>(null);
  const insertAt = () => Math.min(at() ?? props.list.length, props.list.length);
  /** The chip picked (by Backspace, ← or a click), as a character before the cursor would be:
   *  the next Backspace or Delete removes it. Focus stays in the input, which takes the keys. */
  const [picked, setPicked] = createSignal<number | null>(null);
  const remove = (i: number) => {
    props.onChange(props.list.filter((_, j) => j !== i));
    if (at() != null && i < at()!) setAt(at()! - 1);
    setPicked(null);
  };
  const [sugg, setSugg] = createSignal<(Addr & { directory?: true })[]>([]);
  const [hi, setHi] = createSignal(0);
  /** ↑/↓ used since the last keystroke: Enter then means "this suggestion". */
  let navigated = false;
  // Only the row losing and the one gaining the highlight update (not every row).
  const isHi = createSelector(hi);
  const listId = `sugg-${props.label.toLowerCase()}`;
  let seq = 0;
  let later: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(later));
  const closeSugg = () => {
    seq++;
    clearTimeout(later);
    setSugg([]);
  };
  /** Who the directory had last: those still matching stay listed while it's asked again. */
  let coworkers: { account: number; people: DirectoryPerson[] } | null = null;
  /** The suggestions from your mail, then the directory's others. One chosen with ↑/↓ stays so. */
  const show = (known: Addr[], people: DirectoryPerson[]) => {
    const chosen = navigated ? sugg()[hi()]?.addr : undefined;
    const listed = new Set([...props.list, ...known].map((a) => a.addr.toLowerCase()));
    const rows = [...known, ...people.filter((p) => !listed.has(p.email.toLowerCase())).map((p) => ({ name: p.name || null, addr: p.email, directory: true as const }))];
    setSugg(rows);
    setHi(Math.max(0, rows.findIndex((a) => a.addr === chosen)));
  };
  const lookup = (q: string) => {
    const my = ++seq;
    clearTimeout(later);
    if (!q.trim() || /[,;<]/.test(q)) return setSugg([]);
    const directory = enough(q) ? directoryFor(props.account) : null;
    const before = directory != null && coworkers?.account === directory ? coworkers.people.filter((p) => stillMatches(p, q)) : [];
    const mail = api.suggestAddresses(q.trim(), 8).then(
      (found) => {
        const taken = new Set(props.list.map((a) => a.addr.toLowerCase()));
        const known = found.filter((a) => !taken.has(a.addr.toLowerCase()));
        if (my === seq) show(known, before); // a newer keystroke's answer wins
        return known;
      },
      () => [],
    );
    if (directory == null) return;
    // Once typing pauses. (Without an answer, the suggestions are your mail's.)
    later = setTimeout(async () => {
      const people = await searchDirectory(directory, q, 8).catch(() => null);
      const known = await mail;
      if (my !== seq || !people) return;
      coworkers = { account: directory, people };
      show(known, people);
    }, 250);
  };
  /** Take suggestion `i` out of the suggestions, for good (Shift+Delete, or its ×). */
  const forget = (i: number) => {
    const a = sugg()[i];
    if (!a || a.directory) return;
    void api.forgetAddress(a.addr).catch(() => {});
    const rest = sugg().filter((_, j) => j !== i);
    setSugg(rest);
    setHi(Math.min(hi(), Math.max(0, rest.length - 1)));
  };
  /** Complete addresses become chips; anything else stays as text to fix (never a chip that
   *  can only be deleted). */
  const commit = () => {
    closeSugg();
    const parsed = parseAddresses(text());
    const good = parsed.filter((a) => isAddress(a.addr));
    const bad = parsed.filter((a) => !isAddress(a.addr));
    if (good.length) {
      const i = insertAt();
      props.onChange([...props.list.slice(0, i), ...good, ...props.list.slice(i)]);
    }
    setText(bad.map(chipText).join(', '));
    setInvalid(bad.length > 0);
    // done editing in place: further typing goes at the end again
    if (!bad.length) setAt(null);
  };
  /** A chip back to text, in its place, to edit it (click on it). */
  const edit = (i: number) => {
    const a = props.list[i];
    if (!a) return;
    if (text().trim()) commit(); // text already being typed goes in first
    const list = props.list;
    const k = list.indexOf(a);
    if (k < 0) return;
    props.onChange(list.filter((_, j) => j !== k));
    setAt(k);
    setText(chipText(a));
    setInvalid(false);
    queueMicrotask(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  };
  const pick = (a: Addr) => {
    closeSugg();
    props.onChange([...props.list, { name: a.name, addr: a.addr }]);
    setText('');
    input.focus();
  };
  onMount(() => {
    if (props.autofocus) input.focus();
  });
  return (
    <div class="cmp-row" onMouseDown={(e) => e.target === e.currentTarget && (e.preventDefault(), input.focus())}>
      <label class="cmp-label">{props.label}</label>
      <div class="addr-field" onMouseDown={(e) => e.target === e.currentTarget && (e.preventDefault(), input.focus())}>
        <For each={props.list}>
          {(a, i) => (
            <span
              class="addr-chip"
              style={{ order: i() < insertAt() ? i() * 2 : i() * 2 + 2 }}
              classList={{ bad: !isAddress(a.addr), picked: picked() === i() }}
              title={t('composer.address.edit', { addr: a.addr })}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (text().trim()) commit();
                setPicked(i());
                input.focus();
              }}
              onDblClick={() => edit(i())}
            >
              {/* The name and the address, as it goes out: which of someone's addresses it is shows. */}
              <span class="addr-chip-text">
                <Show when={a.name && a.name.trim() !== a.addr} fallback={a.addr}>
                  {a.name}
                  <span class="addr-chip-addr"> &lt;{a.addr}&gt;</span>
                </Show>
              </span>
              <button
                class="addr-x"
                aria-label={t('composer.removeNamed', { name: a.addr })}
                tabIndex={-1}
                onClick={(e) => {
                  e.stopPropagation();
                  remove(i());
                }}
              >
                <CloseIcon size={9} />
              </button>
            </span>
          )}
        </For>
        <input
          ref={input}
          class="addr-input"
          style={{ order: insertAt() * 2 + 1 }}
          classList={{ invalid: invalid(), 'in-place': at() != null, 'chip-picked': picked() != null }}
          size={at() != null ? Math.max(6, text().length + 1) : undefined}
          type="text"
          autocomplete="off"
          spellcheck={false}
          aria-label={props.label}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={sugg().length > 0}
          aria-controls={listId}
          aria-activedescendant={sugg().length > 0 ? `${listId}-${hi()}` : undefined}
          value={text()}
          onInput={(e) => {
            navigated = false;
            setPicked(null);
            setText(e.currentTarget.value);
            setInvalid(false);
            lookup(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            // A chip picked: the keys are about it.
            const p = picked();
            if (p != null && !e.metaKey && !e.ctrlKey && !e.altKey) {
              if (e.key === 'Backspace' || e.key === 'Delete') {
                e.preventDefault();
                return remove(p);
              }
              if (e.key === 'ArrowLeft') {
                e.preventDefault();
                return setPicked(Math.max(0, p - 1));
              }
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                // Past the last before the cursor: back to the cursor.
                return setPicked(p + 1 < insertAt() ? p + 1 : null);
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                setPicked(null);
                return edit(p);
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                return setPicked(null);
              }
              // Anything else is typed at the cursor, as usual.
              setPicked(null);
            }
            const n = sugg().length;
            if (n > 0) {
              if (e.key === 'Delete' && e.shiftKey) {
                e.preventDefault();
                forget(hi());
                return;
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                navigated = true;
                setHi((hi() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
                return;
              }
              // A complete address typed out is taken as typed, unless a suggestion was chosen
              // with ↑/↓.
              if ((e.key === 'Enter' || e.key === 'Tab') && (navigated || !isAddress(text()))) {
                e.preventDefault();
                pick(sugg()[hi()]!);
                return;
              }
            }
            // With text typed, Esc is about the suggestions (shown, or still on their way):
            // it closes them, never the window (the composer leaves this Esc alone).
            if (e.key === 'Escape' && (n > 0 || text().trim())) {
              e.preventDefault();
              closeSugg();
              return;
            }
            if ((e.key === 'Enter' || e.key === ',' || e.key === ';') && text().trim()) {
              e.preventDefault();
              commit();
            } else if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
              // Nothing typed: on to the next field (past the Cc/Bcc button), as Subject's Enter goes to the text.
              e.preventDefault();
              const fields = [...(input.closest('.cmp-fields')?.querySelectorAll<HTMLInputElement>('.addr-input, .cmp-subject') ?? [])];
              fields[fields.indexOf(input) + 1]?.focus();
            } else if (e.key === 'Tab' && text().trim()) {
              commit();
            } else if (
              (e.key === 'Backspace' || (e.key === 'ArrowLeft' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)) &&
              input.selectionStart === 0 &&
              input.selectionEnd === 0 &&
              insertAt() > 0
            ) {
              // At the start: the chip before is picked first, as Thunderbird does (the next
              // Backspace removes it).
              e.preventDefault();
              setPicked(insertAt() - 1);
            }
          }}
          onBlur={() => {
            setPicked(null);
            commit();
          }}
          onPaste={(e) => {
            const t = e.clipboardData?.getData('text') ?? '';
            if (/[,;\n]/.test(t)) {
              e.preventDefault();
              setText(text() + t);
              commit();
            }
          }}
        />
        {/* Over the rows below (no layout shift); mousedown keeps focus in the input. */}
        <Show when={sugg().length > 0}>
          <div class="addr-sugg" id={listId} role="listbox" aria-label={t('composer.address.suggestions')}>
            <For each={sugg()}>
              {(a, i) => (
                <div
                  id={`${listId}-${i()}`}
                  role="option"
                  class="addr-sugg-row"
                  classList={{ on: isHi(i()) }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(a);
                  }}
                  onMouseEnter={() => setHi(i())}
                >
                  <span class="sugg-name">{a.name || a.addr}</span>
                  <Show when={a.name}>
                    <span class="sugg-addr">{a.addr}</span>
                  </Show>
                  <Show when={!a.directory} fallback={<span class="sugg-directory">{t('composer.address.directory')}</span>}>
                    <button
                      class="sugg-forget"
                      tabIndex={-1}
                      title={t('composer.address.forget')}
                      aria-label={t('composer.address.forgetNamed', { addr: a.addr })}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        forget(i());
                      }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

// ------------------------------------------------------------- formatting bar

function Toolbar(props: {
  editor: () => Editor | undefined;
  tick: () => number;
  linking: boolean;
  setLinking: (v: boolean) => void;
  onAttach: () => void;
  ai: boolean;
  onAi: () => void;
}) {
  const linking = () => props.linking;
  const setLinking = props.setLinking;
  let linkInput: HTMLInputElement | undefined;
  const active = (name: string) => {
    props.tick();
    return props.editor()?.isActive(name) ?? false;
  };
  const run = (f: (e: Editor) => void) => () => {
    const ed = props.editor();
    if (ed) f(ed);
  };
  // The colour palettes (text, highlight): one open at a time, under its button.
  const [palette, setPalette] = createSignal<'color' | 'highlight' | null>(null);
  let paletteEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!palette()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!paletteEl?.contains(t) && !t.closest?.('.fmt-color-btn')) setPalette(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPalette(null);
        props.editor()?.commands.focus();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    });
  });
  const current = (which: 'color' | 'highlight'): string | null => {
    props.tick();
    const ed = props.editor();
    if (!ed) return null;
    return (which === 'color' ? ed.getAttributes('textStyle').color : ed.getAttributes('highlight').color) ?? null;
  };
  const pick = (which: 'color' | 'highlight', value: string | null) => {
    setPalette(null);
    const ed = props.editor();
    if (!ed) return;
    const chain = ed.chain().focus();
    if (which === 'color') (value ? chain.setColor(value) : chain.unsetColor()).run();
    else (value ? chain.setHighlight({ color: value }) : chain.unsetHighlight()).run();
  };
  const ColorButton = (p: { which: 'color' | 'highlight'; label: string; key?: string; glyph: JSX.Element }) => (
    <span class="fmt-color">
      <button
        class="fmt-btn fmt-color-btn"
        tabIndex={-1}
        classList={{ on: palette() === p.which }}
        title={`${p.label}${p.key ? ` (${p.key})` : ''}`}
        aria-label={p.label}
        aria-haspopup="menu"
        aria-expanded={palette() === p.which}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setPalette(palette() === p.which ? null : p.which)}
      >
        <span class="fmt-color-glyph">{p.glyph}</span>
        {/* the colour now: under the letter, or the marker's tip */}
        <span class="fmt-color-bar" style={{ background: current(p.which) ?? (p.which === 'color' ? 'currentColor' : 'transparent') }} />
      </button>
      <Show when={palette() === p.which}>
        <div ref={paletteEl} class="fmt-palette" role="menu" aria-label={p.label}>
          <For each={p.which === 'color' ? TEXT_COLORS : HIGHLIGHTS}>
            {(c) => (
              <button
                class="fmt-swatch"
                role="menuitemradio"
                aria-checked={current(p.which) === c.value}
                aria-label={c.name}
                title={c.name}
                classList={{ none: !c.value }}
                style={c.value ? { background: c.value } : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(p.which, c.value)}
              />
            )}
          </For>
        </div>
      </Show>
    </span>
  );
  // The emoji picker: under its button, closed by a click outside or Esc; a pick goes in at the
  // cursor, and the picker stays closed after it.
  const [emojiOpen, setEmojiOpen] = createSignal(false);
  let emojiEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!emojiOpen()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!emojiEl?.contains(t) && !t.closest?.('.fmt-emoji-btn')) setEmojiOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setEmojiOpen(false);
        props.editor()?.commands.focus();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    });
  });
  const insertEmoji = (e: string) => {
    setEmojiOpen(false);
    props.editor()?.chain().focus().insertContent(e).run();
  };
  // The Table button's popup: a new table's size, or what to do with the one the cursor is in.
  const [tableOpen, setTableOpen] = createSignal(false);
  let tableEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!tableOpen()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!tableEl?.contains(t) && !t.closest?.('.fmt-table-btn')) setTableOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setTableOpen(false);
        props.editor()?.commands.focus();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    });
  });
  const openLink = () => setLinking(true);
  // Opened from the button or ⌘K: start from the link under the cursor, if any.
  createEffect(() => {
    if (!linking()) return;
    queueMicrotask(() => {
      if (!linkInput) return;
      linkInput.value = (props.editor()?.getAttributes('link').href as string | undefined) ?? '';
      linkInput.focus();
      linkInput.select();
    });
  });
  const applyLink = () => {
    const ed = props.editor();
    const url = linkInput?.value.trim() ?? '';
    setLinking(false);
    if (!ed) return;
    const chain = ed.chain().focus().extendMarkRange('link');
    if (url) chain.setLink({ href: /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}` }).run();
    else chain.unsetLink().run();
  };
  // Out of the Tab order (Tab from the subject goes straight to the text); the buttons stay
  // clickable and their shortcuts (⌘B…) work in the text.
  const B = (p: { label: string; key: string; name?: string; onClick: () => void; children: JSX.Element }) => (
    <button
      class="fmt-btn"
      tabIndex={-1}
      classList={{ on: !!p.name && active(p.name) }}
      title={`${p.label}${p.key ? ` (${p.key})` : ''}`}
      aria-label={p.label}
      aria-pressed={p.name ? active(p.name) : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={p.onClick}
    >
      {p.children}
    </button>
  );
  return (
    <div class="cmp-toolbar" role="toolbar" aria-label={t('composer.toolbar.label')}>
      <Show
        when={!linking()}
        fallback={
          <span class="link-edit">
            <input
              ref={linkInput}
              class="link-input"
              type="url"
              placeholder={t('composer.toolbar.linkPlaceholder')}
              aria-label={t('composer.toolbar.linkAddress')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyLink();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setLinking(false);
                  props.editor()?.commands.focus();
                }
              }}
            />
            <button class="link-btn" onClick={applyLink}>
              {t('composer.toolbar.apply')}
            </button>
          </span>
        }
      >
        <B label={t('composer.toolbar.bold')} key={keyText('B')} name="bold" onClick={run((e) => e.chain().focus().toggleBold().run())}>
          {'B'}
        </B>
        <B label={t('composer.toolbar.italic')} key={keyText('I')} name="italic" onClick={run((e) => e.chain().focus().toggleItalic().run())}>
          {'I'}
        </B>
        <B label={t('composer.toolbar.underline')} key={keyText('U')} name="underline" onClick={run((e) => e.chain().focus().toggleUnderline().run())}>
          {'U'}
        </B>
        <ColorButton which="color" label={t('composer.toolbar.textColor')} glyph="A" />
        <ColorButton which="highlight" label={t('composer.toolbar.highlight')} key={keyText('H', { shift: true })} glyph={<HighlighterIcon size={15} />} />
        <B label={t('composer.toolbar.link')} key={keyText('K')} name="link" onClick={openLink}>
          <LinkIcon size={15} />
        </B>
        <B label={t('composer.toolbar.code')} key={keyText('E')} name="code" onClick={run((e) => e.chain().focus().toggleCode().run())}>
          {'</>'}
        </B>
        <span class="fmt-sep" />
        <B label={t('composer.toolbar.heading')} key={keyText('1', { alt: true })} name="heading" onClick={run((e) => e.chain().focus().toggleHeading({ level: 1 }).run())}>
          {'H'}
        </B>
        <B label={t('composer.toolbar.bulletList')} key={keyText('8', { shift: true })} name="bulletList" onClick={run((e) => e.chain().focus().toggleBulletList().run())}>
          •
        </B>
        <B label={t('composer.toolbar.numberedList')} key={keyText('7', { shift: true })} name="orderedList" onClick={run((e) => e.chain().focus().toggleOrderedList().run())}>
          1.
        </B>
        <B label={t('composer.toolbar.quote')} key={keyText('B', { shift: true })} name="blockquote" onClick={run((e) => e.chain().focus().toggleBlockquote().run())}>
          ❝
        </B>
        <B label={t('composer.toolbar.codeBlock')} key={keyText('C', { alt: true })} name="codeBlock" onClick={run((e) => e.chain().focus().toggleCodeBlock().run())}>
          {'{ }'}
        </B>
        <span class="fmt-color">
          <button
            class="fmt-btn fmt-table-btn"
            tabIndex={-1}
            classList={{ on: tableOpen() || active('table') }}
            title={t('composer.toolbar.table')}
            aria-label={t('composer.toolbar.table')}
            aria-haspopup="true"
            aria-expanded={tableOpen()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setTableOpen(!tableOpen())}
          >
            <TableIcon size={15} />
          </button>
          <Show when={tableOpen() && props.editor()}>
            {(ed) => <TableMenu ref={(el) => (tableEl = el)} editor={ed()} onDone={() => setTableOpen(false)} />}
          </Show>
        </span>
        <span class="fmt-sep" />
        <span class="fmt-color">
          <button
            class="fmt-btn fmt-emoji-btn"
            tabIndex={-1}
            classList={{ on: emojiOpen() }}
            title={t('composer.toolbar.emoji')}
            aria-label={t('composer.toolbar.emoji')}
            aria-haspopup="dialog"
            aria-expanded={emojiOpen()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setEmojiOpen(!emojiOpen())}
          >
            <SmileIcon size={15} />
          </button>
          <Show when={emojiOpen()}>
            <EmojiPicker ref={(el) => (emojiEl = el)} onPick={insertEmoji} />
          </Show>
        </span>
        <span class="fmt-fill" />
        <button
          class="fmt-btn fmt-ai"
          tabIndex={-1}
          classList={{ on: props.ai }}
          title={t('composer.toolbar.writingHelpKey', { key: `${MOD}J` })}
          aria-label={t('composer.toolbar.writingHelp')}
          aria-pressed={props.ai}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => props.onAi()}
        >
          {t('composer.toolbar.ai')}
        </button>
        <button class="fmt-btn fmt-attach" tabIndex={-1} title={t('composer.toolbar.attach')} aria-label={t('composer.toolbar.attach')} onClick={() => props.onAttach()}>
          <PaperclipIcon size={15} />
        </button>
      </Show>
    </div>
  );
}

/** How code looks in the message sent (and in the editor, adjusted to the theme there). */
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
const RULE_STYLE = 'border:0;border-top:1px solid #d0d7de;margin:14px 0';

/** Code blocks that take several lines as one: with lines (paragraphs, list items…) selected,
 *  the toolbar's button or ⌥⌘C makes one block of them all, each a line of it, as Slack and
 *  GitHub do (TipTap's own makes a block of each). In a code block it turns back into text,
 *  a paragraph per line. Its text can have a colour and a highlight (as code pasted from an
 *  editor has, or chosen from the toolbar), kept both ways; other formatting isn't code's. */
const hasLineBreak = (node: PMNode) => {
  let found = false;
  node.forEach((c) => (found ||= c.type.name === 'hardBreak'));
  return found;
};

/** The lines `from`–`to` cover, in a top-level paragraph with line breaks, made a paragraph of
 *  their own: the paragraph split at the break before them and the one after (those breaks
 *  go). Elsewhere (a list, a quote) nothing changes. */
function isolateLines(tr: Transaction, from: number, to: number): void {
  const breakAt = (at: number, last: boolean) => {
    const $at = tr.doc.resolve(at);
    if ($at.depth !== 1 || $at.parent.type.name !== 'paragraph') return null;
    let hit: number | null = null;
    $at.parent.forEach((c, offset) => {
      const pos = $at.start() + offset;
      if (c.type.name !== 'hardBreak') return;
      if (last ? pos < at : pos >= at && hit == null) hit = pos;
    });
    return hit;
  };
  // After first, so the positions before stay as they are.
  const after = breakAt(to, false);
  if (after != null) tr.delete(after, after + 1).split(after);
  const before = breakAt(from, true);
  if (before != null) tr.delete(before, before + 1).split(before);
}

const CodeBlockLines = CodeBlock.extend({
  marks: 'textStyle highlight',
  // Not TipTap's paste from VS Code (a code block of its plain text): pasted code keeps its
  // colours (`pastedHtml`, `pasteIntoCode`).
  addProseMirrorPlugins() {
    return (this.parent?.() ?? []).filter((p) => !(p.spec.key as { key?: string } | undefined)?.key?.startsWith('codeBlockVSCodeHandler'));
  },
  addCommands() {
    return {
      ...this.parent?.(),
      toggleCodeBlock:
        (attributes) =>
        ({ state, dispatch, commands }) => {
          const { $from, $to } = state.selection;
          const type = state.schema.nodes[this.name]!;
          const para = state.schema.nodes.paragraph!;
          // In a code block: its lines back as paragraphs.
          if ($from.parent.type === type && $from.sameParent($to)) {
            const block = $from.parent;
            const start = $from.before();
            // Each line with its colours: the block's content cut at its line breaks.
            const lines: Fragment[] = [];
            let at = 0;
            for (const l of block.textContent.split('\n')) {
              lines.push(block.content.cut(at, at + l.length));
              at += l.length + 1;
            }
            if (dispatch) {
              const nodes = lines.map((l) => para.create(null, l.size ? l : null));
              const tr = state.tr.replaceWith(start, start + block.nodeSize, nodes);
              tr.setSelection(TextSelection.near(tr.doc.resolve(start + 1)));
              dispatch(tr.scrollIntoView());
            }
            return true;
          }
          // In a table: its cells hold no code blocks (and the table isn't made one).
          for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'table') return false;
          // Within one line: as TipTap does.
          if ($from.sameParent($to) && !hasLineBreak($from.parent)) return commands.toggleNode(this.name, 'paragraph', attributes);
          // Lines of a paragraph that has line breaks (as text pasted from a chat or the source
          // view's answers comes): only those lines, the paragraph split around them.
          // (Selected down to the start of the next line: not that line.)
          const end = $to.pos > $from.pos && $to.nodeBefore?.type.name === 'hardBreak' ? $to.pos - 1 : $to.pos;
          const tr = state.tr;
          isolateLines(tr, $from.pos, end);
          const $f = tr.doc.resolve(tr.mapping.map($from.pos));
          const $t = tr.doc.resolve(tr.mapping.map(end, -1));
          // Several: the top-level blocks they're in, as one block, a line each.
          const from = $f.before(1);
          const to = $t.after(1);
          // Their text, a line each, keeping the formatting a code block has (colours).
          const inline: PMNode[] = [];
          let first = true;
          tr.doc.nodesBetween(from, to, (node) => {
            if (!node.isTextblock) return true;
            if (!first) inline.push(state.schema.text('\n'));
            first = false;
            node.forEach((child) => {
              if (child.isText) inline.push(state.schema.text(child.text!, child.marks.filter((m) => type.allowsMarkType(m.type))));
              else if (child.type.name === 'hardBreak') inline.push(state.schema.text('\n'));
            });
            return false;
          });
          const text = inline.filter((n) => n.text);
          if (dispatch) {
            tr.replaceWith(from, to, type.create(attributes, text.length ? text : null));
            tr.setSelection(TextSelection.near(tr.doc.resolve(from + 1)));
            dispatch(tr.scrollIntoView());
          }
          return true;
        },
    };
  },
});

/** Headings styled inline per level (the recipient's mail app has none of the app's CSS):
 *  sized for a message, not a web page. */
const HEADING_STYLES: Record<number, string> = {
  1: 'font-size:20px;line-height:1.3;font-weight:600;margin:16px 0 8px',
  2: 'font-size:17px;line-height:1.35;font-weight:600;margin:14px 0 6px',
  3: 'font-size:15px;line-height:1.4;font-weight:600;margin:12px 0 4px',
};
const SizedHeading = Heading.extend({
  renderHTML({ node, HTMLAttributes }) {
    const level = this.options.levels.includes(node.attrs.level) ? node.attrs.level : this.options.levels[0];
    return [`h${level}`, mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { style: HEADING_STYLES[level] ?? '' }), 0];
  },
});

/** Tables, styled inline as sent (`lib/tables.ts`); `data-grid` tells the core which are the
 *  message's own (`compose::plain_text`). A cell holds text and lists. */
const MailTable = Table.extend({
  renderHTML() {
    return ['table', { 'data-grid': '', style: TABLE_STYLE }, ['tbody', 0]];
  },
});
const CELL_CONTENT = '(paragraph | bulletList | orderedList)+';
const TABLE = [
  // (No view of its own: shown as it's sent.)
  MailTable.configure({ View: null }),
  TableRow,
  TableCell.extend({ content: CELL_CONTENT }).configure({ HTMLAttributes: { style: CELL_STYLE } }),
  TableHeader.extend({ content: CELL_CONTENT }).configure({ HTMLAttributes: { style: HEAD_STYLE } }),
];

/** HTML from elsewhere (a draft another app wrote), its layout tables taken apart. */
function withRealTables(html: string): string {
  if (!/<table[\s>]/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  withoutLayoutTables(doc.body);
  return doc.body.innerHTML;
}

/** The colours offered: readable on the white a message is read on (and the theme's own). */
const TEXT_COLORS: { name: string; value: string | null }[] = [
  { name: t('composer.colors.default'), value: null },
  { name: t('composer.colors.gray'), value: '#6b7280' },
  { name: t('composer.colors.red'), value: '#d1242f' },
  { name: t('composer.colors.orange'), value: '#c2570c' },
  { name: t('composer.colors.green'), value: '#1a7f37' },
  { name: t('composer.colors.blue'), value: '#0969da' },
  { name: t('composer.colors.purple'), value: '#8250df' },
  { name: t('composer.colors.pink'), value: '#bf3989' },
];
const HIGHLIGHTS: { name: string; value: string | null }[] = [
  { name: t('composer.colors.none'), value: null },
  { name: t('composer.colors.yellow'), value: '#fff3a3' },
  { name: t('composer.colors.green'), value: '#c6f0c2' },
  { name: t('composer.colors.blue'), value: '#cfe3ff' },
  { name: t('composer.colors.pink'), value: '#ffd6e8' },
  { name: t('composer.colors.orange'), value: '#ffdcb8' },
  { name: t('composer.colors.purple'), value: '#e4d8ff' },
  { name: t('composer.colors.gray'), value: '#e5e7eb' },
];

/** Highlights that start in the palette's yellow: `==text==` and ⇧⌘H give no color, which
 *  would show the browser's own yellow here, "None" in the palette, and be sent with no style
 *  (some mail apps show a bare <mark> as plain text). */
const PaletteHighlight = Highlight.extend({
  addAttributes() {
    const parent = this.parent?.() ?? {};
    return { ...parent, color: { ...parent.color, default: HIGHLIGHTS[1]!.value } };
  },
});

/** The paste-as-plain-text key: ⇧⌘V or ⌥⇧⌘V on a Mac, Ctrl+Shift+V elsewhere. */
function isPastePlain(e: KeyboardEvent): boolean {
  if (e.code !== 'KeyV' || !e.shiftKey) return false;
  return platform === 'macos' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Pasted HTML, kept with its formatting (colors too: code from an editor stays highlighted)
 *  but made to read well on the white mail is read on, unless it was copied in the editor itself
 *  (ProseMirror marks its own with `data-pm-slice`). ⇧⌘V pastes plain text instead.
 *  - A color too light to read on white (a dark theme's pale text, whose dark background the
 *    message can't keep) is taken off, and so are black and dark greys (`keptTextColor`);
 *    colors with a hue that read on white stay. A highlight stays only if it's light.
 *  - Code (a block in a monospace font with its spacing kept, as VS Code and other editors copy
 *    it, or a `<pre>` with colors): a code block, a line each, with its indentation and its
 *    colors.
 *  - A table (a spreadsheet's cells, a page's) stays one; one that lays a page out doesn't. */
function pastedHtml(html: string): string {
  if (html.includes('data-pm-slice')) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  withoutLayoutTables(doc.body, isCodeBlock);
  for (const block of [...doc.body.querySelectorAll<HTMLElement>('div, pre, p, td')]) {
    if (!block.isConnected || !isCodeBlock(block) || (block.parentElement && block.parentElement.closest('[data-code-done]'))) continue;
    block.replaceWith(codeBlockOf(doc, block));
  }
  // Text that keeps its line breaks but isn't code (a chat's message, the source view's
  // answers): a paragraph at each blank line, a line break at each other one.
  for (const block of [...doc.body.querySelectorAll<HTMLElement>('div, p, td')]) {
    if (!block.isConnected || !/^(pre|pre-wrap|pre-line|break-spaces)$/.test(block.style.whiteSpace) || block.closest('[data-code-done], pre')) continue;
    if (block.querySelector('div, p, pre, ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6')) continue;
    keptLineBreaks(doc, block);
  }
  for (const el of doc.body.querySelectorAll<HTMLElement>('[style]')) {
    if (el.style.color && !keptTextColor(el.style.color)) el.style.removeProperty('color');
    // A font the message can show: only code's (monospace); other fonts are the page's.
    if (el.style.fontFamily && !isMonospace(el.style.fontFamily)) el.style.removeProperty('font-family');
  }
  for (const el of doc.body.querySelectorAll('font[color]')) if (!keptTextColor(el.getAttribute('color') ?? '')) el.removeAttribute('color');
  // A dark highlight (from a dark page) would hide its dark text: only light ones stay.
  for (const el of doc.body.querySelectorAll<HTMLElement>('mark')) if (!keptHighlight(el)) el.replaceWith(...el.childNodes);
  return doc.body.innerHTML;
}

/** `block`'s text as paragraphs: its line breaks as `<br>`, its blank lines between paragraphs
 *  (each a copy of `block` without its kept spacing), and indentation kept at the start of a
 *  line. In a `<td>`, the paragraphs go inside it. */
function keptLineBreaks(doc: Document, block: HTMLElement): void {
  // (A parsed document has no window of its own: by node type, not instanceof.)
  const texts: Text[] = [];
  const walk = doc.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
  while (walk.nextNode()) texts.push(walk.currentNode as Text);
  for (const t of texts) {
    const lines = (t.textContent ?? '').replace(/\r\n?/g, '\n').split('\n');
    if (lines.length === 1 && !/^ {2,}/.test(lines[0]!)) continue;
    const parts: Node[] = [];
    lines.forEach((l, i) => {
      if (i > 0) parts.push(doc.createElement('br'));
      const kept = l.replace(/^ +/, (m) => '\u00a0'.repeat(m.length)).replace(/ {2,}/g, (m) => '\u00a0'.repeat(m.length));
      if (kept) parts.push(doc.createTextNode(kept));
    });
    t.replaceWith(...parts);
  }
  // Paragraphs: the children between two line breaks in a row.
  const paras: Node[][] = [[]];
  const kids = [...block.childNodes];
  const blank = (n: Node | undefined) => !!n && n.nodeType === 3 && !(n.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i]!;
    if ((k as Element).tagName === 'BR') {
      let j = i + 1;
      while (blank(kids[j])) j++;
      if ((kids[j] as Element | undefined)?.tagName === 'BR') {
        while ((kids[j] as Element | undefined)?.tagName === 'BR' || blank(kids[j])) j++;
        paras.push([]);
        i = j - 1;
        continue;
      }
    }
    paras[paras.length - 1]!.push(k);
  }
  const out = paras
    .map((nodes) => {
      while (nodes.length && ((nodes[nodes.length - 1] as Element).tagName === 'BR' || blank(nodes[nodes.length - 1]))) nodes.pop();
      while (nodes.length && blank(nodes[0])) nodes.shift();
      return nodes;
    })
    .filter((nodes) => nodes.length)
    .map((nodes) => {
      const p = doc.createElement('p');
      p.append(...nodes);
      return p;
    });
  if (block.tagName === 'TD') {
    block.replaceChildren(...out);
    block.style.removeProperty('white-space');
    return;
  }
  // The block's own styles (a color) on each paragraph; not its kept spacing.
  block.style.removeProperty('white-space');
  const style = block.getAttribute('style');
  if (style) for (const p of out) p.setAttribute('style', style);
  block.replaceWith(...out);
}

/** Code from an editor pasted into a code block: its text with its colours (the editor would
 *  paste only its plain text there). Anything else: as the editor pastes it. */
function pasteIntoCode(view: EditorView, event: ClipboardEvent): boolean {
  const { $from } = view.state.selection;
  if (!$from.parent.type.spec.code) return false;
  const html = event.clipboardData?.getData('text/html');
  if (!html || html.includes('data-pm-slice')) return false;
  const doc = new DOMParser().parseFromString(pastedHtml(html), 'text/html');
  const pre = doc.body.querySelector('pre[data-code-done]');
  // Only when it's all the one piece of code.
  if (!pre || doc.body.textContent?.trim() !== pre.textContent?.trim()) return false;
  const wrap = doc.createElement('div');
  wrap.append(pre);
  const block = PMDOMParser.fromSchema(view.state.schema).parse(wrap).firstChild;
  if (!block || !block.type.spec.code) return false;
  event.preventDefault();
  view.dispatch(view.state.tr.replaceSelection(new Slice(block.content, 0, 0)).setMeta('paste', true).scrollIntoView());
  return true;
}

const MONO_FONT = /mono|courier|consolas|menlo|monaco|sf ?mono|fira|jetbrains|cascadia|source code|hack\b|inconsolata|ubuntu mono|liberation mono/i;
const isMonospace = (family: string) => MONO_FONT.test(family);

/** Code as editors copy it: spacing kept and a monospace font, or a `<pre>` with colors. */
function isCodeBlock(el: HTMLElement): boolean {
  const ws = el.style.whiteSpace;
  const pre = el.tagName === 'PRE' || ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
  if (!pre) return false;
  if (el.tagName === 'PRE') return !!el.querySelector('[style*="color"], font[color]');
  // (Not just spacing kept and some color: chat apps and pages copy text that way too.)
  return isMonospace(el.style.fontFamily);
}

/** Pasted code as a code block: its lines (child blocks, `<br>`, line breaks in the text) as
 *  line breaks in a `<pre>`, its spacing as it is, its colours on its words (the code block's
 *  own font, not the editor's it came from). */
function codeBlockOf(doc: Document, block: HTMLElement): HTMLElement {
  const out = doc.createElement('pre');
  out.setAttribute('data-code-done', '');
  const wrap = doc.createElement('span');
  // The block's own color, where readable (the token spans carry theirs).
  if (block.style.color && keptTextColor(block.style.color)) wrap.style.color = block.style.color;
  out.append(wrap);
  let lineOpen = false;
  const newline = (into: Node) => {
    into.appendChild(doc.createTextNode('\n'));
    lineOpen = false;
  };
  const copy = (node: Node, into: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = (node.textContent ?? '').replace(/\t/g, '    ').replace(/\u00a0/g, ' ');
      if (t) {
        into.appendChild(doc.createTextNode(t));
        lineOpen = !t.endsWith('\n');
      }
      return;
    }
    // (A parsed document has no window of its own: by node type, not instanceof.)
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.tagName === 'BR') return newline(into);
    // A line of its own (a child block): on a new line, its content inline.
    if (into === wrap && /^(DIV|P|PRE)$/.test(el.tagName)) {
      if (lineOpen) newline(wrap);
      for (const c of [...el.childNodes]) copy(c, wrap);
      if (lineOpen) newline(wrap);
      return;
    }
    const clone = el.cloneNode(false) as HTMLElement;
    // Its font is the code block's.
    clone.style?.removeProperty('font-family');
    into.appendChild(clone);
    for (const c of [...el.childNodes]) copy(c, clone);
  };
  for (const c of [...block.childNodes]) copy(c, wrap);
  // No line break left dangling at the end.
  wrap.normalize();
  const last = wrap.lastChild;
  if (last && last.nodeType === Node.TEXT_NODE) last.textContent = (last.textContent ?? '').replace(/\n+$/, '');
  return out;
}

/** Relative luminance (WCAG) of an [r, g, b] color. */
function luminance(rgb: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/** Whether a pasted text color stays: one with a hue that reads on white, at least 2.5:1 against
 *  it (a dark theme's pale grey and light blue don't; its blues, greens and purples do). Black
 *  and dark greys go too: they're only the page's text color (browsers, Docs and Word write it
 *  on everything copied), and kept they'd be unreadable in a dark theme, the composer's or the
 *  recipient's. Mid greys stay. Unknown colors are kept. */
function keptTextColor(color: string): boolean {
  const rgb = cssRgb(color);
  if (!rgb) return true;
  const contrast = 1.05 / (luminance(rgb) + 0.05);
  if (contrast < 2.5) return false;
  const chroma = Math.max(...rgb) - Math.min(...rgb);
  return !(chroma < 40 && contrast >= 7);
}

/** Whether a pasted highlight stays: a light one (its text is dark, here and as it's read). */
function keptHighlight(mark: HTMLElement): boolean {
  const c = mark.getAttribute('data-color') || mark.style.backgroundColor;
  const rgb = c ? cssRgb(c) : null;
  return !rgb || luminance(rgb) >= 0.5;
}

let colorCtx: CanvasRenderingContext2D | null = null;
/** A CSS color as [r, g, b], through the canvas's own parser (names, hex, rgb()…). */
function cssRgb(color: string): [number, number, number] | null {
  colorCtx ??= document.createElement('canvas').getContext('2d');
  if (!colorCtx) return null;
  colorCtx.fillStyle = '#010203';
  colorCtx.fillStyle = color;
  const v = String(colorCtx.fillStyle);
  if (v === '#010203' && color.trim().toLowerCase() !== '#010203') return null;
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)];
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(v);
  if (!m) return null;
  // Almost see-through: as good as none.
  if (m[4] !== undefined && Number(m[4]) < 0.1) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** A shortcut as the platform writes it: ⌥⇧⌘8 on a Mac, Ctrl+Shift+8 elsewhere. */
function keyText(key: string, mods: { shift?: boolean; alt?: boolean } = {}): string {
  if (platform === 'macos') return `${mods.alt ? '⌥' : ''}${mods.shift ? '⇧' : ''}⌘${key}`;
  return ['Ctrl', mods.alt && 'Alt', mods.shift && 'Shift', key].filter(Boolean).join('+');
}

const CODE_STYLE = `font-family:${MONO};font-size:90%;background:#f3f4f6;border:1px solid #e1e4e8;border-radius:4px;padding:1px 4px`;
const CODE_BLOCK_STYLE = `font-family:${MONO};font-size:90%;line-height:1.45;background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere`;

// ------------------------------------------------------------- composer

export function Composer() {
  // Mounted per message (keyed in App): the editor starts from this state's HTML.
  const c0 = compose()!;
  let editorEl!: HTMLDivElement;
  let subjectEl!: HTMLInputElement;
  let root!: HTMLElement;
  const [editor, setEditor] = createSignal<Editor>();
  const [tick, setTick] = createSignal(0);
  const [linking, setLinking] = createSignal(false);
  const [aiOpen, setAiOpen] = createSignal(false);
  const [dropping, setDropping] = createSignal(false);
  onMount(() => onFileDrop(setDropping, addFiles));
  const c = () => compose() as ComposeState;
  // A forward's original, built once: the draft's state changes with every key typed, and a frame
  // given a new document loads it again, blank meanwhile: it flickered as you typed.
  const quoteHtml = createMemo(() => c().quoteHtml);
  const quoteRemote = createMemo(() => !!c().quoteRemote);
  const quoteDoc = createMemo(() => {
    const q = quoteHtml();
    return q ? buildSrcdoc(q, quoteRemote(), QUOTE_FRAME_CSS) : '';
  });

  // Text still in an address field (not a chip): checked on Send. A complete address is
  // added and sent; anything else stops the send there, with the cursor in that field.
  const typing: Partial<Record<'to' | 'cc' | 'bcc', { text: string; focus: () => void }>> = {};
  const track = (field: 'to' | 'cc' | 'bcc') => (text: string, focus: () => void) => {
    typing[field] = { text, focus };
  };
  const [laterMenu, setLaterMenu] = createSignal<HTMLElement | null>(null);
  /** `at`: to be sent then (#26), Unix seconds. */
  const trySend = (at?: number) => {
    let cur = c();
    for (const field of ['to', 'cc', 'bcc'] as const) {
      const typed = typing[field];
      if (!typed?.text.trim()) continue;
      const parsed = parseAddresses(typed.text);
      const bad = parsed.find((a) => !isAddress(a.addr));
      if (bad) {
        showToast({ kind: 'error', text: t('composer.incomplete', { addr: bad.addr }) });
        typed.focus();
        return;
      }
      cur = { ...cur, [field]: [...cur[field], ...parsed] };
    }
    void send(cur, at);
  };
  // Taken back from being sent later (#26): Send schedules it again for the time it had, until
  // that has passed.
  const [clock, setClock] = createSignal(Date.now());
  createEffect(() => {
    const left = (c().wasFor ?? 0) * 1000 - Date.now();
    if (left <= 0) return;
    // (Looked at again every half minute: timers stand still while the computer sleeps.)
    const timer = setInterval(() => setClock(Date.now()), Math.min(30_000, left + 50));
    onCleanup(() => clearInterval(timer));
  });
  const again = () => ((c().wasFor ?? 0) * 1000 > clock() ? c().wasFor! : undefined);
  const held = () => c().takingBack != null;
  const failed = () => {
    const how = taking();
    return how && typeof how === 'object' ? how.failed : null;
  };

  // Emoji by name (`:win`): offered at the cursor, and put in when typed in full (`:wink:`).
  /** The text of the cursor's paragraph up to it; null where there's none for emoji. */
  const beforeCursor = (state: EditorState): string | null => {
    const { $from, empty } = state.selection;
    if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
    if ((state.storedMarks ?? $from.marks()).some((m) => m.type.spec.code)) return null;
    return $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  };
  /** `e` for the text from `at` in the cursor's paragraph up to it, undone on its own. */
  const putEmoji = (view: EditorView, e: string, at: number) => {
    const { $from, from } = view.state.selection;
    view.dispatch(closeHistory(view.state.tr.insertText(e, $from.start() + at, from)).scrollIntoView());
  };
  const suggest = createEmojiSuggest({
    field: () => editor()?.view.dom,
    put: (e, at) => {
      const ed = editor();
      if (!ed) return;
      putEmoji(ed.view, e, at);
      ed.view.focus();
    },
  });
  // Under the colon's line, or over it where there's no room; it stays there while the name is typed.
  const SUGGEST = { width: 230, height: 192 };
  const [scrolled, setScrolled] = createSignal(0);
  const suggestStyle = createMemo((): JSX.CSSProperties => {
    const at = suggest.at();
    const ed = editor();
    scrolled();
    if (at === undefined || !ed) return {};
    const r = ed.view.coordsAtPos(ed.state.selection.$from.start() + at);
    const left = `${Math.max(8, Math.min(r.left, window.innerWidth - SUGGEST.width - 8))}px`;
    return r.bottom + 4 + SUGGEST.height <= window.innerHeight || r.top < SUGGEST.height
      ? { left, top: `${r.bottom + 4}px` }
      : { left, bottom: `${window.innerHeight - r.top + 4}px` };
  });
  createEffect(() => {
    if (!suggest.open()) return;
    const again = () => setScrolled((n) => n + 1);
    document.addEventListener('scroll', again, true);
    window.addEventListener('resize', again);
    onCleanup(() => {
      document.removeEventListener('scroll', again, true);
      window.removeEventListener('resize', again);
    });
  });

  onMount(() => {
    const ed = new Editor({
      element: editorEl,
      extensions: [
        StarterKit.configure({
          heading: false,
          // Code (`text`, ⌘E) and code blocks (```, ⌥⌘C): styled inline, as sent, since the
          // recipient's mail app has none of the app's CSS.
          code: { HTMLAttributes: { style: CODE_STYLE } },
          codeBlock: false,
          // `---`: a line across.
          horizontalRule: { HTMLAttributes: { style: RULE_STYLE } },
          // Not `header.i=@example.com` or `smtp.mailfrom=ann@example.com` (headers quoted in
          // text): a word joined to an address by `=` isn't one.
          link: { openOnClick: false, autolink: true, defaultProtocol: 'https', shouldAutoLink: autoLinks },
        }),
        CodeBlockLines.configure({ HTMLAttributes: { style: CODE_BLOCK_STYLE } }),
        // ⌘↵ sends (the composer's own key): not a line break first (StarterKit's hard break takes it too).
        Extension.create({ name: 'sendKey', priority: 1000, addKeyboardShortcuts: () => ({ 'Mod-Enter': () => true }) }),
        // Text and highlight colours, as inline styles (span color, mark background); `==text==`
        // and ⇧⌘H highlight in yellow.
        TextStyle,
        Color,
        // A font on pasted code (monospace only: `pastedHtml` drops others).
        FontFamily,
        PaletteHighlight.configure({ multicolor: true }),
        // Answering inline: the original's blocks (lib/quoteBlocks.ts), kept with the draft.
        QuoteBlock.configure({
          html: (id) => c().inlineQuote?.blocks[id],
          css: () => c().inlineQuote?.css ?? '',
          remote: () => !!c().quoteRemote,
          add: (blocks) => {
            const q = c().inlineQuote;
            if (q) updateCompose({ inlineQuote: { ...q, blocks: { ...q.blocks, ...blocks } } });
          },
          attribution: () => c().inlineQuote?.attribution ?? null,
          fold: () => void foldQuote(),
        }),
        // `# `, `## `, `### ` (⌥⌘1–3): headings, sized for a message, not a page.
        SizedHeading.configure({ levels: [1, 2, 3] }),
        ...TABLE,
        Placeholder.configure({ placeholder: t('composer.placeholder') }),
        // Pictures pasted in sit in the text (sized by dragging a corner); sent as inline parts.
        Image.configure({
          inline: true,
          allowBase64: true,
          resize: { enabled: true, directions: ['top-left', 'top-right', 'bottom-left', 'bottom-right'], alwaysPreserveAspectRatio: true, minWidth: 24, minHeight: 24 },
        }),
      ],
      editorProps: {
        // Pasted with its formatting, colors too (code from an editor stays highlighted), made
        // to read on white; ⇧⌘V pastes plain text (`pastedHtml`).
        transformPastedHTML: pastedHtml,
        // Paste as plain text: ⇧⌘V (or the Mac's ⌥⇧⌘V), Ctrl+Shift+V elsewhere. Webviews differ
        // on that key (some paste with formatting, some not at all), so the app reads the text.
        handleKeyDown: (view, event) => {
          if (suggest.key(event)) return true;
          if (!isPastePlain(event)) return false;
          event.preventDefault();
          void clipboardText().then((text) => {
            if (text && !view.isDestroyed) view.pasteText(text);
          });
          return true;
        },
        // The colon that ends an emoji's name: the emoji. Undo gives the name back.
        handleTextInput: (view, from, to, text) => {
          if (text !== ':' || from !== to) return false;
          const before = beforeCursor(view.state);
          const named = before === null ? null : namedEmoji(`${before}:`);
          if (!named) return false;
          view.dispatch(view.state.tr.insertText(':'));
          rememberEmoji(named.e);
          putEmoji(view, named.e, named.at);
          return true;
        },
        // A picture on the clipboard (a screenshot, an image copied from a page): into the
        // message where the cursor is, not attached. Files dropped on the window still attach.
        handlePaste: (_view, event) => {
          // (Excel puts a picture of the cells beside them: the cells.)
          const cells = /<table[\s>]/i.test(event.clipboardData?.getData('text/html') ?? '');
          const files = cells ? [] : pastedPictures(event.clipboardData);
          if (!files.length) return pasteIntoCode(_view, event);
          void (async () => {
            for (const f of files) {
              try {
                const p = await scalePicture(f, { max: 1600, budget: 900_000, showMax: 640 });
                const ed = editor();
                ed?.chain().focus().insertContentAt(ed.state.selection.to, { type: 'image', attrs: p }).run();
              } catch {
                showToast({ kind: 'error', text: t('pictures.unreadable') });
              }
            }
          })();
          return true;
        },
      },
      content: withRealTables(c0.html),
      onUpdate: ({ editor: e }) => updateCompose({ html: e.isEmpty ? '' : e.getHTML() }),
      onTransaction: ({ editor: e, transaction: tr }) => {
        setTick((t) => t + 1);
        // Typed, not undone, pasted or put in by the app.
        const typed = tr.docChanged && e.view.hasFocus() && !tr.getMeta('history$') && !tr.getMeta('paste');
        if (typed) suggest.typed(beforeCursor(e.state));
        else if (tr.docChanged) suggest.close();
        else if (tr.selectionSet) suggest.moved(beforeCursor(e.state));
      },
      onBlur: () => suggest.close(),
    });
    setEditor(ed);
    // Recipients but no subject yet (a new message to someone, from an address's menu or the
    // address book): the subject next. Reopened (undo, edit after a failure) or a reply with
    // recipients: straight to the text.
    if (c0.to.length > 0 && !c0.subject.trim()) subjectEl.focus();
    else if (c0.to.length > 0) {
      // At once, not as `commands.focus` does (on the next frame): what's opened before then
      // (Ctrl/⌘+J's writing help) keeps the focus it took.
      ed.view.dispatch(ed.state.tr.setSelection(Selection.atEnd(ed.state.doc)).scrollIntoView());
      ed.view.focus();
    }
    onCleanup(() => ed.destroy());
  });

  // Closing (Esc, ⌘W, the window's close button): keep it as a draft, or not.
  type Decision = 'save' | 'discard' | 'cancel' | 'schedule';
  const [asking, setAsking] = createSignal<((d: Decision) => void) | null>(null);
  const decide = (): Promise<Decision> => {
    const cur = compose();
    if (!cur || (!editing() && !hasContent(cur))) return Promise.resolve('discard');
    return new Promise((resolve) => setAsking(() => resolve));
  };
  const answer = (d: Decision) => {
    asking()?.(d);
    setAsking(null);
  };
  const close = () =>
    leave(async () => {
      if (await closeUnchanged()) return;
      const d = await decide();
      if (d === 'schedule') trySend(again());
      else if (d === 'save') await saveAndClose();
      else if (d === 'discard') await discardChanges();
    });
  onCloseRequested(async () => {
    await close();
    return false;
  });
  const discard = () => leave(async () => {
    const cur = compose();
    const ask = editing() ? confirmDialog(t('composer.deleteConfirm'), t('composer.deleteDraft')) : !cur || !hasContent(cur) || confirmDialog(t('composer.discardConfirm'), t('composer.discard'));
    if (await ask) await deleteAndClose();
  });

  createEffect(() => {
    const cur = c();
    setWindowTitle(cur.subject.trim() || t(`composer.windowTitle.${cur.mode}`));
  });


  const onKey = (e: KeyboardEvent) => {
    // Its own keys, also before anything in it has focus (the window just opened, focus on its
    // way to the text: on the page itself, which is the composer's alone). Not lost then.
    if (!(e.target instanceof Node) || (!root.contains(e.target) && e.target !== document.body)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      trySend(again());
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'k' && editorEl.contains(document.activeElement)) {
      e.preventDefault();
      setLinking(true);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      setAiOpen(!aiOpen());
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      void close();
    } else if (
      e.key === 'Escape' &&
      !(e.target as Element).closest?.('.link-edit') &&
      // writing help handles its own Esc (stop, then close the panel)
      !(e.target as Element).closest?.('.ai-panel') &&
      // an address field's Esc that closed its suggestions
      !(e.defaultPrevented && (e.target as Element).closest?.('.addr-field')) &&
      // the editor's own (letting go of quote parts picked together); not every Esc it prevents,
      // as ProseMirror prevents them all
      !lettingGo.has(e) &&
      !document.querySelector('.modal-backdrop')
    ) {
      e.preventDefault();
      void close();
    }
  };
  // On the document, after the fields' own handlers (Solid delegates those to the document
  // too, registered earlier): the link input's Esc is handled there first.
  onMount(() => {
    document.addEventListener('keydown', onKey);
    onCleanup(() => document.removeEventListener('keydown', onKey));
  });

  const accountList = () => accounts() ?? [];
  const from = () => accountList().find((a) => a.id === c().accountId);
  // Whether its company directory can be asked (a window of its own starts without it).
  if (!googleStatus()) void reloadGoogleStatus(false);
  onMount(() => void loadIdentities().catch(() => {}));
  // Every address mail can go out from: each account's own, then its others.
  const fromKey = (accountId: number, identity: number | null | undefined) => `${accountId}:${identity ?? ''}`;
  // Shown as it goes out: the name with the address (the account's name where the address
  // has none of its own; an account without a name is stored with its address as the name).
  const asSent = (name: string | undefined, email: string) => (name && name.trim() && name.trim() !== email ? `${name.trim()} <${email}>` : email);
  const fromOptions = () =>
    accountList().flatMap((a) => [
      { value: fromKey(a.id, null), label: asSent(a.displayName, a.email) },
      ...identities()
        .filter((i) => i.accountId === a.id)
        .map((i) => ({ value: fromKey(a.id, i.id), label: asSent(i.name || a.displayName, i.email) })),
    ]);

  // Signatures: the one picked shows under the text (it isn't part of the editor, so switching
  // never touches what's written). Another account: its default, unless one was picked by hand.
  onMount(() => void loadSignatures().catch(() => {}));
  const pickSignature = (id: number | null) => {
    const s = signatureById(id);
    updateCompose({ signatureId: s?.id ?? null, signatureHtml: s?.html ?? null });
  };
  /** Another address to send from (perhaps another account's): its default signature, unless
   *  one was picked by hand. */
  const changeFrom = (key: string) => {
    const [a, i] = key.split(':');
    const accountId = Number(a);
    const fromIdentity = i ? Number(i) : null;
    const cur = c();
    const reply = cur.mode !== 'new';
    const was = defaultSignature(sigs(), cur.accountId, reply, identityById(cur.fromIdentity));
    if ((cur.signatureId ?? null) !== (was?.id ?? null)) return updateCompose({ accountId, fromIdentity });
    const next = defaultSignature(sigs(), accountId, reply, identityById(fromIdentity));
    updateCompose({ accountId, fromIdentity, signatureId: next?.id ?? null, signatureHtml: next?.html ?? null });
  };

  /** ••• under a reply: the original opens in the editor, under what's written, as blocks to
   *  answer between (lib/quoteBlocks.ts). Left as it came, it's sent as the plain quote (see
   *  `untouchedQuote`); ••• above it folds it again. Not undone with ⌘Z. */
  const openQuote = () => {
    const ed = editor();
    const cur = c();
    if (!ed || !cur.quoteHtml) return;
    const q = splitQuote(cur.quoteHtml);
    if (!q || q.blocks.length === 0) {
      showToast({ kind: 'error', text: t('composer.cantInline') });
      return;
    }
    const ids = q.blocks.map(() => blockId());
    updateCompose({
      quoteHtml: null,
      inlineQuote: { blocks: Object.fromEntries(ids.map((id, i) => [id, q.blocks[i]!])), css: q.css, source: cur.quoteHtml, attribution: q.attribution, ids },
    });
    const html = (q.attribution ? `<p>${q.attribution}</p>` : '') + ids.map((id) => `<blockquote data-quote-block="${id}"></blockquote>`).join('');
    ed.chain().setMeta('addToHistory', false).insertContentAt(ed.state.doc.content.size, html).run();
    // Back to the top, to write there or go down to a part to answer.
    ed.commands.focus('start');
  };

  /** ••• above the quote: fold it back under the message, as it came. Changed (answered in,
   *  parts removed or cut), only after asking: what was written in it and after it goes. */
  const foldQuote = async () => {
    const ed = editor();
    const q = c().inlineQuote;
    if (!ed || !q) return;
    const start = quoteStart(ed.state.doc, q.attribution);
    if (start == null) return;
    if (
      untouchedQuote(ed.getHTML(), q) == null &&
      !(await confirmDialog(
        t('composer.foldConfirm'),
        t('composer.foldButton'),
      ))
    )
      return;
    const { state } = ed;
    let tr = state.tr.setMeta('addToHistory', false);
    // (The message must keep a line: all of it was the quote.)
    tr = start === 0 ? tr.replaceWith(0, state.doc.content.size, state.schema.nodes.paragraph!.create()) : tr.delete(start, state.doc.content.size);
    // Back to how it was before it opened: the quote in its own place, folded.
    updateCompose({ quoteHtml: q.source, inlineQuote: null });
    ed.view.dispatch(tr);
  };

  // Reply ⇄ Reply all: the recipients each would fill in, to switch between them.
  const [replyCtx, setReplyCtx] = createSignal<{ reply: ReplyRecipients; replyAll: ReplyRecipients } | null>(null);
  /** The two lists, on their way: a switch clicked before they're in waits for them. */
  let replyCtxLoad: Promise<void> | undefined;
  onMount(() => {
    const id = c().replyingTo;
    if (id == null || (c().mode !== 'reply' && c().mode !== 'replyAll')) return;
    replyCtxLoad = Promise.all([api.replyContext(id, 'reply'), api.replyContext(id, 'replyAll')])
      .then(([r, all]) => void setReplyCtx({ reply: { to: r.to, cc: r.cc }, replyAll: { to: all.to, cc: all.cc } }))
      .catch(() => {});
  });
  /** Reply all would add no one: nothing to switch to. */
  const nobodyElse = () => {
    const k = replyCtx();
    if (!k) return false;
    const set = (r: ReplyRecipients) => [...r.to, ...r.cc].map((a) => a.addr.toLowerCase()).sort().join(' ');
    return set(k.reply) === set(k.replyAll);
  };
  async function switchMode(mode: 'reply' | 'replyAll') {
    // Clicked as the window opened, before both lists were in: then, not ignored.
    if (!replyCtx()) await replyCtxLoad;
    const cur = c();
    const k = replyCtx();
    if (!k || cur.mode === mode || (cur.mode !== 'reply' && cur.mode !== 'replyAll')) return;
    const next = switchRecipients(cur, k[cur.mode], k[mode]);
    updateCompose({ mode, ...next, showCc: cur.showCc || next.cc.length > 0 });
  }

  return (
    <section class="reader composer" aria-label={t('composer.label')} ref={root}>
      {/* Compact: the subject is in the window title and the field below, not repeated here. */}
      <header class="cmp-bar" data-tauri-drag-region={DRAG}>
        <Show
          when={(c().mode === 'reply' || c().mode === 'replyAll') && c().replyingTo != null}
          fallback={
            <span class="cmp-kind">
              <Show when={c().mode === 'forward'}>
                <ForwardIcon size={14} />
              </Show>
              {c().mode === 'forward' ? t('composer.forward') : t('composer.newMessage')}
            </span>
          }
        >
          {/* Which reply this is, at a glance, and the other one a click away. */}
          <div class="cmp-mode" role="radiogroup" aria-label={t('composer.replyTo')}>
            <button
              role="radio"
              aria-checked={c().mode === 'reply'}
              classList={{ on: c().mode === 'reply' }}
              title={t('composer.replyTitle')}
              onClick={() => switchMode('reply')}
            >
              <ReplyIcon size={14} />
              {t('composer.reply')}
            </button>
            <button
              role="radio"
              aria-checked={c().mode === 'replyAll'}
              classList={{ on: c().mode === 'replyAll' }}
              title={nobodyElse() ? t('composer.nobodyElse') : t('composer.replyAllTitle')}
              disabled={nobodyElse() && c().mode !== 'replyAll'}
              onClick={() => switchMode('replyAll')}
            >
              <ReplyAllIcon size={14} />
              {t('composer.replyAll')}
            </button>
          </div>
        </Show>
        <div class="cmp-actions" data-tauri-drag-region={DRAG}>
          <span class="cmp-hint">{t(again() ? 'sendLater.hint' : 'composer.hint', { keys: MOD === '⌘' ? '⌘↵' : 'Ctrl+Enter' })}</span>
          <Show when={asking()}>
            <Modal label={t('composer.closeLabel')} class="confirm cmp-close" onClose={() => answer('cancel')}>
              <p>
                {again() && !held()
                  ? t('sendLater.keep', { when: fmtSendAt(again()!) })
                  : t(editing() && !held() ? 'composer.keepChanges' : 'composer.keepDraft')}
              </p>
              <div class="cmp-close-btns">
                <button class="btn secondary" onClick={() => answer('discard')}>
                  {t(editing() ? 'composer.discardChanges' : 'composer.discard')}
                </button>
                <span class="cmp-close-gap" />
                <button class="btn secondary" onClick={() => answer('cancel')}>
                  {t('composer.keepEditing')}
                </button>
                <button
                  class="btn primary"
                  ref={(el) => queueMicrotask(() => el.focus())}
                  onClick={() => answer(again() && !held() ? 'schedule' : 'save')}
                >
                  {t(again() && !held() ? 'sendLater.schedule' : 'composer.saveDraft')}
                </button>
              </div>
            </Modal>
          </Show>
          <button class="icon-btn" title={t(editing() ? 'composer.deleteDraft' : 'composer.discard')} aria-label={t(editing() ? 'composer.deleteDraft' : 'composer.discard')} onClick={() => void discard()}>
            <TrashIcon />
          </button>
          <div class="cmp-send-split">
            <button class="btn primary cmp-send" disabled={held()} onClick={() => trySend(again())}>
              {t(again() ? 'sendLater.schedule' : 'composer.send')}
            </button>
            <button
              class="btn primary cmp-send-later"
              title={t('sendLater.title')}
              aria-label={t('sendLater.title')}
              aria-haspopup="menu"
              aria-expanded={!!laterMenu()}
              disabled={held()}
              onClick={(e) => setLaterMenu(laterMenu() ? null : e.currentTarget)}
            >
              <ChevronIcon size={12} />
            </button>
          </div>
          <Show when={laterMenu()}>
            {(anchor) => (
              <SendLaterMenu
                anchor={anchor()}
                before={c().wasFor}
                onNow={again() ? () => (setLaterMenu(null), trySend()) : undefined}
                onDraft={again() ? () => (setLaterMenu(null), void leave(unscheduleAndClose)) : undefined}
                onPick={(at) => {
                  setLaterMenu(null);
                  trySend(at);
                }}
                onClose={(refocus) => {
                  const a = laterMenu();
                  setLaterMenu(null);
                  if (refocus) a?.focus();
                }}
              />
            )}
          </Show>
        </div>
      </header>
      {/* Taken back from being sent later (#26): it isn't going out until it's scheduled again or
          sent. One line, so what it says can change without the message moving. */}
      <Show when={c0.wasFor}>
        <div class="cmp-unscheduled" role="status">
          <Show when={taking() !== 'now'} fallback={<span class="spinner" />}>
            <ClockIcon size={14} />
          </Show>
          <Show
            when={failed()}
            fallback={
              <span class="cmp-unscheduled-what">
                {leaving() && !asking()
                  ? t('sendLater.closing')
                  : taking() === 'now'
                    ? t('sendLater.taking')
                    : taking() === 'gone'
                      ? t('sendLater.gone')
                      : `${t('sendLater.editing')}${again() ? ` ${t('sendLater.again', { go: t('sendLater.schedule'), when: fmtSendAt(again()!) })}` : ''}`}
              </span>
            }
          >
            {(why) => (
              <>
                <span class="cmp-unscheduled-what" title={why()}>{`${t('sendLater.still')} ${why()}`}</span>
                <button class="link-btn" onClick={takeBack}>
                  {t('sendLater.tryAgain')}
                </button>
              </>
            )}
          </Show>
        </div>
      </Show>
      <div class="cmp-fields">
        <div class="cmp-row">
          <label class="cmp-label">{t('composer.from')}</label>
          <Show
            when={fromOptions().length > 1}
            fallback={<span class="cmp-from">{from() ? asSent(from()!.displayName, from()!.email) : ''}</span>}
          >
            <Select
              class="cmp-select"
              variant="plain"
              label={t('composer.from')}
              value={fromKey(c().accountId, c().fromIdentity)}
              options={fromOptions()}
              onChange={(key) => changeFrom(key)}
            />
          </Show>
        </div>
        <div class="cmp-to">
          <AddressField label={t('composer.to')} list={c().to} account={c().accountId} onChange={(to) => updateCompose({ to })} onTyping={track('to')} autofocus={c0.to.length === 0} />
          <Show when={!c().showCc}>
            <button class="link-btn cmp-cc-toggle" onClick={() => updateCompose({ showCc: true })}>
              {t('composer.ccBcc')}
            </button>
          </Show>
        </div>
        <Show when={c().showCc}>
          <AddressField label={t('composer.cc')} list={c().cc} account={c().accountId} onChange={(cc) => updateCompose({ cc })} onTyping={track('cc')} />
          <AddressField label={t('composer.bcc')} list={c().bcc} account={c().accountId} onChange={(bcc) => updateCompose({ bcc })} onTyping={track('bcc')} />
        </Show>
        <div class="cmp-row">
          <label class="cmp-label" for="cmp-subject">
            {t('composer.subject')}
          </label>
          <input
            ref={subjectEl}
            id="cmp-subject"
            class="cmp-subject"
            type="text"
            value={c().subject}
            onInput={(e) => updateCompose({ subject: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                // Synchronously (TipTap's focus command waits a frame): the next keys land in the text.
                const ed = editor();
                ed?.view.focus();
                ed?.commands.setTextSelection(0);
              }
            }}
          />
        </div>
      </div>
      <Toolbar
        editor={editor}
        tick={tick}
        linking={linking()}
        setLinking={setLinking}
        onAttach={() => void pickFiles().then(addFiles)}
        ai={aiOpen()}
        onAi={() => setAiOpen(!aiOpen())}
      />
      <Show when={aiOpen()}>
        <AiPanel
          mode={c().mode}
          context={() => {
            const cur = c();
            const a = from();
            // The writing help writes as whoever the mail is from.
            const i = identityById(cur.fromIdentity);
            const name = i?.name || a?.displayName;
            const email = i?.email ?? a?.email;
            return {
              me: email ? (name ? `${name} <${email}>` : email) : '',
              subject: cur.subject,
              to: [...cur.to, ...cur.cc].map((x) => (x.name ? `${x.name} <${x.addr}>` : x.addr)),
              html: cur.html,
              quoteHtml: cur.quoteHtml ?? cur.inlineQuote?.source ?? null,
            };
          }}
          onUse={(html) => {
            const ed = editor();
            if (!ed) return;
            ed.commands.setContent(html, { emitUpdate: true });
            updateCompose({ html: ed.isEmpty ? '' : ed.getHTML() });
            ed.commands.focus('end');
          }}
          onClose={() => {
            setAiOpen(false);
            editor()?.commands.focus();
          }}
        />
      </Show>
      <Show when={dropping()}>
        <div class="cmp-drop" aria-hidden="true">
          <span>{t('composer.dropFiles')}</span>
        </div>
      </Show>
      <div class="cmp-scroll" onMouseDown={(e) => e.target === e.currentTarget && (e.preventDefault(), editor()?.commands.focus('end'))}>
        <div class="cmp-editor" classList={{ 'has-quote': !!c().quoteHtml || c().fwdAttachments.length > 0 }} ref={editorEl} />
        <Show when={sigs().signatures.length > 0 || c().signatureHtml}>
          <div class="cmp-sig" onMouseDown={(e) => e.stopPropagation()}>
            <Select
              class="cmp-sig-select"
              variant="plain"
              label={t('composer.signature')}
              value={c().signatureId ?? null}
              options={[{ value: null, label: t('composer.noSignature') }, ...sigs().signatures.map((s) => ({ value: s.id as number | null, label: s.name }))]}
              onChange={(id) => pickSignature(id)}
            />
            <Show when={c().signatureHtml}>
              {/* Sanitized by the core when it was saved. */}
              <div class="cmp-sig-body" innerHTML={c().signatureHtml!} />
            </Show>
          </div>
        </Show>
        <Show when={c().fwdAttachments.length + (c().files?.length ?? 0) + (c().fwdMessages?.length ?? 0) > 0}>
          <div class="cmp-atts" aria-label={t('composer.attachments')}>
            <For each={c().fwdMessages ?? []}>
              {(m) => (
                <span class="cmp-att cmp-att-msg" title={t('composer.sentAsAttachment', { subject: m.subject || t('common.noSubject') })}>
                  <MailIcon size={12} />
                  <span class="cmp-att-name">{m.subject || t('common.noSubject')}{'.eml'}</span>
                  <span class="cmp-att-size">{fmtSize(m.size)}</span>
                  <button
                    class="addr-x"
                    aria-label={t('composer.dontSend', { name: m.subject || t('composer.thisMessage') })}
                    title={t('composer.remove')}
                    onClick={() => updateCompose({ fwdMessages: (c().fwdMessages ?? []).filter((x) => x.id !== m.id) })}
                  >
                    <CloseIcon size={9} />
                  </button>
                </span>
              )}
            </For>
            <For each={c().files ?? []}>
              {(f) => (
                <span class="cmp-att" title={f.path}>
                  <PaperclipIcon size={12} />
                  <span class="cmp-att-name">{f.name}</span>
                  <span class="cmp-att-size">{fmtSize(f.size)}</span>
                  <button
                    class="addr-x"
                    aria-label={t('composer.removeNamed', { name: f.name })}
                    title={t('composer.remove')}
                    onClick={() => updateCompose({ files: (c().files ?? []).filter((x) => x.path !== f.path) })}
                  >
                    <CloseIcon size={9} />
                  </button>
                </span>
              )}
            </For>
            <For each={c().fwdAttachments}>
              {(a) => (
                <span class="cmp-att" title={a.name}>
                  <PaperclipIcon size={12} />
                  <span class="cmp-att-name">{a.name}</span>
                  <span class="cmp-att-size">{fmtSize(a.size)}</span>
                  <button
                    class="addr-x"
                    aria-label={t('composer.dontSend', { name: a.name })}
                    title={t('composer.remove')}
                    onClick={() => updateCompose({ fwdAttachments: c().fwdAttachments.filter((x) => x.index !== a.index) })}
                  >
                    <CloseIcon size={9} />
                  </button>
                </span>
              )}
            </For>
          </div>
          <Show when={attachedBytes(c()) > GMAIL_LIMIT}>
            <p class="cmp-att-warn">
              {t('composer.tooLarge', { size: fmtSize(attachedBytes(c())) })}
            </p>
          </Show>
        </Show>
        <Show when={c().quoteHtml}>
          {(_q) => (
            <>
              {/* A reply's quote is folded (it can be a whole conversation); a forward's is the
                  content. A reply's can be answered inline. */}
              <Show when={c().mode !== 'forward'}>
                <div class="cmp-quote-bar">
                  {/* Opens the quote in the message, to answer between its parts (or just to see it). */}
                  <button class="quote-pill cmp-quote-pill" title={t('composer.showQuotedTitle')} aria-label={t('composer.showQuoted')} onClick={openQuote}>
                    •••
                  </button>
                </div>
              </Show>
              <Show when={c().mode === 'forward'}>
                <div class="cmp-quote" aria-label={c().mode === 'forward' ? t('composer.forwardedMessage') : t('composer.quotedMessage')}>
                  {/* The original's remote pictures as the reader shows them: where they're allowed
                      (that message, its sender or domain), here too. */}
                  <AutoHeightFrame doc={quoteDoc()} remote={quoteRemote()} />
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
      <suggest.List style={suggestStyle()} />
    </section>
  );
}
