import { t } from '../locales';
import { createEffect, createSignal, For, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { pastedPictures } from '../lib/pictures';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Image from '@tiptap/extension-image';
import { api, errorMessage, type Signature } from '../api';
import { accounts } from '../state';
import { loadSignatures, pictureForSignature, reloadSignatures, sigs } from '../lib/signatures';
import { confirmDialog } from './Actions';
import { MOD } from '../lib/shortcuts';
import { accountIdentities, identities, loadIdentities, reloadIdentities } from '../lib/identities';
import { showAccountPage } from './Settings';

/** HTML the simple editor can't keep (colours, fonts, tables, layout attributes). */
const needsHtml = (html: string) => /<(table|font|center|style)\b|\sstyle\s*=|\s(bgcolor|color|face|align|valign|cellpadding)\s*=/i.test(html);
import { ImageIcon } from './Icons';

// Settings › Signatures: the list on the left, the one chosen on the right (saved as it's
// typed, like a draft), with the addresses that use it under it.

/** An address that sends with a signature (its own choice or its account's): for new messages,
 *  replies or both. */
type Use = { accountId: number; email: string; new: boolean; reply: boolean };
const useText = (u: Use) => t(u.new && u.reply ? 'signatures.use.both' : u.new ? 'signatures.use.new' : 'signatures.use.reply');

export function SignaturesSection() {
  const [current, setCurrent] = createSignal<number | null>(null);
  const [name, setName] = createSignal('');
  const [msg, setMsg] = createSignal<string | null>(null);
  const [tick, setTick] = createSignal(0);
  let nameInput!: HTMLInputElement;
  let editorEl!: HTMLDivElement;
  let editor: Editor | undefined;
  let pictureInput!: HTMLInputElement;
  /** Edited as the simple editor, or as HTML (pasted from elsewhere: colours, tables…). */
  const [mode, setMode] = createSignal<'rich' | 'html'>('rich');
  const [htmlDraft, setHtmlDraft] = createSignal('');
  /** The saved HTML (sanitized by the core), as the preview under the HTML. */
  const savedHtml = () => sigs().signatures.find((x) => x.id === current())?.html ?? '';
  async function switchMode() {
    if (!editor || current() == null) return;
    if (mode() === 'rich') {
      setHtmlDraft(editor.isEmpty ? '' : editor.getHTML());
      setMode('html');
      return;
    }
    if (
      needsHtml(htmlDraft()) &&
      !(await confirmDialog(t('signatures.switchConfirm'), t('signatures.switch')))
    )
      return;
    loading = true;
    editor.commands.setContent(htmlDraft());
    loading = false;
    setMode('rich');
    changed();
  }

  /** Put pictures (pasted, dropped or chosen) in at the cursor (or at `pos`). */
  async function addPictures(files: File[], pos?: number) {
    for (const f of files.filter((f) => f.type.startsWith('image/'))) {
      try {
        const p = await pictureForSignature(f);
        if (!editor) return;
        // After what's selected (a picture just put in stays selected: not over it).
        const at = pos ?? editor.state.selection.to;
        editor.chain().focus().insertContentAt(at, { type: 'image', attrs: p }).run();
      } catch {
        setMsg(t('signatures.pictureUnreadable', { name: f.name || '' }).trim());
      }
    }
  }
  const pictures = (list: FileList | null | undefined) => [...(list ?? [])].filter((f) => f.type.startsWith('image/'));
  /** Loading a signature into the fields isn't a change to save. */
  let loading = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    editor = new Editor({
      element: editorEl,
      extensions: [
        StarterKit.configure({
          heading: false,
          codeBlock: false,
          horizontalRule: false,
          link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
        }),
        Placeholder.configure({ placeholder: t('signatures.placeholder') }),
        // Pictures sit in the text (a logo beside a name), drag a corner to size them; kept as
        // data: URLs, sent as inline parts (the core's compose::inline_images).
        Image.configure({
          inline: true,
          allowBase64: true,
          resize: { enabled: true, directions: ['top-left', 'top-right', 'bottom-left', 'bottom-right'], alwaysPreserveAspectRatio: true, minWidth: 16, minHeight: 16 },
        }),
      ],
      editorProps: {
        handlePaste: (_view, event) => {
          const files = pastedPictures(event.clipboardData);
          if (!files.length) return false;
          void addPictures(files);
          return true;
        },
        handleDrop: (view, event) => {
          const files = pictures(event.dataTransfer?.files);
          if (!files.length) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void addPictures(files, at);
          return true;
        },
      },
      content: '',
      onUpdate: () => changed(),
      onTransaction: () => setTick((t) => t + 1),
    });
    onCleanup(() => editor?.destroy());
    void loadSignatures().then(
      (s) => setCurrent(s.signatures[0]?.id ?? null),
      (e) => setMsg(errorMessage(e)),
    );
  });
  onCleanup(() => {
    // Leaving with a change still waiting: keep it.
    if (saveTimer) {
      clearTimeout(saveTimer);
      void save();
    }
  });

  // The chosen one into the fields: one made with colours or a table (pasted HTML) opens as
  // HTML, which the simple editor would lose.
  function show(s: Signature | undefined) {
    shown = asSaved(s);
    loading = true;
    setName(s?.name ?? '');
    setHtmlDraft(s?.html ?? '');
    setMode(s && needsHtml(s.html) ? 'html' : 'rich');
    editor?.commands.setContent(s?.html ?? '');
    editor?.setEditable(s != null);
    loading = false;
    setMsg(null);
  }
  const asSaved = (s: Signature | undefined) => (s ? JSON.stringify([s.name, s.html]) : null);
  /** The chosen one as it was last read. */
  let shown: string | null = null;
  let saving = false;
  createEffect(on(current, (id) => show(sigs().signatures.find((x) => x.id === id))));
  // Changed elsewhere while it's open here (in another window, or on another computer): as it is
  // now, or the next letter typed would save the old one over it. Not while something typed
  // waits to be saved: then that counts.
  createEffect(
    on(sigs, (all) => {
      const s = all.signatures.find((x) => x.id === untrack(current));
      if (!s || asSaved(s) === shown) return;
      if (saving || saveTimer) shown = asSaved(s);
      else show(s);
    }),
  );

  function changed() {
    if (loading || current() == null) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void save(), 500);
  }

  async function save() {
    saveTimer = undefined;
    const id = current();
    if (id == null || !editor) return;
    if (!name().trim()) {
      setMsg(t('signatures.needsName'));
      return;
    }
    saving = true;
    try {
      await api.saveSignature(id, name(), mode() === 'html' ? htmlDraft().trim() : editor.isEmpty ? '' : editor.getHTML());
      await reloadSignatures();
      setMsg(null);
    } catch (e) {
      setMsg(errorMessage(e));
    }
    saving = false;
  }

  async function add() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      await save();
    }
    const n = sigs().signatures.length + 1;
    try {
      const id = await api.saveSignature(null, n === 1 ? t('signatures.newName') : t('signatures.newNameNumbered', { n }), '');
      await reloadSignatures();
      setCurrent(id);
      queueMicrotask(() => {
        nameInput.focus();
        nameInput.select();
      });
    } catch (e) {
      setMsg(errorMessage(e));
    }
  }

  async function remove() {
    const s = sigs().signatures.find((x) => x.id === current());
    const n = s ? usedBy(s.id).length : 0;
    const text = !s ? '' : n === 0 ? t('signatures.deleteConfirm', { name: s.name }) : t('signatures.deleteConfirmUsed', { name: s.name, count: n });
    if (!s || !(await confirmDialog(text, t('signatures.delete')))) return;
    clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      await api.deleteSignature(s.id);
      // (Addresses that had chosen it now have None: their table, and the composer's, reload.)
      await Promise.all([reloadSignatures(), reloadIdentities()]);
      setCurrent(sigs().signatures[0]?.id ?? null);
    } catch (e) {
      setMsg(errorMessage(e));
    }
  }

  async function select(id: number) {
    if (id === current()) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      await save();
    }
    setCurrent(id);
  }

  void loadIdentities().catch(() => {});
  /** The addresses that send with signature `id`, the accounts in their order, each account's
   *  own address first. Another address without its own (null) has its account's; 0 is none. */
  const usedBy = (id: number): Use[] => {
    const out: Use[] = [];
    for (const a of accounts() ?? []) {
      const d = sigs().defaults.find((x) => x.accountId === a.id);
      const own = { new: d?.newId ?? null, reply: d?.replyId ?? null };
      if (own.new === id || own.reply === id) out.push({ accountId: a.id, email: a.email, new: own.new === id, reply: own.reply === id });
      for (const i of accountIdentities(a.id, identities())) {
        const isNew = (i.newSignatureId ?? own.new) === id;
        const isReply = (i.replySignatureId ?? own.reply) === id;
        if (isNew || isReply) out.push({ accountId: a.id, email: i.email, new: isNew, reply: isReply });
      }
    }
    return out;
  };

  const fmt = (label: string, mark: string, key: string, run: (e: Editor) => void) => (
    <button
      class="fmt-btn"
      tabIndex={-1}
      classList={{ on: (tick(), editor?.isActive(mark) ?? false) }}
      title={`${label}${key ? ` (${key})` : ''}`}
      aria-label={label}
      disabled={current() == null || mode() === 'html'}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => editor && run(editor)}
    >
      {mark === 'bold' ? 'B' : mark === 'italic' ? 'I' : mark === 'underline' ? 'U' : '•'}
    </button>
  );

  return (
    <div class="st-body st-sigs">
      <div class="sig-cols">
        <div class="sig-list" role="listbox" aria-label={t('signatures.list')}>
          <For each={sigs().signatures}>
            {(s) => (
              <button
                role="option"
                aria-selected={current() === s.id}
                class="sig-item"
                classList={{ on: current() === s.id }}
                onClick={() => void select(s.id)}
              >
                <span class="sig-item-name">{s.name}</span>
              </button>
            )}
          </For>
          <button class="link-btn sig-add" onClick={() => void add()}>
            {t('signatures.add')}
          </button>
        </div>
        <div class="sig-edit" classList={{ empty: current() == null }}>
          <input
            ref={nameInput}
            class="st-input sig-name"
            type="text"
            placeholder={t('signatures.name')}
            aria-label={t('signatures.nameLabel')}
            disabled={current() == null}
            value={name()}
            onInput={(e) => {
              setName(e.currentTarget.value);
              changed();
            }}
          />
          <div class="sig-toolbar" role="toolbar" aria-label={t('signatures.formatting')}>
            {fmt(t('signatures.bold'), 'bold', `${MOD}B`, (e) => e.chain().focus().toggleBold().run())}
            {fmt(t('signatures.italic'), 'italic', `${MOD}I`, (e) => e.chain().focus().toggleItalic().run())}
            {fmt(t('signatures.underline'), 'underline', `${MOD}U`, (e) => e.chain().focus().toggleUnderline().run())}
            {fmt(t('signatures.bulletList'), 'bulletList', '', (e) => e.chain().focus().toggleBulletList().run())}
            <button
              class="fmt-btn sig-pic-btn"
              tabIndex={-1}
              title={t('signatures.pictureTitle')}
              aria-label={t('signatures.picture')}
              disabled={current() == null || mode() === 'html'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pictureInput.click()}
            >
              <ImageIcon />
            </button>
            <input
              ref={pictureInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              hidden
              onChange={(e) => {
                const files = pictures(e.currentTarget.files);
                e.currentTarget.value = '';
                void addPictures(files);
              }}
            />
            <button
              class="fmt-btn sig-html-btn"
              classList={{ on: mode() === 'html' }}
              aria-pressed={mode() === 'html'}
              title={mode() === 'html' ? t('signatures.htmlOff') : t('signatures.htmlOn')}
              disabled={current() == null}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void switchMode()}
            >
              {t('signatures.html')}
            </button>
          </div>
          <div
            class="sig-editor cmp-editor"
            classList={{ hidden: mode() === 'html' }}
            ref={editorEl}
            onMouseDown={(e) => e.target === e.currentTarget && editor?.commands.focus('end')}
          />
          <Show when={mode() === 'html'}>
            <textarea
              class="st-input sig-html"
              aria-label={t('signatures.htmlLabel')}
              spellcheck={false}
              placeholder={t('signatures.htmlPlaceholder')}
              value={htmlDraft()}
              onInput={(e) => {
                setHtmlDraft(e.currentTarget.value);
                changed();
              }}
            />
            <div class="sig-preview-label st-muted">{t('signatures.preview')}</div>
            {/* The core's sanitized copy, never the raw text. */}
            <div class="sig-preview" innerHTML={savedHtml()} />
          </Show>
          {/* Where it's used: chosen on each account's page (a link there). */}
          <Show when={current()}>
            {(id) => (
              <div class="sig-used">
                <div class="sig-used-title">{t('signatures.usedBy')}</div>
                <Show
                  when={usedBy(id()).length}
                  fallback={<p class="st-muted sig-used-none">{t('signatures.unused')}</p>}
                >
                  <div class="sig-used-list">
                    <For each={usedBy(id())}>
                      {(u) => (
                        <>
                          <button
                            class="link-btn sig-used-addr"
                            title={t('signatures.changeOn', { email: u.email })}
                            onClick={() => showAccountPage(u.accountId)}
                          >
                            {u.email}
                          </button>
                          <span class="sig-used-what">{useText(u)}</span>
                        </>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            )}
          </Show>
          {/* At the foot, as Remove account is on an account's page: it's about the whole
              signature, not its text, so not among the formatting buttons. */}
          <Show when={current() != null}>
            <div class="sig-foot">
              <button class="link-btn sig-delete" onClick={() => void remove()}>
                {t('signatures.deleteButton')}
              </button>
            </div>
          </Show>
          <Show when={current() == null}>
            <p class="st-muted sig-none">{t('signatures.none')}</p>
          </Show>
        </div>
      </div>
      <p class="st-status" classList={{ error: !!msg() }}>
        {msg() ?? ''}
      </p>
    </div>
  );
}
