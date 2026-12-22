import { createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type { Editor } from '@tiptap/core';
import { t } from '../locales';

// The composer's Table button: outside a table, a grid to pick the new one's size from; in one,
// what can be done with its rows and columns.

const COLS = 8;
const ROWS = 6;

/** Whether the cursor's table has its first row as headings. */
function hasHeaderRow(ed: Editor): boolean {
  const { $from } = ed.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name !== 'table') continue;
    let all = true;
    n.firstChild?.forEach((c) => (all &&= c.type.name === 'tableHeader'));
    return all;
  }
  return false;
}

export function TableMenu(props: { ref: (el: HTMLDivElement) => void; editor: Editor; onDone: () => void }) {
  const ed = props.editor;
  const inside = ed.isActive('table');
  const [size, setSize] = createSignal({ cols: 3, rows: 3 });
  const insert = (cols: number, rows: number) => {
    props.onDone();
    // After what's selected, not in its place.
    ed.chain().focus().setTextSelection(ed.state.selection.to).insertTable({ cols, rows, withHeaderRow: rows > 1 }).run();
  };
  const act = (f: () => void) => () => {
    props.onDone();
    f();
  };
  const run = () => ed.chain().focus();
  // The last row or column: the table goes with it.
  const deleteRow = () => void (run().deleteRow().run() || run().deleteTable().run());
  const deleteColumn = () => void (run().deleteColumn().run() || run().deleteTable().run());

  // The arrows pick a size too, and Enter takes it (the text keeps the focus).
  onMount(() => {
    if (inside) return;
    const onKey = (e: KeyboardEvent) => {
      const s = size();
      if (e.key === 'ArrowRight') setSize({ ...s, cols: Math.min(COLS, s.cols + 1) });
      else if (e.key === 'ArrowLeft') setSize({ ...s, cols: Math.max(1, s.cols - 1) });
      else if (e.key === 'ArrowDown') setSize({ ...s, rows: Math.min(ROWS, s.rows + 1) });
      else if (e.key === 'ArrowUp') setSize({ ...s, rows: Math.max(1, s.rows - 1) });
      else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) insert(s.cols, s.rows);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => window.removeEventListener('keydown', onKey, true));
  });

  const Item = (p: { label: string; checked?: boolean; onClick: () => void }) => (
    <button class="tbl-item" role={p.checked == null ? 'menuitem' : 'menuitemcheckbox'} aria-checked={p.checked} tabIndex={-1} onClick={p.onClick}>
      <span class="tbl-check" aria-hidden="true">{p.checked ? '✓' : ''}</span>
      {p.label}
    </button>
  );
  return (
    <div ref={props.ref} class="tbl-menu" role={inside ? 'menu' : 'dialog'} aria-label={t('composer.toolbar.table')} onMouseDown={(e) => e.preventDefault()}>
      <Show
        when={inside}
        fallback={
          <>
            <div class="tbl-grid" style={{ 'grid-template-columns': `repeat(${COLS}, 20px)` }}>
              <For each={Array.from({ length: COLS * ROWS }, (_, i) => ({ cols: (i % COLS) + 1, rows: Math.floor(i / COLS) + 1 }))}>
                {(c) => (
                  <button
                    class="tbl-cell"
                    tabIndex={-1}
                    classList={{ on: c.cols <= size().cols && c.rows <= size().rows }}
                    aria-label={t('composer.table.size', c)}
                    onMouseEnter={() => setSize(c)}
                    onClick={() => insert(c.cols, c.rows)}
                  />
                )}
              </For>
            </div>
            <div class="tbl-size" aria-live="polite">{t('composer.table.size', size())}</div>
          </>
        }
      >
        <Item label={t('composer.table.rowAbove')} onClick={act(() => run().addRowBefore().run())} />
        <Item label={t('composer.table.rowBelow')} onClick={act(() => run().addRowAfter().run())} />
        <Item label={t('composer.table.columnBefore')} onClick={act(() => run().addColumnBefore().run())} />
        <Item label={t('composer.table.columnAfter')} onClick={act(() => run().addColumnAfter().run())} />
        <div class="tbl-sep" />
        <Item label={t('composer.table.headerRow')} checked={hasHeaderRow(ed)} onClick={act(() => run().toggleHeaderRow().run())} />
        <div class="tbl-sep" />
        <Item label={t('composer.table.deleteRow')} onClick={act(deleteRow)} />
        <Item label={t('composer.table.deleteColumn')} onClick={act(deleteColumn)} />
        <Item label={t('composer.table.deleteTable')} onClick={act(() => run().deleteTable().run())} />
      </Show>
    </div>
  );
}
