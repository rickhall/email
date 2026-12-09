import { intlLocale, t } from '../locales';
import { sizeGroupName, sizeRangeLabel, type GroupNames } from './listGroups';

// The list's group names in the window's language, for lib/listGroups.ts, which stays free of
// imports for the unit tests. (Read once: a change of language starts the window again.)

export const GROUP_NAMES: GroupNames = {
  today: t('list.groups.today'),
  yesterday: t('list.groups.yesterday'),
  lastWeek: t('list.groups.lastWeek'),
  twoWeeksAgo: t('list.groups.twoWeeksAgo'),
  threeWeeksAgo: t('list.groups.threeWeeksAgo'),
  older: t('list.groups.older'),
  size: {
    huge: t('list.groups.size.huge'),
    veryLarge: t('list.groups.size.veryLarge'),
    large: t('list.groups.size.large'),
    medium: t('list.groups.size.medium'),
    small: t('list.groups.size.small'),
    tiny: t('list.groups.size.tiny'),
  },
};

/** A size group's name, from the core's label for it. */
export const sizeGroup = (coreLabel: string): string => sizeGroupName(coreLabel, GROUP_NAMES);

/** The name of the size group a message of `size` bytes is in. */
export const sizeGroupOf = (size: number): string => sizeGroup(sizeRangeLabel(size));

/** For the date groups' weekday and month names (MessageList, which isn't converted yet). */
export { intlLocale };
