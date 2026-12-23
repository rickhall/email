// A contact's first and last name, and how the address book lists them: "Jane Doe" or
// "Doe, Jane". Plain logic, no imports beyond types (the unit tests run it as it is).

import type { Card } from '../types';

export type NameOrder = 'first' | 'last';

const SUFFIX = /^(jr|sr|ii|iii|iv|phd|md|dds|esq|cpa|mba)$/i;
const isSuffix = (word: string) => SUFFIX.test(word.replaceAll('.', ''));

/** A whole name as [first, last], as near as can be told (as `addressbook::split_name`):
 *  "Jane Q. Doe", or "Doe, Jane". */
export function splitName(whole: string): [string, string] {
  const name = whole.trim();
  const comma = name.indexOf(',');
  if (comma >= 0 && !isSuffix(name.slice(comma + 1).trim())) return [name.slice(comma + 1).trim(), name.slice(0, comma).trim()];
  let end = name.length;
  for (let at; (at = name.slice(0, end).trimEnd().lastIndexOf(' ')) >= 0; end = at) {
    if (!isSuffix(name.slice(at, end).trim())) return [name.slice(0, at).trim(), name.slice(at).trim()];
  }
  return [name, ''];
}

const CJK = /^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+$/;
/** The whole name (as `addressbook::join_name`). */
export function joinName(first: string, last: string): string {
  const [f, l] = [first.trim(), last.trim()];
  return CJK.test(f) && CJK.test(l) ? l + f : [f, l].filter(Boolean).join(' ');
}

type Named = Pick<Card, 'name' | 'first' | 'last' | 'company' | 'emails'>;

/** What a contact is listed as: its name in this order, else its company or first address. */
export function listedAs(c: Named, order: NameOrder): string {
  if (!c.name) return c.company || c.emails[0] || '';
  if (!c.first || !c.last) return c.name;
  // (A name kept as "Doe, Jane" there.)
  if (order === 'first') return c.name.startsWith(`${c.last},`) ? joinName(c.first, c.last) : c.name;
  // What follows it (Google's "Jr."), so a father and son stay apart.
  const at = c.name.lastIndexOf(c.last);
  const after = at > 0 ? c.name.slice(at + c.last.length) : '';
  return `${c.last}, ${c.first}${/^[\s,]/.test(after) ? after : ''}`;
}

/** The contacts by what they're listed as (`locale`'s alphabet). */
export function inNameOrder<T extends Named>(cards: T[], order: NameOrder, locale?: string): T[] {
  const { compare } = new Intl.Collator(locale, { sensitivity: 'base', numeric: true });
  return cards
    .map((c) => ({ c, all: listedAs(c, order), last: c.name && c.first && c.last ? c.last : listedAs(c, order) }))
    // By last name, then first: "Li, Zoe" before "Lin, Ann", whatever a comma sorts as.
    .sort((a, b) => (order === 'last' ? compare(a.last, b.last) || compare(a.c.first, b.c.first) : 0) || compare(a.all, b.all))
    .map((x) => x.c);
}
