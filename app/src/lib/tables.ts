// Tables in the composer: how they're written in the message, and which of the tables in pasted
// HTML are tables (a page or a newsletter uses them to lay itself out too).

/** The recipient's mail app has none of the app's CSS, and Gmail and Outlook drop a stylesheet's
 *  borders: each cell carries its own. */
export const TABLE_STYLE = 'border-collapse:collapse;margin:0 0 10px';
export const CELL_STYLE = 'border:1px solid #d0d7de;padding:5px 10px;min-width:40px;height:20px;text-align:left;vertical-align:top';
export const HEAD_STYLE = `${CELL_STYLE};background:#f6f8fa;font-weight:600`;

/** A message's HTML with the paragraphs in table cells without their margins (mail apps give a
 *  bare `<p>` a line above and below, which made every row three lines tall). */
export function cellLines(html: string): string {
  return html.replace(/<(t[dh])\b[^>]*>[\s\S]*?<\/\1>/g, (cell) => cell.replace(/<p>/g, '<p style="margin:0">'));
}

/** Tables that only lay text out, taken apart: their cells' text as lines. That's one marked so,
 *  one with another inside it, or one of a single column (or cell); from a spreadsheet, only a
 *  single cell, as a column copied there is meant as one. So is one with a cell that `isCode`
 *  (a page's lines of code). The composer's own stay. */
export function withoutLayoutTables(root: HTMLElement, isCode: (cell: HTMLElement) => boolean = () => false): void {
  const sheet = !!root.ownerDocument.querySelector('google-sheets-html-origin, meta[content*="Excel" i], meta[content*="Sheet" i], [data-sheets-root]');
  const layout = [...root.querySelectorAll('table')].filter((t) => {
    if (t.hasAttribute('data-grid')) return false;
    if (t.getAttribute('role') === 'presentation' || t.querySelector('table')) return true;
    if ([...t.querySelectorAll('td')].some(isCode)) return true;
    if (sheet) return t.querySelectorAll('td, th').length < 2;
    return ![...t.rows].some((r) => r.cells.length > 1);
  });
  // Inner ones first.
  for (const t of layout.reverse()) {
    const cells = [...t.rows].flatMap((r) => [...r.cells]);
    t.replaceWith(
      ...cells.map((c) => {
        const d = root.ownerDocument.createElement('div');
        const style = c.getAttribute('style');
        if (style) d.setAttribute('style', style);
        d.append(...c.childNodes);
        return d;
      }),
    );
  }
}
