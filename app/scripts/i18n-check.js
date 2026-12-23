// The translations beside English (#92, #112), run by the unit tests (so by CI), or on their own
// for a translator's list of what to do:
//
//   cd app && npm run i18n:check
//
// Each catalog in src/locales (all but en.ts and index.ts) is checked against en.ts:
// 1. It has every text English has. A text that can't be translated in the same change goes in
//    NOT_YET below, by key, until it is; meanwhile the app shows the English there.
// 2. Its keys are in en.ts's order, so the files read side by side and a diff lines up.
// (That it has only English's keys, each with the same {holes}, is the unit tests' own check.)

import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCALES = fileURLToPath(new URL('../src/locales/', import.meta.url));

/** Texts a language doesn't have yet, by its file's name: dotted keys ('tags.menu.manage'). */
// The chat view (#131), a proof of concept: in English only until it's settled.
const CHAT = ['chat.switch', 'chat.onTitle', 'chat.offTitle', 'chat.suggestTitle', 'chat.today', 'chat.replyTo', 'chat.replyAll', 'chat.reply', 'chat.answering', 'chat.stopAnswering', 'chat.edit', 'chat.editing', 'chat.stopEditing', 'chat.edited', 'chat.showVersions', 'chat.hideVersions', 'chat.versions', 'chat.react', 'chat.reactMore', 'chat.reactedBy', 'chat.you', 'chat.box', 'chat.send', 'chat.showAll', 'chat.showLess', 'chat.from', 'chat.inFolder', 'chat.showReactions', 'chat.hideReactions', 'chat.chats', 'chat.chatsTitle', 'chat.unreadChats', 'chat.allChats', 'chat.rename', 'chat.renameTitle', 'chat.renameText', 'chat.subjectIs', 'chat.noChats', 'chat.lastFrom', 'chat.picture', 'chat.unsentInDrafts', 'frame.resizeChats'];
const HIDDEN = ['conversationView.showReplies', 'conversationView.hideReplies', 'conversationView.showAllHidden', 'conversationView.hideAllHidden'];
const VIEWS = ['frame.resizeContacts'];
// The setup questions (Onboarding.tsx), new.
const ONBOARDING = [
  'settings.general.setupQuestions', 'settings.general.askAgain', 'settings.general.askAgainNote',
  'onboarding.title', 'onboarding.count', 'onboarding.next', 'onboarding.back', 'onboarding.done', 'onboarding.skip',
  'onboarding.theme.title', 'onboarding.theme.intro', 'onboarding.keys.title', 'onboarding.keys.intro', 'onboarding.keys.example',
  'onboarding.keys.own', 'onboarding.keys.conversations', 'onboarding.keys.conversationsNote', 'onboarding.pictures.title',
  'onboarding.pictures.intro', 'onboarding.computer.title', 'onboarding.computer.intro',
  'settings.general.newAccounts', 'settings.general.askNewAccounts', 'settings.general.askNewAccountsNote',
  'onboarding.account.label', 'onboarding.account.title', 'onboarding.account.intro', 'onboarding.account.looks',
  'onboarding.account.notifications', 'onboarding.account.contacts', 'onboarding.account.dontAsk',
];
// Mail through Microsoft Graph or IMAP (the graph-first proof of concept), new.
const MAIL_WAY = ['label', 'graph', 'imap', 'toGraph', 'toImap', 'confirmGraph', 'confirmImap', 'switch', 'switched', 'sharedGraph', 'sharedImap'].map((k) => `settings.account.mailWay.${k}`);
// Asked once of a Microsoft account whose mail is still on IMAP (GraphOffer.tsx).
const SWITCH_OFFER = ['switchLabel', 'switchTitle', 'switchWhy', 'switchScan', 'switchSignIn', 'switchLater'].map((k) => `graphOffer.${k}`);
// Group by conversation's shortcut said in a toast, new.
const GROUPING = ['messageList.groupedOn', 'messageList.groupedOff'];
// Save beside a single attachment, new.
const SAVE_ONE = ['attachmentChips.menuNamed', 'attachmentChips.menuTitle'];
// Unread mail in accounts out of sight (UnreadBeyond.tsx), new.
const UNREAD_BEYOND = ['unreadCount', 'unreadAbove', 'unreadBelow', 'unreadAboveIn', 'unreadBelowIn'].map((k) => `sidebar.${k}`);
export const NOT_YET = {
  da: [...CHAT, ...HIDDEN, ...VIEWS, ...ONBOARDING, ...UNREAD_BEYOND, ...MAIL_WAY, ...SWITCH_OFFER, ...GROUPING, ...SAVE_ONE],
  de: [...CHAT, ...HIDDEN, ...VIEWS, ...ONBOARDING, ...UNREAD_BEYOND, ...MAIL_WAY, ...SWITCH_OFFER, ...GROUPING, ...SAVE_ONE],
  'zh-CN': [...CHAT, ...HIDDEN, ...VIEWS, ...ONBOARDING, ...UNREAD_BEYOND, ...MAIL_WAY, ...SWITCH_OFFER, ...GROUPING, ...SAVE_ONE],
};

const isText = (v) => typeof v === 'string' || (typeof v === 'object' && v !== null && 'other' in v);

/** English and each other catalog: [file name without .ts, catalog]. */
export async function catalogs() {
  const out = [];
  for (const f of readdirSync(LOCALES).filter((f) => f.endsWith('.ts') && f !== 'index.ts').sort()) {
    const mod = await import(pathToFileURL(LOCALES + f).href);
    const values = Object.values(mod).filter((v) => typeof v === 'object' && v !== null);
    if (values.length === 1) out.push([f.slice(0, -3), values[0]]);
  }
  return out;
}

/** What `catalog` lacks of English's, and where its keys aren't in English's order. */
export function catalogProblems(name, catalog, en, notYet = NOT_YET[name] ?? []) {
  const problems = [];
  const pending = new Set(notYet);
  const walk = (ours, theirs, path) => {
    for (const [k, v] of Object.entries(ours)) {
      const key = path + k;
      if (isText(v)) {
        if (theirs?.[k] === undefined && !pending.has(key)) problems.push(`${name}: ${key}: not translated (English: ${JSON.stringify(v)})`);
      } else walk(v, theirs?.[k], `${key}.`);
    }
    if (theirs && typeof theirs === 'object' && !isText(theirs)) {
      const order = Object.keys(ours);
      const shared = Object.keys(theirs).filter((k) => order.includes(k));
      const expected = order.filter((k) => shared.includes(k));
      const at = shared.findIndex((k, i) => k !== expected[i]);
      if (at >= 0) problems.push(`${name}: ${path}${shared[at]}: out of order (en.ts has ${path}${expected[at]} here)`);
    }
  };
  walk(en, catalog, '');
  for (const key of pending) {
    const has = key.split('.').reduce((o, k) => o?.[k], catalog) !== undefined;
    if (has) problems.push(`${name}: ${key}: translated, so out of NOT_YET`);
  }
  return problems;
}

/** Every problem in every catalog. */
export async function i18nProblems() {
  const all = await catalogs();
  const en = all.find(([name]) => name === 'en')?.[1];
  if (!en) return ['en.ts: not found'];
  return all.filter(([name]) => name !== 'en').flatMap(([name, catalog]) => catalogProblems(name, catalog, en));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await i18nProblems();
  for (const p of problems) console.log(p);
  console.log(problems.length ? `${problems.length} problem(s)` : 'Translations: complete, in English’s order');
  process.exitCode = problems.length ? 1 : 0;
}
