# Trust report

*Draft. What Email connects to, what it keeps, and how it protects you, written so you can
judge it for yourself. The summary comes first; each part below it has the details, with links
to the code that does it.*

## At a glance

| What | In short |
|---|---|
| **Sent to the developers** | Nothing. No analytics, no crash reports, no usage statistics, no account with us. |
| **Who Email talks to** | Your own mail service: your mail servers, or Microsoft Graph for a Microsoft account. Beyond that, only services you turn on (Google Contacts, Outlook contacts, a company directory, writing help, sender pictures), the senders' servers for pictures you choose to load or a list you unsubscribe from, and GitHub to look for updates. |
| **Started by** | You, or a schedule you can see and turn off. A message arriving contacts nothing but your own mail service, unless you turned on sender pictures, or connected contacts whose photos are then fetched. |
| **Where your mail is kept** | On this computer, in Email's data folder. Passwords and sign-in tokens are in the system's keychain, not in files. |
| **Encryption** | Every connection uses verified TLS, except one case you choose (a picture from a plain `http://` address). Mail on disk isn't encrypted by Email: use your system's disk encryption. |
| **Remote content** | Pictures and other content from the web are blocked until you allow them, for one message, a sender, or a sender's whole domain. |
| **Code that runs from email** | None that we know of. Messages are cleaned of scripts and shown in a locked-down frame that allows none. |
| **Updates** | Signed. Each update is checked against a key built into Email before it's installed. |
| **Source** | Open, at [github.com/rickhall/email](https://github.com/rickhall/email). The builds you download are made from it by GitHub's build service, in public. |

## Connections

Every kind of connection Email can make. *Started by* says what makes it happen. *Off by
default* means nothing is sent until you turn it on.

| Goes to | When | Started by | What's sent | Your control |
|---|---|---|---|---|
| **Your mail servers** (IMAP to read, SMTP to send) | While Email runs: new mail as it arrives, and your actions (send, move, delete, mark…). A draft is saved to your account's Drafts a few seconds after you stop writing, and a message to be sent later waits there until its time. Unsubscribing by email and answering a meeting invitation send a message, when you click, to the address the message names. When you add an account on a server of your own without entering its outgoing server, the usual names on your domains (`smtp.`, `mail.`) are tried | You, and keeping your mail up to date | Your sign-in, and the mail and drafts you write, send or change (a try only signs in) | Add or remove accounts in Settings › Accounts; enter the outgoing server under Advanced |
| **Your domain's DNS** (its MX records and its `autodiscover` name) | When you add an account whose server Email doesn't know: as you type its address (at each pause) and when it's added | You | Your email's domain name, to your system's DNS server | Enter the server yourself |
| **Google sign-in** (`oauth2.googleapis.com`) and **Microsoft sign-in** (`login.microsoftonline.com`) | When you sign in (in your browser), and to renew the sign-in now and then | You | Your sign-in and its renewal token | Sign in with an app password instead |
| **Google Contacts** (`people.googleapis.com`) | When Email starts, when the address book opens, after you change a contact, and every 15 minutes | You, once you connect it | Your contacts, both ways | Off by default. Settings › Accounts › Google Contacts |
| **Outlook contacts** (`graph.microsoft.com`) | When Email starts, when the address book opens, after you change a contact, and every 15 minutes; a contact's own photo when it's first shown | You, once you connect it | Your contacts, both ways | Off by default. Settings › Accounts › Outlook contacts |
| **Company directory** (`graph.microsoft.com`), for a Microsoft work or school account | When you type in the directory's search in Contacts, or in an address field of mail from that account | You, once you turn it on | What you type there. The coworkers found aren't kept, unless you add one to your contacts | Off by default. Settings › Accounts › Company directory |
| **Microsoft Graph** (`graph.microsoft.com`), for a Microsoft account | While Email runs, in place of IMAP: new mail about every minute, and your actions. For an account whose mail goes over IMAP but has tags and snooze turned on: every few minutes, and when you tag or snooze | You, by adding the account | The mail and drafts you write, send or change, tags (as Outlook's categories) and snooze times. A message you mark as spam is reported to Microsoft | On for a Microsoft account you add, unless its organization doesn't allow it (its mail then goes over IMAP). Settings › Accounts › Connection switches the mail to IMAP; tags and snooze have a switch of their own |
| **Writing help** (`api.anthropic.com`) | Only when you ask it to write or rewrite | You, each time | Your name and address, the subject and recipients, the message you're replying to, what you've written, and your instruction, with your own API key. In a message's source view, Ask sends the whole message with its headers | Off until you add a key. Settings › AI |
| **Senders' domains**, for their pictures (a DNS lookup for their BIMI logo, then their website's icon; either can name a picture on another server, which is fetched too) | When a message's sender has no picture yet and their domain is confirmed as the one that sent it; once per domain, kept for 30 days | You, by choosing a level | The domain's name (your DNS resolver sees it too), and a request for its logo or icon from your address | Off by default. Settings › General › Sender pictures: contacts only, domains you write to or have in your address book, or all |
| **Google's photo servers**, for a Google contact's own photo | Once per photo | You, by connecting Google Contacts | A request for the photo | Only with Google Contacts connected |
| **Servers of pictures in a message** | When a message you allowed is shown | You, per message, sender or domain | A request for the picture, which tells its sender the message was opened, and from which address | Blocked by default |
| The same, **over plain `http://`** | When such a picture fails over https (Email fetches it itself) | You, as above | As above, but the address isn't encrypted on the network | Only for messages you allowed. Settings › General › Privacy › Insecure pictures (saving or copying a picture already shown fetches it again, whatever this says) |
| **A newsletter's unsubscribe address** (the `https:` address in its `List-Unsubscribe` header) | Only when you click Unsubscribe and confirm, for a message whose signature covers that address | You, each time | A request that says only `List-Unsubscribe=One-Click`, from your IP address, which tells the sender this address reads its mail. No cookies, no referrer, and never to this computer or your local network | Don't click Unsubscribe |
| **GitHub** (`github.com`), for updates | 20 seconds after Email starts and every 6 hours | The schedule | A request for the newest version's description, and the download when there is one | Settings › General › Privacy, or Troubleshooting › Updates |

**Never on the network:**
- **Links** you click open in your web browser; Email itself doesn't visit them.
- **Your computer's name:** Email greets your outgoing mail server as `[127.0.0.1]`, so the
  name doesn't end up in the headers recipients see.
- **AI apps** (Claude Desktop, Claude Code and other MCP apps) reach Email through a socket on
  this computer only: in a folder only you can open on Linux and macOS, and on Windows a named
  pipe that refuses other computers. It's there while Email runs, but the apps get no mail tools
  until you turn them on. Each permission is a switch of its own, and sending or deleting asks
  you every time. You choose which accounts they can use: those accounts' mail and contacts,
  and the contacts kept only on your computer.

## What's kept, and where

Email's data folder:
- **Linux:** `~/.local/share/dev.mailclient.desktop`
- **macOS:** `~/Library/Application Support/dev.mailclient.desktop`
- **Windows:** `%APPDATA%\dev.mailclient.desktop` (the web view's own files, with your choices in
  Settings: `%LOCALAPPDATA%\dev.mailclient.desktop`)
- **Linux, as a Flatpak:** the same folders, under `~/.var/app/dev.mailclient.desktop`

| What | Where | Contains |
|---|---|---|
| Mail list | `mail.db` | Folders, message headers (sender, recipients, subject, date), tags, drafts, messages waiting to be sent (with their Bcc), the address book with its photos, the lists you unsubscribed from, senders' logos, and the search index of message text (and of the text in attachments, if you turn that on) |
| Messages | `bodies.db` | The messages themselves, and attachments if you keep them for offline use |
| Passwords and tokens | The system keychain (one item, `dev.mail-client`) | Account passwords, sign-in tokens, your writing-help API key, and your Google sign-in client |
| Log | `logs/` in the data folder (macOS: `~/Library/Logs/dev.mailclient.desktop`; Windows: `%LOCALAPPDATA%\dev.mailclient.desktop\logs`) | What Email did and any problems: account addresses, folder and server names, and timings, and which tools AI apps used; no subjects or message text. At most five files of 5 MB; older ones are deleted after 14 days |
| Opened attachments | The system's cache folder, in a folder only you can open | Copies to open in other apps; cleared each time Email starts |
| Saved attachments and exports | Downloads, or where you choose | What you saved |
| Settings | The web view's own storage in the data folder; two small files in the app's settings folder (Linux: `~/.config/dev.mailclient.desktop`; elsewhere the data folder) | Your choices in Settings and View options; window sizes and AI apps' permissions |
| Settings you send yourself (Settings › General) | `settings/` in the data folder, and in the message you send | Your accounts and their servers, signatures, tags, and whose pictures always load; no passwords. Files more than a week old are deleted the next time you make one |
| Starting at login | Only if you turn it on (Settings › General): a login item (macOS, listed in System Settings › General › Login Items), the registry's Run key (Windows), or `~/.config/autostart` (Linux; a Flatpak asks the desktop to) | Where Email's program is, to start it when you log in; removed when you turn it off |
| The web view's cache and cookies | With the web view's files, as above | Pictures you loaded, and cookies their servers set (a tracker's, typically): removed at every start and every hour |

On Linux and macOS the data folder opens only to you, so other people with accounts on the same
computer can't read your mail there.

Removing an account deletes its mail and its keychain entries from this computer. It changes
nothing on the server. What doesn't belong to one
account stays: your lists of senders and domains whose pictures always load, contacts kept only on
your computer, tags, senders' logos, and addresses you removed from the suggestions.

## How you're protected

- **Email can't run code that arrives in mail.** Messages are cleaned before they're shown, with
  scripts, event handlers, `javascript:` links and links to `data:` pages removed, and shown in a
  sandboxed frame whose content policy allows no scripts (`mime::sanitize_html`, `buildSrcdoc`).
  The original in a reply, opened in the message, is shown the same way, a frame for each part.
  When you print, the cleaned messages are in a page of Email's own instead of a frame (a frame
  doesn't break across pages), whose policy allows no scripts but the app's.
- **Remote content is blocked by default,** so senders can't tell you opened a message until you
  allow it. Where your mail service checks who mail is from (Gmail and Microsoft always do, and
  others that sign their check with their own name), a rule to always load a sender's pictures
  counts only for mail that passed that check (DMARC, DKIM, or SPF for the sender's own
  domain), and the reader says when a message didn't. Rules for everyone at a company are off
  unless you turn them on (Settings › General › Privacy).
- **Obvious trackers never load,** even in a message whose pictures you allow: pictures from the web
  that are too small to see, and those from addresses known to count who opens what.
- **Links that deceive are flagged** when you point at them: text naming one site that leads to
  another, look-alike letters, bare internet addresses, and links that go nowhere.
- **Fetches Email makes for pictures stay on the public internet.** They never reach this
  computer or your local network, are checked again after each redirect, and must actually be a
  picture.
- **Only known kinds of documents, pictures, sound, video and zip files open directly.** Anything
  else (programs, scripts, shortcuts, disk images, web pages, Office's macro formats such as
  `.docm`) is only saved. Office's older formats (`.doc`, `.xls`, `.ppt`) do open, and can have
  macros in them: whether those run is up to the program that opens them.
  On Windows and macOS, what Email saves or opens is marked as downloaded from the internet, so
  the system warns, or opens it in a protected mode.
- **Settings are imported only from yourself.** A settings file in a message can add accounts and
  change servers, so Email takes one only from your Sent folder, or from an address of yours that
  your mail service confirmed, and only when you click.
- **Attachments are read for search only if you turn it on** (Settings › General › Privacy,
  "Search the text in attachments"). Then PDFs already on this computer are read in a separate,
  short-lived process with a time limit, so a PDF made to crash the reader takes only that
  process down, never Email; plain-text files are read directly. Nothing is downloaded for it,
  and nothing leaves the computer (`pdf_helper`, `mime::attachment_text`).
- **Connections are verified.** Every server's certificate is checked, except for the
  plain-`http://` pictures above.
- **Updates are signed** and checked before they're installed; the macOS app is also notarized
  by Apple. On Linux, an `.rpm` update is installed from a folder only you can open.

## Things to know

- **Mail on disk isn't encrypted by Email.** Anyone who can read your files can read your mail:
  use your system's disk encryption.
- **Loading a message's pictures tells the sender** you opened it, when, and from which address.
  A plain-`http://` picture's address can also be seen on the network.
- **Not every tracker can be told apart.** A picture you can see, at an address of the sender's own,
  may count opens too, and so may a link you click.
- **Sender addresses can be forged.** Where your mail service doesn't check who mail is from in a
  way Email can rely on, "always load pictures from this sender" trusts the From address as
  written, and so does a rule for everyone at a company if you turn those on. Someone pretending
  to be that sender could then see when you open their message. Where your mail service does
  check, a pass for the sender's own domain by SPF counts, as it does for DMARC; if that domain
  lets a shared sending service send for it, another customer of that service could pass it.
- **Pictures you allow can be on your local network,** and the web view will request them.
- **On Linux, saved attachments carry no "downloaded from the internet" mark:** Linux has no
  standard one.
- **Notifications show the sender and subject** of new mail, and the start of a chat message,
  unless you turn that off (Settings › General › Privacy, or Notifications); then they only say there's new mail.
- **AI apps:** one switch turns them on for every AI app, and an app names itself.
- **The build:** dependencies aren't yet audited automatically for known vulnerabilities, and
  the Linux and Windows installers aren't signed by the operating system's vendors. (The build's
  steps, Rust, and every Rust and npm package are pinned to exact versions; the build machines'
  system packages and the Flatpak's runtime aren't.)
- **Release builds include the web view's Developer Tools.**

## Keeping this report honest *(planned)*

Today this report is written by hand ([`trust/trust.json`](trust/trust.json) has every claim
with its evidence; [`trust/VERIFY.md`](trust/VERIFY.md) is how to check it). The plan:
- **Every connection the code can make is listed in a file,** and the build fails when code adds
  one that isn't listed.
- **This page is regenerated with each release,** with the date and version it describes.
- **The report adds a dependency audit and a security score** for the project
  ([OpenSSF Scorecard](https://scorecard.dev)).
