import { createSignal, type Accessor } from 'solid-js';
import { loadPref, onPrefSaved, savePref } from './format';
import { broadcast, onBroadcast } from './windows';

// Settings: the choices the app keeps, read and changed through here so every window has the
// same (the main window, compose windows, and Settings should it get a window of its own).
//
// - `localSetting`: kept on this computer (localStorage). Saved where it's changed; every other
//   window follows from the storage event, which a page gets for another page's change.
// - `coreSetting`: kept and enforced by the core (its `settings` table). Changed through it;
//   the other windows are told and ask it again.
// - `takeSettings`: options changed on another of the user's computers (lib/settingsSync.ts), put
//   to use as if changed here. `onTaken` for one that isn't a `localSetting`.
// - `tellChanged` / `onChanged`: lists the core keeps (accounts, signatures…). The window that
//   changed one fetches it again and tells the others, which fetch it too.

// ------------------------------------------------------------- on this computer

/** Turns what was saved (null when nothing was, or it wasn't JSON) into a value. */
export type Valid<T> = (raw: unknown) => T;
/** On unless turned off. */
export const onUnlessOff: Valid<boolean> = (raw) => raw !== false;
/** Off unless turned on. */
export const offUnlessOn: Valid<boolean> = (raw) => raw === true;
/** One of `values`, else the first. */
export const oneOf =
  <T extends string>(values: readonly T[]): Valid<T> =>
  (raw) =>
    values.includes(raw as T) ? (raw as T) : values[0]!;

const watchers = new Map<string, (raw: unknown) => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    const watch = e.key == null ? undefined : watchers.get(e.key);
    if (!watch) return;
    let raw: unknown = null;
    try {
      raw = e.newValue == null ? null : JSON.parse(e.newValue);
    } catch {
      /* not JSON: as if unset */
    }
    watch(raw);
  });
}

export interface LocalOptions<T> {
  /** In every window, whenever it changes (not at first): apply it to the page. */
  effect?: (v: T) => void;
  /** Only in the window it was changed in, after `effect`: tell the core, once. */
  tell?: (v: T) => void;
  /** Changed on another computer, it's in use here from the next start (its `effect` would
   *  start the window again, whatever is being written in it). */
  atStart?: boolean;
}

/** A choice kept on this computer under `key`, the same in every window. */
export function localSetting<T>(key: string, valid: Valid<T>, o: LocalOptions<T> = {}): readonly [Accessor<T>, (v: T) => void] {
  const [get, setSig] = createSignal<T>(valid(loadPref<unknown>(key, null)));
  watchers.set(key, (raw) => {
    const v = valid(raw);
    setSig(() => v);
    if (!o.atStart || loadPref<unknown>(TAKEN_AT_START, null) !== key) o.effect?.(v);
  });
  takers.set(key, (raw) => {
    const v = valid(raw);
    setSig(() => v);
    if (!o.atStart) o.effect?.(v);
    o.tell?.(v);
  });
  if (o.atStart) atStart.add(key);
  const set = (v: T) => {
    if (o.atStart) localStorage.removeItem(TAKEN_AT_START);
    setSig(() => v);
    savePref(key, v);
    o.effect?.(v);
    o.tell?.(v);
  };
  return [get, set] as const;
}

/** What puts an option taken from another computer to use in this window: `takers`, where it's
 *  taken (the other windows follow from the storage event); `plainTakers`, in every window. */
const takers = new Map<string, (raw: unknown) => void>();
/** Those in use from the next start (`atStart`), and where the last one taken is noted: the
 *  other windows then don't start again for it either. */
const atStart = new Set<string>();
const TAKEN_AT_START = 'settings.takenAtStart';
const plainTakers = new Map<string, (raw: unknown) => void>();

/** For an option that isn't a `localSetting`: show it as `raw` (null: not set), without saving. */
export function onTaken(key: string, show: (raw: unknown) => void): void {
  plainTakers.set(key, show);
}
onBroadcast('settings-taken', ({ keys }) => {
  for (const key of keys) plainTakers.get(key)?.(loadPref<unknown>(key, null));
});

/** Options changed on another computer, by key (null: not set there): saved, and in use. */
export function takeSettings(options: Record<string, unknown>): void {
  const keys = Object.keys(options);
  if (!keys.length) return;
  const late = keys.find((key) => atStart.has(key));
  if (late != null) localStorage.setItem(TAKEN_AT_START, JSON.stringify(late));
  for (const key of keys) {
    if (options[key] == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(options[key]));
  }
  for (const key of keys) (takers.get(key) ?? plainTakers.get(key))?.(options[key]);
  broadcast('settings-taken', { keys });
}

// ------------------------------------------------------------- kept by the core

/** A choice the core keeps (`name` tells the windows which). Asked for once, the first time
 *  it's read; until the core answers it reads as `fallback`. */
export function coreSetting<T>(
  name: string,
  fallback: T,
  get: () => Promise<T>,
  set: (v: T) => Promise<void>,
): readonly [Accessor<T>, (v: T) => Promise<void>] {
  const [value, setValue] = createSignal<T>(fallback);
  let asked = false;
  const ask = () => void get().then((v) => setValue(() => v), () => {});
  const again = () => {
    if (asked) ask();
  };
  choices.set(name, again);
  onBroadcast('setting-changed', (p) => {
    if (p.name === name) again();
  });
  const read = (): T => {
    if (!asked) {
      asked = true;
      ask();
    }
    return value();
  };
  const write = async (v: T): Promise<void> => {
    asked = true;
    setValue(() => v);
    await set(v);
    broadcast('setting-changed', { name });
    changedHere(null);
  };
  return [read, write] as const;
}

const choices = new Map<string, () => void>();
/** The core changed a choice by itself: every window asks it again. */
export function choiceChanged(name: string): void {
  choices.get(name)?.();
  broadcast('setting-changed', { name });
}

// ------------------------------------------------------------- lists the core keeps

/** What a window can be told changed (it then fetches it again). */
export type Shared = 'accounts' | 'accountDetails' | 'logos' | 'signatures' | 'identities' | 'cards' | 'google';

/** This window changed `what` (and has fetched it again): the others fetch it too. */
export function tellChanged(what: Shared): void {
  broadcast('changed', { what });
  changedHere(null);
}

/** Another window changed `what`. */
export function onChanged(what: Shared, cb: () => void): void {
  onBroadcast('changed', (p) => {
    if (p.what === what) cb();
  });
}

// ------------------------------------------------------------- any of them

const anyChange: ((key: string | null) => void)[] = [];
const changedHere = (key: string | null) => {
  for (const cb of anyChange) cb(key);
};

/** Something was changed, in this window or another: a choice kept on this computer (`key`), or
 *  (null) something the core keeps. */
export function onAnyChange(cb: (key: string | null) => void): void {
  if (!anyChange.length) {
    onPrefSaved(changedHere);
    window.addEventListener('storage', (e) => {
      if (e.key != null) changedHere(e.key);
    });
    onBroadcast('changed', () => changedHere(null));
    onBroadcast('setting-changed', () => changedHere(null));
  }
  anyChange.push(cb);
}
