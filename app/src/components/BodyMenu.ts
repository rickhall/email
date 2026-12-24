import { openContextMenu, type MenuItem } from './ContextMenu';
import { openSource } from './SourceView';
import { addressMenuItems } from './AddressMenu';
import { api, errorMessage } from '../api';
import { showToast } from './Toast';
import { t } from '../locales';
import { chatName } from '../lib/chats';
import { phone } from '../lib/phone';
import { openPrint } from '../lib/windows';
import { menuKey } from '../lib/shortcuts';
import { readerThread } from '../state';
import type { ThreadSummary } from '../types';
import { messageLinkItems } from '../lib/messageLink';

// The right-click menu over a message's body (the app's own, as elsewhere, instead of the
// webview's Reload / Inspect, whose Save Image does nothing here): Copy what's selected, Copy
// link address over a link, Save image as…, Copy image and Copy image address over a picture,
// Copy message ID while MCP is on, and Show source. An HTML body is a frame of its own, whose events don't reach the page: its menu is
// opened from inside it, at the same spot in the window.

function copy(text: string, doc: Document) {
  void navigator.clipboard.writeText(text).catch(() => doc.execCommand('copy'));
}

/** A name to save a picture under: the last part of its address, else its alt text. */
function pictureName(img: HTMLImageElement): string {
  const src = img.currentSrc || img.src;
  if (!src.startsWith('data:')) {
    try {
      // (A picture the app fetched itself: the address inside its own.)
      const u = new URL(src);
      const inner = u.protocol === 'mailimg:' || u.hostname === 'mailimg.localhost' ? new URL(decodeURIComponent(u.pathname.slice(1))) : u;
      const last = decodeURIComponent(inner.pathname.split('/').pop() ?? '');
      if (/\.[a-z0-9]{2,5}$/i.test(last)) return last;
    } catch {
      /* no name in it */
    }
  }
  const alt = img.alt.trim().replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 60).trim();
  return alt || 'image';
}

async function saveImage(img: HTMLImageElement) {
  try {
    const path = await api.saveImageAs(img.currentSrc || img.src, pictureName(img));
    if (path) showToast({ kind: 'ok', text: t('messageMenu.savedImage', { name: path.split(/[\\/]/).pop() ?? path }), path });
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
  }
}

/** The picture on the clipboard, as PNG (what other apps take). The clipboard is written at
 *  once, with the picture to follow, so it still counts as the user's click. */
function copyImage(img: HTMLImageElement) {
  const src = img.currentSrc || img.src;
  const png = (async () => {
    const url = src.startsWith('data:') ? src : await api.imageData(src);
    const pic = new Image();
    pic.src = url;
    await pic.decode();
    const c = document.createElement('canvas');
    // (An SVG without a size of its own: as big as it's shown.)
    c.width = pic.naturalWidth || img.naturalWidth || img.width;
    c.height = pic.naturalHeight || img.naturalHeight || img.height;
    c.getContext('2d')?.drawImage(pic, 0, 0, c.width, c.height);
    return new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error(t('messageMenu.imageNotCopied')))), 'image/png'));
  })();
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
    () => showToast({ kind: 'ok', text: t('messageMenu.imageCopied'), ms: 2000 }),
    (e) => showToast({ kind: 'error', text: errorMessage(e) }),
  );
}

/** Print message `id` (Print…), or the conversation (Ctrl/⌘+P on one). */
export function printMessage(id: number | null | undefined): void {
  if (id != null) void openPrint({ ids: [id] }).catch((e) => showToast({ kind: 'error', text: errorMessage(e) }));
}
export function printConversation(thread: ThreadSummary): void {
  void openPrint({ threadId: thread.id, folderId: thread.folderId, name: chatName(thread.id) }).catch((e) => showToast({ kind: 'error', text: errorMessage(e) }));
}

/** What's on any message's menu (its row in the list too): Print…, and the conversation it's
 *  shown in (`thread`), neither on a phone (they open a window), Copy message ID, while MCP is on,
 *  and Show source. `keys` (a list row's): Ctrl/⌘+P beside what it prints, the conversation where
 *  there's one. */
export function messageItems(id: number, thread: ThreadSummary | null = readerThread(), keys = false): MenuItem[] {
  const conversation = thread && thread.messageCount > 1 ? thread : null;
  const key = keys ? menuKey('print') : undefined;
  return [
    ...(phone() ? [] : [{ label: t('messageMenu.print'), key: conversation ? undefined : key, run: () => printMessage(id) }]),
    ...(conversation && !phone() ? [{ label: t('messageMenu.printConversation'), key, run: () => printConversation(conversation) }] : []),
    ...messageLinkItems(id),
    { label: t('messageMenu.showSource'), run: () => openSource(id) },
  ];
}

/** The picture clicked, when it's showing (not one blocked or still loading). */
function pictureAt(target: EventTarget | null): HTMLImageElement | null {
  // (A frame's nodes are of its own window's Element: `instanceof` here would never match.)
  const el = target && (target as Node).nodeType === Node.ELEMENT_NODE ? (target as Element) : null;
  const img = el?.closest('img') ?? null;
  return img && img.complete && img.naturalWidth > 0 ? img : null;
}

/** What's on a body's menu for where it was clicked: Copy (what's selected; or, given, `whole`),
 *  a link's or an address's items, a picture's. Not the message's own (`messageItems`). */
export function pointItems(doc: Document, target: EventTarget | null, whole?: string): MenuItem[] {
  const list: MenuItem[] = [];
  const selected = doc.getSelection()?.toString() ?? '';
  // The selection; or, given (a chat's bubble), the whole text.
  const text = selected.trim() ? selected : whole?.trim() ? whole : '';
  if (text) list.push({ label: t('messageMenu.copy'), run: () => copy(text, doc) });
  // (A frame's nodes are of its own window's Element: `instanceof` here would never match.)
  const el = target && (target as Node).nodeType === Node.ELEMENT_NODE ? (target as Element) : null;
  const link = el?.closest<HTMLAnchorElement>('a[href]') ?? null;
  const href = link?.href ?? '';
  if (href.toLowerCase().startsWith('mailto:')) {
    // An email address in the message: write to it, or copy it.
    let addr = href.slice(7).split('?')[0] ?? '';
    try {
      addr = decodeURIComponent(addr);
    } catch {
      /* as written */
    }
    if (addr) list.push(...addressMenuItems({ name: null, addr }));
  } else if (href && !href.startsWith('about:') && !href.startsWith('#')) {
    list.push({ label: t('messageMenu.copyLinkAddress'), run: () => copy(href, doc) });
  }
  const img = pictureAt(target);
  if (img) {
    list.push({ label: t('messageMenu.saveImage'), separatorBefore: list.length > 0, run: () => void saveImage(img) });
    list.push({ label: t('messageMenu.copyImage'), run: () => copyImage(img) });
    const src = img.currentSrc || img.src;
    if (/^https?:/i.test(src) && !/^http:\/\/mailimg\.localhost/i.test(src)) list.push({ label: t('messageMenu.copyImageAddress'), run: () => copy(src, doc) });
  }
  return list;
}

function items(messageId: number | null, doc: Document, target: EventTarget | null, whole?: string): MenuItem[] {
  const list = pointItems(doc, target, whole);
  if (messageId != null) {
    const more = messageItems(messageId);
    more[0]!.separatorBefore = !!pictureAt(target);
    list.push(...more);
  }
  return list;
}

/** The menu for an HTML body: call once its frame's document has loaded. Without a message
 *  (the original quoted under a reply), no Show source. */
export function watchFrameMenu(frame: HTMLIFrameElement, messageId: number | null): void {
  const doc = frame.contentDocument;
  if (!doc) return;
  doc.addEventListener('contextmenu', (e) => {
    const r = frame.getBoundingClientRect();
    e.preventDefault();
    const list = items(messageId, doc, e.target);
    if (list.length) openContextMenu(new MouseEvent('contextmenu', { clientX: r.left + e.clientX, clientY: r.top + e.clientY }), list);
  });
}

/** The menu for a plain-text body (in the page itself). With `whole` (a chat's bubble), Copy
 *  copies that when nothing is selected. `first`: items of the caller's over the rest (a chat's
 *  Reply). */
export function bodyMenu(e: MouseEvent, messageId: number, whole?: string, first: MenuItem[] = []): void {
  const rest = items(messageId, document, e.target, whole);
  if (first.length && rest.length) rest[0] = { ...rest[0]!, separatorBefore: true };
  openContextMenu(e, [...first, ...rest]);
}
