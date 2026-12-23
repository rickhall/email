import { createMemo, createRoot } from 'solid-js';
import { platform } from './platform';
import { localSetting } from './settings';
import { t } from '../locales';

// One source of truth for keyboard shortcuts: the handlers look keys up here (commandFor), the
// sheet and Settings render the sections, tooltips use hint(). The remappable keys come from a
// preset (Gmail's or Thunderbird's keys), with the user's changes from Settings on top; arrows,
// Esc, the app's own ⌘/Ctrl combos and the like are fixed.

/** "Mod" = ⌘ on macOS, Ctrl elsewhere. */
export const MOD = platform === 'macos' ? '⌘' : 'Ctrl';
const SHIFT = platform === 'macos' ? '⇧' : 'Shift';

/**
 * A key as stored: `KeyboardEvent.key` for a key pressed without ⌘/Ctrl/Alt (so `U` is
 * Shift+U and `#` is whatever produces # on the layout), or a ⌘/Ctrl combo such as "Mod+R" or
 * "Mod+Shift+R" (letters upper case, Shift spelled out).
 */
export type Key = string;

export interface Command {
  id: string;
  desc: string;
  /** Always bound, not editable (arrows, Enter, the app's ⌘ combos…). */
  fixed?: Key[];
}
export interface CommandSection {
  title: string;
  items: Command[];
}

const c = (id: string, desc: string, fixed?: Key[]): Command => ({ id, desc, fixed });

// (Their text is in the window's language, read as it starts, before this runs: a change of
// language starts the window again.)
export const COMMANDS: CommandSection[] = [
  {
    title: t('shortcuts.sections.navigation'),
    items: [
      c('next', t('shortcuts.next'), ['ArrowDown']),
      c('prev', t('shortcuts.prev'), ['ArrowUp']),
      c('next-unread', t('shortcuts.nextUnread')),
      c('prev-unread', t('shortcuts.prevUnread')),
      c('open', t('shortcuts.open'), ['Enter']),
      c('first', t('shortcuts.first'), ['Home']),
      c('last', t('shortcuts.last'), ['End']),
      c('page-up', t('shortcuts.pageUp'), ['PageUp']),
      c('page-down', t('shortcuts.pageDown'), ['PageDown']),
      c('parent', t('shortcuts.parent')),
      c('goto', t('shortcuts.goto'), ['Mod+G']),
      c('rail', t('shortcuts.rail'), ['Mod+1']),
      c('flyout', t('shortcuts.flyout'), ['Mod+Shift+1']),
      c('escape', t('shortcuts.escape'), ['Escape']),
    ],
  },
  {
    title: t('shortcuts.sections.conversation'),
    items: [
      c('msg-head', t('shortcuts.msgHead'), ['Enter']),
      c('msg-step', t('shortcuts.msgStep'), ['ArrowUp', 'ArrowDown']),
      c('msg-toggle', t('shortcuts.msgToggle'), ['Enter', ' ']),
      c('msg-back', t('shortcuts.msgBack'), ['Escape']),
      c('expand-all', t('shortcuts.expandAll')),
    ],
  },
  {
    title: t('shortcuts.sections.messages'),
    items: [
      c('compose', t('shortcuts.compose')),
      c('reply', t('shortcuts.reply')),
      c('reply-all', t('shortcuts.replyAll')),
      c('forward', t('shortcuts.forward')),
      c('forward-attachment', t('shortcuts.forwardAttachment')),
      c('archive', t('shortcuts.archive')),
      c('delete', t('shortcuts.delete')),
      c('move', t('shortcuts.move')),
      c('spam', t('shortcuts.spam')),
      c('unread', t('shortcuts.unread')),
      c('star', t('shortcuts.star')),
      c('snooze', t('shortcuts.snooze')),
      c('undo', t('shortcuts.undo')),
      c('mark-all-read', t('shortcuts.markAllRead')),
    ],
  },
  {
    title: t('shortcuts.sections.tags'),
    items: [
      c('tag-menu', t('shortcuts.tagMenu')),
      c('tag-n', t('shortcuts.tagN'), ['1 – 9']),
      c('tag-clear', t('shortcuts.tagClear'), ['0']),
    ],
  },
  {
    title: t('shortcuts.sections.view'),
    items: [
      c('threaded', t('shortcuts.threaded'), ['Mod+T']),
      c('sender', t('shortcuts.sender'), ['Mod+2']),
      c('contacts', t('shortcuts.contacts'), ['Mod+Shift+B']),
      c('source', t('shortcuts.source'), ['Mod+Alt+U']),
      c('print', t('shortcuts.print'), ['Mod+P']),
      c('scope', t('shortcuts.scope'), ['Mod+Shift+A']),
      c('check-mail', t('shortcuts.checkMail')),
      c('shortcuts', t('shortcuts.shortcuts'), ['?']),
      c('settings', t('shortcuts.settings'), ['Mod+,']),
      c('minimize', t('shortcuts.minimize'), ['Mod+M']),
      c('quit', t('shortcuts.quit'), ['Mod+Q']),
    ],
  },
  {
    title: t('shortcuts.sections.search'),
    items: [
      c('search', t('shortcuts.search')),
      c('search-help', t('shortcuts.searchHelp'), ['?']),
      c('search-clear', t('shortcuts.searchClear'), ['Escape']),
      c('find', t('shortcuts.find'), ['Mod+F']),
    ],
  },
  {
    title: t('shortcuts.sections.attachments'),
    items: [
      c('att-open', t('shortcuts.attOpen'), ['Enter']),
      c('att-save', t('shortcuts.attSave'), ['Shift+Enter', 'Mod+S']),
      c('att-save-all', t('shortcuts.attSaveAll'), ['Mod+Shift+S']),
    ],
  },
];

const byId = new Map(COMMANDS.flatMap((s) => s.items).map((i) => [i.id, i]));

// ------------------------------------------------------------- presets

export type PresetId = 'gmail' | 'thunderbird';
export const PRESETS: { id: PresetId; name: string }[] = [
  { id: 'gmail', name: 'Gmail' },
  { id: 'thunderbird', name: 'Thunderbird' },
];

/**
 * Each client's own keys for the commands both clients have. A command only one of them (or
 * neither) has gets the same key in both: that client's key where there is one, unless the other
 * client uses the key for something else (Parent folder's Backspace: Thunderbird deletes with it).
 */
const PRESET_KEYS: Record<PresetId, Record<string, Key[]>> = {
  gmail: {
    next: ['j'],
    prev: ['k'],
    'next-unread': ['n'],
    'prev-unread': ['p'],
    open: ['o'],
    parent: ['Backspace'],
    compose: ['c'],
    reply: ['r'],
    'reply-all': ['a'],
    forward: ['f'],
    // Neither client has a key for it: Thunderbird's Forward with Shift, in both
    'forward-attachment': ['Mod+Shift+L'],
    archive: ['e'],
    delete: ['#'],
    move: ['v'],
    spam: ['!'],
    unread: ['U'],
    star: ['s'],
    snooze: ['b'],
    undo: ['z'],
    'tag-menu': ['l'],
    search: ['/'],
    // Gmail's "expand all" (here a toggle)
    'expand-all': [';'],
    // Gmail has neither: Thunderbird's keys
    source: ['Mod+U'],
    'mark-all-read': ['C'],
    // a browser's refresh key, and one without fn on a Mac's keyboard (Apple Mail's)
    'check-mail': ['F5', 'Mod+Shift+N'],
  },
  thunderbird: {
    next: ['f'],
    prev: ['b'],
    'next-unread': ['n'],
    'prev-unread': ['p'],
    // (Thunderbird has no key for the parent folder: Backspace deletes there, below.)
    compose: ['Mod+N'],
    reply: ['Mod+R'],
    'reply-all': ['Mod+Shift+R'],
    forward: ['Mod+L'],
    'forward-attachment': ['Mod+Shift+L'],
    archive: ['a'],
    // Thunderbird's two: Backspace is the Mac keyboard's ⌫, which deletes in the sender panel too
    delete: ['Delete', 'Backspace'],
    move: ['v'],
    // J junk, Shift+J not junk: both toggle here
    spam: ['j', 'J'],
    unread: ['m'],
    star: ['s'],
    snooze: ['B'],
    undo: ['Mod+Z'],
    'tag-menu': ['l'],
    search: ['Mod+K', 'Mod+Shift+K'],
    // Thunderbird's "expand all threads" (here a toggle)
    'expand-all': ['*'],
    source: ['Mod+U'],
    'mark-all-read': ['C'],
    // Thunderbird's "Get new messages" (also Mod+T, here group by conversation), and one without
    // fn on a Mac's keyboard (Apple Mail's)
    'check-mail': ['F5', 'Mod+Shift+N'],
  },
};

const PRESET_PREF = 'ui.keyPreset';
/** The preset the keys start from (Settings resets the user's changes along with it). */
export const [preset, setPreset] = localSetting<PresetId>(PRESET_PREF, (raw) => (raw === 'thunderbird' ? 'thunderbird' : 'gmail'));
export const presetName = (): string => PRESETS.find((p) => p.id === preset())?.name ?? '';

const presetKeys = (id: string): Key[] => PRESET_KEYS[preset()][id] ?? [];

// ------------------------------------------------------------- user bindings

const PREF = 'ui.keys';
/** Only commands the user changed: id → its remappable keys. */
const [overrides, save] = localSetting<Record<string, Key[]>>(PREF, (raw) =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Key[]>) : {},
);

/** The user has changed some keys (choosing another preset starts them over). */
export const ownKeys = (): boolean => Object.keys(overrides()).length > 0;

/** A preset's own first key for a command, as shown ('' when it has none): the setup questions
 *  show each preset's keys, whichever is chosen. */
export function presetHint(p: PresetId, id: string): string {
  const k = PRESET_KEYS[p][id]?.[0];
  return k ? label(k).join(platform === 'macos' ? '' : '+') : '';
}

/** Keys the user gave to some command: the preset's binding of them gives way. */
const claimed = createRoot(() => createMemo(() => new Set(Object.values(overrides()).flat())));

/** The remappable keys currently bound to a command. */
export function keysOf(id: string): Key[] {
  const own = overrides()[id];
  if (own) return own;
  const taken = claimed();
  return presetKeys(id).filter((k) => !taken.has(k));
}
export function isDefault(id: string): boolean {
  const own = overrides()[id];
  return !own || sameKeys(own, presetKeys(id));
}
const sameKeys = (a: Key[], b: Key[]) => a.length === b.length && a.every((k, i) => k === b[i]);

/** Keys that can't be given to a command (fixed elsewhere, or with a meaning of their own). */
const RESERVED = new Set<Key>([
  'Escape', 'Enter', 'Tab', ' ', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', '?', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);
const NAMED_OK = new Set<Key>(['Backspace', 'Delete', 'Insert', ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)]);
/** ⌘/Ctrl combos the system or the app needs (editing, windows, the fixed shortcuts above). */
const RESERVED_COMBOS = new Set<Key>([
  ...['A', 'C', 'V', 'X', 'Shift+Z', 'Q', 'W', 'H', 'M', 'Enter', '/'].map((k) => `Mod+${k}`),
  ...[...byId.values()].flatMap((cmd) => cmd.fixed ?? []).filter((k) => k.startsWith('Mod+')),
]);
/** Fixed combos the macOS menu bar handles itself (as accelerators of its items). */
const MENU_COMBOS = new Set<Key>(platform === 'macos' ? ['Mod+T', 'Mod+Shift+A', 'Mod+M'] : []);

/** A keydown as a stored key: a plain key, a "Mod+…" combo, or null (Alt, or Control on macOS). */
function keyOf(e: KeyboardEvent): Key | null {
  if (e.altKey) return null;
  const mod = platform === 'macos' ? e.metaKey : e.ctrlKey;
  if (platform === 'macos' ? e.ctrlKey : e.metaKey) return null;
  if (!mod) {
    // Caps Lock alone shouldn't turn `j` into Shift+J.
    return e.key.length === 1 && !e.shiftKey && e.getModifierState?.('CapsLock') ? e.key.toLowerCase() : e.key;
  }
  // The letter or digit itself, whatever Shift made of it (⌘⇧1 is "!" in `key`).
  const base = /^[a-z]$/i.test(e.key)
    ? e.key.toUpperCase()
    : /^(Key|Digit)./.test(e.code)
      ? e.code.slice(e.code.startsWith('Key') ? 3 : 5)
      : e.key;
  return `Mod+${e.shiftKey ? 'Shift+' : ''}${base}`;
}

export type Recorded = { ok: true; key: Key } | { ok: false; reason: string } | null;

/** The key a keydown would bind, null for a lone modifier, or why it can't be used. */
export function recordKey(e: KeyboardEvent): Recorded {
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Unidentified'].includes(e.key)) return null;
  const k = keyOf(e);
  if (!k) return { ok: false, reason: t('shortcuts.record.useOne', { mod: MOD }) };
  if (k.startsWith('Mod+')) {
    if (RESERVED_COMBOS.has(k)) return { ok: false, reason: t('shortcuts.record.reserved', { keys: label(k).join(' ') }) };
    return { ok: true, key: k };
  }
  if (RESERVED.has(k)) return { ok: false, reason: t('shortcuts.record.reserved', { keys: label(k).join(' ') }) };
  if (k.length === 1 || NAMED_OK.has(k)) return { ok: true, key: k };
  return { ok: false, reason: t('shortcuts.record.cantUse', { key: k }) };
}

/** The command a key is bound to (remappable keys only). */
export function ownerOf(key: Key): string | null {
  for (const cmd of byId.values()) if (keysOf(cmd.id).includes(key)) return cmd.id;
  return null;
}

/** Bind `key` to `id` (taking it from any other command); returns the command it was taken from. */
export function bindKey(id: string, key: Key): string | null {
  const from = ownerOf(key);
  const next = { ...overrides() };
  // A key the user gave `from` is taken back from it; one from the preset just gives way.
  if (from && from !== id && overrides()[from]) next[from] = keysOf(from).filter((k) => k !== key);
  if (!keysOf(id).includes(key)) next[id] = [...keysOf(id), key];
  save(normalize(next));
  return from && from !== id ? from : null;
}
export function unbindKey(id: string, key: Key): void {
  save(normalize({ ...overrides(), [id]: keysOf(id).filter((k) => k !== key) }));
}
/** Back to the preset's keys: one command, or all of them. */
export function resetKeys(id?: string): void {
  if (id == null) return save({});
  const next = { ...overrides() };
  delete next[id];
  save(next);
}
/** Drop overrides that equal the preset's keys. */
function normalize(o: Record<string, Key[]>): Record<string, Key[]> {
  const out: Record<string, Key[]> = {};
  for (const [id, keys] of Object.entries(o)) if (!sameKeys(keys, presetKeys(id))) out[id] = keys;
  return out;
}

const keyToCommand = createRoot(() =>
  createMemo(() => {
    const m = new Map<Key, string>();
    for (const cmd of byId.values()) {
      for (const k of cmd.fixed ?? []) if (!MENU_COMBOS.has(k) && !m.has(k)) m.set(k, cmd.id);
      for (const k of keysOf(cmd.id)) m.set(k, cmd.id);
    }
    return m;
  }),
);

/** The command for a keydown (fixed or remappable), else null. */
export function commandFor(e: KeyboardEvent): string | null {
  const k = keyOf(e);
  return k ? (keyToCommand().get(k) ?? null) : null;
}

// ------------------------------------------------------------- display

const NAMES: Record<string, string> = {
  ArrowDown: '↓', ArrowUp: '↑', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', ' ': t('shortcuts.keys.space'),
  Mod: MOD, Shift: SHIFT, Alt: platform === 'macos' ? '⌥' : 'Alt',
};

/** A key as keycaps: "j" → ["J"], "U" → [⇧, "U"], "Mod+Shift+S" → [⌘, ⇧, "S"]. */
export function label(key: Key): string[] {
  if (key.length > 1 && key.includes('+') && key !== '+') {
    return key.split('+').map((p) => NAMES[p] ?? (p.length === 1 ? p.toUpperCase() : p));
  }
  if (key.length === 1 && key !== key.toLowerCase()) return [SHIFT, key];
  return [NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key)];
}

/** All keys of a command for display: remappable first, then fixed. */
export function allKeys(id: string): Key[] {
  return [...keysOf(id), ...(byId.get(id)?.fixed ?? [])];
}

/** Short text for tooltips, e.g. hint('archive') → "E", hint('delete') → "# / Delete". */
/** A command's first key, as a menu shows it beside its item ('' when it has none). */
export function menuKey(id: string): string {
  const k = allKeys(id)[0];
  return k ? label(k).join(platform === 'macos' ? '' : '+') : '';
}

export function hint(id: string): string {
  return allKeys(id)
    .map((k) => label(k).join(platform === 'macos' ? '' : '+'))
    .join(' / ');
}
