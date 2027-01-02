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
- **Flatpak** (any Linux with Flatpak): the `.flatpak`, installed with
  `flatpak install --user --reinstall Email_*.flatpak` (it fetches the GNOME runtime from Flathub the first
  time). It doesn't update itself: install the next one the same way. Its mail is in
  `~/.var/app/dev.mailclient.desktop/`, not with the other packages' (copy it over to move).
- **Linux on ARM** (aarch64): the same four, named `arm64` or `aarch64`; the others are for x86-64
  (`amd64`, `x86_64`).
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

- **Nothing is sent to us.** No analytics, crash reports or usage data, and no account with us:
  settings kept in step between your computers go through your own mailbox, without passwords.
- **Your mail stays on your computer**, and your passwords are in the system's keychain. Email
  talks to your own mail service and GitHub (for updates), plus only the services you turn on and
  what you ask for, such as a message's pictures.
- **Senders can't see that you opened their mail** until you allow its pictures and other web
  content, which are blocked by default. Messages are cleaned of scripts before they're shown.
- **You choose what's looked up.** Sender pictures, Google and Outlook contacts, writing help and the rest are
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
  with Microsoft** under it. The mail comes through Microsoft Graph, so IMAP needn't be turned
  on. A work or school account whose organization keeps Graph for its administrator to allow is
  added over IMAP instead, which the administrator must allow; Settings › Accounts › the account
  › Connection switches it to Graph once it's allowed. A **shared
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

## Features

- **Every account in one window:** Gmail (with its labels), Outlook and Microsoft 365 (through
  Microsoft Graph), and any IMAP server. The list scrolls through tens of thousands of messages without waiting, and
  conversations are grouped even across folders.
- **Search as you type** in every account, with `from:`, `subject:`, `is:unread`, `OR` and the rest,
  and searches saved to Favorites.
- **Tags and snooze** that sync with Thunderbird and Outlook, and with every computer you use
  Email on.
- **Writing** in its own window: formatting or Markdown, signatures for each address, sending as
  other addresses, and time to undo a send (10 seconds, or your choice).
- **Chats:** a conversation shown as a chat, with bubbles, reactions and a reply box. It's still
  ordinary mail, so the others can answer from any mail program.
- **Everything from a sender** in a panel, to clear out at once, and **Unsubscribe** from a
  newsletter with one button.
- **An address book**, synced both ways with Google Contacts and Outlook contacts if you like.
- **Writing help** from Claude with your own API key, no subscription, and **AI apps** (Claude
  Desktop, Claude Code or another MCP app) that can read and tidy your mail when you allow it.
- **A keyboard shortcut for everything**, Gmail's or Thunderbird's, each one yours to change.
- **Themes** (light, dark, Paper and Solarized), and the app in English, Danish, German or
  Simplified Chinese (drafts).

The [Features page](https://email.ungoverned.org/features.html) shows each of them, with
pictures and the details.

## Good to know

- **Where your mail is:** in `~/.local/share/dev.mailclient.desktop/` on Linux,
  `~/Library/Application Support/dev.mailclient.desktop/` on macOS and
  `%APPDATA%\dev.mailclient.desktop\` on Windows. Settings › Accounts › Export… saves an
  account's mail as mbox files that other mail apps import.
- **Outlook and Microsoft 365 over IMAP:** an account added before its mail came through
  Microsoft Graph is asked once whether to switch; Settings › Accounts › the account ›
  Connection switches either way, keeping the mail already here. On IMAP, tags and snooze still
  go through Graph, which needs your permission once: Settings › Accounts › the account ›
  Services › Turn on…. A work or school account may need your administrator to allow it first.
- **Set up another computer the same way:** Settings › General › Send settings to myself…, then
  open that message on the other computer and choose Import these settings…. To keep them the
  same from then on, choose the same account under Keep in step there on each computer.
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
