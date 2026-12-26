import { Select } from './Select';
import { batch, createEffect, createMemo, createResource, createRoot, createSignal, For, Index, on, onCleanup, onMount, Show } from 'solid-js';
import { api, errorMessage, type Card, type ContactDay, type ContactDetails } from '../api';
import { cardFor, cards, emptyCard, loadCards, reloadCards } from '../lib/addressBook';
import { inNameOrder, joinName, listedAs, splitName, type NameOrder } from '../lib/contactNames';
import { labelName, labelsFor } from '../lib/contactLabels';
import { localSetting } from '../lib/settings';
import { newMessageTo } from '../lib/compose';
import { chipsOf as chips, inSource, isStarred, setSource, where } from '../lib/contactSources';
import { directoryCard, directoryOf, enough, needsSignIn, searchDirectory } from '../lib/directory';
import { hint } from '../lib/shortcuts';
import { intlLocale, t } from '../locales';
import { accounts, setMainView, setSearchQuery, setSearchScope } from '../state';
import { senderPictures } from '../lib/senderIcons';
import { loadPicture } from '../lib/pictures';
import { addressMenu } from './AddressMenu';
import { Avatar } from './Avatar';
import { googleLink, googleStatus, isOutlook, OUTLOOK_MAX, reloadGoogleStatus, syncGoogle, syncGoogleSoon } from '../lib/googleContacts';
import { showToast } from './Toast';
import { confirmDialog } from './Actions';
import { framePicture, FramePictureHost } from './FramePicture';
import { GroupButtons } from './ContactGroups';
import { openContextMenu } from './ContextMenu';
import { CloseIcon, ImageIcon, PeopleIcon, PlusIcon, SlidersIcon } from './Icons';
import { focusSearch } from './SearchBar';

// The address book, a view of its own: everyone kept, searchable, in the list pane
// (`ContactList`); the one chosen in the reader pane (`ContactCard`), to change, write to, or
// see their mail. With Google or Outlook contacts linked, the sidebar chooses whose
// (lib/contactSources): everyone, one account's, one of its groups (Outlook's categories),
// the contacts kept only on this computer or a group of those, or a company directory: then the list is who the
// search finds there, to write to or add to the contacts.

/** A contact to show when the view opens (e.g. "In contacts" in the sender panel), or a new one
 *  prefilled (name, address). */
const [opening, setOpening] = createSignal<{ id: number } | { name: string; email: string } | null>(null);
export function openContacts(at?: { id: number } | { name: string; email: string }): void {
  setOpening(at ?? null);
  setMainView('contacts');
}

/** "14 May 1971", or "14 May" for a birthday without a year (in the user's language). */
function dayText(d: ContactDay): string {
  const date = new Date(Date.UTC(d.year ?? 2000, d.month - 1, d.day));
  return date.toLocaleDateString(intlLocale, { day: 'numeric', month: 'long', ...(d.year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

// The state they share (the list on the left, the contact on the right), here so either can be
// placed where the layout wants it: the list in the list pane or the sidebar, the contact in
// the reader pane.
const [query, setQuery] = createSignal('');
const [form, setForm] = createSignal<Card | null>(null);
const [saved, setSaved] = createSignal<string>('');
const [msg, setMsg] = createSignal<string | null>(null);
/** The contact shown is being changed (its form), not read (its card). */
const [editing, setEditing] = createSignal(false);
let search: HTMLInputElement | undefined;
let nameInput: HTMLInputElement | undefined;
let editButton: HTMLButtonElement | undefined;

/** How the list writes names, and sorts them: "Jane Doe" or "Doe, Jane". */
const [nameOrder, setNameOrder] = localSetting<NameOrder>('contacts.nameOrder', (raw) => (raw === 'last' ? 'last' : 'first'));
const sorted = createRoot(() => createMemo(() => inNameOrder(cards(), nameOrder(), intlLocale)));

/** Who was found in the company directory, for what's typed (`q`), or why it couldn't be searched. */
const [found, setFound] = createSignal<{ account: number; q: string; cards: Card[]; error: string | null } | null>(null);
/** Signing in again for it is under way, in the browser; and how often that was done (it's asked again then). */
const [signingIn, setSigningIn] = createSignal(false);
const [signedIn, setSignedIn] = createSignal(0);
async function signInAgain(accountId: number) {
  setSigningIn(true);
  try {
    await api.directoryConnect(accountId);
    setSignedIn((n) => n + 1);
  } catch (e) {
    const text = errorMessage(e);
    if (text !== 'Sign-in canceled.') showToast({ kind: 'error', text });
  }
  // (It's turned off if it can't be searched all the same.)
  await reloadGoogleStatus();
  setSigningIn(false);
}
/** As many as are asked for. */
const FOUND_MAX = 50;

const shown = createRoot(() =>
  createMemo(() => {
    const q = query().trim().toLowerCase();
    const s = where();
    if (s.kind === 'directory') return found()?.account === s.id ? inNameOrder(found()!.cards, nameOrder(), intlLocale) : [];
    return sorted().filter(
      (c) => inSource(c, s) && (!q || [c.name, listedAs(c, nameOrder()), c.company, c.notes, ...c.emails, ...c.phones].some((f) => f.toLowerCase().includes(q))),
    );
  }),
);

const key = (c: Card | null) => JSON.stringify(c);
/** A picture chosen in the form and not saved yet (null: taken away; undefined: as it was). */
const [photoEdit, setPhotoEdit] = createSignal<string | null | undefined>(undefined);
/** What can be done with the contact's picture: Outlook doesn't let other apps take one away,
 *  nor (in a personal account) change it. */
const photos = () => (form()?.google == null ? 'any' : (googleLink(form()!.google!)?.photos ?? 'any'));
const newPhoto = () => (photos() === 'none' ? undefined : photoEdit());
const dirty = () => !!form() && (key(form()) !== saved() || newPhoto() !== undefined);
/** Something written and not saved: kept while another view is open. (Not a new contact with
 *  nothing in it yet.) */
const unfinished = () => {
  const f = form();
  return !!f && dirty() && (f.id !== 0 || !!newPhoto() || [f.first, f.last, f.company, f.notes, ...f.emails, ...f.phones].some((x) => x.trim()));
};
/** A card as the form holds it: a copy, with a line to type an address in. */
const forForm = (c: Card): Card => ({ ...c, emails: c.emails.length ? [...c.emails] : [''], emailLabels: c.emails.length ? [...c.emailLabels] : [''], phones: [...c.phones], phoneLabels: [...c.phoneLabels] });
function choose(c: Card | null) {
  const copy = c ? forForm(c) : null;
  batch(() => {
    setForm(copy);
    setSaved(key(copy));
    setMsg(null);
    setEditing(false);
    setPhotoEdit(undefined);
  });
}
/** The contact shown was changed elsewhere (a sync, another window): show it as it is now. What's
 *  been typed and not saved stays, and saving it then doesn't put the other fields back. */
function follow(c: Card) {
  const f = form();
  const now = forForm(c);
  if (!f || key(now) === saved()) return;
  const before = JSON.parse(saved()) as Card;
  const changed = (k: keyof Card) => JSON.stringify(f[k]) !== JSON.stringify(before[k]);
  // (Addresses and numbers go with their labels.)
  const together: (keyof Card)[][] = [['emails', 'emailLabels'], ['phones', 'phoneLabels']];
  const typed = (Object.keys(f) as (keyof Card)[]).filter((k) => (together.find((g) => g.includes(k)) ?? [k]).some(changed));
  batch(() => {
    setForm({ ...now, ...Object.fromEntries(typed.map((k) => [k, f[k]])) });
    setSaved(key(now));
    setMsg(null);
  });
}
/** Where a new contact goes: the account being looked at, else the last place chosen, if
 *  still linked. */
const lastPlace = () => {
  const s = where();
  if (s.kind === 'account' || s.kind === 'group') return s.id;
  if (s.kind === 'local') return null;
  if (s.kind === 'directory' && googleLink(s.id)) return s.id;
  const g = Number(localStorage.getItem('contacts.saveIn') ?? 0);
  return googleStatus()?.links.some((l) => l.accountId === g) ? g : null;
};
function startNew(name = '', email = '') {
  cameFrom = form()?.id || null;
  const [first, last] = splitName(name);
  choose({ ...emptyCard(), first, last, emails: [email], google: lastPlace() });
  setSaved('');
  edit();
}
/** Someone in the company directory, as a new contact. */
function addFound(c: Card) {
  cameFrom = c.id;
  const [first, last] = c.first || c.last ? [c.first, c.last] : splitName(c.name);
  choose({ ...emptyCard(), first, last, emails: [...c.emails], emailLabels: [...c.emailLabels], google: lastPlace() });
  setSaved('');
  edit();
}
/** Someone in the directory who's a contact already: that contact. */
function showContact(c: Card) {
  batch(() => {
    setQuery('');
    setSource({ kind: 'all' });
    choose(c);
  });
}
/** The form in the card's place. */
function edit() {
  setMsg(null);
  setEditing(true);
  queueMicrotask(() => nameInput?.focus());
}
/** Back to the card as it was; a new one's: to the contact that was open. */
let cameFrom: number | null = null;
function cancel() {
  const id = form()?.id || cameFrom;
  choose(cards().find((c) => c.id === id) ?? shown().find((c) => c.id === id) ?? shown()[0] ?? null);
  queueMicrotask(() => editButton?.focus());
}
async function newContact() {
  if (dirty() && !(await confirmDialog(t('addressBook.leaveConfirm'), t('addressBook.leave')))) return;
  startNew();
}
async function pick(c: Card) {
  if (dirty() && !(await confirmDialog(t('addressBook.leaveConfirm'), t('addressBook.leave')))) return;
  choose(c);
}

const set = (patch: Partial<Card>) => form() && setForm({ ...form()!, ...patch });

// What Google or Outlook has beyond these fields (title, addresses, birthday…), for a contact of
// theirs: shown, and edited there; and any contact's photo. Fetched again when another contact is chosen, and
// when the cards change (a sync brought something in).
// A resource keeps its last value while it has nothing to fetch (a new contact) or is
// fetching another's: shown only when it's this contact's.
const [fetched, { refetch: refetchDetails }] = createRoot(() =>
  createResource(
    () => (form() && form()!.id > 0 ? form()!.id : null),
    async (id, { value }: { value: { id: number; d: ContactDetails | null } | undefined }) => {
      const now = { id, d: await api.contactDetails(id).catch(() => null) };
      // The same again: nothing on screen is redrawn.
      return JSON.stringify(now) === JSON.stringify(value) ? value! : now;
    },
  ),
);
const details = () => {
  const f = fetched();
  return f && f.id === form()?.id ? f.d : null;
};
/** The picture just saved, until `details` has it. */
const [photoKept, setPhotoKept] = createSignal<{ id: number; photo: string | null } | null>(null);
/** The picture to show: the one just chosen, else the contact's. */
const photo = () => {
  const chosen = newPhoto();
  if (chosen !== undefined) return chosen;
  const kept = photoKept();
  return kept && kept.id === form()?.id ? kept.photo : (details()?.photo ?? null);
};
/** Something to take away: the contact's picture where that's allowed, or the one just chosen. */
const canRemovePhoto = () => !!photo() && (photos() === 'any' || !!newPhoto());
const removePhoto = () => setPhotoEdit(photos() === 'any' && details()?.photo ? null : undefined);
async function choosePhoto(file: File) {
  const id = form()?.id;
  try {
    const img = await loadPicture(file);
    if (!img.naturalWidth || !img.naturalHeight) throw new Error();
    if (form()?.id !== id || !editing()) return;
    const src = await framePicture(img);
    if (!src || form()?.id !== id || !editing()) return;
    setMsg(null);
    setPhotoEdit(src);
  } catch {
    setMsg(t('addressBook.photoUnreadable'));
  }
}
/** The label for a number being added: a mobile's, or in Outlook the first with room. */
const nextPhoneLabel = () => {
  const has = (l: string) => form()!.phoneLabels.filter((x) => x === l).length;
  return !isOutlook(form()?.google) || !has('mobile') ? 'mobile' : has('work') < 2 ? 'work' : 'home';
};
/** Those with something in them, and their labels. */
const filled = (values: string[], labels: string[]) => {
  const at = values.map((_, i) => i).filter((i) => values[i]!.trim());
  return [at.map((i) => values[i]!), at.map((i) => labels[i] ?? '')] as const;
};
const role = () => [details()?.title, details()?.department].filter(Boolean).join(' · ');
const googleExtras = () => {
  const d = details();
  return !!d && (d.addresses.length > 0 || !!d.birthday || d.events.length > 0 || d.websites.length > 0 || d.relations.length > 0 || d.chat.length > 0);
};

async function save() {
  const f = form();
  if (!f) return;
  try {
    // A new one made while looking at a group of the account it goes in: in that group.
    const s = where();
    const groups = f.id === 0 ? (s.kind === 'group' && (f.google ?? null) === s.id ? [s.group] : []) : f.groups;
    const [emails, emailLabels] = filled(f.emails, f.emailLabels);
    const [phones, phoneLabels] = filled(f.phones, f.phoneLabels);
    const chosen = newPhoto();
    // (Only the picture: the contact itself isn't sent again.)
    const same = f.id !== 0 && key(f) === saved();
    const id = same ? f.id : await api.saveCard({ ...f, emails, emailLabels, phones, phoneLabels, groups });
    if (f.id === 0) {
      try {
        localStorage.setItem('contacts.saveIn', String(f.google ?? 0));
      } catch {
        /* only a convenience */
      }
    }
    // The contact is saved even if its picture can't be: said, on its card.
    let failed: string | null = null;
    if (chosen !== undefined) {
      try {
        await api.setCardPhoto(id, chosen);
        setPhotoKept({ id, photo: chosen });
      } catch (e) {
        failed = errorMessage(e);
      }
    }
    if (f.google != null) syncGoogleSoon(f.google);
    await reloadCards();
    choose(cards().find((c) => c.id === id) ?? null);
    setMsg(failed ?? t('addressBook.saved'));
    queueMicrotask(() => editButton?.focus());
    if (chosen !== undefined && !failed) {
      await refetchDetails();
      setPhotoKept(null);
    }
  } catch (e) {
    setMsg(errorMessage(e));
  }
}
async function remove() {
  const f = form();
  if (!f?.id) return;
  const who = f.name || f.company || f.emails[0] || t('addressBook.thisContact');
  const there = f.google != null ? googleEmail(f.google) : null;
  const text = there ? t(isOutlook(f.google) ? 'addressBook.deleteOutlook' : 'addressBook.deleteGoogle', { name: who, account: there }) : t('addressBook.deleteConfirm', { name: who });
  if (!(await confirmDialog(text, t('addressBook.delete')))) return;
  try {
    await api.deleteCard(f.id);
    if (f.google != null) syncGoogleSoon(f.google);
    await reloadCards();
    choose(shown()[0] ?? null);
  } catch (e) {
    setMsg(errorMessage(e));
  }
}
const addresses = () => (form()?.emails ?? []).map((e) => e.trim()).filter(Boolean);
const googleEmail = (accountId: number) =>
  googleStatus()?.links.find((l) => l.accountId === accountId)?.googleEmail ?? accounts()?.find((a) => a.id === accountId)?.email ?? 'Google';
/** Where a linked account's contacts are kept: "Google Contacts · john.doe@example.com". */
const keptIn = (accountId: number) => t(isOutlook(accountId) ? 'addressBook.outlookContacts' : 'addressBook.googleContacts', { email: googleEmail(accountId) });
/** Whether the contact has room for another address or phone number (Outlook's have a few places). */
const roomFor = (what: 'emails' | 'phones') => !isOutlook(form()?.google) || form()![what].length < OUTLOOK_MAX[what];
// The browser may be signed in to several Google accounts: open the contact in the one it's in.
const googleHref = (href: string) => {
  const g = form()?.google;
  if (g == null || isOutlook(g)) return href;
  const email = googleEmail(g);
  return email.includes('@') ? `${href}?authuser=${encodeURIComponent(email)}` : href;
};
function write() {
  const f = form();
  if (!f || !addresses().length) return;
  newMessageTo([{ name: f.name || joinName(f.first, f.last) || null, addr: addresses()[0]! }]);
}
function showMail() {
  const a = addresses()[0];
  if (!a) return;
  setMainView('mail');
  setSearchScope('all');
  setSearchQuery(`from:${a}`);
  queueMicrotask(() => focusSearch());
}

/** While the address book is open, wherever its list is: what opening it shows, and the
 *  choice following the source and changes made elsewhere. */
export function ContactsSession() {
  onMount(() => {
    batch(() => {
      setQuery('');
      if (!unfinished()) choose(null);
    });
    // Opening it brings in what changed in Google meanwhile.
    void reloadGoogleStatus(false).then(() => syncGoogle());
    void loadCards().then(async () => {
      const o = opening();
      setOpening(null);
      // Left with something unsaved: still there, unless someone else is asked for and it may go.
      if (unfinished()) {
        if (!o || ('id' in o && o.id === form()?.id)) return;
        if (!(await confirmDialog(t('addressBook.leaveConfirm'), t('addressBook.leave')))) return;
      }
      if (o && 'id' in o) choose(cards().find((c) => c.id === o.id) ?? null);
      else if (o) startNew(o.name, o.email);
      else if (where().kind !== 'directory' && cards().length) choose(sorted()[0]!);
      else queueMicrotask(() => search?.focus());
    });
  });

  // Another source: the first of its contacts, unless the one chosen is in it (or being edited).
  createEffect(
    on(where, () => {
      const f = form();
      if (dirty() || (f?.id && shown().some((c) => c.id === f.id))) return;
      choose(shown()[0] ?? null);
    }, { defer: true }),
  );

  // The contact shown keeps up when cards change underneath (a sync, another window saved).
  createEffect(
    on(cards, () => {
      const f = form();
      if (!f || f.id <= 0) return;
      const c = cards().find((x) => x.id === f.id);
      if (c) {
        follow(c);
        void refetchDetails();
      } else if (!dirty()) choose(sorted()[0] ?? null);
    }, { defer: true }),
  );

  // The company directory is asked once typing pauses. Who was found stays until the next answer.
  let asked = 0;
  let soon: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on([where, query, signedIn], ([s, typed]) => {
      const mine = ++asked;
      clearTimeout(soon);
      const q = typed.trim();
      if (s.kind !== 'directory' || !enough(q)) return setFound(null);
      soon = setTimeout(() => {
        void searchDirectory(s.id, q, FOUND_MAX)
          .then(
            (people) => ({ cards: people.map((p) => directoryCard(s.id, p)), error: null }),
            (e) => ({ cards: [], error: errorMessage(e) }),
          )
          .then((r) => {
            if (mine === asked) setFound({ account: s.id, q, ...r });
          });
      }, 250);
    }),
  );
  onCleanup(() => {
    asked++;
    clearTimeout(soon);
  });

  return null;
}

/** A contact's circle: with no address, a color from the name (not the same for all of them).
 *  Coworkers in the directory have initials: the company's logo on each would say nothing. */
const face = (c: Card) => ({ name: c.name || c.company || null, addr: c.emails[0] || c.name || c.company, noPicture: !c.emails[0] || c.id < 0 });

/** The contact's picture, or their circle; in the form, a button to change it. */
function Picture() {
  let file!: HTMLInputElement;
  let editPhoto: HTMLButtonElement | undefined;
  // As saved: what's typed doesn't change the circle.
  const kept = () => (form() && form()!.id < 0 ? form()! : cards().find((c) => c.id === form()?.id));
  const picture = (
    <Show
      when={photo()}
      fallback={
        <Show when={kept()} keyed fallback={<span class="ct-no-face"><PeopleIcon size={30} /></span>}>
          {(c) => <Avatar {...face(c)} noPicture={face(c).noPicture || newPhoto() === null} vouched size={72} class="ct-face" />}
        </Show>
      }
    >
      {(src) => <img class="ct-photo" src={src()} alt="" />}
    </Show>
  );
  const open = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    if (!canRemovePhoto()) return file.click();
    const r = e.currentTarget.getBoundingClientRect();
    e.stopPropagation();
    openContextMenu(new MouseEvent('click', { clientX: r.left, clientY: r.bottom + 4 }), [
      { label: t('addressBook.choosePhoto'), run: () => file.click() },
      { label: t('addressBook.removePhoto'), run: removePhoto },
    ]);
  };
  const label = () => t(photo() ? 'addressBook.changePhoto' : 'addressBook.addPhoto');
  return (
    <div class="ct-pic" title={editing() && photos() === 'none' ? t('addressBook.photoInOutlook') : undefined}>
      {picture}
      <Show when={editing() && photos() !== 'none'}>
        <button
          ref={editPhoto}
          class="ct-pic-edit"
          aria-label={label()}
          aria-haspopup={canRemovePhoto() ? 'menu' : undefined}
          title={photos() === 'change' && photo() ? t('addressBook.photoRemoveInOutlook') : label()}
          onClick={open}
        >
          <span class="ct-pic-badge">
            <ImageIcon size={14} />
          </span>
        </button>
        <input
          ref={file}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          aria-label={label()}
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (f) void choosePhoto(f).then(() => editPhoto?.focus());
          }}
        />
      </Show>
    </div>
  );
}

/** The list's View options: how names are written, and so sorted. */
function NameOrderButton() {
  const open = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    // Under the button, however it was pressed (a key has no place of its own).
    const r = e.currentTarget.getBoundingClientRect();
    e.stopPropagation();
    const choice = (order: NameOrder, label: string) => ({ label, checked: nameOrder() === order, run: () => setNameOrder(order) });
    openContextMenu(new MouseEvent('click', { clientX: r.left, clientY: r.bottom + 4 }), [
      choice('first', t('addressBook.firstLast')),
      choice('last', t('addressBook.lastFirst')),
    ]);
  };
  return (
    <button class="icon-btn ct-order" aria-haspopup="menu" title={t('addressBook.nameOrder')} aria-label={t('addressBook.nameOrder')} onClick={open}>
      <SlidersIcon />
    </button>
  );
}

/** Everyone kept (of the source chosen), searchable: in the list pane, or (`aside`) in the
 *  sidebar's place when there's no one's contacts to choose between, where the sidebar's title
 *  is its title and New contact goes beside the search field. */
export function ContactList(props: { aside?: boolean }) {
  const inDirectory = () => where().kind === 'directory';
  /** Why the directory's list is empty. */
  const noneFound = () => {
    const f = found();
    if (!enough(query())) return t('addressBook.directoryPrompt');
    if (!f || (f.q !== query().trim() && !f.error)) return t('addressBook.searching');
    const again = f.error ? needsSignIn(f.error) : null;
    if (again)
      return (
        <>
          {t('addressBook.directorySignIn')} {again === 'step' ? t('addressBook.directoryStep') : ''}
          <span class="ct-signin">
            <Show
              when={signingIn()}
              fallback={
                <button class="link-btn" onClick={() => void signInAgain(f.account)}>
                  {t('accountSignIn.again')}
                </button>
              }
            >
              {t('accountSignIn.finishInBrowser')}
              <button class="link-btn" onClick={() => void api.cancelSignIn()}>
                {t('common.cancel')}
              </button>
            </Show>
          </span>
        </>
      );
    return f.error ? t('addressBook.directoryFailed', { error: f.error }) : t('addressBook.noMatch');
  };
  return (
    <div class="ct-list" classList={{ 'ct-list-side': !!props.aside }}>
      <Show when={!props.aside}>
        <header class="ct-head">
          <span class="ct-title">
            <PeopleIcon /> {t('addressBook.title')}
          </span>
          <NameOrderButton />
          <button class="icon-btn" title={t('addressBook.newContact')} aria-label={t('addressBook.newContact')} onClick={() => void newContact()}>
            <PlusIcon />
          </button>
        </header>
      </Show>
      <div class="ct-search-row">
        <input
          ref={search}
          class="st-input ct-search"
          type="search"
          placeholder={t(inDirectory() ? 'addressBook.searchDirectory' : 'addressBook.search')}
          aria-label={t(inDirectory() ? 'addressBook.searchDirectory' : 'addressBook.searchLabel')}
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
        <Show when={props.aside}>
          <NameOrderButton />
          <button class="icon-btn" title={t('addressBook.newContact')} aria-label={t('addressBook.newContact')} onClick={() => void newContact()}>
            <PlusIcon />
          </button>
        </Show>
      </div>
      <div class="ct-rows" role="listbox" aria-label={t('addressBook.contacts')}>
        <For
          each={shown()}
          fallback={
            <p class="ct-empty">
              {inDirectory() ? noneFound() : query().trim() ? t('addressBook.noMatch') : where().kind !== 'all' ? t('addressBook.noOneHere') : cards().length ? t('addressBook.noMatch') : t('addressBook.none', { key: hint('sender') })}
            </p>
          }
        >
          {(c) => (
            <button
              role="option"
              aria-selected={form()?.id === c.id}
              class="ct-row"
              classList={{ on: form()?.id === c.id }}
              onClick={() => void pick(c)}
            >
              <Show when={senderPictures()}>
                <Avatar {...face(c)} vouched size={32} class="ct-avatar" lazy />
              </Show>
              <span class="ct-row-text">
                <span class="ct-name">
                  {listedAs(c, nameOrder())}
                </span>
                <span class="ct-sub">
                  <For each={chips(c)}>{(g) => <span class="ct-chip" classList={{ star: isStarred(g.resource) }}>{g.name}</span>}</For>
                  {c.emails[0] ?? c.company}
                </span>
              </span>
            </button>
          )}
        </For>
        <Show when={inDirectory() && shown().length >= FOUND_MAX}>
          <p class="ct-empty">{t('addressBook.directoryMore', { count: FOUND_MAX })}</p>
        </Show>
      </div>
    </div>
  );
}

/** What Google or Outlook has beyond the fields here. */
function More() {
  return (
    <Show when={googleExtras() && details()}>
      {(d) => (
        <div class="ct-google-more" aria-label={t(isOutlook(form()?.google) ? 'addressBook.fromOutlook' : 'addressBook.fromGoogle')}>
          <For each={d().addresses}>
            {(a) => (
              <div class="ct-field ct-ro">
                <span>{t('addressBook.address')}</span>
                <div class="ct-ro-value ct-address">
                  {a.value}
                  <Show when={a.label}>
                    <span class="ct-kind ct-kind-after">{a.label}</span>
                  </Show>
                </div>
              </div>
            )}
          </For>
          <Show when={d().birthday}>
            {(b) => (
              <div class="ct-field ct-ro">
                <span>{t('addressBook.birthday')}</span>
                <div class="ct-ro-value">{dayText(b())}</div>
              </div>
            )}
          </Show>
          <For each={d().events}>
            {([day, kind]) => (
              <div class="ct-field ct-ro">
                <span>{kind || t('addressBook.date')}</span>
                <div class="ct-ro-value">{dayText(day)}</div>
              </div>
            )}
          </For>
          <For each={d().websites}>
            {(w) => (
              <div class="ct-field ct-ro">
                <span>{t('addressBook.website')}</span>
                <div class="ct-ro-value">
                  <Show when={/^https?:\/\//i.test(w.value)} fallback={w.value}>
                    <a href={w.value} target="_blank" rel="noopener noreferrer">
                      {w.value.replace(/^https?:\/\//i, '')}
                    </a>
                  </Show>
                  <Show when={w.label}>
                    <span class="ct-kind ct-kind-after">{w.label}</span>
                  </Show>
                </div>
              </div>
            )}
          </For>
          <For each={d().relations}>
            {(r) => (
              <div class="ct-field ct-ro">
                <span>{r.label || t('addressBook.related')}</span>
                <div class="ct-ro-value">{r.value}</div>
              </div>
            )}
          </For>
          <For each={d().chat}>
            {(c) => (
              <div class="ct-field ct-ro">
                <span>{c.label || t('addressBook.chat')}</span>
                <div class="ct-ro-value">{c.value}</div>
              </div>
            )}
          </For>
        </div>
      )}
    </Show>
  );
}

/** Opens the contact in Google Contacts or Outlook, where the rest of it is changed. */
function EditThere() {
  return (
    <Show when={details()?.link}>
      {(href) => (
        <a class="ct-google-link" href={googleHref(href())} target="_blank" rel="noopener noreferrer">
          {t(isOutlook(form()?.google) ? 'addressBook.editInOutlook' : 'addressBook.editInGoogle')}
        </a>
      )}
    </Show>
  );
}

/** The contact chosen: its card, or (Edit, a new one) the form in its place. The picture and
 *  the name's line are the same in both, so they stay where they are. */
export function ContactCard() {
  const title = (f: Card) => f.name || f.company || f.emails[0] || '';
  return (
    <div class="ct-detail">
      <Show when={form()} fallback={<p class="ct-empty ct-none">{t('addressBook.chooseSomeone')}</p>}>
        {(f) => (
          <div class="ct-form">
            <div class="ct-head">
              <Picture />
              <FramePictureHost />
              <div class="ct-head-text">
                <Show when={editing()} fallback={<h2 class="ct-big ct-full-name">{title(f())}</h2>}>
                  <div class="ct-names">
                    <input
                      ref={(el) => (nameInput = el)}
                      class="ct-big ct-first"
                      type="text"
                      placeholder={t('addressBook.firstName')}
                      aria-label={t('addressBook.firstName')}
                      value={f().first}
                      onInput={(e) => set({ first: e.currentTarget.value })}
                    />
                    <input
                      class="ct-big ct-last"
                      type="text"
                      placeholder={t('addressBook.lastName')}
                      aria-label={t('addressBook.lastName')}
                      value={f().last}
                      onInput={(e) => set({ last: e.currentTarget.value })}
                    />
                  </div>
                </Show>
                <Show when={role() || details()?.nicknames.length}>
                  <div class="ct-role">
                    {role()}
                    <Show when={details()?.nicknames.length}>
                      <span class="ct-nick">
                        {role() ? ' · ' : ''}“{details()!.nicknames.join('”, “')}”
                      </span>
                    </Show>
                  </div>
                </Show>
                <Show when={!editing()}>
                  <Show when={f().name && f().company}>
                    <div class="ct-company">{f().company}</div>
                  </Show>
                  <Show when={chips(f()).length}>
                    <div class="ct-card-chips">
                      <For each={chips(f())}>{(g) => <span class="ct-chip" classList={{ star: isStarred(g.resource) }}>{g.name}</span>}</For>
                    </div>
                  </Show>
                </Show>
              </div>
            </div>
            <Show when={editing()} fallback={<Reading card={f()} />}>
              <EditForm card={f()} />
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

/** The card: what there is, to read, copy and write to. */
function Reading(props: { card: Card }) {
  const why = () => (addresses().length ? undefined : t('addressBook.noAddress'));
  const phones = () => props.card.phones;
  /** Someone in the company directory (its account), and the contact with their address, if any. */
  const directory = () => directoryOf(props.card.id);
  const contact = () => cardFor(addresses()[0] ?? '');
  return (
    <>
      <div class="ct-actions ct-card-actions">
        <button class="btn secondary" disabled={!addresses().length} title={why()} onClick={write}>
          {t('addressBook.write')}
        </button>
        <button class="btn secondary" disabled={!addresses().length} title={why()} onClick={showMail}>
          {t('addressBook.showMail')}
        </button>
        <Show when={directory() == null && props.card.google == null}>
          <GroupButtons card={props.card} />
        </Show>
        <span class="ct-fill" />
        <span class="ct-msg">{msg() ?? ''}</span>
        <Show
          when={directory() == null}
          fallback={
            <button class="btn secondary" onClick={() => (contact() ? showContact(contact()!) : addFound(props.card))}>
              {t(contact() ? 'addressBook.showContact' : 'addressBook.addToContacts')}
            </button>
          }
        >
          <button ref={(el) => (editButton = el)} class="btn secondary" onClick={edit}>
            {t('addressBook.edit')}
          </button>
        </Show>
      </div>
      <div class="ct-facts">
        <Show when={addresses().length}>
          <div class="ct-field ct-ro">
            <span>{t('addressBook.email')}</span>
            <div class="ct-ro-value">
              <For each={addresses()}>
                {(addr, i) => {
                  const who = () => ({ name: props.card.name || null, addr });
                  return (
                    <div class="ct-fact">
                      <a
                        href={`mailto:${addr}`}
                        draggable={false}
                        title={t('addressMenu.newMessageTo', { name: addr })}
                        onClick={(e) => {
                          e.preventDefault();
                          newMessageTo([who()]);
                        }}
                        onContextMenu={(e) => addressMenu(e, who())}
                      >
                        {addr}
                      </a>
                      <Show when={labelName(props.card.emailLabels[i()])}>{(k) => <span class="ct-kind ct-kind-after">{k()}</span>}</Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
        <Show when={phones().length}>
          <div class="ct-field ct-ro">
            <span>{t('addressBook.phone')}</span>
            <div class="ct-ro-value">
              <For each={phones()}>
                {(p, i) => (
                  <div class="ct-fact">
                    {p}
                    <Show when={labelName(props.card.phoneLabels[i()])}>{(k) => <span class="ct-kind ct-kind-after">{k()}</span>}</Show>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
        <More />
        <Show when={props.card.notes.trim()}>
          <div class="ct-field ct-ro">
            <span>{t('addressBook.notes')}</span>
            <div class="ct-ro-value ct-address ct-notes-text">{props.card.notes}</div>
          </div>
        </Show>
      </div>
      <div class="ct-foot">
        <span class="ct-where-text">{directory() != null ? t('addressBook.companyDirectory', { email: accounts()?.find((a) => a.id === directory())?.email ?? '' }) : props.card.google != null ? keptIn(props.card.google) : t('addressBook.thisComputer')}</span>
        <EditThere />
      </div>
    </>
  );
}

/** What an address or number is: "Work", "Mobile"… */
function LabelPick(props: { what: 'email' | 'phone'; n: number; value: string; onChange: (label: string) => void }) {
  return (
    <Select
      class="ct-label"
      label={t(props.what === 'email' ? 'addressBook.emailLabel' : 'addressBook.phoneLabel', { n: props.n })}
      value={props.value}
      options={labelsFor(props.what, isOutlook(form()?.google), props.value).map((value) => ({ value, label: labelName(value) || t('addressBook.labels.none'), muted: !value }))}
      onChange={props.onChange}
    />
  );
}

/** The form: a new contact, or one being changed. */
function EditForm(props: { card: Card }) {
  const f = () => props.card;
  return (
    <>
      <div class="ct-field ct-where">
        <span>{t('addressBook.savedIn')}</span>
        <Show
          when={f().id === 0 && (googleStatus()?.links.length ?? 0) > 0}
          fallback={<span class="ct-where-text">{f().google != null ? keptIn(f().google!) : t('addressBook.thisComputer')}</span>}
        >
          <Select
            class="ct-save-in"
            label={t('addressBook.saveIn')}
            value={f().google ?? null}
            options={[
              { value: null, label: t('addressBook.thisComputer') },
              ...(googleStatus()?.links ?? []).map((l) => ({ value: l.accountId as number | null, label: keptIn(l.accountId) })),
            ]}
            onChange={(google) => set({ google })}
          />
        </Show>
      </div>
      <label class="ct-field">
        <span>{t('addressBook.company')}</span>
        <input class="st-input" type="text" value={f().company} onInput={(e) => set({ company: e.currentTarget.value })} />
      </label>
      <div class="ct-field">
        <span>{t('addressBook.email')}</span>
        <div class="ct-multi">
          <Index each={f().emails}>
            {(e, i) => (
              <div class="ct-line">
                <input
                  class="st-input"
                  type="email"
                  aria-label={t('addressBook.emailN', { n: i + 1 })}
                  value={e()}
                  onInput={(ev) => set({ emails: f().emails.map((x, j) => (j === i ? ev.currentTarget.value : x)) })}
                />
                <Show when={!isOutlook(f().google)}>
                  <LabelPick what="email" n={i + 1} value={f().emailLabels[i] ?? ''} onChange={(l) => set({ emailLabels: f().emails.map((_, j) => (j === i ? l : (f().emailLabels[j] ?? ''))) })} />
                </Show>
                <Show when={f().emails.length > 1}>
                  <button class="icon-btn" aria-label={t('addressBook.removeEmail', { n: i + 1 })} onClick={() => set({ emails: f().emails.filter((_, j) => j !== i), emailLabels: f().emailLabels.filter((_, j) => j !== i) })}>
                    <CloseIcon size={11} />
                  </button>
                </Show>
              </div>
            )}
          </Index>
          <Show when={roomFor('emails')} fallback={<span class="ct-add ct-full">{t('addressBook.outlookEmails', { count: OUTLOOK_MAX.emails })}</span>}>
            <button class="link-btn ct-add" onClick={() => set({ emails: [...f().emails, ''], emailLabels: [...f().emailLabels, ''] })}>
              {t('addressBook.addAddress')}
            </button>
          </Show>
        </div>
      </div>
      <div class="ct-field">
        <span>{t('addressBook.phone')}</span>
        <div class="ct-multi">
          <Index each={f().phones}>
            {(p, i) => (
              <div class="ct-line">
                <input
                  class="st-input"
                  type="tel"
                  aria-label={t('addressBook.phoneN', { n: i + 1 })}
                  value={p()}
                  onInput={(ev) => set({ phones: f().phones.map((x, j) => (j === i ? ev.currentTarget.value : x)) })}
                />
                <LabelPick what="phone" n={i + 1} value={f().phoneLabels[i] ?? ''} onChange={(l) => set({ phoneLabels: f().phones.map((_, j) => (j === i ? l : (f().phoneLabels[j] ?? ''))) })} />
                <button class="icon-btn" aria-label={t('addressBook.removePhone', { n: i + 1 })} onClick={() => set({ phones: f().phones.filter((_, j) => j !== i), phoneLabels: f().phoneLabels.filter((_, j) => j !== i) })}>
                  <CloseIcon size={11} />
                </button>
              </div>
            )}
          </Index>
          <Show when={roomFor('phones')} fallback={<span class="ct-add ct-full">{t('addressBook.outlookPhones', { count: OUTLOOK_MAX.phones })}</span>}>
            <button class="link-btn ct-add" onClick={() => set({ phones: [...f().phones, ''], phoneLabels: [...f().phoneLabels, nextPhoneLabel()] })}>
              {t('addressBook.addPhone')}
            </button>
          </Show>
        </div>
      </div>
      <label class="ct-field">
        <span>{t('addressBook.notes')}</span>
        <textarea class="st-input ct-notes" rows={4} value={f().notes} onInput={(e) => set({ notes: e.currentTarget.value })} />
      </label>
      <Show when={details()?.link}>
        <div class="ct-field ct-ro">
          <span />
          <EditThere />
        </div>
      </Show>
      <div class="ct-actions">
        <Show when={f().id}>
          <button class="link-btn ct-delete" onClick={() => void remove()}>
            {t('addressBook.delete')}
          </button>
        </Show>
        <span class="ct-fill" />
        <span class="ct-msg">{msg() ?? ''}</span>
        <button class="btn secondary" onClick={cancel}>
          {t('common.cancel')}
        </button>
        <button class="btn primary" disabled={!dirty()} onClick={() => void save()}>
          {t('addressBook.save')}
        </button>
      </div>
    </>
  );
}
