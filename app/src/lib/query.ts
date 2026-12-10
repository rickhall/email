// Tiny parser for the quick-search syntax (see api-contract.md). Used by the mock backend
// and for highlighting matched words in result rows. The real matching happens in core.

export type Field = 'any' | 'from' | 'to' | 'subject' | 'body' | 'attachment' | 'header' | 'tag' | 'state';

export interface Term {
  field: Field;
  /** normalized words; more than one = phrase */
  words: string[];
  neg: boolean;
  /** the term's text as typed (quotes removed) — tag: matches it whole */
  raw: string;
  /** `is:starred`, `-is:read`, `has:attachment`: a message's state, as View options › Show */
  state?: State;
}

export type State = 'starred' | 'unread' | 'read' | 'attachment';

/** The states search knows (as the core's `search::State`); any other `is:x` is text. */
const STATES: Record<string, State> = {
  'is:starred': 'starred',
  'is:flagged': 'starred',
  'is:unread': 'unread',
  'is:read': 'read',
  'has:attachment': 'attachment',
  'has:attachments': 'attachment',
};

/** Lowercase and strip accents. */
export function norm(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

export function tokenize(s: string): string[] {
  return norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

const FIELD_RE = /^(from|to|subject|body|attachment|header|tag):/i;

/** A query as a tree, as the core's `search::Node`: `OR`, `AND`, `NOT` (also `-` and `!`) and
 *  brackets, AND binding tighter. Operators count only in capitals and unquoted. */
export type QueryNode = { kind: 'term'; term: Term } | { kind: 'and' | 'or'; parts: QueryNode[] } | { kind: 'not'; node: QueryNode };

type Token = { word: string } | 'OR' | 'AND' | 'NOT' | '(' | ')';

function tokens(q: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '(' || c === ')') {
      out.push(c);
      i++;
    } else if (c === '-' || c === '!') {
      // `-term`, `!term`, `-(…)`: a lone `-` or `!` is nothing.
      i++;
      if (i < q.length && !/\s/.test(q[i]!)) out.push('NOT');
    } else {
      // A word up to whitespace or a closing bracket, quotes kept (`from:"Ada L"` is one).
      let word = '';
      let quoted = false;
      while (i < q.length) {
        const d = q[i]!;
        if (d === '"') quoted = !quoted;
        else if (!quoted && (/\s/.test(d) || d === ')')) break;
        word += d;
        i++;
      }
      out.push(word === 'OR' || word === 'AND' || word === 'NOT' ? word : { word });
    }
  }
  return out;
}

function termOf(word: string): Term | null {
  const m = FIELD_RE.exec(word);
  const raw = (m ? word.slice(m[0].length) : word).replace(/"/g, ' ').trim();
  const state = !m ? STATES[raw.toLowerCase()] : undefined;
  if (state) return { field: 'state', words: [], neg: false, raw, state };
  const words = tokenize(raw);
  if (words.length === 0) return null;
  return { field: (m?.[1]?.toLowerCase() as Field | undefined) ?? 'any', words, neg: false, raw };
}

/** A query as a tree (null when it has nothing in it); the same grammar as the core's. */
export function parseTree(q: string): QueryNode | null {
  const ts = tokens(q);
  let at = 0;
  const join = (kind: 'and' | 'or', parts: QueryNode[]): QueryNode | null => (parts.length === 0 ? null : parts.length === 1 ? parts[0]! : { kind, parts });
  const or = (): QueryNode | null => {
    const branches: QueryNode[] = [];
    for (;;) {
      const n = and();
      if (n) branches.push(n);
      if (ts[at] !== 'OR') break;
      at++;
    }
    return join('or', branches);
  };
  const and = (): QueryNode | null => {
    const parts: QueryNode[] = [];
    while (at < ts.length && ts[at] !== 'OR' && ts[at] !== ')') {
      if (ts[at] === 'AND') {
        at++;
        continue;
      }
      const n = unary();
      if (n) parts.push(n);
    }
    return join('and', parts);
  };
  const unary = (): QueryNode | null => {
    const t = ts[at++];
    if (t === 'NOT') {
      const next = ts[at];
      if (next === undefined || next === 'OR' || next === 'AND' || next === ')') return null;
      const n = unary();
      return n && { kind: 'not', node: n };
    }
    if (t === '(') {
      const n = or();
      if (ts[at] === ')') at++;
      return n;
    }
    if (t && typeof t === 'object') {
      const term = termOf(t.word);
      return term && { kind: 'term', term };
    }
    return null;
  };
  const parts: QueryNode[] = [];
  // A stray `)` ends `or` early: what follows it is still the query.
  while (at < ts.length) {
    const n = or();
    if (n) parts.push(n);
    at++;
  }
  return join('and', parts);
}

/** Does it name something a message has (as the core's `Node::positive`)? A query that doesn't
 *  finds nothing: `-draft` alone, `invoice OR -draft`. A state's NOT does (`-is:read`). */
export function positive(n: QueryNode): boolean {
  switch (n.kind) {
    case 'term':
      return true;
    case 'not':
      return n.node.kind === 'term' && n.node.term.field === 'state';
    case 'and':
      return n.parts.some(positive);
    case 'or':
      return n.parts.every(positive);
  }
}

/** The query's terms, each `neg` when under a NOT (an odd number of them). */
export function parseQuery(q: string): Term[] {
  const out: Term[] = [];
  const walk = (n: QueryNode, neg: boolean) => {
    if (n.kind === 'term') out.push({ ...n.term, neg });
    else if (n.kind === 'not') walk(n.node, !neg);
    else for (const p of n.parts) walk(p, neg);
  };
  const tree = parseTree(q);
  if (tree) walk(tree, false);
  return out;
}

/** Does a tokenized field contain the term (every word exact, last word as prefix, consecutive)? */
export function fieldMatches(tokens: string[], words: string[]): boolean {
  const last = words.length - 1;
  outer: for (let i = 0; i + last < tokens.length; i++) {
    for (let k = 0; k < last; k++) if (tokens[i + k] !== words[k]) continue outer;
    if (tokens[i + last]!.startsWith(words[last]!)) return true;
  }
  return false;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex for highlighting: the positive words of the query matched as word prefixes,
 * case-insensitive. Group 1 is the preceding boundary char, group 2 the match.
 * Accent-insensitivity is approximate (plain ASCII queries only highlight ASCII prefixes).
 */
export function highlightRegex(q: string, field?: 'from' | 'subject' | 'body', plainActive = true): RegExp | null {
  const words = new Set<string>();
  for (const t of parseQuery(q)) {
    if (t.neg) continue;
    // Plain terms only where the user searches; prefixed terms only in their own field.
    const applies = field == null || (t.field === 'any' ? plainActive : t.field === field);
    if (applies) for (const w of t.words) words.add(w);
  }
  if (words.size === 0) return null;
  const alt = [...words].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  return new RegExp(`(^|[^\\p{L}\\p{N}])(${alt})`, 'giu');
}

export type HlPart = { t: string; hit: boolean };

export function highlightParts(text: string, re: RegExp | null): HlPart[] {
  if (!re || !text) return [{ t: text, hit: false }];
  const parts: HlPart[] = [];
  let last = 0;
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) {
    const start = (m.index ?? 0) + (m[1]?.length ?? 0);
    const len = m[2]?.length ?? 0;
    if (len === 0) continue;
    if (start > last) parts.push({ t: text.slice(last, start), hit: false });
    parts.push({ t: text.slice(start, start + len), hit: true });
    last = start + len;
  }
  if (last < text.length) parts.push({ t: text.slice(last), hit: false });
  return parts;
}
