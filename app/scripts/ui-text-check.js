// UI text checks (#92), run by the unit tests (so by CI), or on their own:
//
//   cd app && node scripts/ui-text-check.js
//
// 1. US spelling in the text users read: the app's strings and JSX text, and the strings in
//    the Rust crates (the core's messages reach the user). Comments and names aren't checked, nor other
//    languages' catalogs (`locales/da.ts`…).
// 2. A file that shows its text with t() (it imports `locales`) keeps all of it there: no text
//    written inline in JSX, in attributes people read (title, aria-label, placeholder…), or in
//    toasts and dialogs. Files not converted yet are left alone until they are.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** British spellings, and the US ones to use. */
const BRITISH = [
  [/\b(colour|favour|behaviour|honour|neighbour|flavour|humour)\w*/i, 'color, favor, behavior…'],
  [/\b(cancell|labell|travell|modell|signall)(ed|ing)\b/i, 'canceled, labeled…'],
  [/\b(organi|recogni|reali|customi|prioriti|minimi|maximi|summari|apologi|authori|optimi|synchroni|normali|initiali|finali|categori)(se|sed|ses|sing|sation|sations)\b/i, 'organize, recognize…'],
  [/\b(centre|centred|centres|grey|greyed|licence|catalogue|dialogue|programme|judgement|artefact|defence|offence|cheque|whilst)\b/i, 'center, gray, license, catalog, dialog…'],
];

/** Attributes whose text people read (or hear). */
const READ_ATTRS = new Set(['title', 'aria-label', 'aria-description', 'aria-placeholder', 'aria-roledescription', 'placeholder', 'alt', 'label']);
/** Calls whose arguments people read. */
const READ_CALLS = new Set(['showToast', 'confirmDialog', 'promptDialog', 'alertDialog']);
/** Their options' text. */
const READ_PROPS = new Set(['text', 'title', 'message', 'label', 'confirm', 'detail']);

const hasWords = (s) => /\p{L}/u.test(s);

function files(dir, ext) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== 'target' && e.name !== 'dist') out.push(...files(p, ext));
    } else if (ext.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

function spelling(text, where, problems) {
  for (const [re, use] of BRITISH) {
    const m = text.match(re);
    if (m) problems.push(`${where}: "${m[0]}" is British spelling (US English: ${use})`);
  }
}

/** Every AST node under `node`, with its parent. */
function* walk(node, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  yield [node, parent];
  for (const [k, v] of Object.entries(node)) {
    if (k === 'loc' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    if (Array.isArray(v)) for (const c of v) yield* walk(c, node);
    else if (v && typeof v === 'object') yield* walk(v, node);
  }
}

/** The text pieces in an expression people read, leaving out t()/parts() (keys and params). */
function* textIn(node) {
  if (!node) return;
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && (node.callee.name === 't' || node.callee.name === 'parts')) return;
  if (node.type === 'StringLiteral') yield [node.value, node];
  else if (node.type === 'TemplateLiteral') for (const q of node.quasis) yield [q.value.cooked ?? '', q];
  else if (node.type === 'ConditionalExpression') yield* [...textIn(node.consequent), ...textIn(node.alternate)];
  else if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression') yield* [...textIn(node.left), ...textIn(node.right)];
  else if (node.type === 'JSXExpressionContainer') yield* textIn(node.expression);
}

function checkTs(path, problems) {
  const src = readFileSync(path, 'utf8');
  const rel = relative(ROOT, path);
  const ast = parse(src, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });
  const converted = ast.program.body.some((n) => n.type === 'ImportDeclaration' && /(^|\/)locales$/.test(n.source.value));
  const at = (n) => `${rel}:${n.loc.start.line}`;
  for (const [n, parent] of walk(ast.program)) {
    // 1. Spelling: strings and JSX text (not module paths).
    if (n.type === 'StringLiteral' && parent?.type !== 'ImportDeclaration') spelling(n.value, at(n), problems);
    if (n.type === 'TemplateElement' || n.type === 'JSXText') spelling(n.type === 'JSXText' ? n.value : (n.value.cooked ?? ''), at(n), problems);
    if (!converted) continue;
    // 2. Converted files: no inline text.
    const inline = (text, node) => {
      if (hasWords(text)) problems.push(`${at(node)}: "${text.trim().slice(0, 50)}" is written inline: put it in src/locales/en.ts and show it with t()`);
    };
    if (n.type === 'JSXText') inline(n.value, n);
    if (n.type === 'JSXAttribute' && READ_ATTRS.has(n.name.name)) for (const [s, node] of textIn(n.value)) inline(s, node);
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && READ_CALLS.has(n.callee.name)) {
      for (const a of n.arguments) {
        if (a.type === 'ObjectExpression') {
          for (const p of a.properties) if (p.type === 'ObjectProperty' && READ_PROPS.has(p.key.name ?? p.key.value)) for (const [s, node] of textIn(p.value)) inline(s, node);
        } else for (const [s, node] of textIn(a)) inline(s, node);
      }
    }
  }
}

/** The string literals in Rust source, with their lines (comments skipped). */
function* rustStrings(src) {
  let i = 0;
  let line = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') line++;
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (let j = i; j < stop; j++) if (src[j] === '\n') line++;
      i = stop;
      continue;
    }
    // Raw strings: r"…", r#"…"#.
    const raw = /^r(#*)"/.exec(src.slice(i, i + 10));
    if (raw && !/\w/.test(src[i - 1] ?? '')) {
      const close = '"' + raw[1];
      const start = i + raw[0].length;
      const end = src.indexOf(close, start);
      const stop = end < 0 ? src.length : end;
      yield [src.slice(start, stop), line];
      for (let j = i; j < stop; j++) if (src[j] === '\n') line++;
      i = stop + close.length;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      const at = line;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\') {
          if (src[j + 1] === '\n') line++;
          s += src[j + 1];
          j += 2;
          continue;
        }
        if (src[j] === '\n') line++;
        s += src[j++];
      }
      yield [s, at];
      i = j + 1;
      continue;
    }
    // A char literal ('"', '\''), not a lifetime ('a).
    if (c === "'") {
      const m = /^'(\\.|[^\\'])'/.exec(src.slice(i, i + 4)) ?? /^'\\u\{[0-9a-fA-F]+\}'/.exec(src.slice(i, i + 12));
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
}

/** Every problem found, as "path:line: what". */
export function uiTextProblems() {
  const problems = [];
  // (Another language's catalog isn't English: "Programme" is German.)
  const translation = (f) => /[\\/]locales[\\/](?!en\.ts$|index\.ts$)[^\\/]+$/.test(f);
  for (const f of files(join(ROOT, 'app/src'), ['.ts', '.tsx'])) if (!translation(f)) checkTs(f, problems);
  for (const dir of ['crates', 'app/src-tauri/src']) {
    for (const f of files(join(ROOT, dir), ['.rs'])) {
      // (SQL comments in the schema aren't read by anyone using the app; CANCELLED is iCalendar's word.)
      for (const [s, line] of rustStrings(readFileSync(f, 'utf8'))) spelling(s.replace(/--[^\n]*|\bCANCELLED\b/g, ''), `${relative(ROOT, f)}:${line}`, problems);
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = uiTextProblems();
  for (const p of problems) console.log(p);
  console.log(problems.length ? `${problems.length} problem(s)` : 'UI text: ok');
  process.exitCode = problems.length ? 1 : 0;
}
