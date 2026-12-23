// What a contact's addresses and numbers are ("Work", "Mobile"): Google's names for them, which
// Outlook's three kinds of number also have; a label of the user's own is its own name.

import { t } from '../locales';

const NAMES: Record<string, () => string> = {
  mobile: () => t('addressBook.labels.mobile'),
  work: () => t('addressBook.labels.work'),
  home: () => t('addressBook.labels.home'),
  main: () => t('addressBook.labels.main'),
  workMobile: () => t('addressBook.labels.workMobile'),
  workFax: () => t('addressBook.labels.workFax'),
  homeFax: () => t('addressBook.labels.homeFax'),
  otherFax: () => t('addressBook.labels.otherFax'),
  pager: () => t('addressBook.labels.pager'),
  workPager: () => t('addressBook.labels.workPager'),
  googleVoice: () => 'Google Voice',
  other: () => t('addressBook.labels.otherKind'),
};

/** A label as shown ('' for none). */
export const labelName = (label: string | undefined): string => (label ? (NAMES[label]?.() ?? label) : '');

/** The labels to choose from, and the one it has if that's another. (Outlook has no number
 *  without one, but a new contact may bring one it doesn't know.) */
export function labelsFor(what: 'email' | 'phone', outlook: boolean, now: string): string[] {
  const all = what === 'email' ? ['home', 'work', 'other', ''] : outlook ? ['mobile', 'work', 'home'] : ['mobile', 'work', 'home', 'main', 'workFax', 'homeFax', 'other', ''];
  return all.includes(now) ? all : [now, ...all];
}
