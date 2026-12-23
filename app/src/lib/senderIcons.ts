import { createSignal, type Accessor } from 'solid-js';
import { api } from '../api';
import { loadPref, savePref } from './format';
import { localSetting } from './settings';

// Sender pictures: the sender's own photo when they're a Google contact with one, else the logo
// or website icon of their domain, looked up and kept by the core (crate::icons), on mail its
// domain vouches for only (a forged message gets initials, not the company's picture).
// Asked for once per address per run; until it's known (or when there's none) the avatar shows
// initials.

/** How far pictures may be looked up (Settings › General): looking a domain's picture up
 *  contacts it, so each level lets more senders tell their mail was shown. Off until chosen. */
export type PictureLevel = 'off' | 'contacts' | 'known' | 'all';
const LEVELS: PictureLevel[] = ['off', 'contacts', 'known', 'all'];
const LEVEL_PREF = 'ui.senderPictureLevel';
/** The level View options' switch turns back on to. */
const LAST_PREF = 'ui.senderPictureLast';

function validLevel(saved: unknown): PictureLevel {
  if ((LEVELS as unknown[]).includes(saved)) return saved as PictureLevel;
  // Before levels: a plain on/off switch, on meaning "companies you write to".
  return loadPref<boolean>('ui.senderPictures', false) === true ? 'known' : 'off';
}
export const [pictureLevel, setPictureLevel] = localSetting<PictureLevel>(LEVEL_PREF, validLevel, {
  tell: (l) => {
    if (l !== 'off') savePref(LAST_PREF, l);
  },
});
/** Pictures shown at all (rows make room for them). */
export const senderPictures = () => pictureLevel() !== 'off';
/** View options' switch: off, or back to the level last chosen. */
export function setSenderPictures(on: boolean): void {
  const last = loadPref<string | null>(LAST_PREF, null);
  setPictureLevel(on ? (last && last !== 'off' && (LEVELS as string[]).includes(last) ? (last as PictureLevel) : 'known') : 'off');
}

const byAddr = new Map<string, { addr: string; value: Accessor<string | null>; ask: () => void }>();

/** These contacts may have another picture now: ask again for those shown before, which stay up
 *  until the answer. */
export function refreshSenderIcons(addrs: string[]): void {
  const those = new Set(addrs.map((a) => a.trim().toLowerCase()));
  for (const i of byAddr.values()) if (those.has(i.addr)) i.ask();
}

/** The picture for an address (a data: URL), once known; null meanwhile or when there's none.
 *  `vouched`: the message's From domain is vouched for, or it's no message (a contact); else
 *  only a contact's own photo. Asked for again when the level changes (it's part of the key,
 *  and read here). */
export function senderIcon(addr: string, vouched: boolean): string | null {
  const level = pictureLevel();
  const a = addr.trim().toLowerCase().replace(/^<|>$/g, '');
  if (level === 'off' || !a.includes('@')) return null;
  const key = `${level}|${vouched ? 'v' : '-'}|${a}`;
  let got = byAddr.get(key);
  if (!got) {
    const [value, set] = createSignal<string | null>(null);
    const ask = () => void api.senderIcon(a, level, vouched).then(set, () => {});
    got = { addr: a, value, ask };
    byAddr.set(key, got);
    ask();
  }
  return got.value();
}
