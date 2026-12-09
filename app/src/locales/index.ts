import { translator, type Catalog, type Translator } from '../lib/i18n';
import { da } from './da';
import { en } from './en';
import { zhCN } from './zh-CN';

/** The languages Settings › General offers, each named in itself. Another is a catalog beside
 *  `en.ts` with the same keys (`satisfies Translation<typeof en>`), added here. */
export const LANGUAGES = [
  { id: 'en', name: 'English' },
  // Drafts (#112): what isn’t translated yet shows in English.
  { id: 'da', name: 'Dansk' },
  { id: 'zh-CN', name: '简体中文' },
] as const;
export type Language = (typeof LANGUAGES)[number]['id'];

/** Where the choice is kept (this computer's, as the window's other options). */
export const LANGUAGE_KEY = 'ui.language';

/** The window's language: chosen in Settings, else English. Read once, as the window starts:
 *  a change starts the windows again (`lib/language.ts`). */
export const language: Language = (() => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LANGUAGE_KEY) ?? 'null');
    return LANGUAGES.some((l) => l.id === v) ? (v as Language) : 'en';
  } catch {
    return 'en';
  }
})();
// The page says its language: the system picks fonts for it (Chinese characters' own).
if (typeof document !== 'undefined') document.documentElement.lang = language;

/** For `Intl`'s dates and numbers: the chosen language's, so a list in Danish says "torsdag" and
 *  "oktober"; in English (the default) the system's own, as before a language could be chosen. */
export const intlLocale: string | undefined = language === 'en' ? undefined : language;

const catalogs: Record<Language, Catalog> = { en, da, 'zh-CN': zhCN };

/** The UI's text (#92): `t('tags.menu.manage')`, `t('tags.removeNamed', { name })`, in the
 *  window's language, with English where it has no text yet. */
export const { t, parts } = translator(catalogs[language], language, en) as Translator<typeof en>;
