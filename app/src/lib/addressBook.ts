import { createSignal } from 'solid-js';
import { api, type Card } from '../api';
import { refreshSenderIcons } from './senderIcons';
import { onChanged, tellChanged } from './settings';

// The address book (kept by the core), shared by every window.

const [cards, setCards] = createSignal<Card[]>([]);
export { cards };

let loaded: Promise<Card[]> | null = null;

export function loadCards(): Promise<Card[]> {
  loaded ??= api.listCards().then(
    (c) => (setCards(c), c),
    (e) => {
      loaded = null;
      throw e;
    },
  );
  return loaded;
}

/** Fetch them again (after a change), here and in the other windows. */
export async function reloadCards(tell = true): Promise<void> {
  loaded = null;
  const before = cards();
  const now = await loadCards();
  // Their pictures too, beside their mail and in the list.
  refreshSenderIcons([...before, ...now].flatMap((c) => c.emails));
  if (tell) tellChanged('cards');
}
onChanged('cards', () => void reloadCards(false).catch(() => {}));

/** The card holding this address (any case), if any. */
export function cardFor(addr: string): Card | undefined {
  const a = addr.trim().toLowerCase();
  return cards().find((c) => c.emails.some((e) => e.toLowerCase() === a));
}

export const emptyCard = (): Card => ({ id: 0, name: '', first: '', last: '', emails: [''], phones: [], emailLabels: [''], phoneLabels: [], company: '', notes: '', google: null });
