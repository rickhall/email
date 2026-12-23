import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { EMOJI, emojiName, recentEmoji, rememberEmoji, searchEmoji, type EmojiCategory } from '../lib/emoji';
import { t } from '../locales';

/** The composer's emoji picker: a search box, the categories' tabs, and a grid (the recently
 *  used first). Enter picks the first match; Esc closes it (the composer's handler). Always the
 *  same size, so nothing around it moves as it's searched. */
export function EmojiPicker(props: { onPick: (emoji: string) => void; ref?: (el: HTMLDivElement) => void }) {
  let input!: HTMLInputElement;
  let grid!: HTMLDivElement;
  const [query, setQuery] = createSignal('');
  const recent = recentEmoji();
  const found = createMemo(() => searchEmoji(query()));
  const pick = (e: string) => {
    rememberEmoji(e);
    props.onPick(e);
  };
  const toSection = (id: EmojiCategory | 'recent') => {
    setQuery('');
    queueMicrotask(() => grid.querySelector(`[data-section="${id}"]`)?.scrollIntoView({ block: 'start' }));
  };
  onMount(() => input.focus());
  const Cell = (p: { e: string; label: string }) => (
    <button
      type="button"
      class="emoji-cell"
      title={emojiName(p.e) ? `:${emojiName(p.e)}:` : p.label}
      aria-label={p.label}
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={() => pick(p.e)}
    >
      {p.e}
    </button>
  );
  const nameOf = (e: string) => EMOJI.flatMap((c) => c.list).find((x) => x.e === e)?.w.split(' ')[0] ?? e;
  return (
    <div class="emoji-picker" role="dialog" aria-label={t('composer.emoji.title')} ref={props.ref}>
      <input
        ref={input}
        class="emoji-search"
        type="search"
        placeholder={t('composer.emoji.search')}
        aria-label={t('composer.emoji.search')}
        value={query()}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const first = found()[0];
            if (first) pick(first.e);
          }
        }}
      />
      <div class="emoji-tabs" role="tablist">
        <Show when={recent.length > 0}>
          <button type="button" class="emoji-tab" title={t('composer.emoji.recent')} aria-label={t('composer.emoji.recent')} onMouseDown={(e) => e.preventDefault()} onClick={() => toSection('recent')}>
            🕘
          </button>
        </Show>
        <For each={EMOJI}>
          {(c) => (
            <button
              type="button"
              class="emoji-tab"
              title={t(`composer.emoji.categories.${c.id}`)}
              aria-label={t(`composer.emoji.categories.${c.id}`)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => toSection(c.id)}
            >
              {c.icon}
            </button>
          )}
        </For>
      </div>
      <div class="emoji-grid" ref={grid}>
        <Show
          when={query().trim() === ''}
          fallback={
            <Show when={found().length > 0} fallback={<p class="emoji-none">{t('composer.emoji.none')}</p>}>
              <div class="emoji-cells">
                <For each={found()}>{(x) => <Cell e={x.e} label={x.w.split(' ')[0]!} />}</For>
              </div>
            </Show>
          }
        >
          <Show when={recent.length > 0}>
            <div class="emoji-section" data-section="recent">
              {t('composer.emoji.recent')}
            </div>
            <div class="emoji-cells emoji-recent">
              <For each={recent}>{(e) => <Cell e={e} label={nameOf(e)} />}</For>
            </div>
          </Show>
          <For each={EMOJI}>
            {(c) => (
              <>
                <div class="emoji-section" data-section={c.id}>
                  {t(`composer.emoji.categories.${c.id}`)}
                </div>
                <div class="emoji-cells">
                  <For each={c.list}>{(x) => <Cell e={x.e} label={x.w.split(' ')[0]!} />}</For>
                </div>
              </>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
