# Email

A fast desktop email app for Linux, macOS and Windows. All your accounts in one window, your
mail kept on your computer so everything opens instantly, and a keyboard shortcut for everything.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/inbox-dark.png">
  <img src="docs/screenshots/inbox.png" alt="The main window: accounts and folders, the message list, and a conversation">
</picture>

## Download

Get the newest build from the [Latest build](https://github.com/rickhall/email/releases/tag/latest)
page:

- **macOS:** the `.dmg` (Apple Silicon and Intel). Open it and drag Email to Applications.
- **Fedora and other RPM-based Linux:** the `.rpm`, installed with `sudo dnf install ./Email-*.rpm`.
- **Debian, Ubuntu:** the `.deb`, installed with `sudo apt install ./Email_*.deb`.
- **Any other Linux:** the `.AppImage`. Make it executable and run it.
- **Windows:** the `-setup.exe` (or the `.msi`). It isn't signed, so Windows SmartScreen asks
  once: More info › Run anyway. To open email links with it, choose Email for "mailto" in
  Settings › Apps › Default apps.

Installing a newer build over an older one upgrades it; your mail and settings stay.

**Updates come by themselves** (if Settings › Troubleshooting › Updates says your copy doesn't
update itself, it's from before updates were turned on: install a newer one by hand once): shortly after Email starts and every six hours it looks for a newer build,
downloads it in the background, and **Restart to update** appears at the bottom of the
sidebar. Settings › Troubleshooting › Updates turns the looking off, or looks now. (The `.deb`
and `.rpm` get updated too, asking for your password.) A copy you build yourself, or one from
a fork without the update signing key (**Updates** in [DEVELOPING](docs/DEVELOPING.md)),
doesn't update itself: install the newer one the same way.

## Privacy and trust

- **Nothing is sent to us.** No analytics, crash reports or usage data, and no account with us.
- **Your mail stays on your computer**, and your passwords are in the system's keychain. Email
  talks to your own mail servers and GitHub (for updates), plus only the services you turn on.
- **Senders can't see that you opened their mail** until you allow its pictures and other web
  content, which are blocked by default. Messages are cleaned of scripts before they're shown.
- **You choose what's looked up.** Sender pictures, Google Contacts, writing help and the rest are
  off until you turn them on, and each says what it contacts.
- **Updates are signed** and checked before they're installed. The code is open, and the builds
  are made from it in public.

The [trust report](docs/TRUST.md) lists every connection Email can make, what it keeps and
where, how you're protected, and the limits worth knowing, with links to the code.

## Adding your accounts

The first time Email starts, it asks for your address. Add more accounts in Settings ›
Accounts › **+ Add account**.

- **Outlook.com, Hotmail and Microsoft 365:** you sign in on Microsoft's own page in your
  browser. If the form asks for a password for a Microsoft 365 address instead, choose **Sign in
  with Microsoft** under it. Outlook.com and Hotmail need IMAP turned on first (on outlook.com:
  Settings › Mail › Forwarding and IMAP). A newly made account may not be allowed to turn it on
  for a while. Work and school accounts need IMAP allowed by their administrator. A **shared
  mailbox** you have Full Access to is added by its address in the account's settings
  (Settings › Accounts › the account › Identity): it opens through your sign-in, as an account of
  its own, and you can send from it if you also have Send As.
- **Gmail and Google Workspace:** use an [app password](https://myaccount.google.com/apppasswords)
  (it needs 2-Step Verification turned on), not your Google password. Or sign in on Google's
  own page in your browser; Google doesn't list the app as verified yet, so it warns you first
  (**Advanced › Go to …**). A build of your own needs an OAuth client of your own
  ([setup](docs/GOOGLE.md)).
- **Any other provider:** your address and password. The servers are found for you; if not,
  enter them under **Advanced** (the incoming IMAP server and the outgoing SMTP server). The
  outgoing server can also be changed later in Settings › Accounts › Connection.

Passwords and sign-ins are kept in your system's keychain. The first sync downloads your
mail in the background; you can read and write while it runs.

## What it does

**Every account in one window.** Gmail (with its labels), Outlook and any IMAP server side by
side. The list scrolls through tens of thousands of messages without waiting, and new mail
arrives as it's delivered. Conversations are grouped together, even across folders. In Gmail's
All Mail, Important and Starred, each message says which folder it's in (the Inbox, a label, Sent),
as search results do.

![All Mail, each conversation with the folder it's in](docs/screenshots/all-mail.png)

**Writing mail** happens in its own window: rich text (with colors, highlights, code, code blocks and headings, and
Markdown as you type), pictures pasted into the text,
attachments by drag and drop, replies quoted below your text, and a switch between Reply and
Reply all. Addresses are suggested from the people you write to most. Signatures (Settings ›
Signatures, with pictures pasted in) go under your text, a default per address for new messages
and for replies, switchable in the message. An account can send as other addresses too (an
alias, a catch-all domain's), each with its own name and signatures, one of them the default;
replies go out from the address the mail came to. Sending waits 10 seconds so you can undo it.
Drafts open again with a double-click, including ones written on your phone or in another app.

<img src="docs/screenshots/compose.png" alt="A compose window with address suggestions" width="640">

**Sort and group** the list from the View options: by date received (grouped into Today,
Yesterday, this week's days, last weeks and months), or by sender or recipient, A to Z, with
each person's messages together under their name, or by size, largest first, to find what
takes the space. Click a group's arrow to fold it to its header (⌥/Alt-click, or View options ›
Collapse all groups, folds them all); search results are grouped the same way. **Filter** it to
unread or read mail, starred, or messages with attachments.
Clicking the unread count above the list shows only unread mail (again: all of it); clicking the
message count shows everything. In Sent and Drafts each message shows who it went to
("To: …"), not you.

![The Newsletters folder sorted by sender](docs/screenshots/sorted.png)

**Search** as you type, over senders, recipients, subjects, the text of your mail and its
attachments (their names, and if you turn it on the text in PDFs and plain-text files on
your computer), in every
account, every folder or just the current one, matching in all of them or only some ("Match in"),
and if you tick Headers, in the headers too (to find calendar invitations by their
calendar's header, or mail sent with a certain program):
both in the options next to the search field. Mail that's only in Trash or Spam stays out of a
search of every folder: the count says how many more are there, and clicking it shows them for that search
("Exclude Trash and Spam" leaves them out again). To always include them, tick Trash and Spam in the options. The results sort and filter (unread, starred, with
attachments) with View options, as a folder does. It understands
`from:`, `to:`, `subject:`, `body:`, `attachment:`, `header:`, `"exact phrases"` and `-exclusions`,
and a message's state as View options shows it: `is:starred`, `is:unread`, `is:read` and
`has:attachment` (`-is:read` too). Saved, `is:starred` shows with a star.
The words you searched for are marked in the message you open, and Ctrl/⌘+F finds text in
it (Enter for the next match). Select several results, or all of them (Ctrl+A, ⌘A on a
Mac), to archive, delete, tag or move them at once, each from the folder it's in.

![Search results for "from:sarah roadmap"](docs/screenshots/search.png)

**Saved searches:** click ☆ over a search's results to keep it in Favorites, among your favorite
folders, under a name of your own. It looks where it looked when you saved it (every account, one
account, or one folder) and matches in the same fields, whatever the search is set to now, and shows
how many of its messages are unread. A tag's search (click a tag on a message to see all its mail,
in every account) shows with the tag's icon and color, and a search for one sender, recipient or
attachment with a person, an arrow or a paperclip. Right-click one to rename, move or remove it.

![Saved searches in Favorites, beside a favorite folder, one open with its results](docs/screenshots/saved-searches.png)

**Tags** work like Thunderbird's and sync with it: press `1`–`9` to tag, and see them as
coloured dots in the list. Click a tag on a message for all the mail with it, in every account.
On Outlook and Microsoft 365 accounts they're Outlook categories, so Outlook shows them too.

![The Tag menu on a tagged conversation](docs/screenshots/tags.png)

**Snooze** reminds you of a message later: pick a time, or a day on the calendar. The message
stays where it is and comes back to the top of your Inbox, unread, when it's due, on every
computer you use Email on.

![The snooze menu with a day and time chosen](docs/screenshots/snooze.png)

**Help writing (AI)**, without a subscription: add your own Anthropic API key in Settings › AI,
then ✨ AI in a message (Ctrl/⌘+J) drafts a reply or a new message from a few words, or makes
what you wrote better, shorter, more formal or friendlier, fixes the spelling, or translates it.
You see it first and choose whether to use it.

<img src="docs/screenshots/writing-help.png" alt="Writing help drafting a reply" width="640">

**An address book** (Ctrl/⌘+Shift+B): the people you keep, with their addresses, phone
numbers, company and notes, synced both ways with Google Contacts if you like
([setup](docs/GOOGLE.md)). With Google Contacts, the sidebar (switched between Mail
and Contacts at its top) shows each account's contacts and its groups (Starred, Family…), and
every contact's groups are on its row. Add someone from the sender panel in one click; they
come first when you type an address.

![The address book](docs/screenshots/contacts.png)

**Everything from a sender** at a glance: Ctrl/⌘+2 opens a panel beside the message with all
the mail from whoever sent it, in every folder. Select them all (Ctrl/⌘+A) and delete, archive or
move them to a folder at once — the quickest way to clear out a newsletter, or to file all of
someone's mail; the next message opens in its place. The list's keys work there too (archive,
move, delete, read, star…), on what you've picked in the panel.

![The sender panel beside a message, three messages picked](docs/screenshots/sender.png)

**Unsubscribe** from a newsletter with the button beside its sender, which uses the
unsubscribe address the list puts in the message's headers, so you don't have to find a link in
its small print. Where the list allows it and its signature checks out, one click does it;
otherwise Email sends the list the unsubscribe email it asks for (it shows in Sent), or opens
its page in your browser. Nothing is sent until you confirm. Hover over the button to see how
many of the list's messages you have and how many you've read. Afterward you can move them all
to Trash or archive them, and the button says "Unsubscribed" on later mail from the list.

![A newsletter's Unsubscribe button, its tooltip counting the list's messages](docs/screenshots/unsubscribe.png)

**Message source** (Ctrl/⌘+U or ⌥⌘U, or right-click a message), with Ctrl/⌘+F to find in it
and questions to Claude about it: why wasn't this marked as spam, is it genuine, who really sent it.

**AI apps:** let Claude Desktop, Claude Code or another MCP app read, search, draft and tidy
your mail (Settings › AI apps; off until you turn it on; deleting and sending always ask you
first). While it's on, right-click a message › Copy message ID to point the AI app at it:
"draft a reply to Email message 50834".

**Themes:** Settings › General › Theme: Auto (the system's light or dark), Light, Dark, Paper
(warm paper with a terracotta accent, light or dark with the system), Solarized Light and Solarized Dark.
Messages themselves stay on white, as they were written.

![Email in the Paper theme](docs/screenshots/paper.png)

**Addresses in a message's header:** the sender's address shows after their name and the
recipients' don't (hover over a name for it). Settings › General › Appearance turns either way
round: the sender by name only, or every recipient with their address.

**Sender pictures** beside each message (off until you choose a level in Settings › General;
View options turns them on and off): the person's own photo when they're one of your Google
contacts with one, else their company's logo or website icon, or initials. A company's picture
shows only on mail its domain vouches for, so a forged message gets initials, not the logo. You
choose how far they go: your contacts' photos only, also companies you write to, or all senders
(never for mail in Spam).

**Several at once:** Ctrl/⌘-click or Shift-click messages in the list (or Ctrl/⌘+A for all of
them) to delete, move, mark or tag them together, or forward them as attachments.

**Getting around:** fold the sidebar into a slim rail (Ctrl/⌘+1), or jump to any folder in any
account by typing its name (Ctrl/⌘+G). Right-click a folder › Add to favorites to keep it at the
top, above the accounts (it stays there while the folders scroll); drag favorites up or down, or
Alt+↑/↓, to change their order. Searches go there too (see Search). Drag messages onto a folder to move them there (Undo in the message
that follows).

**Folders:** right-click an account › New folder…, or a folder › New subfolder…, to make one on the
server; right-click a folder › Rename folder… or Delete folder… (its subfolders go along). Deleted, a
folder goes into Trash with its mail (Undo puts it back), and deleting it from there removes it for
good, asked first. On Gmail it's the label that goes: its mail keeps its other labels and stays in
All Mail. Right-click Trash or Spam › Empty Trash… (or Empty Spam…) deletes everything in it for
good, asked first; Undo takes it back for a few seconds.

![The sidebar as a rail, with all folders slid out](docs/screenshots/rail.png)
![The folder switcher](docs/screenshots/goto.png)

**Keyboard first.** Choose Gmail's or Thunderbird's shortcuts in Settings and change any of
them; press `?` to see them all. In a conversation, Enter moves onto its messages, ↑/↓ go
between them and Enter opens or closes one. Ctrl+M minimizes a window on Linux and Windows,
as ⌘M does on macOS.

![Settings › Keyboard](docs/screenshots/keyboard.png)
![The keyboard shortcuts sheet](docs/screenshots/shortcuts.png)

**And also:** Settings in English, Danish or Simplified Chinese (drafts, more of the app to come: Settings ›
General › Language); notifications for new mail, which each account can show with less detail, play
silently or not show at all; email links from your browser opening a new message
(Settings › General › Make Email the default); your own order and markers for accounts;
attachments as chips with their names under the sender (click to open, right-click to save or
Save As…; a long list shows three rows and "+N more"); right-click a name in a message to write
to that person or copy their address; images in messages blocked until you choose to load them
(for one message, or always from a sender, or from everyone at their company once you turn that
on). Pictures too wide
for the reader shrink to fit; click one to see it at its actual size. Marking mail as spam or
not spam also teaches your provider's spam filter.

## Good to know

- **Your mail stays on your computer.** It goes nowhere but your mail servers, except what you
  ask for: writing help and questions about a message (to Anthropic, with your own key) and
  Google Contacts sync. Sender pictures, if you turn them on, are looked up from the sender's
  own domain, once; at the "companies you write to" level only for domains where you've written
  to someone or have someone in your address book, so a stranger's mail never makes your
  computer contact them. Your mail is
  stored in `~/.local/share/dev.mailclient.desktop/` on Linux,
  `~/Library/Application Support/dev.mailclient.desktop/` on macOS and
  `%APPDATA%\dev.mailclient.desktop\` on Windows.
- **Check a link before you click it:** point at it and the address it really opens shows at
  the bottom of the message, with the site in bold. If the link's text is an address for one
  site but the link goes to another, or the site's name uses look-alike international letters,
  it says so in red.
- **Tags and Snooze on Outlook and Microsoft 365** go through Microsoft Graph, which needs
  your permission once: Settings › Accounts › Tags & snooze › Turn on…. A work or school
  account may need your administrator to allow it first.
- **Export and remove:** Settings › Accounts › Export… saves an account's mail as mbox files
  (one per folder) that other mail apps import, downloading any attachments first. Remove
  account… deletes what's on this computer; the mail on the server stays. Afterwards Email
  offers to compact its data, giving the space back to the disk (also under Settings ›
  Accounts); it says how much, and Email waits while it runs.
- **Set up another computer the same way:** Settings › General › Send settings to myself…
  puts your accounts (without their passwords), signatures, tags, picture rules and options in a
  message to yourself. On the other computer, add the account it went to, open the message and
  choose Import these settings…: each account is new or overwritten, and the settings come as a
  whole; untick what should stay as it is. Each new account asks for its sign-in, and its shared
  mailboxes come with it. Keep the message to set up the next one. Account pictures and AI apps
  aren't carried yet.

  ![Importing settings from a message: each account new or to overwrite, and the settings](docs/screenshots/settings-import.png)
- **Something not working?** Settings › Troubleshooting shows the app's log.

## For developers

The app is [Tauri 2](https://v2.tauri.app): a Rust core (`crates/mail-core`: sync, storage,
search) and a SolidJS interface (`app/src`), with the desktop shell in `app/src-tauri`. How it
works inside: [docs/DEVELOPING.md](docs/DEVELOPING.md). The conventions a change should follow,
for people and AI agents alike, are in [CLAUDE.md](CLAUDE.md).

### What you need

- **Rust**, stable, through [rustup](https://rustup.rs).
- **Node.js** 24 (with npm).
- **macOS:** Xcode's command line tools (`xcode-select --install`).
- **Linux** (Debian/Ubuntu): `sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf build-essential`.
- **Windows:** Visual Studio's C++ build tools, WebView2 (part of Windows 11), and
  [NASM](https://www.nasm.us) on the `PATH`.

Then, once:

```sh
cd app
npm install
```

### Run

```sh
cd app
npm run tauri dev    # the desktop app, rebuilt as you change the code
npm run dev          # the interface alone, in a browser (http://localhost:1420), on made-up mail
```

`npm run tauri dev` uses the same accounts and mail as an installed copy (the same data
folder and keychain item), so quit the installed app first. `npm run dev` needs no Rust and
touches nothing real: it runs against an in-memory mock backend (`app/src/mock.ts`), with flags
in the URL for other situations, such as `?empty` (first start) or `?many` (six accounts).

### Build

```sh
cd app
npm run tauri build                     # installers for this system, in target/release/bundle/
npm run tauri build -- --bundles app    # macOS: just Email.app
```

To sign a macOS build with a certificate of your own, set `APPLE_SIGNING_IDENTITY` to its name
first. Without one the app gets no proper signature, and macOS won't show its notifications.
The GitHub workflow (`.github/workflows/build.yml`) builds every system's installers on each push.

With an Apple Developer ID, `scripts/build-mac.sh` does the whole thing on a Mac: builds
Email.app, signs it with your Developer ID Application certificate, has Apple notarize it,
staples the ticket and zips it (`--install` puts it in ~/Applications, `--no-notarize` only
signs). Your certificate's name and notarization credentials (a `notarytool` keychain profile)
go in `scripts/mac-signing.env`, which isn't committed; `scripts/build-mac.sh --help` says how.

### Test

```sh
cargo test --workspace            # the Rust core
cd app && npm run test:unit       # interface logic
cd app && npm run test:ui         # the interface, driven in a browser against the mock
```

### Debug

- **The interface:** Developer Tools are in Settings › Troubleshooting, and on a Mac in the Help
  menu (⌥⌘I, or Ctrl+Alt+I), in dev and release builds alike. A release build's right-click menu
  has no Inspect Element: the webview's own menu shows only in text fields and on selected text
  (`app/src/lib/nativeMenu.ts`); a dev build keeps it everywhere.
- **The core:** it logs to the terminal under `npm run tauri dev`, and always to `email.log`
  (`~/Library/Logs/dev.mailclient.desktop/` on macOS, `~/.local/share/dev.mailclient.desktop/logs/`
  on Linux), moved to `email.1.log`, `.2`… past 5 MB, five files at most, deleted after 14
  days (`app/src-tauri/src/log_files.rs`). Set `RUST_LOG` for more, for example
  `RUST_LOG=debug npm run tauri dev`, or `RUST_LOG=mail_core=debug` for the core alone.
- **The data:** `mail.db` and `bodies.db` (SQLite) are in
  `~/Library/Application Support/dev.mailclient.desktop/` on macOS,
  `~/.local/share/dev.mailclient.desktop/` on Linux and `%APPDATA%\dev.mailclient.desktop\` on
  Windows. With the app quit, deleting them makes it start over with no accounts (their
  passwords stay in the keychain until removed there).

### Clean

```sh
cargo clean                  # Rust's build output (target/, which grows to many GB)
rm -rf app/dist              # the interface's built files
rm -rf app/node_modules      # npm's packages (npm install brings them back)
```
