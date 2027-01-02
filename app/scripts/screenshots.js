// The screenshots for the website and the README (docs/screenshots/*.png), taken from the browser preview and its mock
// backend (src/mock.ts: John Doe, invented mail). Run after UI changes:
//
//   cd app && npm run screenshots              # every scene
//   cd app && npm run screenshots -- inbox     # only scenes whose name contains "inbox"
//
// Uses the installed Google Chrome (or CHROME=/path/to/chromium). The clock, time zone, window
// size and remote images are fixed, so an unchanged UI gives unchanged files.
//
// Each shot is framed as a macOS window (`frame`): rounded corners, an outline and a shadow on a
// transparent background, so they stand apart on the page in light and dark. The main window is
// shot in the app's macOS layout (`?mac`), which keeps room for the traffic lights over its top
// band, and they're drawn there; a compose window gets the title bar it has on macOS.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(APP, '..', 'docs', 'screenshots');
/** "Now" in every screenshot: a Tuesday morning. */
const NOW = new Date('2026-10-13T09:41:00-04:00');
const SIZE = { width: 1280, height: 800 };

// ------------------------------------------------------------- scenes

/** Settings › Accounts › team@example.net › Notifications: Mute (left open). */
async function muteTeam(page) {
  // (tags and snooze already asked about: no offer over the shot)
  await page.evaluate(() => localStorage.setItem('graph.offered', JSON.stringify(['john@example.net', 'team@example.net'])));
  await page.reload();
  await page.waitForSelector('.row');
  await page.keyboard.press('Control+Comma');
  await page.click('.st-nav-acct:has-text("team@example.net")');
  await page.click('.st-acct .st-tab:has-text("Notifications")');
  await page.check('input[name="notify-muted"]');
  await page.waitForTimeout(300);
}

/** name → what to do before the shot; `shot` takes the page, or a compose window. */
const SCENES = [
  {
    // The main window: accounts and folders, the list, a conversation open.
    name: 'inbox',
    themes: ['light', 'dark'],
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await shot(page);
    },
  },
  {
    // All Mail: each conversation says which folder it's otherwise in (the Inbox, a label).
    name: 'all-mail',
    async run({ page, shot }) {
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^All Mail/ }).first().click();
      await page.waitForSelector('.folder-layer .row .folder-tag');
      await page.waitForTimeout(400);
      await openRow(page, '.folder-layer .row:has(.folder-tag) >> nth=0');
      await shot(page);
    },
  },
  {
    // Writing: a compose window, with address suggestions open.
    name: 'compose',
    async run({ page, context, shot }) {
      const popup = context.waitForEvent('page');
      await page.focus('.list-scroll');
      await page.keyboard.press('c');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 460 });
      await w.waitForSelector('.addr-input');
      await w.waitForTimeout(400);
      await w.fill('.cmp-subject input, input.cmp-subject', 'Saturday plans').catch(() => {});
      await w.click('.ProseMirror');
      await w.keyboard.type('Hi Hannah and Sarah,\nAre we still on for the hike on Saturday? I can drive — leaving around 8.\nJohn');
      await w.click('.addr-input');
      // Hannah from the suggestions, then the start of Sarah's name: her suggestions open.
      await w.keyboard.type('hann');
      await w.waitForSelector('.addr-sugg-row');
      await w.keyboard.press('Enter');
      await w.keyboard.type('sar');
      await w.waitForSelector('.addr-sugg-row');
      await shot(w);
    },
  },
  {
    name: 'emoji',
    async run({ page, context, shot }) {
      const popup = context.waitForEvent('page');
      await page.focus('.list-scroll');
      await page.keyboard.press('c');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 560 });
      await w.waitForSelector('.addr-input');
      await w.waitForTimeout(400);
      await w.fill('.cmp-subject input, input.cmp-subject', 'We did it').catch(() => {});
      await w.click('.ProseMirror');
      await w.keyboard.type('Hi Jane,\nThe release is out. Thanks for all the help ');
      await w.getByRole('button', { name: 'Emoji', exact: true }).click();
      await w.waitForSelector('.emoji-picker');
      await w.waitForTimeout(200);
      await shot(w);
    },
  },
  {
    // An emoji by its name, offered as it's typed.
    name: 'emoji-names',
    async run({ page, context, shot }) {
      const popup = context.waitForEvent('page');
      await page.focus('.list-scroll');
      await page.keyboard.press('c');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 560 });
      await w.waitForSelector('.addr-input');
      await w.waitForTimeout(400);
      await w.fill('.cmp-subject input, input.cmp-subject', 'We did it').catch(() => {});
      await w.click('.ProseMirror');
      await w.keyboard.type('Hi Jane,\nThe release is out :tada: Thanks for all the help :hea');
      await w.waitForSelector('.emoji-suggest');
      await w.waitForTimeout(200);
      await shot(w);
    },
  },
  {
    // Send later (#26): its menu beside Send, in a compose window.
    name: 'send-later',
    async run({ page, context, shot }) {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      await w.locator('.cmp-to input').first().fill('jane.doe@example.org');
      await w.keyboard.press('Enter');
      await w.locator('#cmp-subject').fill('Lunch on Friday');
      await w.locator('.cmp-editor .ProseMirror').click();
      await w.keyboard.type('Hi Jane, are you free for lunch on Friday?');
      await w.getByRole('button', { name: 'Send later' }).click();
      await w.locator('.snooze-menu').waitFor();
      await shot(w);
    },
  },
  {
    // A message that couldn't be sent: Sent's red badge, and why, with Send again and Edit.
    name: 'unsent',
    async run({ page, shot }) {
      await page.evaluate(() => window.__failedSend('smtp.example.com stopped answering'));
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: 'Sent' }).first().click();
      await openRow(page, '.folder-layer .row:has-text("Lunch on Friday")');
      await page.locator('.toast .toast-close').click();
      await page.locator('.toast').waitFor({ state: 'detached' });
      await page.locator('.unsent-banner .link-btn >> nth=1').waitFor();
      await shot(page);
    },
  },
  {
    // A table in a message, and what its button does with it.
    name: 'table',
    async run({ page, context, shot }) {
      const popup = context.waitForEvent('page');
      await page.focus('.list-scroll');
      await page.keyboard.press('c');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 560 });
      await w.waitForSelector('.addr-input');
      await w.waitForTimeout(400);
      await w.fill('.cmp-subject input, input.cmp-subject', 'Saturday').catch(() => {});
      await w.click('.ProseMirror');
      await w.keyboard.type('Hi Jane,\nWho brings what:');
      await w.click('.fmt-table-btn');
      await w.click('.tbl-cell[aria-label="3 × 4"]');
      const cells = ['What', 'Who', 'When', 'Map and compass', 'John', 'Friday', 'Sandwiches', 'Jane', 'Saturday, 7:00', 'First aid kit', 'Jim', 'In the car'];
      for (const [i, x] of cells.entries()) {
        await w.keyboard.type(x);
        if (i < cells.length - 1) await w.keyboard.press('Tab');
      }
      await w.click('.fmt-table-btn');
      await w.waitForTimeout(200);
      await shot(w);
    },
  },
  {
    // Quick search with a query and its results.
    name: 'search',
    async run({ page, shot }) {
      await page.click('.search-field input');
      await page.keyboard.type('from:sarah roadmap');
      await page.waitForTimeout(600);
      await openRow(page, '.search-layer .row >> nth=0');
      await shot(page);
    },
  },
  {
    // Saved searches in Favorites, beside a favorite folder: a tag's (open), two others.
    name: 'saved-searches',
    async run({ page, shot }) {
      await page.evaluate(() => {
        localStorage.setItem(
          'ui.savedSearches',
          JSON.stringify([
            { id: 'a', name: 'Important', query: 'tag:"Important"', scope: 'accounts', fields: null },
            { id: 'b', name: 'Roadmap with Sarah', query: 'from:sarah roadmap', scope: 'accounts', fields: null },
            { id: 'c', name: 'Invoices', query: 'attachment:invoice', scope: 'accounts', fields: null },
          ]),
        );
        localStorage.setItem('ui.favoriteFolders', JSON.stringify(['search:a', 'john.doe@example.com\u0000Receipts', 'search:b', 'search:c']));
      });
      await page.reload();
      await page.waitForSelector('.favorites .saved-search .badge');
      // The tag's one open: its mail from every account, ★ over the results.
      await page.click('.favorites .saved-search >> nth=0');
      await page.waitForTimeout(600);
      await openRow(page, '.search-layer .row >> nth=0');
      await shot(page);
    },
  },
  {
    // Tags: the Tag menu on a tagged message.
    name: 'tags',
    async run({ page, shot }) {
      await openRow(page, '.row:has(.tag-dot) >> nth=0');
      await page.keyboard.press('l');
      await page.waitForSelector('.tag-menu');
      await shot(page);
    },
  },
  {
    // The sidebar as a rail, with every folder sliding out over the list.
    name: 'rail',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.keyboard.press('Control+1');
      await page.waitForTimeout(300);
      await page.keyboard.press('Control+Shift+1');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // Ctrl+G: every folder of every account, filtered as you type.
    name: 'goto',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.keyboard.press('Control+G');
      await page.keyboard.type('in');
      await page.waitForTimeout(200);
      await shot(page);
    },
  },
  {
    // Settings › Keyboard: Gmail's or Thunderbird's keys, each one changeable.
    name: 'keyboard',
    async run({ page, shot }) {
      await page.keyboard.press('Control+Comma');
      await page.click('.st-nav-item:has-text("Keyboard")');
      await page.waitForSelector('.st-row');
      await shot(page);
    },
  },
  {
    // Settings › Keyboard and trackpad › Trackpad: what swiping does.
    name: 'trackpad',
    async run({ page, shot }) {
      await page.keyboard.press('Control+Comma');
      await page.click('.st-nav-item:has-text("Keyboard and trackpad")');
      await page.click('.st-tab:has-text("Trackpad")');
      await page.waitForSelector('.st-tab.on:has-text("Trackpad")');
      await shot(page);
    },
  },
  {
    // `?`: the shortcuts sheet.
    name: 'shortcuts',
    async run({ page, shot }) {
      await page.focus('.list-scroll');
      await page.keyboard.press('?');
      await page.waitForSelector('.sc-grid');
      await shot(page);
    },
  },
  {
    // View options › Sort by From: each sender's messages together under their name.
    name: 'sorted',
    async run({ page, shot }) {
      // A smaller folder: several senders on screen.
      await page.click('.sidebar .folder-row:has-text("Newsletters"), .sidebar :text("Newsletters")');
      await page.waitForTimeout(500);
      await page.click('.view-menu-btn');
      await page.click('.view-menu .vm-item:has-text("From")');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      await openRow(page, '.folder-layer .row >> nth=1');
      await shot(page);
    },
  },
  {
    // Ctrl/⌘+2: everything from the sender beside the message, three picked to delete.
    name: 'sender',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Invoicely") >> nth=0');
      await page.keyboard.press('Control+2');
      await page.waitForSelector('.sp-row');
      await page.click('.sp-row >> nth=1');
      await page.click('.sp-row >> nth=3', { modifiers: ['Shift'] });
      await bodyShown(page);
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A newsletter's Unsubscribe beside its sender, its tooltip saying how much of the list is
    // here and read.
    name: 'unsubscribe',
    query: '&newsletters',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Example Weekly") >> nth=0');
      await bodyShown(page);
      await page.waitForSelector('.reader .unsub-btn:not(.off)');
      await page.hover('.reader .unsub-btn');
      await page.waitForSelector('.unsub-tip-counts:not(:has-text("Counting"))');
      await page.waitForTimeout(200);
      await shot(page);
    },
  },
  {
    // A newsletter's pictures blocked, and its tracker for good.
    name: 'pictures-blocked',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Lumen Goods") >> nth=0');
      await page.waitForSelector('.reader .remote-trackers');
      await bodyShown(page);
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A meeting invitation, accepted.
    name: 'invitation',
    query: '&invites',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Invitation: Roadmap review") >> nth=0');
      await bodyShown(page);
      await page.click('.reader .invite-answers .btn >> nth=0');
      await page.waitForSelector('.reader .invite-answers .btn.on');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // Who a message is from (#104): a forged one, marked in the list, its shield's explanation open.
    name: 'sender-check',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Updated proposal attached")');
      const addr = (await page.locator('.reader .reader-from-addr').first().textContent()).replace(/[<>]/g, '').trim().toLowerCase();
      // (Single messages: a conversation's row isn't marked.)
      await page.evaluate((a) => {
        localStorage.setItem('mock.failedSenders', JSON.stringify([a]));
        localStorage.setItem('ui.threaded', 'false');
      }, addr);
      await page.reload();
      await page.waitForSelector('.folder-layer .row .row-forged');
      await openRow(page, '.row:has-text("Updated proposal attached")');
      await bodyShown(page);
      await page.hover('.reader .sender-check');
      await page.waitForSelector('.sender-check-tip');
      await page.waitForTimeout(200);
      await shot(page);
    },
  },
  {
    // ✨ AI in a reply: a few words, and the reply written.
    name: 'writing-help',
    async run({ page, context, shot }) {
      await page.evaluate(() => localStorage.setItem('mock.aiKey', 'sk-ant-demo'));
      await openRow(page, '.row:has-text("Morning Brief")');
      const popup = context.waitForEvent('page');
      await page.focus('.list-scroll');
      await page.keyboard.press('r');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 560 });
      await w.waitForSelector('.ProseMirror');
      await w.click('.fmt-ai');
      await w.fill('.ai-input', 'yes, Thursday works — ask if I should bring anything');
      await w.keyboard.press('Enter');
      await w.waitForSelector('.ai-panel button:has-text("Use this")');
      await shot(w);
    },
  },
  {
    // The address book (the people icon, or Ctrl/⌘+Shift+B), with Google and Outlook contacts.
    name: 'contacts',
    query: '&shared',
    async run({ page, shot }) {
      await page.evaluate(() => {
        // (tags and snooze already asked about: no offer over the shot)
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
        const [google, outlook] = [1, 3]; // john.doe@example.com, john@example.net
        const g = (r) => `contactGroups/${r}`;
        const link = (accountId, kind, googleEmail, count, groups) => ({ accountId, kind, googleEmail, synced: 1, error: null, count, groups });
        localStorage.setItem(
          'mock.google',
          JSON.stringify({
            clientId: null,
            builtIn: true,
            links: [
              link(google, 'google', 'john.doe@example.com', 3, [
                { resource: g('myContacts'), name: 'My Contacts' },
                { resource: g('starred'), name: 'Starred' },
                { resource: g('family1'), name: 'Family' },
              ]),
              link(outlook, 'outlook', 'john@example.net', 3, [
                { resource: 'category/Customers', name: 'Customers' },
                { resource: 'category/Suppliers', name: 'Suppliers' },
              ]),
            ],
          }),
        );
        const card = (id, name, email, google, groups, more) => ({ id, name, emails: [email], phones: [], company: '', notes: '', google, groups, ...more });
        localStorage.setItem(
          'mock.cards',
          JSON.stringify([
            card(1, 'Jane Doe', 'jane.doe@example.com', google, [g('myContacts'), g('starred'), g('family1')]),
            card(2, 'Jim Doe', 'jim.doe@example.com', google, [g('myContacts'), g('family1')]),
            card(3, 'Joan Roe', 'joan.roe@example.org', google, [g('myContacts')]),
            card(4, 'Mary Major', 'mary.major@example.org', outlook, ['category/Customers'], { emails: ['mary.major@example.org', 'orders@example.org'], phones: ['+1 503 555 0171'], company: 'Example Tools' }),
            card(5, 'Paul Poe', 'paul.poe@example.net', outlook, ['category/Customers']),
            card(6, 'Richard Roe', 'richard.roe@example.net', outlook, ['category/Suppliers'], { company: 'Example Freight' }),
            card(7, 'Sam Sample', 'sam.sample@example.com', null, ['local/starred', 'local/1']),
          ]),
        );
        localStorage.setItem('mock.localGroups', JSON.stringify([{ resource: 'local/1', name: 'Neighbors' }]));
      });
      await page.reload();
      await page.waitForSelector('.row');
      await page.click('[aria-label="Address book"]');
      await page.waitForSelector('.ct-row');
      await page.click('.ct-row:has-text("Mary Major")');
      await page.waitForSelector('.ct-photo');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A work account's company directory, searched in the address book.
    name: 'directory',
    query: '&shared',
    async run({ page, shot }) {
      await page.evaluate(() => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
        localStorage.setItem('mock.directory', '[3]');
      });
      await page.reload();
      await page.waitForSelector('.row');
      await page.click('[aria-label="Address book"]');
      await page.click('.ct-source:has-text("Directory")');
      await page.fill('.ct-search', 'jan');
      await page.click('.ct-row:has-text("Janet Roe")');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A row swiped to the left, partway: the strip behind it names what letting go does.
    name: 'swipe',
    async run({ page, shot }) {
      const box = await page.locator('.folder-layer .row').nth(3).boundingBox();
      await page.mouse.move(box.x + 150, box.y + 30);
      for (let i = 0; i < 18; i++) await page.mouse.wheel(10, 0);
      await page.waitForSelector('.row[data-swipe]');
      // The row slides back when the wheel has been quiet a moment: keep the gesture going.
      await page.evaluate(() => {
        const row = document.querySelector('.row[data-swipe]');
        setInterval(() => row.dispatchEvent(new WheelEvent('wheel', { deltaX: 0.1, bubbles: true, cancelable: true })), 30);
      });
      await page.waitForTimeout(150);
      await shot(page);
    },
  },
  {
    // Snooze: the times offered, and a day on the calendar with a time typed.
    name: 'snooze',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.click('.reader [aria-label^="Snooze"] >> nth=0');
      await page.waitForSelector('.snz-cal');
      await shot(page);
    },
  },
  {
    // A row's right-click menu: the action bar's buttons, for a message that isn't the open one.
    name: 'row-menu',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.locator('.folder-layer .row').nth(2).click({ button: 'right' });
      await page.waitForSelector('.ctx-menu');
      await page.waitForTimeout(200);
      await shot(page);
    },
  },
  {
    // Move to…: after the account's own folders, the other account's, under its name (#107).
    name: 'move-account',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.keyboard.press('v');
      await page.waitForSelector('.move-picker .mp-account');
      await page.locator('.move-picker .mp-account').evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.locator('.move-picker .mp-account + .mp-row').hover();
      await page.waitForTimeout(200);
      await shot(page);
    },
  },
  {
    // A conversation: a reply of yours in Sent, shown under the message it answers by that
    // message's tab.
    name: 'conversation',
    async run({ page, shot }) {
      const rows = page.locator('.folder-layer .row');
      const tab = page.locator('.conv-scroll .cm-seam');
      for (let i = 0; i < 10 && !(await tab.count()); i++) {
        await rows.nth(i).click();
        await page.waitForSelector('.conv-scroll .card-slot');
        await page.waitForTimeout(300);
      }
      await tab.first().click();
      await page.waitForTimeout(300);
      await bodyShown(page);
      await shot(page);
    },
  },
  {
    // Print… on a conversation: its window, as it prints.
    name: 'print',
    async run({ page, context, shot }) {
      await context.addInitScript(() => (window.print = () => (window.printed = true)));
      await openRow(page, '.row:has-text("Morning Brief")');
      const popup = context.waitForEvent('page');
      await page.click('.folder-layer .row:has-text("Morning Brief")', { button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Print…/ }).click();
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 640 });
      await w.waitForFunction(() => window.printed);
      await w.waitForTimeout(300);
      await shot(w, await w.title());
    },
  },
  {
    // A message opened from a file, in its window.
    name: 'message-file',
    async run({ page, context, shot }) {
      const w = await context.newPage();
      await w.setViewportSize({ width: 760, height: 460 });
      await w.goto(new URL('?file=-1099511627776', page.url()).href);
      await w.waitForSelector('.file-window .card-frame');
      await w.waitForTimeout(400);
      await shot(w, await w.title());
    },
  },
  {
    // ⌘F: a word found in the open message, the current match marked.
    name: 'find',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Morning Brief")');
      await page.keyboard.press('Meta+f');
      await page.waitForSelector('.find-bar input');
      await page.keyboard.type('the');
      await page.waitForTimeout(400);
      await shot(page);
    },
  },
  {
    // Settings › Accounts: a Microsoft account's addresses to send as, and its shared mailbox.
    name: 'account',
    query: '&shared',
    async run({ page, shot }) {
      // (tags and snooze already asked about for it: no offer over the shot)
      await page.evaluate(() => localStorage.setItem('graph.offered', JSON.stringify(['john@example.net'])));
      await page.reload();
      await page.waitForSelector('.row');
      await page.keyboard.press('Control+Comma');
      await page.click('.st-nav-acct:has-text("john@example.net")');
      await page.waitForSelector('.sa-list');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A Microsoft account on IMAP, asked once to get its mail through Microsoft Graph (#77).
    name: 'mail-graph',
    query: '&shared',
    async run({ page, shot }) {
      await page.locator('.graph-offer').getByText('Get john@example.net’s mail through Microsoft Graph?').waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A muted account (#110): the crossed-out bell by its name, its unread counts in gray.
    name: 'mute',
    query: '&shared',
    async run({ page, shot }) {
      await muteTeam(page);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.acct-muted');
      // The first two accounts folded (their Inbox counts on their headers): the muted one in sight.
      for (const email of ['john.doe@example.com', 'john@example.org']) await page.click(`.account-head:has(.account-name:text-is("${email}"))`);
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // Unread mail in accounts below the sidebar's fold: the count at its bottom edge.
    name: 'unread-beyond',
    query: '&shared',
    async run({ page, shot }) {
      await page.locator('.sidebar-scroll .unread-beyond.down .unread-beyond-pill').waitFor();
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // A conversation as a chat (#131): each message's new text in a bubble, the box at the bottom.
    name: 'chat',
    query: '&chat',
    themes: ['light', 'dark'],
    async run({ page, shot }) {
      await page.click('.row:has-text("Saturday")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.waitForTimeout(700);
      await shot(page);
    },
  },
  {
    // Reply on an earlier bubble in a chat: what it answers over the box, the answer being written.
    name: 'chat-reply',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Saturday")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      // The chat settles at its end first (a scroll closes the menu), then a bubble well in view.
      await page.waitForTimeout(1000);
      await page.locator('.chat-row:not(.mine) .chat-bubble', { hasText: 'How about 9' }).click({ button: 'right' });
      // (By where it is: the menu's opening animation is held still here, so it never "settles".)
      const item = await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).boundingBox();
      await page.mouse.click(item.x + item.width / 2, item.y + item.height / 2);
      await page.keyboard.type('Sounds good, count me in');
      await page.waitForTimeout(700);
      await shot(page);
    },
  },
  {
    // A draft written outside the chat (by an AI app, in a compose window), under its messages.
    name: 'chat-draft',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Saturday")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.evaluate(() => {
        const theirs = [...document.querySelectorAll('.chat-row:not(.mine)')].at(-1);
        const common = { accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.com' }], cc: [], bcc: [], subject: 'Re: Saturday', html: '<p>I’ll be there at nine. Shall I bring <strong>coffee</strong>?</p>', replyingTo: Number(theirs.dataset.mid) };
        localStorage.setItem('mock.drafts', JSON.stringify({ 90: { ...common, attachments: [], forwarding: null, listed: true, draft: { ...common, mode: 'reply', showCc: false, forwarding: null, quoteHtml: null, fwdAttachments: [], edited: true } } }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'mock.drafts' }));
      });
      await page.locator('.chat-draft button', { hasText: 'Send' }).waitFor();
      await page.waitForTimeout(700);
      await shot(page);
    },
  },
  {
    // A chat as it prints: a transcript, under the user's own name for it.
    name: 'chat-print',
    query: '&chat',
    async run({ page, context, shot }) {
      await context.addInitScript(() => (window.print = () => (window.printed = true)));
      await openRow(page, '.row:has-text("Saturday")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.locator('.chat-rename').click();
      await page.keyboard.type('Farmers market');
      await page.keyboard.press('Enter');
      await page.locator('.conv-head', { hasText: 'Farmers market' }).waitFor();
      const popup = context.waitForEvent('page');
      await page.keyboard.press('Meta+p');
      const w = await popup;
      await w.setViewportSize({ width: 760, height: 560 });
      await w.waitForFunction(() => window.printed);
      await w.waitForTimeout(300);
      await shot(w, await w.title());
    },
  },
  {
    // Reactions in a chat (#131): Jim's ❤️ under John's reply, and React's row over Jim's first.
    name: 'chat-reactions',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Seed library")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-react').waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.locator('.chat-row:not(.mine) .chat-bubble').first().click({ button: 'right' });
      // (By where it is: the menu's opening animation is held still here, so it never "settles".)
      const item = await page.locator('.ctx-menu .vm-item', { hasText: 'React' }).boundingBox();
      await page.mouse.click(item.x + item.width / 2, item.y + item.height / 2);
      await page.locator('.chat-react-pop').waitFor();
      await page.waitForTimeout(500);
      await shot(page);
    },
  },
  {
    // Formatting in a chat (#173): a reply sent with bold, italic, strikethrough and code.
    name: 'chat-format',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Hike on Sunday?")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.locator('.chat-box textarea').fill('*Change of plan:* meet at _7:15_, not ~7:30~. The route is in `ridge-loop.gpx`:\n```\nStart    7:15  car park\nSummit   9:40  2.1 km\nBack    12:00\n```');
      await page.keyboard.press('Enter');
      // Sent (past the time to undo it), not greyed.
      await page.locator('.chat-row.sending').waitFor({ state: 'detached', timeout: 30_000 });
      await page.locator('.chat-box textarea').fill('Bring *water*, it’s _hot_');
      await page.waitForTimeout(700);
      await shot(page);
    },
  },
  {
    // Edits in a chat (#149): Jane's correction, its earlier version shown, and John editing his.
    name: 'chat-edit',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Hike on Sunday?")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-edited-mark').waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.locator('.chat-edited-mark').click();
      await page.locator('.chat-row.mine .chat-bubble', { hasText: '7:30 at the trailhead' }).click({ button: 'right' });
      // (By where it is: the menu's opening animation is held still here, so it never "settles".)
      const item = await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).boundingBox();
      await page.mouse.click(item.x + item.width / 2, item.y + item.height / 2);
      await page.locator('.chat-editing').waitFor();
      await page.locator('.chat-box textarea').fill('Count me in too.\n7:45 at the trailhead? I’ll bring the map.');
      await page.waitForTimeout(500);
      await shot(page);
    },
  },
  {
    // Chats (#131): every conversation shown as a chat, beside the sidebar, one open.
    name: 'chats',
    query: '&chat',
    async run({ page, shot }) {
      for (const subject of ['Hike on Sunday?', 'Seed library', 'Saturday']) {
        await page.click(`.row:has-text("${subject}")`);
        await page.locator('.chat-switch').click();
        await page.locator('.chat-row').first().waitFor();
      }
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 3);
      await page.click('.chat-list-row:has-text("Saturday")');
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.waitForTimeout(700);
      await shot(page);
    },
  },
  {
    // Chats with the user's own names, one of them open, and Rename chat… on another's menu.
    name: 'chat-rename',
    query: '&chat',
    async run({ page, shot }) {
      for (const subject of ['Hike on Sunday?', 'Seed library', 'Saturday']) {
        await page.click(`.row:has-text("${subject}")`);
        await page.locator('.conv-head .reader-subject', { hasText: subject }).waitFor();
        await page.locator('.chat-switch').click();
        await page.locator('.chat-row').first().waitFor();
      }
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 3);
      const rename = async (subject, name) => {
        await page.click(`.chat-list-row:has-text("${subject}")`, { button: 'right' });
        await page.click('.ctx-menu [role="menuitem"]:has-text("Rename chat")');
        await page.fill('.modal.prompt input', name);
        await page.keyboard.press('Enter');
        await page.locator('.chat-list-row', { hasText: name }).waitFor();
      };
      await rename('Hike on Sunday?', 'Hiking group');
      await rename('Saturday', 'Farmers market');
      await page.click('.chat-list-row:has-text("Farmers market")');
      await page.locator('.chat-row.last.mine').last().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.waitForTimeout(700);
      await page.click('.chat-list-row:has-text("Seed library")', { button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      await shot(page);
    },
  },
  {
    // A chat's picture, clicked: over the window.
    name: 'chat-picture',
    query: '&chat',
    async run({ page, shot }) {
      await page.click('.row:has-text("Hike on Sunday?")');
      await page.locator('.chat-switch').click();
      await page.locator('.chat-row .chat-pic').first().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.locator('.chat-row .chat-pic').first().click();
      await page.locator('.pic-view img').waitFor();
      await page.waitForTimeout(500);
      await shot(page);
    },
  },
  {
    // The setup questions, asked once when Email is new here: the keys, each set's own.
    name: 'onboarding',
    query: '&onboarding',
    async run({ page, shot }) {
      await page.locator('.setup-questions').waitFor();
      await page.locator('.setup-questions .btn.primary').click();
      await page.locator('.setup-questions input[name="ob-preset"]').first().waitFor();
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // An account just added: how it shows and its new mail, asked once.
    name: 'account-setup',
    query: '&onboarding',
    async run({ page, shot }) {
      await page.evaluate(() => localStorage.setItem('onboarding.answered', JSON.stringify(['theme', 'keys', 'pictures', 'computer'])));
      await page.reload();
      await page.waitForSelector('.row');
      await page.keyboard.press('Control+Comma');
      await page.click('.settings .st-nav-item:has-text("Accounts")');
      await page.click('button:has-text("+ Add account")');
      await page.fill('input[placeholder="you@example.com"]', 'jane.doe@example.org');
      await page.locator('input[type="password"]').first().fill('pw');
      await page.click('button:has-text("Add Account")');
      await page.locator('.account-setup').waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
      await shot(page);
    },
  },
  {
    // Whose remote images always load: the list, one just taken off.
    name: 'image-senders',
    query: '&imagesenders',
    async run({ page, shot }) {
      await page.evaluate(() => localStorage.setItem('ui.senderPictureLevel', JSON.stringify('known')));
      await page.reload();
      await page.waitForSelector('.row');
      await page.keyboard.press('Control+Comma');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      await page.locator('.st-remote input[type=checkbox]').check();
      await page.locator('.st-remote-always .btn').click();
      await page.getByRole('button', { name: 'Stop loading images from cinema.example' }).click();
      await page.locator('.rs-page li.gone').waitFor();
      await page.mouse.move(5, 5);
      await page.waitForTimeout(400);
      await shot(page);
    },
  },
  {
    // Its Notifications tab, muted: the other choices kept, but off meanwhile.
    name: 'mute-settings',
    query: '&shared',
    async run({ page, shot }) {
      await muteTeam(page);
      await shot(page);
    },
  },
  {
    // Settings mailed to yourself, opened on another computer: what importing them does.
    name: 'settings-import',
    query: '&settingsmail',
    async run({ page, shot }) {
      await openRow(page, '.row:has-text("Email settings"):has-text("John Doe") >> nth=0');
      await page.click('.settings-banner button');
      await page.waitForSelector('.settings-import');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // Settings kept in step: what was changed on another computer, to use here or not.
    name: 'settings-sync',
    query: '&settingssync',
    async run({ page, shot }) {
      await page.click('.sf-settings');
      await page.waitForSelector('.settings-sync');
      await page.waitForTimeout(300);
      await shot(page);
    },
  },
  {
    // The Paper theme (Settings › General › Theme).
    name: 'paper',
    async run({ page, shot }) {
      await page.evaluate(() => localStorage.setItem('ui.theme', JSON.stringify('paper')));
      await page.reload();
      await page.waitForSelector('.row');
      await openRow(page, '.row:has-text("Morning Brief")');
      await shot(page);
    },
  },
];

// ------------------------------------------------------------- harness

/** Open a list row and wait until its message body has rendered (bodies load on demand). */
async function openRow(page, selector) {
  await page.click(selector);
  await bodyShown(page);
}

/** Wait until the open message's body has rendered. */
async function bodyShown(page) {
  await page.waitForFunction(() => {
    const frames = [...document.querySelectorAll('.reader iframe, .conv-scroll iframe')];
    const plain = document.querySelector('.reader .plain, .conv-scroll .plain');
    return (plain?.textContent ?? '').trim().length > 0 || frames.some((f) => (f.contentDocument?.body?.textContent ?? '').trim().length > 0);
  });
  await page.waitForTimeout(300);
}

/** Stand-in for the newsletters' picsum.photos images: a soft gradient, the same every run. */
function placeholder(url) {
  let h = 0;
  for (const ch of url) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [a, b] = [h % 360, (h >> 9) % 360];
  const m = /\/(\d+)\/(\d+)(?:[/?]|$)/.exec(url);
  const [w, ht] = m ? [m[1], m[2]] : ['600', '400'];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${ht}" viewBox="0 0 ${w} ${ht}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${a} 35% 72%)"/><stop offset="1" stop-color="hsl(${b} 30% 52%)"/>
    </linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`;
}

const STILL = `*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }`;

/** The traffic lights: macOS's colours, 12 px, 20 px apart. */
const LIGHTS = ['#ff5f57', '#febc2e', '#28c840']
  .map((c) => `<i style="background:${c}"></i>`)
  .join('');

/**
 * `shot` (a PNG at 2×, `size` CSS pixels) framed as a macOS window, saved to `path`: the main
 * window with its lights at (18, 20) as the app sets them (`traffic_light_position`), a compose
 * window under a title bar of its own.
 */
async function frame(browser, shot, size, { kind, theme, title }, path) {
  const dark = theme === 'dark';
  const bar = kind === 'compose'
    ? `<div class="bar"><span class="lights">${LIGHTS}</span><span class="title">${title}</span></div>`
    : `<span class="lights over">${LIGHTS}</span>`;
  const html = `<!doctype html><html><head><style>
    html, body { margin: 0; background: transparent; }
    #shot { display: inline-block; padding: 36px 48px 60px; }
    .win { position: relative; border-radius: 11px; overflow: hidden;
      box-shadow: 0 0 0 0.5px ${dark ? 'rgba(255,255,255,0.22)' : 'rgba(0,0,0,0.28)'}, 0 24px 48px rgba(0,0,0,${dark ? 0.55 : 0.26}), 0 4px 12px rgba(0,0,0,0.12); }
    .win img { display: block; width: ${size.width}px; height: ${size.height}px; }
    .bar { position: relative; height: 28px; display: flex; align-items: center; justify-content: center;
      background: ${dark ? '#323234' : '#ececec'}; border-bottom: 1px solid ${dark ? '#000' : '#d6d6d6'};
      font: 600 13px -apple-system, "SF Pro Text", "Inter", system-ui, sans-serif; color: ${dark ? '#dfdfdf' : '#4d4d4d'}; }
    .lights { position: absolute; left: 13px; top: 8px; display: flex; gap: 8px; }
    .lights.over { left: 18px; top: 20px; }
    .lights i { width: 12px; height: 12px; border-radius: 50%; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.18); }
  </style></head><body><div id="shot"><div class="win">${bar}<img src="data:image/png;base64,${shot.toString('base64')}"></div></div></body></html>`;
  const ctx = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: size.width + 200, height: size.height + 200 } });
  try {
    const p = await ctx.newPage();
    await p.setContent(html);
    await p.waitForFunction(() => document.querySelector('img')?.complete);
    await p.locator('#shot').screenshot({ path, omitBackground: true });
  } finally {
    await ctx.close();
  }
}

async function main() {
  const only = process.argv[2];
  const scenes = SCENES.filter((s) => !only || s.name.includes(only));
  if (!scenes.length) throw new Error(`no scene matches "${only}"`);
  mkdirSync(OUT, { recursive: true });

  const server = await createServer({ root: APP, logLevel: 'error', server: { port: 1499, strictPort: false } });
  await server.listen();
  const base = server.resolvedUrls.local[0];
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
  try {
    for (const scene of scenes) {
      for (const theme of scene.themes ?? ['light']) {
        const context = await browser.newContext({
          viewport: SIZE,
          deviceScaleFactor: 2,
          colorScheme: theme,
          locale: 'en-US',
          timezoneId: 'America/New_York',
          // A Mac's, so every window (compose ones too) takes the macOS layout and ⌘ keys.
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
        });
        await context.route(/^https:\/\/picsum\.photos\//, (r) =>
          r.fulfill({ contentType: 'image/svg+xml', body: placeholder(r.request().url()) }),
        );
        await context.clock.setFixedTime(NOW);
        // Every page (popups too) without animations or a blinking caret.
        await context.addInitScript((css) => {
          addEventListener('DOMContentLoaded', () => {
            const s = document.createElement('style');
            s.textContent = css;
            document.head.append(s);
          });
        }, STILL);
        const page = await context.newPage();
        // The macOS layout: room for the traffic lights, which `frame` draws.
        await page.goto(base + '?demo&mac' + (scene.query ?? ''));
        await page.waitForSelector('.row');
        await page.waitForTimeout(600);
        const file = `${scene.name}${theme === 'dark' ? '-dark' : ''}.png`;
        const shot = async (target, title = 'New Message') => {
          await target.waitForTimeout(250);
          const raw = await target.screenshot({ animations: 'disabled', caret: 'hide' });
          const kind = target === page ? 'main' : 'compose';
          await frame(browser, raw, target.viewportSize(), { kind, theme, title }, join(OUT, file));
          console.log(`  ${file}`);
        };
        await scene.run({ page, context, shot, base });
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
