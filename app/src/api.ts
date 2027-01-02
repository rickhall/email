import type {
  Account,
  Action,
  AccountDetails,
  AccountNotifications,
  AccountStorage,
  DiskUsage,
  AttachmentCounts,
  ActionResult,
  FolderEmptied,
  Addr,
  TakenBack,
  UpdateStatus,
  FileInfo,
  NextUnread,
  Provider,
  ReplyContext,
  ReplyMode,
  SendQueued,
  SendRequest,
  AddAccountArgs,
  Backend,
  CommandMap,
  CommandName,
  ConversationScope,
  ListGroup,
  ListSort,
  ListFilter,
  SelectionInfo,
  DirectoryPerson,
  RemoteSender,
  Scheduled,
  Unsent,
  GoogleStatus,
  ContactDetails,
  McpStatus,
  McpSettings,
  McpLogEntry,
  SearchField,
  Signatures,
  SettingsApplied,
  SettingsSaved,
  SettingsOffer,
  SettingsSynced,
  SettingsSyncAnswer,
  SettingsSyncMode,
  Identity,
  SenderPage,
  Card,
  AiOutcome,
  AiRequest,
  AiStatus,
  AiTask,
  EventMap,
  EventName,
  Folder,
  FolderDeleted,
  MessageDetail,
  MessagePage,
  SyncStatus,
  ThreadPage,
  ThreadView,
  TagDef,
  DefaultMail,
  ExportPlan,
  ExportStatus,
  ListCounts,
  InviteAnswer,
  UnsubscribeMethod,
  UnsubscribeOutcome,
} from './types';
import { t } from './locales';

export * from './types';

export const isTauri: boolean = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** The app's own address for a message's plain-`http://` picture (`mailimg:`, fetched by the
 *  core; see `rescueHttpImages`); null outside the app. */
export function mailImageUrl(url: string): string | null {
  if (!isTauri) return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__: { convertFileSrc(path: string, protocol: string): string } }).__TAURI_INTERNALS__;
  return internals.convertFileSrc(url, 'mailimg');
}

async function createTauriBackend(): Promise<Backend> {
  const [{ invoke }, { listen }] = await Promise.all([
    import('@tauri-apps/api/core'),
    import('@tauri-apps/api/event'),
  ]);
  return {
    invoke(cmd, args) {
      return invoke(cmd, (args ?? {}) as Record<string, unknown>);
    },
    async listen(event, cb) {
      return listen(event, (e) => cb(e.payload as never));
    },
  };
}

const backendPromise: Promise<Backend> = isTauri
  ? createTauriBackend()
  : import('./mock').then((m) => m.createMockBackend());

async function call<K extends CommandName>(
  cmd: K,
  args: CommandMap[K]['args'],
): Promise<CommandMap[K]['ret']> {
  const b = await backendPromise;
  return b.invoke(cmd, args);
}

/** Normalise anything thrown across the bridge into a readable string. */
export function errorMessage(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  try {
    return JSON.stringify(e);
  } catch {
    return t('frame.unknownError');
  }
}

export const api = {
  listAccounts: (): Promise<Account[]> => call('list_accounts', undefined),
  /** Whose mail service an address is on (known domains, else its MX records); null: unknown. */
  detectProvider: (email: string): Promise<Provider | null> => call('detect_provider', { email }),
  /** Add a Microsoft account by signing in in the browser (resolves once that's done). */
  addMicrosoftAccount: (loginHint: string | null, displayName: string | null): Promise<Account> =>
    call('add_microsoft_account', { loginHint, displayName }),
  /** Sign a Microsoft account in again (its sign-in expired or was revoked). */
  microsoftSignInAgain: (accountId: number): Promise<void> => call('microsoft_sign_in_again', { accountId }),
  /** Add a Gmail or Workspace account by signing in with Google in the browser (the Google
   *  client in Settings). */
  addGoogleAccount: (loginHint: string | null, displayName: string | null): Promise<Account> =>
    call('add_google_account', { loginHint, displayName }),
  /** Sign a Gmail account in with Google: again, or instead of its app password. */
  googleSignIn: (accountId: number): Promise<void> => call('google_sign_in', { accountId }),
  /** Stop waiting for a browser sign-in (the pending call fails with "Sign-in canceled."). */
  cancelSignIn: (): Promise<void> => call('cancel_sign_in', undefined),
  addAccount: (a: AddAccountArgs): Promise<Account> =>
    call('add_account', {
      email: a.email,
      password: a.password,
      // Explicit nulls so Rust `Option<T>` params always receive a key.
      displayName: a.displayName || null,
      imapHost: a.imapHost || null,
      imapPort: a.imapPort ?? null,
      smtpHost: a.smtpHost || null,
      smtpPort: a.smtpPort ?? null,
    }),
  listFolders: (accountId: number): Promise<Folder[]> => call('list_folders', { accountId }),
  openFolder: (folderId: number): Promise<void> => call('open_folder', { folderId }),
  /** Mark every message in the folder read; how many were unread. */
  markFolderRead: (folderId: number): Promise<number> => call('mark_folder_read', { folderId }),
  /** Delete everything in Trash or Spam for good, after the undo window. */
  emptyFolder: (folderId: number): Promise<FolderEmptied> => call('empty_folder', { folderId }),
  /** Make a folder under `parentId` (null: at the top of the account); its id. */
  createFolder: (accountId: number, parentId: number | null, name: string): Promise<number> =>
    call('create_folder', { accountId, parentId, name }),
  /** Delete a folder and its subfolders: outside Gmail into Trash (`trashed`; `kept`: the folder
   *  itself is there, `moveFolder` puts it back). On Gmail, from Trash or without one, for good,
   *  unless the server counts more than `seen` messages in them: then `deleted: false` with that
   *  count, to warn about and ask again. */
  deleteFolder: (folderId: number, seen: number): Promise<FolderDeleted> => call('delete_folder', { folderId, seen }),
  /** Per account, the changes (server commands) waiting to be sent; accounts with none left out. */
  pendingActions: (): Promise<{ accountId: number; commands: number }[]> => call('pending_actions', undefined),
  /** Move a folder (its subfolders along) under `parentId` (null: at the top) as `name`: one
   *  deleted into Trash, back where it was. It keeps its id. */
  moveFolder: (folderId: number, parentId: number | null, name: string): Promise<void> => call('move_folder', { folderId, parentId, name }),
  /** Rename a folder where it is (its subfolders move along); it keeps its id. */
  renameFolder: (folderId: number, name: string): Promise<void> => call('rename_folder', { folderId, name }),
  /** The list's row ids from `offset` in its order (⇧-click ranges, Select All). */
  listItemIds: (folderId: number, threaded: boolean, sort: ListSort, filter: ListFilter | undefined, offset: number, limit: number): Promise<number[]> =>
    call('list_item_ids', { folderId, threaded, sort, filter, offset, limit }),
  accountLogos: (): Promise<{ accountId: number; dataUrl: string }[]> => call('account_logos', undefined),
  googleStatus: (): Promise<GoogleStatus> => call('google_status', undefined),
  mcpStatus: (): Promise<McpStatus> => call('mcp_status', undefined),
  setMcpSettings: (settings: McpSettings): Promise<void> => call('set_mcp_settings', { settings }),
  mcpLog: (): Promise<McpLogEntry[]> => call('mcp_log', undefined),
  mcpAnswer: (id: number, allow: boolean): Promise<void> => call('mcp_answer', { id, allow }),
  /** A message's whole source as text. */
  messageSource: (id: number): Promise<string> => call('message_source', { id }),
  setGoogleClient: (id: string | null, secret: string | null): Promise<void> => call('set_google_client', { id, secret }),
  /** Browser sign-in, then a first sync; the Google address signed in with. */
  googleConnect: (accountId: number): Promise<string> => call('google_connect', { accountId }),
  /** Stop syncing an account's contacts, Google's or Outlook's: they leave the address book. */
  googleDisconnect: (accountId: number): Promise<void> => call('google_disconnect', { accountId }),
  /** A Microsoft account's Outlook contacts: browser sign-in for them alone, then a first sync. */
  outlookContactsConnect: (accountId: number): Promise<void> => call('outlook_contacts_connect', { accountId }),
  /** Search a work account's company directory from now on: a browser sign-in of its own. */
  directoryConnect: (accountId: number): Promise<void> => call('directory_connect', { accountId }),
  directoryDisconnect: (accountId: number): Promise<void> => call('directory_disconnect', { accountId }),
  /** The coworkers whose name or address starts with what's typed, by name. */
  directorySearch: (accountId: number, query: string, limit: number): Promise<DirectoryPerson[]> => call('directory_search', { accountId, query, limit }),
  /** Sync one account's Google or Outlook contacts (null: all); whether anything changed here. */
  googleSync: (accountId: number | null): Promise<boolean> => call('google_sync', { accountId }),
  /** A Google or Outlook contact's photo, title, addresses, birthday…; null for one kept only here. */
  contactDetails: (cardId: number): Promise<ContactDetails | null> => call('contact_details', { cardId }),
  /** Choose a contact's picture (a JPEG as a data: URL; null: take it away). */
  setCardPhoto: (cardId: number, dataUrl: string | null): Promise<void> => call('set_card_photo', { cardId, dataUrl }),
  setAccountLogo: (accountId: number, dataUrl: string | null): Promise<void> => call('set_account_logo', { accountId, dataUrl }),
  /** A sender's picture (data: URL) from their domain; null when there's none. */
  /** `scope`: whose pictures may be looked up (Settings › General › Sender pictures). */
  senderIcon: (addr: string, scope: 'contacts' | 'known' | 'all', vouched: boolean): Promise<string | null> =>
    call('sender_icon', { addr, scope, vouched }),
  /** Where these messages' senders' mail is kept, most first (the Move list's order). */
  senderFolders: (messageIds: number[]): Promise<{ folderId: number; count: number }[]> => call('sender_folders', { messageIds }),
  /** The messages behind several picked rows, with their state. */
  selectionInfo: (folderId: number, items: number[], threaded: boolean): Promise<SelectionInfo> =>
    call('selection_info', { folderId, items, threaded }),
  listMessages: (folderId: number, offset: number, limit: number, sort: ListSort = 'received', filter?: ListFilter): Promise<MessagePage> =>
    call('list_messages', { folderId, offset, limit, sort, filter }),
  /** The groups the folder's list shows, in its order (counts add up to its rows). By date,
   *  `bounds` (Unix seconds, newest first) cut it into periods: one count per period and one
   *  for what's older than all of them. */
  listGroups: (folderId: number, threaded: boolean, sort: ListSort, bounds: number[], filter?: ListFilter): Promise<ListGroup[]> =>
    call('list_groups', { folderId, threaded, sort, filter, bounds }),
  getMessage: (id: number, allowRemote: boolean): Promise<MessageDetail | null> =>
    call('get_message', { id, allowRemote }),
  /** A message that may be opened next, only if it's downloaded (`readAhead` in lib/body.ts). */
  getMessageAhead: (id: number, allowRemote: boolean): Promise<MessageDetail | null> => call('get_message', { id, allowRemote, ahead: true }),
  /** Quick search; `folderId: null` searches the whole account, `accountId: null` every
   *  account. Newest first. */
  searchMessages: (
    accountId: number | null,
    folderId: number | null,
    query: string,
    offset: number,
    limit: number,
    /** null = all fields */
    fields: SearchField[] | null,
    /** View options › Show (null: all), with the results opened since kept */
    filter: ListFilter | null = null,
    sort: ListSort = 'received',
  ): Promise<MessagePage> => call('search_messages', { accountId, folderId, query, offset, limit, fields, filter, sort }),
  /** Where a message is among a search's results; null if it isn't one. */
  searchIndexOf: (
    accountId: number | null,
    folderId: number | null,
    query: string,
    fields: SearchField[] | null,
    filter: ListFilter | null,
    sort: ListSort,
    id: number,
  ): Promise<number | null> => call('search_index_of', { accountId, folderId, query, fields, filter, sort, id }),
  /** The ids of a search's results from `offset` (at most `limit`), as its pages order them. */
  /** A search's groups, as listGroups for a folder: date periods (by `bounds`) or senders,
   *  recipients and sizes, in the results' order. */
  searchGroups: (
    accountId: number | null,
    folderId: number | null,
    query: string,
    fields: SearchField[] | null,
    filter: ListFilter | null,
    sort: ListSort,
    bounds: number[],
  ): Promise<ListGroup[]> => call('search_groups', { accountId, folderId, query, fields, filter, sort, bounds }),
  searchIds: (
    accountId: number | null,
    folderId: number | null,
    query: string,
    fields: SearchField[] | null,
    filter: ListFilter | null,
    sort: ListSort,
    offset: number,
    limit: number,
  ): Promise<number[]> => call('search_ids', { accountId, folderId, query, fields, filter, sort, offset, limit }),
  /** The folder each search result shows in (the search's folder, if it's of one): [message,
   *  folder] pairs; a message in no folder anymore is left out. */
  resultFolders: (ids: number[], folderId: number | null): Promise<[number, number][]> => call('result_folders', { ids, folderId }),
  listThreads: (
    folderId: number,
    offset: number,
    limit: number,
    scope: ConversationScope,
    includeTrash: boolean,
    filter?: ListFilter,
  ): Promise<ThreadPage> => call('list_threads', { folderId, offset, limit, scope, includeTrash, filter }),
  /** Every message in the conversation, all folders, oldest first. */
  getThread: (
    threadId: number,
    folderId: number,
    scope: ConversationScope,
    includeTrash: boolean,
  ): Promise<ThreadView> => call('get_thread', { threadId, folderId, scope, includeTrash }),
  /** The conversations shown as chats (#131), of one account or all, newest first; `extra`:
   *  those marked on this computer (their server keeps no keywords). */
  listChats: (accountId: number | null, extra: number[], offset: number, limit: number): Promise<ThreadPage> =>
    call('list_chats', { accountId, extra, offset, limit }),
  /** Show a conversation as a chat on every device, or not: a keyword on one of its messages. */
  setChat: (threadId: number, on: boolean): Promise<void> => call('set_chat', { threadId, on }),
  /** The user's own name for a chat, kept on this computer; empty: its subject again. */
  setChatName: (threadId: number, name: string): Promise<void> => call('set_chat_name', { threadId, name }),
  getSyncStatus: (): Promise<SyncStatus[]> => call('get_sync_status', undefined),
  /** Check every account for new mail now (the refresh button, F5). */
  checkNow: (): Promise<void> => call('check_now', undefined),
  /** Is message `id` still in `folderId` (null = still exists at all)? */
  /** Row index of a message / conversation in the folder's list (null = not in it). */
  indexOf: (folderId: number, id: number, threaded: boolean, sort: ListSort = 'received', filter?: ListFilter): Promise<number | null> =>
    call('index_of', { folderId, id, threaded, sort, filter }),
  /** Where a message shows in the folder's list: its row's id (the message, or its conversation) and position. */
  locateMessage: (
    folderId: number,
    messageId: number,
    threaded: boolean,
    sort: ListSort = 'received',
    filter?: ListFilter,
  ): Promise<{ id: number; index: number } | null> => call('locate_message', { folderId, messageId, threaded, sort, filter }),
  /** The next unread item below `after` in the folder's list, wrapping to the top; with `back`
   *  the previous one above it, wrapping to the bottom (null = none). */
  nextUnread: (
    folderId: number,
    after: number | null,
    threaded: boolean,
    back = false,
    sort: ListSort = 'received',
    filter?: ListFilter,
  ): Promise<NextUnread | null> => call('next_unread', { folderId, after, threaded, back, sort, filter }),
  /** Queue a message; it goes out after the undo window unless cancelSend(id) takes it back. */
  sendMessage: (request: SendRequest): Promise<SendQueued> => call('send_message', { request }),
  /** Save the composer's state as draft `id` (new when null); shown in Drafts. Returns its id. */
  saveDraft: (id: number | null, request: SendRequest): Promise<number> => call('save_draft', { id, request }),
  openDraft: (id: number): Promise<unknown> => call('open_draft', { id }),
  deleteDraft: (id: number): Promise<void> => call('delete_draft', { id }),
  accountDetails: (): Promise<AccountDetails[]> => call('account_details', undefined),
  /** Reveal the app's data folder (mail.db, bodies.db). */
  showDataDir: (): Promise<void> => call('show_data_dir', undefined),
  /** The web inspector for this window. */
  /** `main`: the main window's; else this one's. */
  openDevtools: (main: boolean): Promise<void> => call('open_devtools', { main }),
  /** People matching what's typed in To/Cc/Bcc, best first (from the mail you've exchanged). */
  suggestAddresses: (query: string, limit: number | null = null): Promise<Addr[]> => call('suggest_addresses', { query, limit }),
  /** Name and size of files to attach (missing files and folders are left out). */
  fileInfo: (paths: string[]): Promise<FileInfo[]> => call('file_info', { paths }),
  /** A server draft's attachments as files of their own (for the draft opened from it). */
  draftAttachmentFiles: (messageId: number): Promise<string[]> => call('draft_attachment_files', { messageId }),
  /** Open (or focus) the compose window of draft `draftId` (at the last compose window's size). */
  openCompose: (draftId: number): Promise<void> => call('open_compose', { draftId }),
  /** Open Settings' window at `at` (a section) and `accountId`'s page; false: it was open, only brought forward. */
  /** Print a message, or a conversation: in a window of its own. */
  openPrint: (target: { ids: number[] } | { threadId: number; folderId: number; name?: string | null }): Promise<void> => call('open_print', { target }),
  openSettings: (at: string | null, accountId: number | null): Promise<boolean> => call('open_settings', { at, accountId }),
  /** Settings' window has drawn itself: the core logs how long it took (the proof of concept). */
  settingsShown: (): Promise<void> => call('settings_shown', {}),
  /** Prefill a reply / reply-all / forward of a message (downloads it first if needed). */
  replyContext: (id: number, mode: ReplyMode): Promise<ReplyContext> => call('reply_context', { id, mode }),
  /** Take back a queued (or failed) message: its draft, to reopen the composer. */
  cancelSend: (id: number): Promise<unknown | null> => call('cancel_send', { id }),
  /** Why message `id`, one of ours, wasn't sent (null: it was, or it's on its way). */
  unsent: (id: number): Promise<Unsent | null> => call('unsent', { id }),
  /** Send a message that failed again, now (`id`: its queue entry, `Unsent.id`). */
  sendAgain: (id: number): Promise<void> => call('send_again', { id }),
  /** When message `id` goes out (null: it isn't to be sent later, or its time has come). */
  scheduled: (id: number): Promise<Scheduled | null> => call('scheduled', { id }),
  /** Message `id`, to be sent later (#26), at another time (Unix ms), or now (null). */
  rescheduleSend: (id: number, sendAt: number | null): Promise<number | null> => call('reschedule_send', { id, sendAt }),
  /** What `editScheduled` will answer, at once and changing nothing: for the composer to show meanwhile. */
  scheduledDraft: (id: number): Promise<TakenBack> => call('scheduled_draft', { id }),
  /** Take back message `id`, to be sent later, to edit it (some seconds, for one on the server). */
  editScheduled: (id: number): Promise<TakenBack> => call('edit_scheduled', { id }),
  /** Reveal the app's log file in the file manager. */
  showLog: (): Promise<void> => call('show_log', undefined),
  messageInFolder: (id: number, folderId: number | null): Promise<boolean> =>
    call('message_in_folder', { id, folderId }),
  openAttachment: (messageId: number, index: number): Promise<void> =>
    call('open_attachment', { messageId, index }),
  /** The mouse is dragging it out: the system's own drag of its file starts, for a folder or
   *  another program. False: the button was let go before the file was here. */
  dragAttachment: (messageId: number, index: number): Promise<boolean> => call('drag_attachment', { messageId, index }),
  /** Which attachments (their `index`) have one of `words` (lowercase, no accents) in their text. */
  attachmentMatches: (messageId: number, words: string[]): Promise<number[]> => call('attachment_matches', { messageId, words }),
  /** Returns the absolute path written in Downloads. */
  saveAttachment: (messageId: number, index: number): Promise<string> =>
    call('save_attachment', { messageId, index }),
  /** Saves every attachment into a new Downloads folder; returns its path. */
  saveAllAttachments: (messageId: number): Promise<string[]> => call('save_all_attachments', { messageId }),
  /** Save As…: the system's save dialog; the path written, or null if cancelled. */
  /** Whether the app starts when the user logs in (Settings › General). */
  startAtLogin: (): Promise<boolean> => call('start_at_login', undefined),
  setStartAtLogin: (on: boolean): Promise<void> => call('set_start_at_login', { on }),
  saveAttachmentAs: (messageId: number, index: number): Promise<string | null> =>
    call('save_attachment_as', { messageId, index }),
  /** A message whole, as an .eml file (`kind`: what that is), where the user chooses (the system's
   *  save dialog): its path, or null if canceled. */
  saveMessageAs: (id: number, kind: string): Promise<string | null> => call('save_message_as', { id, kind }),
  /** A picture in a message, where the user chooses (the system's save dialog): its path, or null
   *  if cancelled. `src` is the address it's shown from, `name` a name to start from. */
  saveImageAs: (src: string, name: string): Promise<string | null> => call('save_image_as', { src, name }),
  /** A picture in a message as a data: URL, by the address it's shown from (Copy image). */
  imageData: (src: string): Promise<string> => call('image_data', { src }),
  /** Applies locally at once; moves reach the server after a 5 s undo window. */
  applyAction: (action: Action, messageIds: number[], folderId: number): Promise<ActionResult> =>
    call('apply_action', { action, messageIds, folderId }),
  /** Move to a folder of another account (#107): each message downloaded whole first (so this
   *  can take a while), added there, and only then taken out here, after the same undo window. */
  moveToAccount: (messageIds: number[], folderId: number, targetFolderId: number): Promise<ActionResult> =>
    call('move_to_account', { messageIds, folderId, targetFolderId }),
  /** Copy to a folder of another account (#107): as `moveToAccount`, nothing taken out here. */
  copyToAccount: (messageIds: number[], folderId: number, targetFolderId: number): Promise<ActionResult> =>
    call('copy_to_account', { messageIds, folderId, targetFolderId }),
  undoAction: (opId: number): Promise<void> => call('undo_action', { opId }),
  listTags: (): Promise<TagDef[]> => call('list_tags', undefined),
  /** Create (keyword null) or rename/recolour; returns the keyword. */
  setTag: (keyword: string | null, name: string, color: string): Promise<string> => call('set_tag', { keyword, name, color }),
  deleteTag: (keyword: string): Promise<void> => call('delete_tag', { keyword }),
  listSignatures: (): Promise<Signatures> => call('list_signatures', undefined),
  /** Every account's other addresses to send as. */
  identities: (): Promise<Identity[]> => call('identities', undefined),
  /** Add (id 0) or change one; returns its id. */
  saveIdentity: (identity: Identity): Promise<number> => call('save_identity', { identity }),
  deleteIdentity: (id: number): Promise<void> => call('delete_identity', { id }),
  /** The address book, by name. */
  listCards: (): Promise<Card[]> => call('list_cards', undefined),
  /** Save a contact (new when its id is 0); returns its id. */
  saveCard: (card: Card): Promise<number> => call('save_card', { card }),
  /** Make (null) or rename a group of contacts kept only here; its resource. */
  saveLocalGroup: (resource: string | null, name: string): Promise<string> => call('save_local_group', { resource, name }),
  deleteLocalGroup: (resource: string): Promise<void> => call('delete_local_group', { resource }),
  /** Put a contact kept only here in one of those groups (or star it: `LOCAL_STARRED`), or take it out. */
  setCardGroup: (cardId: number, resource: string, on: boolean): Promise<void> => call('set_card_group', { cardId, resource, on }),
  deleteCard: (id: number): Promise<void> => call('delete_card', { id }),
  aiStatus: (): Promise<AiStatus> => call('ai_status', undefined),
  /** Keep the Anthropic API key in the keychain (null: forget it). */
  aiSetKey: (key: string | null): Promise<void> => call('ai_set_key', { key }),
  /** Run a writing task; its text comes as `ai-text` events for `requestId` as it's written. */
  aiRun: (requestId: number, model: string, task: AiTask, request: AiRequest): Promise<AiOutcome> =>
    call('ai_run', { requestId, model, task, request }),
  aiCancel: (requestId: number): Promise<void> => call('ai_cancel', { requestId }),
  /** Everything from a sender, newest first: the sender of `messageId` (for our own message,
   *  whom it's with), or `addr` in `accountId`. Leaves out what's only in Trash or Spam. */
  senderMessages: (
    from: { messageId: number } | { accountId: number; addr: string },
    offset: number,
    limit: number,
  ): Promise<SenderPage | null> =>
    call('sender_messages', {
      messageId: 'messageId' in from ? from.messageId : null,
      accountId: 'accountId' in from ? from.accountId : null,
      addr: 'addr' in from ? from.addr : null,
      offset,
      limit,
    }),
  /** Create (id null) or change a signature; returns its id. */
  saveSignature: (id: number | null, name: string, html: string): Promise<number> => call('save_signature', { id, name, html }),
  deleteSignature: (id: number): Promise<void> => call('delete_signature', { id }),
  /** An account's default signatures: for new messages, and for replies and forwards. */
  setSignatureDefaults: (accountId: number, newId: number | null, replyId: number | null): Promise<void> =>
    call('set_signature_defaults', { accountId, newId, replyId }),
  appVersion: (): Promise<string> => call('app_version', undefined),
  /** Whether this copy updates itself, and where that stands (see lib/updates.ts). */
  updateStatus: (): Promise<UpdateStatus> => call('update_status', undefined),
  /** Ask for a newer version and download it; the status after. */
  checkForUpdate: (): Promise<UpdateStatus> => call('check_for_update', undefined),
  /** Install the downloaded version and restart (doesn't return when it works). */
  installUpdate: (): Promise<void> => call('install_update', undefined),
  revealPath: (path: string): Promise<void> => call('reveal_path', { path }),
  setRead: (id: number, read: boolean): Promise<void> => call('set_read', { id, read }),
  setAllowRemote: (id: number, allow: boolean): Promise<void> => call('set_allow_remote', { id, allow }),
  /** Always load images in mail from this message's sender; the address. */
  allowRemoteSender: (id: number): Promise<string> => call('allow_remote_sender', { id }),
  /** Always load images in mail from everyone at the sender's domain; returns "@domain". */
  allowRemoteDomain: (id: number): Promise<string> => call('allow_remote_domain', { id }),
  /** Unsubscribe from the list message `id` came from, by a method it offers (#117): the core
   *  reads the address from the message itself; a page opens in the browser. */
  unsubscribe: (id: number, method: UnsubscribeMethod): Promise<UnsubscribeOutcome> => call('unsubscribe', { id, method }),
  /** How much of that list's mail is here, and read (nothing is contacted). */
  unsubscribeCounts: (id: number): Promise<ListCounts> => call('unsubscribe_counts', { id }),
  /** Answer the invitation in message `id`: an email to its organizer (Undo: `cancelSend`). */
  answerInvite: (id: number, answer: InviteAnswer, delaySecs: number): Promise<SendQueued> => call('answer_invite', { id, answer, delaySecs }),
  /** Whether "Always load…" can cover everyone at a domain (Settings › General › Privacy). */
  domainRules: (): Promise<boolean> => call('domain_rules', undefined),
  setDomainRules: (on: boolean): Promise<void> => call('set_domain_rules', { on }),
  /** The settings, with the window's options, in a file to attach: its path (#94). */
  settingsFile: (ui: Record<string, unknown>): Promise<SettingsSaved> => call('settings_file', { ui }),
  settingsOffer: (id: number): Promise<SettingsOffer | null> => call('settings_offer', { id }),
  /** `accounts`: those ticked in the preview, added or overwritten; `settings`: the rest too. */
  settingsImport: (id: number, accounts: string[], settings: boolean): Promise<SettingsApplied> =>
    call('settings_import', { id, accounts, settings }),
  // Kept in step between the user's computers (#146): lib/settingsSync.ts.
  settingsSyncState: (): Promise<SettingsSynced> => call('settings_sync_state', undefined),
  setSettingsSync: (account: string | null, mode: SettingsSyncMode): Promise<void> => call('set_settings_sync', { account, mode }),
  settingsSync: (ui: Record<string, unknown>, took: string[]): Promise<SettingsSynced> => call('settings_sync', { ui, took }),
  settingsSyncAnswer: (ui: Record<string, unknown>, answer: SettingsSyncAnswer): Promise<SettingsSynced> =>
    call('settings_sync_answer', { ui, answer }),
  /** Whether a picture that only loads over plain http may be fetched that way. */
  httpPictures: (): Promise<boolean> => call('http_pictures', undefined),
  setHttpPictures: (on: boolean): Promise<void> => call('set_http_pictures', { on }),
  /** Whether search reads the text in attachments (PDFs, plain-text files). */
  attachmentSearch: (): Promise<boolean> => call('attachment_search', undefined),
  setAttachmentSearch: (on: boolean): Promise<void> => call('set_attachment_search', { on }),
  /** Senders (and "@domain"s) whose images always load; with `mail`, also their names and how
   *  much mail is from each. */
  remoteSenders: (mail: boolean): Promise<RemoteSender[]> => call('remote_senders', { mail }),
  /** `added`: putting one back, with the date it had. */
  setRemoteSender: (addr: string, on: boolean, added: number | null = null): Promise<void> => call('set_remote_sender', { addr, on, added }),
  updatePassword: (accountId: number, password: string): Promise<void> =>
    call('update_password', { accountId, password }),
  /** Send through `host`:`port` once it takes the account's sign-in (nothing is sent); null:
   *  the usual server for its IMAP server. Fails with what the server answered. */
  changeSmtpServer: (accountId: number, host: string | null, port: number | null): Promise<void> =>
    call('change_smtp_server', { accountId, host, port }),
  /** Remove an account's stored attachments (fetched again when opened); can take a minute.
   *  The messages changed; their space comes back on compacting. */
  removeAttachments: (accountId: number): Promise<number> => call('remove_attachments', { accountId }),
  /** Email's databases on disk and what compacting would give back. */
  diskUsage: (): Promise<DiskUsage> => call('disk_usage', undefined),
  /** Compact the databases: minutes for a large mailbox, every write waiting. Bytes freed. */
  compactStorage: (): Promise<number> => call('compact_storage', undefined),
  /** A line for the app log (slow screen updates and the like). */
  uiLog: (message: string): Promise<void> => call('ui_log', { message }),
  /** Per account, messages with attachments still to download and already stored. */
  attachmentCounts: (): Promise<AttachmentCounts[]> => call('attachment_counts', undefined),
  /** Messages and space used per account (can take a few seconds). */
  accountStorage: (): Promise<AccountStorage[]> => call('account_storage', undefined),
  /** Download whole messages for the account (attachments for offline use), or stop. */
  setKeepAttachments: (accountId: number, keep: boolean): Promise<void> =>
    call('set_keep_attachments', { accountId, keep }),
  /** How the account's notifications show (its Notifications tab). */
  setAccountNotifications: (accountId: number, notifications: AccountNotifications): Promise<void> =>
    call('set_account_notifications', { accountId, notifications }),
  /** The name mail from the account is sent under (empty: the address alone). */
  setDisplayName: (accountId: number, name: string): Promise<void> => call('set_display_name', { accountId, name }),
  defaultMailStatus: (): Promise<DefaultMail> => call('default_mail_status', {}),
  /** Make Email the program mailto: links open. */
  makeDefaultMail: (): Promise<void> => call('make_default_mail', {}),
  /** What exporting an account involves (how much must be downloaded). */
  exportPlan: (accountId: number): Promise<ExportPlan> => call('export_plan', { accountId }),
  /** Start exporting into a new folder in `dir`: runs on, with export-progress / export-finished. */
  exportAccount: (accountId: number, dir: string): Promise<void> => call('export_account', { accountId, dir }),
  cancelExport: (): Promise<void> => call('cancel_export', {}),
  exportStatus: (): Promise<ExportStatus | null> => call('export_status', {}),
  /** Stop the export and close the window (or quit) after all. */
  closeAnyway: (quit: boolean): Promise<void> => call('close_anyway', { quit }),
  /** Quit (Linux, Windows): drafts being written are saved first; an export asks first. */
  quitApp: (): Promise<void> => call('quit_app', {}),
  /** The window it's called from goes to the taskbar (Ctrl+M on Linux and Windows). */
  minimizeWindow: (): Promise<void> => call('minimize_window', {}),
  /** This compose window has saved its draft, as quitting asked (save-drafts). */
  draftSaved: (): Promise<void> => call('draft_saved', {}),
  /** Remove an account from this computer (nothing changes on the server). */
  removeAccount: (accountId: number): Promise<void> => call('remove_account', { accountId }),
  /** Leave an address out of the suggestions from now on. */
  forgetAddress: (addr: string): Promise<void> => call('forget_address', { addr }),
  /** Microsoft accounts: tags and snooze through Microsoft Graph (a browser sign-in). */
  enableGraph: (accountId: number): Promise<void> => call('enable_graph', { accountId }),
  disableGraph: (accountId: number): Promise<void> => call('disable_graph', { accountId }),
  setMailGraph: (accountId: number, on: boolean): Promise<void> => call('set_mail_graph', { accountId, on }),
  /** Add a shared mailbox, by address, as an account of its own (rejects if it can't be opened). */
  addSharedMailbox: (accountId: number, address: string): Promise<Account> => call('add_shared_mailbox', { accountId, address }),
  /** mailto: links from other programs not yet taken (each opens a new message). */
  takeMailtoLinks: (): Promise<string[]> => call('take_mailto_links', {}),
  scrollLiftAvailable: (): Promise<boolean> => call('scroll_lift_available', {}),
  /** Linux: the app's windows are X11's, not Wayland's. */
  runsOnX11: (): Promise<boolean> => call('runs_on_x11', {}),
  /** The order accounts are listed in, first to last. */
  setAccountOrder: (ids: number[]): Promise<void> => call('set_account_order', { ids }),
  /** An account's nickname, how the app names it; null or empty: none (its address). */
  setAccountNickname: (accountId: number, nickname: string | null): Promise<void> =>
    call('set_account_nickname', { accountId, nickname }),
  /** An account's marker letter and colour; null for automatic. */
  setAccountMark: (accountId: number, letter: string | null, color: string | null): Promise<void> =>
    call('set_account_mark', { accountId, letter, color }),
  /** Desktop notifications for new mail in an Inbox (while the window isn't in use). */
  setNotifications: (enabled: boolean, whileInUse: boolean, details: boolean, dockCount: boolean): Promise<void> =>
    call('set_notifications', { enabled, whileInUse, details, dockCount }),
  /** Show a notification now, whatever the window: to see that they come through. */
  testNotification: (): Promise<void> => call('test_notification', undefined),
};

async function on<K extends EventName>(event: K, cb: (p: EventMap[K]) => void): Promise<() => void> {
  const b = await backendPromise;
  return b.listen(event, cb);
}

export const events = {
  onFoldersChanged: (cb: (p: EventMap['folders-changed']) => void) => on('folders-changed', cb),
  onMessagesChanged: (cb: (p: EventMap['messages-changed']) => void) => on('messages-changed', cb),
  onMessageReady: (cb: (p: EventMap['message-ready']) => void) => on('message-ready', cb),
  onMessageReplaced: (cb: (p: EventMap['message-replaced']) => void) => on('message-replaced', cb),
  onSyncStatus: (cb: (p: EventMap['sync-status']) => void) => on('sync-status', cb),
  onUpdateStatus: (cb: (p: EventMap['update-status']) => void) => on('update-status', cb),
  onMessageSent: (cb: (p: EventMap['message-sent']) => void) => on('message-sent', cb),
  onSendFailed: (cb: (p: EventMap['send-failed']) => void) => on('send-failed', cb),
  onActionFailed: (cb: (p: EventMap['action-failed']) => void) => on('action-failed', cb),
  onOpenMessage: (cb: (p: EventMap['open-message']) => void) => on('open-message', cb),
  onFileMenu: (cb: (p: EventMap['file-menu']) => void) => on('file-menu', cb),
  onMenuAction: (cb: (p: EventMap['menu-action']) => void) => on('menu-action', cb),
  onMailto: (cb: () => void) => on('mailto', cb),
  onExportProgress: (cb: (p: EventMap['export-progress']) => void) => on('export-progress', cb),
  onExportFinished: (cb: (p: EventMap['export-finished']) => void) => on('export-finished', cb),
  onConfirmClose: (cb: (p: EventMap['confirm-close']) => void) => on('confirm-close', cb),
  onSaveDrafts: (cb: () => void) => on('save-drafts', cb),
  onScrollLift: (cb: () => void) => on('scroll-lift', cb),
  onAiText: (cb: (p: EventMap['ai-text']) => void) => on('ai-text', cb),
  onMcpConfirm: (cb: (p: EventMap['mcp-confirm']) => void) => on('mcp-confirm', cb),
  onMcpConfirmDone: (cb: (p: EventMap['mcp-confirm-done']) => void) => on('mcp-confirm-done', cb),
  onMcpActivity: (cb: (p: EventMap['mcp-activity']) => void) => on('mcp-activity', cb),
};
