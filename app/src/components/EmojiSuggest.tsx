import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from 'solid-js';
import { rememberEmoji, suggestEmoji, typedEmoji } from '../lib/emoji';
import { t } from '../locales';

let lists = 0;

/** The emoji offered while a name is typed after a colon (`:win`), for the composer's text and
 *  the chat's box: the field says what's before its cursor and passes its keys on; ↑ and ↓
 *  choose, Enter or Tab puts it in, Esc closes the list until another name is started. The
 *  focus stays in the field. */
export function createEmojiSuggest(opts: {
  field: () => HTMLElement | undefined;
  /** Put `e` in, for the text from the colon (`at`, in what `typed` was given) to the cursor. */
  put: (e: string, at: number) => void;
}) {
  const id = `emoji-suggest-${++lists}`;
  const [typing, setTyping] = createSignal<{ name: string; at: number } | null>(null, {
    equals: (a, b) => a?.name === b?.name && a?.at === b?.at,
  });
  const [index, setIndex] = createSignal(0);
  // Esc'd: the colon it was for.
  let refused: number | null = null;
  const found = createMemo(() => (typing() ? suggestEmoji(typing()!.name) : []));
  const open = () => found().length > 0;
  const close = () => void setTyping(null);
  createEffect(() => {
    found();
    setIndex(0);
  });
  // For screen readers: the field owns the list, and which one is chosen.
  createEffect(() => {
    const el = opts.field();
    if (!el || !open()) return;
    el.setAttribute('aria-controls', id);
    el.setAttribute('aria-activedescendant', `${id}-${index()}`);
    onCleanup(() => {
      el.removeAttribute('aria-controls');
      el.removeAttribute('aria-activedescendant');
    });
  });
  const pick = (e: string) => {
    const now = typing();
    close();
    if (!now) return;
    rememberEmoji(e);
    opts.put(e, now.at);
  };
  return {
    open,
    close,
    /** Where the colon is, in what `typed` was given. */
    at: () => typing()?.at,
    /** The text up to the cursor changed by typing (null: nowhere for emoji, as in code). */
    typed(before: string | null) {
      const now = before === null ? null : typedEmoji(before);
      if (now?.at !== refused) refused = null;
      setTyping(now && refused === null ? now : null);
    },
    /** The cursor moved: the list goes, unless it's still after the same name. */
    moved(before: string | null) {
      const now = before === null ? null : typedEmoji(before);
      if (now?.name !== typing()?.name || now?.at !== typing()?.at) close();
    },
    /** A key in the field: whether the list took it. */
    key(e: KeyboardEvent): boolean {
      if (!open() || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
      const n = found().length;
      if (e.key === 'ArrowDown') setIndex((index() + 1) % n);
      else if (e.key === 'ArrowUp') setIndex((index() + n - 1) % n);
      else if (e.key === 'Enter' || e.key === 'Tab') pick(found()[index()]!.e);
      else if (e.key === 'Escape') {
        refused = typing()!.at;
        close();
      } else return false;
      // Its own: Enter doesn't send, Esc doesn't close the window.
      e.preventDefault();
      e.stopPropagation();
      return true;
    },
    List: (p: { style?: JSX.CSSProperties }) => (
      <Show when={open()}>
        <div class="emoji-suggest" id={id} role="listbox" aria-label={t('composer.emoji.title')} style={p.style} onMouseDown={(e) => e.preventDefault()}>
          <For each={found()}>
            {(x, i) => (
              <div
                class="emoji-option"
                id={`${id}-${i()}`}
                role="option"
                aria-selected={i() === index()}
                classList={{ on: i() === index() }}
                onMouseMove={() => setIndex(i())}
                onClick={() => pick(x.e)}
              >
                <span class="emoji-option-e">{x.e}</span>
                <span class="emoji-option-name">:{x.name}:</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    ),
  };
}
