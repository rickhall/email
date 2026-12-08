import type { Catalog } from '../lib/i18n';

/** The UI's text in US English, the language the others are translated from (#92). Grouped by
 *  the part of the window it's in; see `lib/i18n.ts` for holes and counts. */
export const en = {
  common: {
    close: 'Close',
    cancel: 'Cancel',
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
    showSource: 'Show source…',
    /** Shown while MCP is on (Settings › AI apps). */
    copyLink: 'Copy message link',
    /** What it copies: for an AI app, whose MCP tools take a message by this id. */
    link: 'Email message {id}',
    linkCopied: 'Message link copied',
  },
} as const satisfies Catalog;
