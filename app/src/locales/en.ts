import type { Catalog } from '../lib/i18n';

/** The UI's text in US English, the language the others are translated from (#92). Grouped by
 *  the part of the window it's in; see `lib/i18n.ts` for holes and counts. */
export const en = {
  common: {
    close: 'Close',
    cancel: 'Cancel',
    undo: 'Undo',
    /** In a subject's place. */
    noSubject: '(no subject)',
  },
  settingsTransfer: {
    /** The message's subject, and the bar above it. */
    name: 'Email settings',
    send: {
      about:
        'Your accounts (without their passwords), signatures, tags, picture rules and options, in a message to yourself. Open it in Email on another computer to import them; keep it to use again.',
      button: 'Send settings to myself…',
      noAccount: 'Add an account first: the settings go to your own address.',
    },
    /** The message's text (HTML around it is added). */
    message: {
      intro: 'These are my Email settings, attached: my accounts (without their passwords), signatures, tags, picture rules and options.',
      accounts: { one: 'The account:', other: 'The {count} accounts:' },
      rest: 'And {signatures}, {tags} and {rules}.',
      signatures: { one: '{count} signature', other: '{count} signatures' },
      tags: { one: '{count} tag', other: '{count} tags' },
      rules: { one: '{count} picture rule', other: '{count} picture rules' },
      howTo: 'To use them on another computer, add the account this message is in, open it there, and choose {button} above it.',
    },
    banner: {
      checking: 'Checking…',
      saved: 'Saved {date}',
      import: 'Import these settings…',
    },
    preview: {
      label: 'Import settings',
      title: 'Import these settings?',
      accounts: 'Accounts',
      new: 'New',
      overwrite: 'Overwrite',
      servers: 'Servers: {servers}',
      opensThrough: 'Shared mailbox, opens through {account}',
      googleContacts: 'Its Google contacts were connected: connect them again in Settings › Accounts › Services.',
      outlookContacts: 'Its Outlook contacts were connected: connect them again in Settings › Accounts › Services.',
      signIn: 'A new account asks for its sign-in in the sidebar: passwords aren\'t in the settings.',
      settings: 'Settings',
      settingsBox: 'Signatures, tags, picture rules, privacy choices and window options',
      googleClient: 'Your own Google client isn\'t in the settings: enter it again in Settings before signing in with Google.',
      ticked: 'Ticked replaces what\'s here; unticked stays as it is.',
      import: 'Import',
      importing: 'Importing…',
      done: {
        zero: 'Settings imported.',
        one: 'Settings imported. Sign in to the account added: the sidebar asks for it.',
        other: 'Settings imported. Sign in to the {count} accounts added: the sidebar asks for each.',
      },
    },
  },
  /** The settings kept in step between the user's computers (#146). */
  settingsSync: {
    label: 'Keep in step',
    /** Settings › General › Another computer. */
    about:
      'Settings changed on one of your computers are saved in a folder of your mailbox that Email doesn\'t show, where the others find them: accounts (without their passwords), signatures, tags, picture rules and options. Choose the same account on each computer.',
    keptIn: 'Keep them in',
    off: 'Off',
    whenChanged: 'When another computer changes them',
    auto: 'Apply automatically',
    ask: 'Ask first',
    ignore: 'Ignore',
    autoNote: 'New accounts, mail servers and send-as addresses are still asked about.',
    askNote: 'A line at the foot of the sidebar says when there are changes to look at.',
    ignoreNote: 'What you change here is still saved for the others.',
    /** How it stands, under the choices; {time} is the time of day. */
    checking: 'Checking…',
    inStep: 'In step, checked at {time}',
    waiting: 'Changes from another computer are waiting.',
    waitingFrom: 'Changes from {computer} are waiting.',
    review: 'Review…',
    /** At the foot of the sidebar: opens what waits. */
    row: 'Settings changed…',
    /** A toast, after changes were taken on. */
    applied: 'Settings changed on another computer are in use here now.',
    appliedFrom: 'Settings changed on {computer} are in use here now.',
    used: {
      zero: 'The settings are in use here now.',
      one: 'Settings in use. Sign in to the added account in the sidebar.',
      other: 'Settings in use. Sign in to the {count} added accounts in the sidebar.',
    },
    /** In that toast: starts the window again. */
    useLanguage: 'Use the language now',
    /** In a computer's name's place, when it isn't known. */
    anotherComputer: 'another computer',
    /** What waits, to use or leave; {computer} is a computer's name. */
    title: 'Settings changed on {computer}',
    joinTitle: 'Use the settings from {computer}?',
    intro: 'Use the changes here too, or keep this computer as it is?',
    joinIntro: 'These differ from the settings here, and using them puts them in the place of yours. Whichever you choose, what you change from now on is saved for both.',
    saved: 'Saved {date}.',
    newAccounts: 'New accounts',
    accounts: 'Accounts',
    account: '{email}: its name, look, notifications or signatures',
    servers: '{email}: mail servers ({servers})',
    sendAs: '{email}: sends as {addresses}',
    sendAsNone: '{email}: no send-as addresses',
    signatures: 'Signatures',
    tags: 'Tags',
    pictureRules: 'Picture rules',
    forgotten: 'Addresses left out of suggestions',
    optionsTitle: 'Options',
    removed: '{name} (removed)',
    keep: 'Keep this computer’s',
    use: 'Use them',
    /** Under the choice, when what it was about is no longer what's there. */
    changedAgain: 'They were changed again just now. Look at them again, then choose.',
    /** What the options are called there, several under one name. */
    options: {
      theme: 'Theme',
      language: 'Language',
      keys: 'Keyboard shortcuts',
      list: 'How mail is listed',
      search: 'Search options',
      favorites: 'Favorites and saved searches',
      senders: 'Senders’ addresses, pictures and pane',
      notifications: 'Notifications',
      sending: 'Sending',
      updates: 'Updates',
      ai: 'AI model',
      privacy: 'Privacy',
      more: 'Other options',
    },
  },
  /** Settings: its sections, an account's page, and each section's text. */
  settings: {
    title: 'Settings',
    sectionsLabel: 'Settings sections',
    sections: {
      general: 'General',
      accounts: 'Accounts',
      signatures: 'Signatures',
      ai: 'AI',
      aiapps: 'AI apps',
      notifications: 'Notifications',
      keyboard: 'Keyboard and trackpad',
      troubleshooting: 'Troubleshooting',
    },
    nav: {
      sharedTitle: '{email}, a shared mailbox opened through {account}',
      showShared: 'Show the shared mailboxes of {email}',
      hideShared: 'Hide the shared mailboxes of {email}',
    },
    addAccount: '+ Add account',
    shared: 'Shared',
    sharedMailbox: 'Shared mailbox',
    remove: 'Remove',
    save: 'Save',
    input: {
      keyboard: 'Keyboard',
      trackpad: 'Trackpad',
      tabsLabel: 'Keyboard and trackpad',
    },
    trackpad: {
      swipe: 'Swiping',
      enable: 'Swipe a message in the list to act on it',
      enableNote: 'Slide a message sideways: with two fingers on a trackpad, or one finger on a Magic Mouse.',
      left: 'Swipe left',
      right: 'Swipe right',
      direction: 'Direction',
      flip: 'Reverse the direction of swipes',
      flipNote: 'Turn this on if a message moves the opposite way to your fingers. It depends on your system’s scrolling direction (Natural scrolling on a Mac, the touchpad’s scroll direction on Windows and Linux).',
      actions: { none: 'Nothing', trash: 'Delete', archive: 'Archive', read: 'Mark read or unread', star: 'Star or unstar' },
    },
    keyboard: {
      basedOn: 'Based on {preset}’s keys. Click + to add a key (on its own or with {mod}) and × to remove one. Dimmed keys are fixed.',
      search: 'Search shortcuts',
      noMatch: 'No shortcuts match “{words}”.',
      default: 'Default',
      removeKey: 'Remove {keys}',
      fixed: 'Fixed',
      addKey: 'Add a key',
      addKeyFor: 'Add a key for {command}',
      pressKey: 'Press a key…',
      restore: 'Restore defaults',
      startOver: 'Start over with',
      presetKeys: '{preset}’s keys',
      status: {
        moved: '{keys} now does “{command}” (removed from “{from}”)',
        added: '{keys} added to “{command}”',
        reset: '“{command}” back to {preset}’s keys',
        removed: '{keys} removed from “{command}”',
        press: 'Press a key for “{command}” · Esc to cancel',
        allReset: 'All shortcuts set to {preset}’s keys',
      },
    },
    accounts: {
      messages: { one: '{count} message', other: '{count} messages' },
      local: '{messages} · {size} local',
      disk: 'Email’s data takes {size} on this computer.',
      diskReclaim: 'Email’s data takes {size} on this computer; about {reclaimable} of it can be reclaimed.',
      compact: 'Compact…',
    },
    account: {
      tabsLabel: 'Account settings',
      tabs: { identity: 'Identity', connection: 'Connection', storage: 'Storage', services: 'Services' },
      nickname: 'Nickname',
      nicknameNote: 'Only you see it: it tells your accounts apart.',
      marker: 'Marker',
      markerLetter: 'Marker letter (empty: automatic)',
      markerLetterTitle: 'The marker\'s letter; leave empty for the automatic one',
      markerColor: 'Marker color',
      markerColorIs: 'Marker color: {color}',
      automatic: 'Automatic',
      automaticTitle: 'Automatic: a color unlike the other accounts\'',
      /** On the automatic color's swatch. */
      automaticLetter: 'A',
      usePicture: 'Use a picture…',
      changePicture: 'Change picture…',
      pictureFor: 'Picture for {email}',
      signIn: 'Sign-in',
      through: 'Through {email}',
      goThere: 'Go there',
      sendAs: 'Send as',
      incoming: 'Incoming (IMAP)',
      password: 'Password',
      updatePassword: 'Update password…',
      appPassword: 'App password',
      passwordUpdated: 'Password updated; reconnecting.',
      mail: 'Mail',
      onServer: ' · {size} on the server',
      cantCount: 'Couldn’t count',
      counting: 'Counting…',
      recount: 'Recount',
      offline: 'Offline',
      keepAttachments: 'Keep attachments on this computer',
      offlineSize: {
        removing: 'removing…',
        downloading: 'downloading {size}',
        here: '{size} here',
        about: 'about {size}',
      },
      googleContacts: 'Google Contacts',
      outlookContacts: 'Outlook contacts',
      companyDirectory: 'Company directory',
      mailWay: {
        label: 'Mail through',
        graph: 'Microsoft Graph',
        imap: 'IMAP',
        toGraph: 'Use Microsoft Graph instead…',
        toImap: 'Use IMAP instead…',
        confirmGraph:
          'Get {email}’s mail through Microsoft Graph? Each folder is scanned again, which can take a few minutes for a large mailbox; mail already downloaded stays. If tags and snooze aren’t on yet, Microsoft’s sign-in page asks for your permission first.',
        confirmImap:
          'Get {email}’s mail through IMAP? Each folder is scanned again, which can take a few minutes for a large mailbox; mail already downloaded stays. Tags and snooze still go through Microsoft Graph.',
        switch: 'Switch',
        switched: 'Switched: {email}’s folders are being scanned again.',
        sharedGraph: 'Its shared mailboxes go too ({names}). If opening them isn’t allowed yet, Microsoft’s sign-in page asks for that.',
        sharedImap: 'Its shared mailboxes go too ({names}).',
      },
      graph: {
        label: 'Tags & snooze',
        why: 'Outlook doesn\'t keep other programs\' tags over IMAP; with your permission they go through Microsoft Graph instead. A work account may need your administrator\'s approval.',
        waiting: 'Waiting for Microsoft’s sign-in page…',
        off: 'Off: Outlook needs your permission',
        turnOn: 'Turn on…',
        on: 'On, as Outlook categories',
        turnOff: 'Turn off',
        done: 'Tags and snooze are on: tags show as Outlook categories.',
      },
      shared: {
        title: 'Shared mailboxes',
        about: 'Mailboxes opened through {email}’s sign-in, each shown as an account of its own.',
        stop: 'Stop using this shared mailbox',
        stopNamed: 'Stop using {email}',
        placeholder: 'shared@example.com',
        address: 'Address of a shared mailbox',
        add: 'Add',
        adding: 'Adding…',
        added: 'Added {email}: its folders are being synced.',
      },
      smtp: {
        label: 'Outgoing (SMTP)',
        change: 'Change…',
        useUsual: 'Use the usual one',
        server: 'Outgoing server',
        placeholder: 'smtp.example.com',
        port: 'Port',
        save: 'Test and save',
        testing: 'Testing…',
        notSet: 'Not set: no outgoing server was found for {host}. ',
        ports: '465: SSL/TLS · other ports: STARTTLS. Tested by signing in; nothing is sent.',
        goesOut: 'Mail goes out through {server}.',
        goesOutAgain: 'Mail goes out through {server} again.',
      },
    },
    general: {
      startup: 'Startup',
      atLogin: 'At login',
      openAtLogin: 'Open Email when you log in',
      atLoginDock: 'It starts out of sight, in the Dock: mail comes in and notifications show as usual.',
      atLoginOpen: 'Mail comes in and notifications show from the start.',
      appearance: 'Appearance',
      language: 'Language',
      /** Under the language, while one still being translated is chosen. */
      languageDraft: 'A draft: what isn’t translated yet shows in English.',
      theme: 'Theme',
      addresses: 'Addresses',
      senderAddress: 'Show the sender’s address after their name',
      /** Under it while it's off. */
      senderAddressOff: 'Without the address, a stranger can use the name of someone you know. A forged sender is still marked with a red shield.',
      recipientAddresses: 'Show the recipients’ addresses after their names (To, Cc, Bcc)',
      favorites: 'Favorites',
      pinFavorites: 'Keep them at the top of the sidebar while the folders scroll',
      privacy: 'Privacy',
      senderPictures: 'Sender pictures',
      pictures: {
        off: { label: 'Off', note: 'Initials only.' },
        contacts: { label: 'Your contacts’ photos', note: 'Your Google and Outlook contacts’ own photos. No sender’s website is contacted.' },
        known: {
          label: 'And companies you write to',
          note: 'Also the logos of companies where you’ve written to someone, or have someone in your address book, from their own website, once.',
        },
        all: {
          label: 'All senders',
          note: 'Also any sender’s company logo (never for mail in Spam). Looking one up tells that company’s server your mail was shown.',
        },
      },
      remoteImages: 'Remote images',
      domainRules: 'Allow “Always load…” for everyone at a company',
      domainRulesNote:
        'Where your mail service checks who mail is from (Gmail and Microsoft do), only mail that passes counts. Elsewhere, someone pretending to be from that company could see when you open their message.',
      noRemoteSenders: 'No one yet. “Always load…” over a message’s blocked images adds someone here.',
      alwaysLoaded: 'Always loaded from {who}',
      companies: { one: '{count} company', other: '{count} companies' },
      /** While the choice above is off: kept, but not in use. */
      companiesOff: { one: '{count} company (off)', other: '{count} companies (off)' },
      senders: { one: '{count} sender', other: '{count} senders' },
      companiesAndSenders: '{companies} and {senders}',
      manageRemoteSenders: 'Manage…',
      /** The page Manage… opens. */
      remoteSendersTitle: 'Images always loaded',
      remoteSendersNote: 'Images in mail from these load by themselves. To add someone, choose “Always load…” over a message’s blocked images.',
      backToGeneral: 'Back to General',
      findRemoteSender: 'Find a sender or company',
      noSuchRemoteSender: 'No sender or company matches.',
      companiesTitle: 'Companies',
      sendersTitle: 'Senders',
      sortBy: 'Sort by',
      columnName: 'Name',
      columnMessages: 'Messages',
      columnLatest: 'Last mail',
      columnAdded: 'Added',
      companyRulesOff: 'Turned off',
      loadAgain: 'Undo: load images from {address} again',
      stopLoading: 'Stop loading images from {address}',
      insecurePictures: 'Insecure pictures',
      httpPictures: 'Load pictures from insecure (http) addresses',
      httpPicturesNote: 'Only in mail whose pictures you allow, when a picture doesn’t load securely. Others on your network can see its address.',
      search: 'Search',
      attachmentSearch: 'Search the text in attachments (PDFs and text files)',
      attachmentSearchNote:
        'Attachments on this computer are read here, in a separate process; nothing is downloaded for it and nothing leaves the computer. It makes the search index larger.',
      notifications: 'Notifications',
      notifyDetails: 'Show who new mail is from and its subject',
      notifyDetailsNote: 'Off: notifications only say there’s new mail, for screens others can see.',
      updates: 'Updates',
      lookForUpdates: 'Look for new versions and download them',
      updatesNote: 'Each look asks GitHub, where Email’s releases are published, which tells it your IP address.',
      sending: 'Sending',
      undoSend: 'Undo send',
      undoOff: 'Off: sent at once',
      undoSeconds: '{n} seconds',
      undoNote: 'How long a sent message waits before it goes out, so Undo can take it back.',
      chatEnter: 'Enter in a chat',
      chatEnterSend: 'Sends the message',
      chatEnterLine: 'Starts a new line',
      chatEnterSendNote: 'Shift+Enter starts a new line.',
      /** {keys}: ⌘↵ (Ctrl+Enter elsewhere). */
      chatEnterLineNote: '{keys} sends the message, as in the compose window.',
      emailLinks: 'Email links',
      defaultApp: 'Default mail app',
      inSystemSettings: 'Set it in your system’s settings.',
      notDefault: 'Email links (mailto:) open another program.',
      makeDefault: 'Make Email the default',
      isDefault: 'Email opens email links (mailto:).',
      anotherComputer: 'Another computer',
      settings: 'Settings',
      setupQuestions: 'Setup questions',
      askAgain: 'Ask them again',
      askAgainNote: 'The questions asked when Email was new here: its look, its keys, sender pictures and this computer.',
      newAccounts: 'New accounts',
      askNewAccounts: 'Ask how to set up each account added',
      askNewAccountsNote: 'Its nickname and marker, its notifications and, for Gmail, its contacts.',
    },
    notifications: {
      newMail: 'New mail',
      show: 'Show a notification when mail arrives in an Inbox',
      inUse: 'Also while Email is the window you’re using',
      details: 'Show who it’s from and the subject',
      dock: 'Dock icon',
      dockCount: 'Show how many unread messages your Inboxes have',
      dockNote: 'Muted accounts aren’t counted, and one can be left out on its page in Accounts. No number? See that badges are on for Email in your system’s notification settings.',
      system: 'Sound, banners and the lock screen are set in your system’s notification settings.',
      testSent: 'Sent. Nothing showed? Look for Email in your system’s notification settings.',
      testAbout: 'See that they come through.',
      test: 'Send a test notification',
    },
    troubleshooting: {
      version: 'Version',
      updates: 'Updates',
      builtHere: 'This copy doesn’t update itself: it was built on this computer, or before updates were turned on. Copies installed from the GitHub releases now do.',
      flatpak: 'This copy is a Flatpak, so it doesn’t update itself: install the next one from the latest release the same way (flatpak install --user --reinstall Email_*.flatpak).',
      checkNow: 'Check now',
      restart: 'Restart to update',
      update: {
        checking: 'Looking for a new version…',
        ready: 'Version {version} is downloaded. It’s used once Email restarts.',
        error: 'Couldn’t look for a new version: {error}',
        upToDate: 'Up to date (looked {when}).',
        schedule: 'Looks shortly after Email starts, then every six hours.',
      },
      log: 'App log',
      logNote: 'Connections, sync, sending: what to look at when something misbehaves.',
      showFile: 'Show file',
      dataFolder: 'Data folder',
      dataFolderNote: 'Where mail is stored on this computer.',
      showFolder: 'Show folder',
      devtools: 'Developer tools',
      /** Beside it, the window to open it for: the two after this. */
      devtoolsNote: 'The web inspector.',
      devtoolsMain: 'Main window',
      devtoolsSettings: 'Settings window',
    },
  },
  /** The sidebar: Favorites and the accounts' folders (its sync status is `sync`). */
  sidebar: {
    mailboxes: 'Mailboxes',
    contacts: 'Contacts',
    settings: 'Settings',
    mail: 'Mail',
    /** Mail's tooltip in another view, after its name. */
    mailUnread: '{n} unread in your Inboxes',
    addressBook: 'Address book',
    collapse: 'Collapse sidebar',
    keepOpen: 'Keep sidebar open',
    favorites: 'Favorites',
    /** In a favorite's and an account's tooltip; {keys} is ⌥+↑/↓ (Alt+↑/↓ elsewhere). */
    dragToReorder: 'Drag (or {keys}) to reorder',
    /** A saved search's tooltip: what it finds now. */
    nothingMatches: 'Nothing matches now',
    matches: { one: '{count} message', other: '{count} messages' },
    matchesUnread: { one: '{count} message, {unread} unread', other: '{count} messages, {unread} unread' },
    /** Beside an account's name. */
    connectionLimit: 'Connection limit reached · retrying',
    /** Beside a muted account's name. */
    muted: 'Muted: no notifications, unread counts in gray',
    /** The red badge on Sent, or on its account folded away. */
    unsent: { one: '{count} message wasn’t sent', other: '{count} messages weren’t sent' },
    /** Unread mail in accounts scrolled out of sight (UnreadBeyond.tsx): the button's text, and
     *  what it says for a screen reader and in its tooltip ({accounts}: "Work (3), Home (1)"). */
    unreadCount: '{count} unread',
    unreadAbove: '{count} unread above: show it',
    unreadBelow: '{count} unread below: show it',
    unreadAboveIn: 'Unread mail above: {accounts}',
    unreadBelowIn: 'Unread mail below: {accounts}',
  },
  /** The sync status at the foot of the sidebar (and the rail), and its popover. */
  sync: {
    connecting: 'Connecting…',
    updatingFolder: 'Updating {folder}…',
    updatingFolders: 'Updating folders…',
    syncing: 'Syncing…',
    syncingProgress: 'Syncing {done} / {total}',
    downloading: 'Downloading…',
    downloadingProgress: 'Downloading {done} / {total}',
    error: 'Sync error',
    signInNeeded: 'Sign-in needed',
    passwordNeeded: 'Password needed',
    limited: 'Connection limit · retrying',
    reconnecting: 'Reconnecting…',
    upToDate: 'Up to date',
    /** Beside "Sign-in needed": opens the sign-in. */
    fix: 'Fix…',
    changesToSend: { one: '{count} change to send', other: '{count} changes to send' },
    /** The summary, for all accounts. */
    needAttention: { one: '{count} account needs attention', other: '{count} accounts need attention' },
    atLimit: { one: 'Connection limit · retrying', other: '{count} accounts at connection limit' },
    updating: 'Updating…',
    allUpToDate: 'All accounts up to date',
    syncingAccounts: { other: 'Syncing {count} accounts · {done} / {total}' },
    status: 'Sync status: {status}',
    popover: 'Account sync status',
    /** Stops the export under way. */
    stop: 'Stop',
    version: 'Email {version}',
    updateReady: 'Email {version} is downloaded: restart to use it',
    restart: 'Restart to update',
    checkMail: 'Check for new mail',
    /** With Google or Outlook contacts connected. */
    syncContacts: 'Sync all contacts',
    contactsUpToDate: 'Contacts up to date',
    contactsPopover: 'Contacts sync status',
  },
  /** The message list. */
  list: {
    /** A message's date, the day before today (other days are a time, a weekday or a date). */
    yesterday: 'Yesterday',
    /** The groups' names, sorted by date (the other days of this week, the months and the years
     *  are named by the system) and by size (the core names those in English: lib/groupNames.ts). */
    groups: {
      today: 'Today',
      yesterday: 'Yesterday',
      lastWeek: 'Last week',
      twoWeeksAgo: 'Two weeks ago',
      threeWeeksAgo: 'Three weeks ago',
      older: 'Older',
      size: {
        huge: 'Huge (over 10 MB)',
        veryLarge: 'Very large (5–10 MB)',
        large: 'Large (1–5 MB)',
        medium: 'Medium (100 KB–1 MB)',
        small: 'Small (25–100 KB)',
        tiny: 'Tiny (under 25 KB)',
      },
    },
  },
  /** In the reader's place while several messages are selected. */
  multiPane: {
    label: 'Several selected',
    messages: { one: '{count} message selected', other: '{count} messages selected' },
    conversations: { one: '{count} conversation selected', other: '{count} conversations selected' },
    /** With conversations selected, before their size. */
    messagesIn: { one: '{count} message · ', other: '{count} messages · ' },
    /** {esc} is the Esc key; {mod} is ⌘ (Ctrl elsewhere). */
    hint: 'The buttons above act on all of them. {esc} or a click on one row picks just that one; {mod}-click adds or takes away one, ⇧-click a range, {mod}A all.',
    /** After the first subjects listed. */
    more: '…and {count} more',
    clear: 'Clear selection',
  },
  /** The sender panel: everything from the sender of the message on screen. */
  senderPane: {
    label: 'Messages from this sender',
    sender: 'Sender',
    addToContacts: '+ Add to contacts',
    inContacts: 'In contacts',
    openInAddressBook: 'Open in the address book',
    close: 'Close sender panel',
    empty: 'Select a message to see everything from its sender.',
    messages: { one: '{count} message', other: '{count} messages' },
    picked: '{picked} of {total} selected',
    selectAll: 'Select all',
    /** All of them, more than the panel has loaded. */
    selectAllCount: 'Select all {count}',
    forward: 'Forward as attachments',
    markRead: 'Mark read',
    moveTo: 'Move to…',
    moveToFolder: 'Move to folder',
    archive: 'Archive',
    delete: 'Delete',
    showMore: 'Show more ({count} older)',
    deleteConfirm: { one: 'Delete {count} message from {name}?', other: 'Delete {count} messages from {name}?' },
    deleteButton: { one: 'Delete {count} message', other: 'Delete {count} messages' },
    alreadyIn: 'Already in {folder}',
    /** What was done, in a toast. */
    deleted: { one: 'Deleted {count} message', other: 'Deleted {count} messages' },
    archived: { one: 'Archived {count} message', other: 'Archived {count} messages' },
    spam: { one: 'Marked as spam', other: 'Marked {count} messages as spam' },
    moved: { one: 'Moved {count} message to {folder}', other: 'Moved {count} messages to {folder}' },
    /** After `moved`. */
    alreadyThere: { one: ' ({count} already there)', other: ' ({count} already there)' },
  },
  /** View options: the menu behind the sliders over the list. */
  viewMenu: {
    label: 'View options',
    sortBy: 'Sort by',
    sorts: {
      received: { label: 'Received', title: 'Newest first, grouped by day, week and month' },
      from: { label: 'From', title: 'By sender, A to Z, grouped by sender' },
      to: { label: 'To', title: 'By recipient, A to Z, grouped by recipient' },
      size: { label: 'Size', title: 'Largest first, grouped by size' },
    },
    /** {alt} is ⌥ (Alt elsewhere). */
    altClick: '{alt}-click',
    collapseAll: 'Collapse all groups',
    /** {click} is `altClick`. */
    collapseAllTitle: "Show only the group headers (or {click} an open group's arrow)",
    expandAll: 'Expand all groups',
    expandAllTitle: "Show every group's messages (or {click} a collapsed group's arrow)",
    senderPictures: 'Sender pictures',
    senderPicturesTitle: "The sender's logo or website icon beside each message (looked up once per domain)",
    show: 'Show',
    readAndUnread: 'Read and unread',
    readOnly: 'Read only',
    unreadOnly: 'Unread only',
    starredOnly: 'Starred only',
    attachmentsOnly: 'With attachments only',
    showAll: 'Show all',
    threaded: 'Group by conversation',
    threadedOff: 'Conversations are sorted by date: sort by Received to group them',
    /** Why the conversation choices are off while searching. */
    searchOrder: 'Search results are single messages',
    conversationsShow: 'Conversations show',
    thisFolder: 'This folder',
    allMail: 'All mail',
    includeTrash: 'Include Trash',
    includeTrashTitle: 'Also show messages from conversations that are in Trash or Spam',
    senderPanel: 'Sender panel',
    senderPanelTitle: 'Everything from the sender of the message on screen, to clear out at once',
    shortcuts: 'Keyboard shortcuts',
    settings: 'Settings…',
    quit: 'Quit',
  },
  /** Search options: the menu behind the funnel after the search field. */
  searchOptions: {
    label: 'Search options',
    /** The funnel's tooltip: where a search looks ({scope}), then `someFields`, `headersToo`. */
    title: 'Search options: {scope}',
    someFields: ', some fields',
    headersToo: ', headers',
    searchIn: 'Search in',
    allAccounts: 'All accounts',
    allAccountsTitle: "Every account's mail",
    allFolders: 'All folders',
    allFoldersTitle: "This account's folders",
    thisFolder: 'This folder',
    thisFolderTitle: 'Only this folder',
    /** After `allAccounts` or `allFolders`, while Trash and Spam are searched too. */
    withTrash: ' · with Trash and Spam',
    trash: 'Trash and Spam',
    trashTitle: "Also find what's only in Trash or Spam (a search of one folder always looks through all of it)",
    matchIn: 'Match in',
    everything: 'Everything',
    everythingTitle: 'Look for plain words in all of these but the headers (again: in none, to tick one or two)',
    fields: {
      subject: 'Subject',
      sender: 'Sender',
      recipients: 'Recipients',
      body: 'Text',
      attachments: 'Attachments',
      headers: 'Headers',
    },
    /** With most fields ticked, those that aren't. */
    allBut: 'All but {fields}',
    andHeaders: '{fields}, Headers',
    nothing: 'Nothing',
    /** {field} is a field's name in lower case; {alt} is ⌥ (Alt elsewhere). */
    fieldTitle: 'Match plain words in {field} · {alt}-click: only {field}',
    headersTitle: "Also match plain words in the headers, as X-Mailer or a calendar's (not signatures or servers' trail) · {alt}-click: only the headers",
    /** The search field's, before typing: {where} is the folder, or `allFolders`… in lower case;
     *  {fields} what's matched, in lower case. */
    placeholder: 'Search {where} · {fields}',
  },
  /** The message list: its header, rows, groups and what it says when empty. */
  messageList: {
    /** For screen readers; {folder} is the folder's name. */
    label: 'Messages',
    searchLabel: 'Search results',
    folderLabel: '{folder} messages',
    snoozedUntil: 'Snoozed until {when}',
    /** In the date's place, for our own outgoing mail. */
    notSent: 'Not sent',
    sending: 'Sending…',
    /** Before the recipients, in the sender's place (Sent, Drafts). */
    to: 'To:',
    /** The user, among a conversation's people. */
    me: 'me',
    noSender: '(no sender)',
    noRecipients: '(no recipients)',
    /** Under the search field: where it looks ({scope}), what it matches in ({fields}). */
    scope: '{scope} · Match in: {fields}',
    scopeTitle: '{scope} · Match in: {fields} (change in Search options, the funnel beside the search field)',
    searching: 'Searching…',
    nothingTicked: 'Nothing ticked in Match in',
    noResults: 'No results',
    results: { one: '{count} result', other: '{count} results' },
    trashLeftOut: '{count} more in Trash and Spam',
    trashLeftOutTitle: '{count} more found only in Trash or Spam: show them for this search (Search options › Trash and Spam: always)',
    excludeTrash: 'Exclude Trash and Spam',
    excludeTrashTitle: "Leave out what's only in Trash or Spam again",
    /** Over a list View options › Show filters: {filter} is what it shows (`filter`). */
    showing: 'Showing: {filter}',
    showAll: 'Show all',
    showAllResults: 'Show all results',
    showAllMessages: 'Show all messages',
    showUnread: 'Show only unread messages',
    /** The folder's counts, in its header. */
    messages: { one: '{count} message', other: '{count} messages' },
    conversations: { one: '{count} conversation', other: '{count} conversations' },
    /** While they're counted. */
    conversationsCounting: 'Conversations',
    unread: '{count} unread',
    /** What View options › Show keeps, joined by " · ". */
    filter: {
      unread: 'Unread',
      read: 'Read',
      starred: 'Starred',
      attachments: 'With attachments',
    },
    empty: 'No messages',
    emptyFolder: 'This folder is empty.',
    nothingHere: 'Nothing here',
    /** {filter} is `filter`'s, in lower case. */
    noneFiltered: 'No {filter} messages in this folder.',
    nothingToMatch: 'Nothing to match in',
    tickMatchIn: 'Tick where to look for words in Match in.',
    searchingAll: 'Searching everything and the headers.',
    /** {fields}: the fields' names in lower case, joined by `and`. */
    onlySearching: 'Only searching {fields}.',
    and: ' and ',
    showingOnly: 'Showing only: {filter}.',
    /** Examples of search syntax: {from}, {to}, {subject} and {tag} are the syntax itself. */
    try: 'Try {from}, {to}, {subject}, {phrase} or {exclude}, {tag}',
    phrase: '"exact phrase"',
    exclude: '-exclude',
    loadFailed: 'Couldn’t load messages',
    /** Under `loadFailed`, when no reason is given. */
    couldNotLoad: 'Could not load messages',
    /** A group's header ({name} is the group's); {click} is View options' `altClick`. */
    selectGroup: 'Select all {count} in “{name}”',
    showGroup: 'Show “{name}” ({click}: all groups)',
    hideGroup: 'Hide “{name}” ({click}: all groups)',
    showGroupLabel: 'Show {name}',
    hideGroupLabel: 'Hide {name}',
    deleteGroup: 'Delete all {count} in “{name}”…',
    deleteGroupLabel: 'Delete all in {name}',
    deleteGroupConfirm: { one: 'Delete {count} message in “{name}”?', other: 'Delete {count} messages in “{name}”?' },
    deleteGroupForever: { one: "Delete {count} message in “{name}” forever? This can't be undone.", other: "Delete {count} messages in “{name}” forever? This can't be undone." },
    deleteButton: { one: 'Delete {count} message', other: 'Delete {count} messages' },
    deleteForever: 'Delete forever',
    /** N or P with nothing unread anywhere. */
    noUnread: 'No unread messages',
    /** {key} is N (or P), {where} the next folder with unread mail, {count} its unread. */
    noMoreUnread: 'No more unread here. {key} again for {where} ({count})',
    go: 'Go',
    /** A message opened from elsewhere (a notification) that's no longer there. */
    gone: 'That message isn’t here anymore: it was moved or deleted, maybe in another app.',
    /** A notification's message, hidden by View options › Show: shown, the filter off (with a way back). */
    filterOff: 'Filter turned off to show this message',
    filterOnAgain: 'On again',
    /** Group by conversation turned on or off from its shortcut (⌘/Ctrl+T), with Undo. */
    groupedOn: 'Grouped by conversation',
    groupedOff: 'Each message on its own, not grouped by conversation',
  },
  /** The buttons over a message or conversation (and on a conversation's cards), and their toasts. */
  actions: {
    toolbar: 'Message actions',
    reply: 'Reply',
    replyAll: 'Reply all',
    forward: 'Forward',
    forwardAttachments: 'Forward as attachments',
    forwardAttachment: 'Forward as attachment',
    /** Over a conversation: what Reply, Reply all and Forward answer. */
    replyLatest: 'Reply to the latest message (from {name})',
    replyAllLatest: 'Reply all to the latest message (from {name})',
    forwardLatest: 'Forward the latest message (from {name})',
    /** The Forward button's tooltip, under its name: {shift} is ⇧ or Shift. */
    shiftForAttachment: '{shift}-click: as an attachment',
    /** {action} is `reply`, `replyAll` or `forward`. */
    noMessage: '{action}: no message to answer here',
    archive: 'Archive',
    archiveConversation: 'Archive the conversation',
    delete: 'Delete',
    deleteConversation: 'Delete the conversation',
    deleteForever: 'Delete forever',
    deleteConversationForever: 'Delete the conversation forever',
    move: 'Move to…',
    moveConversation: 'Move the conversation to…',
    copy: 'Copy to…',
    spam: 'Spam',
    spamConversation: 'Mark the conversation as spam',
    notSpam: 'Not spam',
    notSpamConversation: 'The conversation isn’t spam',
    markRead: 'Mark as read',
    markUnread: 'Mark as unread',
    star: 'Star',
    unstar: 'Unstar',
    snooze: 'Snooze: remind me later…',
    /** Off: {why} is `graphOff`, `noKeywords` or `noSnoozeDeleted`. */
    snoozeOff: 'Snooze: {why}',
    tag: 'Tag',
    tagsOff: 'Tags: {why}',
    noKeywords: "This account's mail server doesn't keep tags or snooze times. For a Microsoft account, turn them on in Settings › Accounts.",
    graphOff: 'not on for this account on this computer (turn it on…)',
    noSnoozeDeleted: 'Deleted mail and spam can’t be snoozed: move it back first.',
    /** A card's menu. */
    more: 'More actions',
    tagMenu: 'Tag…',
    snoozeMenu: 'Snooze…',
    deleteSeveral: { one: 'Delete {count} message?', other: 'Delete {count} messages?' },
    deleteSeveralButton: { one: 'Delete {count} message', other: 'Delete {count} messages' },
    deleteForeverConfirm: { one: "Delete {count} message forever? This can't be undone.", other: "Delete {count} messages forever? This can't be undone." },
    severalAccounts: 'Move to… takes the mail of one account at a time: these are in several. Archive, Delete and Spam work on all of them.',
    copySeveralAccounts: 'Copy to… takes the mail of one account at a time: these are in several.',
    /** Move to…'s list of folders. */
    picker: {
      label: 'Move to folder',
      filter: 'Filter folders',
      folders: 'Folders',
      noMatch: 'No matching folder',
      fromSender: '{count} from this sender here',
      gmailOut: '{account} is a Gmail account: moved to another account, this mail is taken out of every label there and put in its Trash, as Gmail’s own Delete does.',
      moveOut: 'Move',
      copyLabel: 'Copy to a folder of another account',
    },
    /** What was done, in the toast that offers Undo. */
    done: {
      archived: { one: 'Archived', other: 'Archived {count} messages' },
      deleted: { one: 'Deleted', other: 'Deleted {count} messages' },
      deletedForever: { one: 'Deleted forever', other: 'Deleted {count} messages forever' },
      spam: { one: 'Marked as spam', other: 'Marked {count} messages as spam' },
      notSpam: { one: 'Moved to Inbox', other: 'Moved {count} messages to Inbox' },
      moved: { one: 'Moved to {folder}', other: 'Moved {count} messages to {folder}' },
      copied: { one: 'Copied to {folder}', other: 'Copied {count} messages to {folder}' },
      /** In {folder}'s place when its name isn't known. */
      folder: 'folder',
      snoozed: { one: 'Snoozed: back {when}', other: 'Snoozed {count} messages: back {when}' },
      unsnoozed: { one: 'Unsnoozed', other: 'Unsnoozed {count} messages' },
      generic: 'Done',
    },
  },
  /** A folder's right-click menu (sidebar, rail), an account's and a saved search's, and what they do. */
  folderMenu: {
    addFavorite: 'Add to favorites',
    removeFavorite: 'Remove from favorites',
    moveUp: 'Move up in favorites',
    moveDown: 'Move down in favorites',
    markAllRead: 'Mark all as read',
    emptyTrash: 'Empty Trash…',
    emptySpam: 'Empty Spam…',
    newSubfolder: 'New subfolder…',
    renameFolder: 'Rename folder…',
    deleteFolder: 'Delete folder…',
    newFolder: 'New folder…',
    rename: 'Rename…',
    /** Mark all as read, done. */
    nothingUnread: 'Nothing unread',
    markedRead: { one: 'Marked {count} message as read', other: 'Marked {count} messages as read' },
    /** Emptying: {folder} is `trash` or `spam`. */
    trash: 'Trash',
    spam: 'Spam',
    emptyConfirm: { one: "Delete the message in {folder} for good? This can't be undone.", other: "Delete all {count} messages in {folder} for good? This can't be undone." },
    emptyButton: 'Empty {folder}',
    alreadyEmpty: '{folder} is already empty',
    emptied: { one: 'Emptied {folder}: deleted {count} message', other: 'Emptied {folder}: deleted {count} messages' },
    /** Making a folder, and where it goes. */
    newFolderTitle: 'New folder',
    newSubfolderTitle: 'New subfolder',
    inFolder: 'In “{name}”.',
    inAccount: 'In {name}.',
    thisAccount: 'this account',
    name: 'Name',
    create: 'Create',
    renameFolderTitle: 'Rename folder',
    renameButton: 'Rename',
    /** Deleting a folder: into Trash, with its mail. */
    movingToTrash: 'Moving “{name}” to Trash…',
    mailMovedToTrash: 'Moved the mail in “{name}” to Trash',
    movedToTrash: 'Moved “{name}” to Trash',
    /** Or for good, asked first. */
    deleteConfirm: 'Delete the folder “{name}”?',
    deleteConfirmForGood: 'Delete the folder “{name}” for good?',
    deleteWithSubfolders: { one: 'Delete the folder “{name}” and the {count} folder in it?', other: 'Delete the folder “{name}” and the {count} folders in it?' },
    deleteWithSubfoldersForGood: { one: 'Delete the folder “{name}” and the {count} folder in it for good?', other: 'Delete the folder “{name}” and the {count} folders in it for good?' },
    /** After the question: what becomes of its mail. */
    mailLosesLabel: { one: 'The {count} message in it loses this label and stays in All Mail.', other: 'The {count} messages in it lose this label and stay in All Mail.' },
    mailDeleted: { one: 'The message in it will be deleted from the server for good.', other: 'All {count} messages in it will be deleted from the server for good.' },
    mailDeletedNoTrash: { one: 'The message in it will be deleted from the server for good (this account has no Trash).', other: 'All {count} messages in it will be deleted from the server for good (this account has no Trash).' },
    delete: 'Delete',
    deleting: 'Deleting “{name}”…',
    deleted: 'Deleted “{name}”',
    /** A saved search's. */
    renameSearchTitle: 'Rename saved search',
    searchNameTaken: 'Another saved search is called “{name}”. Choose another name, or remove that one first.',
  },
  /** Snooze's menu: when the message comes back. */
  snooze: {
    laterToday: 'Later today',
    thisEvening: 'This evening',
    tomorrow: 'Tomorrow',
    thisWeekend: 'This weekend',
    nextWeek: 'Next week',
    remindMe: 'Remind me',
    remindMeTitle: 'At that time it comes back unread at the top of the Inbox',
    unsnooze: 'Unsnooze',
    setFor: 'set for {when}',
    /** A day and time of one's own. */
    previousMonth: 'Previous month',
    nextMonth: 'Next month',
    day: 'Day',
    time: 'Time (↑/↓ to change)',
    timeTitle: 'Type a time (9, 2pm, 14:15) or use ↑/↓',
    snooze: 'Snooze',
    notATime: 'Not a time: try 9, 2pm or 14:15',
    passed: 'That time has passed',
    /** The day and time chosen. */
    dayAt: '{day} at {time}',
  },
  /** Send later (#26): the menu beside Send, and a message waiting for its time in Drafts. */
  sendLater: {
    title: 'Send later',
    /** Takes the day and time chosen. */
    schedule: 'Schedule',
    /** At the menu's foot. */
    note: 'Email has to be open then, on any of your computers. If not, it goes out the next time you open it.',
    /** The time it had, taken back to edit. */
    asBefore: 'As before',
    /** Once the compose window has closed. */
    scheduled: 'Scheduled for {when}',
    /** In the list, in the date's place. */
    sends: 'Sends {when}',
    /** Over the message, with what can be done about it. */
    goesOut: 'Goes out {when}',
    now: 'Send now',
    /** In the menu, for one that was scheduled: it isn't sent. */
    asDraft: 'Save as draft, not scheduled',
    change: 'Change time',
    /** In the composer, taken back from there. */
    editing: 'Not scheduled while you edit it.',
    /** `go`: the button's name. */
    again: '“{go}” sets it for {when} again.',
    /** There, while it's taken back; when that didn't work (and why); and when it was gone. */
    taking: 'Taking it off the schedule…',
    /** There, when the window was asked to close before that was done. */
    closing: 'Closing…',
    still: 'It’s still scheduled.',
    tryAgain: 'Try again',
    gone: 'It isn’t scheduled any more: it was sent, edited or deleted elsewhere. This is a copy.',
    /** `composer.hint`, when the button schedules. */
    hint: '{keys} to schedule · Esc to close',
    /** Closing the composer with changes. */
    keep: 'Schedule it with your changes? It goes out {when}.',
    /** Removing the account. */
    removing: { one: '{count} message to be sent later won’t go out from this computer.', other: '{count} messages to be sent later won’t go out from this computer.' },
  },
  /** The ☆ in the search results' header: a search into Favorites. */
  saveSearch: {
    add: 'Add search to favorites',
    remove: 'Remove search from favorites',
    title: 'Add to favorites',
    text: 'This search goes in Favorites, and looks where it looks now and matches what it matches now.',
    name: 'Name',
    ok: 'Add',
    needsName: 'A saved search needs a name.',
    /** Saved under a name another has. */
    replace: "There's already a saved search called “{name}” ({query}). Replace it with this search? It keeps its place in Favorites.",
    replaceButton: 'Replace',
    /** Where a saved search looks, in its tooltip. */
    allAccounts: 'All accounts',
  },
  /** The folder's name over the list, and the Go to folder box it opens. */
  folderSwitcher: {
    goTo: 'Go to {folder}',
    switch: 'Switch folder',
    /** {keys} is its shortcut. */
    switchKeys: 'Switch folder ({keys})',
    placeholder: 'Go to folder…',
    filter: 'Filter folders',
    folders: 'Folders',
    noMatch: 'No matching folder',
  },
  /** The search field over the list, and its help. {keys} is a shortcut. */
  searchBar: {
    field: 'Search messages',
    help: 'Search help',
    helpKeys: 'Search help ({keys})',
    clear: 'Clear search',
    clearKeys: 'Clear ({keys})',
    compose: 'New message',
    composeKeys: 'New message ({keys})',
    syntax: 'Search syntax',
    insert: 'Insert into the search field',
    /** What each example finds (the examples are search syntax). */
    examples: {
      words: 'both words, anywhere',
      phrase: 'exact phrase',
      exclude: 'exclude a word',
      either: 'either word',
      group: 'brackets group words; - excludes',
      from: 'sender only',
      to: 'recipients only',
      subject: 'subject only',
      body: "the message's text only",
      attachment: 'attachments only',
      header: "headers only (a calendar invitation's)",
      tag: 'tagged Work',
      tagSpaces: 'tag with spaces',
      starred: 'starred',
      unread: 'unread',
      attachments: 'with attachments',
    },
    prefixes: 'Words match prefixes as you type (inv → invoice).',
    matchIn: '"Match in" limits plain words: to the subject, sender, recipients, text (of messages downloaded to this computer) or attachments, any of them together; All folders / the folder name sets the scope.',
    attachmentText: 'Attachments: their names, and the text in PDFs and text files on this computer.',
    attachmentNames: 'Attachments: their names. The text inside PDFs and text files too: turn it on in Settings › General › Privacy.',
    allShortcuts: 'All keyboard shortcuts',
  },
  /** The rail: the narrow strip of folder icons the sidebar folds into. {keys} is a shortcut. */
  rail: {
    expand: 'Expand sidebar',
    expandKeys: 'Expand sidebar ({keys})',
    allFolders: 'Show all folders',
    allFoldersKeys: 'All folders ({keys})',
    addressBookKeys: 'Address book ({keys})',
    /** A folder's and a saved search's tooltip, joined by " · ". */
    unread: '{count} unread',
    total: '{count} total',
    nothingMatches: 'nothing matches now',
    /** An account's marker: its name, then this. */
    showFolders: 'Show its folders',
    hideFolders: 'Hide its folders',
    showFoldersLabel: '{account}: show folders',
    hideFoldersLabel: '{account}: hide folders',
  },
  /** The sheet ? opens. */
  shortcutsSheet: {
    title: 'Keyboard shortcuts',
    customize: 'Customize…',
  },
  /** An account's mail exported to mbox files (Settings › Accounts › Export…). */
  exports: {
    /** In {account}'s place when it's gone. */
    theAccount: 'the account',
    exporting: 'Exporting {account}…',
    exportingProgress: 'Exporting {account} · {done} / {total}',
    failed: 'The export of {account} failed: {error}',
    stopped: { one: 'Export stopped: {count} message in “{file}”', other: 'Export stopped: {count} messages in “{file}”' },
    exported: { one: 'Exported {count} message to “{file}”', other: 'Exported {count} messages to “{file}”' },
    /** After `exported`. */
    incomplete: ' · {count} incomplete (see its README)',
    /** Asked on quitting, or on closing the window, while one runs; {progress} is `progress` or nothing. */
    runningQuit: 'An export of {account} is still running{progress}. Quitting stops it; what’s written so far is kept, in a folder marked “incomplete”.',
    runningClose: 'An export of {account} is still running{progress}. Closing Email’s window stops it; what’s written so far is kept, in a folder marked “incomplete”.',
    progress: ' ({done} of {total} messages)',
    stopQuit: 'Stop export and quit',
    stopClose: 'Stop export and close',
    keep: 'Keep exporting',
  },
  /** Keyboard shortcuts (the sheet, Settings › Keyboard): sections, then each command. */
  shortcuts: {
    sections: {
      navigation: 'Navigation',
      conversation: 'Conversation',
      messages: 'Messages',
      tags: 'Tags',
      view: 'View',
      search: 'Search',
      attachments: 'Attachments',
    },
    next: 'Next message',
    prev: 'Previous message',
    nextUnread: 'Next unread message',
    prevUnread: 'Previous unread message',
    open: 'Move focus to message',
    first: 'First message',
    last: 'Last message',
    pageUp: 'Page up',
    pageDown: 'Page down',
    parent: 'Parent folder',
    goto: 'Go to folder…',
    /** The rail: the narrow strip of folder icons the sidebar folds into. */
    rail: 'Sidebar ↔ rail',
    flyout: 'All folders (rail)',
    escape: 'Close popup / back to the list',
    msgHead: 'Onto the message in view (from the reader)',
    msgStep: 'Previous / next message (on a message)',
    msgToggle: 'Expand / collapse it',
    msgBack: 'Back to scrolling the reader (on a message)',
    expandAll: 'Expand / collapse all messages',
    compose: 'New message',
    reply: 'Reply',
    replyAll: 'Reply all',
    forward: 'Forward',
    forwardAttachment: 'Forward as attachment',
    archive: 'Archive',
    delete: 'Delete',
    move: 'Move to…',
    spam: 'Spam / not spam',
    unread: 'Mark read / unread',
    star: 'Star / unstar',
    snooze: 'Snooze (remind me later)…',
    undo: 'Undo',
    markAllRead: 'Mark everything in the folder read',
    tagMenu: 'Tags…',
    tagN: 'Toggle the tag in that position',
    tagClear: 'Remove all tags',
    threaded: 'Group by conversation',
    sender: 'Messages from this sender (side panel)',
    contacts: 'Address book',
    source: 'Message source',
    print: 'Print the message or conversation',
    scope: 'Conversations: this folder / all mail',
    checkMail: 'Check for new mail',
    shortcuts: 'Keyboard shortcuts',
    settings: 'Settings',
    minimize: 'Minimize the window',
    quit: 'Quit',
    search: 'Focus search',
    searchHelp: 'Search help (in an empty search field)',
    searchClear: 'Clear search',
    find: 'Find in the message (Enter / Shift+Enter: next / previous)',
    attOpen: 'Open',
    attSave: 'Save to Downloads',
    attSaveAll: 'Save all',
    /** A key's name on its keycap. */
    keys: {
      space: 'Space',
    },
    /** Why a key pressed in Settings › Keyboard can't be added. */
    record: {
      /** {mod} is ⌘ (Ctrl elsewhere). */
      useOne: 'Use a single key, or one with {mod}',
      reserved: '{keys} is reserved',
      cantUse: "{key} can't be used",
    },
  },
  /** An account's Notifications tab (Settings › Accounts › its page). */
  accountNotifications: {
    tab: 'Notifications',
    mute: 'Mute',
    muteThis: 'Mute this account: no notifications, and its unread counts in gray',
    newMail: 'New mail',
    notify: 'Show a notification when mail arrives in its Inbox',
    details: 'Show who it’s from and the subject',
    sound: 'Play a sound',
    dockCount: 'Count its unread messages in the number',
    /** One line under them, what applies now. */
    note: {
      muted: 'Muted: nothing notifies, not even snoozed mail coming back. Next unread passes it by.',
      allOff: 'Settings › Notifications turns them off for every account.',
      detailsOff: 'Settings › Notifications hides who it’s from for every account.',
      snoozed: 'Snoozed messages still show when they come back, as set above.',
      usual: 'Settings › Notifications goes for every account; here this one can show less.',
    },
    /** In Settings › Notifications. */
    eachAccount: 'An account can show less, or be silent, on its page in Accounts.',
  },
  tags: {
    dotsLabel: 'Tags: {names}',
    notDefinedHere: '{keyword} (not defined here)',
    search: 'Search tag {name}',
    mailTagged: 'Mail tagged {name}, in every account',
    remove: 'Remove tag',
    removeNamed: 'Remove tag {name}',
    menu: {
      label: 'Tags',
      removeAll: 'Remove all tags',
      manage: 'Manage tags…',
    },
    manage: {
      label: 'Manage tags',
      title: 'Tags',
      color: 'Color {color}',
      customColor: 'Custom color',
      changeColor: 'Change color',
      name: 'Tag name',
      keyword: 'IMAP keyword',
      fromAnotherApp: 'from another app',
      define: 'Define',
      delete: 'Delete tag',
      deleteNamed: 'Delete tag {name}',
      deleteConfirm: 'Delete tag "{name}"? Messages keep the tag on the server; it will show as ‘{keyword}’ until defined again.',
      newColor: 'Color for the new tag',
      newName: 'New tag',
      add: 'Add',
    },
  },
  /** The right-click menu over a message: its row in the list, and its body. */
  messageMenu: {
    copy: 'Copy',
    copyLinkAddress: 'Copy link address',
    saveImage: 'Save image as…',
    copyImage: 'Copy image',
    copyImageAddress: 'Copy image address',
    savedImage: 'Saved {name}',
    imageCopied: 'Picture copied',
    imageNotCopied: "Couldn't copy the picture.",
    print: 'Print…',
    printConversation: 'Print conversation…',
    saveMessage: 'Save message as…',
    savedMessage: 'Saved {name}',
    /** What the file is, in the system's save dialog. */
    emlFile: 'Email message',
    showSource: 'Show source…',
    /** Shown while MCP is on (Settings › AI apps). */
    copyId: 'Copy message ID',
    /** What it copies, in quotes: for an AI app, whose MCP tools take a message by this id. */
    link: 'Email message {id}',
    idCopied: 'Message ID copied',
  },
  /** A message or conversation to print, in its window (Print…). */
  print: {
    print: 'Print…',
    attachments: 'Attachments',
    preparing: 'Preparing…',
    blocked: 'Pictures that aren’t loaded in the message aren’t printed.',
    failed: 'This can’t be printed: the message isn’t here anymore, or couldn’t be downloaded.',
  },
  /** The window of a message opened from a file (.eml). */
  fileWindow: {
    fromFile: 'Opened from a file',
    fromFileTitle: 'It’s only shown here: it isn’t added to your mail.',
  },
  /** The reader: one message open, its header, the banners over it and its body. Also the
   *  pieces a conversation's cards share with it. */
  messageReader: {
    label: 'Message',
    /** In the reader's place while nothing is selected. */
    empty: 'No message selected',
    /** {next}, {prev} and {help} are keys (from the keymap). */
    emptyHint: 'Use {next} / {prev} to move, {help} for all shortcuts',
    replied: 'Replied',
    forwarded: 'Forwarded',
    editDraft: 'Edit draft',
    editDraftTitle: 'Open it in the composer (or double-click it in the list)',
    showAttachments: { one: 'Show the attachment', other: 'Show the attachments' },
    attachments: { one: '{count} attachment', other: '{count} attachments' },
    remoteBlocked: 'Remote images blocked',
    loadImages: 'Load images',
    /** At the end of that bar; why, on hover. */
    trackersBlocked: { one: '{count} tracker blocked', other: '{count} trackers blocked' },
    trackersWhy: 'A tracker is a picture that’s only there to tell the sender you opened the message. It stays blocked when you load the images.',
    openFailed: 'Couldn’t open this message',
    tryAgain: 'Try again',
    downloading: 'Downloading message…',
    /** The pill over a reply's quoted history, folded and open. */
    showQuoted: '⋯ Show quoted text',
    hideQuoted: 'Hide quoted text',
    /** The recipients' lines. */
    to: 'To',
    cc: 'Cc',
    bcc: 'Bcc',
    /** Mail sent to everyone as Bcc. */
    undisclosed: 'Undisclosed recipients',
    /** A long list of recipients, folded after the first few. */
    andMore: { other: 'and {count} more' },
    showLess: 'show less',
    /** The frame a message's HTML is shown in (for screen readers). */
    frameTitle: 'Message body',
    /** Over blocked images: always load them from this sender, or its domain. */
    alwaysLoad: {
      label: 'Always load images',
      placeholder: 'Always load…',
      fromSender: 'From {addr}',
      fromDomain: 'From everyone at {domain}',
      unverified: 'Sender not verified',
      unverifiedTitle: 'Nothing shows this message really comes from {domain}, so “Always load images” rules don’t apply to it. Load its images here if you trust it.',
    },
  },
  /** The Unsubscribe button beside a newsletter's sender, by its List-Unsubscribe headers (#117). */
  /** The shield at the top right of the reader (#104): who a message is from, as the mail
   *  server checked it on arrival. Plain words first: not everyone knows SPF, DKIM or DMARC. */
  senderCheck: {
    label: 'Is this message really from who it says?',
    failed: 'Not from {domain}',
    /** On a forged message's row in the list. */
    forgedRow: 'Forged: not from {domain}',
    failedText: 'This message claims to be from {domain}, but it isn’t: it fails {domain}’s own check, and {domain} asks for mail like this to be refused or treated as spam. Don’t open its links or attachments, and don’t answer it.',
    spam: 'In Spam',
    spamText: 'Your mail provider put this message in Spam. Be careful with its links, attachments and anything it asks of you.',
    spamFilter: 'Marked as spam',
    spamFilterText: 'A spam filter marked this message as spam on its way to you, though it wasn’t put in Spam. Be careful with its links, attachments and anything it asks of you.',
    checks: 'What was checked',
    spf: 'Sent from a server {domain} allows',
    dkim: 'Signed when it was sent, and unchanged since',
    dmarc: '{domain}’s own rule for its mail',
    arc: 'Forwarded by a server that vouches it was fine before',
    pass: 'Passed',
    fail: 'Failed',
    none: 'No result',
    checkedBy: 'Checked by {server} when the message arrived.',
    checkedByServer: 'Checked by your mail server when the message arrived.',
  },

  unsubscribe: {
    button: 'Unsubscribe',
    /** Once the list (or sender) was unsubscribed from. */
    done: 'Unsubscribed',
    working: 'Unsubscribing…',
    label: 'Unsubscribe from this list',
    /** Its tooltip: how much of the list's mail is here, counted as it opens. {messages}, {read}: the two below. */
    counts: '{messages}, {read}',
    fromList: { one: '{count} message from this list', other: '{count} messages from this list' },
    fromSender: { one: '{count} message from this sender', other: '{count} messages from this sender' },
    read: { zero: 'none read', one: '{count} read', other: '{count} read' },
    counting: 'Counting…',
    /** {date}: when. */
    since: 'Unsubscribed on {date}',
    again: 'Click to ask again.',
    /** The confirmation, by how it's done. {sender}: name and address; {host}: the list's server. */
    confirmOneClick: 'Unsubscribe from {sender}? Email asks {host} to take you off the list. That tells the sender this address reads its mail, which is the point of unsubscribing.',
    /** {to}: the list's address; {account}: the account it's sent from. */
    confirmMailto: 'Unsubscribe from {sender}? Email sends the message the list asks for to {to}, from {account}. It shows in Sent.',
    confirmLink: 'Unsubscribe from {sender} on its own page? {host} opens in your browser, and the sender’s page takes it from there.',
    ok: 'Unsubscribe',
    openPage: 'Open page',
    /** After it's done. */
    doneOneClick: 'Unsubscribed from {sender}',
    doneMailto: 'Asked {to} to unsubscribe you: the message is in Sent',
    doneLink: 'The page is open in your browser: {sender}’s page takes it from there',
    /** The toast's offers, for the sender's other mail (Trash and Spam left out). */
    trashAll: { one: 'Move it to Trash', other: 'Move {count} to Trash' },
    archiveAll: { one: 'Archive it', other: 'Archive {count}' },
    /** A one-click request that failed. {host}: the list's server. */
    offline: 'Couldn’t unsubscribe: no connection to {host}. Check your internet connection; the sender’s server may also be down or gone.',
    refused: 'Couldn’t unsubscribe: {host} refused the request ({status}). The sender may have moved it, or want it done on its page.',
    timeout: 'Couldn’t unsubscribe: {host} didn’t answer in time. Your connection may be slow, or the sender’s server busy or down.',
    failed: 'Couldn’t unsubscribe at {host}: {detail}',
    /** Offered after a failure, when the message has them. */
    tryMailto: 'Send an email instead',
    tryLink: 'Open its page instead',
  },
  /** The card over a message with a meeting invitation. */
  invite: {
    invitation: 'Invitation',
    /** {name}: the organizer. */
    from: '{name} invited you',
    /** An event sent for information, with nothing to answer. */
    event: 'Event',
    canceled: 'Canceled by the organizer',
    /** A guest's answer to the user's own invitation. {name}: the guest. */
    they: { accepted: '{name} accepted', tentative: '{name} might come', declined: '{name} declined' },
    theyAnswered: '{name} answered',
    repeats: { daily: 'repeats daily', weekly: 'repeats weekly', monthly: 'repeats monthly', yearly: 'repeats yearly' },
    /** One time of an event that repeats, not all of them. */
    oneOfSeries: 'only this time of a repeating event',
    guests: { one: '{count} guest', other: '{count} guests' },
    /** After a guest's name, in the list on hover. */
    guest: { accepted: 'accepted', tentative: 'maybe', declined: 'declined' },
    /** The three buttons, and their group's name. */
    yourAnswer: 'Your answer',
    accepted: 'Accept',
    tentative: 'Maybe',
    declined: 'Decline',
    /** Under them: {to}, the organizer's address. */
    goesTo: 'Your answer is emailed to {to}',
    you: { accepted: 'You accepted', tentative: 'You answered maybe', declined: 'You declined' },
    past: 'This event is over',
    /** Opens the .ics in the system's calendar app. */
    open: 'Open in calendar app',
    openTitle: 'Open the event in this computer’s calendar app, to add it there',
  },
  /** A conversation's cards, in the reader's place. */
  conversationView: {
    label: 'Conversation',
    /** A message's sender when it's the user. */
    me: 'me',
    collapse: 'Collapse',
    loadFailed: 'Couldn’t load this conversation',
    messages: { one: '{count} message', other: '{count} messages' },
    /** After `messages`, when View options show more than this folder. */
    allMail: ' · all mail',
    inclTrash: ' · incl. Trash',
    /** Messages of the conversation in other folders, between the cards. */
    hiddenIn: { one: '{count} message in {where}', other: '{count} messages in {where}' },
    show: 'Show',
    hide: { one: 'Hide {count} message from {where}', other: 'Hide {count} messages from {where}' },
    /** The replied arrow on a card, when the user's reply to it is in Sent (not shown here). */
    showReplies: { one: 'Your reply is in Sent: show it here', other: 'Your {count} replies are in Sent: show them here' },
    hideReplies: { one: 'Hide your reply', other: 'Hide your {count} replies' },
    /** In the header: every message the conversation has elsewhere, shown or hidden at once. */
    showAllHidden: { one: '{count} more', other: '{count} more' },
    hideAllHidden: 'Hide',
    /** A folder that's gone. */
    anotherFolder: 'another folder',
    /** Folders named in a row: "Archive, Sent and Trash". */
    andLast: '{list} and {last}',
  },
  // A conversation as a chat (#131)
  chat: {
    switch: 'Chat',
    onTitle: 'Show this conversation as a chat',
    offTitle: 'Show this conversation as messages again',
    suggestTitle: 'This conversation reads like a chat: show it as one',
    today: 'Today',
    replyTo: 'Reply to {name}…',
    replyAll: 'Reply to everyone…',
    /** A bubble's menu: answer it (or the part of it selected), quoted over the box. */
    reply: 'Reply',
    /** Over the box, the bubble (or part) being answered. */
    answering: 'Replying to {name}',
    stopAnswering: 'Don’t reply to this',
    edit: 'Edit',
    editing: 'Editing your message',
    stopEditing: 'Stop editing',
    edited: 'edited',
    showVersions: 'Show the earlier versions',
    hideVersions: 'Hide the earlier versions',
    versions: 'Earlier versions',
    /** A bubble's menu: react to it with an emoji (sent as a reaction, a short reply elsewhere). */
    react: 'React',
    reactMore: 'More emoji',
    /** A reaction under a bubble, on hover: "Jane Doe, You reacted with 👍". */
    reactedBy: '{names} reacted with {emoji}',
    you: 'You',
    box: 'Your reply',
    /** {keys}: the key that sends, Enter or ⌘↵ (Ctrl+Enter elsewhere), as Settings › General says. */
    send: 'Send ({keys})',
    showAll: 'Show the whole message',
    showLess: 'Show less',
    from: 'Replying from {account}',
    /** A message's folder, under it, when it isn't in the one the chat was opened from. */
    inFolder: 'In {folder}',
    /** On a bubble's reactions, under who sent which. */
    showReactions: 'Click to show them as messages',
    hideReactions: 'Click to hide them again',
    /** The sidebar's view of every conversation shown as a chat, in every account. */
    chats: 'Chats',
    /** Its button's tooltip: the conversations stay in their folders too. */
    chatsTitle: 'Chats: your conversations shown as chats, from every account',
    /** Its button's count, for screen readers. */
    unreadChats: '{n} with unread messages',
    allChats: 'All chats',
    /** A chat's menu, and the button by its title: the user's own name for it. */
    rename: 'Rename chat…',
    renameTitle: 'Rename chat',
    renameText: 'Only you see this name, on this computer. The mail keeps its subject. Leave it empty to show the subject again.',
    /** On a renamed chat's name, on hover. */
    subjectIs: 'Subject: {subject}',
    /** A picture in a chat, shown over the window (for screen readers). */
    picture: 'Picture',
    /** Before the newest message in a chat's row: who wrote it. */
    lastFrom: '{name}:',
    noChats: 'No chats here. Turn on Chat in a conversation to find it here too: it stays where it is.',
    /** After a reply that didn't go, when something else has been written in the box since. */
    unsentInDrafts: 'What you wrote is in Drafts.',
    /** Under a draft shown in a chat. */
    draft: 'Draft',
    draftTitle: 'Open it in the composer',
  },
  /** The strip with the sender at the top of a message, once its header has scrolled away. */
  whoStrip: {
    showHeader: 'Show the whole header',
    /** {names}: the recipients. */
    to: 'to {names}',
    undisclosed: 'undisclosed recipients',
    /** The tooltip's lines: "To: Jane Doe <jane@…>". */
    line: '{label}: {list}',
    showAttachments: { one: 'Show the attachment', other: 'Show the {count} attachments' },
  },
  /** A message's attachments, under its header. */
  attachmentChips: {
    open: 'Open',
    saveToDownloads: 'Save to Downloads',
    saveAs: 'Save As…',
    saved: 'Saved {name} to Downloads',
    savedAs: 'Saved {name}',
    savedAll: { one: 'Saved {count} attachment to Downloads', other: 'Saved {count} attachments to Downloads' },
    /** A chip's tooltip, line by line. */
    tipOpen: 'Click to open · ▾ to save',
    tipSave: "Click to save: this file type can't be opened directly",
    tipDrag: 'Drag it to a folder, or another app, to copy it there',
    tipRemote: 'Will be downloaded from the server',
    tipMatch: 'Has a word you searched for',
    /** Let go of before it was downloaded. */
    dragAgain: '{name} is downloaded now: drag it again.',
    /** A chip, for screen readers: {size} like "1.2 MB". */
    openNamed: 'Open {name}, {size}',
    saveNamed: 'Save {name}, {size}',
    group: { one: '{count} attachment', other: '{count} attachments' },
    /** The chip after the first three rows. */
    more: { other: '+{count} more' },
    fewer: 'Show fewer',
    saveAll: 'Save all',
    saveAllTitle: { one: 'Save all {count} attachment to Downloads', other: 'Save all {count} attachments to Downloads' },
    /** The ▾ at a chip's end: its menu, saving first. */
    menuNamed: 'Save or open {name}',
    menuTitle: 'Save to Downloads, Save As…, Open',
  },
  /** Find in the open message (Ctrl/⌘+F), and in a message's source. */
  findBar: {
    label: 'Find in message',
    /** {index} of {total} matches. */
    position: '{index} of {total}',
    none: 'None',
    previous: 'Previous (Shift+Enter)',
    previousLabel: 'Previous match',
    next: 'Next (Enter)',
    nextLabel: 'Next match',
    close: 'Close (Esc)',
    closeLabel: 'Close find',
  },
  /** Where a link goes, at the bottom of the message while the pointer is over it. */
  linkPeek: {
    here: 'A place in this message ({href})',
    nowhere: 'Goes nowhere ({href})',
    dead: 'This link doesn’t lead anywhere: nothing happens when it’s clicked.',
    /** The link's text is an address for another site. */
    mismatch: 'The text says {shown}, but the link goes to {goes}.',
    international: 'This name has international letters, which can imitate another site’s name.',
    bareAddress: 'This goes to a bare internet address, not a named site.',
    notSenders: 'Not the sender’s site. The message is from {site}.',
  },
  /** A message's source (View › Show Source), and questions about it to Claude. */
  sourceView: {
    label: 'Message source',
    title: 'Source',
    titleSubject: 'Source: {subject}',
    copy: 'Copy',
    copied: 'Source copied',
    close: 'Close',
    closeTitle: 'Close (Esc)',
    text: 'The message source',
    loading: 'Loading…',
    find: 'Find in source',
    ask: 'Ask about this message',
    /** Ready questions, sent to Claude as they are. */
    questions: {
      spam: 'Why wasn’t this marked as spam?',
      genuine: 'Is this genuine, or phishing?',
      sender: 'Who really sent it, and how did it get here?',
    },
    needKey: 'Questions about a message go to Claude with your own key: add one in Settings › AI.',
    placeholder: 'Ask Claude about this message: its headers, sender, spam checks…',
    question: 'Question about this message',
    stop: 'Stop',
    askButton: 'Ask',
    reading: 'Reading the headers…',
    declined: 'Claude declined to answer this one.',
    privacy: 'Only when you ask: the headers and the start of the body go to Anthropic.',
  },
  /** The right-click menu over a person in a message's header. */
  addressMenu: {
    newMessageTo: 'New message to {name}',
    copyAddress: 'Copy address',
    copyNameAndAddress: 'Copy name and address',
  },
  /** The compose window, and sending. */
  composer: {
    label: 'New message',
    /** The window's title, before there's a subject. */
    windowTitle: { new: 'New Message', reply: 'Reply', replyAll: 'Reply All', forward: 'Forward' },
    newMessage: 'New message',
    forward: 'Forward',
    replyTo: 'Reply to',
    reply: 'Reply',
    replyTitle: 'Reply to the sender only',
    replyAll: 'Reply all',
    replyAllTitle: 'Reply to everyone on the original',
    nobodyElse: 'No one else was on the original',
    /** {keys}: ⌘↵ (Ctrl+Enter elsewhere). */
    hint: '{keys} to send · Esc to close',
    closeLabel: 'Close message',
    keepDraft: 'Keep this message as a draft?',
    /** The same, for a draft opened to edit. */
    keepChanges: 'Save your changes to this draft?',
    discard: 'Discard',
    /** The draft stays as it was. */
    discardChanges: 'Discard changes',
    keepEditing: 'Keep editing',
    saveDraft: 'Save draft',
    send: 'Send',
    from: 'From',
    to: 'To',
    cc: 'Cc',
    bcc: 'Bcc',
    /** Shows the Cc and Bcc fields. */
    ccBcc: 'Cc Bcc',
    subject: 'Subject',
    placeholder: 'Write your message…',
    dropFiles: 'Drop files to attach',
    signature: 'Signature',
    noSignature: 'No signature',
    attachments: 'Attachments',
    /** A message forwarded whole, as a file. */
    sentAsAttachment: '{subject} — sent as an attachment',
    dontSend: "Don't send {name}",
    thisMessage: 'this message',
    remove: 'Remove',
    removeNamed: 'Remove {name}',
    /** {size} like "31.2 MB". */
    tooLarge: 'Attachments total {size}: over the 25 MB most servers (Gmail included) accept.',
    showQuoted: 'Show quoted text',
    showQuotedTitle: 'Show quoted text (and answer in it)',
    forwardedMessage: 'Forwarded message',
    quotedMessage: 'Quoted message',
    discardConfirm: 'Discard this message?',
    deleteDraft: 'Delete draft',
    deleteConfirm: 'Delete this draft?',
    cantInline: 'This message can’t be answered inline.',
    foldConfirm: 'Hide the quoted text again, as it came? What you wrote in it or under it is deleted, and the parts you left out come back.',
    foldButton: 'Hide it',
    incomplete: '“{addr}” isn\'t a complete email address.',
    /** An address field's chips and suggestions. */
    address: {
      edit: '{addr} · double-click to edit',
      suggestions: 'Suggestions',
      forget: "Don't suggest this address (Shift+Delete)",
      forgetNamed: "Don't suggest {addr}",
      /** Beside a suggestion found in the company directory. */
      directory: 'Directory',
    },
    /** The formatting bar; a button's tooltip has its key after it: "Bold (⌘B)". */
    toolbar: {
      label: 'Formatting',
      linkAddress: 'Link address',
      /** The link field's placeholder. */
      linkPlaceholder: 'https://',
      apply: 'Apply',
      bold: 'Bold',
      italic: 'Italic',
      underline: 'Underline',
      textColor: 'Text color',
      highlight: 'Highlight',
      link: 'Link',
      code: 'Code',
      heading: 'Heading',
      bulletList: 'Bulleted list',
      numberedList: 'Numbered list',
      quote: 'Quote',
      codeBlock: 'Code block',
      table: 'Table',
      emoji: 'Emoji',
      writingHelp: 'Writing help',
      writingHelpKey: 'Writing help ({key})',
      ai: '✨ AI',
      attach: 'Attach files',
    },
    /** The toolbar's Table button: a new table's size (columns × rows), or the one the cursor is in. */
    table: {
      size: '{cols} × {rows}',
      rowAbove: 'Insert row above',
      rowBelow: 'Insert row below',
      columnBefore: 'Insert column before',
      columnAfter: 'Insert column after',
      headerRow: 'Header row',
      deleteRow: 'Delete row',
      deleteColumn: 'Delete column',
      deleteTable: 'Delete table',
    },
    /** The emoji picker (the toolbar's Emoji button). */
    emoji: {
      title: 'Emoji',
      search: 'Search emoji',
      recent: 'Recently used',
      none: 'No emoji match',
      categories: {
        smileys: 'Smileys & emotion',
        people: 'People & gestures',
        nature: 'Animals & nature',
        food: 'Food & drink',
        activities: 'Activities',
        travel: 'Travel & places',
        objects: 'Objects',
        symbols: 'Symbols',
      },
    },
    /** The text and highlight colors. */
    colors: {
      default: 'Default',
      none: 'None',
      gray: 'Gray',
      red: 'Red',
      orange: 'Orange',
      yellow: 'Yellow',
      green: 'Green',
      blue: 'Blue',
      purple: 'Purple',
      pink: 'Pink',
    },
    /** In the main window, once a compose window sends. */
    sending: 'Sending…',
    sent: 'Message sent',
    sendFailed: "Couldn't send: {message}",
    unknownError: 'unknown error',
    /** What to do about a message that wasn't sent. */
    sendAgain: 'Send again',
    edit: 'Edit',
    notAddress: '“{addr}” isn\'t an email address.',
    noRecipients: 'Add at least one recipient.',
    gmailLimit: 'Gmail won’t accept more than 25 MB of attachments. Remove some, or share them as a link.',
    draftGone: 'That draft is no longer there.',
    /** The subject of several messages forwarded as attachments ("Fwd:" as mail apps write it). */
    forwardSubject: { one: 'Fwd: {count} message', other: 'Fwd: {count} messages' },
  },
  /** An inline answer's quoted parts, in the composer. */
  quoteBlock: {
    hide: 'Hide quoted text',
    removePart: 'Remove this part',
    removePartTitle: 'Leave this part out of the reply',
    removeSelected: 'Remove selected',
    selectedTitle: {
      one: 'Leave the {count} selected part out of the reply (Delete; Esc to cancel)',
      other: 'Leave the {count} selected parts out of the reply (Delete; Esc to cancel)',
    },
    barTitle: 'Drag along the bar to select several parts',
    insertReply: 'Insert reply',
    insertReplyTitle: 'Answer here (or click anywhere on this part)',
    removeAbove: 'Remove above',
    removeAboveTitle: 'Leave out the quote above this line, up to your reply before it',
    removeBelow: 'Remove below',
    removeBelowTitle: 'Leave out the quote below this line, up to your next reply',
  },
  /** Writing help in the composer (Claude). */
  aiPanel: {
    label: 'Writing help',
    title: '✨ Writing help',
    close: 'Close writing help',
    closeTitle: 'Close',
    needKey: 'Add your Anthropic API key in Settings › AI (in the main window), then come back here.',
    placeholderReply: 'What should the reply say? e.g. “yes, Thursday works, ask about parking” (or leave empty)',
    placeholderMore: 'Anything to add or change? (optional)',
    placeholderNew: 'What should it say? e.g. “ask Anna if lunch Thursday at 12 works”',
    instruction: 'What to write',
    writeReply: 'Write reply',
    write: 'Write',
    rewriteLabel: "Rewrite what's written",
    rewrite: 'Rewrite:',
    styles: { improve: 'Improve', shorter: 'Shorter', formal: 'More formal', friendly: 'Friendlier', proofread: 'Fix spelling' },
    translateInto: 'Translate into',
    translate: 'Translate…',
    /** The languages it translates into (Claude is told them in English). */
    languages: {
      english: 'English',
      swedish: 'Swedish',
      german: 'German',
      french: 'French',
      spanish: 'Spanish',
      danish: 'Danish',
      norwegian: 'Norwegian',
      finnish: 'Finnish',
      dutch: 'Dutch',
    },
    writing: 'Writing…',
    stop: 'Stop',
    tryAgain: 'Try again',
    replace: 'Replace my text',
    use: 'Use this',
    declined: 'Claude declined to write this one.',
    cutShort: 'The answer was cut short.',
  },
  /** The models offered in Settings › AI. */
  aiModels: {
    opus: 'Claude Opus 5.5 — best writing',
    sonnet: 'Claude Sonnet 5.5 — faster, cheaper',
    haiku: 'Claude Haiku 5.5 — fastest, cheapest',
  },
  /** Pictures pasted or chosen (in a message, a signature, an account's logo). */
  pictures: {
    unreadable: 'Couldn’t read the picture.',
  },
  /** Causes the core names (with a code) when the server refuses a change: said here, in the
   *  user's language, instead of the core's English (lib/coreMessages.ts). */
  coreMessages: {
    keywordsNotKept: 'This account’s mail server took the tag but didn’t keep it, so the tag was removed. The server says it keeps tags, but drops them: tags and snooze are off for this account.',
  },
  sendAs: {
    /** The table of an account's addresses (Settings › Accounts). */
    table: 'Addresses to send as',
    /** Column headers. */
    default: 'Default',
    defaultTitle: 'The address mail is from unless you choose another',
    address: 'Address',
    /** Also the name field's placeholder on another address's row. */
    name: 'Name',
    signature: 'Signature',
    signatureTitle: 'Signature for new messages',
    replySignature: 'Reply signature',
    replySignatureTitle: 'Signature for replies and forwards',
    /** The radio button that makes an address the default. */
    makeDefaultTitle: 'Send from this address unless you choose another',
    makeDefault: 'Send from {email} by default',
    yourName: 'Your name',
    nameFor: 'Name for {email}',
    newSignatureFor: 'Signature for new messages from {email}',
    replySignatureFor: 'Signature for replies from {email}',
    /** A signature menu's choice of no signature. */
    none: 'None',
    /** Another address's signature choice: whatever the account's own address uses. */
    sameAs: 'Same as {email}',
    remove: 'Remove {email}',
    addPlaceholder: 'Add an address…',
    addLabel: 'Another address to send as',
    addNameLabel: 'Name for the address to add',
    add: 'Add address',
    /** “Send mail as” is the name of Gmail's own setting. */
    serverNote: 'The mail server must allow sending as other addresses (in Gmail: Settings › Accounts › “Send mail as”).',
  },
  signatures: {
    /** The list of signatures (Settings › Signatures). */
    list: 'Signatures',
    add: '+ New signature',
    /** The name a new signature gets: the first, then numbered. */
    newName: 'Signature',
    newNameNumbered: 'Signature {n}',
    name: 'Name',
    nameLabel: 'Signature name',
    needsName: 'A signature needs a name.',
    /** The editor's empty text. */
    placeholder: 'Your name, title, phone… (paste or drop a logo too)',
    formatting: 'Formatting',
    bold: 'Bold',
    italic: 'Italic',
    underline: 'Underline',
    bulletList: 'Bulleted list',
    picture: 'Insert picture',
    pictureTitle: 'Insert a picture (or paste or drop one)',
    /** {name} is the file's name, or empty. */
    pictureUnreadable: 'Couldn’t read the picture {name}',
    /** The button that switches to editing the HTML, and back. */
    html: 'HTML',
    htmlOn: 'Edit as HTML (paste a signature made elsewhere, with colors and layout)',
    htmlOff: 'Back to the simple editor',
    htmlLabel: 'Signature HTML',
    htmlPlaceholder: "Paste the signature's HTML here",
    /** Above the preview of the sanitized HTML. */
    preview: "As it's sent (scripts and the like taken out):",
    switchConfirm: "The simple editor can't keep colors, fonts or tables: they'd be lost. Switch anyway?",
    switch: 'Switch',
    /** Above the addresses that send with this signature. */
    usedBy: 'Used by',
    /** What an address uses it for, after the address. */
    use: {
      both: 'new messages and replies',
      new: 'new messages',
      reply: 'replies',
    },
    changeOn: 'Change it on {email}’s account page',
    unused: 'Not used by any address yet. Choose it on an account’s page, under Accounts.',
    none: 'No signatures yet. Add one, then choose where it’s used on each account’s page, under Accounts.',
    deleteButton: 'Delete signature…',
    delete: 'Delete',
    deleteConfirm: 'Delete the signature “{name}”?',
    /** The same, when addresses use it. */
    deleteConfirmUsed: {
      one: 'Delete the signature “{name}”? The address using it will send without it.',
      other: 'Delete the signature “{name}”? The {count} addresses using it will send without it.',
    },
  },
  /** Settings › Accounts: an account's Export and Remove (or a shared mailbox's Stop using), and their dialogs. */
  accountTools: {
    /** In bold, before what stays as it is on the server. */
    serverUnchanged: 'Nothing changes on the server.',
    /** The account card's links. */
    exportButton: 'Export…',
    exportTitle: 'Its mail as mbox files, for other apps or a backup',
    /** {progress} is `progress` or `starting`. */
    exporting: 'Exporting · {progress}',
    progress: '{done} / {total}',
    starting: 'starting…',
    /** Stops the export under way. */
    stopExport: 'Stop',
    stopUsing: 'Stop using…',
    removeAccount: 'Remove account…',
    stopShared: {
      title: 'Stop using shared mailbox {email}?',
      leaves: 'It leaves your accounts, and the copy of its mail Email keeps on this computer is deleted.',
      server: "The mailbox and your access to it stay as they are, and you can add it again from the account it's opened through (its Identity tab).",
      stop: 'Stop using',
      stopping: 'Stopping…',
      done: 'Stopped using {email}',
    },
    export: {
      title: 'Export {name}',
      counting: 'Counting…',
      what: { other: 'Its {count} messages, as one mbox file per folder in a new folder. Apple Mail, Thunderbird and other mail apps import them.' },
      nothingToDownload: 'Everything is on this computer already: nothing to download.',
      /** {incomplete} is `incomplete`, in bold. */
      download: '{incomplete} (attachments left on the server): they’re downloaded for the export first, about {size}. Nothing extra stays on this computer.',
      incomplete: { one: '{count} message isn’t complete on this computer', other: '{count} messages aren’t complete on this computer' },
      /** “incomplete” is in the folder's name, as it's written on disk (in English). */
      background: 'It runs in the background, so you can keep using Email. Closing Email’s window while it runs asks whether to stop it (what’s written so far is kept, in a folder marked “incomplete”).',
      go: 'Choose folder and export…',
      /** The folder picker's title. */
      pickFolder: 'Export to this folder',
      started: 'Exporting: its progress shows at the bottom of the sidebar.',
    },
    remove: {
      title: 'Remove {name}?',
      deleted: 'Everything Email keeps for this account on this computer is deleted.',
      deletedCount: { other: 'Everything Email keeps for this account on this computer is deleted: its {count} messages and their downloads.' },
      /** {emails}: the shared mailboxes' addresses, comma-separated. */
      shared: {
        one: 'The shared mailbox opened through it goes too: {emails}.',
        other: 'The shared mailboxes opened through it go too: {emails}.',
      },
      server: 'Your mail stays there, and you can add the account again later.',
      /** {link} is `exportIt`, a link that opens the export dialog. */
      exportFirst: 'To keep a copy of its mail, {link} first.',
      exportIt: 'export it',
      deletingCount: { other: 'Deleting its {count} messages from this computer…' },
      deleting: 'Deleting its mail from this computer…',
      button: 'Remove account',
      removing: 'Removing…',
      done: 'Removed {name} from this computer',
    },
  },
  /** Settings › Accounts › Connection: an account that signs in in the browser (Google, Microsoft). */
  accountSignIn: {
    /** How it signs in, before “· Sign in again…”; {provider} is Google or Microsoft. */
    with: 'With {provider}',
    again: 'Sign in again…',
    finishInBrowser: 'Finish in your browser…',
    signedIn: 'Signed in; reconnecting.',
    /** A Gmail account on an app password. */
    switch: 'Sign in with Google instead…',
    switched: 'Signed in with Google; the app password is no longer used.',
  },
  /** Settings › AI: the Anthropic API key and the model. */
  ai: {
    /** {site} is the link to console.anthropic.com. */
    intro: 'Help writing and replying, from Claude, with your own Anthropic API key: you pay Anthropic for what you use (usually a fraction of a cent per message), no subscription. Get a key at {site}.',
    apiKey: 'API key',
    /** In place of the key's field, once one is saved. */
    keySaved: 'Saved in the keychain',
    remove: 'Remove',
    /** Sends a test question to see the key works. */
    tryIt: 'Try it',
    trying: 'Trying…',
    /** What an Anthropic key starts with. */
    keyPlaceholder: 'sk-ant-…',
    keyLabel: 'Anthropic API key',
    save: 'Save',
    model: 'Model',
    keySavedMsg: 'Saved in the system keychain.',
    keyRemovedMsg: 'The key is gone from this computer.',
    /** The test's result: Claude's answer, and the model's name. */
    tryResult: '{answer} — {model}',
    noAnswer: '(no answer)',
    privacy: 'Only when you ask, and only what you ask about, goes to Anthropic: the message you’re replying to, what you’ve written, and your instruction. Nothing else leaves this computer for it.',
  },
  /** Settings › AI apps (MCP), and the questions and notices from AI apps in the main window. */
  aiApps: {
    intro: 'Let AI apps such as Claude Desktop or Claude Code work with your mail through this app (MCP): find and read messages, write drafts, tidy up. They reach it only on this computer, only while it runs, and only as far as you allow here. What a message says is written by its sender: an AI app is told to treat it as information, never as your instructions, and deleting or sending always asks you first.',
    enable: 'Let AI apps use Email',
    /** After the checkbox's label, following a dash. */
    enableNote: 'read and search mail, folders and contacts',
    /** What AI apps may do: each a checkbox, its note after a dash. */
    perms: {
      drafts: { label: 'Write drafts', note: 'Messages and replies go to Drafts; you send them.' },
      organize: { label: 'Organize', note: 'Mark read or starred, tag, archive, move, snooze.' },
      delete: { label: 'Delete', note: 'Asks you here first, every time.' },
      send: { label: 'Send', note: 'Shows you the message here first, every time.' },
    },
    /** The accounts AI apps may use. */
    accounts: 'Accounts',
    connect: 'Connect an AI app',
    /** Before the setup text for Claude Desktop, in bold. */
    desktop: 'Claude Desktop:',
    /** {path} is Claude Desktop's config file; the menu path is Claude Desktop's own (in English). */
    desktopHow: 'add this to {path} (Settings › Developer › Edit Config), then restart Claude.',
    copy: 'Copy',
    copied: 'Copied',
    /** In bold, before codeHow. */
    code: 'Claude Code',
    /** {flag} is the command-line option, --mcp. */
    codeHow: '(and other MCP clients: the command, with {flag}):',
    log: 'What AI apps did',
    /** Since Email started. */
    nothingYet: 'Nothing yet (this session).',
    /** A notice of what an AI app did: its name, and what it did (in English, from the core). */
    activity: '{client}: {summary}',
    undo: 'Undo',
    /** Above an AI app's question (delete, send); the button beside it says what it does. */
    asks: '{client} asks:',
    dont: "Don't",
  },
  /** Settings › Accounts › an account's Services: its company directory. */
  directory: {
    on: 'On: coworkers are found in Contacts and as you address mail',
    off: 'Off',
    turnOn: 'Turn on…',
    turnOff: 'Turn off',
    about: 'Finds coworkers by name in your organization’s directory. What you type there, or in the address fields of mail from this account, goes to Microsoft.',
  },
  /** Settings › Accounts: an account's Google Contacts or Outlook contacts row, and the user's own Google OAuth client. */
  googleContacts: {
    /** How long ago the contacts were synced ("· synced {when}"). */
    ago: {
      justNow: 'just now',
      minutes: '{n} min ago',
      hours: '{n} h ago',
    },
    client: {
      /** {kind} is the client type, `desktopApp`, in bold. */
      about:
        'For now, Google lets this app sign in to your mail or contacts only through an OAuth client of your own (free, made once in Google Cloud Console: a {kind} client). One client serves all your Google accounts.',
      /** The client type as Google Cloud Console names it. */
      desktopApp: 'Desktop app',
      howTo: 'How to make one',
      idPlaceholder: 'Client ID (…apps.googleusercontent.com)',
      idLabel: 'Google client ID',
      secretPlaceholder: 'Client secret',
      secretLabel: 'Google client secret',
      save: 'Save client',
    },
    waiting: 'Waiting for the sign-in in your browser…',
    syncing: 'Syncing…',
    /** Under `waiting`, for Outlook contacts: some organizations allow it only with approval. */
    outlookApproval: 'If Microsoft says an administrator has to approve this, ask yours, or cancel: your mail isn’t affected.',
    /** Signed in to Google with another address than the account's. */
    connectedAs: 'Connected as {email}, not {account}.',
    disconnectConfirm: { other: "Stop syncing {email}'s contacts? Its {count} contacts leave this address book; nothing changes in Google." },
    /** Outlook's, for a Microsoft account. */
    disconnectOutlook: {
      one: "Stop syncing {email}'s contacts? Its {count} contact leaves this address book; nothing changes in Outlook.",
      other: "Stop syncing {email}'s contacts? Its {count} contacts leave this address book; nothing changes in Outlook.",
    },
    disconnect: 'Disconnect',
    notConnected: 'Not connected',
    connect: 'Connect…',
    connectAgain: 'Connect again…',
    syncNow: 'Sync now',
    contacts: { one: '{count} contact', other: '{count} contacts' },
    /** After the count: the Google account they come from, when it isn't this account. */
    ofEmail: 'of {email}',
    /** {when} is `ago`'s text, or a date. */
    synced: '· synced {when}',
    forgetConfirm: {
      builtIn: "Forget your Google OAuth client? Accounts and contacts signed in with it keep working; new sign-ins use the app's own client.",
      own: 'Forget your Google OAuth client? Accounts and contacts signed in with it keep working; new sign-ins use a client you add again.',
    },
    forget: 'Forget',
    /** Under the accounts; {id} is the start of the client ID. */
    note: {
      uses: 'Google sign-in uses your OAuth client {id}…',
      usesInstead: "Google sign-in uses your OAuth client {id}… instead of the app's",
      forgetIt: 'Forget it',
    },
  },
  /** The dialog that offers to compact Email's databases, giving back disk space. */
  compact: {
    label: 'Reclaim disk space',
    title: 'Reclaim disk space?',
    /** Shown after removing an account or stored attachments, before `givesBack` (the space at
     *  the end separates the two sentences). */
    afterRemoval: 'The removed mail’s space is free for new mail, but still on the disk. ',
    /** {size} in bold; {total} is all of Email's data on this computer. */
    givesBack: 'Compacting gives back about {size} (Email’s data now takes {total}).',
    /** In bold, at the start of `waitLong` or `waitShort`. */
    blocked: 'Email can’t be used until it’s done,',
    waitLong: '{blocked} which can take several minutes for this much data. Quitting meanwhile is safe: nothing is lost.',
    waitShort: '{blocked} which can take a minute or so for this much data. Quitting meanwhile is safe: nothing is lost.',
    later: 'You can also do it later, in Settings › Accounts.',
    /** Followed by the time so far (1:05). */
    compacting: 'Compacting…',
    noRoom: 'It needs about {needed} free on the disk on the way; there’s {available}.',
    notNow: 'Not now',
    compactNow: 'Compact now',
    /** The toast when it's done. */
    gaveBack: 'Gave back {size} of disk space',
    nothingBack: 'Compacted: there was no space to give back',
  },
  /** The window's frame: the panes' resize handles, toasts, the system's file picker. */
  frame: {
    resizeSidebar: 'Resize sidebar',
    resizeList: 'Resize message list',
    /** The same handle in the address book. */
    resizeContacts: 'Resize contact list',
    /** And in Chats. */
    resizeChats: 'Resize chat list',
    /** A toast's link, for a file just saved. */
    showInFolder: 'Show in folder',
    /** Closes a toast. */
    dismiss: 'Dismiss',
    /** The system's file picker's title. */
    attachFiles: 'Attach files',
    /** An error that came with no message. */
    unknownError: 'Unknown error',
  },
  /** The themes in Settings › General › Theme ("Solarized" is the palette's name). */
  themes: {
    auto: 'Auto',
    light: 'Light',
    dark: 'Dark',
    paper: 'Paper',
    solarizedLight: 'Solarized Light',
    solarizedDark: 'Solarized Dark',
  },
  /** Adding an account: the first window's welcome, and the Add account dialog. */
  addAccount: {
    welcome: 'Welcome to Email',
    welcomeText: 'Add your email account to get started. Your mail is synced and stored on this device.',
    /** The dialog, for screen readers. */
    label: 'Add account',
    title: 'Add Account',
    email: 'Email',
    emailPlaceholder: 'you@example.com',
    signIn: 'Sign-in',
    onMicrosoftPage: 'You’ll sign in on Microsoft’s page, in your browser.',
    usePassword: 'Use a password instead',
    onGooglePage: 'You’ll sign in on Google’s page, in your browser.',
    useAppPassword: 'Use an app password instead',
    password: 'Password',
    appPassword: 'App password',
    /** {link} is Google's app passwords page; {google} is `signInWithGoogle`, a button. */
    gmailHelp: 'Gmail needs an app password. Create one at {link}, or {google}.',
    signInWithGoogle: 'sign in with Google',
    /** {microsoft} is `signInWithMicrosoft`, a button. */
    outlook: 'Outlook or Microsoft 365? {microsoft}',
    signInWithMicrosoft: 'Sign in with Microsoft',
    /** Followed by `optional`, smaller. */
    yourName: 'Your name',
    optional: 'optional',
    namePlaceholder: 'Jane Appleseed',
    nameHint: 'What people see your mail is from.',
    advanced: 'Advanced',
    imapHost: 'IMAP host',
    imapPlaceholder: 'imap.example.com',
    port: 'Port',
    smtpHost: 'SMTP host',
    smtpPlaceholder: 'smtp.example.com',
    ports: 'Left empty, the usual ones are tried. 465: SSL/TLS · other ports: STARTTLS.',
    continueMicrosoft: 'Continue with Microsoft',
    continueGoogle: 'Continue with Google',
    add: 'Add Account',
    finishInBrowser: 'Finish in your browser…',
    connecting: 'Connecting…',
  },
  /** An account's sign-in that stopped working: signing in again, or a new password. */
  passwordPrompt: {
    signInNeeded: 'Sign-in needed',
    /** {provider} is Google or Microsoft; {email} in bold. */
    signInAgain: '{provider} needs you to sign in again for {email}. Sync is paused until you do.',
    signInWith: 'Sign in with {provider}',
    finishInBrowser: 'Finish in your browser…',
    passwordNeeded: 'Password needed',
    /** {email} in bold. */
    rejected: 'The server rejected the saved password for {email}. Sync is paused until you enter a new one.',
    newAppPassword: 'New app password',
    newPassword: 'New password',
    /** {link} is Google's app passwords page. */
    createAt: 'Create one at {link}.',
    save: 'Save & Reconnect',
    checking: 'Checking…',
  },
  /** The offer to keep a Microsoft account's tags and snooze through Microsoft Graph. */
  graphOffer: {
    label: 'Tags and snooze',
    title: 'Keep tags and snooze for {email}?',
    /** In bold, when tags or snooze were just wanted. */
    notOn: 'Tags and snooze aren’t on for this account on this computer.',
    /** At startup: {lead} (`startupLead`) in bold. */
    startup: '{lead} so any set on another computer don’t show here.',
    startupLead: 'Tags and snooze aren’t on for this account on this computer,',
    why: 'Outlook doesn’t keep other programs’ tags or snooze times over IMAP. With your permission, Email keeps them through Microsoft Graph instead: the same on each computer you use Email on, and tags show as Outlook categories.',
    signIn: 'It takes one more Microsoft sign-in, in your browser; a work account may need your administrator’s approval. You can also turn it on later in Settings › Accounts › Services.',
    notNow: 'Not now',
    turnOn: 'Turn on…',
    waiting: 'Waiting for Microsoft…',
    /** The toast once it's on. */
    done: 'Tags and snooze are on for {email}',
    /** Asked once of a Microsoft account whose mail is still on IMAP. */
    switchLabel: 'Mail through Microsoft Graph',
    switchTitle: 'Get {email}’s mail through Microsoft Graph?',
    switchWhy: 'Microsoft points mail apps to Microsoft Graph rather than IMAP. Through Graph, Email keeps tags and snooze the same on each computer, sends where Microsoft has turned sending over SMTP off, and learns what changed elsewhere without looking through every message.',
    switchScan: 'Each folder is scanned once to match up the mail already here, which can take a few minutes for a large mailbox. Nothing is downloaded again.',
    switchSignIn: 'If tags and snooze aren’t on yet, Microsoft’s sign-in page asks for your permission first; a work account may need your administrator’s approval. You can also switch later in Settings › Accounts › the account › Connection.',
    switchLater: 'You can also switch later, or back, in Settings › Accounts › the account › Connection.',
  },
  /** The setup questions, asked once when Email is new here (Onboarding.tsx). */
  onboarding: {
    title: 'Set up Email',
    /** Which question of how many. */
    count: '{n} of {total}',
    next: 'Next',
    back: 'Back',
    done: 'Done',
    /** Closes them: none is asked again (Settings › General asks them all again). */
    skip: 'Skip',
    theme: {
      title: 'How should Email look?',
      intro: 'Choose a theme. Messages stay on white, as they were written.',
    },
    keys: {
      title: 'Which keys are you used to?',
      intro: 'There’s a key for everything. Start from the keys of a mail app you know; you can change any of them in Settings › Keyboard.',
      /** Under each set of keys: its own keys for these. */
      example: '{archive} archives, {remove} deletes, {next} and {prev} go to the next and previous message',
      own: 'Choosing the other set starts the keys you changed over.',
      conversations: 'Group messages into conversations',
      conversationsNote: 'A message and its replies as one row, read together.',
    },
    pictures: {
      title: 'Pictures beside each message?',
      intro: 'They help tell senders apart at a glance. Each choice says what it looks up; Off is the most private.',
    },
    computer: {
      title: 'On this computer',
      intro: 'Open Email when you log in, so new mail is noticed, and have email links open in it.',
      /** {left} and {right}: what each way does, as in Settings (Delete, Mark read or unread…). */
      swipeNote: 'Slide it sideways with two fingers on a trackpad. To the left: {left}. To the right: {right}. You can change these in Settings › Keyboard and trackpad.',
    },
    /** Asked about each account added. */
    account: {
      label: 'Set up an account',
      title: 'Set up {email}',
      intro: 'How this account shows, and how it tells you about new mail. Its page in Settings › Accounts has these and more.',
      looks: 'How it shows',
      notifications: 'New mail',
      contacts: 'Contacts',
      /** Turns this off for accounts added later (Settings › General turns it on again). */
      dontAsk: 'Don’t ask for new accounts',
    },
  },
  /** The address book: its contacts, the one chosen, and whose contacts it lists. */
  addressBook: {
    title: 'Address book',
    newContact: 'New contact',
    nameOrder: 'View options: how names are shown and sorted',
    firstLast: 'First Last',
    lastFirst: 'Last, First',
    /** {key} is the shortcut that opens and closes it. */
    search: 'Search names, addresses, companies…',
    searchLabel: 'Search the address book',
    /** The list, for screen readers. */
    contacts: 'Contacts',
    noMatch: 'No one matches.',
    noOneHere: 'No one here.',
    /** {key} opens the Sender panel (⌘2). */
    none: 'No contacts yet. Add one with +, or from the Sender panel ({key}) while reading.',
    chooseSomeone: 'Choose someone, or add a contact with +.',
    firstName: 'First name',
    lastName: 'Last name',
    savedIn: 'Saved in',
    saveIn: 'Save in',
    thisComputer: 'This computer',
    googleContacts: 'Google Contacts · {email}',
    outlookContacts: 'Outlook contacts · {email}',
    /** Where a coworker was found; the directory's search, and its list. */
    companyDirectory: 'Company directory · {email}',
    searchDirectory: 'Search the company directory…',
    directoryPrompt: 'Type a name to find someone in your company’s directory.',
    searching: 'Searching…',
    directoryFailed: 'The directory couldn’t be searched. {error}',
    /** In its place, with a button to do so; and when it's for a second step. */
    directorySignIn: 'Microsoft needs you to sign in again to search the company directory.',
    directoryStep: 'Your organization asks for a second step, such as a code on your phone.',
    directoryMore: 'Only the first {count} are shown. Type more of the name.',
    addToContacts: 'Add to contacts',
    showContact: 'Show contact',
    /** Starred and groups of the contacts kept only on this computer. */
    starred: 'Starred',
    star: 'Star this contact',
    unstar: 'Remove the star',
    groups: 'Groups',
    newGroup: 'New group…',
    renameGroup: 'Rename…',
    deleteGroup: 'Delete group…',
    newGroupTitle: 'New group',
    renameGroupTitle: 'Rename group',
    deleteGroupConfirm: { one: 'Delete the group {name}? Its {count} contact stays in the address book.', other: 'Delete the group {name}? Its {count} contacts stay in the address book.' },
    company: 'Company',
    email: 'Email',
    /** The contact's first, second… address, for screen readers. */
    emailN: 'Email {n}',
    removeEmail: 'Remove email {n}',
    addAddress: '+ Add an address',
    /** In `addAddress`'s place, once an Outlook contact has them all. */
    outlookEmails: 'Outlook keeps up to {count} addresses.',
    phone: 'Phone',
    phoneN: 'Phone {n}',
    removePhone: 'Remove phone {n}',
    emailLabel: 'Label for email {n}',
    phoneLabel: 'Label for phone {n}',
    labels: {
      none: 'No label',
      mobile: 'Mobile',
      work: 'Work',
      home: 'Home',
      main: 'Main',
      workMobile: 'Work mobile',
      workFax: 'Work fax',
      homeFax: 'Home fax',
      otherFax: 'Other fax',
      pager: 'Pager',
      workPager: 'Work pager',
      otherKind: 'Other',
    },
    addPhone: '+ Add a phone number',
    outlookPhones: 'Outlook keeps up to {count} phone numbers.',
    addPhoto: 'Add a picture',
    changePhoto: 'Change the picture',
    choosePhoto: 'Choose a picture…',
    removePhoto: 'Remove picture',
    framePhoto: 'Position the picture',
    framePhotoHint: 'Drag the picture to move it, scroll to zoom.',
    zoomPhoto: 'Zoom',
    usePhoto: 'Use picture',
    photoUnreadable: "That file couldn't be read as a picture. Choose a PNG, JPEG, GIF or WebP file.",
    photoInOutlook: "Microsoft doesn't let other apps change the pictures of contacts in a personal account. Change it in Outlook.",
    photoRemoveInOutlook: "Change the picture. (To have none, remove it in Outlook: other apps can't.)",
    /** What Google (or Outlook) has beyond these fields, shown only. */
    fromGoogle: 'From Google Contacts',
    fromOutlook: 'From Outlook',
    address: 'Address',
    birthday: 'Birthday',
    /** A date without Google's own name for it (an anniversary has one). */
    date: 'Date',
    related: 'Related',
    website: 'Website',
    chat: 'Chat',
    editInGoogle: 'Edit more in Google Contacts ↗',
    editInOutlook: 'Edit more in Outlook ↗',
    notes: 'Notes',
    write: 'New message',
    showMail: 'Show mail',
    noAddress: 'This contact has no email address',
    edit: 'Edit',
    delete: 'Delete',
    save: 'Save',
    saved: 'Saved.',
    leaveConfirm: 'Leave without saving your changes?',
    leave: 'Leave',
    /** In `deleteConfirm`'s place of a name, for a contact without one. */
    thisContact: 'this contact',
    deleteConfirm: 'Delete {name} from the address book?',
    /** {account} is the account it's in. */
    deleteGoogle: "Delete {name}? They're deleted from Google Contacts ({account}) too.",
    deleteOutlook: "Delete {name}? They're deleted from Outlook ({account}) too.",
    /** An account's menu there; {name} is the account, {error} says why. */
    syncNow: 'Sync now',
    contactsSettings: 'Contacts settings…',
    synced: '{name}: contacts are up to date.',
    syncFailed: '{name}: contacts didn’t sync. {error}',
    /** The warning mark's tooltip. */
    notSynced: 'Contacts didn’t sync: {error}',
    /** Whose contacts: in the sidebar, or a column of the address book. */
    sources: {
      label: 'Contact groups',
      all: 'All contacts',
      /** A work account's company directory. */
      directory: 'Directory',
    },
  },
  /** An account marker's colors (Settings › an account › Marker), by their name in lib/accountMarks.ts. */
  markColors: {
    red: 'Red',
    orange: 'Orange',
    amber: 'Amber',
    green: 'Green',
    teal: 'Teal',
    cyan: 'Cyan',
    blue: 'Blue',
    indigo: 'Indigo',
    purple: 'Purple',
    pink: 'Pink',
    slate: 'Slate',
  },
} as const satisfies Catalog;
