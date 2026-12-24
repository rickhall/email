import { createSignal } from 'solid-js';
import { isTauri } from '../api';
import { localSetting, onUnlessOff } from './settings';
import { phone } from './phone';

// The setup questions (components/Onboarding.tsx): a few choices worth making early, asked once
// a moment after the main window first has an account. Each question has an id; the ones
// answered (passed with Next, or skipped) are kept on this computer, so none is asked twice,
// and a question added in a later version is asked of everyone once, alone. Settings › General
// asks them all again.

/** The questions, in the order they're asked. */
export const QUESTIONS = ['theme', 'keys', 'pictures', 'computer'] as const;
export type Question = (typeof QUESTIONS)[number];
/** The ones there's something to ask here: a phone has no shortcut keys, and decides itself what
 *  starts and what opens links. */
const questions = (): Question[] => QUESTIONS.filter((q) => !phone() || (q !== 'keys' && q !== 'computer'));

const [answered, setAnswered] = localSetting<string[]>('onboarding.answered', (raw) =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [],
);

/** In the browser preview (and so the UI tests) only with `?onboarding`: it would otherwise
 *  come up over every test. */
export const onboardingEnabled =
  isTauri || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('onboarding'));

/** The questions not answered yet, in order. */
export function unanswered(): Question[] {
  const done = new Set(answered());
  return questions().filter((q) => !done.has(q));
}

/** Passed (Next, or Done): not asked again. */
export function markAnswered(q: Question): void {
  if (!answered().includes(q)) setAnswered([...answered(), q]);
}

/** Skipped (Skip, Esc): these aren't asked again either. */
export function skip(questions: Question[]): void {
  const done = new Set(answered());
  setAnswered([...answered(), ...questions.filter((q) => !done.has(q))]);
}

/** The questions being asked now (null: none). */
const [asking, setAsking] = createSignal<Question[] | null>(null);
export { asking };

/** Ask these now. */
export function ask(questions: Question[]): void {
  if (questions.length) setAsking(questions);
}

export function stopAskingNow(): void {
  setAsking(null);
}

// ------------------------------------------------------------- each account added

/** Each account added is asked about (its name and marker, notifications…) unless "Don't ask
 *  for new accounts" turned it off; Settings › General turns it back on. */
export const [askNewAccounts, setAskNewAccounts] = localSetting('onboarding.newAccounts', onUnlessOff);

/** Accounts added, not asked about yet: one at a time, once no other dialog is open. */
const [accountQueue, setAccountQueue] = createSignal<number[]>([]);
export { accountQueue };

/** Just added: ask about it (after the Microsoft offer, before the questions above). */
export function askAboutAccount(id: number): void {
  if (onboardingEnabled && askNewAccounts() && !accountQueue().includes(id)) setAccountQueue([...accountQueue(), id]);
}

export function accountAsked(id: number): void {
  setAccountQueue(accountQueue().filter((x) => x !== id));
}

/** Settings › General: every question again, now. */
export function askAgain(): void {
  setAnswered([]);
  ask(questions());
}
