import { createSignal, onCleanup } from 'solid-js';
import { api, errorMessage, events, type MessageDetail } from '../api';
import { onBroadcast } from './windows';

// ------------------------------------------------------------- shared detail cache

const CACHE_MAX = 80;
const cache = new Map<string, MessageDetail>();
const cacheKey = (id: number, remote: boolean) => `${id}:${remote ? 1 : 0}`;

export function cacheGet(id: number, remote: boolean): MessageDetail | undefined {
  const k = cacheKey(id, remote);
  const early = ahead.get(id);
  if (early) {
    // Opened: from here on it's kept like any other read.
    ahead.delete(id);
    cachePut(early.plain, false);
    if (early.withImages) cachePut(early.withImages, true);
  }
  const v = cache.get(k);
  if (v) {
    cache.delete(k);
    cache.set(k, v);
  }
  return v;
}

export function cachePut(d: MessageDetail, remote: boolean): void {
  cache.set(cacheKey(d.id, remote), d);
  while (cache.size > CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

/** Forget every cached body (images now load for a whole sender). */
export function cacheClear(): void {
  cache.clear();
  forgetAhead();
}

/** Mark cached copies as "Load images" remembered. */
export function cacheMarkRemoteAllowed(id: number): void {
  for (const r of [false, true]) {
    const hit = cache.get(cacheKey(id, r));
    if (hit) hit.remoteAllowed = true;
  }
}

// ------------------------------------------------------------- reading ahead

/** The messages likely opened next (the rows beside the open one), read already so they show at
 *  once. Apart from the cache, as they're only good while nothing changed: any change to the
 *  mail or to a rule about images (one may be in Spam now, or no longer load its images) and
 *  they're read again. */
const ahead = new Map<number, { plain: MessageDetail; withImages: MessageDetail | null }>();
let aheadWanted: number[] = [];
let aheadRun = 0;
let aheadTimer: ReturnType<typeof setTimeout> | undefined;
/** After the open message is in, so as not to compete with it; a key held down reads none. */
const AHEAD_WAIT_MS = 200;
/** At most this often after changes: a sync makes many in a row. */
const AHEAD_AGAIN_MS = 1000;
let aheadAgainAt = 0;

/** Read these messages before they're opened, those downloaded (nothing is marked read). */
export function readAhead(ids: number[]): void {
  if (ids.length === aheadWanted.length && ids.every((id, i) => aheadWanted[i] === id)) return;
  aheadWanted = ids;
  aheadAgainAt = Math.min(aheadAgainAt, performance.now());
  startAhead(AHEAD_WAIT_MS);
}

function startAhead(wait: number): void {
  const run = ++aheadRun;
  clearTimeout(aheadTimer);
  if (!aheadWanted.length) return;
  aheadTimer = setTimeout(async () => {
    // (Not sooner: the one being opened now is among them, and the reader hasn't asked for it yet.)
    for (const id of ahead.keys()) if (!aheadWanted.includes(id)) ahead.delete(id);
    for (const id of aheadWanted) {
      if (ahead.has(id) || cache.has(cacheKey(id, false))) continue;
      const plain = await api.getMessageAhead(id, false).catch(() => null);
      // (Its images always load: opening it asks for it with them next.)
      const withImages = plain?.remoteAllowed && plain.hasRemoteContent ? await api.getMessageAhead(id, true).catch(() => null) : null;
      if (run !== aheadRun) return; // others are wanted now, or something changed as it was read
      if (plain) ahead.set(id, { plain, withImages });
    }
  }, wait);
}

function forgetAhead(): void {
  ahead.clear();
  // Soon the first time (opening an unread message is such a change, as it's marked read), then
  // a while after the last time; one already to come is enough.
  const now = performance.now();
  if (aheadAgainAt > now) return;
  const wait = Math.max(AHEAD_WAIT_MS, aheadAgainAt + AHEAD_AGAIN_MS - now);
  aheadAgainAt = now + wait;
  startAhead(wait);
}
void events.onMessagesChanged(forgetAhead);
onBroadcast('setting-changed', ({ name }) => {
  if (name === 'remoteSenders' || name === 'domainRules') cacheClear();
});

// ------------------------------------------------------------- message-ready

/** id -> time a `message-ready` arrived; closes the race where the event beats the null reply. */
export const readyAt = new Map<number, number>();
const readyListeners = new Set<(id: number) => void>();
void events.onMessageReady(({ id }) => {
  // Its body came, or changed (a draft saved again): a copy kept from before is out of date.
  cache.delete(cacheKey(id, false));
  cache.delete(cacheKey(id, true));
  if (aheadWanted.includes(id)) forgetAhead();
  readyAt.set(id, performance.now());
  if (readyAt.size > 500) readyAt.clear();
  readyListeners.forEach((fn) => fn(id));
});

/** Subscribe to `message-ready` for the lifetime of the current owner. */
export function onMessageReady(fn: (id: number) => void): void {
  readyListeners.add(fn);
  onCleanup(() => readyListeners.delete(fn));
}

// ------------------------------------------------------------- per-message body loader

export type BodyPhase = 'loading' | 'downloading' | 'ready' | 'error';

/**
 * Loads one message body via get_message with the full null → message-ready dance,
 * the shared cache, and the remembered "Load images" choice. Must run inside an owner.
 */
export function createMessageBody(id: number) {
  const [phase, setPhase] = createSignal<BodyPhase>('loading');
  const [shown, setShown] = createSignal<{ d: MessageDetail; remote: boolean } | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let wantRemote = false;
  let token = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function show(d: MessageDetail, remote: boolean) {
    // Remembered "Load images" but we asked without: fetch the unstripped version.
    if (d.remoteAllowed && !remote && d.hasRemoteContent) {
      wantRemote = true;
      void load();
      return true;
    }
    setShown({ d, remote: remote || d.remoteAllowed });
    setPhase('ready');
    return false;
  }

  async function load() {
    if (disposed) return;
    const my = ++token;
    const remote = wantRemote;
    clearTimeout(retryTimer);
    setError(null);
    const hit = cacheGet(id, remote);
    if (hit) {
      show(hit, remote);
      return;
    }
    if (phase() !== 'downloading' && !shown()) setPhase('loading');
    const started = performance.now();
    try {
      const d = await api.getMessage(id, remote);
      if (my !== token || disposed) return;
      if (d) {
        cachePut(d, remote);
        show(d, remote);
        return;
      }
      setPhase('downloading');
      const r = readyAt.get(id);
      if (r !== undefined && r >= started) {
        void load();
        return;
      }
      retryTimer = setTimeout(() => {
        if (my === token) void load();
      }, 10_000);
    } catch (e) {
      if (my !== token || disposed) return;
      setError(errorMessage(e));
      setPhase('error');
    }
  }

  onMessageReady((rid) => {
    // Downloaded at last, or changed while shown (a draft saved again): read it (again). What's
    // shown stays until the new one is in.
    if (rid === id && (phase() === 'downloading' || phase() === 'ready')) void load();
  });
  onCleanup(() => {
    disposed = true;
    clearTimeout(retryTimer);
  });

  void load();

  return {
    phase,
    shown,
    error,
    retry: () => void load(),
    /** "Load images": show them now and remember the choice for this message. */
    loadImages() {
      cacheMarkRemoteAllowed(id);
      api.setAllowRemote(id, true).catch(() => {});
      wantRemote = true;
      void load();
    },
    /** Always load images from everyone at the sender's domain (this message's now too). */
    alwaysFromDomain() {
      void api.allowRemoteDomain(id).then(() => {
        cacheClear();
        cacheMarkRemoteAllowed(id);
        wantRemote = true;
        void load();
      }, () => {});
    },
    /** Always load images from this sender (this message's now too). */
    alwaysFromSender() {
      void api.allowRemoteSender(id).then(() => {
        cacheClear();
        cacheMarkRemoteAllowed(id);
        wantRemote = true;
        void load();
      }, () => {});
    },
  };
}
