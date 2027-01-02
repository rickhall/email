// In-memory fake backend so `npm run dev` works in a plain browser.
// Implements the exact command/event surface from api-contract.md.
// Append `?empty` to the URL to start with no accounts (onboarding flow).
// Append `?auth` to simulate the server rejecting the second account's saved password,
// or `?limited` for a connection-limit refusal.

import { joinName, splitName } from './lib/contactNames';
import type {
  ContactDetails,
  Addr,
  SenderCheck,
  Identity,
  Account,
  AddAccountArgs,
  AccountNotifications,
  Attachment,
  Backend,
  CommandMap,
  CommandName,
  EventMap,
  EventName,
  Folder,
  FolderRole,
  MessageDetail,
  MessageSummary,
  ConversationScope,
  ListSort,
  Signature,
  SignatureDefaults,
  Card,
  UpdateStatus,
  ContactGroup,
  GoogleStatus,
  ListFilter,
  TagDef,
  UnsubscribeOffer,
  Invite,
  InviteAnswer,
  Action,
  ActionResult,
  MenuActionId,
  Provider,
  SearchField,
  ThreadSummary,
  SyncPhase,
  SyncStatus,
  SendRequest,
  SettingsChange,
  SettingsSynced,
  SettingsSyncMode,
} from './types';

import { fieldMatches, norm, parseTree, positive, tokenize, type QueryNode, type Term } from './lib/query';
import { sizeRangeLabel } from './lib/listGroups';

const MOCK_DRAFTS = 'mock.drafts';
const MOCK_IMPORTED = 'mock.importedAccounts';
function loadMockDrafts(): Record<number, SendRequest> {
  try {
    return JSON.parse(localStorage.getItem(MOCK_DRAFTS) ?? '{}') as Record<number, SendRequest>;
  } catch {
    return {};
  }
}
function storeMockDrafts(d: Record<number, SendRequest>) {
  try {
    localStorage.setItem(MOCK_DRAFTS, JSON.stringify(d));
  } catch {
    /* storage unavailable */
  }
}

/** Mock send queue: id -> pending timer and the draft to hand back on undo. */
let sendSeq = 0;
/** The server refusing sends (`__failSends`): its message, or null while sends go. */
let failSends: string | null = null;
const outgoing = new Map<number, { draft: unknown; timer: ReturnType<typeof setTimeout>; copy?: () => void; /** it goes, or is refused */ go: () => void }>();

// ---------------------------------------------------------------- utilities

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Email's databases (Settings › Accounts, compacting): their size, and what's free in them. */
let diskBytes = 6_300_000_000;
let diskFree = 41_000_000;

function pick<T>(rnd: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rnd() * arr.length)] as T;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

// ---------------------------------------------------------------- content pools

interface Person {
  name: string;
  addr: string;
}

const PEOPLE: Person[] = [
  { name: 'Sarah Chen', addr: 'sarah.chen@northwind.io' },
  { name: 'Marcus Okafor', addr: 'marcus@okafor.design' },
  { name: 'Priya Raman', addr: 'priya.raman@acme-corp.com' },
  { name: 'Tom Becker', addr: 'tbecker@globex.com' },
  { name: 'Elena Rossi', addr: 'elena.rossi@studio-rossi.it' },
  { name: 'James Whitfield', addr: 'james@whitfield.law' },
  { name: 'Aiko Tanaka', addr: 'aiko.tanaka@kumo.jp' },
  { name: 'Daniel Park', addr: 'dpark@initech.com' },
  { name: 'Hannah Müller', addr: 'hannah.mueller@bergwerk.de' },
  { name: 'Luis Fernández', addr: 'luis@fernandez.dev' },
  { name: 'Jane Doe', addr: 'jane.doe@example.net' },
  { name: 'Olivia Brooks', addr: 'olivia@brooksandco.com' },
  { name: 'Noah Williams', addr: 'noah.w@umbrella.health' },
  { name: 'Fatima Al-Sayed', addr: 'fatima@sayed-partners.ae' },
  { name: 'Ben Carter', addr: 'ben.carter@hey.com' },
  { name: 'Chloé Martin', addr: 'chloe.martin@lune.fr' },
  { name: 'Ravi Patel', addr: 'ravi@patel.consulting' },
  { name: 'Zoe Lindqvist', addr: 'zoe.lindqvist@nordlys.se' },
];

type Kind = 'person' | 'personHtml' | 'brief' | 'promo' | 'receipt' | 'notify';

interface Sender extends Person {
  kind: Kind;
}

const SENDERS: Sender[] = [
  { name: 'The Morning Brief', addr: 'hello@morningbrief.news', kind: 'brief' },
  { name: 'Lumen Goods', addr: 'news@lumengoods.com', kind: 'promo' },
  { name: 'Fieldnotes Weekly', addr: 'editor@fieldnotes.email', kind: 'brief' },
  { name: 'Northwind Air', addr: 'no-reply@northwind-air.com', kind: 'receipt' },
  { name: 'Parcel & Co.', addr: 'orders@parcelco.shop', kind: 'receipt' },
  { name: 'Invoicely Billing', addr: 'invoices@invoicely.io', kind: 'receipt' },
  { name: 'GitHub', addr: 'notifications@github.com', kind: 'notify' },
  { name: 'Linear', addr: 'notifications@linear.app', kind: 'notify' },
  { name: 'Figma', addr: 'no-reply@figma.com', kind: 'notify' },
  { name: 'Atelier Supply', addr: 'hi@ateliersupply.co', kind: 'promo' },
];

const PERSON_SUBJECTS = [
  'Quick question about the Q3 roadmap',
  'Re: Contract draft v4',
  'Dinner on Saturday?',
  'Notes from today’s sync',
  'Re: Re: Invoice #{n}',
  'Updated proposal attached',
  'Can we move our 1:1?',
  'Photos from the weekend',
  'Feedback on the onboarding flow',
  'Re: Hiring plan for next year',
  'Intro: you two should talk',
  'Flight details for Lisbon',
  'Fwd: Office lease renewal',
  'Draft blog post — thoughts?',
  'Re: Budget review',
  'Welcome to the team!',
  'Weekly status — week {n}',
  'Following up on our call',
  'Re: Design review for v2.{n}',
  'Lunch tomorrow?',
];

const PERSON_SNIPPETS = [
  'Hey — I took another pass at the numbers and I think we can make it work if we push the launch by two weeks.',
  'Thanks for sending this over. A few comments inline, mostly small wording changes on section three.',
  'Are you around later today? I’d love fifteen minutes to talk through the open questions before Friday.',
  'Attached is the latest version. The main change is the payment schedule, which now lines up with milestones.',
  'Loved seeing everyone last weekend! Here are the photos I promised — the sunset ones turned out great.',
  'Quick heads up: the client asked for a revised estimate, so I’ve put a placeholder on the calendar for Tuesday.',
  'I’ve been thinking about what you said in the retro, and I think you’re right about simplifying the setup.',
  'Following up on the thread below — did we land on a decision for the vendor? Happy to make the call.',
];

const NOTIFY_SUBJECTS = [
  '[email/core] Fix IMAP IDLE reconnect loop (#{n})',
  '[email/app] Virtualized message list (#{n})',
  'ENG-{n} moved to In Review',
  'John, you were mentioned in “Inbox redesign”',
  'Your weekly digest: {n} new comments',
];

const BRIEF_SUBJECTS = [
  'The Morning Brief: markets, Mars, and a very good dog',
  'Fieldnotes #{n}: the quiet craft of small software',
  'This week: what we learned shipping {n} releases',
  'Your Sunday reading list',
];
const PROMO_SUBJECTS = [
  'The Autumn Collection is here',
  'Last chance: 20% off everything',
  'New arrivals, picked for you',
  'Your cart misses you',
];
const RECEIPT_SUBJECTS = [
  'Your order #{n} has shipped',
  'Booking confirmed — ref {n}',
  'Receipt for your purchase',
];

type AttachmentSpec = Pick<Attachment, 'name' | 'mime' | 'size'>;
const ATTACHMENTS: AttachmentSpec[] = [
  { name: 'Q3-roadmap.pdf', mime: 'application/pdf', size: 482_113 },
  { name: 'IMG_2041.jpg', mime: 'image/jpeg', size: 2_841_002 },
  { name: 'budget-2027.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 61_440 },
  { name: 'contract-v4.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 118_272 },
  { name: 'wireframes.fig', mime: 'application/octet-stream', size: 9_420_800 },
  { name: 'invoice-2291.pdf', mime: 'application/pdf', size: 88_120 },
  { name: 'setup.exe', mime: 'application/x-msdownload', size: 14_680_064 },
];
const LONG_ATTACHMENTS: AttachmentSpec[] = [
  { name: 'Final-Board-Presentation-Q4-2026-revised-with-comments-v7.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 18_350_080 },
  { name: 'Scan_2026-10-14_signed_lease_agreement_all_pages.pdf', mime: 'application/pdf', size: 3_145_728 },
  { name: 'photo_from_the_offsite_dinner_by_the_harbour_lights.jpeg', mime: 'image/jpeg', size: 4_718_592 },
  { name: 'customer-interviews-transcripts-batch-03-anonymised.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 287_744 },
];
const NOT_OPENABLE = /\.(exe|msi|bat|cmd|com|scr|ps1|sh|app|jar|vbs|js)$/i;

// ---------------------------------------------------------------- bodies

const LOGO_SVG =
  'data:image/svg+xml;base64,' +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="32" viewBox="0 0 120 32"><rect rx="8" width="32" height="32" fill="#ff5a36"/><path d="M9 22l7-12 7 12z" fill="#fff"/><text x="40" y="22" font-family="Helvetica,Arial" font-size="16" font-weight="700" fill="#1d1d1f">Parcel</text></svg>',
  );

function briefHtml(subject: string, seed: number): string {
  const img = (w: number, h: number, k: string) =>
    `<img src="https://picsum.photos/seed/${k}${seed}/${w}/${h}" width="${w}" height="${h}" alt="" style="display:block;width:100%;max-width:${w}px;height:auto;border-radius:6px">`;
  const story = (kicker: string, title: string, body: string, k: string) => `
    <tr><td style="padding:24px 32px 0">
      ${img(536, 220, k)}
      <p style="margin:16px 0 4px;font:600 11px/1.4 Helvetica,Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#c2410c">${kicker}</p>
      <h2 style="margin:0 0 8px;font:700 22px/1.25 Georgia,serif;color:#111">${title}</h2>
      <p style="margin:0;font:16px/1.6 Georgia,serif;color:#333">${body} <a href="https://example.com/read" style="color:#c2410c">Read more →</a></p>
    </td></tr>`;
  return `<!doctype html><html><head><style>
    .wrap{background:#f4f1ea;padding:24px 0}
    @media (max-width:620px){ .card{width:100%!important} }
  </style></head><body style="margin:0;background:#f4f1ea">
  <div class="wrap"><table role="presentation" align="center" width="600" class="card" cellpadding="0" cellspacing="0" style="background:#fffdf8;border:1px solid #e7e1d4;border-radius:10px;border-collapse:separate">
    <tr><td style="padding:28px 32px 20px;border-bottom:3px double #e7e1d4">
      <table width="100%" role="presentation"><tr>
        <td style="font:800 26px/1 Georgia,serif;color:#111">${escapeHtml(subject.replace(/^((re|fwd?):\s*)+/i, '').split(':')[0] ?? 'Brief')}</td>
        <td align="right" style="font:12px Helvetica,Arial,sans-serif;color:#8a8170">Issue ${(seed % 400) + 12}</td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:20px 32px 0;font:17px/1.6 Georgia,serif;color:#333">
      Good morning. Here’s what you need to know today, in about four minutes.
    </td></tr>
    ${story('Markets', 'Stocks drift higher as rate fears ease', 'Investors shrugged off a soft jobs report as bond yields fell for a third straight session, lifting tech shares and small caps alike.', 'a')}
    ${story('Science', 'A new map of Mars’ ancient shorelines', 'Researchers stitched together a decade of orbital imagery to trace what may be the edges of an ocean that vanished three billion years ago.', 'b')}
    <tr><td style="padding:28px 32px">
      <table width="100%" role="presentation" cellpadding="0" cellspacing="0" style="background:#fff4e5;border-radius:8px">
        <tr><td style="padding:16px 20px;font:15px/1.5 Helvetica,Arial,sans-serif;color:#5b3a12">
          <strong>Quick hits</strong>
          <ul style="margin:8px 0 0;padding-left:18px">
            <li>The city council approved the new waterfront park.</li>
            <li>A record 41% of commuters now cycle at least once a week.</li>
            <li>The very good dog of the week is named Biscuit.</li>
          </ul>
        </td></tr>
      </table>
    </td></tr>
    <tr><td align="center" style="padding:0 32px 28px">
      <a href="https://example.com/subscribe" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font:600 14px Helvetica,Arial,sans-serif;padding:12px 22px;border-radius:999px">Share the Brief</a>
    </td></tr>
    <tr><td style="padding:16px 32px;border-top:1px solid #eee6d6;font:12px/1.5 Helvetica,Arial,sans-serif;color:#9a917f" align="center">
      You’re receiving this because you subscribed. <a href="https://example.com/unsub" style="color:#9a917f">Unsubscribe</a>
    </td></tr>
  </table></div></body></html>`;
}

function promoHtml(seed: number): string {
  const product = (k: string, name: string, price: string) => `
    <td width="50%" valign="top" style="padding:8px">
      <img src="https://picsum.photos/seed/${k}${seed}/260/300" width="260" alt="${name}" style="display:block;width:100%;height:auto;border-radius:4px;background:#eee">
      <p style="margin:10px 0 2px;font:600 15px Helvetica,Arial,sans-serif;color:#1a1a1a">${name}</p>
      <p style="margin:0;font:14px Helvetica,Arial,sans-serif;color:#6b6b6b">${price}</p>
    </td>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff">
  <tr><td align="center" style="padding:24px 0">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px">
      <tr><td align="center" style="padding:8px 0 24px;font:700 13px Helvetica,Arial,sans-serif;letter-spacing:.3em;color:#1a1a1a">LUMEN GOODS</td></tr>
      <tr><td style="background:#2d3a2e url('https://picsum.photos/seed/hero${seed}/600/320') center/cover;height:320px;border-radius:2px" valign="bottom">
        <div style="padding:28px;font:300 34px/1.15 Georgia,serif;color:#fff">The Autumn<br>Collection<img src="https://news.example.com/open?id=1" width="1" height="1" alt=""></div>
      </td></tr>
      <tr><td style="padding:28px 24px 8px;font:16px/1.6 Helvetica,Arial,sans-serif;color:#333" align="center">
        Wool, waxed canvas and warm light. Pieces made to be used every day and kept for years.
      </td></tr>
      <tr><td align="center" style="padding:12px 0 24px">
        <a href="https://example.com/shop" style="display:inline-block;border:1px solid #1a1a1a;color:#1a1a1a;text-decoration:none;font:600 13px Helvetica,Arial,sans-serif;letter-spacing:.12em;padding:12px 28px">SHOP NOW</a>
      </td></tr>
      <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>${product('p1', 'Merino Crew', '$128')}${product('p2', 'Canvas Tote', '$64')}</tr>
        <tr>${product('p3', 'Ceramic Lamp', '$210')}${product('p4', 'Field Notebook', '$18')}</tr>
      </table></td></tr>
      <tr><td align="center" style="padding:32px 24px;font:12px/1.6 Helvetica,Arial,sans-serif;color:#999">
        Lumen Goods · 12 Harbor St, Portland, ME<br><a href="https://example.com/unsub" style="color:#999">Unsubscribe</a> · <a href="https://example.com/prefs" style="color:#999">Preferences</a>
      </td></tr>
    </table>
  </td></tr></table>`;
}

function receiptHtml(subject: string, seed: number): string {
  const rnd = mulberry32(seed);
  const items = [
    ['Wireless Charging Pad', 1, 39],
    ['USB-C Cable (2m)', 2, 14],
    ['Desk Mat — Charcoal', 1, 29],
  ] as const;
  const rows = items
    .map(
      ([n, q, p]) => `<tr>
        <td style="padding:10px 0;border-bottom:1px solid #eee">${n}</td>
        <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:center;color:#666">${q}</td>
        <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:right">$${(q * p).toFixed(2)}</td></tr>`,
    )
    .join('');
  const subtotal = items.reduce((s, [, q, p]) => s + q * p, 0);
  const tax = Math.round(subtotal * 0.0825 * 100) / 100;
  return `<div style="background:#f6f7f9;padding:32px 12px;font-family:-apple-system,Helvetica,Arial,sans-serif">
  <table role="presentation" align="center" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)">
    <tr><td style="padding:28px 32px 8px"><img src="${LOGO_SVG}" width="120" height="32" alt="Parcel"></td></tr>
    <tr><td style="padding:8px 32px 0"><h1 style="margin:0;font-size:22px;color:#111">${escapeHtml(subject)}</h1>
      <p style="color:#555;font-size:15px;line-height:1.5">Good news — your package is on its way. Estimated delivery: <strong>${['Tuesday', 'Wednesday', 'Thursday'][Math.floor(rnd() * 3)]}</strong>.</p></td></tr>
    <tr><td style="padding:8px 32px">
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#222;border-collapse:collapse">
        <tr><th align="left" style="padding-bottom:8px;color:#888;font-weight:500">Item</th><th style="padding-bottom:8px;color:#888;font-weight:500">Qty</th><th align="right" style="padding-bottom:8px;color:#888;font-weight:500">Price</th></tr>
        ${rows}
        <tr><td colspan="2" style="padding:10px 0;color:#666">Subtotal</td><td style="text-align:right">$${subtotal.toFixed(2)}</td></tr>
        <tr><td colspan="2" style="padding:4px 0;color:#666">Tax</td><td style="text-align:right">$${tax.toFixed(2)}</td></tr>
        <tr><td colspan="2" style="padding:12px 0;font-weight:700;font-size:16px">Total</td><td style="text-align:right;font-weight:700;font-size:16px">$${(subtotal + tax).toFixed(2)}</td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:16px 32px 32px"><a href="https://example.com/track" style="display:block;text-align:center;background:#ff5a36;color:#fff;text-decoration:none;font-weight:600;padding:14px;border-radius:8px">Track package</a></td></tr>
  </table></div>`;
}

function notifyHtml(subject: string, seed: number): string {
  return `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#24292f;max-width:640px;padding:16px">
    <p><strong>@sarah-chen</strong> commented on <a href="https://github.com/example/email/pull/${seed % 900}">${escapeHtml(subject)}</a>:</p>
    <blockquote style="margin:0;padding:0 1em;color:#57606a;border-left:.25em solid #d0d7de">
      Looks good overall! One nit: we should debounce the <code style="background:#f6f8fa;padding:.2em .4em;border-radius:6px;font-size:85%">messages-changed</code> refetch so we don't thrash on large syncs.
    </blockquote>
    <pre style="background:#f6f8fa;border-radius:6px;padding:12px;overflow:auto;font-size:12px"><code>- let page = fetch(offset);
+ let page = cache.get(offset) ?? fetch(offset);</code></pre>
    <p style="color:#57606a;font-size:12px">— Reply to this email directly or <a href="https://github.com/notifications">view it on GitHub</a>.</p>
  </div>`;
}

function personText(p: Person, me: Person, snippet: string, seed: number): string {
  const rnd = mulberry32(seed);
  const first = me.name.split(' ')[0];
  const extra = pick(rnd, [
    'I put the shared doc here: https://docs.example.com/d/1A2b3C4d — feel free to comment directly.',
    'There’s a short recording of the walkthrough at https://video.example.com/w/8f2k if that’s easier.',
    'No rush on this, end of week is totally fine.',
    'Let me know what works and I’ll send an invite.',
  ]);
  const quoted = rnd() < 0.4
    ? `\n\nOn ${new Date(Date.now() - 86400_000 * 3).toDateString()}, ${me.name} <${me.addr}> wrote:\n> Sounds good — can you send over the latest when you have it?\n> Thanks!`
    : '';
  return `Hi ${first},\n\n${snippet}\n\n${extra}\n\nA couple of other things while I have you:\n  • The staging environment is back up.\n  • I moved the review to Thursday at 2pm.\n\nBest,\n${p.name.split(' ')[0]}${quoted}`;
}

function personHtml(p: Person, me: Person, snippet: string): string {
  return `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#222">
  <p>Hi ${escapeHtml(me.name.split(' ')[0] ?? '')},</p>
  <p>${escapeHtml(snippet)}</p>
  <p>Here's the summary table we discussed:</p>
  <table style="border-collapse:collapse;font-size:13px">
    <tr style="background:#f2f4f7"><th style="border:1px solid #d9dde3;padding:6px 10px;text-align:left">Milestone</th><th style="border:1px solid #d9dde3;padding:6px 10px">Owner</th><th style="border:1px solid #d9dde3;padding:6px 10px">Due</th></tr>
    <tr><td style="border:1px solid #d9dde3;padding:6px 10px">Sync engine beta</td><td style="border:1px solid #d9dde3;padding:6px 10px">John</td><td style="border:1px solid #d9dde3;padding:6px 10px">Nov 4</td></tr>
    <tr><td style="border:1px solid #d9dde3;padding:6px 10px">UI polish pass</td><td style="border:1px solid #d9dde3;padding:6px 10px">${escapeHtml(p.name)}</td><td style="border:1px solid #d9dde3;padding:6px 10px">Nov 11</td></tr>
  </table>
  <p>Thanks!<br><b>${escapeHtml(p.name)}</b><br><span style="color:#888">${escapeHtml(p.addr)}</span></p>
</div>`;
}

/** Plain text as the core quotes it (`compose::text_to_html`): lines, and its quoted lines
 *  ("> ") in Gmail's quotes, one a level. */
function textQuoteHtml(text: string, esc: (s: string) => string): string {
  const lines = text.trimEnd().replace(/\r\n/g, '\n').split('\n').map((raw) => {
    const m = /^(?:[ \t]*>)+[ \t]?/.exec(raw);
    return m ? { level: (m[0].match(/>/g) ?? []).length, text: raw.slice(m[0].length) } : { level: 0, text: raw };
  });
  const blank = (l: { level: number; text: string }) => l.level === 0 && !l.text.trim();
  lines.forEach((l, i) => {
    if (!blank(l)) return;
    const above = lines.slice(0, i).reverse().find((x) => !blank(x))?.level ?? 0;
    const below = lines.slice(i + 1).find((x) => !blank(x))?.level ?? 0;
    if (above > 0 && below > 0) l.level = Math.min(above, below);
  });
  const q = '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">';
  let out = '';
  let depth = 0;
  lines.forEach((l, k) => {
    for (; depth < l.level; depth++) out += q;
    for (; depth > l.level; depth--) out += '</blockquote>';
    const indent = l.text.length - l.text.trimStart().length;
    out += '&nbsp;'.repeat(indent) + esc(l.text.slice(indent));
    const next = lines[k + 1];
    if (next && (next.level === l.level || !l.text.trim())) out += '<br>\n';
  });
  return out + '</blockquote>'.repeat(depth);
}

/** A 1×1 picture from the web: taken out, as the core's trackers.rs does (which knows more kinds). */
const TRACKER_RE = /<img\b(?=[^>]*\ssrc="https?:)(?=[^>]*\swidth="1")(?=[^>]*\sheight="1")[^>]*>/gi;

const REMOTE_IMG_RE = /<img\b[^>]*\bsrc=["']https?:[^"']*["'][^>]*>/gi;
const REMOTE_URL_RE = /url\(['"]?https?:[^)'"]*['"]?\)/gi;
function stripRemote(html: string): { html: string; had: boolean } {
  let had = false;
  const out = html
    .replace(REMOTE_IMG_RE, () => {
      had = true;
      return '';
    })
    .replace(REMOTE_URL_RE, () => {
      had = true;
      return 'none';
    });
  return { html: out, had };
}


// ---------------------------------------------------------------- quoted-reply samples

const LONG_HISTORY_HTML = `<p>Hi Elena,</p>
<p>Thanks for pulling this together. Before we lock the plan, can you double-check three things for me?</p>
<ol><li>The Q4 hiring numbers still assume two backend engineers.</li><li>The vendor contract renews on December 1st, not January.</li><li>Marketing gets the launch assets by the 20th.</li></ol>
<p>If all of that holds, I'm happy to sign off on option B.</p>
<blockquote type="cite"><div class="moz-cite-prefix">On 10/14/26 4:02 PM, Elena Rossi wrote:</div>
<p>Here's the first draft of the plan. Option A is cheaper but slower; option B gets us to launch three weeks earlier.</p></blockquote>
<p>Best,<br>John</p>`;

/** `?invites`: messages with a meeting invitation, by what's in it. `day`: days from now. */
interface MockInvite {
  subject: string;
  from: Addr;
  day: number;
  invite: Omit<Invite, 'start' | 'end' | 'answered'>;
}
const JOHN = { name: 'John Doe', addr: 'john.doe@example.com', answer: null, optional: false };
const JANE = { name: 'Jane Doe', addr: 'jane.doe@example.net' };
const INVITES: MockInvite[] = [
  {
    subject: 'Invitation: Roadmap review',
    from: JANE,
    day: 2,
    invite: {
      kind: 'request',
      summary: 'Roadmap review',
      location: 'Room 4, second floor',
      organizer: JANE,
      guests: [JOHN, { name: 'Jim Doe', addr: 'jim.doe@example.net', answer: 'accepted', optional: false }, { name: null, addr: 'ann@example.net', answer: null, optional: true }],
      repeats: 'weekly',
      oneOfSeries: false,
      answerable: true,
    },
  },
  {
    subject: 'Canceled: Budget planning',
    from: JANE,
    day: 3,
    invite: { kind: 'cancel', summary: 'Budget planning', location: null, organizer: JANE, guests: [JOHN], repeats: null, oneOfSeries: false, answerable: false },
  },
  {
    subject: 'Accepted: Team lunch',
    from: JANE,
    day: 4,
    invite: { kind: 'reply', summary: 'Team lunch', location: null, organizer: JOHN, guests: [{ ...JANE, answer: 'accepted', optional: false }], repeats: null, oneOfSeries: false, answerable: false },
  },
  {
    subject: 'Invitation: Garden tour',
    from: JANE,
    day: -5,
    invite: { kind: 'request', summary: 'Garden tour', location: null, organizer: JANE, guests: [JOHN], repeats: null, oneOfSeries: false, answerable: true },
  },
];

/** `?newsletters`: lists with List-Unsubscribe headers (#117), each by its method. Invented
 *  senders on reserved domains. Example Weekly has a signed one-click (and a mailto:), the
 *  Garden Club only a mailto:, Example Deals only its page. */
interface MockList {
  name: string;
  addr: string;
  listId: string | null;
  https: string | null;
  mailto: string | null;
  /** List-Unsubscribe-Post, with a DKIM signature the server checked over both headers */
  oneClick: boolean;
  subjects: string[];
  /** which of them were read */
  read: boolean[];
}
const NEWSLETTERS: MockList[] = [
  {
    name: 'Example Weekly',
    addr: 'news@weekly.example.com',
    listId: 'weekly.example.com',
    https: 'https://weekly.example.com/unsubscribe?u=jd42',
    mailto: 'mailto:leave@weekly.example.com?subject=unsubscribe',
    oneClick: true,
    subjects: ['This week: the quiet return of the bicycle', 'This week: ten small gardens', 'This week: bread, slowly', 'This week: a map of the old harbor'],
    read: [false, true, false, false],
  },
  {
    name: 'Garden Club',
    addr: 'club@garden.example.org',
    listId: 'members.garden.example.org',
    https: null,
    mailto: 'mailto:leave@garden.example.org?subject=Unsubscribe&body=Please%20take%20me%20off%20the%20list.',
    oneClick: false,
    subjects: ['Seed swap on Saturday', 'Your October planting guide'],
    read: [false, true],
  },
  {
    name: 'Example Deals',
    addr: 'deals@shop.example.net',
    listId: null,
    https: 'https://shop.example.net/email-preferences',
    mailto: null,
    oneClick: false,
    subjects: ['20% off rain jackets this week', 'New in: wool socks'],
    read: [false, false],
  },
];

function newsletterHtml(list: MockList, subject: string): string {
  return `<div style="max-width:560px;margin:0 auto;font:15px/1.6 Georgia,serif;color:#222">
<p style="font:600 12px/1.4 Helvetica,Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#2f6f4f">${list.name}</p>
<h2 style="font:700 22px/1.3 Georgia,serif;margin:0 0 12px">${subject}</h2>
<p>Hello John, here’s what’s new this week. Thanks for reading.</p>
<p style="font:12px/1.5 Helvetica,Arial,sans-serif;color:#777;margin-top:28px">You get this because you signed up at ${(list.listId ?? list.addr.split('@')[1]) ?? ''}.</p>
</div>`;
}

interface QuoteSample {
  label: string;
  from: Person;
  html?: string;
  text?: string;
}

/** A picture as the whole message (also in demo mode with `?picture`, for the UI tests). */
const PICTURE_SAMPLE: QuoteSample = {
  // Outlook: a picture as the whole message, sized in inches (wider than the reader)
  label: '(h) picture as the body',
  from: { name: 'Priya Shah', addr: 'priya.shah@initech.example.com' },
  html: `<div><p class="MsoNormal"><img width="1400" height="700" style="width:14.5833in;height:7.2916in" id="Picture_x0020_1" src="data:image/svg+xml;base64,${btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="700" viewBox="0 0 1400 700"><rect width="1400" height="700" fill="#e8eef8"/><circle cx="700" cy="350" r="300" fill="#4f7cc9"/><text x="700" y="380" font-family="Helvetica,Arial" font-size="96" font-weight="700" fill="#fff" text-anchor="middle">2 : 1</text></svg>',
  )}"></p></div>`,
};

const FULL_WIDTH_SAMPLE: QuoteSample = {
  // A notification template (a scanner's "your scan is ready" mail): its style sheet sizes the body to the whole
  // frame, `width: 100% !important`, which with the reader's padding is always wider than it.
  label: '(i) a template sized to the body',
  from: { name: 'Acme Print', addr: 'no-reply@acmeprint.example.com' },
  html: `<style type="text/css">body { width: 100% !important; height: 100%; margin: 0; line-height: 1.4; background-color: #EFF3F7; }</style>
<table class="email-wrapper" width="100%" cellpadding="0" cellspacing="0" style="box-sizing: border-box; width: 100%;" bgcolor="#EFF3F7"><tr><td align="center">
<table width="570" cellpadding="0" cellspacing="0" style="margin: 0 auto; width: 570px;" bgcolor="#ffffff"><tr><td style="padding: 35px;">
<h1 style="font-size: 19px;">Your scan is available</h1><p>Your scan is now available on your folder.</p><p>Happy scanning!</p>
</td></tr></table></td></tr></table>
<div style="width: 100%; padding: 8px 40px; border-top: 1px solid #d0d5dd; font-size: 12px">You are receiving this message because your organization uses Acme Print.</div>`,
};

const SIDEWAYS_SAMPLE: QuoteSample = {
  // A layout for a phone held sideways (`orientation: landscape`), much taller than the other:
  // shown in a frame as tall as its content, it would flip between the two for ever.
  label: '(k) a layout for a phone held sideways',
  from: { name: 'Acme Outfitters', addr: 'orders@acme.example.com' },
  html: `<style>.sideways{display:none}
@media screen and (max-width: 3000px) and (orientation: landscape){.sideways{display:block !important;height:1600px}.upright{display:none !important}}</style>
<div class="upright"><h1 style="font-size: 19px;">Your order is on its way</h1><p>It should arrive on Thursday.</p></div>
<div class="sideways"><h1 style="font-size: 19px;">Your order is on its way (sideways)</h1><p>It should arrive on Thursday.</p></div>`,
};

const WINDOW_TALL_SAMPLE: QuoteSample = {
  // A template whose table is as tall as the window (`height: 100vh`), with a line under it: in a
  // frame as tall as its content, both would grow for ever.
  label: '(l) a template as tall as the window',
  from: { name: 'Acme Library', addr: 'no-reply@acme-library.example.com' },
  html: `<style>.page { background-color: #ffffff; height: 100vh; }</style>
<table class="page" align="center" style="border-collapse: collapse; width: 100%; height: 100vh;"><tr><td style="vertical-align: top; text-align: center;">
<h1 style="font-size: 19px;">Your books are due</h1><p>Return them by Friday, or renew them once more.</p>
</td></tr></table>
<p class="under" style="font-size: 12px; text-align: center;">Acme Library, 1 Example Street</p>`,
};

const PAGE_TALL_SAMPLE: QuoteSample = {
  // A template whose page is as tall as the window by percentages, with a margin around it: the
  // same, for ever.
  label: '(m) a page sized to 100%',
  from: { name: 'Acme Tickets', addr: 'no-reply@acme-tickets.example.com' },
  html: `<style>html, body { height: 100%; } body { margin: 20px; }</style>
<div style="height: 100%"><h1 style="font-size: 19px;">Your tickets are here</h1><p>Show them at the door.</p></div>
<p class="under" style="font-size: 12px;">Acme Tickets, 1 Example Street</p>`,
};

const FIXED_WIDTH_SAMPLE: QuoteSample = {
  // A newsletter laid out at a fixed width, wider than a narrow reader or a phone.
  label: '(n) a page of a fixed width',
  from: { name: 'Acme Homes', addr: 'news@acme-homes.example.com' },
  html: `<style>body { margin: 0; padding: 0; }</style>
<table class="fixed" width="700" cellpadding="0" cellspacing="0" style="width: 700px; min-width: 700px;" bgcolor="#f7f5ef"><tr><td style="padding: 32px;">
<h1 style="font-size: 24px;">Welcome home</h1><p>Three houses near you are open this Saturday.</p></td></tr></table>`,
};

const QUOTE_SAMPLES: QuoteSample[] = [
  {
    label: '(a) Thunderbird top-post',
    from: { name: 'Elena Rossi', addr: 'elena.rossi@studio-rossi.it' },
    html: `<p>Hi John,</p><p>All three check out — hiring stays at two, renewal is Dec 1, assets by the 20th. Option B it is. I'll update the doc tonight.</p><p>Cheers,<br>Elena</p>
<div class="moz-cite-prefix">On 10/16/26 9:14 AM, John Doe wrote:<br></div>
<blockquote type="cite">${LONG_HISTORY_HTML}</blockquote>`,
  },
  {
    label: '(b) inline reply',
    from: { name: 'Tom Becker', addr: 'tbecker@globex.com' },
    html: `<div class="moz-cite-prefix">On 10/16/26 9:14 AM, John Doe wrote:</div>
<blockquote type="cite">The Q4 hiring numbers still assume two backend engineers.</blockquote>
<p>Yes — still two. Finance confirmed this morning.</p>
<blockquote type="cite">The vendor contract renews on December 1st, not January.</blockquote>
<p>Correct, Dec 1. I've set a reminder for the 15th to renegotiate.</p>
<blockquote type="cite">Marketing gets the launch assets by the 20th.</blockquote>
<p>That one is at risk; I'll know by Friday.</p><p>Tom</p>`,
  },
  {
    label: '(c) bottom-posted reply',
    from: { name: 'Hannah Müller', addr: 'hannah.mueller@bergwerk.de' },
    html: `<div class="moz-cite-prefix">Am 16.10.26 um 09:14 schrieb John Doe:</div>
<blockquote type="cite"><p>Can you send me the final numbers for the Berlin office? I need them for the board deck on Monday, ideally with the headcount split by team and the projected costs for next year.</p><p>Thanks!<br>John</p></blockquote>
<p>Hi John, here they are: 42 people (18 eng, 9 sales, 15 ops), projected cost €3.1M for 2027. Full sheet attached tomorrow.</p><p>Viele Grüße,<br>Hannah</p>`,
  },
  {
    label: '(d) Gmail top-post',
    from: { name: 'Ben Carter', addr: 'ben.carter@hey.com' },
    html: `<div dir="ltr">Works for me — Thursday at 2pm, I'll book the room.<div><br></div><div>Ben</div></div><br>
<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Fri, Oct 16, 2026 at 3:02 PM John Doe &lt;john.doe@example.com&gt; wrote:<br></div>
<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Hey Ben,<div><br></div><div>Can we move the design review to later in the week? Tuesday is packed with the launch prep and I'd rather give it proper attention. Thursday afternoon or Friday morning both work for me.</div><div><br></div><div>John</div></div><br>
<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Thu, Oct 15, 2026 at 11:20 AM Ben Carter &lt;ben.carter@hey.com&gt; wrote:<br></div>
<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Design review is set for Tuesday 10am. Agenda to follow.</div></blockquote></div></blockquote></div>`,
  },
  {
    label: '(e) Outlook history',
    from: { name: 'James Whitfield', addr: 'james@whitfield.law' },
    html: `<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt">Approved. Please proceed with the filing.<br><br>James</div>
<div id="appendonsend"></div>
<hr style="display:inline-block;width:98%" tabindex="-1">
<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt"><b>From:</b> John Doe &lt;john.doe@example.com&gt;<br><b>Sent:</b> Friday, October 16, 2026 9:30 AM<br><b>To:</b> James Whitfield &lt;james@whitfield.law&gt;<br><b>Subject:</b> Filing</font><div>&nbsp;</div></div>
<div>Hi James, the paperwork is ready. Can you approve so we can file before the deadline next Wednesday? All three signatures are in.<br><br>John</div>`,
  },
  {
    label: '(f) plain top-post',
    from: { name: 'Ravi Patel', addr: 'ravi@patel.consulting' },
    text: `Hi John,

Sounds good — I'll send the revised estimate by Monday. See https://docs.example.com/est for the working copy.

Ravi

-- 
Ravi Patel · Patel Consulting

On Thu, Oct 15, 2026 at 4:20 PM John Doe <john.doe@example.com> wrote:
> Hi Ravi,
>
> The client asked for a revised estimate that includes the migration work.
> Can you take a pass at it this week?
>
> > Ravi wrote earlier:
> > The original estimate covered phases one and two only.
>
> Thanks,
> John
`,
  },
  {
    label: '(g) plain inline',
    from: { name: 'Zoe Lindqvist', addr: 'zoe.lindqvist@nordlys.se' },
    text: `On Thu, Oct 15, 2026 at 4:20 PM John Doe <john.doe@example.com> wrote:
> Are we still on for the offsite on the 28th?

Yes, confirmed with the venue yesterday.

> And can you share the agenda draft?

Here: https://docs.example.com/offsite-agenda

> > Last time we ran out of time for the retro.

Agreed — I gave it a full hour this time.

Zoe
`,
  },
  PICTURE_SAMPLE,
  FULL_WIDTH_SAMPLE,
  SIDEWAYS_SAMPLE,
  WINDOW_TALL_SAMPLE,
  PAGE_TALL_SAMPLE,
  FIXED_WIDTH_SAMPLE,
  {
    // A reply on top, the quote, and the sender's signature block under the quote (#20).
    label: '(j) Gmail top-post, signature under the quote',
    from: { name: 'Jane Doe', addr: 'jane.doe@example.com' },
    html: `<div dir="ltr">+1, tested the release candidate on Linux.</div><br>
<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Tue, Dec 8, 2026 at 4:47 PM Jim Doe &lt;jim.doe@example.net&gt; wrote:<br></div>
<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Please vote on releasing Example Widgets 2.0.<div><br></div><div>The vote is open for at least 72 hours.</div><div><br></div><div>[ ] +1 Release it<br>[ ] -1 Don't, because…</div><div><br></div><div>Jim</div></div></blockquote></div>
<br clear="all"><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">Jane Doe | Example Corp | www.example.com</div>`,
  },
  {
    // The same in plain text, as a mailing list carries it: a "-- " signature under the quote,
    // the attribution broken in two inside the address.
    label: '(k) plain top-post, signature under the quote',
    from: { name: 'Jim Doe', addr: 'jim.doe@example.net' },
    text: `+1

Jim

On Tue, Dec 8, 2026 at 4:47 PM Jane Doe via dev <
dev@lists.example.org> wrote:

> Please vote on releasing Example Widgets 2.0.
>
> The vote is open for at least 72 hours.
>
> Jane


-- 
Jim Doe | jim.doe@example.net
`,
  },
];

// ---------------------------------------------------------------- backend state

interface Meta {
  kind: Kind;
  seed: number;
  accountId: number;
  attachments: Attachment[];
  cc: boolean;
  threadId: number;
}

interface FolderSpec {
  path: string[];
  role: FolderRole;
  count: number;
  selectable?: boolean;
  name?: string;
}

const GMAIL_FOLDERS: FolderSpec[] = [
  { path: ['INBOX'], role: 'inbox', count: 20_000, name: 'Inbox' },
  { path: ['[Gmail]'], role: null, count: 0, selectable: false },
  { path: ['[Gmail]', 'Starred'], role: 'flagged', count: 86, name: 'Starred' },
  { path: ['[Gmail]', 'Important'], role: 'important', count: 1_400 },
  { path: ['[Gmail]', 'Sent Mail'], role: 'sent', count: 2_400, name: 'Sent' },
  { path: ['[Gmail]', 'Drafts'], role: 'drafts', count: 7 },
  { path: ['[Gmail]', 'All Mail'], role: 'all', count: 6_000 },
  { path: ['[Gmail]', 'Spam'], role: 'junk', count: 143 },
  { path: ['[Gmail]', 'Trash'], role: 'trash', count: 312 },
  { path: ['Newsletters'], role: null, count: 900 },
  { path: ['Personal'], role: null, count: 50 },
  { path: ['Personal', 'Family'], role: null, count: 70 },
  { path: ['Personal', 'Travel'], role: null, count: 44 },
  { path: ['Receipts'], role: null, count: 380 },
  { path: ['Work'], role: null, count: 240 },
  { path: ['Work', 'Clients'], role: null, count: 120 },
  { path: ['Work', 'Clients', 'Acme'], role: null, count: 64 },
  { path: ['Work', 'Clients', 'Globex'], role: null, count: 38 },
  { path: ['Work', 'Invoices'], role: null, count: 90 },
];

const IMAP_FOLDERS: FolderSpec[] = [
  { path: ['INBOX'], role: 'inbox', count: 1_800, name: 'Inbox' },
  { path: ['Sent'], role: 'sent', count: 300 },
  { path: ['Drafts'], role: 'drafts', count: 2 },
  { path: ['Archive'], role: 'archive', count: 4_000 },
  { path: ['Junk'], role: 'junk', count: 20 },
  { path: ['Trash'], role: 'trash', count: 40 },
  { path: ['Projects'], role: null, count: 0, selectable: false },
  { path: ['Projects', 'Atlas'], role: null, count: 120 },
  { path: ['Projects', 'Borealis'], role: null, count: 75 },
  { path: ['Lists'], role: null, count: 0, selectable: false },
  { path: ['Lists', 'rust-users'], role: null, count: 600 },
  // Subfolders of special folders (Outlook and most servers allow them): shown under them.
  { path: ['Archive', '2024'], role: null, count: 300 },
  { path: ['Archive', '2025'], role: null, count: 150 },
  { path: ['INBOX', 'Follow-up'], role: null, count: 25 },
];

const SMALL_FOLDERS: FolderSpec[] = [
  { path: ['INBOX'], role: 'inbox', count: 400, name: 'Inbox' },
  { path: ['Sent'], role: 'sent', count: 60 },
  { path: ['Drafts'], role: 'drafts', count: 0 },
  { path: ['Archive'], role: 'archive', count: 200 },
  { path: ['Junk'], role: 'junk', count: 4 },
  { path: ['Trash'], role: 'trash', count: 9 },
];

export function createMockBackend(): Backend {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const emit = <K extends EventName>(event: K, payload: EventMap[K]) => {
    if (event === 'messages-changed') searchCache = null;
    const set = listeners.get(event);
    if (!set) return;
    setTimeout(() => set.forEach((cb) => cb(payload)), 0);
  };
  // macOS tells the app when fingers lift from a trackpad; the tests say so with this.
  window.addEventListener('mock-scroll-lift', () => emit('scroll-lift', null));

  const accounts: Account[] = [];
  let chatListReads = 0;
  const aiCancelled = new Set<number>();
  const mcpAnswers = new Map<number, (allow: boolean) => void>();
  const googleLoad = (): GoogleStatus => {
    try {
      return JSON.parse(localStorage.getItem('mock.google') ?? 'null') ?? { clientId: null, builtIn: false, links: [] };
    } catch {
      return { clientId: null, builtIn: false, links: [] };
    }
  };
  /** Pictures chosen here for contacts (null: taken away), by card. */
  const cardPhotos = (): Record<number, string | null> => JSON.parse(localStorage.getItem('mock.cardPhotos') ?? '{}');
  const noDetails: ContactDetails = { photo: null, title: '', department: '', nicknames: [], addresses: [], birthday: null, events: [], websites: [], relations: [], chat: [], link: null };
  /** The groups of contacts kept only here. */
  const localGroups = (): ContactGroup[] => JSON.parse(localStorage.getItem('mock.localGroups') ?? '[]');
  /** The accounts whose company directory is searched. */
  const directoryOn = (): number[] => JSON.parse(localStorage.getItem('mock.directory') ?? '[]');
  /** What Google or Outlook has for a contact. */
  async function googleDetails(cardId: number): Promise<ContactDetails | null> {
    await sleep(10);
    const c = cardsLoad().find((x) => x.id === cardId);
    if (!c || c.google == null) return null;
    if (googleLoad().links.some((l) => l.accountId === c.google && l.kind === 'outlook')) {
      const link = 'https://outlook.office.com/people/';
      if (c.name !== 'Mary Major') return { ...noDetails, title: localStorage.getItem('mock.contactTitle') ?? '', link };
      return {
        ...noDetails,
        photo: contactPhoto(c),
        title: 'Purchasing',
        department: 'Operations',
        addresses: [{ value: '4 Sample Rd\nPortland, ME 04101\nUSA', label: 'Business' }],
        birthday: { year: 1980, month: 3, day: 9 },
        link,
      };
    }
    if (c.name !== 'Olivia Hart') return { ...noDetails, link: `https://contacts.google.com/person/c${cardId}` };
    // A made-up photo, and the rest of what Google might have.
    return {
      ...noDetails,
      photo: contactPhoto(c),
      title: 'Head of Design',
      department: 'Studio',
      nicknames: ['Liv'],
      addresses: [{ value: '12 Harbor St\nPortland, ME 04101\nUSA', label: 'Work' }],
      birthday: { year: null, month: 5, day: 14 },
      events: [[{ year: 2019, month: 9, day: 7 }, 'Anniversary']],
      websites: [{ value: 'https://fabrikam.example/olivia', label: 'Work' }],
      relations: [{ value: 'Sam Hart', label: 'Spouse' }],
      chat: [{ value: 'olivia.hart', label: 'Skype' }],
      link: `https://contacts.google.com/person/c${cardId}`,
    };
  }
  /** The made-up photo Google has of one contact (Olivia Hart), and Outlook of another: a coloured circle. */
  const contactPhoto = (c: Card): string | null =>
    c.google != null && (c.name === 'Olivia Hart' || c.name === 'Mary Major')
      ? 'data:image/svg+xml;base64,' +
        btoa('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#c2410c"/><circle cx="48" cy="38" r="18" fill="#fde7d9"/><rect x="20" y="62" width="56" height="40" rx="28" fill="#fde7d9"/></svg>')
      : null;
  const cardsLoad = (): Card[] => {
    try {
      return JSON.parse(localStorage.getItem('mock.cards') ?? '[]') as Card[];
    } catch {
      return [];
    }
  };
  // In localStorage, like drafts: compose popups (other pages) see what Settings saved.
  type SigStore = { signatures: Signature[]; defaults: SignatureDefaults[]; seq: number };
  const sigLoad = (): SigStore => {
    try {
      return JSON.parse(localStorage.getItem('mock.signatures') ?? '') as SigStore;
    } catch {
      return { signatures: [], defaults: [], seq: 0 };
    }
  };
  const sigSave = (st: SigStore) => localStorage.setItem('mock.signatures', JSON.stringify(st));
  const folders = new Map<number, Folder>();
  const folderMsgs = new Map<number, MessageSummary[]>();
  const byId = new Map<number, MessageSummary>();
  const remoteAllowed = new Set<number>();
  /** Outgoing servers set for accounts (Settings › Accounts › Connection, or when added). */
  const smtpOf = new Map<number, { host: string; port: number }>();
  /** The sender's domain, as the core gives it: none for mail services anyone is at. */
  const senderDomainOf = (addr: string): string | null => {
    const d = addr.split('@')[1]?.toLowerCase() ?? '';
    if (!d.includes('.') || /^(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|hey)\.com$/.test(d)) return null;
    return d.split('.').slice(-2).join('.');
  };
  /** Senders whose (pretend) domain check failed and asks for their mail to be refused (#104):
   *  `mock.failedSenders` in localStorage (a JSON list of addresses). */
  const forged = (addr: string): boolean => {
    try {
      return (JSON.parse(localStorage.getItem('mock.failedSenders') ?? '[]') as string[]).includes(addr.toLowerCase());
    } catch {
      return false;
    }
  };
  /** Senders a (pretend) spam filter marked in the headers but let through (#104):
   *  `mock.spamFlagged` in localStorage (a JSON list of addresses). */
  const spamFlagged = (addr: string): boolean => {
    try {
      return (JSON.parse(localStorage.getItem('mock.spamFlagged') ?? '[]') as string[]).includes(addr.toLowerCase());
    } catch {
      return false;
    }
  };
  /** The (pretend) server's checks on a message as it arrived, as the core's `sender_check`:
   *  only for a forged one (a pass proves the address, not the sender). */
  const senderCheckOf = (m: MessageSummary, own: boolean): SenderCheck | null => {
    if (own || !forged(m.fromAddr)) return null;
    const domain = m.fromAddr.split('@')[1]?.toLowerCase().split('.').slice(-2).join('.') ?? '';
    return { state: 'failed', domain, spf: 'fail', dkim: 'none', dmarc: 'fail', arc: null, checkedBy: 'mx.example.net' };
  };
  /** Senders the (pretend) server couldn't vouch for, as the core's `from_believed`: for tests,
   *  `mock.unverifiedSenders` in localStorage (a JSON list of addresses). */
  const unverified = (addr: string): boolean => {
    try {
      return (JSON.parse(localStorage.getItem('mock.unverifiedSenders') ?? '[]') as string[]).includes(addr.toLowerCase());
    } catch {
      return false;
    }
  };
  /** The message each one replies to, as the core reads In-Reply-To: a message sent here as a
   *  reply, and for tests `mock.repliesTo` in localStorage (a JSON object, id to id). */
  const repliesTo = new Map<number, number>();
  /** Copies in Sent of messages the server refused to send: message id → its queued message. */
  const failedSends = new Map<number, number>();
  /** Why each wasn't sent, by queue id. */
  const failReasons = new Map<number, string>();
  const repliedTo = (id: number): number | undefined => {
    if (repliesTo.has(id)) return repliesTo.get(id);
    try {
      return (JSON.parse(localStorage.getItem('mock.repliesTo') ?? '{}') as Record<string, number>)[id];
    } catch {
      return undefined;
    }
  };
  /** Images always load from this address: it, or "@" its domain (or a parent of it). */
  const remoteFromSender = (addr: string): boolean => {
    const a = addr.toLowerCase();
    if (remoteSenders.has(a)) return true;
    const host = a.split('@')[1] ?? '';
    return domainRules && [...remoteSenders.keys()].some((r) => r.startsWith('@') && (host === r.slice(1) || host.endsWith(`.${r.slice(1)}`)));
  };
  /** Settings › General › Privacy: "Always load…" can cover everyone at a domain */
  let domainRules = false;
  /** Settings › General › Privacy: pictures that only load over plain http */
  let httpPictures = true;
  let attachmentSearch = false;
  // Other addresses to send as: kept like the signatures, so every window sees the same.
  const idLoad = (): Identity[] => {
    try {
      return JSON.parse(localStorage.getItem('mock.identities') ?? '[]') as Identity[];
    } catch {
      return [];
    }
  };
  const idSave = (l: Identity[]) => localStorage.setItem('mock.identities', JSON.stringify(l));
  /** "Always from this sender": lowercase addresses */
  const remoteSenders = new Map<string, number>();
  const SENDER_NAMES: Record<string, string> = {
    'news@books.example': 'The Corner Bookshop',
    'orders@shop.example': 'Shop Orders',
    'jane.doe@example.org': 'Jane Doe',
    'tickets@theater.example': 'City Theater',
    'hello@coffee.example': 'Harbor Coffee',
    'updates@school.example': 'Elm Street School',
    'team@library.example': 'Town Library',
    'digest@recipes.example': 'Weeknight Recipes',
    'offers@hotel.example': 'Lakeside Hotel',
    'photos@family.example': 'Family Photos',
    'club@runners.example': 'Sunday Runners',
    'care@clinic.example': 'Green Clinic',
    'weekly@science.example': 'Science Weekly',
    'info@townhall.example': 'Town Hall',
  };
  /** The logos kept for some of them. */
  const SENDER_LOGOS: Record<string, [string, string]> = {
    'airline.example': ['#0b5cad', '✈'],
    'bakery.example': ['#b4632d', 'B'],
    'cinema.example': ['#8e1f3b', '★'],
    'museum.example': ['#2b2b2b', 'M'],
    'coffee.example': ['#5b3a29', 'H'],
    'books.example': ['#1f6f5c', '§'],
  };
  // `?imagesenders`: a long list of them (Settings › General › Remote images).
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('imagesenders')) {
    const SAMPLE: string[] = [];
    for (const d of ['airline.example', 'bakery.example', 'bank.example', 'cinema.example', 'gardens.example', 'museum.example']) SAMPLE.push(`@${d}`);
    SAMPLE.push(...Object.keys(SENDER_NAMES));
    SAMPLE.forEach((a, i) => remoteSenders.set(a, Math.floor(Date.now() / 1000) - ((i * 7) % 20) * 5 * 86400 - 3600));
  }
  /** resolves a pending mock browser sign-in as cancelled */
  let signInCancel: (() => void) | null = null;
  /** accounts downloading whole messages (Settings › Accounts › Offline) */
  const keepAttachments = new Set<number>();
  /** Each account's Notifications tab, for those changed. */
  const accountNotifications = new Map<number, AccountNotifications>();
  /** Muted accounts (#110), in localStorage: Settings is a page of its own. */
  const mutedAccounts = (): number[] => JSON.parse(localStorage.getItem('mock.mutedAccounts') ?? '[]');
  /** per account, messages still stored without their attachments (unset: all of them) */
  const attachmentsMissing = new Map<number, number>();
  const attachmentTimers = new Map<number, ReturnType<typeof setInterval>>();
  /** message id -> quoted-reply sample used as its body */
  const quoteSampleFor = new Map<number, QuoteSample>();
  // `?settingsmail`: settings mailed to yourself (#94): one from John (importable), one from Jane
  // (refused: not his own message).
  const settingsSamples = { mine: -1, theirs: -1 };
  const SETTINGS_UI: Record<string, unknown> = { 'ui.theme': 'dark', 'ui.keyPreset': 'thunderbird' };
  /** message id -> the list it came from (`?newsletters`, #117) */
  const listOf = new Map<number, MockList>();
  /** message id -> its invitation (`?invites`), and the answers sent to them, oldest first */
  const inviteOf = new Map<number, MockInvite>();
  const inviteAnswers: { message: number; qid: number; answer: InviteAnswer }[] = [];
  /** "account id:list key" -> when it was unsubscribed from (Unix seconds) */
  const unsubscribedLists = new Map<string, number>();
  /** Last search result set; any messages-changed invalidates it. */
  let searchCache: { key: string; results: MessageSummary[] } | null = null;
  /** threadId -> every message of the conversation (any folder) */
  const threads = new Map<number, MessageSummary[]>();
  const meta = new Map<number, Meta>();
  const downloaded = new Set<number>();
  const pendingDownloads = new Set<number>();
  /** Chat edits (#149) whose body isn't stored yet: what each edits, known (as the core knows
   *  it, from the body's `Chat-Edit`) once it is. */
  const editsOnceStored = new Map<number, number>();
  const statuses = new Map<number, SyncStatus>();

  let nextFolderId = 1;
  /** Changes waiting to be sent (set by the UI tests; the demo's actions go at once). */
  let pendingActions: { accountId: number; commands: number }[] = [];
  let nextMsgId = 1;
  let nextAccountId = 1;

  function makeMessage(
    folder: Folder,
    me: Person,
    rnd: () => number,
    date: number,
    index: number,
    forceUnread = false,
  ): MessageSummary {
    const id = nextMsgId++;
    const isSent = folder.role === 'sent' || folder.role === 'drafts';
    const r = rnd();
    let kind: Kind;
    let from: Person;
    if (isSent) {
      kind = rnd() < 0.85 ? 'person' : 'personHtml';
      from = me;
    } else if (r < 0.55) {
      kind = rnd() < 0.75 ? 'person' : 'personHtml';
      from = pick(rnd, PEOPLE);
    } else {
      const s = pick(rnd, SENDERS);
      kind = s.kind;
      from = s;
    }
    const n = Math.floor(rnd() * 9000) + 100;
    const tmpl =
      kind === 'person' || kind === 'personHtml'
        ? pick(rnd, PERSON_SUBJECTS)
        : kind === 'brief'
          ? pick(rnd, BRIEF_SUBJECTS)
          : kind === 'promo'
            ? pick(rnd, PROMO_SUBJECTS)
            : kind === 'receipt'
              ? pick(rnd, RECEIPT_SUBJECTS)
              : pick(rnd, NOTIFY_SUBJECTS);
    const subject = tmpl.replace('{n}', String(n));
    const snippet =
      kind === 'person' || kind === 'personHtml'
        ? pick(rnd, PERSON_SNIPPETS)
        : kind === 'brief'
          ? 'Good morning. Here’s what you need to know today, in about four minutes. Markets, science, and quick hits.'
          : kind === 'promo'
            ? 'Wool, waxed canvas and warm light. Pieces made to be used every day and kept for years.'
            : kind === 'receipt'
              ? 'Good news — your package is on its way. Track your delivery and view your receipt.'
              : '@sarah-chen commented: Looks good overall! One nit: we should debounce the refetch.';
    const hasAttachments = (kind === 'person' || kind === 'personHtml') && rnd() < 0.12;
    const unread = forceUnread || (folder.role !== 'sent' && (index < 40 ? rnd() < 0.5 : rnd() < 0.03));
    const flagged = folder.role === 'flagged' || rnd() < 0.02;
    const m: MessageSummary = {
      id,
      folderId: folder.id,
      subject,
      fromName: from.name,
      fromAddr: from.addr,
      date,
      snippet: rnd() < 0.97 ? snippet : null,
      unread,
      flagged,
      hasAttachments,
      hasBody: false,
      // A sprinkling of Thunderbird tags ($label1–5) and one custom keyword.
      tags: rnd() < 0.08 ? [pick(rnd, ['$label1', '$label2', '$label3', '$label4', '$label5'])].concat(rnd() < 0.2 ? ['projectx'] : []) : [],
      // Some read person-to-person mail was replied to, a little forwarded.
      answered: !unread && (kind === 'person' || kind === 'personHtml') && rnd() < 0.35,
      forwarded: !unread && rnd() < 0.05,
      sending: false,
      sendFailed: false,
      draftId: null,
      // Ours went to someone (picked without rnd(): the rest of the data stays as it was).
      to: [isSent ? PEOPLE[id % PEOPLE.length]! : me].map((p) => ({ name: p.name, addr: p.addr })),
    };
    const attachments: Attachment[] = [];
    if (hasAttachments) {
      // Mostly 1–3; some long lists (8–11) with long names to exercise truncation.
      const many = rnd() < 0.15;
      const k = many ? 8 + Math.floor(rnd() * 4) : 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < k; i++) {
        let spec = many && i % 2 === 0 ? pick(rnd, LONG_ATTACHMENTS) : pick(rnd, ATTACHMENTS);
        // Distinct names within one message (pools are small; suffix repeats).
        if (attachments.some((x) => x.name === spec.name)) spec = { ...spec, name: spec.name.replace(/(\.[^.]+)$/, `-${i + 1}$1`) };
        attachments.push({ ...spec, index: i, downloaded: rnd() < 0.5, openable: !NOT_OPENABLE.test(spec.name) });
      }
    }
    meta.set(id, { kind, seed: Math.floor(rnd() * 1e9), accountId: folder.accountId, attachments, cc: rnd() < 0.3, threadId: id });
    // Size: the text (no rnd(): the rest of the data stays as it was) plus the attachments.
    m.size = 1500 + ((id * 2654435761) % 90_000) + attachments.reduce((n, a) => n + Math.round(a.size * 1.37), 0);
    // Most bodies are already local; ~25% must be "downloaded" on demand.
    if (rnd() < 0.75) {
      downloaded.add(id);
      m.hasBody = true;
    }
    byId.set(id, m);
    return m;
  }

  /** Gmail keeps these names for itself at the top of an account, as the core says (`folder_rules::gmail_reserved`). */
  function gmailReserved(accountId: number, name: string) {
    const n = name.trim();
    const reserved = ['inbox', 'sent', 'sent mail', 'drafts', 'draft', 'spam', 'trash', 'bin', 'starred', 'important', 'chats', 'chat', 'all mail', 'snoozed', 'scheduled', 'outbox'];
    if (accounts.find((a) => a.id === accountId)?.provider === 'gmail' && reserved.includes(n.toLowerCase())) {
      throw new Error(`Gmail keeps the name “${n}” for its own use, so a label can't have it (Gmail would show it as “[Imap]/${n}”). Choose another name, such as “My ${n}”.`);
    }
  }

  function createAccount(email: string, displayName: string, provider: Provider, specs: FolderSpec[]): Account {
    const acc: Account = {
      id: nextAccountId++,
      email,
      displayName,
      provider,
      auth: provider === 'outlook' ? 'microsoft' : 'password',
      // Exchange doesn't keep keywords of our own (no tags or snooze there).
      keywords: provider !== 'outlook',
      markLetter: null,
      nickname: null,
      markColor: null,
      graph: false,
      mailGraph: false,
      sharedOf: null,
      muted: false,
    };
    accounts.push(acc);
    const me: Person = { name: displayName, addr: email };
    const rnd = mulberry32(acc.id * 7919);
    const now = Math.floor(Date.now() / 1000);
    for (const spec of specs) {
      const f: Folder = {
        id: nextFolderId++,
        accountId: acc.id,
        path: spec.path,
        displayName: spec.name ?? spec.path[spec.path.length - 1] ?? '',
        role: spec.role,
        selectable: spec.selectable ?? true,
        total: 0,
        unread: 0,
        syncedCount: 0,
        unsent: 0,
        scheduled: 0,
      };
      folders.set(f.id, f);
      const list: MessageSummary[] = [];
      let t = now - Math.floor(rnd() * 600);
      // Spread dates so we get today / yesterday / this week / older / previous years.
      const avgGap = spec.count > 5000 ? 5400 : spec.count > 500 ? 14_000 : 60_000;
      for (let i = 0; i < spec.count; i++) {
        list.push(makeMessage(f, me, rnd, t, i));
        t -= Math.floor(60 + rnd() * rnd() * avgGap * 3);
      }
      folderMsgs.set(f.id, list);
      recount(f);
    }
    threadify(acc.id, me, rnd);
    return acc;
  }

  const baseSubject = (s: string) => s.replace(/^((re|fwd?|aw):\s*)+/i, '');
  const threadOf = (m: MessageSummary) => meta.get(m.id)?.threadId ?? m.id;
  function addToThread(tid: number, m: MessageSummary) {
    const md = meta.get(m.id);
    if (md) md.threadId = tid;
    const list = threads.get(tid);
    if (list) list.push(m);
    else threads.set(tid, [m]);
  }

  /** Tests: a reply from Jane coming into a `?chat` sample now, its body not yet downloaded (as
   *  new mail is, for a moment); its id. Set by `addChatSamples`. */
  let chatArrival: ((subject: string, text: string) => number | null) | null = null;
  /** Tests: the messages whose body was asked for (`get_message`). */
  const bodiesRead = new Set<number>();
  /** Those read before they're opened (`ahead`). */
  const bodiesAhead = new Set<number>();
  /** The messages marked as a chat (the core's `$chat` keyword, not a tag): one per chat (#131).
   *  Kept as the server keeps them: across reloads. */
  const chatMarks = new Set<number>(JSON.parse(localStorage.getItem('mock.chatMarks') ?? '[]') as number[]);
  /** The user's names for chats: by the first message's id (the core: its Message-ID). */
  const chatNames = new Map<number, string>(JSON.parse(localStorage.getItem('mock.chatNames') ?? '[]') as [number, string][]);
  const saveChatMarks = () => localStorage.setItem('mock.chatMarks', JSON.stringify([...chatMarks]));
  const live = (m: MessageSummary) => !['trash', 'junk'].includes(folders.get(m.folderId)?.role ?? '');
  /** As the core's NOT_DRAFT: a chat's order, newest message and mark leave drafts out (#164). */
  const notDraft = (m: MessageSummary) => m.draftId == null && folders.get(m.folderId)?.role !== 'drafts';
  /** Something said (as the core's NOT_DRAFT and NOT_EDIT): not a draft, nor a chat edit (#149). */
  const said = (m: MessageSummary) => notDraft(m) && m.edits == null;
  const isChatThread = (tid: number) => threadMembers(tid).some((m) => chatMarks.has(m.id) && live(m));
  /** Tests: how long a body takes to read (the real app's can take most of a second). */
  let bodyDelay = 6;
  /** Tests: how much longer a reply's context takes (the real core's waits behind body reads). */
  let replyDelay = 0;

  /** The `?chat` samples: a back-and-forth with Jane, and a plan between three. */
  function addChatSamples(accountId: number, inboxId: number) {
    const sent = [...folders.values()].find((f) => f.accountId === accountId && f.role === 'sent');
    if (!sent) return;
    const me = { name: 'John Doe', addr: 'john.doe@example.com' };
    const jane = { name: 'Jane Doe', addr: 'jane.doe@example.com' };
    const jim = { name: 'Jim Doe', addr: 'jim.doe@example.net' };
    const now = Math.floor(Date.now() / 1000);
    const day = (d: number) => new Date((now - d) * 1000).toUTCString().replace(/:\d\d GMT$/, '');
    const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const html = (x: string) => x.split('\n\n').map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
    /** As Gmail quotes: the attribution, then the earlier message in a blockquote. */
    const gmail = (who: { name: string; addr: string }, ago: number, earlier: string) =>
      `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${day(ago)}, ${who.name} &lt;${who.addr}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${earlier}</blockquote></div>`;
    /** As plain-text programs quote: "On … wrote:" and the earlier text with "> ". */
    const plain = (who: { name: string; addr: string }, ago: number, earlier: string) =>
      `On ${day(ago)}, ${who.name} <${who.addr}> wrote:\n` + earlier.split('\n').map((l) => (l.startsWith('>') ? `>${l}` : `> ${l}`)).join('\n');
    /** As Outlook quotes: a rule, the header block, the earlier text as it was. */
    const outlook = (who: { name: string; addr: string }, ago: number, subject: string, earlier: string) =>
      `________________________________\nFrom: ${who.name} <${who.addr}>\nSent: ${day(ago)}\nTo: ${jane.name} <${jane.addr}>\nSubject: ${subject}\n\n${earlier}`;
    type Msg = {
      from: { name: string; addr: string };
      ago: number;
      html?: string;
      text?: string;
      snippet: string;
      unread?: boolean;
      attachments?: Attachment[];
      to: { name: string; addr: string }[];
      /** A reaction (#131) to the message at this place in the list. */
      reaction?: [string, number];
      /** The message it answers (its place in the list), when not the one just before it. */
      re?: number;
      /** A chat edit (#149) of the message at this place in the list (which it answers). */
      edit?: number;
    };
    const place = (subject: string, msgs: Msg[]) => {
      let tid: number | null = null;
      let prev: number | null = null;
      const placed: number[] = [];
      for (const x of msgs) {
        const mine = x.from.addr === me.addr;
        const folder = mine ? sent : folders.get(inboxId)!;
        // What it answers: the message its reaction is to, the one named, else the one before.
        const answers = x.reaction ? placed[x.reaction[1]] : x.edit != null ? placed[x.edit] : x.re != null ? placed[x.re] : (prev ?? undefined);
        // As the core: an edit counts from the address the message came from (the first one
        // edited, for an edit of an edit).
        const edited = x.edit != null ? byId.get(placed[x.edit]!) : undefined;
        const edits = edited && edited.fromAddr === x.from.addr ? (edited.edits ?? edited.id) : null;
        const m: MessageSummary = {
          id: nextMsgId++,
          folderId: folder.id,
          subject: prev == null ? subject : `Re: ${subject}`,
          fromName: x.from.name,
          fromAddr: x.from.addr,
          date: now - x.ago,
          snippet: x.snippet,
          unread: !!x.unread,
          flagged: false,
          hasAttachments: !!x.attachments?.length,
          hasBody: true,
          tags: [],
          answered: false,
          forwarded: false,
          sending: false,
          sendFailed: false,
          draftId: null,
          to: x.to,
          ...(x.reaction ? { reaction: x.reaction[0] } : {}),
          repliesTo: answers ?? null,
          ...(edits != null ? { edits } : {}),
        };
        placed.push(m.id);
        meta.set(m.id, { kind: 'person', seed: m.id, accountId, attachments: x.attachments ?? [], cc: false, threadId: m.id });
        quoteSampleFor.set(m.id, { label: 'chat', from: x.from, html: x.html, text: x.text });
        downloaded.add(m.id);
        byId.set(m.id, m);
        const list = folderMsgs.get(folder.id) ?? [];
        list.push(m);
        list.sort((a, b) => b.date - a.date);
        folderMsgs.set(folder.id, list);
        if (answers != null) repliesTo.set(m.id, answers);
        tid ??= m.id;
        addToThread(tid, m);
        prev = m.id;
      }
    };

    chatArrival = (subject, text) => {
      const tid = [...threads.entries()].find(([, l]) => l[0]?.subject === subject)?.[0];
      const inbox = folders.get(inboxId);
      if (tid == null || !inbox) return null;
      const list = threads.get(tid)!;
      const last = list[list.length - 1]!;
      const m: MessageSummary = {
        id: nextMsgId++,
        folderId: inbox.id,
        subject: `Re: ${subject}`,
        fromName: jane.name,
        fromAddr: jane.addr,
        date: Math.floor(Date.now() / 1000),
        snippet: null,
        unread: true,
        flagged: false,
        hasAttachments: false,
        hasBody: false,
        tags: [],
        answered: false,
        forwarded: false,
        sending: false,
        sendFailed: false,
        draftId: null,
        to: [me],
        repliesTo: last.id,
      };
      meta.set(m.id, { kind: 'person', seed: m.id, accountId, attachments: [], cc: false, threadId: tid });
      quoteSampleFor.set(m.id, { label: 'chat', from: jane, text });
      byId.set(m.id, m);
      const inInbox = folderMsgs.get(inbox.id) ?? [];
      inInbox.unshift(m);
      folderMsgs.set(inbox.id, inInbox);
      repliesTo.set(m.id, last.id);
      addToThread(tid, m);
      recount(inbox);
      emit('messages-changed', { folderIds: [inbox.id] });
      return m.id;
    };

    // A back-and-forth with Jane: Gmail (John), a plain-text program and Outlook (Jane), each
    // quoting what came before; Jane signs each one the same way.
    const s = 'Saturday';
    const j1 = 'Hi John,\n\nAre you still up for the farmers market on Saturday? It’s the apple festival this weekend.\n\nJane';
    const k1 = html('Absolutely! What time were you thinking?') + gmail(jane, 50 * 3600, html(j1));
    const k1t = 'Absolutely! What time were you thinking?';
    const j2 = `How about 9, before it gets crowded?\n\nJane\n\n${plain(me, 49 * 3600, `${k1t}\n\n${plain(jane, 50 * 3600, j1)}`)}`;
    const k2 = html('9 works. I’ll bring the big basket 🧺') + gmail(jane, 26 * 3600, html('How about 9, before it gets crowded?\n\nJane'));
    const j3 = `Also, do you mind if we stop by the bakery after? I promised Mom a loaf of their sourdough. This is the one:\n\nJane\n\n${outlook(me, 25 * 3600, 'Re: Saturday', '9 works. I’ll bring the big basket 🧺')}`;
    const k3 = html('Not at all. Get two, one’s for us 😄') + gmail(jane, 3 * 3600, html('Also, do you mind if we stop by the bakery after? I promised Mom a loaf of their sourdough. This is the one:\n\nJane'));
    const j4 = `Deal. See you at 9 by the fountain! Here’s the map: https://maps.example.com/market\n\nJane\n\n${plain(me, 2 * 3600, 'Not at all. Get two, one’s for us 😄')}`;
    place(s, [
      { from: jane, to: [me], ago: 50 * 3600, text: j1, snippet: 'Are you still up for the farmers market on Saturday?' },
      { from: me, to: [jane], ago: 49 * 3600, html: k1, snippet: k1t },
      { from: jane, to: [me], ago: 26 * 3600, text: j2, snippet: 'How about 9, before it gets crowded?' },
      { from: me, to: [jane], ago: 25 * 3600, html: k2, snippet: '9 works. I’ll bring the big basket 🧺' },
      {
        from: jane,
        to: [me],
        ago: 3 * 3600,
        text: j3,
        snippet: 'Also, do you mind if we stop by the bakery after?',
        attachments: [{ name: 'sourdough.jpg', mime: 'image/jpeg', size: 184_320, index: 0, downloaded: true, openable: true }],
      },
      { from: me, to: [jane], ago: 2 * 3600, html: k3, snippet: 'Not at all. Get two, one’s for us 😄' },
      // Replies of only an emoji, from programs that don't send reactions: shown as reactions on
      // the bubble they answer all the same (#131). Jane's, signed as she signs them all; then
      // her next message answers John's again.
      { from: jane, to: [me], ago: 1.5 * 3600, text: `❤️\n\nJane\n\n${plain(me, 2 * 3600, 'Not at all. Get two, one’s for us 😄')}`, snippet: '❤️' },
      { from: jane, to: [me], ago: 12 * 60, text: j4, snippet: 'Deal. See you at 9 by the fountain!', unread: true, re: 5 },
      { from: me, to: [jane], ago: 5 * 60, html: html('👍') + gmail(jane, 12 * 60, html('Deal. See you at 9 by the fountain! Here’s the map: https://maps.example.com/market\n\nJane')), snippet: '👍' },
    ]);

    // Three of them: a name on each of the others' bubbles.
    const h = 'Hike on Sunday?';
    const m1 = 'Anyone up for the ridge trail on Sunday? Weather looks perfect.';
    // Jane's second, two minutes after her first: a run of two, one block.
    const m2 = 'Oh, and can we start early? I need to be back by 2.';
    const m2e = 'Oh, and can we start early? I need to be back by 3.';
    const m3 = 'Count me in too.\n\n7:30 at the trailhead? I’ll bring the map.';
    const m4 = '7:30 it is. I’ll bring snacks.';
    // Jim's last has a picture in it (an inline image, as the message carries it).
    const trail =
      'data:image/svg+xml;base64,' +
      btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 320 160"><rect width="320" height="160" fill="#dbe9d4"/>' +
          '<path d="M0 120 70 60 120 95 190 30 250 80 320 50V160H0Z" fill="#7aa36b"/><path d="M20 140C80 120 110 130 150 100S230 70 290 60" fill="none" stroke="#8a5a2b" stroke-width="4" stroke-dasharray="10 7"/>' +
          '<circle cx="290" cy="60" r="7" fill="#d9534f"/></svg>',
      );
    place(h, [
      { from: jane, to: [me, jim], ago: 5.5 * 3600 + 120, text: m1, snippet: m1 },
      { from: jane, to: [me, jim], ago: 5.5 * 3600, text: `${m2}\n\n${plain(jane, 5.5 * 3600 + 120, m1)}`, snippet: m2 },
      // A minute later she corrects it (#149): an edit, as Delta Chat's spec has one (a quote of
      // what it corrects, then ✏️ and the new text); her bubble shows it, marked "edited".
      { from: jane, to: [me, jim], ago: 5.5 * 3600 - 60, text: `> ${m2}\n\n\u270F\uFE0F ${m2e}`, snippet: `${m2} ✏️ ${m2e}`, edit: 1 },
      // Its plain part as one made from HTML often is: a line break where each paragraph ended.
      { from: me, to: [jane, jim], ago: 5 * 3600, html: html(m3) + gmail(jane, 5.5 * 3600, html(m2)), text: `${m3.replace('\n\n', '\n')}\n\n${plain(jane, 5.5 * 3600, m2)}`, snippet: m3.replace('\n\n', ' '), re: 1 },
      // (Its "snacks" in bold, twice over as some programs write it: shown so, once, #173.)
      { from: jim, to: [me, jane], ago: 4.5 * 3600, html: `${html(m4).replace('snacks', '<b><strong>snacks</strong></b>')}<p><img src="${trail}" width="320" height="160" alt="The trail"></p>` + gmail(me, 5 * 3600, html(m3)), text: `${m4}\n\n${plain(me, 5 * 3600, m3)}`, snippet: m4 },
    ]);

    // Signatures that aren't learned (#131): Jim's first message, with all of his under a
    // sign-off and his name, and John's reply, with the app's own signature container.
    const sl = 'Seed library';
    const s1 =
      'Hi John,\n\nThe seed library opens on Thursday. Could you bring the tomato seeds?\n\nBest regards\nJim Doe\nVolunteer coordinator, Example Garden Club\nPhone: +1 555 0100\nwww.example.org\nFacebook | Instagram';
    const s2 = 'Sure, I’ll bring two packets.';
    place(sl, [
      { from: jim, to: [me], ago: 6.5 * 3600, text: s1, snippet: 'The seed library opens on Thursday.' },
      { from: me, to: [jim], ago: 6.4 * 3600, html: `${html(s2)}<div class="signature">John Doe<br>Example Garden Club</div>` + gmail(jim, 6.5 * 3600, html(s1)), snippet: s2 },
      // Jim's reaction to John's reply, as Gmail sends one: what other programs show is the
      // emoji and a line over the quote (#131).
      {
        from: jim,
        to: [me],
        ago: 6.35 * 3600,
        html: '<p style="font-size:32px">❤️</p><p>Reacted to your message.</p>' + gmail(me, 6.4 * 3600, html(s2)),
        snippet: '❤️ Reacted to your message.',
        reaction: ['❤️', 1],
      },
      { from: jim, to: [me], ago: 6.3 * 3600, text: `Perfect, thanks!\n\nJim\n\n${plain(me, 6.4 * 3600, s2)}`, snippet: 'Perfect, thanks!' },
      // As eM Client writes a reply: a P.S. and no name, then its quote header without colons
      // under a rule, then the quote.
      {
        from: jim,
        to: [me],
        ago: 6.2 * 3600,
        html:
          '<div>One more thing.</div><div><br></div><div>P.S. The library is in the old barn.</div><div><br></div>' +
          '<div x-em-replyforwardheader=""><br></div><div><div>------ Original Message ------</div>' +
          `<div>From "John Doe" &lt;${me.addr}&gt;</div><div>To "Jim Doe" &lt;${jim.addr}&gt;</div>` +
          `<div>Date 12/10/2026 09:26:21</div><div>Subject Re: ${sl}</div></div>` +
          `<div x-em-quote=""><br></div><blockquote>${html(s2)}</blockquote>`,
        snippet: 'One more thing.',
      },
    ]);
    // A long back-and-forth (#131): more than fills the chat, so it opens with the newest and
    // reads older ones as it's scrolled up. Each quotes the one before, as replies do.
    const bc = 'Book club';
    const said = Array.from({ length: 30 }, (_, i) => `Book club note ${i + 1}: ${i % 2 ? 'I liked that chapter.' : 'What did you think of the ending?'}`);
    place(
      bc,
      said.map((x, i) => {
        const who = i % 2 ? me : jane;
        const prior = i ? plain(i % 2 ? jane : me, 9 * 3600 - (i - 1) * 60, said[i - 1]!) : '';
        return { from: who, to: [i % 2 ? jane : me], ago: 9 * 3600 - i * 60, text: prior ? `${x}\n\n${prior}` : x, snippet: x };
      }),
    );
    for (const f of [folders.get(inboxId), sent]) if (f) recount(f);
  }

  /** Turn some inbox messages into conversations of 2–8 messages, partly living in Sent. */
  function threadify(accountId: number, me: Person, rnd: () => number) {
    const accFolders = [...folders.values()].filter((f) => f.accountId === accountId);
    const inbox = accFolders.find((f) => f.role === 'inbox');
    const sent = accFolders.find((f) => f.role === 'sent');
    const trash = accFolders.find((f) => f.role === 'trash');
    const allMail = accFolders.find((f) => f.role === 'all' || f.role === 'archive');
    const allList = allMail ? folderMsgs.get(allMail.id) ?? null : null;
    const extraAll: MessageSummary[] = [];
    if (!inbox) return;
    const trashList = trash ? folderMsgs.get(trash.id) ?? null : null;
    const extraTrash: MessageSummary[] = [];
    const inboxList = folderMsgs.get(inbox.id) ?? [];
    const sentList = sent ? folderMsgs.get(sent.id) ?? null : null;
    const extraInbox: MessageSummary[] = [];
    const extraSent: MessageSummary[] = [];
    // Make sure the very top of the inbox has a showcase thread that starts with a forwarded newsletter.
    let showcase = inboxList.slice(0, 8).findIndex((m) => meta.get(m.id)?.kind === 'person');
    inboxList.forEach((m, idx) => {
      const md = meta.get(m.id);
      if (!md || (md.kind !== 'person' && md.kind !== 'personHtml')) return;
      const isShowcase = idx === showcase;
      if (!isShowcase && rnd() > 0.33) return;
      const k = isShowcase ? 4 : 1 + Math.floor(rnd() * rnd() * 7);
      const base = isShowcase ? 'Fwd: The Morning Brief: markets, Mars, and a very good dog' : baseSubject(m.subject);
      const other = rnd() < 0.5 ? pick(rnd, PEOPLE) : { name: m.fromName, addr: m.fromAddr };
      const cast: Person[] = [{ name: m.fromName, addr: m.fromAddr }, other];
      let t = m.date;
      for (let j = 0; j < k; j++) {
        t -= Math.floor(900 + rnd() * rnd() * 86400 * 1.5);
        const oldest = j === k - 1;
        const fromMe = !!sentList && !(isShowcase && oldest) && (isShowcase ? j === 0 : rnd() < 0.45);
        // Some replies were deleted: they live in Trash (the showcase always has one).
        const trashed =
          !fromMe && !oldest && !!trashList && (isShowcase ? j === 1 : rnd() < 0.1);
        // Others were archived: only in All Mail / Archive (the showcase always has one).
        const archived =
          !fromMe && !trashed && !(isShowcase && oldest) && !!allList && (isShowcase ? j === 2 : rnd() < 0.25);
        const folder = fromMe ? sent! : trashed ? trash! : archived ? allMail! : inbox;
        const r = makeMessage(folder, me, rnd, t, 1000);
        const rm = meta.get(r.id)!;
        const p = fromMe ? me : pick(rnd, cast);
        r.fromName = p.name;
        r.fromAddr = p.addr;
        if (rm.kind !== 'person' && rm.kind !== 'personHtml') rm.kind = 'person';
        r.snippet = pick(rnd, PERSON_SNIPPETS);
        r.subject = oldest ? base : `Re: ${base}`;
        // Recent conversations: the reply just before the newest is sometimes unread too.
        r.unread = !fromMe && j === 0 && m.unread && rnd() < 0.5;
        if (isShowcase && oldest) {
          rm.kind = 'brief';
          r.snippet = '---------- Forwarded message ---------- From: The Morning Brief. Good morning. Here’s what you need to know today.';
          r.hasAttachments = false;
          rm.attachments = [];
        }
        addToThread(m.id, r);
        (fromMe ? extraSent : trashed ? extraTrash : archived ? extraAll : extraInbox).push(r);
      }
      m.subject = `Re: ${base}`;
      addToThread(m.id, m);
    });
    showcase = -1;
    const byDateDesc = (a: MessageSummary, b: MessageSummary) => b.date - a.date;
    if (extraInbox.length) {
      inboxList.push(...extraInbox);
      inboxList.sort(byDateDesc);
      recount(inbox);
    }
    if (allMail && allList && extraAll.length) {
      allList.push(...extraAll);
      allList.sort(byDateDesc);
      recount(allMail);
    }
    if (trash && trashList && extraTrash.length) {
      trashList.push(...extraTrash);
      trashList.sort(byDateDesc);
      recount(trash);
    }
    if (sent && sentList && extraSent.length) {
      sentList.push(...extraSent);
      sentList.sort(byDateDesc);
      recount(sent);
    }
  }

  function threadMembers(tid: number): MessageSummary[] {
    const list = threads.get(tid);
    if (list) return [...list].sort((a, b) => a.date - b.date);
    const m = byId.get(tid);
    return m ? [m] : [];
  }

  /** api-contract ConversationScope: current folder always; 'all' adds non-Trash/Spam; includeTrash adds Trash/Spam. */
  function selectMembers(tid: number, folderId: number, scope: ConversationScope, includeTrash: boolean) {
    return threadMembers(tid).filter((m) => {
      if (m.folderId === folderId) return true;
      const role = folders.get(m.folderId)?.role;
      const isTrash = role === 'trash' || role === 'junk';
      return isTrash ? includeTrash : scope === 'all';
    });
  }

  /** In All Mail, Important or Starred: the folder a message is otherwise in, as the core's
   *  `elsewhere`. The demo's messages are each in one folder, so it's made up, steadily from
   *  the id: the Inbox or one of the account's folders, or nothing (only archived). */
  function elsewhereOf(folderId: number, id: number): number | null {
    const f = folders.get(folderId);
    if (!f || !['all', 'important', 'flagged'].includes(f.role ?? '')) return null;
    const own = [...folders.values()].filter(
      (g) => g.accountId === f.accountId && g.selectable !== false && !['all', 'important', 'flagged', 'drafts', 'trash', 'junk'].includes(g.role ?? ''),
    );
    const inbox = own.find((g) => g.role === 'inbox');
    const n = id % 4;
    if (n === 3 || !own.length) return null;
    return n === 0 && inbox ? inbox.id : own[id % own.length]!.id;
  }

  function threadSummary(
    tid: number,
    folderId: number,
    newestInFolder: MessageSummary,
    scope: ConversationScope,
    includeTrash: boolean,
    keep: (m: MessageSummary) => boolean = () => true,
  ): ThreadSummary {
    const first = threadMembers(tid)[0];
    const all = selectMembers(tid, folderId, scope, includeTrash).filter(keep);
    // Each person once, by address (as the core: one address can come with several names).
    const participants: string[] = [];
    const seenAddrs = new Set<string>();
    for (let i = all.length - 1; i >= 0 && participants.length < 4; i--) {
      const m = all[i]!;
      const n = m.fromName || m.fromAddr;
      const first = !seenAddrs.has(m.fromAddr.toLowerCase());
      seenAddrs.add(m.fromAddr.toLowerCase());
      if (first && !participants.includes(n)) participants.push(n);
    }
    // Everyone but the user (as the core): senders and recipients, each address once.
    const me = accounts.find((a) => a.id === folders.get(folderId)?.accountId)?.email.toLowerCase();
    const members: Addr[] = [];
    const seenMembers = new Set<string>(me ? [me] : []);
    for (let i = all.length - 1; i >= 0; i--) {
      const m = all[i]!;
      for (const a of [{ name: m.fromName || null, addr: m.fromAddr }, ...(m.to ?? [])]) {
        const k = a.addr.toLowerCase();
        if (!k || seenMembers.has(k)) continue;
        seenMembers.add(k);
        members.push({ name: a.name, addr: a.addr });
      }
    }
    const latest = all[all.length - 1] ?? newestInFolder;
    return {
      id: tid,
      folderId,
      subject: first?.subject ?? newestInFolder.subject,
      participants,
      members: members.slice(0, 8),
      latestFrom: { name: latest.fromName || null, addr: latest.fromAddr },
      fromAddr: all[all.length - 1]?.fromAddr ?? newestInFolder.fromAddr,
      fromVouched: vouchedFor(all[all.length - 1] ?? newestInFolder),
      to: (all[all.length - 1] ?? newestInFolder).to ?? [],
      messageCount: all.length,
      tags: [...new Set(all.flatMap((m) => m.tags))],
      unread: all.some((m) => m.unread),
      flagged: all.some((m) => m.flagged),
      hasAttachments: all.some((m) => m.hasAttachments),
      date: newestInFolder.date,
      snippet: newestInFolder.snippet,
      latestMessageId: newestInFolder.id,
      answered: newestInFolder.answered,
      forwarded: newestInFolder.forwarded,
      sending: newestInFolder.sending,
      sendFailed: newestInFolder.sendFailed,
      sendAt: newestInFolder.sendAt ?? null,
      snoozedUntil: Math.max(0, ...all.map((m) => m.snoozedUntil ?? 0)) || null,
    };
  }

  // Drafts live in localStorage in the preview, so a compose popup and the main page share them;
  // each page shows them as copies in its Drafts folders.
  const draftCopies = new Map<number, { folder: Folder; m: MessageSummary }>();
  /** The message each draft was last shown as. */
  const draftWas = new Map<number, number>();
  const replacedBy = (from: number | null | undefined, m: MessageSummary) => {
    if (from != null && from !== m.id) emit('message-replaced', { from, to: m.id, folderId: m.folderId, threadId: threadOf(m) });
  };
  /** A draft thrown away, and the message from the server it had replaced: back from Trash. */
  const MOCK_DISCARDED = 'mock.discarded';
  function putBackReplaced({ id, replaces }: { id: number; replaces: number }) {
    const old = byId.get(replaces);
    const accountId = old && folders.get(old.folderId)?.accountId;
    const drafts = [...folders.values()].find((f) => f.accountId === accountId && f.role === 'drafts');
    if (!old || !drafts || folders.get(old.folderId)?.role !== 'trash') return;
    applyAction({ kind: 'move', targetFolderId: drafts.id }, [old.id], old.folderId);
    replacedBy(draftWas.get(id), old);
  }
  function syncDraftCopies() {
    const all = loadMockDrafts();
    const changed = new Set<number>();
    // As the core: one not changed yet (a reply opened and closed again) isn't listed.
    const listed = (r: SendRequest | undefined) => !!r && r.listed !== false;
    for (const [did, c] of draftCopies) {
      if (listed(all[did])) continue;
      const list = folderMsgs.get(c.folder.id) ?? [];
      const i = list.indexOf(c.m);
      if (i >= 0) list.splice(i, 1);
      const inThread = threads.get(threadOf(c.m));
      if (inThread?.includes(c.m)) inThread.splice(inThread.indexOf(c.m), 1);
      byId.delete(c.m.id);
      draftCopies.delete(did);
      recount(c.folder);
      changed.add(c.folder.id);
    }
    for (const [key, req] of Object.entries(all)) {
      const did = Number(key);
      if (!listed(req)) continue;
      const folder = [...folders.values()].find((f) => f.accountId === req.accountId && f.role === 'drafts');
      const acc = accounts.find((a) => a.id === req.accountId);
      if (!folder || !acc) continue;
      const snippet = req.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || null;
      const cur = draftCopies.get(did);
      // As the core: its body is what was written.
      const body = (id: number) => quoteSampleFor.set(id, { label: 'draft', from: { name: acc.displayName, addr: acc.email }, html: req.html });
      if (cur) {
        Object.assign(cur.m, { subject: req.subject || '(no subject)', snippet, date: Math.floor(Date.now() / 1000) });
        body(cur.m.id);
        // As the core: its body changed under the same id.
        emit('message-ready', { id: cur.m.id });
      } else {
        const m: MessageSummary = {
          id: nextMsgId++,
          folderId: folder.id,
          subject: req.subject || '(no subject)',
          fromName: acc.displayName,
          fromAddr: acc.email,
          date: Math.floor(Date.now() / 1000),
          snippet,
          unread: false,
          flagged: false,
          hasAttachments: false,
          hasBody: true,
          tags: [],
          answered: false,
          forwarded: false,
          sending: false,
          sendFailed: false,
          draftId: did,
          repliesTo: req.replyingTo ?? null,
        };
        meta.set(m.id, { kind: 'person', seed: m.id, accountId: acc.id, attachments: [], cc: false, threadId: m.id });
        // As the core: a reply's draft is in its original's conversation, as its copy in Sent is.
        const original = req.replyingTo != null ? byId.get(req.replyingTo) : undefined;
        if (original) {
          const tid = threadOf(original);
          if (!threads.has(tid)) threads.set(tid, [original]);
          addToThread(tid, m);
        }
        body(m.id);
        downloaded.add(m.id);
        byId.set(m.id, m);
        folderMsgs.get(folder.id)?.unshift(m);
        draftCopies.set(did, { folder, m });
        draftWas.set(did, m.id);
        // As the core: the one from the server it takes the place of goes to Trash, in every page.
        const old = byId.get(req.replaces ?? -1);
        if (old && old.sendAt == null && old.folderId === folder.id && scheduledOf(old.id) == null) applyAction({ kind: 'trash' }, [old.id], folder.id);
        replacedBy(req.replaces, m);
        recount(folder);
      }
      changed.add(folder.id);
    }
    if (changed.size) emit('messages-changed', { folderIds: [...changed] });
  }
  window.addEventListener('storage', (e) => {
    if (e.key === MOCK_DISCARDED && e.newValue) putBackReplaced(JSON.parse(e.newValue) as { id: number; replaces: number });
    if (e.key === MOCK_DRAFTS) syncDraftCopies();
    if (e.key === MOCK_SCHEDULED) syncScheduled();
  });
  setTimeout(syncDraftCopies, 0);

  // Messages to be sent later (#26), by queue id: in localStorage as drafts are, so one a compose
  // popup schedules shows in the main page's Drafts.
  const MOCK_SCHEDULED = 'mock.scheduled';
  // `elsewhere`: written on another computer, so it waits on the server only. Taken back to edit,
  // it stays in Drafts without a time (0) until what's edited replaces it.
  type Scheduled = Record<number, { request: SendRequest; sendAt: number; elsewhere?: boolean }>;
  const loadScheduled = (): Scheduled => {
    try {
      return JSON.parse(localStorage.getItem(MOCK_SCHEDULED) ?? '{}') as Scheduled;
    } catch {
      return {};
    }
  };
  const storeScheduled = (all: Scheduled) => {
    localStorage.setItem(MOCK_SCHEDULED, JSON.stringify(all));
    syncScheduled();
  };
  const scheduledCopies = new Map<number, { folder: Folder; m: MessageSummary; timer?: ReturnType<typeof setTimeout> }>();
  /** The queue id of message `id`, if it's one to be sent later. */
  const scheduledOf = (id: number) => [...scheduledCopies].find(([, c]) => c.m.id === id)?.[0];
  function syncScheduled() {
    const all = loadScheduled();
    const changed = new Set<Folder>();
    for (const [qid, c] of scheduledCopies) {
      if (all[qid]) continue;
      clearTimeout(c.timer);
      const list = folderMsgs.get(c.folder.id) ?? [];
      if (list.includes(c.m)) list.splice(list.indexOf(c.m), 1);
      const inThread = threads.get(threadOf(c.m));
      if (inThread?.includes(c.m)) inThread.splice(inThread.indexOf(c.m), 1);
      byId.delete(c.m.id);
      scheduledCopies.delete(qid);
      changed.add(c.folder);
    }
    for (const [key, { request: req, sendAt }] of Object.entries(all)) {
      const qid = Number(key);
      let c = scheduledCopies.get(qid);
      if (c && (c.m.sendAt ?? 0) === Math.floor(sendAt / 1000)) continue;
      if (!c) {
        const folder = [...folders.values()].find((f) => f.accountId === req.accountId && f.role === 'drafts');
        const acc = accounts.find((a) => a.id === req.accountId);
        if (!folder || !acc) continue;
        const m: MessageSummary = {
          // (The same in every page: a compose popup takes it back by its id.)
          id: 900000 + qid,
          folderId: folder.id,
          subject: req.subject || '(no subject)',
          fromName: acc.displayName,
          fromAddr: acc.email,
          date: Math.floor(Date.now() / 1000),
          snippet: req.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || null,
          unread: false,
          flagged: false,
          hasAttachments: req.attachments.length > 0,
          hasBody: true,
          tags: [],
          answered: false,
          forwarded: false,
          sending: false,
          sendFailed: false,
          draftId: null,
          to: [...req.to, ...req.cc],
        };
        meta.set(m.id, { kind: 'person', seed: m.id, accountId: acc.id, attachments: [], cc: false, threadId: m.id });
        quoteSampleFor.set(m.id, { label: 'sent', from: { name: acc.displayName, addr: acc.email }, html: req.html });
        const original = req.replyingTo != null ? byId.get(req.replyingTo) : undefined;
        if (original) {
          const tid = threadOf(original);
          if (!threads.has(tid)) threads.set(tid, [original]);
          addToThread(tid, m);
        }
        downloaded.add(m.id);
        byId.set(m.id, m);
        folderMsgs.get(folder.id)?.unshift(m);
        c = { folder, m };
        scheduledCopies.set(qid, c);
        replacedBy((req.draftId != null ? draftWas.get(req.draftId) : null) ?? req.replaces, m);
      }
      c.m.sendAt = Math.floor(sendAt / 1000) || null;
      changed.add(c.folder);
      clearTimeout(c.timer);
      if (!sendAt) continue;
      // Its time: it goes as any message does, unless another page has sent it. (Not years off:
      // the browser's timers are 32-bit.)
      const wait = Math.max(0, sendAt - Date.now());
      if (wait < 2 ** 31) c.timer = setTimeout(() => sendScheduled(qid), wait);
    }
    for (const f of changed) {
      recount(f);
      emit('folders-changed', { accountId: f.accountId });
    }
    if (changed.size) emit('messages-changed', { folderIds: [...changed].map((f) => f.id) });
  }
  async function sendScheduled(qid: number): Promise<number | null> {
    const { [qid]: it, ...rest } = loadScheduled();
    if (!it) return null;
    storeScheduled(rest);
    return (await handlers.send_message({ request: { ...it.request, draftId: null, replaces: null, sendAt: null, delaySecs: 0 } })).id;
  }
  /** Take it back: its draft. */
  function takeBackScheduled(qid: number): unknown {
    const { [qid]: it, ...rest } = loadScheduled();
    if (it) storeScheduled(rest);
    return it?.request.draft ?? null;
  }
  setTimeout(syncScheduled, 0);

  // The settings kept in step between computers (#146): off, unless `?settingssync` (or `=auto`,
  // `=ignore`), which has some changed on another one. In localStorage: Settings is a page of its own.
  const MOCK_SYNC = 'mock.settingsSync';
  const SYNC_FROM = 'Office computer';
  type SyncKept = { account: string | null; mode: SettingsSyncMode; checked: number | null; dealt: boolean; left?: string[] };
  const syncAsked = new URLSearchParams(location.search).get('settingssync');
  if (syncAsked != null && !localStorage.getItem(MOCK_SYNC)) {
    const mode: SettingsSyncMode = syncAsked === 'auto' || syncAsked === 'ignore' ? syncAsked : 'ask';
    localStorage.setItem(MOCK_SYNC, JSON.stringify({ account: 'john.doe@example.com', mode, checked: null, dealt: false }));
    localStorage.setItem('mock.settingsChanged', 'true');
  }
  const syncKept = (): SyncKept =>
    JSON.parse(localStorage.getItem(MOCK_SYNC) ?? 'null') ?? { account: null, mode: 'ask', checked: null, dealt: false };
  /** What was changed on the other computer and waits here. */
  function syncOffered(): SettingsChange[] {
    const kept = syncKept();
    if (kept.dealt || !kept.account || !localStorage.getItem('mock.settingsChanged')) return [];
    const all: SettingsChange[] = [
      { kind: 'newAccount', name: 'john.doe@example.net', removed: false, asks: true },
      { kind: 'account', name: 'john.doe@example.com', removed: false, asks: false },
      { kind: 'signature', name: 'Work', removed: false, asks: false },
      { kind: 'signature', name: 'Old address', removed: true, asks: false },
      { kind: 'tag', name: 'Travel', removed: false, asks: false },
      { kind: 'option', name: 'ui.theme', removed: false, asks: false },
      { kind: 'option', name: 'ui.keyPreset', removed: false, asks: false },
      { kind: 'option', name: 'ui.senderPane', removed: false, asks: false },
    ];
    return kept.left ? all.filter((c) => kept.left!.includes(c.name)) : all;
  }
  /** The window's options among it (`mock.settingsOptions`: others, for the tests). */
  const syncOptions = (): Record<string, unknown> =>
    JSON.parse(localStorage.getItem('mock.settingsOptions') ?? 'null') ?? { ...SETTINGS_UI, 'ui.senderPane': true };
  const syncSave = () => localStorage.getItem('mock.settingsSave') ?? 'a1';
  function syncStands(): SettingsSynced {
    const { account, mode, checked } = syncKept();
    const changes = syncOffered();
    const offer = account && checked && mode !== 'ignore' && changes.length ? { save: syncSave(), by: SYNC_FROM, made: Date.UTC(2026, 11, 9, 14), joining: false, changes } : null;
    return { account, mode, checked, error: null, offer, taken: [], by: null, options: {}, answered: false };
  }

  /** What importing the sample settings with `ticked` accounts does (the account ids added). */
  function importSettings(ticked: string[]): number[] {
    const added: number[] = [];
    if (!accounts.some((a) => a.email === 'john.doe@example.net') && ticked.includes('john.doe@example.net')) {
      const acc = createAccount('john.doe@example.net', 'John Doe', 'outlook', SMALL_FOLDERS);
      acc.auth = 'microsoft';
      setStatus(acc.id, 'auth', null, 0, 0, 'No saved sign-in for this account.');
      added.push(acc.id);
      emit('folders-changed', { accountId: acc.id });
    }
    // The shared mailbox, under the account it opens through.
    const through = accounts.find((a) => a.email === 'john.doe@example.net');
    if (through && !accounts.some((a) => a.email === 'team@example.net') && ticked.includes('team@example.net')) {
      const team = createAccount('team@example.net', 'team@example.net', 'outlook', SMALL_FOLDERS);
      team.sharedOf = through.id;
      setStatus(team.id, 'auth', null, 0, 0, 'No saved sign-in for this account.');
      added.push(team.id);
      emit('folders-changed', { accountId: team.id });
    }
    const g = accounts.find((a) => a.email === 'john.doe@example.com');
    if (g && g.nickname !== 'Home' && ticked.includes('john.doe@example.com')) {
      g.nickname = 'Home';
      emit('folders-changed', { accountId: g.id });
    }
    return added;
  }

  function recount(f: Folder) {
    const list = folderMsgs.get(f.id) ?? [];
    f.total = list.length;
    f.syncedCount = list.length;
    let u = 0;
    for (const m of list) if (m.unread) u++;
    f.unread = u;
    f.unsent = list.filter((m) => m.sendFailed).length;
    f.scheduled = list.filter((m) => m.sendAt).length;
  }

  function setStatus(accountId: number, phase: SyncPhase, folderId: number | null, done: number, total: number, message: string | null) {
    const s: SyncStatus = { accountId, phase, folderId, done, total, message };
    statuses.set(accountId, s);
    emit('sync-status', s);
  }

  async function simulateSync(acc: Account, serverTotal: number, host: string) {
    const inbox = [...folders.values()].find((f) => f.accountId === acc.id && f.role === 'inbox');
    setStatus(acc.id, 'connecting', null, 0, 0, `Connecting to ${host}…`);
    await sleep(900);
    const nf = [...folders.values()].filter((f) => f.accountId === acc.id).length;
    for (let i = 0; i <= nf; i += 3) {
      setStatus(acc.id, 'folders', null, Math.min(i, nf), nf, 'Listing folders');
      await sleep(120);
    }
    const step = Math.max(200, Math.round(serverTotal / 45));
    for (let d = 0; d < serverTotal; d += step) {
      setStatus(acc.id, 'headers', inbox?.id ?? null, d, serverTotal, 'Inbox');
      await sleep(140);
    }
    setStatus(acc.id, 'headers', inbox?.id ?? null, serverTotal, serverTotal, 'Inbox');
    const bodies = Math.round(serverTotal / 60);
    for (let d = 0; d < bodies; d += Math.max(10, Math.round(bodies / 20))) {
      setStatus(acc.id, 'bodies', inbox?.id ?? null, d, bodies, 'Downloading messages');
      await sleep(120);
    }
    setStatus(acc.id, 'idle', null, 0, 0, null);
  }

  function deliverNewMail(acc: Account) {
    const inbox = [...folders.values()].find((f) => f.accountId === acc.id && f.role === 'inbox');
    if (!inbox) return;
    const list = folderMsgs.get(inbox.id);
    if (!list) return;
    const rnd = mulberry32(Date.now() & 0xffffffff);
    const k = 1 + Math.floor(rnd() * 2);
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < k; i++) {
      const m = makeMessage(inbox, { name: acc.displayName, addr: acc.email }, rnd, now - i, 0, true);
      // Half of new mail continues a recent conversation.
      const target = rnd() < 0.5 ? list[Math.floor(rnd() * Math.min(15, list.length))] : undefined;
      if (target && meta.get(target.id)?.kind !== 'brief') {
        const tid = threadOf(target);
        const md = meta.get(m.id)!;
        md.kind = 'person';
        const p = pick(rnd, PEOPLE);
        m.fromName = p.name;
        m.fromAddr = p.addr;
        m.snippet = pick(rnd, PERSON_SNIPPETS);
        m.subject = `Re: ${baseSubject(target.subject)}`;
        if (!threads.has(tid)) addToThread(tid, byId.get(tid) ?? target);
        addToThread(tid, m);
      }
      list.unshift(m);
    }
    recount(inbox);
    setStatus(acc.id, 'headers', inbox.id, k, k, 'Inbox');
    setTimeout(() => setStatus(acc.id, 'idle', null, 0, 0, null), 600);
    emit('messages-changed', { folderIds: [inbox.id] });
    emit('folders-changed', { accountId: acc.id });
  }

  /** Its From domain is vouched for, as the core's `from_vouched`: the user's own (Sent,
   *  Drafts), or a sender the (pretend) server vouched for (not in `mock.unverifiedSenders`). */
  function vouchedFor(m: MessageSummary): boolean {
    return isOwn(m) || !unverified(m.fromAddr);
  }

  /** In the account's own Sent or Drafts. */
  function isOwn(m: MessageSummary): boolean {
    const role = folders.get(m.folderId)?.role;
    return role === 'sent' || role === 'drafts';
  }

  /** Whether a message's images load without asking, as the core decides it: its own Load images,
   *  or mail that came in from a sender with a rule; the user's own, by the message it replies to. */
  function loadsImages(m: MessageSummary, inherit: boolean): boolean {
    if (remoteAllowed.has(m.id)) return true;
    if (!isOwn(m)) return !unverified(m.fromAddr) && remoteFromSender(m.fromAddr);
    const original = inherit ? byId.get(repliedTo(m.id) ?? -1) : undefined;
    return !!original && loadsImages(original, false);
  }

  /** Messages opened from files (`?file=<id>`): one with pictures and attachments, and the one
   *  attached to it. */
  const FILE_ID = -(2 ** 40);
  meta.set(FILE_ID, {
    kind: 'person', seed: 1, accountId: 0, cc: false, threadId: 0,
    attachments: [
      { index: 0, name: 'Floor plan.pdf', mime: 'application/pdf', size: 248_000, downloaded: true, openable: true },
      { index: 1, name: 'Re: The move.eml', mime: 'message/rfc822', size: 9_400, downloaded: true, openable: true },
    ],
  });
  function fileMessage(id: number, allowRemote: boolean): MessageDetail | null {
    if (id > FILE_ID) return null;
    const html = '<p>Hi John,</p><p>Here’s the plan of the new office, and what Ben wrote about the move.</p><p><img src="https://pictures.example.com/office.png" width="320" height="180" alt="The office"></p><p>Jane</p>';
    const inner = id !== FILE_ID;
    const shown = inner || allowRemote ? { html, had: false } : stripRemote(html);
    return {
      id, tags: [], date: Date.UTC(2026, 10, inner ? 1 : 2, 10, 0) / 1000,
      subject: inner ? 'Re: The move' : 'Plan of the new office',
      from: inner ? { name: 'Ben Carter', addr: 'ben.carter@example.net' } : { name: 'Jane Doe', addr: 'jane.doe@example.com' },
      to: [{ name: 'John Doe', addr: 'john.doe@example.com' }], cc: [], bcc: [],
      html: inner ? null : shown.html, text: inner ? 'The van comes at nine.\n\nBen' : null,
      attachments: (meta.get(id)?.attachments ?? []).map((a) => ({ ...a })),
      hasRemoteContent: shown.had, trackers: 0, remoteAllowed: remoteAllowed.has(id),
      senderDomain: null, senderUnverified: true, senderOwn: false, senderCheck: null, spam: null, fromVouched: false, unsubscribe: null, invite: null,
    };
  }

  function buildDetail(m: MessageSummary, allowRemote: boolean): MessageDetail {
    const md = meta.get(m.id);
    // The user's own mail (in Sent or Drafts), as in the core: not "unverified", but no rule
    // loads its images (a forward in it is anyone's); a reply's do when its original's would.
    const own = isOwn(m);
    const fromUnverified = !own && unverified(m.fromAddr);
    const acc = accounts.find((a) => a.id === md?.accountId) ?? accounts[0];
    const me: Person = acc ? { name: acc.displayName, addr: acc.email } : { name: 'You', addr: 'you@example.com' };
    const seed = md?.seed ?? m.id;
    let html: string | null = null;
    let text: string | null = null;
    const qs = quoteSampleFor.get(m.id);
    const nl = listOf.get(m.id);
    if (qs) {
      html = qs.html ?? null;
      text = qs.text ?? null;
    } else if (nl) {
      html = newsletterHtml(nl, m.subject);
    } else switch (md?.kind ?? 'person') {
      case 'person':
        text = personText({ name: m.fromName, addr: m.fromAddr }, me, m.snippet ?? PERSON_SNIPPETS[0]!, seed);
        break;
      case 'personHtml':
        html = personHtml({ name: m.fromName, addr: m.fromAddr }, me, m.snippet ?? PERSON_SNIPPETS[0]!);
        text = m.snippet;
        break;
      case 'brief':
        html = briefHtml(m.subject, seed);
        break;
      case 'promo':
        html = promoHtml(seed);
        break;
      case 'receipt':
        html = receiptHtml(m.subject, seed);
        break;
      case 'notify':
        html = notifyHtml(m.subject, seed);
        break;
    }
    let trackers = 0;
    html = html?.replace(TRACKER_RE, () => (trackers++, '')) ?? null;
    let hasRemoteContent = false;
    if (html && !allowRemote) {
      const s = stripRemote(html);
      html = s.html;
      hasRemoteContent = s.had;
    }
    const rnd = mulberry32(seed);
    return {
      id: m.id,
      tags: [...m.tags],
      subject: m.subject,
      from: { name: m.fromName, addr: m.fromAddr },
      // Meeting notes go to the whole team: a long To line (folded in the reader).
      // The morning newsletter goes out to everyone as Bcc: no To or Cc ("undisclosed recipients").
      to: md?.kind === 'brief'
        ? []
        : /notes from today/i.test(m.subject)
        ? [{ name: me.name, addr: me.addr }, ...PEOPLE.slice(0, 11).map((p) => ({ name: p.name, addr: p.addr }))]
        : m.to?.length
          ? m.to.map((a) => ({ ...a }))
          : [{ name: me.name, addr: me.addr }],
      cc: md?.cc && md.kind !== 'brief' ? [pick(rnd, PEOPLE), pick(rnd, PEOPLE)].map((p) => ({ name: p.name, addr: p.addr })) : [],
      date: m.date,
      html,
      text,
      attachments: (md?.attachments ?? []).map((a) => ({ ...a })),
      hasRemoteContent,
      trackers,
      remoteAllowed: loadsImages(m, true),
      senderDomain: own || fromUnverified ? null : senderDomainOf(m.fromAddr),
      senderUnverified: fromUnverified,
      senderOwn: own,
      senderCheck: senderCheckOf(m, own),
      spam: own ? null : folders.get(m.folderId)?.role === 'junk' ? 'folder' : spamFlagged(m.fromAddr) ? 'filter' : null,
      fromVouched: vouchedFor(m),
      unsubscribe: unsubscribeOffer(m),
      invite: inviteIn(m),
    };
  }

  /** A list's key, as the core's `list_key`: its List-Id in brackets, else the sender's address. */
  function listKey(m: MessageSummary): string {
    const id = listOf.get(m.id)?.listId;
    return id ? `<${id}>` : m.fromAddr.toLowerCase();
  }

  /** The invitation in a message, an hour from 10 on its day, with the user's last answer. */
  function inviteIn(m: MessageSummary): Invite | null {
    const i = inviteOf.get(m.id);
    if (!i) return null;
    const d = new Date();
    d.setDate(d.getDate() + i.day);
    d.setHours(10, 0, 0, 0);
    const at = (ms: number) => ({ date: null, at: ms / 1000, local: null, zone: null });
    const answered = inviteAnswers.filter((a) => a.message === m.id).pop()?.answer ?? null;
    return { ...i.invite, start: at(d.getTime()), end: at(d.getTime() + 3_600_000), answered };
  }

  /** The Unsubscribe button's offer, as the core's: none for the user's own mail or mail in
   *  Trash or Spam; one-click only where the list's signature was checked. */
  function unsubscribeOffer(m: MessageSummary): UnsubscribeOffer | null {
    const nl = listOf.get(m.id);
    const role = folders.get(m.folderId)?.role;
    if (!nl || isOwn(m) || role === 'trash' || role === 'junk') return null;
    const method = nl.https && nl.oneClick ? 'oneClick' : nl.mailto ? 'mailto' : 'link';
    const accountId = meta.get(m.id)?.accountId ?? 0;
    return {
      method,
      https: nl.https,
      mailto: nl.mailto ? decodeURIComponent(nl.mailto.slice('mailto:'.length).split('?')[0]!).split(',').join(', ') : null,
      listId: nl.listId,
      unsubscribed: unsubscribedLists.get(`${accountId}:${listKey(m)}`) ?? null,
    };
  }

  // `?mac` debug hook: window.__menu('search' | 'toggle-threaded' | 'toggle-scope' | 'add-account')
  // emits the native menu event the macOS build sends.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('mac')) {
    (window as unknown as { __menu: (id: MenuActionId) => void }).__menu = (id) => emit('menu-action', { id });
  }

  // For the UI tests (scripts/ui-tests.js).
  if (typeof window !== 'undefined') {
    const w = window as unknown as {
      __clickNotification: (subjectOrId: string | number, gone?: boolean) => boolean;
      __olderInConversation: (role: FolderRole) => { id: number; subject: string } | null;
      __busySync: (listMs: number, everyMs: number) => void;
      __stopBusySync: () => void;
      __newInboxMail: () => string;
      __chatArrival: (subject: string, text: string) => number | null;
      __chatEditNotStored: (subject: string) => number | null;
      __chatListReads: () => number;
      __countsChecked: () => void;
      __bodiesRead: () => number[];
      __bodiesAhead: () => number[];
      __bodyDelay: (ms: number) => void;
      __replyDelay: (ms: number) => void;
      __askClose: (quit: boolean) => boolean;
      __mcpAsk: (c: EventMap['mcp-confirm']) => Promise<boolean>;
      __pendingActions: (list: { accountId: number; commands: number }[]) => void;
      __failedSend: (message: string) => string;
      __sendFailed: (message: string) => void;
      __failSends: (message: string | null) => void;
    };
    // A message the first account's server refused to send, as the core leaves it: its copy in
    // Sent marked not sent, and the send-failed event. Returns its subject.
    w.__failedSend = (message) => {
      const acc = accounts[0]!;
      const sent = [...folders.values()].find((f) => f.accountId === acc.id && f.role === 'sent')!;
      const id = Date.now() * 10 + (++sendSeq % 10);
      const c: MessageSummary = {
        id: nextMsgId++,
        folderId: sent.id,
        subject: 'Lunch on Friday',
        fromName: acc.displayName,
        fromAddr: acc.email,
        date: Math.floor(Date.now() / 1000),
        snippet: 'Are you free for lunch on Friday?',
        unread: false,
        flagged: false,
        hasAttachments: false,
        hasBody: true,
        tags: [],
        answered: false,
        forwarded: false,
        sending: false,
        sendFailed: true,
        draftId: null,
        to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }],
      };
      meta.set(c.id, { kind: 'person', seed: c.id, accountId: acc.id, attachments: [], cc: false, threadId: c.id });
      downloaded.add(c.id);
      byId.set(c.id, c);
      folderMsgs.get(sent.id)?.unshift(c);
      recount(sent);
      failedSends.set(c.id, id);
      failReasons.set(id, message);
      const draft = {
        key: id,
        mode: 'new',
        accountId: acc.id,
        to: c.to,
        cc: [],
        bcc: [],
        showCc: false,
        subject: c.subject,
        html: `<p>${c.snippet}</p>`,
        replyingTo: null,
        forwarding: null,
        quoteHtml: null,
        fwdAttachments: [],
      };
      outgoing.set(id, {
        draft,
        timer: setTimeout(() => {}, 0),
        go: () => {
          if (failSends != null) {
            c.sendFailed = true;
            failedSends.set(c.id, id);
            failReasons.set(id, failSends);
          } else outgoing.delete(id);
          c.sending = false;
          recount(sent);
          emit('messages-changed', { folderIds: [sent.id] });
          emit('folders-changed', { accountId: acc.id });
          if (failSends != null) emit('send-failed', { accountId: acc.id, id, message: failSends });
          else emit('message-sent', { accountId: acc.id, id, message: null });
        },
        copy: () => {
          const list = folderMsgs.get(sent.id) ?? [];
          const i = list.indexOf(c);
          if (i >= 0) list.splice(i, 1);
          byId.delete(c.id);
          failedSends.delete(c.id);
          recount(sent);
          emit('messages-changed', { folderIds: [sent.id] });
          emit('folders-changed', { accountId: acc.id });
        },
      });
      emit('messages-changed', { folderIds: [sent.id] });
      emit('folders-changed', { accountId: acc.id });
      emit('send-failed', { accountId: acc.id, id, message });
      return c.subject;
    };
    // Just the event, as every window gets it.
    w.__sendFailed = (message) => emit('send-failed', { accountId: accounts[0]?.id ?? 0, id: 0, message });
    // Sends from now on refused by the server with `message` (null: they go again).
    w.__failSends = (message) => {
      failSends = message;
    };
    // Changes waiting to be sent, as the core would count them (the demo sends at once).
    w.__pendingActions = (list) => {
      pendingActions = list;
    };
    // An AI app asking (delete, send), as the core would: resolves with the user's answer.
    w.__mcpAsk = (c) =>
      new Promise((resolve) => {
        mcpAnswers.set(c.id, resolve);
        emit('mcp-confirm', c);
      });
    // Closing the window (or quitting) while an export runs, as the desktop app asks.
    w.__askClose = (quit) => {
      if (!exporting) return false;
      emit('confirm-close', { status: { accountId: exporting.accountId, done: exporting.done, total: exporting.total }, quit });
      return true;
    };
    // A long sync, as after days away: list reads slow, the Inboxes reported changed over and
    // over (bodies arriving).
    let busy: ReturnType<typeof setInterval> | undefined;
    w.__busySync = (listMs, everyMs) => {
      listDelay = listMs;
      const inboxes = [...folders.values()].filter((f) => f.role === 'inbox').map((f) => f.id);
      busy = setInterval(() => emit('messages-changed', { folderIds: inboxes }), everyMs);
    };
    w.__stopBusySync = () => {
      clearInterval(busy);
      listDelay = 0;
    };
    // New mail in the first account's Inbox; the newest one's subject.
    w.__chatArrival = (subject, text) => chatArrival?.(subject, text) ?? null;
    // The edit in the chat with this subject, its body not stored yet (as a chat opened before
    // a sync read it): what it edits isn't known until it is. Its id.
    w.__chatEditNotStored = (subject) => {
      const m = [...threads.values()].find((l) => l[0]?.subject === subject)?.find((x) => x.edits != null);
      if (!m) return null;
      editsOnceStored.set(m.id, m.edits!);
      delete m.edits;
      downloaded.delete(m.id);
      m.hasBody = false;
      m.snippet = null;
      return m.id;
    };
    w.__chatListReads = () => chatListReads;
    // A sync pass that found nothing new: "folders changed" for each account, as it says for its
    // counts every time.
    w.__countsChecked = () => accounts.forEach((a) => emit('folders-changed', { accountId: a.id }));
    w.__bodiesRead = () => [...bodiesRead];
    w.__bodiesAhead = () => [...bodiesAhead];
    w.__bodyDelay = (ms) => (bodyDelay = ms);
    w.__replyDelay = (ms) => (replyDelay = ms);
    w.__newInboxMail = () => {
      const acc = accounts[0]!;
      deliverNewMail(acc);
      const inbox = [...folders.values()].find((f) => f.accountId === acc.id && f.role === 'inbox')!;
      emit('messages-changed', { folderIds: [inbox.id] });
      return (folderMsgs.get(inbox.id) ?? [])[0]?.subject ?? '';
    };
    // A notification click for the newest Inbox message with this subject (or id), as the
    // desktop one does (the `open-message` event).
    // `gone`: as for a message deleted elsewhere since (the core found it nowhere).
    w.__clickNotification = (subjectOrId, gone) => {
      for (const f of folders.values()) {
        if (f.role !== 'inbox') continue;
        const m = (folderMsgs.get(f.id) ?? []).find((x) => x.subject === subjectOrId || x.id === subjectOrId);
        if (m) {
          emit('open-message', gone ? { folderId: f.id, id: null, gone: true } : { folderId: f.id, id: m.id });
          return true;
        }
      }
      return false;
    };
    // A read message, in the first account's folder with this role, that isn't the newest of its
    // conversation there (a conversation opens on its newest).
    w.__olderInConversation = (role) => {
      const f = [...folders.values()].find((x) => x.role === role);
      const list = f ? (folderMsgs.get(f.id) ?? []) : [];
      const newest = new Map<number, number>();
      for (const m of list) if (!newest.has(threadOf(m))) newest.set(threadOf(m), m.id);
      const m = list.find((x) => newest.get(threadOf(x)) !== x.id && !x.unread);
      return m ? { id: m.id, subject: m.subject } : null;
    };
  }

  const startEmpty = typeof location !== 'undefined' && new URLSearchParams(location.search).has('empty');
  const mockUpdate: UpdateStatus = {
    supported: typeof location !== 'undefined' && new URLSearchParams(location.search).has('updates'),
    checking: false,
    ready: null,
    checked: null,
    error: null,
    // `?flatpak`: a Flatpak, which doesn't update itself.
    flatpak: typeof location !== 'undefined' && new URLSearchParams(location.search).has('flatpak'),
  };
  // `?demo`: for screenshots (scripts/screenshots.js): no test samples, sync already done,
  // nothing arriving or changing on its own.
  const demo = typeof location !== 'undefined' && new URLSearchParams(location.search).has('demo');
  if (!startEmpty) {
    const g = createAccount('john.doe@example.com', 'John Doe', 'gmail', GMAIL_FOLDERS);
    const w = createAccount('john@example.org', 'Doe Works', 'imap', IMAP_FOLDERS);
    // `?shared`: a Microsoft 365 account too, with a shared mailbox opened through it.
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('shared')) {
      const m = createAccount('john@example.net', 'John Doe', 'outlook', SMALL_FOLDERS);
      const team = createAccount('team@example.net', 'team@example.net', 'outlook', SMALL_FOLDERS);
      team.sharedOf = m.id;
    }
    // Quoted-reply samples: single-message conversations near the top of the Inbox.
    {
      const inbox = [...folders.values()].find((f) => f.accountId === g.id && f.role === 'inbox');
      const list = inbox ? folderMsgs.get(inbox.id) ?? [] : [];
      const free = list.filter((m, i) => i >= 6 && !threads.has(threadOf(m)) && meta.get(m.id)?.kind === 'person');
      // (In the demo, `?picture` and `?quotes` ask for them.)
      const ask = new URLSearchParams(location.search);
      const samples = demo ? (ask.has('quotes') ? QUOTE_SAMPLES : ask.has('picture') ? [PICTURE_SAMPLE, FULL_WIDTH_SAMPLE, SIDEWAYS_SAMPLE, WINDOW_TALL_SAMPLE, PAGE_TALL_SAMPLE, FIXED_WIDTH_SAMPLE] : []) : QUOTE_SAMPLES;
      samples.forEach((qs, i) => {
        const m = free[i];
        if (!m) return;
        quoteSampleFor.set(m.id, qs);
        m.fromName = qs.from.name;
        m.fromAddr = qs.from.addr;
        m.subject = `Re: Quote test ${qs.label}`;
        m.snippet = (qs.text ?? qs.html ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
        m.hasAttachments = false;
        downloaded.add(m.id);
        m.hasBody = true;
        // Bring them right under the newest mail so they're easy to find.
        m.date = (list[1]?.date ?? m.date) - (i + 1) * 90;
      });
      // `?chat`: conversations that read like a chat (#131), each reply quoting the one before as
      // a different mail program would, for the chat view's screenshots and tests.
      if (new URLSearchParams(location.search).has('chat') && inbox) addChatSamples(g.id, inbox.id);
      if (new URLSearchParams(location.search).has('settingsmail')) {
        const rest = free.slice(samples.length);
        ([['mine', { name: 'John Doe', addr: 'john.doe@example.com' }], ['theirs', { name: 'Jane Doe', addr: 'jane.doe@example.com' }]] as const).forEach(
          ([which, who], i) => {
            const m = rest[i];
            const md = m && meta.get(m.id);
            if (!m || !md) return;
            settingsSamples[which] = m.id;
            m.fromName = who.name;
            m.fromAddr = who.addr;
            m.subject = 'Email settings';
            m.snippet = 'These are my Email settings: my accounts (without their passwords), signatures, tags, picture rules and options.';
            m.hasAttachments = true;
            md.attachments = [{ name: 'email-settings.json', mime: 'application/json', size: 2_310, index: 0, downloaded: true, openable: true }];
            downloaded.add(m.id);
            m.hasBody = true;
            m.date = (list[0]?.date ?? m.date) - (i + 1) * 30;
          },
        );
      }
      if (new URLSearchParams(location.search).has('invites')) {
        const rest = free.slice(samples.length + 14);
        INVITES.forEach((i, n) => {
          const m = rest[n];
          const md = m && meta.get(m.id);
          if (!m || !md) return;
          inviteOf.set(m.id, i);
          m.fromName = i.from.name ?? '';
          m.fromAddr = i.from.addr;
          m.subject = i.subject;
          m.snippet = i.invite.summary;
          m.hasAttachments = true;
          m.answered = false;
          m.forwarded = false;
          md.attachments = [{ name: 'invite.ics', mime: 'text/calendar', size: 1_240, index: 0, downloaded: true, openable: true }];
          downloaded.add(m.id);
          m.hasBody = true;
          m.date = (list[0]?.date ?? m.date) - (n + 1) * 50;
        });
      }
      if (new URLSearchParams(location.search).has('newsletters')) {
        // (After the settings samples' two, so both flags can be on.)
        const rest = free.slice(samples.length + 2);
        let k = 0;
        NEWSLETTERS.forEach((nl, n) => {
          nl.subjects.forEach((subject, i) => {
            const m = rest[k++];
            const md = m && meta.get(m.id);
            if (!m || !md) return;
            listOf.set(m.id, nl);
            m.fromName = nl.name;
            m.fromAddr = nl.addr;
            m.subject = subject;
            m.snippet = 'Hello John, here’s what’s new this week. Thanks for reading.';
            m.hasAttachments = false;
            m.unread = !nl.read[i];
            m.answered = false;
            m.forwarded = false;
            md.attachments = [];
            // (Not downloaded yet: the header shows before the message, as it would.)
            // The newest of each near the top, the others a few hours apart.
            m.date = (list[0]?.date ?? m.date) - (n + 1) * 45 - i * 6 * 3600;
          });
        });
        // One in Spam: no Unsubscribe there.
        const spam = [...folders.values()].find((f) => f.accountId === g.id && f.role === 'junk');
        const junk = spam ? folderMsgs.get(spam.id)?.[0] : undefined;
        if (junk) {
          listOf.set(junk.id, NEWSLETTERS[0]!);
          junk.fromName = NEWSLETTERS[0]!.name;
          junk.fromAddr = NEWSLETTERS[0]!.addr;
          junk.subject = 'This week: a letter from the spam folder';
          downloaded.add(junk.id);
          junk.hasBody = true;
        }
      }
      list.sort((x, y) => y.date - x.date);
      // A few tagged messages near the top so tags are visible right away.
      const tagSamples: string[][] = [['$label2', 'projectx'], ['$label1'], ['$label4', '$label1', '$label3', '$label5', 'projectx']];
      [2, 4, 9].forEach((i, k) => {
        const m = list[i];
        if (m) m.tags = tagSamples[k]!;
      });
    }
    const params = new URLSearchParams(location.search);
    if (demo) {
      setStatus(g.id, 'idle', null, 0, 0, null);
      setStatus(w.id, 'idle', null, 0, 0, null);
    } else {
      setTimeout(() => void simulateSync(g, 48_000, 'imap.gmail.com'), 300);
      if (params.has('error')) {
        // `?error`: the second account fails to connect (demonstrates the error footer row).
        setTimeout(() => setStatus(w.id, 'error', null, 0, 0, 'Connection to mail.example.org:993 timed out'), 900);
      } else if (params.has('limited')) {
        // `?limited`: the second account is refused for too many connections (amber, retrying).
        setTimeout(() => setStatus(w.id, 'limited', null, 0, 0, 'Too many simultaneous connections to this account. Other mail apps or devices are using the server\'s connection limit (Gmail allows 15 per account); retrying. Server said: [ALERT] Too many simultaneous connections. (Failure)'), 900);
      } else if (params.has('auth')) {
        setTimeout(() => setStatus(w.id, 'auth', null, 0, 0, 'The server rejected the password: [AUTHENTICATIONFAILED] Invalid credentials'), 900);
      } else {
        setTimeout(() => void simulateSync(w, 6_000, 'mail.example.org'), 900);
      }
    }
    if (!demo) setInterval(() => deliverNewMail(g), 25_000);
    if (params.has('many')) {
      // `?many`: four more accounts (six total) to exercise the status popover.
      const extra = ['ops@example.org', 'john@side-project.example', 'family@doe.example', 'jdoe@university.example'];
      extra.forEach((email, i) => {
        const acc = createAccount(email, email.split('@')[0] ?? email, 'imap', SMALL_FOLDERS);
        setTimeout(() => void simulateSync(acc, 1_200 + i * 900, `imap.${email.split('@')[1]}`), 1_200 + i * 700);
      });
    }
    // Periodic incremental syncs so the status footer keeps cycling through phases.
    if (!demo)
      setInterval(() => {
        if (statuses.get(g.id)?.phase === 'idle') void simulateSync(g, 1_500, 'imap.gmail.com');
      }, 20_000);
  }

  /** A message's headers in its source (the lines before the body's): also what search's
   *  Headers looks through. An invitation has a calendar's header. */
  function sourceHeaders(m: MessageSummary): string[] {
    const date = new Date(m.date * 1000).toUTCString();
    return [
      `Return-Path: <${m.fromAddr}>`,
      `Received: from mail.${m.fromAddr.split('@')[1] ?? 'example.com'} (mail.example.net [203.0.113.7])`,
      `\tby mx.example.com with ESMTPS id x1si2; ${date}`,
      `Authentication-Results: mx.example.com; spf=pass smtp.mailfrom=${m.fromAddr}; dkim=pass header.d=${m.fromAddr.split('@')[1] ?? ''}`,
      'X-Spam-Status: No, score=1.2',
      ...(/^lunch tomorrow/i.test(m.subject) ? ['X-Calendar-Event: eventCreated; calendar=work'] : []),
      `From: ${m.fromName ? `"${m.fromName}" ` : ''}<${m.fromAddr}>`,
      `Subject: ${m.subject}`,
      `Date: ${date}`,
      `Message-ID: <${m.id}@demo.example>`,
      'MIME-Version: 1.0',
    ];
  }

  // ---- quick search over sender / recipients / subject
  function runSearch(
    accountId: number | null,
    folderId: number | null,
    query: string,
    fields: SearchField[] | null,
    /** View options › Show (the core's ListFilter) */
    filter: ListFilter | null = null,
  ): MessageSummary[] {
    const shown = (m: MessageSummary) =>
      !filter ||
      (filter.keep ?? []).includes(m.id) ||
      ((filter.read == null || filter.read === !m.unread) && (!filter.flagged || m.flagged) && (!filter.attachments || m.hasAttachments));
    // No fields: all but the headers (as the core).
    const inField = (f: SearchField) => (!fields || fields.length === 0 ? f !== 'headers' : fields.includes(f));
    // OR, NOT and brackets as the core's `search::parse_query`: nothing for a query that names
    // nothing a message has.
    const tree = parseTree(query);
    if (!tree || !positive(tree)) return [];
    const out: MessageSummary[] = [];
    for (const f of folders.values()) {
      if ((accountId != null && f.accountId !== accountId) || (folderId != null && f.id !== folderId)) continue;
      // Every folder's, without Trash and Spam (the demo's messages are each in one folder).
      if (filter?.hideTrash && folderId == null && (f.role === 'trash' || f.role === 'junk')) continue;
      const acc = accounts.find((a) => a.id === f.accountId);
      const toTokens = tokenize(`${acc?.displayName ?? ''} ${acc?.email ?? ''}`);
      for (const m of folderMsgs.get(f.id) ?? []) {
        if (!shown(m)) continue;
        const fromT = tokenize(`${m.fromName} ${m.fromAddr}`);
        const subjT = tokenize(m.subject);
        // The demo's bodies are made from the snippet.
        const textT = tokenize(m.snippet ?? '');
        // Attachments: the demo's have no text, only names.
        const filesT = tokenize((meta.get(m.id)?.attachments ?? []).map((a) => a.name).join(' '));
        const headT = () => tokenize(sourceHeaders(m).join(' '));
        const matches = (t: Term) => {
          // A state, as the Show filter: one opened since stays.
          if (t.state) {
            if ((filter?.keep ?? []).includes(m.id)) return true;
            const on =
              t.state === 'starred' ? m.flagged : t.state === 'unread' ? m.unread : t.state === 'read' ? !m.unread : m.hasAttachments;
            return on;
          }
          const hit =
            t.field === 'tag'
              ? hasTag(m, t.raw)
              : t.field === 'from'
              ? fieldMatches(fromT, t.words)
              : t.field === 'to'
                ? fieldMatches(toTokens, t.words)
                : t.field === 'subject'
                  ? fieldMatches(subjT, t.words)
                  : t.field === 'body'
                    ? fieldMatches(textT, t.words)
                    : t.field === 'attachment'
                    ? fieldMatches(filesT, t.words)
                    : t.field === 'header'
                    ? fieldMatches(headT(), t.words)
                    : (inField('attachments') && fieldMatches(filesT, t.words)) ||
                      (inField('headers') && fieldMatches(headT(), t.words)) ||
                      (inField('sender') && fieldMatches(fromT, t.words)) ||
                      (inField('subject') && fieldMatches(subjT, t.words)) ||
                      (inField('recipients') && fieldMatches(toTokens, t.words)) ||
                      (inField('body') && fieldMatches(textT, t.words));
          return hit;
        };
        const holds = (n: QueryNode): boolean =>
          n.kind === 'term'
            ? matches(n.term)
            : n.kind === 'not'
              ? // (A state's NOT keeps an opened one too, as the core's.)
                n.node.kind === 'term' && n.node.term.state
                ? (filter?.keep ?? []).includes(m.id) || !matches(n.node.term)
                : !holds(n.node)
              : n.kind === 'and'
                ? n.parts.every(holds)
                : n.parts.some(holds);
        if (holds(tree)) out.push(m);
      }
    }
    return out.sort((a, b) => b.date - a.date);
  }

  // ---- `?archive` / `?archive=partial`: simulate another device archiving what you're reading.
  // ~3s after a conversation (or, in the flat list, a message) is opened from the Inbox, it is
  // moved to All Mail / Archive. `partial` archives only the conversation's newest Inbox
  // message, so the conversation stays (with fewer cards) when it has others in the Inbox.
  const archiveMode =
    typeof location !== 'undefined' ? new URLSearchParams(location.search).get('archive') : null;
  const archiveHandled = new Set<number>();
  function moveMessage(m: MessageSummary, to: Folder) {
    const from = folders.get(m.folderId);
    if (!from || from.id === to.id) return;
    const src = folderMsgs.get(from.id) ?? [];
    const i = src.indexOf(m);
    if (i >= 0) src.splice(i, 1);
    const dst = folderMsgs.get(to.id) ?? [];
    dst.push(m);
    dst.sort((a, b) => b.date - a.date);
    m.folderId = to.id;
    recount(from);
    recount(to);
    emit('messages-changed', { folderIds: [from.id, to.id] });
    emit('folders-changed', { accountId: from.accountId });
  }
  function archiveTarget(f: Folder | undefined) {
    if (!f || f.role !== 'inbox') return undefined;
    return [...folders.values()].find((x) => x.accountId === f.accountId && (x.role === 'all' || x.role === 'archive'));
  }
  function scheduleArchive(ms: MessageSummary[]) {
    if (archiveMode == null || ms.length === 0) return;
    const to = archiveTarget(folders.get(ms[0]!.folderId));
    if (!to) return;
    setTimeout(() => ms.forEach((m) => moveMessage(m, to)), 3000);
  }

  // ---- attachments: not-downloaded parts take ~700ms to fetch from the "server"
  const savedNames = new Map<string, number>();
  async function fetchAttachment(messageId: number, index: number): Promise<Attachment> {
    const a = meta.get(messageId)?.attachments.find((x) => x.index === index);
    if (!a) throw 'Attachment not found';
    if (!a.downloaded) {
      await sleep(700);
      a.downloaded = true;
    } else await sleep(60);
    return a;
  }

  // ---- message actions: local at once, "sent" after a 5 s undo window (read/star at once).
  // `?actionfail`: every queued action is rejected by the "server" and rolled back.
  const actionFail = typeof location !== 'undefined' && new URLSearchParams(location.search).has('actionfail');
  // `?dropstags`: the first account's server takes a tag and drops it (QQ Mail), as the core
  // finds when it reads the tag back: put back, said, and no tags for that account after.
  const dropsTags = typeof location !== 'undefined' && new URLSearchParams(location.search).has('dropstags');
  let nextOpId = 1;
  const pendingOps = new Map<number, { rollback: () => void; timer: ReturnType<typeof setTimeout> }>();
  /** Moved or copied to another account (#107): copies of these in `target`, as its sync finds them. */
  function arriveIn(target: Folder, ms: MessageSummary[]) {
    const list = folderMsgs.get(target.id) ?? [];
    for (const m of ms) {
      const c: MessageSummary = { ...m, id: nextMsgId++, folderId: target.id };
      const was = meta.get(m.id);
      if (was) meta.set(c.id, { ...was, accountId: target.accountId, threadId: c.id });
      byId.set(c.id, c);
      list.push(c);
    }
    list.sort((a, b) => b.date - a.date);
    folderMsgs.set(target.id, list);
    recount(target);
    emit('messages-changed', { folderIds: [target.id] });
    emit('folders-changed', { accountId: target.accountId });
  }

  function roleFolder(accountId: number, ...roles: FolderRole[]) {
    for (const r of roles) {
      const f = [...folders.values()].find((x) => x.accountId === accountId && x.role === r);
      if (f) return f;
    }
    return undefined;
  }
  /** What a message sorts and groups by: its sender or (first) recipient as shown, case
   *  aside; nobody last. (The core's `sort::key`, near enough.) */
  function sortShown(m: MessageSummary, sort: ListSort): string {
    if (sort === 'from') return (m.fromName || m.fromAddr).trim();
    const me = accounts.find((a) => a.id === meta.get(m.id)?.accountId);
    return me ? me.displayName || me.email : '';
  }
  const sortKey = (m: MessageSummary, sort: ListSort) => sortShown(m, sort).toLowerCase() || '\u{10FFFF}';
  /** The folder's messages its list filter lets through (the core's ListFilter), newest first. */
  function filteredIn(folderId: number, f: ListFilter | undefined, threaded: boolean): MessageSummary[] {
    const list = folderMsgs.get(folderId) ?? [];
    if (!f || (f.read == null && !f.flagged && !f.attachments)) return list;
    return list.filter(
      (m) =>
        (f.keep ?? []).includes(threaded ? threadOf(m) : m.id) ||
        ((f.read == null || f.read === !m.unread) && (!f.flagged || m.flagged) && (!f.attachments || m.hasAttachments)),
    );
  }
  /** The folder's messages in `sort`'s order (by date: as kept, newest first). */
  function sortedIn(folderId: number, sort: ListSort, f?: ListFilter): MessageSummary[] {
    return sortResults(filteredIn(folderId, f, false), sort);
  }
  /** Messages (newest first) in `sort`'s order, newest first within each key. */
  function sortResults(list: MessageSummary[], sort: ListSort): MessageSummary[] {
    if (sort === 'received') return list;
    if (sort === 'size') {
      return list
        .map((m, i) => ({ m, i }))
        .sort((a, b) => (b.m.size ?? 0) - (a.m.size ?? 0) || a.i - b.i)
        .map((x) => x.m);
    }
    const keyed = list.map((m, i) => ({ m, i, k: sortKey(m, sort) }));
    keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i));
    return keyed.map((x) => x.m);
  }

  /** A message's (or with `threaded`, a conversation's) row in the folder's list. */
  function indexIn(folderId: number, id: number, threaded: boolean, sort: ListSort = 'received', f?: ListFilter): number | null {
    const list = threaded ? filteredIn(folderId, f, true) : sortedIn(folderId, sort, f);
    if (!threaded) {
      const i = list.findIndex((m) => m.id === id);
      return i >= 0 ? i : null;
    }
    // Same ordering as list_threads: threads by their newest message in this folder.
    const seen = new Set<number>();
    let n = 0;
    for (const m of list) {
      const tid = threadOf(m);
      if (seen.has(tid)) continue;
      if (tid === id) return n;
      seen.add(tid);
      n++;
    }
    return null;
  }

  /** Move (or with `to` null, delete) messages; returns a rollback. Emits once. */
  function relocate(ms: MessageSummary[], to: Folder | null): () => void {
    const moved: { m: MessageSummary; from: Folder }[] = [];
    const touched = new Set<number>();
    for (const m of ms) {
      const from = folders.get(m.folderId);
      if (!from || from.id === to?.id) continue;
      const src = folderMsgs.get(from.id) ?? [];
      const i = src.indexOf(m);
      if (i >= 0) src.splice(i, 1);
      if (to) {
        const dst = folderMsgs.get(to.id) ?? [];
        dst.push(m);
        dst.sort((a, b) => b.date - a.date);
        m.folderId = to.id;
        touched.add(to.id);
      } else byId.delete(m.id);
      touched.add(from.id);
      moved.push({ m, from });
    }
    const changed = () => {
      for (const id of touched) {
        const f = folders.get(id);
        if (f) recount(f);
      }
      if (touched.size) {
        emit('messages-changed', { folderIds: [...touched] });
        const acc = folders.get([...touched][0]!)?.accountId;
        if (acc != null) emit('folders-changed', { accountId: acc });
      }
    };
    changed();
    return () => {
      for (const { m, from } of moved) {
        if (m.folderId !== from.id || !byId.has(m.id)) {
          const cur = folders.get(m.folderId);
          if (cur && byId.has(m.id)) {
            const l = folderMsgs.get(cur.id) ?? [];
            const i = l.indexOf(m);
            if (i >= 0) l.splice(i, 1);
          }
          byId.set(m.id, m);
          const dst = folderMsgs.get(from.id) ?? [];
          dst.push(m);
          dst.sort((a, b) => b.date - a.date);
          m.folderId = from.id;
        }
      }
      changed();
    };
  }

  async function applyAction(action: Action, ids: number[], folderId: number): Promise<ActionResult> {
    let ms = ids.map((id) => byId.get(id)).filter((m): m is MessageSummary => !!m);
    // (Those only here go at once, with nothing for the server.)
    let dropped = false;
    // The copy in Sent of a message the server refused is only here: deleting it drops the
    // message (as the core's apply_action does).
    if (action.kind === 'trash' || action.kind === 'deleteForever') {
      for (const m of ms.filter((x) => failedSends.has(x.id))) {
        const o = failedSends.get(m.id)!;
        failedSends.delete(m.id);
        outgoing.get(o)?.copy?.();
        outgoing.delete(o);
      }
      for (const m of ms) {
        const qid = scheduledOf(m.id);
        if (qid != null) takeBackScheduled(qid);
      }
      // A draft written here isn't on the server yet: deleted, it's gone (one it takes the place
      // of stays in Trash).
      const written = ms.filter((m) => m.draftId != null && draftCopies.get(m.draftId)?.m === m);
      if (written.length) {
        const all = loadMockDrafts();
        for (const m of written) delete all[m.draftId!];
        storeMockDrafts(all);
        syncDraftCopies();
      }
      dropped = ms.some((m) => !byId.has(m.id));
      ms = ms.filter((m) => byId.has(m.id));
      if (ms.length === 0) return { opId: null, undoable: false, changed: dropped };
    }
    if ((action.kind === 'archive' || action.kind === 'move' || action.kind === 'spam') && ms.some((m) => m.sendAt)) {
      throw 'A message to be sent later stays in Drafts until then: edit it to stop it going out, or delete it.';
    }
    const ctx = folders.get(folderId) ?? (ms[0] ? folders.get(ms[0].folderId) : undefined);
    if (!ctx || ms.length === 0) return { opId: null, undoable: false, changed: false };
    const acc = accounts.find((a) => a.id === ctx.accountId);
    const flagChange = (fn: (m: MessageSummary) => void) => {
      const touched = new Set<number>();
      for (const m of ms) {
        fn(m);
        touched.add(m.folderId);
      }
      for (const id of touched) {
        const f = folders.get(id);
        if (f) recount(f);
      }
      emit('messages-changed', { folderIds: [...touched] });
      emit('folders-changed', { accountId: ctx.accountId });
      return { opId: null, undoable: false, changed: true };
    };
    let target: Folder | null | undefined;
    switch (action.kind) {
      case 'read':
        return flagChange((m) => (m.unread = false));
      case 'unread':
        return flagChange((m) => (m.unread = true));
      case 'flag':
        return flagChange((m) => (m.flagged = true));
      case 'unflag':
        return flagChange((m) => (m.flagged = false));
      case 'snooze': {
        const until = action.until;
        return flagChange((m) => (m.snoozedUntil = until));
      }
      case 'unsnooze':
        return flagChange((m) => (m.snoozedUntil = null));
      case 'tag': {
        const k = action.keyword;
        const set = (on: boolean) =>
          flagChange((m) => {
            m.tags = on ? (m.tags.includes(k) ? m.tags : [...m.tags, k]) : m.tags.filter((x) => x !== k);
          });
        const r = set(action.on);
        if (action.on && dropsTags && acc && acc.id === accounts[0]?.id) {
          setTimeout(() => {
            acc.keywords = false;
            set(false);
            emit('action-failed', {
              message:
                "The server didn't accept the change, so it was undone: this account's mail server took the tag but didn't keep it, so it can't keep tags or snooze times (it says it does, but drops them)",
              code: 'keywordsNotKept',
            });
          }, 300);
        }
        return r;
      }
      case 'archive':
        target = acc?.provider === 'gmail' ? roleFolder(ctx.accountId, 'all') : roleFolder(ctx.accountId, 'archive');
        if (!target) throw 'This account has no Archive folder';
        break;
      case 'trash':
        target = roleFolder(ctx.accountId, 'trash');
        if (!target) throw 'This account has no Trash folder';
        break;
      case 'spam':
        target = roleFolder(ctx.accountId, 'junk');
        if (!target) throw 'This account has no Spam folder';
        break;
      case 'notSpam':
        target = roleFolder(ctx.accountId, 'inbox');
        break;
      case 'move':
        target = folders.get(action.targetFolderId);
        if (!target || target.accountId !== ctx.accountId || !target.selectable) throw 'Unknown folder';
        break;
      case 'deleteForever':
        if (ctx.role !== 'trash' && ctx.role !== 'junk') throw 'Delete forever only works in Trash or Spam';
        target = null;
        break;
    }
    const affected = ms.filter((m) => target === null || m.folderId !== target!.id);
    if (affected.length === 0) return { opId: null, undoable: false, changed: dropped };
    const rollback = relocate(affected, target ?? null);
    const opId = nextOpId++;
    const timer = setTimeout(() => {
      pendingOps.delete(opId);
      // The server has no copy of a message still being sent, or never sent: it can't move it.
      if (actionFail || affected.some((m) => m.sending || m.sendFailed)) {
        rollback();
        emit('action-failed', { message: `The server rejected the change (${affected.length} message${affected.length === 1 ? '' : 's'}); it was rolled back` });
      }
    }, 5000);
    pendingOps.set(opId, { rollback, timer });
    return { opId, undoable: true, changed: true };
  }

  // ---- tags (Thunderbird-compatible keywords; definitions are local)
  const tagDefs: TagDef[] = [
    { keyword: '$label1', name: 'Important', color: '#FF0000', position: 0, defined: true },
    { keyword: '$label2', name: 'Work', color: '#FF9900', position: 1, defined: true },
    { keyword: '$label3', name: 'Personal', color: '#009900', position: 2, defined: true },
    { keyword: '$label4', name: 'To Do', color: '#3333FF', position: 3, defined: true },
    { keyword: '$label5', name: 'Later', color: '#993399', position: 4, defined: true },
  ];
  function hasTag(m: MessageSummary, raw: string): boolean {
    const want = norm(raw.trim());
    return m.tags.some((k) => norm(k) === want || norm(tagDefs.find((d) => d.keyword === k)?.name ?? '') === want);
  }
  function listTags(): TagDef[] {
    const seen = new Set<string>();
    for (const m of byId.values()) for (const k of m.tags) seen.add(k);
    const out = [...tagDefs].sort((a, b) => a.position - b.position).map((d) => ({ ...d }));
    let p = out.length;
    for (const k of [...seen].sort()) {
      if (tagDefs.some((d) => d.keyword === k)) continue;
      out.push({ keyword: k, name: k, color: '#8E8E93', position: p++, defined: false });
    }
    return out;
  }

  const latency = () => sleep(8 + Math.random() * 25);
  /** A server draft a draft here was opened from: to Trash, while it's still in Drafts. */
  const retireReplaced = (id: number | null | undefined) => {
    const qid = id == null ? undefined : scheduledOf(id);
    if (qid != null) return void takeBackScheduled(qid);
    const m = id == null ? undefined : byId.get(id);
    if (m && folders.get(m.folderId)?.role === 'drafts') applyAction({ kind: 'trash' }, [m.id], m.folderId);
  };
  /** Extra time a list read takes (tests: a database busy with a long sync), after reading, as
   *  the core's: its answer is what was there when it was asked. */
  let listDelay = 0;

  const forgotten = new Set<string>();
  let exporting: { accountId: number; done: number; total: number; cancel: boolean } | null = null;
  // Quitting, as the desktop app would end: counted, for the tests (a page can't end itself).
  const quitNow = () => {
    const w = window as unknown as { __quits?: number };
    w.__quits = (w.__quits ?? 0) + 1;
  };
  let mailDefault = false;
  const handlers: { [K in CommandName]: (args: CommandMap[K]['args']) => Promise<CommandMap[K]['ret']> } = {
    async list_accounts() {
      await latency();
      // Removed in another page (Settings' window): gone here too.
      const removed = JSON.parse(localStorage.getItem('mock.removedAccounts') ?? '[]') as number[];
      for (const id of removed) {
        const i = accounts.findIndex((a) => a.id === id);
        if (i >= 0) accounts.splice(i, 1);
        for (const f of [...folders.values()]) if (f.accountId === id) folders.delete(f.id);
      }
      // Imported in another page: here too.
      const imported = localStorage.getItem(MOCK_IMPORTED);
      if (imported) importSettings(JSON.parse(imported) as string[]);
      // Muted in another page (Settings' window) too: kept where every page sees it.
      const muted = mutedAccounts();
      // `mock.mailGraph`: addresses of accounts whose mail goes through Microsoft Graph (#107),
      // besides those switched to it here.
      const graphMail = JSON.parse(localStorage.getItem('mock.mailGraph') ?? '[]') as string[];
      for (const a of accounts) if (graphMail.includes(a.email)) a.mailGraph = true;
      return accounts.map((a) => ({ ...a, muted: muted.includes(a.id) }));
    },
    async add_account(a: AddAccountArgs) {
      await sleep(1100);
      const email = a.email.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw 'Invalid email address';
      if (!a.password || a.password === 'wrong') {
        throw 'Authentication failed: [AUTHENTICATIONFAILED] Invalid credentials (Failure)';
      }
      if (accounts.some((x) => x.email === email)) throw `Account ${email} already exists`;
      const domain = email.split('@')[1]?.toLowerCase() ?? '';
      const provider: Provider =
        domain === 'gmail.com' || domain === 'googlemail.com'
          ? 'gmail'
          : /outlook|hotmail|live\.com/.test(domain)
            ? 'outlook'
            : 'imap';
      // The outgoing server: the one typed, tried; else, as the core finds one by trying the
      // usual ones, `mail.<domain>` (a domain with "nosmtp" in it plays a server where none is).
      const smtpHost = a.smtpHost?.trim();
      if (smtpHost?.includes('wrong')) throw `Couldn't use the outgoing server ${smtpHost}:${a.smtpPort ?? 465}: The server turned down the sign-in (535 5.7.8 Authentication failed).`;
      const acc = createAccount(email, a.displayName?.trim() || email.split('@')[0] || email, provider, SMALL_FOLDERS);
      if (smtpHost) smtpOf.set(acc.id, { host: smtpHost, port: a.smtpPort ?? 465 });
      else if (provider === 'imap' && !domain.includes('nosmtp')) smtpOf.set(acc.id, { host: `mail.${domain}`, port: 465 });
      void simulateSync(acc, 2_400, a.imapHost || `imap.${domain}`);
      emit('folders-changed', { accountId: acc.id });
      return { ...acc };
    },
    async detect_provider({ email }) {
      await sleep(150);
      const domain = email.split('@')[1]?.trim().toLowerCase() ?? '';
      if (!domain.includes('.')) return null;
      if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
      // outlook.com and friends by name; `ms.example` plays a Microsoft 365 domain (found by MX).
      if (/^(outlook|hotmail|live|msn)\./.test(domain) || domain === 'ms.example') return 'outlook';
      return 'imap';
    },
    async add_microsoft_account({ loginHint, displayName }) {
      // Plays the browser sign-in: a few seconds, cancellable.
      const ok = await new Promise<boolean>((resolve) => {
        signInCancel = () => resolve(false);
        setTimeout(() => resolve(true), 3000);
      });
      signInCancel = null;
      if (!ok) throw 'Sign-in canceled.';
      const email = (loginHint ?? '').trim() || 'john.doe@outlook.com';
      if (accounts.some((x) => x.email === email)) throw `Account ${email} already exists`;
      const acc = createAccount(email, displayName?.trim() || email, 'outlook', SMALL_FOLDERS);
      // Its mail through Microsoft Graph, as the core adds one; `?nograph`: an organization that
      // doesn't allow Graph for the app, so it's over IMAP.
      if (!new URLSearchParams(location.search).has('nograph')) {
        acc.graph = true;
        acc.mailGraph = true;
      }
      void simulateSync(acc, 2_400, 'outlook.office365.com');
      emit('folders-changed', { accountId: acc.id });
      return { ...acc };
    },
    async microsoft_sign_in_again({ accountId }) {
      await sleep(2000);
      setStatus(accountId, 'idle', null, 0, 0, null);
    },
    async add_google_account({ loginHint, displayName }) {
      if (!googleLoad().clientId && !googleLoad().builtIn) throw 'Add your Google client ID and secret first.';
      const ok = await new Promise<boolean>((resolve) => {
        signInCancel = () => resolve(false);
        setTimeout(() => resolve(true), 1500);
      });
      signInCancel = null;
      if (!ok) throw 'Sign-in canceled.';
      const email = (loginHint ?? '').trim() || 'john.doe@gmail.com';
      const known = accounts.find((x) => x.email === email);
      if (known) {
        known.auth = 'google';
        return { ...known };
      }
      const acc = createAccount(email, displayName?.trim() || email, 'gmail', SMALL_FOLDERS);
      acc.auth = 'google';
      void simulateSync(acc, 2_400, 'imap.gmail.com');
      emit('folders-changed', { accountId: acc.id });
      return { ...acc };
    },
    async google_sign_in({ accountId }) {
      const acc = accounts.find((x) => x.id === accountId);
      if (!acc || acc.provider !== 'gmail') throw 'Only Gmail and Google Workspace accounts sign in with Google.';
      if (!googleLoad().clientId && !googleLoad().builtIn) throw 'Add your Google client ID and secret first.';
      const ok = await new Promise<boolean>((resolve) => {
        signInCancel = () => resolve(false);
        setTimeout(() => resolve(true), 1500);
      });
      signInCancel = null;
      if (!ok) throw 'Sign-in canceled.';
      acc.auth = 'google';
      setStatus(accountId, 'idle', null, 0, 0, null);
    },
    async cancel_sign_in() {
      signInCancel?.();
    },
    async list_folders({ accountId }) {
      await latency();
      return [...folders.values()].filter((f) => f.accountId === accountId).map((f) => ({ ...f, path: [...f.path] }));
    },
    async list_item_ids({ folderId, threaded, sort, filter, offset, limit }) {
      await sleep(3);
      if (!threaded) return sortedIn(folderId, sort ?? 'received', filter).slice(offset, offset + limit).map((m) => m.id);
      const order: number[] = [];
      const seen = new Set<number>();
      for (const m of filteredIn(folderId, filter, true)) {
        const tid = threadOf(m);
        if (!seen.has(tid)) {
          seen.add(tid);
          order.push(tid);
        }
      }
      return order.slice(offset, offset + limit);
    },
    async sender_icon({ addr, scope, vouched }) {
      await sleep(20);
      // A Google contact's own photo comes first.
      const a = addr.trim().toLowerCase();
      for (const c of cardsLoad()) {
        const own = cardPhotos()[c.id];
        const photo = c.emails.some((e) => e.toLowerCase() === a) ? (own === undefined ? contactPhoto(c) : own) : null;
        if (photo) return photo;
      }
      // Contacts' photos only: no logos. (The demo has no "written to" bookkeeping: its
      // companies count as known.) Nor on mail its domain didn't vouch for, as in the core.
      if (scope === 'contacts' || !vouched) return null;
      // Companies in the demo have a logo (made up here); people and free mail don't.
      const LOGOS: Record<string, [string, string]> = {
        'github.com': ['#24292f', 'G'],
        'linear.app': ['#5e6ad2', 'L'],
        'invoicely.io': ['#0f9d58', 'I'],
        'figma.com': ['#a259ff', 'F'],
        'parcelco.shop': ['#ff5a36', 'P'],
        'morningbrief.news': ['#111827', 'M'],
        'lumengoods.com': ['#b45309', 'L'],
        'northwind-air.com': ['#0369a1', 'N'],
        'fieldnotes.email': ['#15803d', 'F'],
      };
      const domain = addr.split('@')[1]?.toLowerCase() ?? '';
      const logo = LOGOS[domain];
      if (!logo) return null;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${logo[0]}"/><text x="16" y="22" text-anchor="middle" font-family="Helvetica,Arial" font-weight="700" font-size="18" fill="#fff">${logo[1]}</text></svg>`;
      return `data:image/svg+xml;base64,${btoa(svg)}`;
    },
    async sender_folders({ messageIds }) {
      await sleep(3);
      const first = byId.get(messageIds[0] ?? -1);
      if (!first) return [];
      const acct = folders.get(first.folderId)?.accountId;
      const senders = new Set(messageIds.map((id) => byId.get(id)?.fromAddr.toLowerCase()).filter(Boolean));
      const out: { folderId: number; count: number }[] = [];
      for (const [folderId, list] of folderMsgs) {
        if (folders.get(folderId)?.accountId !== acct) continue;
        const count = list.filter((m) => senders.has(m.fromAddr.toLowerCase())).length;
        if (count) out.push({ folderId, count });
      }
      return out.sort((a, b) => b.count - a.count);
    },
    async selection_info({ folderId, items, threaded }) {
      // `mock.selectionDelay` (ms): a slow answer, as from a busy core.
      await sleep(Number(localStorage.getItem('mock.selectionDelay')) || 3);
      const want = new Set(items);
      const ms = (folderMsgs.get(folderId) ?? []).filter((m) => want.has(threaded ? threadOf(m) : m.id));
      const now = Date.now() / 1000;
      const snoozes = ms.map((m) => m.snoozedUntil ?? 0).filter((t) => t > now);
      return {
        ids: ms.map((m) => m.id),
        anyUnread: ms.some((m) => m.unread),
        allFlagged: ms.length > 0 && ms.every((m) => m.flagged),
        tagSets: ms.map((m) => m.tags ?? []),
        snoozedUntil: snoozes.length ? Math.max(...snoozes) : null,
        size: ms.reduce((n, m) => n + (m.size ?? 0), 0),
        subjects: ms.map((m) => m.subject),
        sizes: ms.map((m) => m.size ?? 0),
      };
    },
    async create_folder({ accountId, parentId, name }) {
      if (parentId == null) gmailReserved(accountId, name);
      await sleep(250);
      const parent = parentId == null ? null : folders.get(parentId);
      if (parentId != null && !parent) throw new Error('no such folder');
      const n = name.trim();
      if (!n) throw new Error('Give the folder a name.');
      if (n.includes('/')) throw new Error('A folder\'s name can\'t have "/" in it (it separates folders on this server).');
      const base = parent?.path ?? [];
      const clash = [...folders.values()].find(
        (f) => f.accountId === accountId && f.path.length === base.length + 1 && base.every((p, i) => f.path[i] === p) && f.path[base.length]?.toLowerCase() === n.toLowerCase(),
      );
      if (clash) throw new Error(`There's already a folder called “${clash.path[base.length]}” there.`);
      const f: Folder = { id: nextFolderId++, accountId, path: [...base, n], displayName: n, role: null, selectable: true, total: 0, unread: 0, syncedCount: 0, unsent: 0, scheduled: 0 };
      folders.set(f.id, f);
      folderMsgs.set(f.id, []);
      emit('folders-changed', { accountId });
      return f.id;
    },
    async delete_folder({ folderId, seen }) {
      await sleep(250);
      const f = folders.get(folderId);
      if (!f) throw new Error('no such folder');
      if (f.role || f.path[0] === '[Gmail]') throw new Error(`${f.displayName} can't be deleted.`);
      const doomed = [...folders.values()].filter((g) => g.accountId === f.accountId && g.path.length >= f.path.length && f.path.every((p, i) => g.path[i] === p));
      // Outside Gmail, into Trash (renamed there, "Work 2" if it has a "Work"), as the core does.
      const gmail = accounts.find((a) => a.id === f.accountId)?.provider === 'gmail';
      const trash = [...folders.values()].find((t) => t.accountId === f.accountId && t.role === 'trash');
      const inTrash = !!trash && f.path.length > trash.path.length && trash.path.every((p, i) => f.path[i] === p);
      if (!gmail && trash && !inTrash) {
        const leaf = f.path[f.path.length - 1] ?? 'Folder';
        const taken = (n: string) =>
          [...folders.values()].some((g) => g.accountId === f.accountId && g.path.length === trash.path.length + 1 && trash.path.every((p, i) => g.path[i] === p) && g.path[trash.path.length]?.toLowerCase() === n.toLowerCase());
        let name = leaf;
        for (let k = 2; taken(name); k++) name = `${leaf} ${k}`;
        const depth = f.path.length;
        for (const g of doomed) {
          g.path = [...trash.path, name, ...g.path.slice(depth)];
          g.displayName = g.path[g.path.length - 1] ?? g.displayName;
        }
        emit('folders-changed', { accountId: f.accountId });
        return { deleted: true, messages: 0, trashed: true, kept: true };
      }
      const messages = doomed.reduce((n, g) => n + (folderMsgs.get(g.id)?.length ?? 0), 0);
      if (messages > seen) return { deleted: false, messages, trashed: false, kept: false };
      for (const g of doomed) {
        folders.delete(g.id);
        folderMsgs.delete(g.id);
      }
      emit('folders-changed', { accountId: f.accountId });
      return { deleted: true, messages, trashed: false, kept: false };
    },
    async move_folder({ folderId, parentId, name }) {
      await sleep(250);
      const f = folders.get(folderId);
      if (!f) throw new Error('no such folder');
      const parent = parentId == null ? null : folders.get(parentId);
      const base = parent?.path ?? [];
      const old = [...f.path];
      for (const g of folders.values()) {
        if (g.accountId === f.accountId && g.path.length >= old.length && old.every((p, i) => g.path[i] === p)) {
          g.path = [...base, name, ...g.path.slice(old.length)];
          g.displayName = g.path[g.path.length - 1] ?? g.displayName;
        }
      }
      emit('folders-changed', { accountId: f.accountId });
    },
    async rename_folder({ folderId, name }) {
      await sleep(250);
      const f = folders.get(folderId);
      if (!f) throw new Error('no such folder');
      if (f.role || f.path[0] === '[Gmail]') throw new Error(`${f.displayName} can't be renamed.`);
      if (f.path.length === 1) gmailReserved(f.accountId, name);
      const n = name.trim();
      if (!n) throw new Error('Give the folder a name.');
      if (n.includes('/')) throw new Error('A folder\'s name can\'t have "/" in it (it separates folders on this server).');
      const depth = f.path.length - 1;
      const clash = [...folders.values()].find(
        (g) => g.id !== f.id && g.accountId === f.accountId && g.path.length === f.path.length && f.path.slice(0, depth).every((p, i) => g.path[i] === p) && g.path[depth]?.toLowerCase() === n.toLowerCase(),
      );
      if (clash) throw new Error(`There's already a folder called “${clash.path[depth]}” there.`);
      const old = [...f.path];
      for (const g of folders.values()) {
        if (g.accountId === f.accountId && g.path.length >= old.length && old.every((p, i) => g.path[i] === p)) {
          g.path = [...g.path.slice(0, depth), n, ...g.path.slice(depth + 1)];
          if (!g.role) g.displayName = g.path[g.path.length - 1] ?? g.displayName;
        }
      }
      emit('folders-changed', { accountId: f.accountId });
    },
    async mark_folder_read({ folderId }) {
      await sleep(3);
      const unread = (folderMsgs.get(folderId) ?? []).filter((m) => m.unread);
      const touched = new Set<number>([folderId]);
      for (const m of unread) {
        m.unread = false;
        // Every copy of it (a conversation's messages are one object per folder here).
        for (const c of threads.get(threadOf(m)) ?? []) if (c.id === m.id) touched.add(c.folderId);
      }
      for (const id of touched) {
        const f = folders.get(id);
        if (f) recount(f);
      }
      emit('messages-changed', { folderIds: [...touched] });
      const f = folders.get(folderId);
      if (f) emit('folders-changed', { accountId: f.accountId });
      return unread.length;
    },
    async open_folder() {
      await latency();
    },
    async list_messages({ folderId, offset, limit, sort, filter }) {
      await latency();
      // For the UI tests: which pages a list fetched.
      ((globalThis as { __listed?: number[] }).__listed ??= []).push(offset);
      const list = sortedIn(folderId, sort ?? 'received', filter);
      const page = {
        total: list.length,
        messages: list.slice(offset, offset + limit).map((m) => ({ ...m, elsewhere: elsewhereOf(folderId, m.id), fromVouched: vouchedFor(m), senderFailed: !isOwn(m) && forged(m.fromAddr) })),
      };
      if (listDelay) await sleep(listDelay);
      return page;
    },
    async search_messages({ accountId, folderId, query, offset, limit, fields, filter, sort }) {
      await latency();
      const key = `${accountId}|${folderId}|${query}|${fields?.join(',') ?? ''}|${JSON.stringify(filter ?? null)}|${sort ?? 'received'}`;
      if (searchCache?.key !== key) searchCache = { key, results: sortResults(runSearch(accountId, folderId, query, fields, filter ?? null), sort ?? 'received') };
      const results = searchCache.results;
      // What leaving out Trash and Spam left out.
      const hiddenTrash =
        filter?.hideTrash && folderId == null
          ? runSearch(accountId, folderId, query, fields, { ...filter, hideTrash: false }).length - results.length
          : 0;
      return { total: results.length, messages: results.slice(offset, offset + limit).map((m) => ({ ...m, fromVouched: vouchedFor(m), senderFailed: !isOwn(m) && forged(m.fromAddr) })), hiddenTrash };
    },
    async search_index_of({ accountId, folderId, query, fields, filter, sort, id }) {
      await latency();
      const i = sortResults(runSearch(accountId, folderId, query, fields, filter ?? null), sort ?? 'received').findIndex((m) => m.id === id);
      return i < 0 ? null : i;
    },
    async search_ids({ accountId, folderId, query, fields, filter, sort, offset, limit }) {
      await latency();
      const results = sortResults(runSearch(accountId, folderId, query, fields, filter ?? null), sort ?? 'received');
      return results.slice(offset, offset + limit).map((m) => m.id);
    },
    async result_folders({ ids, folderId }) {
      await sleep(3);
      const out: [number, number][] = [];
      for (const id of ids) {
        const holding = [...folders.values()].filter((f) => (folderMsgs.get(f.id) ?? []).some((m) => m.id === id));
        const f = folderId != null ? holding.find((h) => h.id === folderId) : (holding.find((h) => h.role === 'inbox') ?? holding[0]);
        if (f) out.push([id, f.id]);
      }
      return out;
    },
    async list_threads({ folderId, offset, limit, scope, includeTrash, filter }) {
      await latency();
      const list = filteredIn(folderId, filter, true);
      const order: number[] = [];
      const newest = new Map<number, MessageSummary>();
      for (const m of list) {
        const tid = threadOf(m);
        if (!newest.has(tid)) {
          newest.set(tid, m);
          order.push(tid);
        }
      }
      const page = {
        total: order.length,
        threads: order
          .slice(offset, offset + limit)
          .map((tid) => ({ ...threadSummary(tid, folderId, newest.get(tid)!, scope, includeTrash), elsewhere: elsewhereOf(folderId, newest.get(tid)!.id) })),
      };
      if (listDelay) await sleep(listDelay);
      return page;
    },
    async get_thread({ threadId, folderId, scope, includeTrash }) {
      await latency();
      const shown = selectMembers(threadId, folderId, scope, includeTrash);
      if (archiveMode != null && !archiveHandled.has(threadId) && folders.get(folderId)?.role === 'inbox') {
        archiveHandled.add(threadId);
        const members = threadMembers(threadId);
        members.forEach((m) => archiveHandled.add(-m.id)); // cards' get_message must not re-trigger
        const inInbox = members.filter((m) => m.folderId === folderId);
        scheduleArchive(archiveMode === 'partial' ? inInbox.slice(-1) : inInbox);
      }
      const ids = new Set(shown.map((m) => m.id));
      let hiddenOther = 0;
      let hiddenTrash = 0;
      for (const m of threadMembers(threadId)) {
        if (ids.has(m.id)) continue;
        const role = folders.get(m.folderId)?.role;
        if (role === 'trash' || role === 'junk') hiddenTrash++;
        else hiddenOther++;
      }
      return {
        messages: shown.map((m) => ({ ...m, fromVouched: vouchedFor(m), senderFailed: !isOwn(m) && forged(m.fromAddr) })),
        hiddenOther,
        hiddenTrash,
        chat: isChatThread(threadId),
      };
    },
    async list_chats({ accountId, extra, offset, limit }) {
      chatListReads++;
      await latency();
      const tids = new Set<number>(extra);
      for (const id of chatMarks) {
        const m = byId.get(id);
        if (m && live(m)) tids.add(threadOf(m));
      }
      const rows = [...tids]
        .map((tid) => {
          const shown = threadMembers(tid).filter(live).filter(said);
          const newest = shown[shown.length - 1];
          const at = shown.find((m) => folders.get(m.folderId)?.role === 'inbox') ?? newest;
          return newest && at ? { tid, newest, folderId: at.folderId } : null;
        })
        .filter((r): r is NonNullable<typeof r> => !!r && (accountId == null || folders.get(r.folderId)?.accountId === accountId))
        .sort((a, b) => b.newest.date - a.newest.date || b.tid - a.tid);
      return {
        total: rows.length,
        threads: rows.slice(offset, offset + limit).map((r) => ({ ...threadSummary(r.tid, r.folderId, r.newest, 'all', false, said), date: r.newest.date, chatName: chatNames.get(threadMembers(r.tid)[0]!.id) ?? null })),
      };
    },
    async set_chat({ threadId, on }) {
      await sleep(4);
      const members = threadMembers(threadId);
      if (on) {
        if (isChatThread(threadId)) return;
        const newest = members.filter(live).filter(said).pop();
        if (!newest) throw 'This conversation has no message outside Trash and Spam to show as a chat.';
        chatMarks.add(newest.id);
      } else members.forEach((m) => chatMarks.delete(m.id));
      saveChatMarks();
      emit('messages-changed', { folderIds: [...new Set(members.map((m) => m.folderId))] });
    },
    async set_chat_name({ threadId, name }) {
      await sleep(4);
      const first = threadMembers(threadId)[0];
      if (!first) throw "This chat can't be renamed: a name is kept by a message's Message-ID, and none of its messages has one, or they're no longer on this computer.";
      if (name.trim()) chatNames.set(first.id, name.trim());
      else chatNames.delete(first.id);
      localStorage.setItem('mock.chatNames', JSON.stringify([...chatNames]));
    },
    async get_message({ id, allowRemote, ahead }) {
      const file = fileMessage(id, allowRemote);
      if (file) return file;
      // (Read ahead: only what's downloaded, and nobody opened it.)
      if (ahead) {
        const m = byId.get(id);
        if (!m || !downloaded.has(id)) return null;
        bodiesAhead.add(id);
        return buildDetail(m, allowRemote);
      }
      bodiesRead.add(id);
      await sleep(bodyDelay);
      const m = byId.get(id);
      if (!m) return null;
      // Flat list: archive the opened message itself (conversation cards are handled above).
      if (archiveMode != null && !archiveHandled.has(-id)) {
        archiveHandled.add(-id);
        scheduleArchive([m]);
      }
      if (!downloaded.has(id)) {
        if (!pendingDownloads.has(id)) {
          pendingDownloads.add(id);
          setTimeout(() => {
            pendingDownloads.delete(id);
            downloaded.add(id);
            m.hasBody = true;
            const edits = editsOnceStored.get(id);
            if (edits != null) {
              editsOnceStored.delete(id);
              m.edits = edits;
            }
            emit('message-ready', { id });
            // As the core does once a body is stored, what shows it looks again: for a reply (a
            // chat's reaction is one, known only from its body), not every message, so the
            // lists elsewhere load as they always have here.
            if (repliesTo.has(id)) emit('messages-changed', { folderIds: [m.folderId] });
          }, 350 + Math.random() * 150);
        }
        return null;
      }
      return buildDetail(m, allowRemote);
    },
    async change_smtp_server({ accountId, host, port }) {
      await sleep(700);
      const acc = accounts.find((a) => a.id === accountId);
      if (!acc) throw 'no such account';
      if (host == null) {
        if (acc.provider !== 'gmail') throw `There's no usual outgoing server for mail.${acc.email.split('@')[1]}: enter one.`;
        smtpOf.delete(accountId);
        return;
      }
      // (A host with "wrong" in it turns the sign-in down; one with "nowhere" doesn't answer.)
      if (host.includes('wrong')) throw `Couldn't use ${host}:${port ?? 465}: The server turned down the sign-in (535 5.7.8 Authentication failed).`;
      if (host.includes('nowhere')) throw `Couldn't use ${host}:${port ?? 465}: The server didn't answer.`;
      smtpOf.set(accountId, { host, port: port ?? 465 });
    },
    async update_password({ accountId, password }) {
      await sleep(600);
      if (password === 'wrong') throw 'That password was rejected. Check it and try again.';
      const acc = accounts.find((a) => a.id === accountId);
      if (acc) {
        setStatus(acc.id, 'connecting', null, 0, 0, null);
        setTimeout(() => void simulateSync(acc, 6_000, 'mail.example.org'), 300);
      }
    },
    async mcp_status() {
      await sleep(3);
      let settings = { enabled: false, drafts: false, organize: false, delete: false, send: false, accounts: null as number[] | null };
      try {
        settings = { ...settings, ...JSON.parse(localStorage.getItem('mock.mcp') ?? '{}') };
      } catch {
        /* defaults */
      }
      return { settings, command: '/Applications/Email.app/Contents/MacOS/mail-app' };
    },
    async set_mcp_settings({ settings }) {
      await sleep(3);
      localStorage.setItem('mock.mcp', JSON.stringify(settings));
    },
    async mcp_log() {
      await sleep(3);
      return [];
    },
    async mcp_answer({ id, allow }) {
      await sleep(3);
      mcpAnswers.get(id)?.(allow);
      mcpAnswers.delete(id);
    },
    async message_source({ id }) {
      await sleep(10);
      if (id <= FILE_ID) return 'From: Jane Doe <jane.doe@example.com>\r\nTo: John Doe <john.doe@example.com>\r\nSubject: Plan of the new office\r\n\r\nHi John,';
      const m = byId.get(id);
      if (!m) throw 'This message is no longer here.';
      return [
        ...sourceHeaders(m),
        ...(m.hasAttachments
          ? [
              'Content-Type: multipart/mixed; boundary="b1"',
              '',
              '--b1',
              'Content-Type: text/plain; charset=utf-8',
              '',
              m.snippet ?? '',
              '--b1',
              'Content-Type: application/pdf; name="document.pdf"',
              'Content-Transfer-Encoding: base64',
              '',
              // A big attachment's lines (a source thousands of lines long, as a real one is).
              ...Array.from({ length: 3000 }, (_, i) => `JVBERi0xLjcKJcfsj6IKNSAwIG9iago8PC9MZW5ndGggNiAwIFIvRmlsdGVyIC9GbGF0ZUR${(i * 7919).toString(36).padStart(8, 'm')}`),
              '--b1--',
            ]
          : ['Content-Type: text/plain; charset=utf-8', '', m.snippet ?? '']),
      ].join('\r\n');
    },
    async google_status() {
      await sleep(3);
      const on = directoryOn();
      const directories = accounts.filter((a) => a.auth === 'microsoft' && a.sharedOf == null && !/@(outlook|hotmail|live|msn)\./.test(a.email)).map((a) => ({ accountId: a.id, on: on.includes(a.id) }));
      return { ...googleLoad(), directories, localGroups: localGroups().sort((a, b) => a.name.localeCompare(b.name)) };
    },
    async directory_connect({ accountId }) {
      await sleep(300); // the browser sign-in
      if (localStorage.getItem('mock.directoryRefused'))
        throw "The company directory isn't turned on: Microsoft: access_denied. If you didn't turn it down yourself, your organization may need its administrator to approve Email's access to it (Microsoft Graph's User.ReadBasic.All), or may keep its directory closed. Your mail and contacts aren't affected.";
      localStorage.setItem('mock.directory', JSON.stringify([...new Set([...directoryOn(), accountId])]));
      // A new sign-in is what it wanted.
      if (localStorage.getItem('mock.directoryError')?.startsWith('sign-in-needed')) localStorage.removeItem('mock.directoryError');
    },
    async directory_disconnect({ accountId }) {
      await sleep(3);
      localStorage.setItem('mock.directory', JSON.stringify(directoryOn().filter((id) => id !== accountId)));
    },
    async directory_search({ accountId, query, limit }) {
      await sleep(60);
      if (!directoryOn().includes(accountId)) throw "The company directory isn't turned on.";
      const error = localStorage.getItem('mock.directoryError');
      if (error) throw error;
      // Made up: the company's staff.
      const staff = ['Alice Example', 'Anna Sample', 'Bob Example', 'Jane Doe', 'Janet Roe', 'Janet Sample', 'Mary Major', 'Peter Poe'].map((name, i) => {
        const [first, last] = name.split(' ') as [string, string];
        return { id: `staff-${i}`, name, first, last, email: `${first}.${last}@example.net`.toLowerCase() };
      });
      const q = query.toLowerCase();
      return staff.filter((p) => p.email.startsWith(q) || q.split(' ').every((w) => p.name.toLowerCase().split(' ').some((x) => x.startsWith(w)))).slice(0, limit);
    },
    async set_google_client({ id }) {
      await sleep(3);
      const st = googleLoad();
      if (id && !id.trim().endsWith('.apps.googleusercontent.com')) throw "That isn't a Google client ID (it ends in .apps.googleusercontent.com).";
      st.clientId = id ? id.trim() : null;
      localStorage.setItem('mock.google', JSON.stringify(st));
    },
    async google_connect({ accountId }) {
      await sleep(300); // the browser sign-in
      const st = googleLoad();
      if (!st.clientId && !st.builtIn) throw 'Add your Google client ID and secret first.';
      const email = accounts.find((a) => a.id === accountId)?.email ?? 'me@gmail.com';
      // Their contacts come in (made up): Google's, linked to this account.
      const all = cardsLoad();
      let next = Math.max(0, ...all.map((c) => c.id)) + 1;
      // In groups there, as Google Contacts has them.
      const g = (r: string) => `contactGroups/${r}`;
      const groups = [
        { resource: g('myContacts'), name: 'My Contacts' },
        { resource: g('starred'), name: 'Starred' },
        { resource: g('family1'), name: 'Familie' },
        { resource: g('work1'), name: 'Kolleger' },
      ];
      const people: [string, string, string, string[]][] = [
        ['Olivia Hart', 'olivia.hart@example.com', 'Fabrikam', [g('myContacts'), g('starred'), g('work1')]],
        ['Noah Becker', 'noah@becker.example', '', [g('myContacts'), g('family1')]],
        ['Emma Lindqvist', 'emma.lindqvist@example.se', 'Nordlys', [g('myContacts')]],
      ];
      const added = people.map(([name, email, company, groups]) => ({ id: next++, name, emails: [email], phones: [], company, notes: '', google: accountId, groups }));
      localStorage.setItem('mock.cards', JSON.stringify([...all, ...added]));
      st.links = [...st.links.filter((l) => l.accountId !== accountId), { accountId, kind: 'google', googleEmail: email, synced: Math.floor(Date.now() / 1000), error: null, count: added.length, groups }];
      localStorage.setItem('mock.google', JSON.stringify(st));
      return email;
    },
    async outlook_contacts_connect({ accountId }) {
      await sleep(300); // the browser sign-in
      const acc = accounts.find((a) => a.id === accountId);
      if (acc?.auth !== 'microsoft' || acc.sharedOf != null) throw 'Only an account signed in with Microsoft has Outlook contacts to connect.';
      if (localStorage.getItem('mock.outlookRefused'))
        throw "Outlook contacts aren't connected: Microsoft: access_denied. If you didn't turn it down yourself, your organization may need its administrator to approve Email's access to contacts (Microsoft Graph's Contacts.ReadWrite). Your mail isn't affected.";
      const st = googleLoad();
      // Made up: Outlook's, in its categories.
      const all = cardsLoad().filter((c) => c.google !== accountId);
      let next = Math.max(0, ...all.map((c) => c.id)) + 1;
      const groups = ['Customers', 'Suppliers'].map((name) => ({ resource: `category/${name}`, name }));
      const people: [string, string[], string, string[]][] = [
        ['Mary Major', ['mary.major@example.com', 'mary@example.org'], 'Example Tools', ['category/Customers']],
        ['Richard Roe', ['richard.roe@example.net'], 'Example Freight', ['category/Suppliers']],
        ['Jim Doe', ['jim.doe@example.org'], '', []],
      ];
      const added = people.map(([name, emails, company, groups]) => ({ id: next++, name, emails, phones: [], company, notes: '', google: accountId, groups }));
      localStorage.setItem('mock.cards', JSON.stringify([...all, ...added]));
      st.links = [...st.links.filter((l) => l.accountId !== accountId), { accountId, kind: 'outlook', googleEmail: acc.email, photos: localStorage.getItem('mock.personalOutlook') ? 'none' : 'change', synced: Math.floor(Date.now() / 1000), error: null, count: added.length, groups }];
      localStorage.setItem('mock.google', JSON.stringify(st));
    },
    async google_disconnect({ accountId }) {
      await sleep(3);
      const st = googleLoad();
      st.links = st.links.filter((l) => l.accountId !== accountId);
      localStorage.setItem('mock.google', JSON.stringify(st));
      localStorage.setItem('mock.cards', JSON.stringify(cardsLoad().filter((c) => c.google !== accountId)));
    },
    async contact_details({ cardId }) {
      const own = cardPhotos()[cardId];
      const d = await googleDetails(cardId);
      return own === undefined ? d : { ...(d ?? noDetails), photo: own };
    },
    async set_card_photo({ cardId, dataUrl }) {
      await sleep(3);
      const all = cardPhotos();
      all[cardId] = dataUrl;
      localStorage.setItem('mock.cardPhotos', JSON.stringify(all));
    },
    async google_sync() {
      await sleep(20);
      const st = googleLoad();
      // A contact made here is sent, and comes back in My Contacts (Google puts every new one
      // there): a change here.
      const all = cardsLoad();
      let sent = false;
      for (const c of all) {
        if (c.google != null && st.links.some((l) => l.accountId === c.google && l.kind !== 'outlook') && !(c.groups ?? []).includes('contactGroups/myContacts')) {
          c.groups = ['contactGroups/myContacts', ...(c.groups ?? [])];
          sent = true;
        }
      }
      // For the tests: a category given to a contact in Outlook since the last sync.
      const there = JSON.parse(localStorage.getItem('mock.categoryThere') ?? 'null') as { name: string; category: string } | null;
      const theirs = there && all.find((c) => c.name === there.name);
      if (there && theirs) {
        localStorage.removeItem('mock.categoryThere');
        const resource = `category/${there.category}`;
        theirs.groups = [...(theirs.groups ?? []), resource];
        const l = st.links.find((x) => x.accountId === theirs.google);
        if (l) l.groups = [...l.groups, { resource, name: there.category }];
        sent = true;
      }
      // And a contact edited there: its fields (`set`), and its title.
      const edit = JSON.parse(localStorage.getItem('mock.contactThere') ?? 'null') as { name: string; set: Partial<Card>; title?: string } | null;
      const edited = edit && all.find((c) => c.name === edit.name);
      if (edit && edited) {
        localStorage.removeItem('mock.contactThere');
        Object.assign(edited, edit.set);
        if (edit.title) localStorage.setItem('mock.contactTitle', edit.title);
        sent = true;
      }
      if (sent) localStorage.setItem('mock.cards', JSON.stringify(all));
      // For the tests: why an account's contacts can't sync.
      const wrong = JSON.parse(localStorage.getItem('mock.contactsError') ?? 'null') as { accountId: number; error: string } | null;
      for (const l of st.links) {
        l.error = wrong?.accountId === l.accountId ? wrong.error : null;
        if (l.error) continue;
        l.synced = Math.floor(Date.now() / 1000);
        l.count = cardsLoad().filter((c) => c.google === l.accountId).length;
      }
      localStorage.setItem('mock.google', JSON.stringify(st));
      return sent;
    },
    async account_logos() {
      await sleep(3);
      try {
        return JSON.parse(localStorage.getItem('mock.accountLogos') ?? '[]') as { accountId: number; dataUrl: string }[];
      } catch {
        return [];
      }
    },
    async set_account_logo({ accountId, dataUrl }) {
      await sleep(3);
      if (dataUrl && !/^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,/.test(dataUrl)) throw "That isn't a picture the app can show.";
      let list: { accountId: number; dataUrl: string }[] = [];
      try {
        list = JSON.parse(localStorage.getItem('mock.accountLogos') ?? '[]');
      } catch {
        list = [];
      }
      list = list.filter((l) => l.accountId !== accountId);
      if (dataUrl) list.push({ accountId, dataUrl });
      localStorage.setItem('mock.accountLogos', JSON.stringify(list));
    },
    async allow_remote_sender({ id }) {
      await sleep(3);
      const m = byId.get(id);
      if (!m) throw 'This message has no sender.';
      remoteSenders.set(m.fromAddr.toLowerCase(), Math.floor(Date.now() / 1000));
      return m.fromAddr;
    },
    async allow_remote_domain({ id }) {
      await sleep(3);
      const m = byId.get(id);
      const d = m && senderDomainOf(m.fromAddr);
      if (!domainRules) throw 'Rules for everyone at a domain are off: allow this sender instead.';
      if (!d) throw 'Anyone can have an address there: allow this sender instead.';
      remoteSenders.set(`@${d}`, Math.floor(Date.now() / 1000));
      return `@${d}`;
    },
    async domain_rules() {
      await sleep(3);
      return domainRules;
    },
    async set_domain_rules({ on }) {
      await sleep(3);
      domainRules = on;
    },
    async settings_file() {
      await sleep(40);
      return {
        path: '/home/john/.local/share/dev.mailclient.desktop/settings/1/email-settings.json',
        summary: { accounts: accounts.filter((a) => a.sharedOf == null).map((a) => a.email), signatures: 1, tags: 6, pictureRules: 2 },
      };
    },
    async settings_offer({ id }) {
      await sleep(120);
      if (id === settingsSamples.theirs) {
        return {
          preview: null,
          refused:
            'Import these from the copy in your Sent folder: nothing shows this message is from you, and anyone can send a settings file.',
        };
      }
      if (id !== settingsSamples.mine) return null;
      const here = (email: string) => accounts.some((a) => a.email === email);
      return {
        preview: {
          made: Date.UTC(2026, 9, 12, 15),
          app: '0.1.0',
          accounts: [
            { email: 'john.doe@example.com', new: !here('john.doe@example.com'), signIn: 'Google sign-in', servers: null, notes: [], opensThrough: null, contacts: null },
            { email: 'john.doe@example.net', new: !here('john.doe@example.net'), signIn: 'Microsoft sign-in', servers: null, notes: [], opensThrough: null, contacts: 'outlook' },
            { email: 'team@example.net', new: !here('team@example.net'), signIn: 'Microsoft sign-in', servers: null, notes: [], opensThrough: 'john.doe@example.net', contacts: null },
          ],
          ownGoogleClient: false,
        },
        refused: null,
      };
    },
    async settings_import({ id, accounts: ticked, settings }) {
      await sleep(300);
      if (id !== settingsSamples.mine) throw 'This message has no settings to import.';
      // In localStorage, like a removed account: another page (Settings' window) has them too.
      localStorage.setItem(MOCK_IMPORTED, JSON.stringify(ticked));
      const added = importSettings(ticked);
      return { added, ui: settings ? { ...SETTINGS_UI } : {} };
    },
    async settings_sync_state() {
      await sleep(5);
      return syncStands();
    },
    async set_settings_sync({ account, mode }) {
      await sleep(20);
      const was = syncKept();
      localStorage.setItem(MOCK_SYNC, JSON.stringify(account === was.account ? { ...was, mode } : { account, mode, checked: null, dealt: false }));
    },
    async settings_sync({ ui, took }) {
      localStorage.setItem('mock.settingsSaved', JSON.stringify(ui));
      // (`mock.settingsSlow`: a mail server that takes its time.)
      await sleep(Number(localStorage.getItem('mock.settingsSlow') ?? 60));
      const kept = syncKept();
      if (!kept.account) return syncStands();
      const checked = Date.now();
      // Its options are here once the window took them.
      if (took.length || kept.dealt || kept.mode !== 'auto') {
        localStorage.setItem(MOCK_SYNC, JSON.stringify({ ...kept, checked }));
        return syncStands();
      }
      if (!syncOffered().length) return syncStands();
      const taken = syncOffered().filter((c) => !c.asks);
      localStorage.setItem(MOCK_SYNC, JSON.stringify({ ...kept, checked, left: syncOffered().filter((c) => c.asks).map((c) => c.name) }));
      return { ...syncStands(), taken, by: SYNC_FROM, options: taken.some((c) => c.kind === 'option') ? syncOptions() : {} };
    },
    async settings_sync_answer({ answer }) {
      await sleep(80);
      // (`mock.settingsSave`: changed again on the other computer.)
      if (answer.save !== syncSave()) return syncStands();
      const offered = syncOffered();
      localStorage.setItem(MOCK_SYNC, JSON.stringify({ ...syncKept(), checked: Date.now(), dealt: true }));
      if (!answer.take) return { ...syncStands(), answered: true };
      // (The accounts in localStorage, as an import's.)
      localStorage.setItem(MOCK_IMPORTED, JSON.stringify(answer.accounts));
      importSettings([...answer.accounts, 'john.doe@example.com']);
      return {
        ...syncStands(),
        taken: offered.filter((c) => c.kind !== 'newAccount' || answer.accounts.includes(c.name)),
        options: syncOptions(),
        answered: true,
      };
    },
    async http_pictures() {
      await sleep(3);
      return httpPictures;
    },
    async set_http_pictures({ on }) {
      await sleep(3);
      httpPictures = on;
    },
    async attachment_search() {
      await sleep(3);
      return attachmentSearch;
    },
    async set_attachment_search({ on }) {
      await sleep(3);
      attachmentSearch = on;
    },
    async remote_senders({ mail }) {
      // `?slowsenders`: their mail takes a while to count.
      await sleep(mail && new URLSearchParams(location.search).has('slowsenders') ? 1500 : 3);
      return [...remoteSenders.keys()].sort().map((addr, i) => {
        const domain = addr.slice(addr.indexOf('@') + 1);
        const from = [...byId.values()].filter((m) => (addr.startsWith('@') ? m.fromAddr.toLowerCase().endsWith(addr) : m.fromAddr.toLowerCase() === addr));
        const newest = from.reduce<(typeof from)[number] | null>((a, m) => (!a || m.date > a.date ? m : a), null);
        const logo = SENDER_LOGOS[domain];
        const svg = logo && `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${logo[0]}"/><text x="32" y="44" font-family="sans-serif" font-size="34" font-weight="700" text-anchor="middle" fill="#fff">${logo[1]}</text></svg>`;
        return {
          addr,
          added: remoteSenders.get(addr)!,
          name: !mail || addr.startsWith('@') ? null : (newest?.fromName ?? SENDER_NAMES[addr] ?? null),
          messages: !mail ? 0 : from.length || ((i * 37) % 11) * 19 + 1,
          latest: !mail ? null : newest?.date ?? Math.floor(Date.now() / 1000) - (i * i * 2 + 1) * 86400,
          icon: svg ? `data:image/svg+xml;utf8,${encodeURIComponent(svg)}` : null,
        };
      });
    },
    async set_remote_sender({ addr, on, added }) {
      await sleep(3);
      if (on) remoteSenders.set(addr.toLowerCase(), added ?? Math.floor(Date.now() / 1000));
      else remoteSenders.delete(addr.toLowerCase());
    },
    async set_allow_remote({ id, allow }) {
      await sleep(3);
      if (allow) remoteAllowed.add(id);
      else remoteAllowed.delete(id);
    },
    async attachment_matches({ messageId, words }) {
      await sleep(50);
      // The demo's attachments have no text: by name.
      return (meta.get(messageId)?.attachments ?? []).filter((a) => tokenize(a.name).some((t) => words.some((w) => t.startsWith(w)))).map((a) => a.index);
    },
    async open_attachment({ messageId, index }) {
      const a = await fetchAttachment(messageId, index);
      if (!a.openable) throw `${a.name} can't be opened directly — save it instead`;
      // A message: in a window of its own, as the core opens it.
      if (/\.eml$/i.test(a.name)) return void window.open(`${location.pathname}?file=${FILE_ID - 1}`, '_blank', 'width=860,height=760');
      await sleep(120);
    },
    async drag_attachment({ messageId, index }) {
      // No drag of the system's in the browser: which ones, for the UI tests; `__letGo`, as if the
      // button was up before the file was here.
      const a = await fetchAttachment(messageId, index);
      const w = window as unknown as { __dragged?: string[]; __letGo?: boolean };
      if (w.__letGo) return false;
      (w.__dragged ??= []).push(a.name);
      return true;
    },
    async save_attachment({ messageId, index }) {
      const a = await fetchAttachment(messageId, index);
      await sleep(80);
      const dot = a.name.lastIndexOf('.');
      const n = (savedNames.get(a.name) ?? 0) + 1;
      savedNames.set(a.name, n);
      const name = n === 1 ? a.name : `${a.name.slice(0, dot)} (${n - 1})${a.name.slice(dot)}`;
      return `/home/user/Downloads/${name}`;
    },
    async image_data({ src }) {
      // The demo's pictures from the web can't be read back here: inline ones only.
      await sleep(10);
      if (!src.startsWith('data:')) throw "Couldn't get the picture: not in the demo";
      return src;
    },
    async save_message_as({ id }) {
      // No save dialog in the browser: as if one was given the name in Documents.
      await sleep(30);
      const m = fileMessage(id, false) ?? byId.get(id);
      if (!m) throw 'no such message';
      return `/home/user/Documents/${m.subject.replace(/[/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'message'}.eml`;
    },
    async save_image_as({ src, name }) {
      // No save dialog in the browser: as if one was given the name in Documents, with the
      // extension its type calls for (as the core gives it).
      await sleep(30);
      const type = /^data:image\/([a-z+]+)/.exec(src)?.[1] ?? 'png';
      const ext = type === 'svg+xml' ? 'svg' : type === 'jpeg' ? 'jpg' : type;
      return `/home/user/Documents/${name.replace(/\.[a-z0-9]+$/i, '')}.${ext}`;
    },
    async start_at_login() {
      await sleep(3);
      return localStorage.getItem('mock.atLogin') === '1';
    },
    async set_start_at_login({ on }) {
      await sleep(3);
      localStorage.setItem('mock.atLogin', on ? '1' : '0');
    },
    async save_attachment_as({ messageId, index }) {
      // No save dialog in the browser: as if one was given the name in Documents.
      const a = await fetchAttachment(messageId, index);
      await sleep(80);
      return `/home/user/Documents/${a.name}`;
    },
    async save_all_attachments({ messageId }) {
      const m = byId.get(messageId);
      const list = meta.get(messageId)?.attachments ?? [];
      if (!m || list.length === 0) throw 'This message has no attachments';
      await sleep(1000);
      return list.map((a) => {
        a.downloaded = true;
        const dot = a.name.lastIndexOf('.');
        const n = (savedNames.get(a.name) ?? 0) + 1;
        savedNames.set(a.name, n);
        const name = n === 1 || dot < 0 ? a.name : `${a.name.slice(0, dot)} (${n - 1})${a.name.slice(dot)}`;
        return `/home/user/Downloads/${name}`;
      });
    },
    async pending_actions() {
      return pendingActions.map((p) => ({ ...p }));
    },
    async app_version() {
      await sleep(3);
      return '0.1.0 (preview)';
    },
    // `?updates`: a copy that updates itself, with 0.1.999 waiting.
    async update_status() {
      await sleep(3);
      return { ...mockUpdate };
    },
    async check_for_update() {
      if (!mockUpdate.supported) return { ...mockUpdate };
      await sleep(200);
      Object.assign(mockUpdate, { ready: '0.1.999', checked: Math.floor(Date.now() / 1000), error: null });
      emit('update-status', { ...mockUpdate });
      return { ...mockUpdate };
    },
    async install_update() {
      await sleep(10);
      (window as unknown as { __updateInstalled?: string }).__updateInstalled = mockUpdate.ready ?? '';
    },
    async reveal_path() {
      await sleep(5);
    },
    async list_tags() {
      await sleep(3);
      return listTags();
    },
    async set_tag({ keyword, name, color }) {
      await sleep(5);
      const nm = name.trim();
      if (!nm) throw 'A tag needs a name';
      if (!/^#[0-9a-f]{6}$/i.test(color)) throw 'Invalid color';
      const clash = tagDefs.find((d) => norm(d.name) === norm(nm) && d.keyword !== keyword);
      if (clash) throw `A tag named "${clash.name}" already exists`;
      const existing = keyword ? tagDefs.find((d) => d.keyword === keyword) : undefined;
      if (existing) {
        existing.name = nm;
        existing.color = color.toUpperCase();
        return existing.keyword;
      }
      // Thunderbird-style keyword from the name for new tags.
      const k = keyword ?? (nm.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tag');
      if (!keyword && tagDefs.some((d) => d.keyword === k)) throw `A tag with keyword "${k}" already exists`;
      tagDefs.push({ keyword: k, name: nm, color: color.toUpperCase(), position: tagDefs.length, defined: true });
      return k;
    },
    async delete_tag({ keyword }) {
      await sleep(5);
      const i = tagDefs.findIndex((d) => d.keyword === keyword);
      if (i >= 0) tagDefs.splice(i, 1);
    },
    async empty_folder({ folderId }) {
      await sleep(4);
      const f = folders.get(folderId);
      if (f?.role !== 'trash' && f?.role !== 'junk') throw 'Only Trash and Spam can be emptied.';
      const ids = (folderMsgs.get(folderId) ?? []).map((m) => m.id);
      const r = ids.length ? await applyAction({ kind: 'deleteForever' }, ids, folderId) : { opId: null, undoable: false, changed: false };
      return { count: ids.length, ...r };
    },
    async apply_action({ action, messageIds, folderId }) {
      await sleep(4);
      // A chat's mark on a message going to Trash or Spam: on the newest of the rest (as the core).
      const chats = ['trash', 'deleteForever', 'spam'].includes(action.kind)
        ? [...new Set(messageIds.filter((id) => chatMarks.has(id)).map((id) => threadOf(byId.get(id)!)))]
        : [];
      const r = await applyAction(action, messageIds, folderId);
      for (const tid of chats) {
        if (isChatThread(tid)) continue;
        const next = threadMembers(tid).filter((m) => live(m) && !messageIds.includes(m.id)).pop();
        if (next) chatMarks.add(next.id);
      }
      if (chats.length) saveChatMarks();
      return r;
    },
    async move_to_account({ messageIds, folderId, targetFolderId }) {
      // Each message downloaded whole first, as the core does: it takes a moment.
      await sleep(40);
      const ctx = folders.get(folderId);
      const target = folders.get(targetFolderId);
      if (!ctx || !target || !target.selectable) throw "The folder it's moved to isn't there any more.";
      if (target.accountId === ctx.accountId) return applyAction({ kind: 'move', targetFolderId }, messageIds, folderId);
      const to = accounts.find((a) => a.id === target.accountId)!;
      if (to.mailGraph) throw `Mail can't be moved to ${to.email} yet: its mail goes through Microsoft Graph, which only takes drafts.`;
      const ms = messageIds.map((id) => byId.get(id)).filter((m): m is MessageSummary => !!m);
      if (ms.some((m) => meta.get(m.id)?.accountId !== ctx.accountId)) throw 'Move to another account takes the mail of one account at a time.';
      // Out of here at once (to Trash; for good from Trash and Spam), and only after the undo
      // window there: a copy in the other account's folder, as its sync finds it.
      const r = await applyAction({ kind: ctx.role === 'trash' || ctx.role === 'junk' ? 'deleteForever' : 'trash' }, messageIds, folderId);
      const op = r.opId != null ? pendingOps.get(r.opId) : undefined;
      if (!op) return r;
      clearTimeout(op.timer);
      op.timer = setTimeout(() => {
        pendingOps.delete(r.opId!);
        arriveIn(target, ms);
      }, 5000);
      return r;
    },
    async copy_to_account({ messageIds, folderId, targetFolderId }) {
      await sleep(40);
      const ctx = folders.get(folderId);
      const target = folders.get(targetFolderId);
      if (!ctx || !target || !target.selectable) throw "The folder it's copied to isn't there any more.";
      if (target.accountId === ctx.accountId) throw 'Copy to… is for another account’s folders.';
      const to = accounts.find((a) => a.id === target.accountId)!;
      if (to.mailGraph) throw `Mail can't be copied to ${to.email} yet: its mail goes through Microsoft Graph, which only takes drafts.`;
      const ms = messageIds.map((id) => byId.get(id)).filter((m): m is MessageSummary => !!m);
      if (ms.some((m) => meta.get(m.id)?.accountId !== ctx.accountId)) throw 'Copy to another account takes the mail of one account at a time.';
      // Nothing changes here; after the undo window, a copy in the other account's folder.
      const opId = nextOpId++;
      const timer = setTimeout(() => {
        pendingOps.delete(opId);
        arriveIn(target, ms);
      }, 5000);
      pendingOps.set(opId, { rollback: () => {}, timer });
      return { opId, undoable: true, changed: true };
    },
    async undo_action({ opId }) {
      // As slow as the real core's (a transaction behind IPC): what the UI does meanwhile shows.
      await sleep(60);
      const op = pendingOps.get(opId);
      if (!op) throw 'Too late to undo — the change was already sent to the server';
      clearTimeout(op.timer);
      pendingOps.delete(opId);
      op.rollback();
    },
    async locate_message({ folderId, messageId, threaded, sort, filter }) {
      await sleep(3);
      const id = threaded ? (meta.get(messageId)?.threadId ?? messageId) : messageId;
      const index = indexIn(folderId, id, threaded, sort, filter);
      return index == null ? null : { id, index };
    },
    async index_of({ folderId, id, threaded, sort, filter }) {
      await sleep(3);
      return indexIn(folderId, id, threaded, sort, filter);
    },
    async unsubscribe({ id, method }) {
      await sleep(method === 'oneClick' ? 250 : 20);
      const m = byId.get(id);
      const offer = m ? unsubscribeOffer(m) : null;
      const nl = m ? listOf.get(m.id) : undefined;
      if (!m || !offer || !nl) throw "There's no way to unsubscribe from this message: its headers have none, or it's your own, or it's in Trash or Spam.";
      if (method === 'oneClick' && offer.method !== 'oneClick') throw "One-click unsubscribe isn't offered for this message.";
      // Recorded instead of sent, for the UI tests (and nothing leaves the preview).
      const w = window as unknown as { __unsubscribes?: unknown[] };
      const log = (w.__unsubscribes ??= []);
      const accountId = meta.get(m.id)?.accountId ?? 0;
      const done = () => unsubscribedLists.set(`${accountId}:${listKey(m)}`, Math.floor(Date.now() / 1000));
      if (method === 'oneClick') {
        log.push({ method, url: nl.https, body: 'List-Unsubscribe=One-Click' });
        // `mock.unsubscribeFails`: how the POST fails (offline, refused, timeout).
        const fails = localStorage.getItem('mock.unsubscribeFails');
        const host = new URL(nl.https!).hostname;
        if (fails === 'refused') return { ok: false, failure: 'refused', status: 404, detail: null, link: null };
        if (fails === 'offline') return { ok: false, failure: 'offline', status: null, detail: `couldn't look up ${host}`, link: null };
        if (fails === 'timeout') return { ok: false, failure: 'timeout', status: null, detail: `${host} didn't answer in time`, link: null };
        done();
        return { ok: true, failure: null, status: 200, detail: null, link: null };
      }
      if (method === 'mailto') {
        if (!nl.mailto) throw 'This message has no address to write to to unsubscribe.';
        const [path, query = ''] = nl.mailto.slice('mailto:'.length).split('?');
        const fields = new URLSearchParams(query.replace(/\+/g, '%2B'));
        const to = decodeURIComponent(path!);
        const subject = fields.get('subject') || 'unsubscribe';
        const body = fields.get('body') ?? '';
        log.push({ method, to, subject, body, from: accounts.find((a) => a.id === accountId)?.email ?? null });
        // Through the outbox like any other message: it shows in Sent.
        await handlers.send_message({
          request: {
            accountId,
            to: [{ name: null, addr: to }],
            cc: [],
            bcc: [],
            subject,
            html: body.replace(/&/g, '&amp;').replace(/</g, '&lt;'),
            attachments: [],
            replyingTo: null,
            forwarding: null,
            forwardAttachments: [],
            draft: null,
            draftId: null,
          },
        });
        done();
        return { ok: true, failure: null, status: null, detail: null, link: null };
      }
      if (!nl.https) throw 'This message has no unsubscribe page to open.';
      log.push({ method, url: nl.https });
      done();
      return { ok: true, failure: null, status: null, detail: null, link: nl.https };
    },
    async answer_invite({ id, answer, delaySecs }) {
      const m = byId.get(id);
      const i = m && inviteIn(m);
      if (!m || !i?.answerable || !i.organizer) throw "This message has no invitation to answer: it names no organizer, it's your own, it was canceled, or it's in Spam.";
      const word = { accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined' }[answer];
      const q = await handlers.send_message({
        request: {
          accountId: meta.get(id)?.accountId ?? 0,
          to: [i.organizer],
          cc: [],
          bcc: [],
          subject: `${word}: ${i.summary}`,
          html: `<p>John Doe: ${word}: ${i.summary}</p>`,
          attachments: [],
          replyingTo: id,
          forwarding: null,
          forwardAttachments: [],
          draft: null,
          draftId: null,
          delaySecs,
        },
      });
      inviteAnswers.push({ message: id, qid: q.id, answer });
      return q;
    },
    async unsubscribe_counts({ id }) {
      await sleep(15);
      const m = byId.get(id);
      if (!m) throw 'no such message';
      const accountId = meta.get(m.id)?.accountId;
      const key = listKey(m);
      const all = [...byId.values()].filter((x) => {
        const role = folders.get(x.folderId)?.role;
        return meta.get(x.id)?.accountId === accountId && listKey(x) === key && role !== 'trash' && role !== 'junk';
      });
      return { messages: all.length, read: all.filter((x) => !x.unread).length, byList: !!listOf.get(m.id)?.listId };
    },
    async sender_messages({ messageId, accountId, addr, offset, limit }) {
      await latency();
      let acct = accountId;
      let from = addr;
      let name = '';
      if (messageId != null) {
        const m = byId.get(messageId);
        if (!m) return null;
        acct = meta.get(m.id)?.accountId ?? null;
        const me = accounts.find((a) => a.id === acct)?.email.toLowerCase();
        ({ fromAddr: from, fromName: name } = m);
        if (m.fromAddr.toLowerCase() === me) {
          const other = [...byId.values()]
            .filter((x) => threadOf(x) === threadOf(m) && x.fromAddr.toLowerCase() !== me)
            .sort((a, b) => b.date - a.date)[0];
          if (other) ({ fromAddr: from, fromName: name } = other);
        }
      }
      if (acct == null || !from) return null;
      const want = from.toLowerCase();
      const all = [...byId.values()]
        .filter((x) => {
          const f = folders.get(x.folderId);
          return meta.get(x.id)?.accountId === acct && x.fromAddr.toLowerCase() === want && f?.role !== 'trash' && f?.role !== 'junk';
        })
        .sort((a, b) => b.date - a.date || b.id - a.id);
      return {
        accountId: acct,
        name: all.find((x) => x.fromName)?.fromName ?? name,
        addr: from,
        total: all.length,
        messages: all.slice(offset, offset + limit).map((x) => ({ ...x, fromVouched: vouchedFor(x), senderFailed: !isOwn(x) && forged(x.fromAddr) })),
      };
    },
    async list_cards() {
      await sleep(3);
      return cardsLoad()
        // (One the tests put there may have only a whole name.)
        .map((c) => {
          const [first, last] = splitName(c.name);
          // (Labels as Google and Outlook have them.)
          const emailLabels = c.emails.map((_, i) => c.emailLabels?.[i] ?? (c.google != null && c.name === 'Olivia Hart' ? 'work' : ''));
          const phoneLabels = c.phones.map((_, i) => c.phoneLabels?.[i] ?? (c.google != null ? 'mobile' : ''));
          return { ...c, first: c.first ?? first, last: c.last ?? last, emailLabels, phoneLabels };
        })
        .sort((a, b) => (a.name || a.company || a.emails[0] || '').localeCompare(b.name || b.company || b.emails[0] || ''));
    },
    async save_card({ card }) {
      await sleep(3);
      const c = {
        ...card,
        name: card.name.trim(),
        first: card.first.trim(),
        last: card.last.trim(),
        company: card.company.trim(),
        emails: card.emails.map((e) => e.trim()).filter(Boolean),
        phones: card.phones.map((p) => p.trim()).filter(Boolean),
      };
      // As Card::with_name: the first and last name say what the whole name is.
      const named = cardsLoad().find((x) => x.id === c.id);
      const [first, last] = named ? [named.first ?? splitName(named.name)[0], named.last ?? splitName(named.name)[1]] : ['', ''];
      if (!named || first !== c.first || last !== c.last) c.name = joinName(c.first, c.last);
      if (!c.name && !c.company && !c.emails.length) throw 'Give the contact a name, a company or an address.';
      if (c.emails.length > 3 && googleLoad().links.some((l) => l.accountId === c.google && l.kind === 'outlook')) throw 'Outlook has room for three email addresses in a contact. Remove one, or save it on this computer instead.';
      if (googleLoad().links.some((l) => l.accountId === c.google && l.kind === 'outlook') && c.phoneLabels.filter((l) => l === 'mobile').length > 1)
        throw 'Outlook has room for one mobile number, two work numbers and two home numbers in a contact. Give one of them another label.';
      const all = cardsLoad();
      if (c.id === 0) {
        c.id = Math.max(0, ...all.map((x) => x.id)) + 1;
        // As Core::save_card: a new one in the group it was made in.
        c.groups = card.groups ?? [];
      } else {
        const was = all.find((x) => x.id === c.id);
        if (!was) throw 'That contact no longer exists.';
        // (Groups change in Google or Outlook, or by set_card_group.)
        c.groups = was.groups ?? [];
      }
      localStorage.setItem('mock.cards', JSON.stringify([...all.filter((x) => x.id !== c.id), c]));
      return c.id;
    },
    async save_local_group({ resource, name }) {
      await sleep(3);
      const all = localGroups();
      name = name.trim();
      if (all.some((g) => g.resource !== resource && g.name.toLowerCase() === name.toLowerCase())) throw `There's already a group named ${name}.`;
      const id = resource ?? `local/${Math.max(0, ...all.map((g) => Number(g.resource.slice(6)))) + 1}`;
      localStorage.setItem('mock.localGroups', JSON.stringify([...all.filter((g) => g.resource !== id), { resource: id, name }]));
      return id;
    },
    async delete_local_group({ resource }) {
      await sleep(3);
      localStorage.setItem('mock.localGroups', JSON.stringify(localGroups().filter((g) => g.resource !== resource)));
      localStorage.setItem('mock.cards', JSON.stringify(cardsLoad().map((c) => ({ ...c, groups: (c.groups ?? []).filter((g) => g !== resource) }))));
    },
    async set_card_group({ cardId, resource, on }) {
      await sleep(3);
      const change = (c: Card) => ({ ...c, groups: [...(c.groups ?? []).filter((g) => g !== resource), ...(on ? [resource] : [])] });
      localStorage.setItem('mock.cards', JSON.stringify(cardsLoad().map((c) => (c.id === cardId ? change(c) : c))));
    },
    async delete_card({ id }) {
      await sleep(3);
      localStorage.setItem('mock.cards', JSON.stringify(cardsLoad().filter((x) => x.id !== id)));
    },
    async ai_status() {
      await sleep(3);
      return {
        configured: !!localStorage.getItem('mock.aiKey'),
        models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
        defaultModel: 'claude-opus-5-5',
      };
    },
    async ai_set_key({ key }) {
      await sleep(3);
      if (key?.trim()) localStorage.setItem('mock.aiKey', key.trim());
      else localStorage.removeItem('mock.aiKey');
    },
    async ai_run({ requestId, model, task, request }) {
      // A canned answer, streamed in pieces like the real one (no key or network needed).
      if (!localStorage.getItem('mock.aiKey')) throw 'Add your Anthropic API key in Settings › AI first.';
      const said = request.instruction.trim();
      const text =
        task.kind === 'reply'
          ? `Hi,\n\nThanks for your message. ${said ? said.charAt(0).toUpperCase() + said.slice(1) + '.' : 'I’ll get back to you on this shortly.'}\n\nBest regards`
          : task.kind === 'compose'
            ? said.includes('Works!')
              ? 'Works!'
              : `Hi,\n\n${said.charAt(0).toUpperCase() + said.slice(1)}?\n\nThanks`
            : task.kind === 'translate'
              ? `[${task.language}] ${request.draft}`
              : task.kind === 'ask'
                ? `Its headers show it passed SPF and DKIM for its domain, and the receiving server scored it low:\n\n\`\`\`\nX-Spam-Status: No, score=-1.0\n\`\`\`\n\nYou asked: ${task.question}`
                : `${request.draft} (${task.style})`;
      aiCancelled.delete(requestId);
      for (const piece of text.match(/.{1,6}/gs) ?? []) {
        await sleep(15);
        if (aiCancelled.has(requestId)) throw 'Stopped.';
        emit('ai-text', { requestId, text: piece });
      }
      return { refused: false, truncated: false, model, text };
    },
    async ai_cancel({ requestId }) {
      aiCancelled.add(requestId);
    },
    async identities() {
      await sleep(3);
      return idLoad();
    },
    async save_identity({ identity }) {
      await sleep(3);
      const email = identity.email.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw `“${email}” isn't an email address.`;
      const l = idLoad();
      if (identity.isDefault) for (const x of l) if (x.accountId === identity.accountId) x.isDefault = false;
      let id = identity.id;
      if (id) {
        const x = l.find((y) => y.id === id);
        if (!x) throw 'That address is no longer there.';
        Object.assign(x, { ...identity, email, name: identity.name.trim() });
      } else {
        id = Math.max(0, ...l.map((y) => y.id)) + 1;
        l.push({ ...identity, id, email, name: identity.name.trim() });
      }
      idSave(l);
      return id;
    },
    async delete_identity({ id }) {
      await sleep(3);
      idSave(idLoad().filter((x) => x.id !== id));
    },
    async list_signatures() {
      await sleep(3);
      const st = sigLoad();
      return { signatures: st.signatures, defaults: st.defaults };
    },
    async save_signature({ id, name, html }) {
      await sleep(3);
      if (!name.trim()) throw 'A signature needs a name.';
      const st = sigLoad();
      if (id != null) {
        const s = st.signatures.find((x) => x.id === id);
        if (!s) throw 'That signature no longer exists.';
        Object.assign(s, { name: name.trim(), html });
      } else {
        id = ++st.seq;
        st.signatures.push({ id, name: name.trim(), html });
      }
      sigSave(st);
      return id;
    },
    async delete_signature({ id }) {
      await sleep(3);
      const st = sigLoad();
      st.signatures = st.signatures.filter((s) => s.id !== id);
      for (const d of st.defaults) {
        if (d.newId === id) d.newId = null;
        if (d.replyId === id) d.replyId = null;
      }
      sigSave(st);
      // Another address that had chosen it: None (as the core does).
      idSave(idLoad().map((i) => ({ ...i, newSignatureId: i.newSignatureId === id ? 0 : i.newSignatureId, replySignatureId: i.replySignatureId === id ? 0 : i.replySignatureId })));
    },
    async set_signature_defaults({ accountId, newId, replyId }) {
      await sleep(3);
      const st = sigLoad();
      st.defaults = [...st.defaults.filter((d) => d.accountId !== accountId), { accountId, newId, replyId }];
      sigSave(st);
    },
    async search_groups({ accountId, folderId, query, fields, filter, sort, bounds }) {
      await sleep(3);
      const results = sortResults(runSearch(accountId, folderId, query, fields, filter ?? null), sort ?? 'received');
      if ((sort ?? 'received') === 'received') {
        const counts = new Array<number>(bounds.length + 1).fill(0);
        for (const m of results) {
          const i = bounds.findIndex((b) => m.date >= b);
          counts[i < 0 ? bounds.length : i]! += 1;
        }
        return counts.map((count) => ({ label: null, count }));
      }
      const out: { label: string | null; count: number }[] = [];
      let last: string | null = null;
      for (const m of results) {
        const k = sort === 'size' ? sizeRangeLabel(m.size ?? 0) : sortKey(m, sort);
        if (k !== last) {
          out.push({ label: sort === 'size' ? k : k === '\u{10FFFF}' ? '' : sortShown(m, sort), count: 0 });
          last = k;
        }
        out[out.length - 1]!.count++;
      }
      return out;
    },
    async list_groups({ folderId, threaded, sort, bounds, filter }) {
      // `mock.groupsDelay` (ms): the counts come after the rows, as they can from the core.
      await sleep(Number(localStorage.getItem('mock.groupsDelay')) || 3);
      if (threaded || sort === 'received') {
        const counts = new Array<number>(bounds.length + 1).fill(0);
        const seen = new Set<number>();
        for (const m of filteredIn(folderId, filter, threaded)) {
          if (threaded) {
            const tid = threadOf(m);
            if (seen.has(tid)) continue; // newest first: the first is the conversation's newest
            seen.add(tid);
          }
          const i = bounds.findIndex((b) => m.date >= b);
          counts[i < 0 ? bounds.length : i]! += 1;
        }
        return counts.map((count) => ({ label: null, count }));
      }
      const out: { label: string | null; count: number }[] = [];
      let last: string | null = null;
      for (const m of sortedIn(folderId, sort, filter)) {
        const k = sort === 'size' ? sizeRangeLabel(m.size ?? 0) : sortKey(m, sort);
        if (k !== last) {
          out.push({ label: sort === 'size' ? k : k === '\u{10FFFF}' ? '' : sortShown(m, sort), count: 0 });
          last = k;
        }
        out[out.length - 1]!.count++;
      }
      return out;
    },
    async show_log() {
      await sleep(3);
    },
    async send_message({ request }) {
      // `mock.sendDelay` (ms) and `mock.sendError`: a slow core, and a message it won't take.
      await sleep(Number(localStorage.getItem('mock.sendDelay')) || 20);
      const refused = localStorage.getItem('mock.sendError');
      if (refused) throw refused;
      if (request.to.length + request.cc.length + request.bcc.length === 0) throw 'Add at least one recipient.';
      if (request.sendAt != null && request.sendAt <= Date.now()) throw 'That time has passed: choose a later one, or send it now.';
      // Unique across preview pages (a compose popup sends, the main page may undo).
      // (Counted over every page: with the tests' clock standing still, two would be one message.)
      const seq = Number(localStorage.getItem('mock.sendSeq') ?? 0) + 1;
      localStorage.setItem('mock.sendSeq', String(seq));
      const id = Date.now() * 1000 + (seq % 1000);
      const delay = Math.min(request.delaySecs ?? 10, 60) * 1000;
      const sendAt = Date.now() + delay;
      try {
        const q = JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}') as Record<number, { draft: unknown; sendAt: number; reaction?: string | null; edit?: boolean; html?: string }>;
        q[id] = { draft: request.draft, sendAt, reaction: request.reaction ?? null, ...(request.edit ? { edit: true, html: request.html } : {}) };
        localStorage.setItem('mock.outgoing', JSON.stringify(q));
      } catch {
        /* storage unavailable */
      }
      if (request.draftId != null) {
        const all = loadMockDrafts();
        delete all[request.draftId];
        storeMockDrafts(all);
        syncDraftCopies();
      }
      retireReplaced(request.replaces);
      if (request.sendAt != null) {
        storeScheduled({ ...loadScheduled(), [id]: { request, sendAt: request.sendAt } });
        return { id, sendAt: request.sendAt, messageId: 900000 + id };
      }
      // A local copy in Sent, marked sending (like the core's insert_local_copy).
      const acc = accounts.find((a) => a.id === request.accountId);
      const sent = [...folders.values()].find((f) => f.accountId === request.accountId && f.role === 'sent');
      let removeCopy: (() => void) | undefined;
      let copy: MessageSummary | undefined;
      if (acc && sent) {
        copy = {
          id: nextMsgId++,
          folderId: sent.id,
          subject: request.subject || '(no subject)',
          fromName: acc.displayName,
          fromAddr: acc.email,
          date: Math.floor(Date.now() / 1000),
          snippet: request.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || null,
          unread: false,
          flagged: false,
          hasAttachments: request.attachments.length > 0,
          hasBody: true,
          tags: [],
          answered: false,
          forwarded: false,
          sending: true,
          sendFailed: false,
          draftId: null,
          to: [...request.to, ...request.cc],
          // (As the core reads it from the body it sent.)
          ...(request.reaction && request.replyingTo != null ? { reaction: request.reaction } : {}),
          repliesTo: request.replyingTo ?? null,
          // An edit of the user's own (#149): of the message first edited.
          ...(request.edit && request.replyingTo != null && byId.get(request.replyingTo)?.fromAddr === acc.email
            ? { edits: byId.get(request.replyingTo)!.edits ?? request.replyingTo }
            : {}),
        };
        const c = copy;
        if (request.replyingTo != null) repliesTo.set(c.id, request.replyingTo);
        // Its files, as attached (the preview's stand-in paths: their names).
        const sentFiles = request.attachments.map((p, index) => {
          const name = p.split('/').pop() ?? p;
          return { index, name, mime: /\.(png|jpe?g|gif)$/i.test(name) ? 'image/' + name.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg') : 'application/octet-stream', size: 1000 + p.length * 37_000, downloaded: true, openable: true };
        });
        meta.set(c.id, { kind: 'person', seed: c.id, accountId: acc.id, attachments: sentFiles, cc: false, threadId: c.id });
        // As the core: what was sent is its body, and a reply joins its original's conversation.
        quoteSampleFor.set(c.id, { label: 'sent', from: { name: acc.displayName, addr: acc.email }, html: request.html });
        const original = request.replyingTo != null ? byId.get(request.replyingTo) : undefined;
        const tid = original ? threadOf(original) : null;
        if (original && tid != null) {
          if (!threads.has(tid)) threads.set(tid, [original]);
          addToThread(tid, c);
        }
        downloaded.add(c.id);
        byId.set(c.id, c);
        folderMsgs.get(sent.id)?.unshift(c);
        recount(sent);
        emit('messages-changed', { folderIds: [sent.id] });
        emit('folders-changed', { accountId: acc.id });
        removeCopy = () => {
          const list = folderMsgs.get(sent.id) ?? [];
          const i = list.indexOf(c);
          if (i >= 0) list.splice(i, 1);
          if (tid != null) {
            const members = threads.get(tid) ?? [];
            const j = members.indexOf(c);
            if (j >= 0) members.splice(j, 1);
          }
          byId.delete(c.id);
          recount(sent);
          emit('messages-changed', { folderIds: [sent.id] });
          emit('folders-changed', { accountId: acc.id });
        };
      }
      // The real queue sends after the undo window; here it just reports success.
      const o: { draft: unknown; copy?: () => void; go: () => void; timer: ReturnType<typeof setTimeout> } = {
        draft: request.draft,
        copy: removeCopy,
        go: () => {
          // Refused (`__failSends`): as the core leaves it, its copy marked not sent and still
          // queued, so Edit (cancel_send) takes it back and Send again (send_again) tries again.
          if (failSends != null) {
            if (copy && sent) {
              copy.sending = false;
              copy.sendFailed = true;
              failedSends.set(copy.id, id);
              failReasons.set(id, failSends);
              recount(sent);
              emit('messages-changed', { folderIds: [sent.id] });
              emit('folders-changed', { accountId: request.accountId });
            }
            emit('send-failed', { accountId: request.accountId, id, message: failSends });
            return;
          }
          outgoing.delete(id);
          if (copy && sent) {
            copy.sending = false;
            emit('messages-changed', { folderIds: [sent.id] });
          }
          emit('message-sent', { accountId: request.accountId, id, message: null });
        },
        timer: setTimeout(() => o.go(), delay),
      };
      outgoing.set(id, o);
      return { id, sendAt, messageId: null };
    },
    async save_draft({ id, request }) {
      await sleep(5);
      // `mock.draftSaveError`: a draft the core won't save.
      const refused = localStorage.getItem('mock.draftSaveError');
      if (refused) throw refused;
      const all = loadMockDrafts();
      const did = id ?? Math.max(0, ...Object.keys(all).map(Number)) + 1;
      all[did] = request;
      storeMockDrafts(all);
      syncDraftCopies();
      if (request.listed !== false) retireReplaced(request.replaces);
      return did;
    },
    async open_draft({ id }) {
      // `mock.draftDelay` (ms): a slow answer, as from a busy core.
      await sleep(Number(localStorage.getItem('mock.draftDelay')) || 3);
      const d = loadMockDrafts()[id];
      if (!d) throw 'That draft no longer exists.';
      return d.draft;
    },
    async delete_draft({ id }) {
      await sleep(3);
      const all = loadMockDrafts();
      const replaces = (all[id]?.draft as { replaces?: number | null } | undefined)?.replaces;
      if (replaces != null) {
        localStorage.setItem(MOCK_DISCARDED, JSON.stringify({ id, replaces, at: Date.now() }));
        putBackReplaced({ id, replaces });
      }
      delete all[id];
      storeMockDrafts(all);
      syncDraftCopies();
    },
    async account_details() {
      await sleep(5);
      return accounts.map((a) => {
        const gmail = a.provider === 'gmail';
        // Microsoft's, as the app has them (smtp::default_for).
        const ms = a.provider === 'outlook';
        const host = gmail ? 'imap.gmail.com' : ms ? 'outlook.office365.com' : `mail.${a.email.split('@')[1]}`;
        const usual: [string, number] | null = gmail ? ['smtp.gmail.com', 465] : ms ? ['smtp.office365.com', 587] : null;
        return {
          id: a.id,
          email: a.email,
          displayName: a.displayName,
          provider: a.provider,
          imapHost: host,
          imapPort: 993,
          smtpHost: smtpOf.get(a.id)?.host ?? usual?.[0] ?? null,
          smtpPort: smtpOf.get(a.id)?.port ?? usual?.[1] ?? null,
          smtpDefault: !smtpOf.has(a.id),
          smtpUsual: usual ? usual.join(':') : null,
          keepAttachments: keepAttachments.has(a.id),
          notifications: { ...(accountNotifications.get(a.id) ?? { newMail: true, details: true, sound: true, dockCount: true }), muted: mutedAccounts().includes(a.id) },
        };
      });
    },
    async account_storage() {
      await sleep(400);
      return accounts.map((a) => {
        const n = [...byId.values()].filter((m) => meta.get(m.id)?.accountId === a.id).length;
        return { accountId: a.id, messages: n, serverBytes: n * 61_000, localBytes: n * (keepAttachments.has(a.id) ? 52_000 : 19_000) };
      });
    },
    async ui_log({ message }) {
      console.info('[ui log]', message);
    },
    async attachment_counts() {
      await sleep(4);
      return accounts.map((a) => {
        const total = a.provider === 'gmail' ? 7845 : 1793;
        const missing = attachmentsMissing.get(a.id) ?? total;
        const per = 458_000; // bytes per message with attachments
        return { accountId: a.id, missing, missingBytes: missing * per, kept: total - missing, keptBytes: (total - missing) * per };
      });
    },
    async remove_attachments({ accountId }) {
      await sleep(1500);
      const acc = accounts.find((x) => x.id === accountId);
      const total = acc?.provider === 'gmail' ? 7845 : 1793;
      const kept = total - (attachmentsMissing.get(accountId) ?? total);
      attachmentsMissing.set(accountId, total);
      diskFree += kept * 458_000;
      return kept;
    },
    async disk_usage() {
      await sleep(20);
      return { bytes: diskBytes, reclaimableBytes: diskFree, neededBytes: 2 * (diskBytes - diskFree) * 0.8, availableBytes: 220e9 };
    },
    async compact_storage() {
      await sleep(2500);
      const freed = diskFree;
      diskBytes -= freed;
      diskFree = 4_000_000;
      return freed;
    },
    async set_notifications(args) {
      // (Kept for the tests: the Dock icon is the desktop app's.)
      (window as unknown as { __notifications?: unknown }).__notifications = args;
    },
    async test_notification() {
      (window as unknown as { __testNotifications?: number }).__testNotifications =
        ((window as unknown as { __testNotifications?: number }).__testNotifications ?? 0) + 1;
    },
    async set_display_name({ accountId, name }) {
      await sleep(3);
      const acc = accounts.find((x) => x.id === accountId);
      if (acc) acc.displayName = name.trim() || acc.email;
    },
    async default_mail_status() {
      // `?flatpak`: set in the system's settings, not from here.
      if (mockUpdate.flatpak) return { supported: false, isDefault: false };
      return { supported: true, isDefault: mailDefault };
    },
    async make_default_mail() {
      mailDefault = true;
    },
    async export_plan({ accountId }) {
      const n = [...folders.values()].filter((f) => f.accountId === accountId).reduce((k, f) => k + (folderMsgs.get(f.id)?.length ?? 0), 0);
      return { messages: n, toDownload: Math.ceil(n / 7), downloadBytes: Math.ceil(n / 7) * 410_000 };
    },
    async export_account({ accountId, dir }) {
      if (exporting) throw 'An export is already under way.';
      const total = 40;
      exporting = { accountId, done: 0, total, cancel: false };
      void (async () => {
        const job = exporting!;
        for (let i = 1; i <= total && !job.cancel; i++) {
          await sleep(60);
          job.done = i;
          emit('export-progress', { accountId, done: i, total });
        }
        exporting = null;
        const name = `${accounts.find((a) => a.id === accountId)?.email ?? 'mail'} mail 2026-11-17`;
        emit('export-finished', {
          accountId,
          path: `${dir}/${name}${job.cancel ? ' (incomplete)' : ''}`,
          written: job.done,
          partial: 0,
          failed: 0,
          cancelled: job.cancel,
          error: null,
        });
      })();
    },
    async cancel_export() {
      if (exporting) exporting.cancel = true;
    },
    async export_status() {
      return exporting ? { accountId: exporting.accountId, done: exporting.done, total: exporting.total } : null;
    },
    async close_anyway({ quit }) {
      if (exporting) exporting.cancel = true;
      if (quit) quitNow();
    },
    async minimize_window() {
      const w = window as unknown as { __minimized?: number };
      w.__minimized = (w.__minimized ?? 0) + 1;
    },
    async quit_app() {
      if (!(window as unknown as { __askClose: (quit: boolean) => boolean }).__askClose(true)) quitNow();
    },
    async draft_saved() {},
    async remove_account({ accountId }) {
      await sleep(1200); // a large account takes a while: the dialog shows it
      diskFree += 1_400_000_000;
      // The shared mailboxes opened through it go too.
      const gone = [accountId, ...accounts.filter((a) => a.sharedOf === accountId).map((a) => a.id)];
      for (const id of gone) {
        const i = accounts.findIndex((a) => a.id === id);
        if (i >= 0) accounts.splice(i, 1);
        for (const f of [...folders.values()]) if (f.accountId === id) folders.delete(f.id);
      }
      // In localStorage, like the signatures: another page (Settings' window) sees it gone.
      const removed = JSON.parse(localStorage.getItem('mock.removedAccounts') ?? '[]') as number[];
      localStorage.setItem('mock.removedAccounts', JSON.stringify([...removed, ...gone]));
      emit('folders-changed', { accountId });
    },
    async forget_address({ addr }) {
      forgotten.add(addr.trim().toLowerCase());
    },
    async enable_graph({ accountId }) {
      await sleep(600);
      const acc = accounts.find((x) => x.id === accountId);
      if (acc) acc.graph = true;
      emit('folders-changed', { accountId });
    },
    async add_shared_mailbox({ accountId, address }) {
      await sleep(900);
      const email = address.trim();
      if (!email.includes('@')) throw "That isn't an email address.";
      if (accounts.some((x) => x.email === email)) throw `${email} is already in the list.`;
      const parent = accounts.find((x) => x.id === accountId);
      // One it can't open (no such mailbox, no Full Access, IMAP off): as the core says it.
      if (email.startsWith('nope'))
        throw `${parent?.email} can't open ${email}. Either there's no mailbox at that address, ${parent?.email} doesn't have Full Access to it, or IMAP is turned off for it: your administrator can tell which. (Exchange said: AUTHENTICATE failed.)`;
      const acc = createAccount(email, email, 'outlook', SMALL_FOLDERS);
      acc.sharedOf = accountId;
      void simulateSync(acc, 1_200, 'outlook.office365.com');
      emit('folders-changed', { accountId: acc.id });
      return { ...acc };
    },
    async set_mail_graph({ accountId, on }) {
      const acc = accounts.find((x) => x.id === accountId);
      if (!acc || acc.mailGraph === on) return;
      // Graph's sign-in first, when it isn't allowed yet.
      if (on && !acc.graph) {
        await sleep(600);
        acc.graph = true;
      }
      acc.mailGraph = on;
      emit('folders-changed', { accountId });
      // Its shared mailboxes go too; one Graph won't open (`nograph…`) stays on IMAP, as the core says.
      const shared = accounts.filter((x) => x.sharedOf === accountId && x.mailGraph !== on);
      const refused = on ? shared.filter((x) => x.email.startsWith('nograph')) : [];
      for (const x of shared) {
        if (refused.includes(x)) continue;
        x.mailGraph = on;
        emit('folders-changed', { accountId: x.id });
      }
      if (refused.length)
        throw `${acc.email}'s mail now goes through Microsoft Graph, but Graph didn't open ${refused.map((x) => `${x.email} (Microsoft Graph refused (403): Access is denied.)`).join(', ')}, so it stays on IMAP. Either ${acc.email} has no Full Access to it, or the organization doesn't let apps open shared mail through Graph: your administrator can tell which.`;
    },
    async disable_graph({ accountId }) {
      const acc = accounts.find((x) => x.id === accountId);
      if (acc) acc.graph = false;
      emit('folders-changed', { accountId });
    },
    async scroll_lift_available() {
      return localStorage.getItem('mock.scrollLift') === 'true'; // the browser has no such thing: the tests say so
    },
    async runs_on_x11() {
      return false;
    },
    async take_mailto_links() {
      return [];
    },
    async set_account_order({ ids }) {
      await sleep(3);
      const rank = (a: Account) => (ids.includes(a.id) ? ids.indexOf(a.id) : ids.length + a.id);
      accounts.sort((a, b) => rank(a) - rank(b));
    },
    async set_account_nickname({ accountId, nickname }) {
      await sleep(3);
      const acc = accounts.find((x) => x.id === accountId);
      if (acc) acc.nickname = nickname?.trim() || null;
    },
    async set_account_mark({ accountId, letter, color }) {
      await sleep(3);
      const acc = accounts.find((x) => x.id === accountId);
      if (acc) Object.assign(acc, { markLetter: letter?.trim().toUpperCase() || null, markColor: color || null });
    },
    async set_account_notifications({ accountId, notifications }) {
      await sleep(3);
      accountNotifications.set(accountId, { ...notifications });
      const others = mutedAccounts().filter((id) => id !== accountId);
      localStorage.setItem('mock.mutedAccounts', JSON.stringify(notifications.muted ? [...others, accountId] : others));
    },
    async set_keep_attachments({ accountId, keep }) {
      await sleep(3);
      if (keep) keepAttachments.add(accountId);
      else keepAttachments.delete(accountId);
      // Kept: the missing attachments come down over a few seconds, with body progress
      // statuses like the real sync's.
      clearInterval(attachmentTimers.get(accountId));
      if (!keep) return;
      const acc = accounts.find((x) => x.id === accountId);
      const total = acc?.provider === 'gmail' ? 7845 : 1793;
      const timer = setInterval(() => {
        const left = Math.max(0, (attachmentsMissing.get(accountId) ?? total) - 700);
        attachmentsMissing.set(accountId, left);
        if (left > 0) setStatus(accountId, 'bodies', null, total - left, total, 'Downloading messages');
        else {
          clearInterval(timer);
          setStatus(accountId, 'idle', null, 0, 0, null);
        }
      }, 400);
      attachmentTimers.set(accountId, timer);
    },
    async show_data_dir() {
      await sleep(3);
    },
    async open_devtools({ main }) {
      await sleep(3);
      localStorage.setItem('mock.devtools', main ? 'main' : 'this');
    },
    async suggest_addresses({ query, limit }) {
      await sleep(4);
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const seen = new Map<string, { name: string | null; addr: string; n: number }>();
      for (const m of byId.values()) {
        const k = m.fromAddr.toLowerCase();
        if (forgotten.has(k)) continue;
        const e = seen.get(k) ?? { name: m.fromName || null, addr: k, n: 0 };
        e.n++;
        seen.set(k, e);
      }
      const words = (s: string) => s.toLowerCase().split(/[\s.@_-]+/);
      // The address book first, under its names (as the core does).
      const fromCards = cardsLoad().flatMap((c) =>
        [c.name, c.company].some((f) => words(f).some((w) => w.startsWith(q)))
          ? c.emails.map((addr) => ({ name: c.name || null, addr }))
          : c.emails.filter((e) => words(e).some((w) => w.startsWith(q))).map((addr) => ({ name: c.name || null, addr })),
      );
      const rest = [...seen.values()]
        .filter((e) => !fromCards.some((c) => c.addr.toLowerCase() === e.addr))
        .filter((e) => !/no-?reply|notifications/.test(e.addr) && (e.addr.startsWith(q) || words(e.name ?? '').some((w) => w.startsWith(q)) || words(e.addr.split('@')[0]!).some((w) => w.startsWith(q))))
        .sort((a, b) => b.n - a.n)
        .map(({ name, addr }) => ({ name, addr }));
      return [...fromCards, ...rest].slice(0, limit ?? 8);
    },
    async draft_attachment_files({ messageId }) {
      await sleep(20);
      return (meta.get(messageId)?.attachments ?? []).map((a) => `/home/user/.local/share/email/draft-files/${messageId}/${a.name}`);
    },
    async file_info({ paths }) {
      await sleep(3);
      return paths.map((p) => ({ path: p, name: p.split('/').pop() ?? p, size: 1000 + p.length * 37_000 }));
    },
    async open_settings() {
      return true;
    },
    async settings_shown() {},
    async open_print() {},
    async open_compose() {
      // The preview opens compose popups itself (lib/windows.ts).
    },
    async reply_context({ id, mode }) {
      await sleep(30 + replyDelay);
      const m = byId.get(id);
      if (!m) throw 'no such message';
      const d = buildDetail(m, false);
      const md = meta.get(id);
      const acc = accounts.find((a) => a.id === md?.accountId) ?? accounts[0]!;
      const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const who = (a: { name: string | null; addr: string }) => (a.name ? `${esc(a.name)} &lt;${esc(a.addr)}&gt;` : esc(a.addr));
      const original = d.html ?? `<div>${textQuoteHtml(d.text ?? '', esc)}</div>`;
      const when = new Date(d.date * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      const strip = (x: string) => x.replace(/^((re|fwd?|aw|wg)(\[\d+\])?:\s*)+/i, '');
      if (mode === 'forward') {
        return {
          accountId: acc.id,
          to: [],
          cc: [],
          subject: `Fwd: ${strip(d.subject)}`,
          quoteHtml: `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>From: ${who(d.from)}<br>Date: ${esc(when)}<br>Subject: ${esc(d.subject)}<br>To: ${d.to.map(who).join(', ')}<br></div><br><br>${original}</div>`,
          replyingTo: null,
          forwarding: id,
          attachments: d.attachments,
          remoteAllowed: d.remoteAllowed,
          fromIdentity: idLoad().find((x) => x.accountId === acc.id && x.isDefault)?.id ?? null,
        };
      }
      const me = acc.email.toLowerCase();
      const to = [d.from].filter((a) => a.addr.toLowerCase() !== me);
      const cc = mode === 'replyAll' ? [...d.to, ...d.cc].filter((a) => a.addr.toLowerCase() !== me && !to.some((t) => t.addr === a.addr)) : [];
      return {
        accountId: acc.id,
        to: to.length ? to : [d.from],
        cc,
        subject: `Re: ${strip(d.subject)}`,
        quoteHtml: `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${esc(when)}, ${who(d.from)} wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${original}</blockquote></div>`,
        replyingTo: id,
        forwarding: null,
        attachments: [],
        remoteAllowed: d.remoteAllowed,
        fromIdentity: idLoad().find((x) => x.accountId === acc.id && x.isDefault)?.id ?? null,
      };
    },
    async unsent({ id }) {
      await sleep(10);
      const o = failedSends.get(id);
      return o == null ? null : { id: o, reason: failReasons.get(o) ?? '', editable: outgoing.get(o)?.draft != null };
    },
    async send_again({ id }) {
      await sleep(10);
      const o = outgoing.get(id);
      const copy = byId.get([...failedSends].find(([, q]) => q === id)?.[0] ?? -1);
      if (!o || !copy) throw "There's nothing to send again: the message has gone, or it's being sent now.";
      failedSends.delete(copy.id);
      copy.sendFailed = false;
      copy.sending = true;
      copy.date = Math.floor(Date.now() / 1000);
      const f = folders.get(copy.folderId)!;
      recount(f);
      emit('messages-changed', { folderIds: [f.id] });
      emit('folders-changed', { accountId: f.accountId });
      o.timer = setTimeout(() => o.go(), 600);
    },
    async scheduled({ id }) {
      await sleep(5);
      const qid = scheduledOf(id);
      const sendAt = qid == null ? null : scheduledCopies.get(qid)!.m.sendAt;
      return qid == null || !sendAt ? null : { id: loadScheduled()[qid]?.elsewhere ? 0 : qid, sendAt };
    },
    async reschedule_send({ id, sendAt }) {
      await sleep(10);
      const qid = scheduledOf(id);
      const all = loadScheduled();
      if (qid == null || !all[qid]) throw "It's too late to change when this message goes out: it was just sent, or it's being sent now.";
      if (sendAt == null) return sendScheduled(qid);
      storeScheduled({ ...all, [qid]: { ...all[qid]!, sendAt } });
      return null;
    },
    async scheduled_draft({ id }) {
      await sleep(5);
      const qid = scheduledOf(id);
      if (qid == null) throw "It's too late to edit this message: it was just sent, or it's being sent now.";
      const it = loadScheduled()[qid]!;
      return { draft: it.elsewhere ? null : (it.request.draft ?? null), inDrafts: !!it.elsewhere, replyingTo: it.request.replyingTo };
    },
    async edit_scheduled({ id }) {
      // `mock.takeBackDelay` (ms): a slow server. `mock.takeBackError`: one that can't be reached.
      await sleep(Number(localStorage.getItem('mock.takeBackDelay')) || 10);
      const refused = localStorage.getItem('mock.takeBackError');
      if (refused) throw refused;
      const qid = scheduledOf(id);
      if (qid == null) throw "It's too late to edit this message: it was just sent, or it's being sent now.";
      const all = loadScheduled();
      if (all[qid]?.elsewhere) {
        storeScheduled({ ...all, [qid]: { ...all[qid]!, sendAt: 0 } });
        return { draft: null, inDrafts: true, replyingTo: all[qid]!.request.replyingTo };
      }
      return { draft: takeBackScheduled(qid), inDrafts: false, replyingTo: null };
    },
    async cancel_send({ id }) {
      await sleep(10);
      if (loadScheduled()[id]) return takeBackScheduled(id);
      const o = outgoing.get(id);
      const answer = inviteAnswers.findIndex((a) => a.qid === id);
      if (o && answer >= 0) inviteAnswers.splice(answer, 1);
      let stored: { draft: unknown; sendAt: number } | undefined;
      try {
        const q = JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}') as Record<number, { draft: unknown; sendAt: number }>;
        stored = q[id];
        delete q[id];
        localStorage.setItem('mock.outgoing', JSON.stringify(q));
      } catch {
        /* storage unavailable */
      }
      if (o) {
        clearTimeout(o.timer);
        outgoing.delete(id);
        o.copy?.();
        return o.draft ?? null;
      }
      // Sent from a compose popup (another page): its queue entry is in localStorage.
      if (stored && Date.now() < stored.sendAt) return stored.draft ?? null;
      throw 'Too late to undo: the message was already sent.';
    },
    async next_unread({ folderId, after, threaded, back, sort, filter }) {
      await sleep(3);
      if (filter?.read === true) return null;
      // Rows in list order, as (id, unread): messages, or conversations by their newest message.
      const rows: { id: number; unread: boolean }[] = [];
      const at = new Map<number, number>();
      for (const m of threaded ? filteredIn(folderId, filter, true) : sortedIn(folderId, sort ?? 'received', filter)) {
        const id = threaded ? threadOf(m) : m.id;
        const k = at.get(id);
        if (k == null) {
          at.set(id, rows.length);
          rows.push({ id, unread: m.unread });
        } else if (m.unread) rows[k]!.unread = true;
      }
      const n = rows.length;
      const from = after == null ? (back ? n : -1) : (at.get(after) ?? -1);
      for (let step = 1; step <= n; step++) {
        const i = (from + (back ? -step : step) + n) % n;
        if (rows[i]!.unread) return { id: rows[i]!.id, index: i };
      }
      return null;
    },
    async message_in_folder({ id, folderId }) {
      await sleep(3);
      const m = byId.get(id);
      if (!m) return false;
      return folderId == null || m.folderId === folderId;
    },
    async set_read({ id, read }) {
      await sleep(4);
      const m = byId.get(id);
      if (!m || m.unread === !read) return;
      m.unread = !read;
      const f = folders.get(m.folderId);
      if (f) {
        recount(f);
        emit('messages-changed', { folderIds: [f.id] });
        emit('folders-changed', { accountId: f.accountId });
      }
    },
    async get_sync_status() {
      await latency();
      return [...statuses.values()].map((s) => ({ ...s }));
    },
    async check_now() {
      // counted, for the UI tests
      const w = window as unknown as { __checks?: number };
      w.__checks = (w.__checks ?? 0) + 1;
      // the servers take a moment to answer
      await new Promise((r) => setTimeout(r, 1500));
    },
  };

  return {
    invoke(cmd, args) {
      const h = handlers[cmd] as (a: typeof args) => Promise<CommandMap[typeof cmd]['ret']>;
      return h(args);
    },
    async listen(event, cb) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      const fn = cb as (p: unknown) => void;
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
  };
}
