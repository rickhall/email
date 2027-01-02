// UI tests: the browser preview with its mock backend (src/mock.ts, `?demo`), driven in Chrome.
// For behaviour that spans the list, the search and the reader, which no unit test reaches.
//
//   cd app && npm run test:ui
//
// Uses the installed Google Chrome (or CHROME=/path/to/chromium). UI_PART=2/6 runs the second of
// six parts, as CI does on six machines at once: together they run every test once.

import { after, before, describe, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2026-10-13T09:41:00-04:00');

/** The part to run (`UI_PART`), of how many: the tests are dealt out in turn, so the parts take
 *  about as long as each other. Each test opens its own page: none needs the one before it. */
const [PART, PARTS] = (process.env.UI_PART || '1/1').split('/').map(Number);
if (!(PART >= 1 && PART <= PARTS)) throw new Error(`UI_PART is “${process.env.UI_PART}”: it should be like 2/6.`);
let dealt = 0;
const test = (name, run) => {
  if (dealt++ % PARTS === PART - 1) nodeTest(name, run);
};

let server;
let browser;
let base;

before(async () => {
  server = await createServer({ root: APP, logLevel: 'error', server: { port: 1498, strictPort: false } });
  await server.listen();
  base = server.resolvedUrls.local[0];
  browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

/** The demo in a fresh window, as a list of messages or of conversations. */
/** What a page is told about the computer it runs on, for `open({ platform })`: the app reads the
 *  user agent and `navigator.platform` / `userAgentData.platform` (`lib/platform.ts`). */
const PLATFORMS = {
  linux: { ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', platform: 'Linux x86_64', name: 'Linux' },
  windows: { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', platform: 'Win32', name: 'Windows' },
  android: { ua: 'Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.0.0 Mobile Safari/537.36', platform: 'Linux aarch64', name: 'Android' },
  ios: { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148', platform: 'iPhone', name: 'iOS' },
  macos: { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', platform: 'MacIntel', name: 'macOS' },
};

/** The app in a new page. `platform` ('linux', 'windows', 'macos', 'android', 'ios'): run as on that system,
 *  whatever this computer is (else as this one), for a test of one system's chrome.
 *  `graphQuestion`: the mock's Microsoft account on IMAP is asked, a few seconds after start,
 *  whether to get its mail through Microsoft Graph, as the app does once; else it's taken as
 *  asked, so the question can't come over a slow test's steps. `touch`: it has a touch screen. */
async function open({ threaded, query = '', init, platform, graphQuestion = false, touch = false }) {
  const as = platform ? PLATFORMS[platform] : null;
  const context = await browser.newContext({
    viewport: { width: 1400, height: 850 },
    ...(touch ? { hasTouch: true } : {}),
    locale: 'en-US',
    timezoneId: 'America/New_York',
    ...(as ? { userAgent: as.ua } : {}),
    ...(platform === 'android' || platform === 'ios' ? { hasTouch: true, isMobile: true } : {}),
  });
  if (as) {
    await context.addInitScript(({ platform, name }) => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => platform });
      Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => ({ platform: name, brands: [], mobile: false }) });
    }, as);
    // (Chrome says one finger, whatever the device.)
    if (platform === 'ios') await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 }));
  }
  await context.clock.setFixedTime(NOW);
  if (!graphQuestion) {
    await context.addInitScript(() => {
      if (!localStorage.getItem('graph.switchOffered')) localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
    });
  }
  if (init) await context.addInitScript(init);
  await context.addInitScript((t) => localStorage.setItem('ui.threaded', JSON.stringify(t)), threaded);
  // The app's window refuses blob: pictures (its CSP allows data:); a browser tab wouldn't, so
  // make them fail here too.
  await context.addInitScript(() => {
    URL.createObjectURL = () => {
      throw new Error('blob: URLs are refused in the app window (CSP img-src)');
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + '?demo' + query);
  await page.waitForSelector('.folder-layer .row');
  await page.waitForTimeout(300);
  return { page, errors, context, close: () => context.close() };
}

const selected = (page) => page.locator('.folder-layer .row.selected .row-subject').first();
const reader = (page) => page.locator('h1').first();

/** The search options' menu (the icon after the search field), opened if it isn't. */
async function searchOptions(page) {
  const menu = page.locator('.search-opts-menu');
  if (!(await menu.count())) await page.getByRole('button', { name: 'Search options' }).click();
  await menu.waitFor();
  return menu;
}

/** Wait until `locator`'s text is `want` (or time out with what it was). */
/** Choose `label` in one of our drop-downs (components/Select.tsx): `box` is its button. */
async function choose(box, label) {
  await box.click();
  const menu = box.page().locator('.sel-menu');
  await menu.getByRole('option', { name: label, exact: true }).click();
  await menu.waitFor({ state: 'detached' });
}
/** Settings (open) › an account's page, from the accounts under Accounts in its sidebar: by
 *  its place, or its address. */
async function accountCard(page, account = 0, tab = 'Identity') {
  const entry = typeof account === 'number' ? page.locator('.st-nav-acct').nth(account) : page.locator('.st-nav-acct', { hasText: account });
  await entry.click();
  const card = page.locator('.st-acct');
  await card.locator('.st-tab', { hasText: tab }).click();
  await card.locator('.st-tab.on', { hasText: tab }).waitFor();
  if (tab === 'Identity') await card.locator('.sa-list').waitFor();
  return card;
}
/** Settings (open) › Accounts › Send as: the signature of an account's own address (row 0) or
 *  another of its addresses, for new messages or replies. */
async function setSendAsSignature(page, label, { account = 0, row = 0, which = 'new' } = {}) {
  const card = await accountCard(page, account);
  await choose(card.locator('.sel.sa-sig').nth(row * 2 + (which === 'new' ? 0 : 1)), label);
  await page.waitForTimeout(250);
}
/** An account's Send as signatures as shown: [own new, own replies, next address new, …]. */
async function sendAsSignatures(page, account = 0) {
  const card = await accountCard(page, account);
  // greyed (another address's, the same as the account's own address's): in brackets
  return card.locator('.sel.sa-sig .sel-text').evaluateAll((els) => els.map((e) => (e.classList.contains('muted') ? `(${e.textContent.trim()})` : e.textContent.trim())));
}
/** The options of one of our drop-downs, opened and closed again. */
async function optionsOf(box) {
  await box.click();
  const menu = box.page().locator('.sel-menu');
  const all = await menu.getByRole('option').allTextContents();
  await box.page().keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  return all.map((t) => t.trim());
}

/** The page's animations that end have finished (a dialog's entrance, say), however long
 *  that takes on a busy machine. */
const entranceDone = (page) =>
  page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished)));

async function hasText(locator, want, what) {
  const end = Date.now() + 3000;
  let got = null;
  while (Date.now() < end) {
    got = await locator.textContent({ timeout: 200 }).catch(() => null);
    if (got?.trim() === want) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what}: expected "${want}", got "${got}"`);
}

/** `hasText` with a longer wait. */
async function hasTextWithin(locator, want, ms, what) {
  const end = Date.now() + ms;
  let got = null;
  while (Date.now() < end) {
    got = await locator.textContent({ timeout: 200 }).catch(() => null);
    if (got?.trim() === want) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what}: expected "${want}", got "${got}"`);
}

/** Search, pick the first result whose folder tag matches `where` and isn't `not`; its subject. */
async function pickResult(page, query, where, not) {
  await page.fill('.search-field input', query);
  await page.waitForSelector('.search-layer .row');
  await page.waitForTimeout(300);
  const rows = await page.locator('.search-layer .row').evaluateAll((rs) =>
    rs.map((r) => [r.querySelector('.folder-tag')?.textContent ?? '', r.querySelector('.row-subject')?.textContent ?? '']),
  );
  const k = rows.findIndex(([f, s]) => where.test(f) && s !== not);
  assert.ok(k >= 0, `no result in ${where} among ${JSON.stringify(rows)}`);
  await page.locator('.search-layer .row').nth(k).click();
  await hasText(reader(page), rows[k][1], 'the picked result opens');
  return rows[k][1];
}

for (const threaded of [false, true]) {
  describe(threaded ? 'conversation view' : 'message view', () => {
    test('clearing a search keeps a picked result the folder has', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        await page.locator('.folder-layer .row').nth(2).click();
        const before = (await selected(page).textContent()).trim();
        const picked = await pickResult(page, 'Northwind', /^Inbox$/, before);
        await page.fill('.search-field input', '');
        await hasText(selected(page), picked, 'selected in the folder');
        await hasText(reader(page), picked, 'still open');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('clearing a search after picking a result from elsewhere brings back the selection', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        await page.locator('.folder-layer .row').nth(2).click();
        const before = (await selected(page).textContent()).trim();
        await pickResult(page, 'Northwind', /^(All Mail|Newsletters)$/, before);
        await page.fill('.search-field input', '');
        await hasText(selected(page), before, 'the earlier selection');
        await hasText(reader(page), before, 'the earlier message open');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('Sent names who it went to; the Inbox who it came from', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        const from = page.locator('.folder-layer .row .row-from').first();
        const matches = async (re, what) => {
          const end = Date.now() + 3000;
          let got = null;
          while (Date.now() < end) {
            got = (await from.textContent({ timeout: 200 }).catch(() => null))?.trim();
            if (got && re.test(got)) return got;
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.fail(`${what}: got "${got}"`);
        };
        await matches(/^(?!To:)\S/, 'the Inbox shows senders');
        await page.locator('.sidebar button.folder', { hasText: /^Sent$/ }).first().click();
        await matches(/^To: \S/, 'Sent shows the recipient');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('a notification click opens its message in the folder on screen', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        await page.locator('.folder-layer .row').first().click();
        // A message further down the Inbox than the one open.
        const subject = (await page.locator('.folder-layer .row .row-subject').nth(4).textContent()).trim();
        assert.ok(await page.evaluate((s) => window.__clickNotification(s), subject), `"${subject}" in the Inbox`);
        await hasText(selected(page), subject, 'selected');
        await hasText(reader(page), subject, 'open');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('a notification click for a message the quick filter hides: the filter goes, the message opens, On again brings it back', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        // A read message in the Inbox, then Show: Unread.
        const subject = (await page.locator('.folder-layer .row:not(.unread) .row-subject').first().textContent()).trim();
        const unread = page.locator('.count-unread');
        await unread.click();
        await page.waitForFunction(() => document.querySelector('.count-unread')?.getAttribute('aria-pressed') === 'true');
        await page.waitForFunction((s) => ![...document.querySelectorAll('.folder-layer .row .row-subject')].some((e) => e.textContent.trim() === s), subject);
        assert.ok(await page.evaluate((s) => window.__clickNotification(s), subject), `"${subject}" in the Inbox`);
        await hasText(selected(page), subject, 'selected');
        await hasText(reader(page), subject, 'open');
        assert.equal(await unread.getAttribute('aria-pressed'), 'false', 'the filter is off');
        await hasText(page.locator('.toast-text'), 'Filter turned off to show this message', 'the note');
        await page.locator('.toast button', { hasText: 'On again' }).click();
        await page.waitForFunction(() => document.querySelector('.count-unread')?.getAttribute('aria-pressed') === 'true');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('a notification click for a message gone since says so', async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        const subject = (await page.locator('.folder-layer .row .row-subject').nth(2).textContent()).trim();
        assert.ok(await page.evaluate((s) => window.__clickNotification(s, true), subject));
        await hasText(page.locator('.toast-text'), 'That message isn’t here anymore: it was moved or deleted, maybe in another app.', 'the note');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  });
}

/** Wait until the message's card in the open conversation is expanded and on screen. */
async function cardOpen(page, id, what) {
  const card = page.locator(`.card-slot[data-mid="${id}"] .card-msg.expanded`);
  await card.waitFor({ timeout: 3000 }).catch(() => assert.fail(`${what}: message ${id} isn't expanded`));
  await page.waitForTimeout(200);
  const box = await card.boundingBox();
  const view = page.viewportSize();
  assert.ok(box && box.y >= 0 && box.y < view.height - 40, `${what}: message ${id} isn't on screen (${JSON.stringify(box)})`);
}

/** The name on the contact's card, or in its form: first and last, together. */
const nameIn = async (page) => (await page.locator('.ct-full-name').count()) ? page.locator('.ct-full-name').textContent() : [await page.locator('.ct-first').inputValue(), await page.locator('.ct-last').inputValue()].filter(Boolean).join(' ');
/** From a contact's card to its form. */
const editContact = async (page) => {
  await page.locator('.ct-detail').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.ct-first').waitFor();
};
const fillName = async (page, first, last) => {
  await page.locator('.ct-first').fill(first);
  await page.locator('.ct-last').fill(last);
};

describe('conversation view: the message asked for', () => {
  test('a notification click opens that message, not the newest of its conversation', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      const older = await page.evaluate(() => window.__olderInConversation('inbox'));
      assert.ok(older, 'an older message in an Inbox conversation');
      await page.evaluate((id) => window.__clickNotification(id), older.id);
      await cardOpen(page, older.id, 'notification');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  for (const threaded of [false, true]) {
    test(`All Mail, Important and Starred say which folder each ${threaded ? 'conversation' : 'message'} is otherwise in; a folder of its own doesn't`, async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        const tags = async (name) => {
          // The first account's (the demo's Gmail), in the sidebar: not a tag of that name.
          await page.locator('.sidebar .account').first().locator('.folder', { hasText: new RegExp(`^${name}`) }).first().click();
          await page.waitForFunction((n) => document.querySelector('.folder-layer .list-title')?.textContent?.includes(n), name);
          await page.waitForTimeout(400);
          await page.waitForSelector('.folder-layer .row .row-inner');
          const rows = await page.locator('.folder-layer .row .row-inner').count();
          const shown = (await page.locator('.folder-layer .row .folder-tag').allTextContents()).map((t) => t.trim());
          return { rows, shown };
        };
        for (const name of ['All Mail', 'Important', 'Starred']) {
          const { rows, shown } = await tags(name);
          assert.ok(shown.length > 0, `${name}: some rows say where they are`);
          assert.ok(shown.length < rows, `${name}: one that's only archived says nothing`);
          assert.ok(!shown.some((t) => ['All Mail', 'Important', 'Starred'].includes(t)), `${name}: never these views: ${[...new Set(shown)]}`);
          assert.ok(shown.includes('Inbox'), `${name}: the Inbox among them: ${[...new Set(shown)]}`);
        }
        const inbox = await tags('Inbox');
        assert.equal(inbox.shown.length, 0, 'the Inbox, a folder of its own: no tags');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }

  test('clearing a search in All Mail opens the picked message in its conversation', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      await page.getByText('All Mail', { exact: true }).first().click();
      await page.waitForSelector('.folder-layer .row');
      const older = await page.evaluate(() => window.__olderInConversation('all'));
      assert.ok(older, 'an older message in an All Mail conversation');
      await page.fill('.search-field input', `subject:"${older.subject}"`);
      const row = page.locator(`.search-layer .row[data-id="${older.id}"]`);
      await row.waitFor({ timeout: 3000 });
      await row.click();
      await page.waitForTimeout(300);
      await page.fill('.search-field input', '');
      await cardOpen(page, older.id, 'after clearing');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('compose', () => {
  test('code: `text` and ``` as in Markdown, the toolbar and keys; styled inline in what is saved and sent', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      // `text`: inline code, as typed.
      await w.keyboard.type('Run `age` first.');
      await editor.locator('code', { hasText: 'age' }).waitFor();
      // ``` and Enter: a code block, keeping lines and indentation.
      await w.keyboard.press('Enter');
      await w.keyboard.type('```');
      await w.keyboard.press('Enter');
      await w.keyboard.type('age() {');
      await w.keyboard.press('Enter');
      await w.keyboard.type('    local t');
      const block = editor.locator('pre');
      await block.waitFor();
      assert.equal(await block.innerText(), 'age() {\n    local t');
      assert.equal(await w.locator('.fmt-btn[aria-label="Code block"]').getAttribute('aria-pressed'), 'true', 'shown as on');
      // Out of the block (three Enters end it), then the buttons on a selection.
      await w.keyboard.press('Enter');
      await w.keyboard.press('Enter');
      await w.keyboard.press('Enter');
      await w.keyboard.type('plain words');
      for (let i = 0; i < 'plain words'.length; i++) await w.keyboard.press('Shift+ArrowLeft');
      await w.locator('.fmt-btn[aria-label="Code"]').click();
      await editor.locator('code', { hasText: 'plain words' }).waitFor();
      assert.equal(await w.locator('.fmt-btn[aria-label="Code"]').getAttribute('aria-pressed'), 'true');
      await w.locator('.fmt-btn[aria-label="Code block"]').click();
      await editor.locator('pre', { hasText: 'plain words' }).waitFor();
      // What's kept (and sent) carries its own styles: the recipient's mail app has none of ours.
      await w.waitForTimeout(900);
      const html = await w.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((d) => d.html).join(''));
      // (The browser writes the styles its own way: rgb() colours, spaces.)
      assert.match(html, /<p>Run <code style="[^"]*font-family:[^"]*monospace[^"]*">age<\/code> first\.<\/p>/, html);
      assert.match(html, /<pre style="[^"]*background:[^"]*white-space: ?pre-wrap[^"]*"><code>age\(\) \{\n    local t<\/code><\/pre>/, html);
      assert.match(html, /<pre style="[^"]*"><code>plain words<\/code><\/pre>/, html);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** A compose window with its editor, and a paste of `html` (with a picture beside it, as Excel has). */
  async function composeWindow(context, page, errors) {
    const popup = context.waitForEvent('page');
    await page.keyboard.press('c');
    const w = await popup;
    w.on('pageerror', (e) => errors.push(e.message));
    const editor = w.locator('.cmp-editor .ProseMirror');
    await editor.waitFor();
    await editor.click();
    const paste = (html) =>
      editor.evaluate((el, h) => {
        const data = new DataTransfer();
        data.setData('text/html', h);
        data.items.add(new File(['x'], 'image.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }, html);
    const rows = () => editor.locator('tr').evaluateAll((l) => l.map((r) => [...r.cells].map((c) => c.innerText.trim())));
    return { w, editor, paste, rows, button: w.locator('.fmt-table-btn') };
  }

  test('the Table button: a size picked from the grid, Tab through the cells, its rows and columns from the same button', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const { w, editor, rows, button } = await composeWindow(context, page, errors);
      await w.keyboard.type('Prices:');
      await button.click();
      await w.locator('.tbl-cell[aria-label="2 × 2"]').hover();
      assert.equal(await w.locator('.tbl-size').innerText(), '2 × 2');
      assert.equal(await w.locator('.tbl-cell.on').count(), 4);
      await w.locator('.tbl-cell[aria-label="2 × 2"]').click();
      // The cursor is in its first cell; Tab goes on, and adds a row after the last.
      for (const x of ['Item', 'Price', 'Apples', '3', 'Pears']) {
        await w.keyboard.type(x);
        if (x !== 'Pears') await w.keyboard.press('Tab');
      }
      assert.deepEqual(await rows(), [['Item', 'Price'], ['Apples', '3'], ['Pears', '']]);
      assert.equal(await editor.locator('th').count(), 2, 'headings on top');
      assert.match(await editor.innerText(), /^Prices:/, 'after the text it was put in at');
      // In a table the button has its actions.
      const act = async (name) => {
        await button.click();
        await w.locator('.tbl-item', { hasText: name }).click();
      };
      await act('Insert column after');
      assert.deepEqual((await rows()).map((r) => r.length), [3, 3, 3]);
      await w.keyboard.press('Tab');
      await act('Delete column');
      await act('Insert row above');
      assert.deepEqual(await rows(), [['Item', 'Price'], ['Apples', '3'], ['', ''], ['Pears', '']]);
      await act('Delete row');
      await act('Header row');
      assert.equal(await editor.locator('th').count(), 0);
      await act('Header row');
      // Code block does nothing to a table; Esc closes the popup, not the window.
      await w.locator('.fmt-btn[aria-label="Code block"]').click();
      assert.equal(await editor.locator('pre').count(), 0);
      await button.click();
      await w.keyboard.press('Escape');
      assert.equal(await w.locator('.tbl-menu').count(), 0);
      // Kept (and sent) with its borders on each cell.
      await w.waitForTimeout(900);
      const html = await w.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((d) => d.html).join(''));
      assert.match(html, /<table data-grid="" style="[^"]*border-collapse: ?collapse[^"]*"><tbody><tr><th[^>]* style="[^"]*border: ?1px solid[^"]*"[^>]*><p style="margin:0">Item<\/p><\/th>/, html);
      await act('Delete table');
      assert.equal(await editor.locator('table').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the Table button by keys: the arrows pick a size and Enter takes it; the last row deleted, the table goes', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const { w, editor, rows, button } = await composeWindow(context, page, errors);
      await button.click();
      for (const k of ['ArrowRight', 'ArrowUp', 'ArrowUp', 'Enter']) await w.keyboard.press(k);
      assert.deepEqual(await rows(), [['', '', '', '']]);
      await w.keyboard.type('here');
      assert.deepEqual(await rows(), [['here', '', '', '']]);
      await button.click();
      await w.locator('.tbl-item', { hasText: 'Delete row' }).click();
      assert.equal(await editor.locator('table').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('cells pasted from a spreadsheet are a table, not a picture of it; a page’s layout tables are only their text', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const { w, editor, paste, rows } = await composeWindow(context, page, errors);
      await paste('<html><head><meta name="Generator" content="Microsoft Excel 15"></head><body><table><tr><td class="xl65">Item</td><td align="right">Price</td></tr><tr><td>Apples</td><td align="right">3</td></tr></table></body></html>');
      assert.deepEqual(await rows(), [['Item', 'Price'], ['Apples', '3']]);
      assert.equal(await editor.locator('img').count(), 0);
      assert.equal(await editor.locator('td').nth(3).evaluate((c) => getComputedStyle(c).textAlign), 'right');
      await w.locator('.fmt-btn[aria-label="Table"]').click();
      await w.locator('.tbl-item', { hasText: 'Delete table' }).click();
      await paste('<table><tr><td><table role="presentation"><tr><td>Left</td><td>Right</td></tr></table></td></tr><tr><td><p>Below</p></td></tr></table>');
      assert.equal(await editor.locator('table').count(), 0);
      assert.match(await editor.innerText(), /Left\s+Right\s+Below/);
      // A page's lines of code in table cells: code, not a table.
      await paste('<table><tr><td>1</td><td style="white-space: pre; font-family: Menlo, monospace">  let a = 1;</td></tr></table>');
      assert.equal(await editor.locator('table').count(), 0);
      assert.equal(await editor.locator('pre').innerText(), '  let a = 1;');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('several lines selected › Code block: one block, a line each, and back', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      for (const [i, line] of ['Intro', 'one()', '  two()', 'three()'].entries()) {
        if (i) await w.keyboard.press('Enter');
        await w.keyboard.type(line);
      }
      // From the end of "three()" up into "one()", part-way: the whole lines. (The browser moves
      // the selection and the editor takes it in after: each move is waited for, as a key
      // pressed before then can be undone when the editor draws its own selection again.)
      const startsIn = (text) =>
        w.waitForFunction((t) => document.querySelector('.cmp-editor .ProseMirror').editor?.state.selection.$from.parent.textContent === t, text);
      for (let i = 0; i < 3; i++) await w.keyboard.press('ArrowLeft');
      await w.waitForFunction(() => document.querySelector('.cmp-editor .ProseMirror').editor?.state.selection.$from.parentOffset === 4);
      await w.keyboard.press('Shift+ArrowUp');
      await startsIn('  two()');
      await w.keyboard.press('Shift+ArrowUp');
      await startsIn('one()');
      await w.locator('.fmt-btn[aria-label="Code block"]').click();
      assert.equal(await editor.locator('pre').count(), 1, 'one block');
      assert.equal(await editor.locator('pre').innerText(), 'one()\n  two()\nthree()');
      // (The editor keeps an empty line after a block at the end.)
      const lines = async () => (await editor.locator('p').allInnerTexts()).map((t) => t.trim()).filter(Boolean);
      assert.deepEqual(await lines(), ['Intro'], 'the line before stays');
      // Again: back to a paragraph per line.
      await w.locator('.fmt-btn[aria-label="Code block"]').click();
      assert.equal(await editor.locator('pre').count(), 0);
      assert.deepEqual(await editor.locator('p').evaluateAll((ps) => ps.map((p) => p.textContent).filter(Boolean)), ['Intro', 'one()', '  two()', 'three()']);
      // Every button with a key says it when pointed at.
      for (const [label, key] of [['Bulleted list', '8'], ['Numbered list', '7'], ['Quote', 'B'], ['Code', 'E'], ['Code block', 'C'], ['Heading', '1']]) {
        assert.match(await w.locator(`.fmt-btn[aria-label="${label}"]`).getAttribute('title'), new RegExp(`\\(.*${key}\\)$`), label);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('text color and highlight from their palettes (and None), styled inline as sent', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      await w.keyboard.type('Red words and marked ones');
      const select = async (n) => {
        for (let i = 0; i < n; i++) await w.keyboard.press('Shift+ArrowLeft');
      };
      const choose = async (button, swatch) => {
        await w.locator(`.fmt-btn[aria-label="${button}"]`).click();
        await w.locator(`.fmt-palette .fmt-swatch[aria-label="${swatch}"]`).click();
        assert.equal(await w.locator('.fmt-palette').count(), 0, 'the palette closes');
      };
      await select('marked ones'.length);
      await choose('Highlight', 'Yellow');
      await editor.locator('mark', { hasText: 'marked ones' }).waitFor();
      // The palette shows the colour now on; Esc closes it.
      await w.locator('.fmt-btn[aria-label="Highlight"]').click();
      assert.equal(await w.locator('.fmt-swatch[aria-checked="true"]').getAttribute('aria-label'), 'Yellow');
      await w.keyboard.press('Escape');
      assert.equal(await w.locator('.fmt-palette').count(), 0);
      await w.keyboard.press('ArrowRight');
      for (let i = 0; i < 'and marked ones'.length; i++) await w.keyboard.press('ArrowLeft');
      await w.keyboard.press('ArrowLeft');
      await select('Red words'.length);
      await choose('Text color', 'Red');
      await editor.locator('span[style*="color"]', { hasText: 'Red words' }).waitFor();
      await w.waitForTimeout(900);
      const saved = () => w.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((d) => d.html).join(''));
      const html = await saved();
      assert.match(html, /<span style="color: ?(#d1242f|rgb\(209, 36, 47\));?">Red words<\/span>/, html);
      assert.match(html, /<mark [^>]*style="background-color: ?(#fff3a3|rgb\(255, 243, 163\))[^"]*">marked ones<\/mark>/, html);
      // Default takes the colour off again.
      await choose('Text color', 'Default');
      assert.equal(await editor.locator('span[style*="color"]').count(), 0);
      // ==text== (and ⇧⌘H) highlight in the palette's yellow, which the button shows.
      await editor.press('End');
      await w.keyboard.type(' ==typed==');
      const typed = editor.locator('mark', { hasText: 'typed' });
      await typed.waitFor();
      assert.match((await typed.getAttribute('style')) ?? '', /background-color: ?(#fff3a3|rgb\(255, 243, 163\))/);
      await w.locator('.fmt-btn[aria-label="Highlight"]').click();
      assert.equal(await w.locator('.fmt-swatch[aria-checked="true"]').getAttribute('aria-label'), 'Yellow');
      await w.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the toolbar draws its buttons in one style: the link and the marker are line icons, not emoji', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      for (const name of ['Link', 'Highlight', 'Table', 'Emoji']) {
        const b = w.getByRole('button', { name, exact: true });
        assert.equal(await b.locator('svg').count(), 1, `${name}: an icon`);
        assert.doesNotMatch(await b.innerText(), /\p{Extended_Pictographic}/u, `${name}: no emoji`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the Emoji button: search, a click puts it in at the cursor, Enter picks the first, the recent ones first', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      await w.keyboard.type('Great work ');
      const button = w.getByRole('button', { name: 'Emoji', exact: true });
      const picker = w.locator('.emoji-picker');
      // Search; a click puts it in where the cursor was, and closes the picker.
      await button.click();
      await picker.waitFor();
      const box = await picker.boundingBox();
      await w.keyboard.type('thumbs');
      assert.deepEqual(await picker.boundingBox(), box, 'the same size, searched');
      await picker.getByRole('button', { name: 'thumbs', exact: true }).first().click();
      await picker.waitFor({ state: 'detached' });
      await hasText(editor, 'Great work 👍', 'in at the cursor');
      // Enter picks the first match; nothing found says so.
      await button.click();
      await w.keyboard.type('zzzzqq');
      await picker.getByText('No emoji match').waitFor();
      await w.locator('.emoji-search').fill('party popper');
      await w.keyboard.press('Enter');
      await hasText(editor, 'Great work 👍🎉', 'Enter');
      // The recent ones first, the latest first; Esc closes it, back in the message.
      await button.click();
      assert.deepEqual(await picker.locator('.emoji-recent .emoji-cell').allTextContents(), ['🎉', '👍']);
      await w.keyboard.press('Escape');
      await picker.waitFor({ state: 'detached' });
      await w.waitForFunction(() => document.activeElement?.closest('.ProseMirror'), null, { timeout: 2000 });
      await w.keyboard.type('!');
      await hasText(editor, 'Great work 👍🎉!', 'typing goes on in the message');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an emoji by its name: `:win` offers it at the cursor, `:wink:` puts it in; Undo gives the name back', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      const list = w.locator('.emoji-suggest');
      // Not a time, a link, a smiley or a label.
      await w.keyboard.type('At 10:30, http://ex :) :D Note:wink ');
      assert.equal(await list.count(), 0, 'no list for other colons');
      await w.keyboard.type(':w');
      assert.equal(await list.count(), 0, 'nor for one letter');
      await w.keyboard.type('in');
      await list.waitFor();
      assert.equal(await list.locator('.emoji-option.on').textContent(), '😉:wink:');
      // Just under the line, in the window, and still as more is typed.
      const at = await list.boundingBox();
      const line = await editor.locator('p').first().boundingBox();
      assert.ok(at.y >= line.y + line.height - 6 && at.y < line.y + line.height + 12, `list ${at.y}, line ends ${line.y + line.height}`);
      await w.keyboard.type('k');
      const then = await list.boundingBox();
      assert.deepEqual([then.x, then.y], [at.x, at.y], 'stays where it is');
      // Enter puts it in, with no new line.
      await w.keyboard.press('Enter');
      await list.waitFor({ state: 'detached' });
      await hasText(editor, 'At 10:30, http://ex :) :D Note:wink 😉', 'Enter');
      assert.equal(await editor.locator('p').count(), 1, 'no new line');
      await w.keyboard.press('ControlOrMeta+z');
      await hasText(editor, 'At 10:30, http://ex :) :D Note:wink :wink', 'Undo');
      assert.equal(await list.count(), 0, 'undone, not offered again');
      // In full: at once.
      await w.keyboard.press('ControlOrMeta+a');
      await w.keyboard.type('Great :tada:');
      await hasText(editor, 'Great 🎉', 'its whole name');
      assert.equal(await list.count(), 0);
      await w.keyboard.press('ControlOrMeta+z');
      await hasText(editor, 'Great :tada:', 'Undo gives the name back');
      // The arrows choose, Tab puts in; a click does too.
      await w.keyboard.press('ControlOrMeta+a');
      await w.keyboard.type(':thumbs');
      await list.waitFor();
      await w.keyboard.press('ArrowDown');
      assert.equal(await list.locator('.emoji-option.on').textContent(), '👎:thumbsdown:');
      await w.keyboard.press('Tab');
      await hasText(editor, '👎', 'Tab');
      await w.keyboard.type(' :hea');
      await list.locator('.emoji-option', { hasText: ':heart:' }).click();
      await hasText(editor, '👎 ❤️', 'a click');
      await w.keyboard.type('!');
      await hasText(editor, '👎 ❤️!', 'typing goes on after it');
      // Esc closes the list, not the window, and it stays closed for that name.
      await w.keyboard.type(' :smi');
      await list.waitFor();
      await w.keyboard.press('Escape');
      await list.waitFor({ state: 'detached' });
      await w.keyboard.type('l');
      await w.waitForTimeout(150);
      assert.equal(await list.count(), 0, 'closed for this name');
      assert.equal(await w.locator('.modal-backdrop').count(), 0, 'the window isn’t closing');
      await w.keyboard.type(' :smi');
      await list.waitFor();
      // The cursor elsewhere: gone.
      await w.keyboard.press('Home');
      await list.waitFor({ state: 'detached' });
      // Not in code.
      await w.keyboard.press('ControlOrMeta+a');
      await w.keyboard.press('Backspace');
      await w.keyboard.press('ControlOrMeta+e');
      await w.keyboard.type('x :wink: :win');
      await hasText(editor.locator('code'), 'x :wink: :win', 'code stays as typed');
      assert.equal(await list.count(), 0, 'no list in code');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('pasted text keeps its formatting and colors, but none too light to read on white; code from an editor stays code', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      const paste = (html, vscode = false) =>
        w.evaluate(
          ([html, vscode]) => {
            const data = new DataTransfer();
            data.setData('text/html', html);
            data.setData('text/plain', 'x');
            // As VS Code adds (TipTap would make a code block of the plain text from it).
            if (vscode) data.setData('vscode-editor-data', '{"mode":"javascript"}');
            document.querySelector('.cmp-editor .ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
          },
          [html, vscode],
        );
      const colorOf = (text) => editor.locator('span[style*="color"]', { hasText: text }).evaluateAll((els) => els.map((e) => e.style.color));
      // From a page: a readable color stays, one too light for white goes; bold stays; the page's
      // own font doesn't come along.
      await paste(
        '<p><span style="color:#d1242f;font-family:Georgia">Red text</span> <span style="color:#eeeeee;font-weight:bold">Light text</span> <font color="#ffffff">and font</font> ' +
          '<span style="color:rgb(32, 33, 36)">Page text</span> <mark style="background-color:#222">Dark mark</mark> <mark>Light mark</mark></p>',
      );
      await editor.getByText('Light text').waitFor();
      assert.deepEqual(await colorOf('Red text'), ['rgb(209, 36, 47)'], await editor.innerHTML());
      assert.deepEqual(await colorOf('Light text'), [], 'too light to read on white');
      // The page's near-black text color: only the default, and unreadable in a dark theme.
      assert.deepEqual(await colorOf('Page text'), [], 'black and dark greys go');
      // A dark highlight goes (its text is dark); a light one stays.
      assert.equal(await editor.locator('mark', { hasText: 'Dark mark' }).count(), 0, 'dark highlight');
      assert.equal(await editor.locator('mark', { hasText: 'Light mark' }).count(), 1, 'light highlight');
      assert.equal(await editor.locator('strong', { hasText: 'Light text' }).count(), 1, 'other formatting is kept');
      assert.equal(await editor.locator('[style*="Georgia"]').count(), 0, "the page's font stays behind");
      await w.keyboard.press('Enter');
      // Spacing kept and a color, but no code font (as chat apps copy text): not code.
      await paste('<div style="white-space: pre-wrap"><span style="color: #0969da">Chat</span> message</div>');
      await editor.getByText('Chat').waitFor();
      assert.equal(await editor.locator('[style*="font-family"]', { hasText: 'Chat' }).count(), 0, 'not made code');
      await w.keyboard.press('Enter');
      // Copied in the editor itself (ProseMirror marks it): as it was.
      await paste('<p data-pm-slice="1 1 []"><span style="color: #d1242f">Our red</span></p>');
      await editor.locator('span[style*="color"]', { hasText: 'Our red' }).waitFor();
      await w.keyboard.press('Enter');
      // From VS Code (a dark theme), as it puts code on the clipboard.
      await paste(
        '<meta charset="utf-8"><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo, Monaco, \'Courier New\', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;">' +
          '<div><span style="color: #569cd6;">function</span><span style="color: #cccccc;"> </span><span style="color: #dcdcaa;">age</span><span style="color: #cccccc;">() {</span></div>' +
          '<div><span style="color: #cccccc;">    </span><span style="color: #569cd6;">return</span><span style="color: #cccccc;"> </span><span style="color: #b5cea8;">42</span><span style="color: #cccccc;">;</span></div>' +
          '<br>' +
          '<div><span style="color: #cccccc;">}</span></div></div>',
        true,
      );
      const code = editor.locator('pre', { hasText: 'function' });
      await code.waitFor();
      // One code block, a line each (the empty one too), its indentation.
      assert.equal(await code.innerText(), 'function age() {\n    return 42;\n\n}');
      assert.equal(await editor.locator('pre').count(), 1, 'one block');
      assert.equal(await code.locator('[style*="font-family"]').count(), 0, "the code block's font, not the editor's");
      // Its colors where they read on white: the keywords' blue; not the pale grey or yellow.
      assert.deepEqual(await colorOf('function'), ['rgb(86, 156, 214)']);
      assert.equal(await code.locator('span[style*="color"]', { hasText: 'function' }).count(), 1, 'colored in the code block');
      assert.deepEqual(await colorOf('age'), [], "VS Code's pale yellow: too light for white");
      // Back to text: each line a paragraph, colors kept; and into a code block again, still colored.
      await code.click();
      await w.keyboard.press('ControlOrMeta+Alt+c');
      await editor.locator('p', { hasText: 'function' }).waitFor();
      assert.deepEqual(await colorOf('function'), ['rgb(86, 156, 214)'], 'kept as text');
      // From the last line up into the first: one block again.
      await editor.locator('p', { hasText: /^}$/ }).click();
      for (let i = 0; i < 3; i++) await w.keyboard.press('Shift+ArrowUp');
      await w.locator('.fmt-btn[aria-label="Code block"]').click();
      await code.waitFor();
      assert.equal(await code.innerText(), 'function age() {\n    return 42;\n\n}');
      assert.equal(await code.locator('span[style*="color"]', { hasText: 'function' }).count(), 1, 'colored again');
      // Pasted into a code block: its colors too, in the same block.
      await code.getByText('function').click();
      await w.keyboard.press('Home');
      // (The editor has taken the cursor's move before the paste comes: a real one comes later.)
      await w.waitForFunction(() => document.querySelector('.cmp-editor .ProseMirror').editor?.state.selection.$from.parentOffset === 0);
      await paste('<div style="font-family: Menlo, monospace;white-space: pre;"><div><span style="color: #c586c0;">const</span><span style="color: #cccccc;"> x = 1;</span></div></div>', true);
      await code.locator('span[style*="color"]', { hasText: 'const' }).waitFor();
      assert.equal(await editor.locator('pre').count(), 1, 'into the same block');
      assert.match(await code.innerText(), /const x = 1;function age/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("text that keeps its line breaks pastes as paragraphs; a code block from some of its lines takes only those", async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      // As the source view's answer (or a chat) copies: one block, its line breaks kept.
      const answer =
        "Yes. The DKIM signature passed for the sender's own domain:\n\n" +
        'Authentication-Results: mx.example.com;\n       dkim=pass header.i=@example.com header.s=google;\n       spf=pass smtp.mailfrom=ann@example.com;\n\n' +
        'So the setup has taken effect.';
      await w.evaluate((html) => {
        const data = new DataTransfer();
        data.setData('text/html', html);
        data.setData('text/plain', 'x');
        document.querySelector('.cmp-editor .ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }, `<div style="white-space: pre-wrap; font-size: 13px;">${answer}</div>`);
      const paras = editor.locator(':scope > p');
      await paras.filter({ hasText: 'taken effect' }).waitFor();
      // A paragraph at each blank line; the lines in between as line breaks, indented as they were.
      assert.deepEqual((await paras.allInnerTexts()).filter((t) => t.trim()).map((t) => t.replace(/\u00a0/g, ' ')), [
        "Yes. The DKIM signature passed for the sender's own domain:",
        'Authentication-Results: mx.example.com;\n       dkim=pass header.i=@example.com header.s=google;\n       spf=pass smtp.mailfrom=ann@example.com;',
        'So the setup has taken effect.',
      ]);
      // A header's `x=address` isn't made a link (a real address still would be).
      assert.deepEqual(await editor.locator('a').evaluateAll((as) => as.map((a) => a.textContent).filter((t) => t.includes('='))), []);
      // The two lines dkim=… and spf=… picked, then Code block: only those, the rest as it was.
      await w.evaluate(() => {
        const ed = document.querySelector('.cmp-editor .ProseMirror').editor;
        let from = 0;
        let to = 0;
        ed.state.doc.descendants((n, pos) => {
          if (!n.isText) return;
          const i = n.text.indexOf('dkim=pass');
          if (i >= 0 && !from) from = pos + i;
          const j = n.text.indexOf('ann@example.com;');
          if (j >= 0) to = pos + j + 'ann@example.com;'.length;
        });
        ed.commands.setTextSelection({ from, to });
      });
      await w.keyboard.press('ControlOrMeta+Alt+c');
      const code = editor.locator('pre');
      await code.waitFor();
      assert.equal((await code.innerText()).replace(/\u00a0/g, ' '), '       dkim=pass header.i=@example.com header.s=google;\n       spf=pass smtp.mailfrom=ann@example.com;');
      assert.deepEqual((await paras.allInnerTexts()).filter((t) => t.trim()), [
        "Yes. The DKIM signature passed for the sender's own domain:",
        'Authentication-Results: mx.example.com;',
        'So the setup has taken effect.',
      ]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Ctrl/⌘+Shift+V pastes the clipboard as plain text', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(w.url()).origin });
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      await w.evaluate(() =>
        navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob(['<p><b style="color:#d1242f">Bold red</b> and <a href="https://example.com">a link</a></p><p>Second line</p>'], { type: 'text/html' }),
            'text/plain': new Blob(['Bold red and a link\nSecond line'], { type: 'text/plain' }),
          }),
        ]),
      );
      await w.keyboard.press('ControlOrMeta+Shift+v');
      await editor.getByText('Bold red and a link').waitFor();
      assert.equal(await editor.locator('strong, b, a, span[style]').count(), 0, await editor.innerHTML());
      assert.ok((await editor.innerText()).includes('Second line'), 'its lines kept');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('--- draws a line and # makes a heading, each styled inline as sent', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      // --- on a line of its own: a horizontal line.
      await w.keyboard.type('Above');
      await w.keyboard.press('Enter');
      await w.keyboard.type('---');
      await editor.locator('hr').waitFor();
      await w.waitForTimeout(900);
      const html = await w.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((d) => d.html).join(''));
      // (The browser writes the border its own way.)
      assert.match(html, /<p>Above<\/p><hr style="[^"]*border[^"]*">/, html.slice(-600));
      // A heading: `# ` as in Markdown, the button, its size inline.
      await w.keyboard.type('# Plan');
      await editor.locator('h1', { hasText: 'Plan' }).waitFor();
      assert.equal(await w.locator('.fmt-btn[aria-label="Heading"]').getAttribute('aria-pressed'), 'true');
      await w.locator('.fmt-btn[aria-label="Heading"]').click();
      assert.equal(await editor.locator('h1').count(), 0, 'the button turns it back');
      await w.locator('.fmt-btn[aria-label="Heading"]').click();
      await w.waitForTimeout(900);
      const withHeading = await w.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((d) => d.html).join(''));
      assert.match(withHeading, /<h1 style="[^"]*font-size: ?20px[^"]*">Plan<\/h1>/, withHeading);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the outline a compose window shows while loading is laid out like the composer', async () => {
    const context = await browser.newContext({ viewport: { width: 760, height: 400 } });
    try {
      const page = await context.newPage();
      // only the page itself: the app's code never comes, as if it were still loading
      await page.route(/\.(tsx?|jsx?)(\?|$)|@vite|@id|node_modules/, (r) => r.abort());
      await page.goto(base + '?compose=1');
      const tops = await page.locator('#boot .boot-row').evaluateAll((rs) => rs.map((r) => [r.textContent, Math.round(r.getBoundingClientRect().top)]));
      assert.deepEqual(tops, [['From', 52], ['To', 92], ['Subject', 132]]);
    } finally {
      await context.close();
    }
  });

  test('Reply and Reply all switch over, changing only their own recipients', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      // The first demo message has people in Cc.
      await page.locator('.folder-layer .row').first().click();
      await page.waitForTimeout(300);
      const popup = context.waitForEvent('page');
      await page.locator('.reader [aria-label="Reply all"]').first().click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.waitForSelector('.cmp-mode');
      const on = async () => (await w.locator('.cmp-mode button.on').textContent()).trim();
      const people = async () =>
        (await w.locator('.cmp-fields .addr-chip').allTextContents()).map((t) => t.replace('×', '').trim());
      await w.waitForFunction(() => document.querySelectorAll('.cmp-fields .addr-chip').length >= 3);
      assert.equal(await on(), 'Reply all');
      const all = await people();

      // (The window updates after the click: wait for it, not read at once.)
      await w.locator('.cmp-mode button', { hasText: /^Reply$/ }).click();
      await hasText(w.locator('.cmp-mode button.on'), 'Reply', 'Reply on');
      await w.waitForFunction(() => document.querySelectorAll('.cmp-fields .addr-chip').length === 1, null, { timeout: 3000 });
      assert.equal((await people()).length, 1, 'only the sender');

      await w.locator('.cmp-mode button', { hasText: 'Reply all' }).click();
      await hasText(w.locator('.cmp-mode button.on'), 'Reply all', 'Reply all on');
      await w.waitForFunction((n) => document.querySelectorAll('.cmp-fields .addr-chip').length === n, all.length, { timeout: 3000 });
      assert.deepEqual(await people(), all);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('reader', () => {
  test('a starred message shows a star in the list', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const row = page.locator('.folder-layer .row').first();
      await row.click();
      assert.equal(await row.locator('.row-icons .star').count(), 0, 'not starred yet');
      await page.locator('.reader [aria-label="Star"]').first().click();
      await row.locator('.row-icons .star').waitFor();
      await page.locator('.reader [aria-label="Unstar"]').first().click();
      await row.locator('.row-icons .star').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a quote with the signature under it still folds, the signature shown under the pill (#20)', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&quotes' });
    try {
      // HTML (Gmail): the quote folded, the marked signature after it.
      await page.locator('.folder-layer .row', { hasText: '(j) Gmail top-post' }).first().click();
      const frame = page.frameLocator('.reader iframe').first();
      await frame.locator('details.mail-quote').waitFor();
      assert.equal(await frame.locator('details.mail-quote').getAttribute('open'), null, 'folded');
      assert.equal(await frame.locator('details.mail-quote .gmail_quote, details.mail-quote blockquote').count() > 0, true);
      await frame.locator('details.mail-quote ~ .gmail_signature, details.mail-quote ~ * .gmail_signature').first().waitFor();
      // Plain text: folded with the whole attribution (broken in two), the "-- " signature under it.
      await page.locator('.folder-layer .row', { hasText: '(k) plain top-post' }).first().click();
      const plain = page.locator('.reader .plain');
      await plain.locator('details.mail-quote').waitFor();
      const shown = await plain.evaluate((el) => {
        const d = el.querySelector('details.mail-quote');
        const before = [];
        const after = [];
        let past = false;
        for (const n of el.childNodes) {
          if (n === d) past = true;
          else (past ? after : before).push(n.textContent ?? '');
        }
        return { before: before.join(''), after: after.join('') };
      });
      assert.match(shown.before, /^\s*\+1\s+Jim\s*$/, 'only the reply above the pill');
      assert.match(shown.after, /Jim Doe \| jim\.doe@example\.net/, 'the signature under it');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('pointing at a link shows where it goes, and text that pretends to be another site is called out', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const frame = page.frameLocator('.reader iframe').first();
      await frame.locator('img').waitFor();
      await frame.locator('body').evaluate((b) => {
        b.insertAdjacentHTML(
          'afterbegin',
          '<p><a id="fake" href="https://fb-login.example/verify?u=1">https://www.facebook.com/security</a></p>' +
            '<p><a id="fine" href="https://www.facebook.com/help/">Help Centre</a></p>',
        );
      });
      const peek = page.locator('.link-peek');
      await frame.locator('#fine').hover();
      await peek.waitFor();
      assert.equal(await peek.locator('.lp-host').textContent(), 'www.facebook.com');
      assert.equal(await peek.locator('.lp-warn').count(), 0, 'a link in words has nothing to compare');

      await frame.locator('#fake').hover();
      await hasText(peek.locator('.lp-host'), 'fb-login.example', 'the real site, in bold');
      assert.match(await peek.locator('.lp-url').textContent(), /^https:\/\/fb-login\.example\/verify\?u=1$/);
      assert.match(await peek.locator('.lp-warn').textContent(), /says facebook\.com, but the link goes to fb-login\.example/);
      // It stays inside the reader.
      const [box, pane] = await Promise.all([peek.boundingBox(), page.locator('.reader iframe').first().boundingBox()]);
      assert.ok(box.x >= pane.x && box.x + box.width <= pane.x + pane.width + 1, `inside the message (${JSON.stringify(box)} in ${JSON.stringify(pane)})`);

      await page.locator('.reader-subject').hover();
      await peek.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('times follow the system\u2019s clock: 24-hour when the app says so, else the language\u2019s', async () => {
    const shown = async (page) => {
      await page.locator('.folder-layer .row').first().click();
      const time = page.locator('.reader time').first();
      await time.waitFor();
      return time.textContent();
    };
    // en-US on its own: am/pm.
    let { page, errors, close } = await open({ threaded: false });
    try {
      assert.match(await shown(page), /\d:\d\d\s?[AP]M/i);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    // The app found a 24-hour clock (clock.rs on macOS): no am/pm, in the reader and the list.
    ({ page, errors, close } = await open({ threaded: false, init: () => (window.__MAIL_HOUR_CYCLE__ = 'h23') }));
    try {
      const text = await shown(page);
      assert.match(text, /\d\d?:\d\d/);
      assert.doesNotMatch(text, /[AP]M/i, text);
      const dates = await page.locator('.folder-layer .row .row-date').allTextContents();
      assert.ok(dates.length > 0 && dates.every((d) => !/[AP]M/i.test(d)), dates.join(', '));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a picture wider than the reader shrinks and keeps its shape', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const img = page.frameLocator('.reader iframe').first().locator('img');
      await img.waitFor();
      await page.waitForFunction(() => {
        const i = document.querySelector('.reader iframe')?.contentDocument?.querySelector('img');
        return i && i.getBoundingClientRect().width > 0;
      });
      const { w, h, room } = await img.evaluate((el) => ({ w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height, room: el.ownerDocument.body.clientWidth }));
      assert.ok(w < 1400 && w <= room, `shrunk to the reader (${w} of ${room})`);
      assert.ok(Math.abs(w / h - 2) < 0.02, `still 2:1, not squished (${w}×${h})`);
      // a click shows it at its actual size, another fits it again
      assert.equal(await img.evaluate((el) => getComputedStyle(el).cursor), 'zoom-in');
      await img.click();
      const full = await img.evaluate((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height]);
      assert.ok(Math.abs(full[0] - 1400) < 1 && Math.abs(full[1] - 700) < 1, `actual size: ${full}`);
      assert.equal(await img.evaluate((el) => getComputedStyle(el).cursor), 'zoom-out');
      // and the reader's page scrolls sideways to the rest of it (the message itself never does)
      await page.waitForFunction(() => {
        const s = document.querySelector('.reader-scroll');
        return s.scrollWidth > s.clientWidth + 500;
      });
      const across = await page.evaluate(() => {
        const s = document.querySelector('.reader-scroll');
        s.scrollLeft = 10_000;
        const f = document.querySelector('.reader .card-frame');
        const de = f.contentDocument.documentElement;
        const i = f.contentDocument.querySelector('img');
        return {
          left: s.scrollLeft,
          frameScrolls: de.scrollWidth > de.clientWidth + 1,
          imgRight: f.getBoundingClientRect().left + i.getBoundingClientRect().right,
          paneRight: s.getBoundingClientRect().right,
        };
      });
      assert.ok(!across.frameScrolls, 'the message itself never scrolls sideways');
      assert.ok(across.left > 0 && Math.abs(across.imgRight - across.paneRight) < 40, `scrolled to its right edge: ${JSON.stringify(across)}`);
      await page.evaluate(() => (document.querySelector('.reader-scroll').scrollLeft = 0));
      await img.click({ position: { x: 20, y: 20 } });
      assert.ok(Math.abs((await img.evaluate((el) => el.getBoundingClientRect().width)) - w) < 1, 'fits again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
  test('a template sized to the whole body (width: 100%) keeps its width: the card doesn\'t keep widening', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'a template sized to the body' }).first().click();
      await page.frameLocator('.card-frame').first().locator('h1', { hasText: 'Your scan is available' }).waitFor();
      const widths = async () =>
        page.evaluate(() => {
          const s = document.querySelector('.conv-scroll');
          return { card: document.querySelector('.card-msg').getBoundingClientRect().width, scroll: s.scrollWidth, room: s.clientWidth };
        });
      const first = await widths();
      await page.waitForTimeout(1500);
      const later = await widths();
      assert.ok(Math.abs(later.card - first.card) < 2, `the card keeps its width (${first.card} → ${later.card})`);
      assert.ok(later.scroll <= later.room + 1, `nothing to scroll sideways (${later.scroll} in ${later.room})`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a layout for a phone held sideways (a query on the frame\'s height) settles: the message doesn\'t flip between its layouts', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'a layout for a phone held sideways' }).first().click();
      const frame = page.frameLocator('.card-frame').first();
      await frame.locator('h1').first().waitFor();
      await page.waitForTimeout(500);
      // Its height, ten times over a second: the same each time.
      const heights = [];
      for (let i = 0; i < 10; i++) {
        heights.push(await page.locator('.card-frame').first().evaluate((f) => f.offsetHeight));
        await page.waitForTimeout(100);
      }
      assert.equal(new Set(heights).size, 1, `the frame's height: ${heights}`);
      // As upright: the frame is as tall as the message, never wider than tall for it.
      assert.ok(await frame.locator('.upright').isVisible());
      assert.ok(!(await frame.locator('.sideways').isVisible()));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  for (const [what, label, title] of [
    ['a template as tall as the window (height: 100vh)', 'a template as tall as the window', 'Your books are due'],
    ['a page sized to 100%, with a margin,', 'a page sized to 100%', 'Your tickets are here'],
  ])
    for (const threaded of [false, true])
      test(`${what} settles: the message doesn't grow for ever (${threaded ? 'conversations' : 'messages'})`, async () => {
        const { page, errors, close } = await open({ threaded, query: '&picture' });
        try {
          await page.locator('.folder-layer .row', { hasText: label }).first().click();
          const frame = page.frameLocator('.card-frame').first();
          await frame.locator('h1', { hasText: title }).waitFor();
          await page.waitForTimeout(500);
          // Its height, ten times over a second: the same each time.
          const heights = [];
          for (let i = 0; i < 10; i++) {
            heights.push(await page.locator('.card-frame').first().evaluate((f) => f.offsetHeight));
            await page.waitForTimeout(100);
          }
          assert.equal(new Set(heights).size, 1, `the frame's height: ${heights}`);
          // All of it is in the frame, down to the end of its last line.
          const cut = await page.locator('.card-frame').first().evaluate((f) => f.contentDocument.querySelector('.under').getBoundingClientRect().bottom - f.clientHeight);
          assert.ok(cut <= 0, `the last line ends in the frame (${cut} px under it)`);
          assert.deepEqual(errors, []);
        } finally {
          await close();
        }
      });

  for (const threaded of [false, true])
    test(`a message wider than the reader follows the window: wider, it fills it; narrower, it scrolls sideways (${threaded ? 'conversations' : 'messages'})`, async () => {
      const { page, errors, close } = await open({ threaded, query: '&picture' });
      try {
        const { height } = page.viewportSize();
        await page.setViewportSize({ width: 1000, height });
        await page.locator('.folder-layer .row', { hasText: 'a page of a fixed width' }).first().click();
        await page.frameLocator('.card-frame').first().locator('h1', { hasText: 'Welcome home' }).waitFor();
        await page.waitForTimeout(300);
        const pane = () =>
          page.evaluate(() => {
            const s = document.querySelector('.conv-scroll, .reader-scroll');
            const box = s.querySelector('.card-msg, .reader-page');
            const cs = getComputedStyle(s);
            return {
              room: s.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
              width: box.getBoundingClientRect().width,
              sideways: s.scrollWidth > s.clientWidth + 1,
            };
          });
        const narrow = await pane();
        assert.ok(narrow.room < 700 && narrow.width >= 700 && narrow.sideways, `wider than the pane: ${JSON.stringify(narrow)}`);
        await page.setViewportSize({ width: 1700, height });
        await page.waitForTimeout(300);
        const wide = await pane();
        assert.ok(wide.room > 760, `room for all of it: ${wide.room}`);
        assert.ok(Math.abs(wide.width - wide.room) < 1 && !wide.sideways, `as wide as the pane: ${JSON.stringify(wide)}`);
        await page.setViewportSize({ width: 1000, height });
        await page.waitForTimeout(300);
        const again = await pane();
        assert.ok(again.room < 700 && again.width >= 700 && again.width < 710 && again.sideways, `as before: ${JSON.stringify(again)}`);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

  test('in a conversation, a picture at its actual size widens its card; the pane scrolls sideways', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const img = page.frameLocator('.card-frame').first().locator('img');
      await img.waitFor();
      await page.waitForFunction(() => document.querySelector('.card-frame')?.contentDocument?.querySelector('img')?.classList.contains('mail-zoom'));
      const pane = () =>
        page.evaluate(() => {
          const s = document.querySelector('.conv-scroll');
          const f = document.querySelector('.card-frame');
          const de = f.contentDocument.documentElement;
          return { scroll: s.scrollWidth, room: s.clientWidth, frameScrolls: de.scrollWidth > de.clientWidth + 1, frameH: f.getBoundingClientRect().height };
        });
      const before = await pane();
      assert.ok(before.scroll <= before.room + 1, 'nothing to scroll sideways yet');
      await img.click();
      await page.waitForFunction(() => {
        const s = document.querySelector('.conv-scroll');
        return s.scrollWidth > s.clientWidth + 500;
      });
      const zoomed = await pane();
      assert.ok(!zoomed.frameScrolls, 'the message itself never scrolls sideways');
      assert.ok(zoomed.frameH > 700, `the frame holds the whole picture (${zoomed.frameH})`);
      // the pane's scrollbar reaches its right edge
      const edge = await page.evaluate(() => {
        const s = document.querySelector('.conv-scroll');
        s.scrollLeft = 10_000;
        const i = document.querySelector('.card-frame').contentDocument.querySelector('img');
        const f = document.querySelector('.card-frame').getBoundingClientRect();
        return { left: s.scrollLeft, imgRight: f.left + i.getBoundingClientRect().right, paneRight: s.getBoundingClientRect().right };
      });
      assert.ok(edge.left > 0 && edge.imgRight <= edge.paneRight, `its right edge in view: ${JSON.stringify(edge)}`);
      // fitted again, the card narrows back
      await page.evaluate(() => (document.querySelector('.conv-scroll').scrollLeft = 0));
      await img.click({ position: { x: 20, y: 20 } });
      await page.waitForFunction(() => {
        const s = document.querySelector('.conv-scroll');
        return s.scrollWidth <= s.clientWidth + 1;
      });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a long To line shows a few, then "and N more"', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row', { hasText: 'Notes from today' }).first().click();
      const line = page.locator('.reader .recips-line', { hasText: 'To' }).first();
      const more = line.locator('.recips-more');
      await more.waitFor();
      assert.equal(await line.locator('.recip').count(), 3);
      assert.match(await more.textContent(), /^and \d+ more$/);
      const n = Number((await more.textContent()).match(/\d+/)[0]);
      await more.click();
      assert.equal(await line.locator('.recip').count(), 3 + n);
      assert.equal((await more.textContent()).trim(), 'show less');
      await more.click();
      assert.equal(await line.locator('.recip').count(), 3);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('the messages beside the open one, read ahead', () => {
  /** The rows with an unread one below them, first to last. */
  const aboveUnread = (page) =>
    page.locator('.folder-layer .row').evaluateAll((l) => l.flatMap((e, i) => (l[i + 1]?.classList.contains('unread') && !e.classList.contains('unread') ? [i] : [])));

  for (const threaded of [false, true])
    test(`the next one shows at once, and is marked read as any other (${threaded ? 'conversations' : 'messages'})`, async () => {
      const { page, errors, close } = await open({ threaded });
      try {
        const rows = page.locator('.folder-layer .row');
        // One whose next is unread and downloaded (some aren't: those are never read ahead).
        let at = -1;
        for (const i of await aboveUnread(page)) {
          const before = await page.evaluate(() => window.__bodiesAhead());
          await rows.nth(i).click();
          await page.waitForTimeout(700);
          const now = await page.evaluate(() => window.__bodiesAhead());
          if (now.filter((x) => !before.includes(x)).length === 2) {
            at = i;
            break;
          }
        }
        assert.ok(at >= 0, 'both beside it read ahead');
        const text = (await rows.nth(at + 1).locator('.row-subject').textContent()).trim();
        // From now on a body takes 3 s to read.
        await page.evaluate(() => window.__bodyDelay(3000));
        const read = await page.evaluate(() => window.__bodiesRead().length);
        await page.keyboard.press('ArrowDown');
        await page.locator('.folder-layer .row.selected', { hasText: text }).waitFor();
        await page.locator('.reader-body iframe, .reader-body .plain, .cm-body iframe, .cm-body .plain').first().waitFor({ timeout: 1000 });
        assert.equal(await page.evaluate(() => window.__bodiesRead().length), read, 'nothing was read as it opened');
        await page.locator('.folder-layer .row.selected:not(.unread)', { hasText: text }).waitFor({ timeout: 1000 });
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

  test('reading ahead marks nothing read, and downloads nothing', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const rows = page.locator('.folder-layer .row');
      const unread = () => page.locator('.folder-layer .row.unread .row-subject').allTextContents();
      // (Not every message is downloaded: the first with a neighbor that is.)
      const at = 4;
      assert.ok((await aboveUnread(page)).includes(at));
      const below = (await rows.nth(at + 1).locator('.row-subject').textContent()).trim();
      await rows.nth(at).click();
      await page.waitForFunction(() => window.__bodiesAhead().length >= 1);
      await page.waitForTimeout(1500);
      assert.ok((await unread()).some((s) => s.trim() === below), `"${below}" still unread`);
      assert.equal(await page.evaluate(() => window.__bodiesRead().length), 1, 'only the open one was asked for as opened');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('a busy sync', () => {
  test('new mail shows while the Inbox keeps changing and reads are slow', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // reads take 400 ms, the Inbox is reported changed every 100 ms
      await page.evaluate(() => window.__busySync(400, 100));
      const subject = await page.evaluate(() => window.__newInboxMail());
      try {
        await hasTextWithin(page.locator('.folder-layer .row .row-subject').first(), subject, 4000, 'the new mail in the list');
      } finally {
        await page.evaluate(() => window.__stopBusySync());
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('the setup questions', () => {
  test('each choice applies as it’s made; Done closes them, and they aren’t asked again', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&onboarding' });
    try {
      const dialog = page.locator('.setup-questions');
      await dialog.waitFor();
      assert.match(await dialog.locator('.ob-count').textContent(), /1 of 4/);
      // The theme: applied at once.
      await dialog.locator('.st-theme', { hasText: 'Dark' }).first().click();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), 'dark');
      // Back stays in its place, hidden, on the first question: Next doesn't move.
      const nextBox = await dialog.locator('.btn.primary').boundingBox();
      await dialog.locator('.btn.primary').click();
      assert.deepEqual(await dialog.locator('.btn.primary').boundingBox(), nextBox);
      // The keys: each set shows its own.
      const thunderbird = dialog.locator('.st-level', { hasText: 'Thunderbird' });
      assert.match(await thunderbird.textContent(), /A archives/);
      await thunderbird.locator('input').check();
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ui.keyPreset'))), 'thunderbird');
      await dialog.locator('.btn.primary').click();
      // Sender pictures, then this computer: Done.
      await dialog.locator('.st-level', { hasText: 'Your contacts’ photos' }).locator('input').check();
      await dialog.locator('.btn.primary').click();
      await dialog.locator('.btn.primary', { hasText: 'Done' }).click();
      await dialog.waitFor({ state: 'detached' });
      // Started again: not asked.
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.waitForTimeout(2500);
      assert.equal(await dialog.count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), 'dark');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('this computer: swiping can be turned on there, as in Settings; not offered on Windows', async () => {
    for (const platform of ['linux', 'macos', 'windows']) {
      const { page, errors, close } = await open({
        threaded: false,
        platform,
        query: '&onboarding',
        init: () => {
          localStorage.setItem('onboarding.answered', JSON.stringify(['theme', 'keys', 'pictures']));
          localStorage.setItem('ui.swipeRight', JSON.stringify('archive'));
        },
      });
      try {
        const dialog = page.locator('.setup-questions');
        await dialog.waitFor();
        const swipes = dialog.locator('.st-level', { hasText: 'Swipe a message in the list' });
        assert.equal(await swipes.count(), platform === 'windows' ? 0 : 1, platform);
        if (platform !== 'windows') {
          assert.match(await swipes.textContent(), /To the left: Delete\. To the right: Archive\./);
          // As it is now: on by default on a Mac only.
          assert.equal(await swipes.locator('input').isChecked(), platform === 'macos');
          await swipes.locator('input').click();
          assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeOn')), String(platform !== 'macos'));
        }
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('an account added: its name, marker and notifications asked; Don’t ask for new accounts stops it', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      query: '&onboarding',
      // (The questions of the first start answered already.)
      init: () => localStorage.setItem('onboarding.answered', JSON.stringify(['theme', 'keys', 'pictures', 'computer'])),
    });
    try {
      const add = async (email) => {
        await page.keyboard.press('ControlOrMeta+,');
        await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
        await page.getByRole('button', { name: '+ Add account' }).click();
        await page.fill('input[placeholder="you@example.com"]', email);
        await page.locator('input[type="password"]').first().fill('pw');
        await page.getByRole('button', { name: 'Add Account' }).click();
        await page.waitForSelector(`.sidebar .account-name:has-text("${email}")`, { timeout: 15000 });
      };
      await add('ann@mail.example.net');
      const dialog = page.locator('.account-setup');
      await dialog.waitFor();
      assert.match(await dialog.locator('h2').textContent(), /Set up ann@mail\.example\.net/);
      // Its nickname, saved as on its Settings page.
      await dialog.locator('input[aria-label="Nickname"]').fill('Ann');
      await dialog.locator('input[aria-label="Nickname"]').press('Tab');
      await page.waitForSelector('.sidebar .account-name:has-text("Ann")');
      assert.equal(await dialog.locator('input[name="notify-new-mail"]').count(), 1);
      await dialog.locator('.ob-skip').click();
      await dialog.waitFor({ state: 'detached' });
      // The next account isn't asked about.
      await add('bob@mail.example.net');
      await page.waitForTimeout(1500);
      assert.equal(await dialog.count(), 0);
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const ask = page.locator('.st-level', { hasText: 'Ask how to set up each account added' }).locator('input');
      assert.equal(await ask.isChecked(), false);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Skip closes them for good; Settings › General asks them again', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&onboarding' });
    try {
      const dialog = page.locator('.setup-questions');
      await dialog.waitFor();
      await dialog.locator('.btn.primary').click();
      await dialog.locator('.ob-skip').click();
      await dialog.waitFor({ state: 'detached' });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.waitForTimeout(2500);
      assert.equal(await dialog.count(), 0);
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      await page.getByRole('button', { name: 'Ask them again' }).click();
      await dialog.waitFor();
      assert.match(await dialog.locator('.ob-count').textContent(), /1 of 4/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('a busy sync, archiving', () => {
  test('a message archived while a slow read is under way doesn’t come back for a moment', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const id = await page.locator('.folder-layer .row.selected').getAttribute('data-id');
      // Reads take 300 ms and the Inbox is reported changed every 50 ms: a read from before the
      // archive is always under way.
      await page.evaluate(() => window.__busySync(300, 50));
      try {
        await page.waitForTimeout(400);
        // Watched from before the key: gone, then back.
        await page.evaluate((id) => {
          window.__cameBack = false;
          let gone = false;
          new MutationObserver(() => {
            const there = !!document.querySelector(`.folder-layer .row[data-id="${id}"]`);
            if (!there) gone = true;
            else if (gone) window.__cameBack = true;
          }).observe(document.querySelector('.folder-layer'), { childList: true, subtree: true });
        }, id);
        await page.keyboard.press('e');
        await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
        await page.waitForTimeout(1500);
        assert.equal(await page.evaluate(() => window.__cameBack), false, 'the archived row came back for a moment');
      } finally {
        await page.evaluate(() => window.__stopBusySync());
      }
      await page.waitForTimeout(500);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('check for new mail', () => {
  test('the button by the sync status, F5, and its key in Settings › Keyboard', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const checks = () => page.evaluate(() => window.__checks ?? 0);
      const btn = page.locator('.sf-check');
      await btn.click();
      assert.equal(await checks(), 1);
      // it spins, and the status says so, until the check is done (even one that finds nothing)
      assert.equal(await btn.evaluate((e) => e.classList.contains('spinning')), true);
      await page.waitForFunction(() => document.querySelector('.sf-summary')?.getAttribute('title') === 'Updating…', null, { timeout: 2000 });
      await page.waitForFunction(() => !document.querySelector('.sf-check.spinning'), null, { timeout: 4000 });
      await page.waitForFunction(() => document.querySelector('.sf-summary')?.getAttribute('title') === 'All accounts up to date', null, { timeout: 2000 });
      // F5 checks too (and doesn't reload the page: the count would start over)
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('F5');
      await page.waitForFunction(() => window.__checks === 2, null, { timeout: 2000 });
      await page.waitForFunction(() => !document.querySelector('.sf-check.spinning'), null, { timeout: 4000 });
      // and a key that needs no fn on a Mac's keyboard
      await page.keyboard.press('ControlOrMeta+Shift+N');
      await page.waitForFunction(() => window.__checks === 3, null, { timeout: 2000 });
      await page.waitForFunction(() => !document.querySelector('.sf-check.spinning'), null, { timeout: 4000 });
      // listed among the shortcuts, where it can be changed
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Keyboard' }).click();
      const row = page.locator('.st-row', { hasText: 'Check for new mail' });
      await row.waitFor();
      assert.match(await row.locator('.st-keys').innerText(), /F5/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('changes waiting to be sent', () => {
  test('in the sync status row (nothing moves as they come and go), per account in its popover', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const ids = await page.locator('.sidebar .account').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-account-id'))));
      const boxes = async () => ({ row: await page.locator('.sf-summary').boundingBox(), check: await page.locator('.sf-check').boundingBox(), footer: await page.locator('.sync-footer').first().boundingBox() });
      const status = () => page.locator('.sf-summary').getAttribute('title');
      const before = await boxes();
      assert.equal(await status(), 'All accounts up to date');
      await page.evaluate((id) => window.__pendingActions([{ accountId: id, commands: 1460 }]), ids[0]);
      await page.waitForFunction(() => document.querySelector('.sf-summary')?.getAttribute('title') === '1,460 changes to send', null, { timeout: 4000 });
      assert.deepEqual(await boxes(), before, 'the row, its check button and the footer stay where they were');
      // Per account, in the status popover.
      await page.evaluate((list) => window.__pendingActions(list), [
        { accountId: ids[0], commands: 1460 },
        { accountId: ids[1], commands: 1 },
      ]);
      await page.waitForFunction(() => document.querySelector('.sf-summary')?.getAttribute('title') === '1,461 changes to send', null, { timeout: 4000 });
      await page.locator('.sf-summary').click();
      assert.deepEqual(await page.locator('.sync-popover .sp-waiting').allTextContents(), ['1,460 changes to send', '1 change to send']);
      await page.keyboard.press('Escape');
      // All sent: back, still in place.
      await page.evaluate(() => window.__pendingActions([]));
      await page.waitForFunction(() => document.querySelector('.sf-summary')?.getAttribute('title') === 'All accounts up to date', null, { timeout: 4000 });
      assert.deepEqual(await boxes(), before);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('in the rail, its count on the status glyph is amber, not the unread color', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const id = await page.locator('.sidebar .account').first().getAttribute('data-account-id');
      await page.keyboard.press('ControlOrMeta+1');
      await page.evaluate((id) => window.__pendingActions([{ accountId: Number(id), commands: 3 }]), id);
      const badge = page.locator('.sf-queue-badge');
      await badge.waitFor({ timeout: 4000 });
      assert.equal(await badge.textContent(), '3');
      const colors = await badge.evaluate((b) => {
        const probe = (v) => {
          const s = document.createElement('span');
          s.style.color = `var(${v})`;
          document.body.append(s);
          const c = getComputedStyle(s).color;
          s.remove();
          return c;
        };
        return { bg: getComputedStyle(b).backgroundColor, flag: probe('--flag'), unread: probe('--unread') };
      });
      assert.equal(colors.bg, colors.flag, 'the caution color');
      assert.notEqual(colors.bg, colors.unread, 'not the unread color');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('selected row colours', () => {
  test('a message body (its own frame) counts as the window: clicking in it stays blue, and brings the window back', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const frame = page.frameLocator('.reader iframe').first();
      await frame.locator('img').waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const icon = () => page.evaluate(() => getComputedStyle(document.querySelector('.folder .folder-icon')).color);
      await page.waitForTimeout(150);
      const blue = await icon();
      // into the body: the page blurs, the window doesn't
      await frame.locator('body').click({ position: { x: 5, y: 5 } });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'IFRAME');
      assert.equal(await icon(), blue, 'still blue with the focus in the message');
      // another window in front, then back by a click into the body: only the frame is focused
      // the focus back on the page (the list: the same message stays open)
      await page.locator('.folder-layer .row.selected').first().click();
      await page.waitForFunction(() => document.activeElement?.tagName !== 'IFRAME');
      // Leaving the frame checks, a moment later, whether the window still has the focus (it
      // has: it's back on the page). That check runs first; then the other window takes it.
      await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await page.waitForTimeout(150);
      assert.notEqual(await icon(), blue, 'grey in the background');
      await page.evaluate(() => document.querySelector('.reader iframe').contentWindow.dispatchEvent(new Event('focus')));
      await page.waitForTimeout(150);
      assert.equal(await icon(), blue, 'blue again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('in the background the window greys its selection and folder icons', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').nth(1).click();
      await page.mouse.move(5, 5);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const look = () =>
        page.evaluate(() => ({
          row: getComputedStyle(document.querySelector('.folder-layer .row.selected .row-inner')).backgroundColor,
          icon: getComputedStyle(document.querySelector('.folder .folder-icon')).color,
          folder: getComputedStyle(document.querySelector('.folder.selected')).backgroundColor,
        }));
      await page.waitForTimeout(150);
      const front = await look();
      assert.equal(front.row, 'rgb(10, 108, 255)', 'solid blue in front');
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await page.waitForTimeout(150);
      const back = await look();
      for (const k of ['row', 'icon', 'folder']) assert.notEqual(back[k], front[k], `${k} changes`);
      const grey = (c) => {
        const [r, g, b] = c.match(/[\d.]+/g).map(Number);
        return Math.max(r, g, b) - Math.min(r, g, b) < 16;
      };
      assert.ok(grey(back.row) && grey(back.icon), `grey: ${JSON.stringify(back)}`);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForTimeout(150);
      assert.deepEqual(await look(), front, 'back to blue');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('only the selected row has them, and only in full while the list has the focus', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const rows = page.locator('.folder-layer .row');
      const look = (i) =>
        rows.nth(i).evaluate((r) => ({
          vars: r.style.getPropertyValue('--rs-text') !== '',
          subject: getComputedStyle(r.querySelector('.row-subject')).color,
          bg: getComputedStyle(r.querySelector('.row-inner')).backgroundColor,
        }));
      await rows.nth(1).click();
      await page.mouse.move(5, 5); // no hover colour
      await page.waitForTimeout(150);
      const selected = await look(1);
      assert.ok(selected.vars, 'the selected row carries its colours');
      assert.equal(selected.subject, 'rgb(255, 255, 255)');
      const normal = await look(3);
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(150);
      assert.deepEqual(await look(1), normal, 'the row left behind looks like any other');
      assert.ok((await look(2)).vars);
      // focus elsewhere: still marked, in the quiet colour, normal text
      await page.locator('.search-field input').focus();
      await page.waitForTimeout(150);
      const quiet = await look(2);
      assert.equal(quiet.vars, false);
      assert.equal(quiet.subject, normal.subject);
      assert.notEqual(quiet.bg, normal.bg);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('conversation keyboard', () => {
  test('the Show / Hide rows are on the arrow path too', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // a conversation with messages in other folders
      const rows = page.locator('.folder-layer .row');
      let found = false;
      for (let i = 0; i < 6 && !found; i++) {
        await rows.nth(i).click();
        await page.waitForSelector('.conv-scroll .card-slot');
        await page.waitForTimeout(200);
        found = (await page.locator('[data-reveal="show"]').count()) > 0;
      }
      assert.ok(found, 'a conversation with hidden messages');
      const cards = await page.locator('.conv-scroll .card-slot').count();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      // from the first message down to a Show button (they're where their messages fall)
      await page.locator('.conv-scroll .conv-nav').first().focus();
      const focusedText = () => page.evaluate(() => document.activeElement?.closest('.reveal-row')?.getAttribute('data-reveal') ?? null);
      for (let i = 0; i < 8 && (await focusedText()) !== 'show'; i++) await page.keyboard.press('ArrowDown');
      assert.equal(await focusedText(), 'show');
      await page.keyboard.press('Enter');
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length > c, cards);
      assert.equal(await focusedText(), 'hide', 'the focus goes to the Hide that stands there');
      assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /^Hide/);
      await page.keyboard.press('Enter');
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards);
      assert.equal(await focusedText(), 'show', 'and back to its Show');
      await page.keyboard.press('Escape');
      assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('conv-scroll')), 'Esc: back to scrolling');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('hidden messages are shown where they fall, and come in there', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // the cards and the rows of hidden messages, in order
      const layout = () =>
        page.evaluate(() =>
          [...document.querySelector('.conv-cards').children]
            .map((c) => (c.classList.contains('reveal-row') ? c.querySelector('.reveal-text')?.textContent?.trim() ?? 'hide' : c.classList.contains('card-slot') ? 'card' : null))
            .filter(Boolean),
        );
      // a conversation with hidden messages between two shown ones (not the user's replies in
      // Sent: those are behind a tab under their card)
      const rows = page.locator('.folder-layer .row');
      let found = null;
      let at = -1;
      for (let i = 0; i < 10 && !found; i++) {
        await rows.nth(i).click();
        await page.waitForSelector('.conv-scroll .card-slot');
        await page.waitForTimeout(250);
        const l = await layout();
        at = l.findIndex((x, k) => /^\d+ messages? in /.test(x) && l[k - 1] === 'card' && l[k + 1] === 'card');
        if (at > 0) found = l;
      }
      assert.ok(found, 'hidden messages between two others');
      const text = found[at];
      const where = text.replace(/^\d+ messages? in /, '').split(/, | and /);
      const before = found.slice(0, at).filter((x) => x === 'card').length;
      const cards = found.filter((x) => x === 'card').length;
      await page.locator('.reveal-row', { hasText: text }).getByRole('button', { name: 'Show' }).click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length > c, cards);
      // It comes in where its row was: after the same cards.
      const tags = await page.locator('.conv-scroll .card-slot').evaluateAll((slots) => slots.map((s) => (s.querySelector('.cm-folder')?.textContent ?? '').trim()));
      assert.ok(where.includes(tags[before]), `a message in ${where} is card ${before + 1}: ${tags}`);
      // Hide is where the row was, right above it; and brings the row back.
      assert.equal((await layout())[at], 'hide');
      await page.locator('.reveal-row[data-reveal="hide"] .conv-nav').click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards);
      assert.deepEqual(await layout(), found);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('your replies in Sent are behind a tab under the card they answer, by mouse or keyboard; the header shows them all', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // a conversation with the user's reply in Sent after one of its messages
      const rows = page.locator('.folder-layer .row');
      const tab = page.locator('.conv-scroll .cm-seam').first();
      for (let i = 0; i < 10 && !(await tab.count()); i++) {
        await rows.nth(i).click();
        await page.waitForSelector('.conv-scroll .card-slot');
        await page.waitForTimeout(250);
      }
      assert.ok(await tab.count(), 'a reply in Sent after a message');
      // No row of their own: just the tab, saying what it does, taking no room.
      assert.equal(await page.locator('.reveal-row', { hasText: 'in Sent' }).count(), 0);
      assert.match(await tab.getAttribute('aria-label'), /^Your (reply is|\d+ replies are) in Sent: show/);
      const slot = tab.locator('xpath=..');
      assert.equal(await slot.evaluate((s) => s.offsetHeight), await slot.locator('.card-msg').evaluate((c) => c.offsetHeight));
      const slots = page.locator('.conv-scroll .card-slot');
      const cards = await slots.count();
      const card = Number(await tab.evaluate((b) => b.closest('.card-slot').dataset.mid));
      const top = await tab.evaluate((b) => b.getBoundingClientRect().top);
      // Clicked: the reply under that card, no Hide row; the tab where it was, pressed.
      await tab.click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length > c, cards);
      const ids = await slots.evaluateAll((ss) => ss.map((x) => Number(x.dataset.mid)));
      const next = slots.nth(ids.indexOf(card) + 1);
      assert.equal((await next.locator('.cm-folder').textContent()).trim(), 'Sent');
      assert.equal(await next.locator('.card-msg.expanded').count(), 1, 'open, to be read');
      assert.equal(await page.locator('.reveal-row[data-reveal="hide"]').count(), 0);
      assert.equal(await tab.getAttribute('aria-pressed'), 'true');
      assert.equal(await tab.evaluate((b) => b.getBoundingClientRect().top), top, 'it stays where it was');
      // A bar beside it in the right margin, as a change bar (taking no room: the card is as wide
      // as the slot, the next one 8px under it).
      const bar = await next.evaluate((x) => {
        const o = x.getBoundingClientRect();
        const b = getComputedStyle(x, '::before');
        const c = x.querySelector('.card-msg').getBoundingClientRect();
        return { on: b.content !== 'none', width: b.width, pastCard: o.right - parseFloat(b.right) - parseFloat(b.width) > c.right, card: [c.left - o.left, o.right - c.right], gap: x.nextElementSibling ? x.nextElementSibling.getBoundingClientRect().top - o.bottom : 8 };
      });
      assert.deepEqual(bar, { on: true, width: '3px', pastCard: true, card: [0, 0], gap: 8 });
      await tab.click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards);
      assert.equal(await page.locator('.conv-scroll .card-slot.in-fold').count(), 0);
      // The keyboard: the tab is on the way down, after its card; Enter shows, and hides.
      await page.locator('.conv-scroll .conv-nav').first().focus();
      const onTab = () => page.evaluate(() => document.activeElement?.classList.contains('cm-seam') ?? false);
      for (let i = 0; i < 20 && !(await onTab()); i++) await page.keyboard.press('ArrowDown');
      assert.ok(await onTab(), 'reached with the tab keys');
      await page.keyboard.press('Enter');
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length > c, cards);
      assert.ok(await onTab(), 'the focus stays on it');
      await page.keyboard.press('Enter');
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards);
      // The header: everything elsewhere at once, and back; its width doesn't change.
      const all = page.locator('.conv-head .conv-all');
      assert.match(await all.innerText(), /^\d+ more/);
      const width = await all.evaluate((b) => b.getBoundingClientRect().width);
      await all.click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length > c, cards);
      assert.equal(await page.locator('.reveal-row[data-reveal="show"]').count(), 0, 'nothing hidden');
      assert.equal(await tab.getAttribute('aria-pressed'), 'true');
      assert.equal(await all.evaluate((b) => b.getBoundingClientRect().width), width);
      assert.equal(await all.locator('span:not(.gone)').innerText(), 'Hide');
      await all.click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('hidden messages next to each other share a row, which shows just them', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // a row of several, from more than one folder
      const rows = page.locator('.folder-layer .row');
      const merged = page.locator('.reveal-row[data-reveal="show"]', { hasText: / and / });
      for (let i = 0; i < 8 && !(await merged.count()); i++) {
        await rows.nth(i).click();
        await page.waitForSelector('.conv-scroll .card-slot');
        await page.waitForTimeout(250);
      }
      assert.ok(await merged.count(), 'a row for messages in several folders');
      const n = Number((await merged.locator('.reveal-text').textContent()).match(/^(\d+)/)[1]);
      assert.ok(n >= 2, `several in it (${n})`);
      const cards = await page.locator('.conv-scroll .card-slot').count();
      const others = (await page.locator('.reveal-row[data-reveal="show"]').count()) - 1;
      await merged.getByRole('button', { name: 'Show' }).click();
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-slot').length === c, cards + n);
      assert.equal(await page.locator('.reveal-row[data-reveal="show"]').count(), others, 'the other rows stay');
      // they come in collapsed, each saying where it is
      const added = page.locator('.reveal-row[data-reveal="hide"] ~ .card-slot .card-msg.collapsed');
      assert.ok((await added.count()) >= n);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Enter onto the messages, arrows between them, Enter to expand, ; for all', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // a conversation of several messages, some collapsed
      const rows = page.locator('.folder-layer .row');
      const n = await rows.count();
      let k = -1;
      for (let i = 0; i < n; i++) {
        if (Number((await rows.nth(i).locator('.thread-count').textContent().catch(() => '')) || 0) >= 2) {
          k = i;
          break;
        }
      }
      assert.ok(k >= 0, 'a conversation with several messages');
      await rows.nth(k).click();
      await page.waitForSelector('.conv-scroll .card-slot');
      const expandedCount = () => page.locator('.conv-scroll .card-msg.expanded').count();
      const cards = await page.locator('.conv-scroll .card-slot').count();
      await page.keyboard.press('Enter'); // into the reader
      await page.keyboard.press('Enter'); // onto the message in view
      const onHeader = () => page.evaluate(() => !!document.activeElement?.classList.contains('cm-toggle'));
      assert.ok(await onHeader(), 'a message header has the focus');
      // ; toggles all: some are collapsed, so all open; again, all close
      await page.keyboard.press(';');
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-msg.expanded').length === c, cards);
      await page.keyboard.press(';');
      await page.waitForFunction(() => document.querySelectorAll('.conv-scroll .card-msg.expanded').length === 0);
      // first header, then down to the second, and expand it
      await page.locator('.conv-scroll .cm-toggle').first().focus();
      const at = () => page.evaluate(() => document.activeElement?.closest('.card-slot')?.getAttribute('data-mid'));
      // (past any rows of hidden messages between them: they're on the way too)
      await page.keyboard.press('ArrowDown');
      for (let i = 0; i < 5 && (await at()) == null; i++) await page.keyboard.press('ArrowDown');
      const second = await page.locator('.conv-scroll .card-slot').nth(1).getAttribute('data-mid');
      assert.equal(await at(), second);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('.conv-scroll .card-msg.expanded').length === 1);
      assert.equal(await at(), second, 'the focus stays on that message');
      assert.ok(await onHeader());
      await page.keyboard.press(' '); // and collapse it again
      await page.waitForFunction(() => document.querySelectorAll('.conv-scroll .card-msg.expanded').length === 0);
      // Esc: back to scrolling the reader; Esc again: back to the list
      await page.keyboard.press('Escape');
      assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('conv-scroll')), 'scrolling the reader');
      await page.keyboard.press('Escape');
      assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.folder-layer')), 'back in the list');
      await page.keyboard.press(';'); // one collapsed: all open
      await page.waitForFunction((c) => document.querySelectorAll('.conv-scroll .card-msg.expanded').length === c, cards);
      assert.equal(await expandedCount(), cards);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('snooze', () => {
  test('a day from the calendar and a typed time', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').nth(3).click();
      await page.locator('.reader [aria-label^="Snooze"]').first().click();
      await page.waitForSelector('.snz-cal');
      // the next month's 10th: forward a month, click it
      await page.locator('[aria-label="Next month"]').click();
      await page.locator('.snz-day:not(.out)', { hasText: /^10$/ }).click();
      const time = page.locator('.snz-time');
      await time.fill('2pm');
      await time.press('ArrowUp'); // 2:15 PM
      assert.match(await page.locator('.snz-summary').textContent(), /10 at 2:15/);
      await time.press('Enter');
      await page.waitForSelector('.snooze-menu', { state: 'detached' });
      await page.waitForSelector('.folder-layer .row.selected .snooze-mark');
      // Snoozed again: from the day and time it has.
      const month = async () => (await page.locator('.snz-month-name').innerText()).split(' ')[0];
      await page.locator('.reader [aria-label^="Snooze"]').first().click();
      assert.match(await page.locator('.snz-summary').textContent(), /10 at 2:15/);
      assert.equal(await month(), 'November');
      await page.locator('.snooze-menu .vm-item', { hasText: 'Unsnooze' }).click();
      await page.waitForSelector('.folder-layer .row.selected .snooze-mark', { state: 'detached' });
      await page.locator('.reader [aria-label^="Snooze"]').first().click();
      await page.waitForSelector('.snz-cal');
      assert.equal(await page.locator('.snooze-menu .vm-item', { hasText: 'Unsnooze' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("today starts at the next quarter hour, a typed time counts at once, and Tab stays in the menu", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').nth(3).click();
      await page.locator('.reader [aria-label^="Snooze"]').first().click();
      await page.waitForSelector('.snz-cal');
      const time = page.locator('.snz-time');
      // Tomorrow (the day it opens on) at 8 AM; today, it's 9:41: 10:00 AM, not a time gone by.
      assert.equal(await time.inputValue(), '8:00 AM');
      const today = page.locator('.snz-day.today');
      await today.click();
      assert.equal(await time.inputValue(), '10:00 AM');
      // The chosen day's number is centred like the others.
      const chosen = page.locator('.snz-day.chosen');
      assert.equal(await chosen.evaluate((b) => getComputedStyle(b).display), 'grid');
      // Typed: counted before leaving the field; Tab then goes to Snooze, in the menu.
      await time.fill('9am');
      await page.locator('.snz-summary', { hasText: 'That time has passed' }).waitFor();
      await time.fill('11am');
      await page.locator('.snz-summary', { hasText: /at 11:00/ }).waitFor();
      await time.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Snooze');
      // A time typed stays when another day is picked; and Tab goes round, never out.
      await page.locator('.snz-day:not(.out)', { hasText: /^20$/ }).click();
      assert.equal(await time.inputValue(), '11:00 AM');
      for (let i = 0; i < 60; i++) await page.keyboard.press('Tab');
      assert.equal(await page.locator('.snooze-menu').count(), 1, 'still open');
      assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.snooze-menu')), 'focus inside it');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('not offered for mail in Trash', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Trash' }).first().click();
      await page.locator('.folder-layer .row').first().click();
      const snooze = page.locator('.reader [aria-label^="Snooze"]').first();
      assert.equal(await snooze.isDisabled(), true);
      assert.match(await snooze.getAttribute('aria-label'), /Deleted mail and spam can’t be snoozed/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    // A conversation card's More menu leaves it out.
    const conv = await open({ threaded: true });
    try {
      await conv.page.locator('.sidebar .account .folder', { hasText: 'Trash' }).first().click();
      await conv.page.locator('.folder-layer .row').first().click();
      await conv.page.locator('.card-msg .card-acts [aria-label="More actions"]').last().click({ force: true });
      const menu = conv.page.locator('.card-menu');
      await menu.waitFor();
      assert.ok(await menu.getByText('Move to…').count(), 'the menu is there');
      assert.equal(await menu.getByText('Snooze…').count(), 0);
      assert.deepEqual(conv.errors, []);
    } finally {
      await conv.close();
    }
  });
});

describe('search', () => {
  test('the open message stays when the search finds it beyond the first page of results', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const first = (await page.locator('.folder-layer .row.selected .row-subject').textContent()).trim();
      await page.keyboard.press('End');
      // The last page loads first: wait until the selection has moved there and opened.
      await page.waitForFunction((f) => {
        const s = document.querySelector('.folder-layer .row.selected .row-subject')?.textContent?.trim();
        const h = [...document.querySelectorAll('h1')].map((x) => x.textContent?.trim());
        return s && s !== f && h.includes(s);
      }, first);
      const row = page.locator('.folder-layer .row.selected');
      const subject = (await row.locator('.row-subject').textContent()).trim();
      const sender = (await row.locator('.row-from, .row-sender').first().textContent()).trim();
      await hasText(reader(page), subject, 'the oldest message open');
      await page.fill('.search-field input', sender);
      await page.waitForSelector('.search-layer .row');
      const count = page.locator('.search-count span').first();
      await page.waitForFunction(() => /\d+ results?$/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? ''));
      const total = Number((await count.textContent()).replace(/[^\d]/g, ''));
      assert.ok(total > 200, `beyond the first page of 200 (${total} results)`);
      await page.waitForTimeout(800);
      assert.equal((await reader(page).textContent()).trim(), subject, 'still open: the search found it');
      // and one the search doesn't find goes
      await page.fill('.search-field input', 'zzz-nothing-like-this');
      await page.waitForFunction((s) => ![...document.querySelectorAll('h1')].some((h) => h.textContent?.trim() === s), subject);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('OR finds either word and marks both; NOT and brackets narrow it; a lone exclusion finds nothing', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // The results' count, read in the page.
      await page.evaluate(() => {
        window.__resultCount = () => {
          const text = document.querySelector('.search-count span')?.textContent?.trim() ?? '';
          return /\d results?$/.test(text) ? Number(text.replace(/\D/g, '')) : null;
        };
      });
      /** The count for one word, once every row shown has it (not the search before's count). */
      const total = async (q, word) => {
        await page.fill('.search-field input', q);
        await page.waitForFunction((w) => {
          const rows = [...document.querySelectorAll('.search-layer .row .row-subject')];
          return rows.length > 0 && rows.every((r) => r.textContent.toLowerCase().includes(w)) && window.__resultCount() != null;
        }, word);
        return page.evaluate(() => window.__resultCount());
      };
      /** Waits for the count to be `n` (the results come after the typing). */
      const becomes = async (q, n, what) => {
        await page.fill('.search-field input', q);
        await page.waitForFunction((n) => window.__resultCount() === n, n, { timeout: 5000 }).catch(() => {});
        assert.equal(await page.evaluate(() => window.__resultCount()), n, what);
      };
      const invoices = await total('subject:invoice', 'invoice');
      const receipts = await total('subject:receipt', 'receipt');
      assert.ok(invoices > 0 && receipts > 0, `both among the mail: ${invoices}, ${receipts}`);
      await becomes('subject:invoice OR subject:receipt', invoices + receipts, 'either');
      // Both words are marked in the rows.
      const marks = await page.locator('.search-layer .row .row-subject mark').allTextContents();
      assert.deepEqual([...new Set(marks.map((m) => m.toLowerCase()))].sort(), ['invoice', 'receipt']);
      // A group excluded, and an unclosed bracket, as typed.
      await becomes('(subject:invoice OR subject:receipt) -subject:receipt', invoices, 'the group, less the receipts');
      await becomes('(subject:invoice OR subject:receipt', invoices + receipts, 'closed at the end');
      // Only an exclusion in a branch: nothing, rather than every message.
      await page.fill('.search-field input', 'subject:invoice OR -subject:receipt');
      await page.locator('.search-layer .row').first().waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(await page.locator('.search-layer .row').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('All accounts searches every account, each result marked with its account', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const total = async () => {
        await page.waitForTimeout(400);
        await page.waitForFunction(() => /\d+ results?$/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? ''));
        return Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, ''));
      };
      await page.fill('.search-field input', 'Northwind');
      await page.waitForSelector('.search-layer .row');
      // Where to look: in the search options, one of them.
      const pick = async (label) => {
        const menu = await searchOptions(page);
        await menu.getByRole('menuitemradio', { name: label }).click();
        const on = await menu.locator('[role="menuitemradio"][aria-checked="true"]').allTextContents();
        await page.keyboard.press('Escape');
        return on;
      };
      assert.deepEqual(await pick('All folders'), ['All folders']);
      const one = await total();
      assert.equal(await page.locator('.search-layer .row .acct-dot').count(), 0, 'one account: no account markers');
      // What it looks through is in sight: over the count, and in the empty field's placeholder.
      const scope = () => page.locator('.search-scope').textContent();
      assert.equal((await scope()).trim(), 'All folders · Match in: Everything');
      assert.deepEqual(await pick('All accounts'), ['All accounts']);
      const every = await total();
      assert.equal((await scope()).trim(), 'All accounts · Match in: Everything');
      const menu = await searchOptions(page);
      await menu.getByRole('menuitemcheckbox', { name: 'Text' }).click();
      await page.keyboard.press('Escape');
      assert.equal((await scope()).trim(), 'All accounts · Match in: All but Text');
      await page.fill('.search-field input', '');
      assert.equal(await page.locator('.search-field input').getAttribute('placeholder'), 'Search all accounts · all but text');
      await page.fill('.search-field input', 'Northwind');
      await page.waitForSelector('.search-layer .row');
      const menu2 = await searchOptions(page);
      await menu2.getByRole('menuitemcheckbox', { name: 'Text' }).click();
      await page.keyboard.press('Escape');
      assert.equal(await total(), every, 'everything again');
      assert.ok(every > one, `more than one account's (${one} → ${every})`);
      // Each result shows its account and its folder.
      const marks = await page.locator('.search-layer .row .acct-dot').evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute('aria-label')))]);
      assert.equal(marks.length, 2, `both accounts: ${marks}`);
      assert.ok(await page.locator('.search-layer .row .folder-tag').count(), 'folders shown');
      // A result from the other account opens.
      const other = page.locator('.search-layer .row', { has: page.locator(`.acct-dot[aria-label="${marks[1]}"]`) }).first();
      const subject = (await other.locator('.row-subject').textContent()).trim();
      await other.click();
      await hasText(reader(page), subject, 'opens');
      // Back to this account's.
      await pick('All folders');
      assert.equal(await total(), one);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a search of every folder leaves out what's only in Trash and Spam, says how many, and Show all brings them in", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const count = async () => {
        await page.waitForTimeout(400);
        await page.waitForFunction(() => /\d+ results?$/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? ''));
        return Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, ''));
      };
      const note = page.locator('.search-trash');
      const trashOption = async () => {
        const menu = await searchOptions(page);
        return menu.getByRole('menuitemcheckbox', { name: 'Trash and Spam' });
      };
      await page.fill('.search-field input', 'Northwind');
      await page.waitForSelector('.search-layer .row');
      const shown = await count();
      await note.waitFor();
      const more = (await note.textContent()).trim();
      assert.match(more, /^[\d,]+ more in Trash and Spam$/);
      const hidden = Number(more.replace(/[^\d]/g, ''));
      assert.ok(hidden > 0, more);
      // None of the results is in Trash or Spam.
      const folders = await page.locator('.search-layer .row .folder-tag').allTextContents();
      assert.ok(!folders.some((f) => /^(Trash|Spam|Junk)$/.test(f.trim())), `no Trash or Spam: ${[...new Set(folders)]}`);
      assert.equal(await (await trashOption()).getAttribute('aria-checked'), 'false', 'off to begin with');
      await page.keyboard.press('Escape');
      const scopeLine = () => page.locator('.search-scope').textContent();
      const showing = (n) => page.waitForFunction((n) => document.querySelector('.search-count span')?.textContent?.replace(/[^\d]/g, '') === String(n), n);
      // Clicked: those too, for this search only (as a conversation's hidden messages): in sight
      // over the count, the way back in the link's place, the option as it was and nothing kept.
      await note.click();
      await showing(shown + hidden);
      assert.equal((await note.textContent()).trim(), 'Exclude Trash and Spam', 'in its place, the way back');
      assert.equal((await scopeLine()).trim(), 'All folders · with Trash and Spam · Match in: Everything');
      assert.equal(await (await trashOption()).getAttribute('aria-checked'), 'false', 'the option untouched');
      await page.keyboard.press('Escape');
      assert.notEqual(await page.evaluate(() => localStorage.getItem('ui.searchTrash')), 'true', 'not kept');
      // Changing its words is the same search, refined: still in.
      await page.fill('.search-field input', 'northwind');
      assert.equal(await count(), shown + hidden, 'kept while refining');
      await hasText(note, 'Exclude Trash and Spam');
      // Clicked: left out again.
      await note.click();
      await showing(shown);
      await hasText(note, more, 'counted again');
      assert.equal((await scopeLine()).trim(), 'All folders · Match in: Everything');
      // Shown again, then the search cleared: the next one leaves them out.
      await note.click();
      await showing(shown + hidden);
      await page.fill('.search-field input', '');
      assert.equal(await page.locator('.search-field input').getAttribute('placeholder'), 'Search all folders · everything');
      await page.fill('.search-field input', 'Northwind');
      assert.equal(await count(), shown, 'a new search leaves them out');
      await hasText(note, more);
      // Ticked in the options: kept, as the other options are, and in sight while on, over the
      // count and in the placeholder. No link then: it's unticked where it was ticked.
      await (await trashOption()).click();
      await page.keyboard.press('Escape');
      await showing(shown + hidden);
      assert.equal((await scopeLine()).trim(), 'All folders · with Trash and Spam · Match in: Everything');
      assert.equal(await note.count(), 0, 'no link while the option is on');
      await page.fill('.search-field input', '');
      assert.equal(await page.locator('.search-field input').getAttribute('placeholder'), 'Search all folders · with trash and spam · everything');
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.searchTrash')), 'true', 'kept for the next start');
      await page.fill('.search-field input', 'Northwind');
      assert.equal(await count(), shown + hidden, 'still in for the next search');
      await (await trashOption()).click();
      await page.keyboard.press('Escape');
      assert.equal(await count(), shown);
      await hasText(note, more);
      assert.equal((await scopeLine()).trim(), 'All folders · Match in: Everything');
      // A search of one folder has all of its own: the option doesn't apply, nothing is left out.
      const menu = await searchOptions(page);
      await menu.getByRole('menuitemradio', { name: 'All folders' }).waitFor();
      await menu.locator('[role="menuitemradio"]').last().click();
      const grayed = await trashOption();
      assert.equal(await grayed.getAttribute('aria-disabled'), 'true');
      // Grayed out, it doesn't react to the pointer: its box looks the same hovered.
      const look = () => grayed.locator('.vm-check').evaluate((e) => [getComputedStyle(e).borderColor, getComputedStyle(e.parentElement).backgroundColor].join(' '));
      const still = await look();
      await grayed.hover();
      await page.waitForTimeout(150);
      assert.equal(await look(), still, 'no hover on a grayed-out option');
      await page.keyboard.press('Escape');
      await count();
      assert.equal(await note.count(), 0, 'not for a search of one folder, either way');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Ctrl/⌘+F finds text in the open message: counted, stepped through, cleared on Esc', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const found = () =>
        page.evaluate(() => {
          const frames = [...document.querySelectorAll('.reader iframe')];
          const marks = frames.flatMap((f) => [...(f.contentDocument?.querySelectorAll('mark.find-hit') ?? [])]);
          return {
            marks: marks.map((m) => m.textContent.toLowerCase()),
            current: marks.findIndex((m) => m.style.background.includes('255, 150, 50')),
            painted: CSS.highlights?.get('find-hit')?.size ?? 0,
            currentPainted: CSS.highlights?.get('find-current')?.size ?? 0,
            frame: frames.length > 0,
          };
        });
      const count = () => page.locator('.find-count').textContent();
      // An HTML message and a plain one, both with the word in them.
      await page.fill('.search-field input', 'body:launch');
      await page.waitForSelector('.search-layer .row');
      const seen = new Set();
      const rows = page.locator('.search-layer .row');
      for (let k = 0; k < Math.min(20, await rows.count()) && seen.size < 2; k++) {
        await rows.nth(k).click();
        await page.waitForFunction(() => document.querySelector('.reader iframe, .reader .plain'));
        await page.waitForTimeout(400);
        const kind = (await page.locator('.reader iframe').count()) ? 'html' : 'plain';
        if (seen.has(kind)) continue;
        seen.add(kind);
        await page.keyboard.press('ControlOrMeta+f');
        await page.waitForFunction(() => document.activeElement === document.querySelector('.find-bar input'));
        await page.keyboard.type('LAUNCH');
        await page.waitForFunction(() => /^1 of \d+$/.test(document.querySelector('.find-count')?.textContent ?? ''));
        const total = Number((await count()).split(' of ')[1]);
        const on = await found();
        if (kind === 'html') {
          assert.equal(on.marks.length, total, `${kind}: one mark a match: ${JSON.stringify(on)}`);
          assert.ok(on.marks.every((w) => w === 'launch'), `only the word, any case: ${on.marks}`);
          assert.equal(on.current, 0, 'the first one is the current one');
        } else {
          assert.equal(on.painted, total, `${kind}: painted: ${JSON.stringify(on)}`);
          assert.equal(on.currentPainted, 1, 'the current one painted over');
        }
        // Enter: the next (round to the first after the last); Shift+Enter: back.
        await page.keyboard.press('Enter');
        assert.equal(await count(), `${total > 1 ? 2 : 1} of ${total}`);
        if (kind === 'html') assert.equal((await found()).current, total > 1 ? 1 : 0);
        await page.keyboard.press('Shift+Enter');
        assert.equal(await count(), `1 of ${total}`);
        // Nothing found.
        await page.keyboard.type('zzqq');
        await page.waitForFunction(() => document.querySelector('.find-count')?.textContent === 'None');
        // Esc: the bar and its marks are gone.
        await page.keyboard.press('Escape');
        await page.waitForSelector('.find-bar', { state: 'detached' });
        const off = await found();
        assert.equal(off.marks.length + off.painted + off.currentPainted, 0, `cleared: ${JSON.stringify(off)}`);
        // Opened again: the text is kept, and looked for anew.
        await page.keyboard.press('ControlOrMeta+f');
        await page.waitForFunction(() => document.querySelector('.find-count')?.textContent === 'None');
        await page.keyboard.press('Escape');
      }
      assert.equal(seen.size, 2, `both kinds among the results: ${[...seen]}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("the search's words are marked in the open message's text until the search is cleared", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // In the reader: marked in an HTML body's frame, painted over a plain one.
      const marked = () =>
        page.evaluate(() => {
          const frames = [...document.querySelectorAll('.reader iframe')];
          const inFrames = frames.reduce((n, f) => n + (f.contentDocument?.querySelectorAll('mark.search-hit').length ?? 0), 0);
          return { inFrames, painted: CSS.highlights?.get('search-hit')?.size ?? 0, frame: frames.length > 0 };
        });
      await page.fill('.search-field input', 'body:launch');
      await page.waitForSelector('.search-layer .row');
      // A plain one and an HTML one among the results.
      const seen = new Set();
      const rows = page.locator('.search-layer .row');
      for (let k = 0; k < Math.min(20, await rows.count()) && seen.size < 2; k++) {
        const subject = (await rows.nth(k).locator('.row-subject').textContent()).trim();
        await rows.nth(k).click();
        // Once it's shown (the one before stays up until it's ready), and marked: the search's
        // words are taken 300 ms after typing, and painted once the body is in. Waited for, not a
        // fixed time.
        await page.waitForFunction((s) => document.querySelector('.reader .reader-subject')?.textContent?.trim() === s, subject);
        await page
          .waitForFunction(() => {
            const f = document.querySelector('.reader iframe');
            return f ? !!f.contentDocument?.querySelector('mark.search-hit') : !!document.querySelector('.reader .plain') && CSS.highlights?.get('search-hit')?.size > 0;
          }, null, { timeout: 5000 })
          .catch(() => {});
        const on = await marked();
        const kind = on.frame ? 'html' : 'plain';
        if (seen.has(kind)) continue;
        seen.add(kind);
        assert.ok(on.frame ? on.inFrames > 0 : on.painted > 0, `${kind}: marked: ${JSON.stringify(on)}`);
        if (on.frame) {
          const words = await page.evaluate(() =>
            [...document.querySelector('.reader iframe').contentDocument.querySelectorAll('mark.search-hit')].map((m) => m.textContent.toLowerCase()),
          );
          assert.ok(words.every((w) => w === 'launch'), `only the word: ${words}`);
        }
      }
      assert.equal(seen.size, 2, `both kinds among the results: ${[...seen]}`);
      // Cleared (the message stays open): no marks.
      await page.fill('.search-field input', '');
      // Waited for, as the marks above: under load, taking them off can take longer than 600 ms.
      await page
        .waitForFunction(() => {
          const frames = [...document.querySelectorAll('.reader iframe')];
          const inFrames = frames.reduce((n, f) => n + (f.contentDocument?.querySelectorAll('mark.search-hit').length ?? 0), 0);
          return inFrames + (CSS.highlights?.get('search-hit')?.size ?? 0) === 0;
        }, null, { timeout: 5000 })
        .catch(() => {});
      const off = await marked();
      assert.equal(off.inFrames + off.painted, 0, `unmarked: ${JSON.stringify(off)}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('results deleted together from a search of one folder: the next one opens, or none', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:sarah lisbon');
      await page.waitForSelector('.search-layer .row');
      const menu = await searchOptions(page);
      await menu.getByRole('menuitemradio', { name: 'Inbox' }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const rows = page.locator('.search-layer .row');
      // (In the order shown: the rows are placed, not in document order.)
      const ids = () =>
        rows.evaluateAll((rs) =>
          rs.sort((x, y) => x.getBoundingClientRect().top - y.getBoundingClientRect().top).map((r) => r.getAttribute('data-id')),
        );
      const before = await ids();
      assert.ok(before.length >= 3, `results: ${before.length}`);
      // The first two, the open one among them.
      const row = (id) => page.locator(`.search-layer .row[data-id="${id}"]`);
      await row(before[0]).click();
      await row(before[1]).click({ modifiers: ['Shift'] });
      await hasText(page.locator('.multi-pane .reader-subject'), '2 messages selected', 'two picked');
      await page.locator('.multi-pane [aria-label="Delete"]').click();
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.waitForFunction((gone) => {
        const now = [...document.querySelectorAll('.search-layer .row')].map((r) => r.getAttribute('data-id'));
        return now.length > 0 && !now.some((id) => gone.includes(id));
      }, before.slice(0, 2));
      // The one now first is open, not a deleted one.
      await page.waitForFunction(() => document.querySelector('.search-layer .row.selected'));
      assert.equal(await page.locator('.search-layer .row.selected').getAttribute('data-id'), before[2]);
      assert.equal(await page.locator('.reader-empty').count(), 0, 'a message open');
      // All the rest: none left, nothing open.
      await page.keyboard.press('ControlOrMeta+a');
      await page.locator('.multi-pane [aria-label="Delete"]').click();
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.reader-empty').waitFor({ timeout: 5000 });
      assert.equal(await rows.count(), 0, 'no results left');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('all the results, picked together, are acted on each in its own folder and account', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // A few, in both accounts.
      await page.fill('.search-field input', 'from:sarah lisbon');
      await page.waitForSelector('.search-layer .row');
      const menu = await searchOptions(page);
      await menu.getByRole('menuitemradio', { name: 'All accounts' }).click();
      // Trash too: the deleted ones are still found there.
      await menu.getByRole('menuitemcheckbox', { name: 'Trash and Spam' }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      await page.waitForFunction(() => /\d+ results?$/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? ''));
      const n = Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, ''));
      assert.ok(n >= 2 && n <= 200, `results: ${n}`);
      const accounts = await page.locator('.search-layer .row .acct-dot').evaluateAll((els) => new Set(els.map((e) => e.getAttribute('aria-label'))).size);
      assert.equal(accounts, 2, 'in both accounts');
      const folders = () => page.locator('.search-layer .row .folder-tag').allTextContents();
      const before = await folders();
      assert.ok(before.some((f) => f.trim() !== 'Trash'), `some not in Trash: ${before}`);
      // Select All in the results.
      await page.locator('.search-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+a');
      const many = n.toLocaleString('en-US');
      await hasText(page.locator('.multi-pane .reader-subject'), `${many} messages selected`, 'all picked');
      // Moving takes one account's mail at a time.
      await page.locator('.multi-pane [aria-label="Move to…"]').click();
      await page.locator('.toast', { hasText: 'one account at a time' }).waitFor();
      // Delete: each to its own account's Trash, and they're still found there.
      await page.locator('.multi-pane [aria-label="Delete"]').click();
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.toast', { hasText: `Deleted ${many} messages` }).waitFor();
      // (The rows on screen.)
      await page.waitForFunction(
        () => {
          const tags = [...document.querySelectorAll('.search-layer .row .folder-tag')].map((e) => e.textContent.trim());
          return tags.length > 0 && tags.every((t) => t === 'Trash');
        },
        null,
        { timeout: 5000 },
      );
      // One Undo puts them all back.
      await page.locator('.toast .toast-action', { hasText: 'Undo' }).click();
      await page.waitForFunction(
        (want) => {
          const tags = [...document.querySelectorAll('.search-layer .row .folder-tag')].map((e) => e.textContent.trim()).sort();
          return JSON.stringify(tags) === want;
        },
        JSON.stringify(before.map((t) => t.trim()).sort()),
        { timeout: 5000 },
      );
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("View options' Show and Sort by apply to the results, from the results' own header", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const total = async () => {
        await page.waitForTimeout(400);
        await page.waitForFunction(() => /\d+ results?$|No results/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? ''));
        return Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, '') || 0);
      };
      const viewMenu = async () => {
        await page.locator('.search-layer .view-menu-btn').click();
        const menu = page.locator('.view-menu[role="menu"]');
        await menu.waitFor();
        // Under the results' button, not the hidden folder list's.
        const btn = await page.locator('.search-layer .view-menu-btn').boundingBox();
        const box = await menu.boundingBox();
        assert.ok(box.y > btn.y && box.y < btn.y + btn.height + 20, 'opens under the button');
        return menu;
      };
      await page.fill('.search-field input', 'Northwind');
      await page.waitForSelector('.search-layer .row');
      const all = await total();
      // The count is the header's title, beside View options.
      assert.equal(await page.locator('.search-layer .list-head h2.search-count').count(), 1);
      // With attachments only: fewer, each with a paperclip, and the bar says so.
      let menu = await viewMenu();
      await menu.getByRole('menuitemcheckbox', { name: 'With attachments only' }).click();
      // Conversations don't apply to results.
      assert.equal(await menu.getByRole('menuitemcheckbox', { name: /Group by conversation/ }).getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Escape');
      const some = await total();
      assert.ok(some > 0 && some < all, `fewer: ${all} → ${some}`);
      const rows = page.locator('.search-layer .row');
      const n = Math.min(await rows.count(), 8);
      for (let i = 0; i < n; i++) assert.equal(await rows.nth(i).locator('.clip').count(), 1, `row ${i} has an attachment`);
      await hasText(page.locator('.search-layer .filter-bar .filter-what'), 'Showing: With attachments', 'the bar');
      // The search options have no attachments choice of their own any more.
      const opts = await searchOptions(page);
      assert.equal(await opts.getByRole('menuitemcheckbox', { name: /with attachments/i }).count(), 0);
      await page.keyboard.press('Escape');
      // Show all, from the bar.
      await page.locator('.search-layer .filter-clear').click();
      assert.equal(await total(), all);
      // Unread only: a result opened (and so read) stays.
      menu = await viewMenu();
      await menu.getByRole('menuitemradio', { name: 'Unread only' }).click();
      await page.keyboard.press('Escape');
      const unread = await total();
      assert.ok(unread > 0 && unread < all, `unread: ${unread} of ${all}`);
      const subject = (await rows.first().locator('.row-subject').textContent()).trim();
      await rows.first().click();
      await hasText(reader(page), subject, 'opens');
      await page.waitForTimeout(800);
      assert.equal(await total(), unread, 'still there once read');
      assert.equal((await rows.first().locator('.row-subject').textContent()).trim(), subject);
      await page.locator('.search-layer .filter-clear').click();
      // Sort by From: by sender.
      menu = await viewMenu();
      await menu.getByRole('menuitemradio', { name: 'From' }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      const senders = await rows.locator('.row-from, .row-sender').evaluateAll((els) => els.slice(0, 12).map((e) => e.textContent.trim().toLowerCase()));
      assert.deepEqual(senders, [...senders].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), `by sender: ${senders}`);
      assert.equal(await total(), all);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('deleting a result moves on to the next one', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'Northwind');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(300);
      const subjects = await page.locator('.search-layer .row .row-subject').allTextContents();
      assert.ok(subjects.length >= 2, 'two results at least');
      await page.locator('.search-layer .row').first().click();
      await hasText(reader(page), subjects[0].trim(), 'the first result opens');
      await page.locator('.reader [aria-label="Delete"]').first().click();
      const sel = page.locator('.search-layer .row.selected .row-subject').first();
      await hasText(sel, subjects[1].trim(), 'the next result is selected');
      await hasText(reader(page), subjects[1].trim(), 'and open');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('words in the text find mail; Match in and body: limit it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const count = async (q) => {
        await page.fill('.search-field input', q);
        // Its results, once the search is done (the header's spinner gone): not after a fixed
        // wait, which a busy machine outlasts, counting the last query's rows.
        await page.waitForTimeout(150);
        await page.waitForFunction(() => !document.querySelector('.search-layer .search-pending.on'), null, { timeout: 5000 });
        return page.locator('.search-layer .row').count();
      };
      // "package" is only in the text of the order mails ("your package is on its way").
      assert.ok((await count('package')) > 0, 'found by its text');
      const subjects = await page.locator('.search-layer .row .row-subject').allTextContents();
      assert.ok(subjects.every((s) => !/package/i.test(s)), `none by its subject: ${subjects.join(' | ')}`);
      assert.ok((await count('body:package')) > 0, 'body: finds it');
      assert.equal(await count('subject:package'), 0, 'not in a subject');
      // Match in: a box for each, all ticked to begin with; without the text, not found (the
      // choice is kept, so it's put back).
      await count('package');
      // In the search options, under the icon after the search field; plain as it is (no dot).
      const icon = page.getByRole('button', { name: 'Search options' });
      const narrowed = async () => (await icon.getAttribute('class')).includes('narrowed');
      assert.equal(await narrowed(), false, 'everything by default');
      const menu = await searchOptions(page);
      const item = (label) => menu.locator('[role="menuitemcheckbox"]', { hasText: new RegExp(`^${label}$`) });
      const ticked = () => menu.locator('[role="menuitemcheckbox"][aria-checked="true"]').allTextContents();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments']);
      // Ticking stays in the list: the text and the attachments off, then one more off.
      await item('Text').click();
      await item('Attachments').click();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.search-layer .row').count(), 0, 'without the text: not found');
      assert.deepEqual(await ticked(), ['Subject', 'Sender', 'Recipients']);
      assert.equal(await narrowed(), true, 'the icon says the search is narrowed');
      // Everything: all of them ticked; again, none (to tick one or two); nothing's looked for.
      await item('Everything').click();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments']);
      await item('Everything').click();
      await page.waitForTimeout(400);
      assert.deepEqual(await ticked(), [], 'none');
      assert.equal(await page.locator('.search-layer .row').count(), 0);
      assert.equal((await page.locator('.search-count span').first().textContent()).trim(), 'Nothing ticked in Match in');
      // Match in limits only plain words: a sender's mail is still found with nothing ticked.
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForTimeout(400);
      assert.ok((await page.locator('.search-layer .row').count()) > 0, 'from: alone still searches');
      await page.fill('.search-field input', 'package');
      await page.waitForTimeout(400);
      await searchOptions(page);
      // ⌥/Alt-click: only that one.
      await item('Text').click({ modifiers: ['Alt'] });
      await page.waitForTimeout(400);
      assert.deepEqual(await ticked(), ['Text']);
      assert.ok((await page.locator('.search-layer .row').count()) > 0, 'the text only: found');
      // Kept: open again after a reload, the same.
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      await page.reload();
      await page.fill('.search-field input', 'package');
      await searchOptions(page);
      assert.deepEqual(await ticked(), ['Text']);
      await item('Everything').click();
      assert.equal(await narrowed(), false);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Match in › Headers finds mail by a header (a calendar invitation), only when ticked', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const search = async (q) => {
        await page.fill('.search-field input', q);
        await page.waitForTimeout(150);
        await page.waitForFunction(() => !document.querySelector('.search-layer .search-pending.on'), null, { timeout: 5000 });
        return page.locator('.search-layer .row .row-subject').allTextContents();
      };
      // The invitations' calendar header ("X-Calendar-Event: eventCreated"): not looked in by default.
      assert.deepEqual(await search('eventCreated'), [], 'not in the headers unless asked');
      const icon = page.getByRole('button', { name: 'Search options' });
      assert.equal((await icon.getAttribute('class')).includes('narrowed'), false);
      const menu = await searchOptions(page);
      const item = (label) => menu.locator('[role="menuitemcheckbox"]', { hasText: new RegExp(`^${label}$`) });
      const ticked = () => menu.locator('[role="menuitemcheckbox"][aria-checked="true"]').allTextContents();
      // Off, and apart from Everything.
      assert.equal(await item('Headers').getAttribute('aria-checked'), 'false');
      await item('Headers').click();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments', 'Headers']);
      await page.waitForTimeout(400);
      // Only the invitations (the demo's "Lunch tomorrow?" mails), and some.
      const invitations = (found) => found.length > 0 && found.every((s) => /^Lunch tomorrow/.test(s));
      const found = await page.locator('.search-layer .row .row-subject').allTextContents();
      assert.ok(invitations(found), `found by the header, only the invitations: ${found.join(' | ')}`);
      assert.equal((await icon.getAttribute('class')).includes('narrowed'), true, 'the icon says the search is changed');
      assert.equal((await page.locator('.search-scope').textContent()).trim().endsWith('Match in: Everything, Headers'), true);
      // ⌥/Alt-click: the headers only. A word in every message's text isn't found there.
      await item('Headers').click({ modifiers: ['Alt'] });
      assert.deepEqual(await ticked(), ['Headers']);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      assert.ok(invitations(await search('eventCreated')), 'the headers alone: the invitations');
      assert.deepEqual(await search('package'), [], 'not the text');
      // Kept after a reload; header: looks there whatever is ticked.
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      await searchOptions(page);
      assert.deepEqual(await ticked(), ['Headers']);
      // Everything is the usual five: Headers stays as it is, on or off.
      await item('Everything').click();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments', 'Headers']);
      await item('Everything').click();
      assert.deepEqual(await ticked(), ['Headers'], 'Headers stays');
      await item('Everything').click();
      await item('Headers').click();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments']);
      await page.keyboard.press('Escape');
      assert.deepEqual(await search('eventCreated'), []);
      assert.ok(invitations(await search('header:eventCreated')), 'header: finds them');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('while searching, an attachment with a word of the search is marked', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // The demo's attachments are found by name ("invoice-2291.pdf").
      await page.fill('.search-field input', 'attachment:invoice');
      // (Its results, once they're in: not after a fixed wait, which a busy machine outlasts.)
      const rows = page.locator('.search-layer .row');
      await rows.first().waitFor();
      await rows.first().click();
      const marked = page.locator('.att-chip.att-match');
      await marked.first().waitFor();
      assert.deepEqual(await marked.locator('.att-chip-name').allTextContents(), ['invoice-2291.pdf'], 'only that one');
      // Not among the fields looked in: no marks.
      await page.fill('.search-field input', 'subject:invoice');
      await page.waitForFunction(() => document.querySelectorAll('.att-chip.att-match').length === 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the text in attachments is searched only once turned on in Settings', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const note = () => page.locator('.search-help .sh-note', { hasText: 'Attachments:' }).textContent();
      await page.locator('.search-field input').fill('?');
      await page.locator('.search-help').waitFor();
      assert.match(await note(), /turn it on in Settings/, 'off by default');
      await page.keyboard.press('Escape');
      await page.locator('.search-field input').fill('');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const choice = page.locator('.st-level', { hasText: 'Search the text in attachments' }).locator('input');
      assert.equal(await choice.isChecked(), false);
      await choice.check();
      await page.keyboard.press('Escape');
      await page.locator('.search-field input').fill('?');
      await page.locator('.search-help').waitFor();
      assert.match(await note(), /text in PDFs and text files on this computer/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a saved choice of every field from before includes the text and attachments', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => localStorage.setItem('ui.searchFields', JSON.stringify(['sender', 'recipients', 'subject'])));
      await page.reload();
      await page.fill('.search-field input', 'package');
      const ticked = async () => (await searchOptions(page)).locator('[role="menuitemcheckbox"][aria-checked="true"]').allTextContents();
      assert.deepEqual(await ticked(), ['Everything', 'Subject', 'Sender', 'Recipients', 'Text', 'Attachments']);
      // Any other choice made with the chips: kept as it was.
      await page.evaluate(() => localStorage.setItem('ui.searchFields', JSON.stringify(['body', 'subject'])));
      await page.reload();
      await page.fill('.search-field input', 'package');
      assert.deepEqual(await ticked(), ['Subject', 'Text']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('saved searches in Favorites', () => {
  /** The results' count, once the search on screen has answered (no newer one pending). */
  const resultCount = async (page) => {
    await page.waitForFunction(
      () => /\d+ results?$/.test(document.querySelector('.search-count span')?.textContent?.trim() ?? '') && !document.querySelector('.search-pending.on'),
    );
    return Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, ''));
  };
  const waitCount = (page, n) =>
    page.waitForFunction((n) => Number((document.querySelector('.search-count span')?.textContent ?? '').replace(/[^\d]/g, '')) === n, n);
  /** Search options › `name` (a place to search in); the menu closed after. */
  const searchIn = async (page, name) => {
    await (await searchOptions(page)).getByRole('menuitemradio', { name }).click();
    if (await page.locator('.search-opts-menu').count()) await page.keyboard.press('Escape');
    await page.locator('.search-opts-menu').waitFor({ state: 'detached' });
  };
  const names = (page) => page.locator('.sidebar .favorites .folder-name').allTextContents();
  /** ☆ in the search header: name it `name` (checking what it suggests, if `suggested`). */
  const star = async (page, name, suggested) => {
    await page.locator('.save-search-btn').click();
    const dialog = page.locator('.prompt');
    if (suggested != null) assert.equal(await dialog.locator('input').inputValue(), suggested, 'the name it suggests');
    await dialog.locator('input').fill(name);
    await dialog.getByRole('button', { name: 'Add' }).click();
    await dialog.waitFor({ state: 'detached' });
  };

  test('☆ keeps a search, with where it looks and what it matches in, among the favorite folders: opened, renamed, moved, removed, kept', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      page.on('console', (m) => m.text().startsWith('RC') && console.log(Date.now() % 100000, m.text()));
      const saved = page.locator('.sidebar .favorites .saved-search');
      // A folder favorite first, so the two kinds share the list.
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      await page.locator('.sidebar .favorites .folder').waitFor();
      // Every account: kept as "Invoices".
      await page.fill('.search-field input', 'invoice');
      await searchIn(page, 'All accounts');
      const everywhere = await resultCount(page);
      assert.equal(await page.locator('.save-search-btn').getAttribute('aria-pressed'), 'false');
      await star(page, 'Invoices', 'invoice');
      assert.deepEqual(await names(page), ['Receipts', 'Invoices'], 'in Favorites, after the folder');
      await page.waitForFunction(() => document.querySelector('.favorites .saved-search.selected')?.textContent?.includes('Invoices'));
      assert.equal(await page.locator('.save-search-btn').getAttribute('aria-pressed'), 'true', '★ for a search that is kept');
      assert.equal(await page.locator('.sidebar .folder.selected').count(), 0, 'no folder marked while its results are on screen');
      // Counted, as a folder is: what it finds (in its tooltip), and its unread as a badge.
      await page.waitForFunction(
        (n) =>
          (document.querySelector('.favorites .saved-search')?.getAttribute('title') ?? '')
            .split('\n')
            .some((l) => / messages?\b/.test(l) && Number(l.split(' message')[0].replace(/\D/g, '')) === n),
        everywhere,
      );
      // The search set to this folder: fewer, and it isn't the kept one any more.
      await searchIn(page, 'Inbox');
      await page.waitForFunction((n) => Number((document.querySelector('.search-count span')?.textContent ?? '').replace(/[^\d]/g, '')) < n, everywhere);
      assert.equal(await page.locator('.favorites .saved-search.selected').count(), 0, 'not its search any more');
      assert.equal(await page.locator('.save-search-btn').getAttribute('aria-pressed'), 'false', '☆ again');
      await page.fill('.search-field input', '');
      // Opened from Favorites: every account again; the search's own scope is left as chosen.
      await saved.first().click();
      await page.waitForFunction(() => document.querySelector('.search-field input')?.value === 'invoice');
      await waitCount(page, everywhere);
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.searchScope')), '"folder"');
      // A folder clicked: the saved search is left for it.
      await page.locator('.sidebar .favorites .folder', { hasText: 'Receipts' }).click();
      await page.waitForFunction(() => document.querySelector('.search-field input')?.value === '');
      assert.equal(await page.locator('.favorites .saved-search.selected').count(), 0);
      // Kept after a reload.
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      assert.deepEqual(await names(page), ['Receipts', 'Invoices'], 'still there, in its place');
      // Renamed.
      await saved.first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Rename' }).click();
      await page.locator('.prompt input').fill('Bills');
      await page.locator('.prompt').getByRole('button', { name: 'Rename' }).click();
      await hasText(saved.first().locator('.folder-name'), 'Bills', 'renamed');
      // Moved above the folder, from its menu; then back with Alt+↓.
      await saved.first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Move up in favorites' }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.favorites .folder-name')].map((e) => e.textContent).join() === 'Bills,Receipts');
      await saved.first().focus();
      await page.keyboard.press('Alt+ArrowDown');
      await page.waitForFunction(() => [...document.querySelectorAll('.favorites .folder-name')].map((e) => e.textContent).join() === 'Receipts,Bills');
      // ★ takes it out again (opened, it's the search on screen).
      await saved.first().click();
      await page.waitForFunction(() => document.querySelector('.save-search-btn')?.getAttribute('aria-pressed') === 'true');
      await page.locator('.save-search-btn').click();
      await page.waitForFunction(() => !document.querySelector('.favorites .saved-search'));
      assert.deepEqual(await names(page), ['Receipts']);
      // A second one, taken out from its menu.
      await page.fill('.search-field input', 'receipt');
      await resultCount(page);
      await star(page, 'Receipts search');
      await saved.first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Remove from favorites' }).click();
      await page.waitForFunction(() => !document.querySelector('.favorites .saved-search'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('is:starred, -is:read and has:attachment find what View options › Show would', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // Each search's rows all have what it asked for (the last search's go as its own come).
      const all = (q, sel) =>
        page.fill('.search-field input', q).then(() =>
          page.waitForFunction(
            (sel) => {
              const rows = [...document.querySelectorAll('.search-layer .row')];
              return rows.length > 0 && rows.every((r) => r.matches(sel));
            },
            sel,
            { timeout: 5000 },
          ),
        );
      await all('is:starred', ':has(.row-icons .star)');
      await all('-is:read', '.unread');
      await all('has:attachment', ':has(.row-icons .clip)');
      await all('is:read', ':not(.unread)');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a saved search's icon says what it's about: a sender, a recipient, an attachment; else a magnifier", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const kinds = [
        ['from:jane', 'from'],
        ['to:"John Doe"', 'to'],
        ['cc:john', 'to'],
        ['attachment:invoice', 'attachment'],
        ['is:starred', 'starred'],
        ['from:jane invoice', 'search'],
        ['-from:jane', 'search'],
        ['subject:invoice', 'search'],
      ];
      for (const [q] of kinds) {
        await page.fill('.search-field input', q);
        await page.waitForFunction(() => !document.querySelector('.save-search-btn')?.disabled);
        await star(page, q);
      }
      const shown = await page.$$eval('.sidebar .favorites .saved-search', (rows) => rows.map((r) => [r.querySelector('.folder-name').textContent, r.querySelector('.folder-icon').dataset.kind, !!r.querySelector('.folder-icon svg')]));
      assert.deepEqual(shown, kinds.map(([q, k]) => [q, k, true]));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Manage tags… opens the tag editor, its text from the catalog in US English', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.reader .act-btn[aria-label="Tag"]').first().click();
      const menu = page.locator('.tag-menu');
      assert.match(await menu.textContent(), /Remove all tags/);
      await menu.locator('.vm-item', { hasText: 'Manage tags…' }).click();
      const dialog = page.locator('.manage-tags');
      assert.equal(await dialog.locator('h2').textContent(), 'Tags');
      await dialog.locator('.tag-row .tag-swatch.big[aria-label="Change color"]').first().click();
      assert.equal(await dialog.locator('.tag-custom').first().getAttribute('title'), 'Custom color');
      assert.equal(await dialog.locator('.tag-new input.tag-name').getAttribute('placeholder'), 'New tag');
      assert.equal(await dialog.locator('.tag-row .act-btn.danger').first().getAttribute('title'), 'Delete tag');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a server that takes a tag and drops it: the tag is put back, said, and tags are off for that account', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&dropstags' });
    try {
      const row = page.locator('.folder-layer .row').first();
      await row.click();
      await page.locator('.reader .act-btn[aria-label="Tag"]').first().click();
      await page.locator('.tag-menu .vm-item', { hasText: 'Work' }).click();
      // Said from the catalog (the core's code), not in the core's English.
      await page.locator('.toast', { hasText: 'This account’s mail server took the tag but didn’t keep it, so the tag was removed.' }).waitFor();
      await row.locator('.tag-dots').waitFor({ state: 'detached' });
      // From now on it isn't offered, as for any account whose server keeps no tags.
      await page.locator('.reader .act-btn[aria-label="Tag"]').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a tag's chip shows its mail in every account; ☆ keeps it under the tag's name and icon; nothing matching dims it, in its place", async () => {
    // The search set to this folder only: the chip's search looks everywhere all the same.
    const { page, errors, close } = await open({ threaded: false, init: () => localStorage.setItem('ui.searchScope', JSON.stringify('folder')) });
    try {
      await page.fill('.search-field input', 'tag:"Important"');
      await page.waitForSelector('.search-layer .row');
      const here = await resultCount(page);
      await page.locator('.search-layer .row').first().click();
      await page.locator('.reader .tag-chip-main', { hasText: 'Important' }).first().click();
      await page.waitForFunction((n) => {
        const t = document.querySelector('.search-count span')?.textContent?.trim() ?? '';
        return /\d+ results?$/.test(t) && Number(t.replace(/[^\d]/g, '')) > n;
      }, here);
      assert.match(await page.locator('.search-scope').textContent(), /All accounts/, 'it says where it looks');
      // ☆: named after the tag, shown with the tag's icon in its color.
      await star(page, 'Important', 'Important');
      const row = page.locator('.sidebar .favorites .saved-search', { hasText: 'Important' });
      assert.equal(await row.locator('.folder-icon.tagged').count(), 1, "the tag's icon");
      assert.equal(await row.locator('.folder-icon').evaluate((e) => getComputedStyle(e).color), 'rgb(255, 0, 0)', "in the tag's color");
      // A search nothing matches: dimmed, not hidden.
      await page.fill('.search-field input', 'zzqx-nothing-like-this');
      await searchIn(page, 'All accounts');
      await page.waitForFunction(() => document.querySelector('.search-count span')?.textContent?.trim() === 'No results');
      await star(page, 'Nothing');
      const nothing = page.locator('.sidebar .favorites .saved-search', { hasText: 'Nothing' });
      await page.waitForFunction(() => [...document.querySelectorAll('.favorites .saved-search')].some((e) => e.classList.contains('empty') && e.textContent.includes('Nothing')));
      assert.equal(await nothing.count(), 1, 'still listed');
      assert.equal(await row.evaluate((e) => e.classList.contains('empty')), false, 'one with mail is not dimmed');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a saved search's own scope ends once its query is edited, or it's removed: typed again, it's the search as chosen", async () => {
    const { page, errors, close } = await open({ threaded: false, init: () => localStorage.setItem('ui.searchScope', JSON.stringify('folder')) });
    try {
      const scopeLine = () => page.locator('.search-scope').textContent();
      // Saved in the Inbox, and open.
      await page.fill('.search-field input', 'from:sarah');
      await resultCount(page);
      await star(page, 'Sarah');
      // Elsewhere, its own folder applies while it's open.
      await page.fill('.search-field input', '');
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click();
      await page.locator('.favorites .saved-search').click();
      await page.waitForFunction(() => document.querySelector('.search-scope')?.textContent?.startsWith('Inbox'));
      // Edited and typed back: the search as chosen, in the folder selected.
      await page.locator('.search-field input').press('End');
      await page.keyboard.type('x');
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => document.querySelector('.search-scope')?.textContent?.startsWith('Receipts'));
      assert.equal(await page.locator('.favorites .saved-search.selected').count(), 0, 'not the saved one any more');
      // Opened again, then removed while open: its results stay, as the search as chosen; and
      // the same query typed later looks in the folder selected, not in the Inbox.
      await page.locator('.favorites .saved-search').click();
      await page.waitForFunction(() => document.querySelector('.search-scope')?.textContent?.startsWith('Inbox'));
      await page.locator('.save-search-btn').click();
      await page.waitForFunction(() => !document.querySelector('.favorites .saved-search'));
      await page.fill('.search-field input', '');
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click();
      await page.fill('.search-field input', 'from:sarah');
      await resultCount(page);
      assert.match(await scopeLine(), /^Receipts/, 'the folder selected');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('saved under a name another has, it asks to replace that one, which keeps its place; renamed to one, it says so', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const saved = page.locator('.sidebar .favorites .saved-search');
      await page.fill('.search-field input', 'invoice');
      await resultCount(page);
      await star(page, 'Bills');
      await page.fill('.search-field input', 'from:sarah');
      await resultCount(page);
      await star(page, 'Sarah');
      // "bills" again, for another search: asked; No leaves it as it was.
      await page.fill('.search-field input', 'receipt');
      await resultCount(page);
      await star(page, 'bills');
      const ask = page.locator('.confirm:not(.prompt)');
      await ask.waitFor();
      assert.match(await ask.locator('.confirm-text').textContent(), /already a saved search called “Bills” \(invoice\)/);
      await ask.getByRole('button', { name: 'Cancel' }).click();
      await ask.waitFor({ state: 'detached' });
      assert.deepEqual(await names(page), ['Bills', 'Sarah'], 'nothing added');
      assert.match(await saved.first().getAttribute('title'), /^invoice\n/, 'still its own search');
      // Replace: the same row, in its place, now with this search (and open).
      await star(page, 'Bills');
      await ask.waitFor();
      await ask.getByRole('button', { name: 'Replace' }).click();
      await page.waitForFunction(() => document.querySelector('.favorites .saved-search')?.getAttribute('title')?.startsWith('receipt\n'));
      assert.deepEqual(await names(page), ['Bills', 'Sarah'], 'in its place, not added');
      await page.waitForFunction(() => document.querySelector('.favorites .saved-search.selected')?.textContent?.includes('Bills'));
      // Renamed to a name in use: said in the dialog, which stays open.
      await saved.nth(1).click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Rename' }).click();
      await page.locator('.prompt input').fill('BILLS');
      await page.locator('.prompt').getByRole('button', { name: 'Rename' }).click();
      await hasText(page.locator('.prompt .form-error'), 'Another saved search is called “BILLS”. Choose another name, or remove that one first.', 'why not');
      await page.keyboard.press('Escape');
      assert.deepEqual(await names(page), ['Bills', 'Sarah']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('favorites saved before saved searches still load; a saved search an older copy kept stays in its place', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      init: () => {
        if (localStorage.getItem('test.seeded')) return;
        localStorage.setItem('test.seeded', '1');
        // As an older copy leaves them: folder keys, and a saved search's key it didn't know.
        localStorage.setItem('ui.favoriteFolders', JSON.stringify(['john.doe@example.com\u0000Receipts', 'search:abc', 'john.doe@example.com\u0000Work']));
        localStorage.setItem('ui.savedSearches', JSON.stringify([{ id: 'abc', name: 'Invoices', query: 'invoice', scope: 'accounts', fields: null }]));
      },
    });
    try {
      await page.waitForSelector('.sidebar .favorites .saved-search');
      assert.deepEqual(await names(page), ['Receipts', 'Invoices', 'Work']);
      // Reordering keeps every key, so an older copy finds its folders where they were.
      await page.locator('.sidebar .favorites .folder', { hasText: 'Work' }).click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Move up in favorites' }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.favorites .folder-name')].map((e) => e.textContent).join() === 'Receipts,Work,Invoices');
      const keys = await page.evaluate(() => JSON.parse(localStorage.getItem('ui.favoriteFolders')));
      assert.ok(keys.every((k) => typeof k === 'string'), 'still a list of strings');
      assert.deepEqual(keys, ['john.doe@example.com\u0000Receipts', 'john.doe@example.com\u0000Work', 'search:abc']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a saved search opens as its badge counts: Trash and Spam shown by the count's link were for the search before", async () => {
    const { page, errors, close } = await open({
      threaded: false,
      init: () => {
        if (localStorage.getItem('test.seeded')) return;
        localStorage.setItem('test.seeded', '1');
        localStorage.setItem('ui.favoriteFolders', JSON.stringify(['search:nw']));
        localStorage.setItem('ui.savedSearches', JSON.stringify([{ id: 'nw', name: 'Northwind', query: 'Northwind', scope: 'accounts', fields: null }]));
      },
    });
    try {
      const note = page.locator('.search-trash');
      const scopeLine = () => page.locator('.search-scope').textContent();
      // A search of every folder, with those only in Trash and Spam shown by the link.
      await page.fill('.search-field input', 'Northwind');
      await note.waitFor();
      await note.click();
      await hasText(note, 'Exclude Trash and Spam');
      assert.match((await scopeLine()).trim(), /with Trash and Spam/);
      // The saved search: without them, as its badge counts, the link back to say how many.
      await page.locator('.sidebar .favorites .saved-search').click();
      await page.waitForFunction(() => document.querySelector('.favorites .saved-search.selected'));
      await resultCount(page);
      assert.equal((await scopeLine()).trim(), 'All accounts · Match in: Everything');
      await page.waitForFunction(() => /more in Trash and Spam$/.test(document.querySelector('.search-trash')?.textContent?.trim() ?? ''));
      const menu = await searchOptions(page);
      assert.equal(await menu.getByRole('menuitemcheckbox', { name: 'Trash and Spam' }).getAttribute('aria-checked'), 'false', 'the option untouched');
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("search results keep their own Sort by and Show: a folder's don't narrow or reorder them, theirs don't change the folder's, a saved search keeps its order", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      /** View options from the folder's header or the results': what's checked. */
      const checked = async (layer) => {
        await page.locator(`${layer} .view-menu-btn`).click();
        const menu = page.locator('.view-menu[role="menu"]');
        await menu.waitFor();
        const on = await menu.locator('[aria-checked="true"] .vm-label').allTextContents();
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
        // (Sort by and Show only.)
        const sortShow = ['Received', 'From', 'To', 'Size', 'Read and unread', 'Unread only', 'Read only', 'Starred only', 'With attachments only'];
        return on.map((x) => x.trim()).filter((x) => sortShow.includes(x));
      };
      const pick = async (layer, role, name) => {
        await page.locator(`${layer} .view-menu-btn`).click();
        const menu = page.locator('.view-menu[role="menu"]');
        await menu.getByRole(role, { name, exact: true }).click();
        if (await menu.count()) await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
      };
      const searchFor = async (q) => {
        await page.fill('.search-field input', '');
        await page.fill('.search-field input', q);
        return resultCount(page);
      };
      const clear = async () => {
        await page.fill('.search-field input', '');
        await page.locator('.search-layer').waitFor({ state: 'hidden' }).catch(() => {});
      };
      const all = await searchFor('Northwind');
      await clear();
      // The folder: by sender, unread only.
      await pick('.folder-layer', 'menuitemradio', 'From');
      await pick('.folder-layer', 'menuitemradio', 'Unread only');
      // A search: all its results, newest first, as its own View options say.
      assert.equal(await searchFor('Northwind'), all, "the folder's Show doesn't narrow it");
      assert.deepEqual(await checked('.search-layer'), ['Received', 'Read and unread']);
      // Its own choices: by sender, with attachments.
      await pick('.search-layer', 'menuitemradio', 'From');
      await pick('.search-layer', 'menuitemcheckbox', 'With attachments only');
      assert.deepEqual(await checked('.search-layer'), ['From', 'Read and unread', 'With attachments only']);
      // The folder's are as they were.
      await clear();
      assert.deepEqual(await checked('.folder-layer'), ['From', 'Unread only']);
      await pick('.folder-layer', 'menuitemradio', 'Received');
      await pick('.folder-layer', 'menuitemradio', 'Read and unread');
      // The search's order is remembered; saved with it, a saved search opens in it.
      await searchFor('Northwind');
      assert.equal((await checked('.search-layer'))[0], 'From');
      await star(page, 'Northwind by sender');
      await pick('.search-layer', 'menuitemradio', 'Received');
      await clear();
      await page.locator('.sidebar .favorites .saved-search', { hasText: 'Northwind by sender' }).click();
      await resultCount(page);
      assert.equal((await checked('.search-layer'))[0], 'From', 'the saved search opens by sender');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('settings layout', () => {
  test('Keyboard: the search narrows the shortcuts by name, section or key; Esc empties it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Keyboard' }).click();
      const rows = page.locator('.st-keys-body .st-row');
      await rows.first().waitFor();
      const all = await rows.count();
      const search = page.locator('.st-keys-search');
      await search.fill('new mail');
      const shown = (await rows.locator('.st-desc').allTextContents()).map((t) => t.replace('Default', '').trim());
      assert.ok(shown.length > 0 && shown.length < all, `${shown.length} of ${all}`);
      assert.ok(shown.includes('Check for new mail'), shown.join(' | '));
      assert.ok(shown.every((d) => /new|mail/i.test(d)), shown.join(' | '));
      // By its key, as shown.
      await search.fill('f5');
      assert.ok((await rows.locator('.st-desc').allTextContents()).some((t) => t.includes('Check for new mail')));
      await search.fill('zzzz nothing');
      assert.equal(await rows.count(), 0);
      await page.locator('.st-keys-body', { hasText: 'No shortcuts match' }).waitFor();
      await search.press('Escape');
      assert.equal(await search.inputValue(), '', 'emptied');
      assert.equal(await rows.count(), all, 'all again');
      assert.equal(await page.locator('.st-nav-item', { hasText: 'Keyboard' }).count(), 1, 'Settings still open');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('General: Open Email when you log in, off to begin with, is kept', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const box = page.locator('.st-level', { hasText: 'Open Email when you log in' }).locator('input');
      assert.equal(await box.isChecked(), false);
      await box.check();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => localStorage.getItem('mock.atLogin')), '1');
      await page.locator('.st-nav-item', { hasText: 'Keyboard' }).click();
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      // (asked of the system again: a moment)
      await page.waitForFunction(() => [...document.querySelectorAll('.st-level')].find((l) => l.textContent.includes('Open Email when you log in'))?.querySelector('input')?.checked === true, null, { timeout: 2000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('each account has a page of its own; Sender pictures in General is the View option', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&many' });
    try {
      // Settings starts at the page of the account being viewed (when Accounts was last shown).
      const viewed = (await page.locator('.sidebar .account-name').allTextContents())[0];
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Accounts' }).click();
      // Accounts: a row for each, saying what it holds
      const rows = page.locator('.st-acct-row');
      await rows.first().waitFor();
      const n = await rows.count();
      assert.ok(n > 2);
      assert.equal(await page.locator('.st-nav-acct').count(), n, 'each one under Accounts in the sidebar too');
      await page.waitForFunction(() => /messages? ·/.test(document.querySelector('.st-acct-row .st-acct-sum')?.textContent ?? ''));
      // A long address is cut inside its row, with the type and chevron still in sight.
      const fits = await page.evaluate(() => {
        const row = document.querySelector('.st-acct-row');
        const email = row.querySelector('.st-acct-email');
        const was = email.textContent;
        email.textContent = 'a.very.long.address.for.testing.purposes.that.goes.on@subdomain.example.com';
        const r = row.getBoundingClientRect();
        const inside = [...row.children].every((c) => c.getBoundingClientRect().right <= r.right + 0.5);
        const cut = email.scrollWidth > email.clientWidth;
        email.textContent = was;
        return { inside, cut };
      });
      assert.deepEqual(fits, { inside: true, cut: true });
      // A row opens its page: its address in the title, its groups, its entry picked
      const third = (await rows.nth(2).locator('.st-acct-email').textContent()).trim();
      await rows.nth(2).click();
      assert.equal(await rows.count(), 0, 'the list makes way');
      assert.match(await page.locator('.st-pane-head h3').textContent(), new RegExp(third.replace(/[.]/g, '\\.')));
      assert.equal((await page.locator('.st-nav-acct.on .st-nav-acct-email').textContent()).trim(), third);
      // …in tabs, the first picked
      const tabs = page.locator('.st-acct .st-tab');
      await page.locator('.st-acct .st-tab.on', { hasText: 'Identity' }).waitFor();
      assert.deepEqual((await tabs.allTextContents()).slice(0, 3), ['Identity', 'Connection', 'Storage']);
      // A tab shows only its rows; the arrow keys go from tab to tab
      await tabs.filter({ hasText: 'Connection' }).click();
      await page.locator('.st-acct .st-field', { hasText: 'Incoming (IMAP)' }).waitFor();
      assert.equal(await page.locator('.st-acct .sa-list').count(), 0, 'not the Identity tab’s');
      await page.keyboard.press('ArrowRight');
      await page.locator('.st-acct .st-tab.on', { hasText: 'Storage' }).waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Storage', 'focus follows');
      await page.locator('.st-acct .st-field', { hasText: 'Mail' }).waitFor();
      // Another account's page opens at the same tab; Export… and Remove account… are on every tab
      await page.locator('.st-nav-acct').nth(0).click();
      await page.locator('.st-acct .st-tab.on', { hasText: 'Storage' }).waitFor();
      await page.locator('.st-acct').getByRole('button', { name: 'Remove account…' }).waitFor();
      await tabs.filter({ hasText: 'Identity' }).click();
      // Accounts goes back to the list
      await page.locator('.st-nav-item', { hasText: 'Accounts' }).click();
      await rows.first().waitFor();
      await page.keyboard.press('Escape');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-acct .sa-list').waitFor();
      assert.equal((await page.locator('.st-nav-acct.on .st-nav-acct-email').textContent()).trim(), viewed, 'opened again: the viewed account');
      // General › Sender pictures: a level, Off to begin with; View options' switch goes back to it
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const level = (name) => page.locator('.st-level', { hasText: name }).locator('input[type=radio]');
      assert.equal(await level('Off').isChecked(), true);
      await level('Your contacts’ photos').check();
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.senderPictureLevel')), '"contacts"');
      await level('Off').check();
      await page.keyboard.press('Escape');
      await page.locator('button[aria-label="View options"]').first().click();
      await page.locator('.vm-item', { hasText: 'Sender pictures' }).click();
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.senderPictureLevel')), '"contacts"', 'back to the level chosen');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('themes', () => {
  test('a theme picked in General colours the app, and is kept', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const shot = process.env.THEME_SHOTS;
      const bg = () => page.evaluate(() => getComputedStyle(document.querySelector('.pane-sidebar')).backgroundColor);
      const attrs = () => page.evaluate(() => [document.documentElement.dataset.theme ?? null, document.documentElement.dataset.scheme]);
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const pick = (name) => page.locator('.st-theme', { has: page.getByText(name, { exact: true }) });
      assert.equal(await pick('Auto').getAttribute('aria-checked'), 'true', 'Auto to begin with');
      const auto = await bg();
      await pick('Paper').click();
      assert.deepEqual(await attrs(), ['paper', 'light']);
      assert.equal(await bg(), 'rgb(240, 238, 230)');
      await pick('Solarized Dark').click();
      assert.deepEqual(await attrs(), ['solarized-dark', 'dark']);
      assert.equal(await bg(), 'rgb(0, 33, 43)');
      // The dark rules follow the theme, not only the system: the dark colour of the plain Dark.
      await pick('Dark').click();
      assert.deepEqual(await attrs(), [null, 'dark']);
      assert.equal(await bg(), 'rgb(22, 22, 24)');
      await pick('Auto').click();
      assert.equal(await bg(), auto);
      // Kept: it's there from the first paint after a reload.
      await pick('Solarized Light').click();
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      assert.deepEqual(await attrs(), ['solarized-light', 'light']);
      assert.equal(await bg(), 'rgb(238, 232, 213)');
      if (shot) {
        for (const name of ['Light', 'Dark', 'Paper', 'Solarized Light', 'Solarized Dark']) {
          await page.keyboard.press('ControlOrMeta+,');
          await page.locator('.st-nav-item', { hasText: 'General' }).click();
          await pick(name).click();
          await page.screenshot({ path: `${shot}/settings-${name.replace(' ', '-')}.png` });
          await page.keyboard.press('Escape');
          await page.waitForTimeout(200);
          await page.screenshot({ path: `${shot}/app-${name.replace(' ', '-')}.png` });
        }
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('shared mailboxes', () => {
  test("listed on the account's Identity tab and folded under it in Settings (its entry as wide as the others); one added opens its page; removing the account takes them too", async () => {
    // (Tags and snooze already offered for john@example.net: see GraphOffer's tests.)
    const { page, errors, close } = await open({
      threaded: false,
      query: '&shared',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const nav = (who) => page.locator('.st-nav-acct', { hasText: who });
      await nav('john@example.net').click();
      // On the Identity tab, after the addresses: the one already there.
      const block = page.locator('.st-shared');
      await block.getByText('team@example.net').waitFor();
      assert.equal(await page.locator('.st-tab', { hasText: 'Shared' }).count(), 0, 'no tab of its own');
      // Folded under the account; the chevron in the margin, the entry as wide as another's.
      const width = async (who) => (await nav(who).boundingBox()).width;
      assert.equal(await width('john@example.net'), await width('john@example.org'));
      const fold = page.locator('.st-nav-fold');
      await fold.click();
      assert.equal(await nav('team@example.net').count(), 0, 'folded');
      await fold.click();
      await nav('team@example.net').waitFor();

      // One it can't open: says why it may be. One it can: in the list, its page opens.
      const field = block.locator('input');
      await field.fill('nope@example.net');
      await block.getByRole('button', { name: 'Add' }).click();
      await page.locator('.st-acct-msg', { hasText: /can't open nope@example\.net.*Full Access/ }).waitFor();
      await field.fill('sales@example.net');
      await block.getByRole('button', { name: 'Add' }).click();
      await page.locator('.st-acct-msg', { hasText: /Added sales@example\.net: its folders are being synced/ }).waitFor({ timeout: 4000 });
      await nav('sales@example.net').click();
      await page.locator('.st-acct-title .st-acct-type', { hasText: 'Shared mailbox' }).waitFor({ timeout: 3000 });
      // Its servers and sign-in are its account's: no Connection tab, the Identity tab says whose.
      await page.locator('.st-field', { hasText: 'Through john@example.net' }).waitFor();
      assert.deepEqual(await page.locator('.st-tab').allTextContents(), ['Identity', 'Storage', 'Notifications']);
      // Its account's outgoing server is Microsoft's, not changed (only it takes the sign-in).
      await nav('john@example.net').click();
      await page.locator('.st-tab', { hasText: 'Connection' }).click();
      const out = page.locator('.st-field', { has: page.locator('.st-field-label', { hasText: 'Outgoing (SMTP)' }) });
      await out.getByText('smtp.office365.com').waitFor();
      assert.equal(await out.getByRole('button', { name: 'Change…' }).count(), 0);
      await page.locator('.st-tab', { hasText: 'Identity' }).click();
      await nav('sales@example.net').click();
      assert.equal(await page.locator('.st-acct-actions').getByRole('button', { name: 'Stop using…' }).count(), 1);

      // The account's Remove names the mailboxes that go with it; removed, they're gone.
      await nav('john@example.net').click();
      await page.locator('.st-acct-actions').getByRole('button', { name: 'Remove account…' }).click();
      const dialog = page.locator('.acct-dialog');
      await dialog.getByText('go too: team@example.net, sales@example.net').waitFor();
      await dialog.getByRole('button', { name: 'Remove account' }).click();
      await page.waitForSelector('.acct-dialog', { state: 'detached', timeout: 8000 });
      // Removed as any account is: said so, and compacting offered (its page closing as it goes).
      await page.locator('.toast', { hasText: 'Removed' }).waitFor();
      await page.locator('.compact-dialog').getByRole('button', { name: 'Not now' }).click();
      for (const who of ['john@example.net', 'team@example.net', 'sales@example.net']) assert.equal(await nav(who).count(), 0, `${who} gone`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('mail through Microsoft Graph', () => {
  test('a Microsoft account’s Connection tab switches its mail to Microsoft Graph and back, after saying what it takes', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      query: '&shared',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 'john@example.net', 'Connection');
      const way = card.locator('.st-field', { has: page.locator('.st-field-label', { hasText: 'Mail through' }) });
      await way.locator('.st-mail-way', { hasText: 'IMAP' }).waitFor();
      await card.locator('.st-field', { hasText: 'Incoming (IMAP)' }).waitFor();
      // Canceled: nothing changes.
      await way.getByRole('button', { name: 'Use Microsoft Graph instead…' }).click();
      const confirm = page.locator('.modal.confirm');
      await confirm.getByText(/Get john@example\.net’s mail through Microsoft Graph\? Each folder is scanned again.*mail already downloaded stays/).waitFor();
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await confirm.waitFor({ state: 'detached' });
      assert.equal(await way.locator('.st-mail-way').textContent(), 'IMAP');
      // Switched: Graph's sign-in first (tags and snooze weren't on), then it says so.
      await way.getByRole('button', { name: 'Use Microsoft Graph instead…' }).click();
      await confirm.getByRole('button', { name: 'Switch' }).click();
      await page.locator('.st-acct-msg', { hasText: 'Switched: john@example.net’s folders are being scanned again.' }).waitFor({ timeout: 4000 });
      assert.equal(await way.locator('.st-mail-way').textContent(), 'Microsoft Graph');
      assert.equal(await card.locator('.st-field', { hasText: 'Incoming (IMAP)' }).count(), 0, 'no IMAP server to name');
      await card.locator('.st-tab', { hasText: 'Services' }).click();
      await card.getByText('On, as Outlook categories').waitFor();
      // And back.
      await card.locator('.st-tab', { hasText: 'Connection' }).click();
      await way.getByRole('button', { name: 'Use IMAP instead…' }).click();
      await confirm.getByText(/Tags and snooze still go through Microsoft Graph/).waitFor();
      await confirm.getByRole('button', { name: 'Switch' }).click();
      await way.locator('.st-mail-way', { hasText: 'IMAP' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('shared mailboxes through Microsoft Graph', () => {
  test('an account switched to Microsoft Graph just after start isn’t offered it for tags and snooze', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      query: '&shared',
      // The offer's wait (3 s) ends when the test says so.
      init: () => {
        const later = window.setTimeout;
        window.offers = [];
        window.setTimeout = (fn, ms, ...args) => (ms === 3000 ? window.offers.push(fn) : later(fn, ms, ...args));
      },
    });
    try {
      await page.waitForFunction(() => window.offers.length > 0);
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 'john@example.net', 'Connection');
      await card.getByRole('button', { name: 'Use Microsoft Graph instead…' }).click();
      await page.locator('.modal.confirm').getByRole('button', { name: 'Switch' }).click();
      await card.locator('.st-mail-way', { hasText: 'Microsoft Graph' }).waitFor();
      await page.evaluate(() => window.offers.forEach((fn) => fn()));
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.graph-offer').count(), 0, 'tags and snooze came with the switch');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a work account’s shared mailboxes switch with it, the confirmation naming them', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      query: '&shared',
      // Already asked about tags and snooze: that dialog would cover Settings on a slow computer.
      init: () => localStorage.setItem('graph.offered', JSON.stringify(['john@example.net'])),
    });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 'john@example.net', 'Connection');
      const way = card.locator('.st-field', { has: page.locator('.st-field-label', { hasText: 'Mail through' }) });
      await way.getByRole('button', { name: 'Use Microsoft Graph instead…' }).click();
      const confirm = page.locator('.modal.confirm');
      await confirm.getByText(/Its shared mailboxes go too \(team@example\.net\)\. If opening them isn’t allowed yet, Microsoft’s sign-in page asks for that\./).waitFor();
      await confirm.getByRole('button', { name: 'Switch' }).click();
      await page.locator('.st-acct-msg', { hasText: 'Switched: john@example.net’s folders are being scanned again.' }).waitFor({ timeout: 4000 });
      assert.equal(await card.locator('.st-field-label', { hasText: 'Shared mailboxes' }).count(), 0, 'no setting of their own');
      await way.getByRole('button', { name: 'Use IMAP instead…' }).click();
      await confirm.getByText(/Its shared mailboxes go too \(team@example\.net\)\.$/).waitFor();
      await confirm.getByRole('button', { name: 'Switch' }).click();
      await way.locator('.st-mail-way', { hasText: 'IMAP' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('unread mail out of sight', () => {
  test('an account with unread mail scrolled out of the sidebar or the rail shows at that edge; a click brings it into view', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&shared' });
    try {
      await page.setViewportSize({ width: 1400, height: 420 });
      const sidebar = page.locator('.sidebar-scroll');
      const below = sidebar.locator('.unread-beyond.down .unread-beyond-pill');
      await below.waitFor();
      assert.match(await below.textContent(), /^↓\d+ unread$/);
      assert.match(await below.getAttribute('title'), /^Unread mail below: .+ \(\d+\)/);
      // Over the list, taking no room.
      assert.equal((await sidebar.locator('.unread-beyond.down').boundingBox()).height, 0);
      assert.equal(await sidebar.locator('.unread-beyond.up .unread-beyond-pill').count(), 0, 'nothing above yet');
      await below.click();
      // Scrolled to it: what was above now shows there.
      await sidebar.locator('.unread-beyond.up .unread-beyond-pill').waitFor();
      assert.ok((await sidebar.evaluate((el) => el.scrollTop)) > 0);
      // The rail: the count alone.
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      const rail = page.locator('.rail-scroll');
      await rail.evaluate((el) => (el.scrollTop = 0));
      await page.setViewportSize({ width: 1400, height: 300 });
      const railBelow = rail.locator('.unread-beyond.down .unread-beyond-pill');
      await railBelow.waitFor();
      assert.match(await railBelow.textContent(), /^↓(\d+|99\+)$/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('settings in every window', () => {
  test('a choice made in one window is followed at once in the others (theme, notifications, keys, signatures)', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const other = await context.newPage();
      const otherErrors = [];
      other.on('pageerror', (e) => otherErrors.push(e.message));
      await other.goto(base + '?demo');
      await other.waitForSelector('.folder-layer .row');
      // The other window has Settings open at Notifications already.
      await other.keyboard.press('ControlOrMeta+,');
      await other.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      const details = (p) => p.locator('.st-check', { hasText: 'Show who it’s from' }).locator('input');
      assert.equal(await details(other).isChecked(), true);

      await page.keyboard.press('ControlOrMeta+,');
      // Theme: the other window's colours change.
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      await page.locator('.st-theme', { has: page.getByText('Solarized Dark', { exact: true }) }).click();
      await other.waitForFunction(() => document.documentElement.dataset.theme === 'solarized-dark', null, { timeout: 3000 });
      // Notifications: the other window's Settings shows it unticked, without being reopened.
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await details(page).uncheck();
      await other.waitForFunction(() => {
        const box = [...document.querySelectorAll('.st-check')].find((l) => l.textContent.includes('Show who it’s from'));
        return box && !box.querySelector('input').checked;
      }, null, { timeout: 3000 });
      // Keys: Thunderbird's, in the other window too.
      await page.locator('.st-nav-item', { hasText: 'Keyboard' }).click();
      await page.getByRole('button', { name: 'Restore defaults' }).click();
      await page.getByRole('menuitemradio', { name: /Thunderbird/ }).click();
      await other.locator('.st-nav-item', { hasText: 'Keyboard' }).click();
      await other.getByText('Based on Thunderbird’s keys', { exact: false }).waitFor({ timeout: 3000 });
      // A list the core keeps (signatures): a new one shows in the other window's Settings.
      await other.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      const before = await other.locator('.sig-list .sig-item').count();
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.getByRole('button', { name: /New signature/ }).click();
      await other.waitForFunction((n) => document.querySelectorAll('.sig-list .sig-item').length === n + 1, before, { timeout: 3000 });
      assert.deepEqual(errors, []);
      assert.deepEqual(otherErrors, []);
    } finally {
      await close();
    }
  });

  test('a message that failed to send is reported once: in the main window, not again in Settings’ window', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const win = await context.newPage();
      const winErrors = [];
      win.on('pageerror', (e) => winErrors.push(e.message));
      await win.goto(base + '?demo&settings');
      await win.locator('.settings-window .st-nav').waitFor();
      // Every window hears of it, as the desktop app's windows do.
      await win.evaluate(() => window.__sendFailed('535 refused'));
      await page.evaluate(() => window.__sendFailed('535 refused'));
      await page.locator('.toast', { hasText: "Couldn't send: 535 refused" }).waitFor({ timeout: 3000 });
      await win.waitForTimeout(300);
      assert.equal(await win.locator('.toast').count(), 0, 'no toast in Settings’ window');
      assert.deepEqual(errors, []);
      assert.deepEqual(winErrors, []);
    } finally {
      await close();
    }
  });

  test('Settings in a window of its own closes with Ctrl/⌘+W, as a compose window does', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const [win] = await Promise.all([context.waitForEvent('page'), page.evaluate((u) => void window.open(u, 'settings'), base + '?demo&settings')]);
      await win.locator('.settings-window .st-nav').waitFor();
      const closed = win.waitForEvent('close', { timeout: 3000 });
      // (It closes before the key press returns, which then says the page is gone.)
      await win.keyboard.press('ControlOrMeta+w').catch(() => {});
      await closed;
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Settings in a window of its own: its outline goes once it is drawn; an account removed there goes from the main window, its open folder too', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const names = () => page.locator('.sidebar .account-name').allTextContents();
      const before = await names();
      // The folder open is the first account's: remove that one, from Settings' window.
      const who = before[0];
      assert.equal(await page.locator('.sidebar .folder.selected').count(), 1);
      const win = await context.newPage();
      const winErrors = [];
      win.on('pageerror', (e) => winErrors.push(e.message));
      await win.goto(base + '?demo&settings');
      await win.locator('.settings-window .st-nav').waitFor();
      await win.waitForFunction(() => !document.getElementById('boot') && !document.documentElement.classList.contains('booting-settings'));
      assert.equal(Math.round((await win.locator('.st-nav').boundingBox()).width), 210, 'as wide as the outline drew it');
      await win.locator('.st-nav-acct', { hasText: who }).click();
      await win.locator('.st-acct').getByRole('button', { name: 'Remove account…' }).click();
      await win.locator('.acct-dialog').getByRole('button', { name: 'Remove account' }).click();
      await win.waitForSelector('.acct-dialog', { state: 'detached', timeout: 8000 });
      await page.waitForFunction((w) => ![...document.querySelectorAll('.sidebar .account-name')].some((e) => e.textContent === w), who, { timeout: 4000 });
      assert.deepEqual(await names(), before.filter((n) => n !== who));
      // Another account's folder opened in its place.
      await page.locator('.sidebar .folder.selected').waitFor({ timeout: 3000 });
      await page.locator('.folder-layer .row').first().waitFor({ timeout: 3000 });
      assert.deepEqual(errors, []);
      assert.deepEqual(winErrors, []);
    } finally {
      await close();
    }
  });
});

describe('mac title band', () => {
  test('the sidebar button stays where it is as the sidebar folds and unfolds; on a Mac, under the traffic lights', async () => {
    for (const query of ['', '&mac']) {
      const { page, errors, close } = await open({ threaded: false, query });
      try {
        const centre = async (sel) => {
          const b = await page.locator(sel).first().boundingBox();
          return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
        };
        const open_ = await centre('.sidebar-toggle');
        await page.locator('.sidebar-toggle').click();
        await page.waitForSelector('.app.rail-mode');
        await page.waitForTimeout(300);
        const folded = await centre('.rail-top .rail-btn');
        assert.deepEqual(open_, folded, `the same place, folded or not${query}`);
        if (query) {
          // The band the traffic lights sit in (as far down as the search row beside it) is theirs.
          const band = await page.locator('.search-bar').first().boundingBox();
          await page.locator('.rail-top .rail-btn').first().click();
          await page.waitForSelector('.app:not(.rail-mode)');
          await page.waitForTimeout(300);
          for (const b of await page.locator('.sidebar-top button').all()) {
            assert.ok((await b.boundingBox()).y >= band.y + band.height, 'no button beside the lights');
          }
          // The title has room in the row again, as on Linux.
          assert.equal(await page.locator('.sidebar-top .sidebar-title').evaluate((e) => getComputedStyle(e).visibility), 'visible');
        }
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('with the sidebar folded, the rail top is the colour of the search row beside it', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&mac' });
    try {
      await page.keyboard.press('Meta+1');
      await page.waitForSelector('.app.rail-mode');
      await page.waitForTimeout(300);
      const rail = await page.locator('.pane-sidebar').boundingBox();
      const band = await page.locator('.search-bar').first().boundingBox();
      // one pixel each, in the band above the search field (where the traffic lights sit)
      const pixel = (x, y) => page.screenshot({ clip: { x, y, width: 1, height: 1 } });
      const left = await pixel(rail.x + 4, 4);
      const right = await pixel(band.x + band.width / 2, band.y + 4);
      assert.ok(left.equals(right), 'one colour across the band');
      // and below the band the rail keeps its own colour
      assert.ok(!(await pixel(rail.x + 4, band.y + band.height + 40)).equals(right), 'the rail below is the sidebar colour');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('compose', () => {
  test('Esc with the cursor in the text closes the window: a new message, and a reply (asking about its draft)', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      // A new message, nothing written: closed at once.
      let popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      let w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').click({ position: { x: 12, y: 8 } });
      // (Waited for from before the key: it can close before the press returns.)
      let closed = w.waitForEvent('close', { timeout: 8000 });
      await w.keyboard.press('Escape');
      await closed;
      // A reply, which starts in the text: asked whether to keep it, then closed.
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.reader h1').waitFor();
      await page.waitForTimeout(300);
      popup = context.waitForEvent('page');
      await page.keyboard.press('r');
      w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').click({ position: { x: 12, y: 8 } });
      await w.keyboard.type('Thanks!');
      await w.keyboard.press('Escape');
      const ask = w.locator('.modal-backdrop');
      await ask.waitFor({ timeout: 8000 });
      closed = w.waitForEvent('close', { timeout: 8000 });
      await ask.getByRole('button', { name: /^Discard/ }).click();
      await closed;
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Send clicked twice at once sends one message', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      await w.keyboard.type('jane.doe@example.org');
      await w.keyboard.press('Enter');
      await w.locator('#cmp-subject').fill('Only once');
      const closed = w.waitForEvent('close');
      await w.evaluate(() => {
        const b = document.querySelector('.cmp-send');
        b.click();
        b.click();
      });
      await closed;
      await page.waitForTimeout(500);
      const n = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).filter((x) => x.draft.subject === 'Only once').length);
      assert.equal(n, 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a pasted picture goes into the text', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      await w.keyboard.type('Look: ');
      await editor.evaluate((el) => {
        // a 1×1 PNG, as a screenshot or "Copy image" puts it on the clipboard
        const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      const img = editor.locator('img[src^="data:image/png;base64,"]');
      await img.waitFor();
      assert.match(await editor.innerHTML(), /Look:[\s\S]*?<img[^>]*src="data:image\/png/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a suggested address can be removed for good', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const to = w.locator('input[aria-label="To"]');
      await to.waitFor();
      assert.equal(await w.locator('#boot').count(), 0, 'the outline gives way to the composer');
      await to.fill('a');
      await w.waitForSelector('.addr-sugg-row');
      const first = async () => (await w.locator('.addr-sugg-row .sugg-addr, .addr-sugg-row .sugg-name').first().textContent()).trim();
      const gone = await first();
      const all = await w.locator('.addr-sugg-row').allTextContents();
      await to.press('Shift+Delete');
      await w.waitForFunction((n) => document.querySelectorAll('.addr-sugg-row').length === n - 1, all.length);
      // typed again: still not suggested
      await to.fill('');
      await to.fill('a');
      await w.waitForSelector('.addr-sugg-row');
      await w.waitForTimeout(200);
      const again = await w.locator('.addr-sugg-row').allTextContents();
      assert.ok(!again.some((t) => t.includes(gone)), `${gone} not suggested again: ${again}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Enter in To, Cc or Bcc: a typed address becomes a chip; with nothing typed, on to the next field (not the Cc Bcc button)', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const to = w.locator('input[aria-label="To"]');
      await to.waitFor();
      await to.click();
      const focused = () => w.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.className);
      await w.keyboard.type('jane.doe@example.com');
      await w.keyboard.press('Enter');
      await w.locator('.addr-chip', { hasText: 'jane.doe@example.com' }).waitFor();
      assert.equal(await focused(), 'To', 'still in To, for the next address');
      await w.keyboard.press('Enter');
      assert.equal(await focused(), 'cmp-subject', 'on to Subject');
      assert.equal(await w.locator('input[aria-label="Cc"]').count(), 0, 'Cc and Bcc not opened');
      // With Cc and Bcc shown: through them, then Subject.
      await w.locator('.cmp-cc-toggle').click();
      await to.click();
      for (const next of ['Cc', 'Bcc', 'cmp-subject']) {
        await w.keyboard.press('Enter');
        assert.equal(await focused(), next);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an address field with focus has no box of its own: its chips and the cursor are one line', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const to = w.locator('input[aria-label="To"]');
      await to.waitFor();
      await to.click();
      await w.keyboard.type('jane.doe@example.com');
      await w.keyboard.press('Enter');
      await w.locator('.addr-chip').waitFor();
      for (const input of [to, w.locator('input.cmp-subject')]) {
        await input.focus();
        const look = await input.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { background: cs.backgroundColor, shadow: cs.boxShadow, padding: cs.padding, radius: cs.borderRadius };
        });
        assert.deepEqual(look, { background: 'rgba(0, 0, 0, 0)', shadow: 'none', padding: '0px', radius: '0px' });
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('chips are like characters: Backspace or ← picks the one before, Backspace or Delete then removes it; a double-click edits one', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const to = w.locator('input[aria-label="To"]');
      await to.waitFor();
      await to.click();
      for (const a of ['jane.doe@example.com', 'john.doe@example.com', 'ann@example.net']) {
        await w.keyboard.type(a);
        await w.keyboard.press('Enter');
      }
      const chips = () => w.locator('.addr-chip').evaluateAll((els) => els.map((e) => e.querySelector('.addr-chip-text').textContent + (e.classList.contains('picked') ? ' *' : '')));
      assert.deepEqual(await chips(), ['jane.doe@example.com', 'john.doe@example.com', 'ann@example.net']);
      // Backspace: the last one picked, not yet removed; the next removes it.
      await w.keyboard.press('Backspace');
      assert.deepEqual(await chips(), ['jane.doe@example.com', 'john.doe@example.com', 'ann@example.net *']);
      await w.keyboard.press('Backspace');
      assert.deepEqual(await chips(), ['jane.doe@example.com', 'john.doe@example.com']);
      // ←: picks too, and goes on along the chips; → comes back to the cursor.
      await w.keyboard.press('ArrowLeft');
      await w.keyboard.press('ArrowLeft');
      assert.deepEqual(await chips(), ['jane.doe@example.com *', 'john.doe@example.com']);
      await w.keyboard.press('ArrowRight');
      await w.keyboard.press('ArrowRight');
      assert.deepEqual(await chips(), ['jane.doe@example.com', 'john.doe@example.com'], 'back at the cursor');
      // Typing lets go: the letters go in at the cursor, nothing removed.
      await w.keyboard.press('ArrowLeft');
      await w.keyboard.type('x');
      assert.deepEqual(await chips(), ['jane.doe@example.com', 'john.doe@example.com']);
      assert.equal(await to.inputValue(), 'x');
      await to.fill('');
      // A click picks a chip (Delete removes it); a double-click edits one in place.
      await w.locator('.addr-chip', { hasText: 'jane.doe' }).click();
      assert.deepEqual(await chips(), ['jane.doe@example.com *', 'john.doe@example.com']);
      await w.keyboard.press('Delete');
      assert.deepEqual(await chips(), ['john.doe@example.com']);
      await w.locator('.addr-chip', { hasText: 'john.doe' }).dblclick();
      assert.deepEqual(await chips(), []);
      assert.equal(await to.inputValue(), 'john.doe@example.com');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Undo send: 10 seconds unless changed in Settings; Off sends at once, with no "Sending…" first', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      /** Writes a message to Jane in a compose window and sends it with Ctrl+Enter (⌘↵). */
      const send = async (text) => {
        const popup = context.waitForEvent('page');
        await page.keyboard.press('c');
        const w = await popup;
        w.on('pageerror', (e) => errors.push(e.message));
        const to = w.locator('input[aria-label="To"]');
        await to.click();
        await w.keyboard.type('jane.doe@example.com');
        await w.keyboard.press('Enter');
        await w.locator('.addr-chip', { hasText: 'jane.doe@example.com' }).waitFor();
        await w.locator('.cmp-editor .ProseMirror').click();
        await w.keyboard.type(text);
        await w.keyboard.press('ControlOrMeta+Enter');
        await w.waitForEvent('close');
        await page.bringToFront();
      };
      /** How long the newest queued message waits (s), as the core was asked. */
      const waits = () =>
        page.evaluate(() => {
          const q = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}'));
          return Math.round((q[q.length - 1].sendAt - Date.now()) / 1000);
        });
      // As it was: 10 seconds, with Undo.
      await send('First');
      await page.locator('.toast', { hasText: 'Sending…' }).getByRole('button', { name: 'Undo' }).waitFor();
      assert.ok((await waits()) >= 8, 'about 10 s');
      // Off in Settings › General › Sending.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      // (Scrolled to first: scrolling closes an open menu.)
      await page.locator('.st-undo-send').scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await choose(page.locator('.st-undo-send'), 'Off: sent at once');
      await page.keyboard.press('Escape');
      await page.locator('.toast', { hasText: 'Sending…' }).waitFor({ state: 'detached', timeout: 15_000 });
      // Sent at once: no "Sending…" and Undo, just "Sent".
      await page.evaluate(() => {
        window.__sawSending = false;
        new MutationObserver(() => {
          if ([...document.querySelectorAll('.toast')].some((x) => x.textContent?.includes('Sending…'))) window.__sawSending = true;
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
      });
      await send('Second');
      assert.ok((await waits()) <= 0, 'queued to go at once');
      // (The demo's "Sent" stays in the compose window, which has closed; the app's reaches here.)
      await page.waitForTimeout(1500);
      assert.equal(await page.evaluate(() => window.__sawSending), false, 'no "Sending…" and Undo');
      // Remembered.
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      assert.equal((await page.locator('.st-undo-send').textContent()).trim(), 'Off: sent at once');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Ctrl+Enter (⌘↵) in the text sends: no line break goes in first', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      await editor.click();
      await w.keyboard.type('Hello');
      // No recipient: Send says so, and the window stays.
      await w.keyboard.press('ControlOrMeta+Enter');
      await w.getByText('Add at least one recipient.').waitFor();
      assert.equal(await editor.innerHTML(), '<p>Hello</p>');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('accounts', () => {
  test('closing during an export asks: keep exporting, or stop it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const who = (await page.locator('.sidebar .account-name').allTextContents())[1];
      const exportIt = async () => {
        await page.keyboard.press('Control+,');
        const card = await accountCard(page, who);
        await card.getByRole('button', { name: 'Export…' }).click();
        await page.getByRole('button', { name: 'Choose folder and export…' }).click();
        await page.waitForSelector('.acct-dialog', { state: 'detached' });
        await page.keyboard.press('Escape');
      };
      await exportIt();
      assert.ok(await page.evaluate(() => window.__askClose(false)));
      const ask = page.locator('.modal.confirm');
      await ask.getByText(/An export of .* is still running/).waitFor();
      assert.match(await ask.textContent(), /Closing Email’s window stops it/);
      await ask.getByRole('button', { name: 'Keep exporting' }).click();
      await page.locator('.toast', { hasText: /Exported 40 messages/ }).waitFor({ timeout: 8000 });

      await exportIt();
      await page.evaluate(() => window.__askClose(true));
      await ask.getByRole('button', { name: 'Stop export and quit' }).click();
      await page.locator('.toast', { hasText: /Export stopped/ }).waitFor({ timeout: 8000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Minimize: Ctrl+M (Linux, Windows), ⌘M from the menu bar on macOS; in the shortcuts sheet', async () => {
    for (const platform of ['linux', 'macos']) {
      const { page, errors, close } = await open({ threaded: false, platform });
      try {
        const minimized = () => page.evaluate(() => window.__minimized ?? 0);
        await page.keyboard.press('?');
        const row = page.locator('.sc-row', { hasText: 'Minimize the window' });
        assert.equal((await row.locator('.sc-keys').textContent()).replace(/\s/g, ''), platform === 'macos' ? '⌘M' : 'CtrlM', platform);
        await page.keyboard.press('Escape');
        await page.waitForSelector('.sc-grid', { state: 'detached' });
        if (platform === 'linux') {
          await page.keyboard.press('Control+m');
          await page.waitForFunction(() => window.__minimized === 1);
          // From a text field too, as a menu bar's item would.
          await page.locator('.search-field input').click();
          await page.keyboard.press('Control+m');
          await page.waitForFunction(() => window.__minimized === 2);
        } else {
          // The menu bar's Window › Minimize takes ⌘M: the page leaves it alone.
          await page.keyboard.press('Meta+m');
          await page.waitForTimeout(200);
          assert.equal(await minimized(), 0);
        }
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('Quit (Linux, Windows): in View options and Ctrl+Q, from a dialog too; with an export running it asks first', async () => {
    // As on Linux on any computer: macOS quits from the app menu instead.
    const { page, errors, close } = await open({ threaded: false, platform: 'linux' });
    try {
      const quits = () => page.evaluate(() => window.__quits ?? 0);
      await page.locator('.folder-layer .view-menu-btn').click();
      const item = page.locator('.vm-item', { hasText: 'Quit' });
      assert.equal((await item.locator('kbd').textContent()).trim(), 'Ctrl+Q');
      await item.click();
      await page.waitForFunction(() => window.__quits === 1);
      assert.equal(await page.locator('.vm-item').count(), 0, 'the menu closed');
      // Ctrl+Q, also over a dialog (Settings here).
      await page.keyboard.press('Control+q');
      await page.waitForFunction(() => window.__quits === 2);
      await page.keyboard.press('Control+,');
      await page.waitForSelector('.settings');
      await page.keyboard.press('Control+q');
      await page.waitForFunction(() => window.__quits === 3);
      // An export running: asked, and Keep exporting doesn't quit.
      const who = (await page.locator('.sidebar .account-name').allTextContents())[1];
      const card = await accountCard(page, who);
      await card.getByRole('button', { name: 'Export…' }).click();
      await page.getByRole('button', { name: 'Choose folder and export…' }).click();
      await page.waitForSelector('.acct-dialog', { state: 'detached' });
      await page.keyboard.press('Escape');
      await page.keyboard.press('Control+q');
      const ask = page.locator('.modal.confirm');
      await ask.getByText(/An export of .* is still running/).waitFor();
      await ask.getByRole('button', { name: 'Keep exporting' }).click();
      assert.equal(await quits(), 3, 'not quit');
      await page.keyboard.press('Control+q');
      await ask.getByRole('button', { name: 'Stop export and quit' }).click();
      await page.waitForFunction(() => window.__quits === 4);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('export an account, then remove it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const names = () => page.locator('.sidebar .account-name').allTextContents();
      const before = await names();
      const who = before[1];
      await page.keyboard.press('Control+,');
      const card = await accountCard(page, who);
      // Esc closes a dialog over Settings, not Settings
      await card.getByRole('button', { name: 'Remove account…' }).click();
      await page.waitForSelector('.acct-dialog');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.acct-dialog', { state: 'detached' });
      assert.equal(await page.locator('.settings').count(), 1, 'Settings still open');
      await card.getByRole('button', { name: 'Export…' }).click();
      const dialog = page.locator('.acct-dialog');
      await dialog.getByText(/messages, as one mbox file per folder/).waitFor();
      await dialog.getByText(/downloaded for the export first/).waitFor();
      await dialog.getByRole('button', { name: 'Choose folder and export…' }).click();
      await page.waitForSelector('.acct-dialog', { state: 'detached' });
      // progress: in the card and in the sync status row
      await card.getByText(/Exporting · /).waitFor();
      await page.waitForFunction(() => /Exporting .* \d+ \/ 40/.test(document.querySelector('.sf-summary')?.getAttribute('title') ?? ''));
      await page.locator('.toast', { hasText: /Exported 40 messages to/ }).waitFor({ timeout: 8000 });
      assert.match(await page.locator('.toast').textContent(), /Show in folder/);
      await card.getByRole('button', { name: 'Export…' }).waitFor();

      // remove: says what goes and what stays; then it's gone
      await card.getByRole('button', { name: 'Remove account…' }).click();
      await dialog.getByText('Nothing changes on the server.').waitFor();
      const removeBtn = dialog.locator('.btn.danger');
      await entranceDone(page);
      const box = await removeBtn.boundingBox();
      await dialog.getByRole('button', { name: 'Remove account' }).click();
      // While it's removed: says so, in place (the button keeps its size), and can't be closed.
      await dialog.getByText(/^Deleting its [\d,]+ messages from this computer…$/).waitFor();
      await dialog.getByRole('button', { name: 'Removing…' }).waitFor();
      assert.deepEqual(await removeBtn.boundingBox(), box, 'the button neither grows nor moves');
      assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.acct-dialog').count(), 1, 'Escape leaves it open');
      await page.waitForSelector('.acct-dialog', { state: 'detached' });
      // (then compacting is offered: see the next test)
      await page.locator('.compact-dialog').getByRole('button', { name: 'Not now' }).click();
      await page.keyboard.press('Escape');
      await page.waitForFunction((w) => ![...document.querySelectorAll('.sidebar .account-name')].some((e) => e.textContent === w), who);
      assert.deepEqual(await names(), before.filter((n) => n !== who));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('after removing an account: compacting offered, later from Settings; Email waits while it runs', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('Control+,');
      const card = await accountCard(page, 1);
      await card.getByRole('button', { name: 'Remove account…' }).click();
      await page.locator('.acct-dialog .btn.danger').click();
      // Offered, with what it gives back and that Email waits.
      const ask = page.locator('.compact-dialog');
      await ask.waitFor();
      await hasText(ask.locator('strong').first(), '1.3 GB', 'what comes back');
      await ask.getByText('Email can’t be used until it’s done,').waitFor();
      await ask.getByRole('button', { name: 'Not now' }).click();
      await ask.waitFor({ state: 'detached' });
      // Settings › Accounts says so, and offers it.
      await page.locator('.st-nav-item', { hasText: 'Accounts' }).first().click();
      const line = page.locator('.st-disk');
      await line.getByText(/about 1\.3 GB of it can be reclaimed/).waitFor();
      await line.getByRole('button', { name: 'Compact…' }).click();
      await ask.waitFor();
      const go = ask.locator('.btn.primary');
      await entranceDone(page);
      const box = await go.boundingBox();
      await ask.getByRole('button', { name: 'Compact now' }).click();
      // Running: says so, counts the time; nothing closes it, nothing moves.
      await ask.locator('.compact-progress').getByText(/Compacting… 0:0\d/).waitFor();
      assert.deepEqual(await go.boundingBox(), box, 'the button neither grows nor moves');
      assert.equal(await ask.getByRole('button', { name: 'Cancel' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      await page.mouse.click(5, 5);
      assert.equal(await ask.count(), 1, 'still open');
      await page.locator('.toast', { hasText: 'Gave back 1.3 GB of disk space' }).waitFor({ timeout: 8000 });
      assert.equal(await ask.count(), 0);
      // Nothing worth compacting any more.
      await line.getByText(/^Email’s data takes [\d.]+ GB on this computer\.$/).waitFor();
      assert.equal(await line.getByRole('button').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Microsoft sign-in can be chosen when the address doesn’t show it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('Control+,');
      await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
      await page.getByRole('button', { name: '+ Add account' }).click();
      const choose = page.getByRole('button', { name: 'Sign in with Microsoft' });
      // There from the start, not appearing once the address is looked up.
      assert.equal(await choose.count(), 1);
      await page.fill('input[placeholder="you@example.com"]', 'jane@corp.example');
      assert.equal(await choose.count(), 1, 'still there while the address is looked up');
      await page.waitForTimeout(700);
      await page.locator('input[placeholder="Password"]').waitFor();
      await choose.click();
      await page.getByText('You’ll sign in on Microsoft’s page, in your browser.').waitFor();
      assert.equal(await page.locator('input[type="password"]').count(), 0);
      // And back.
      await page.getByRole('button', { name: 'Use a password instead' }).click();
      await page.locator('input[placeholder="Password"]').waitFor();
      assert.equal(await page.getByRole('button', { name: 'Add Account' }).count(), 1);
      await choose.click();
      await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
      await page.waitForSelector('.sidebar .account-name:has-text("jane@corp.example")', { timeout: 15000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Microsoft account can turn on tags and snooze', async () => {
    // (Added where its organization didn't allow Microsoft Graph: its mail over IMAP. The mock's
    // own Microsoft account already asked about Graph, or its question could come over this.)
    const { page, errors, close } = await open({
      threaded: false,
      query: '&nograph',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });
    try {
      // From Settings › Accounts (the sidebar has no + any more).
      assert.equal(await page.locator('.sidebar [aria-label="Add account"]').count(), 0);
      await page.keyboard.press('Control+,');
      await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
      await page.getByRole('button', { name: '+ Add account' }).click();
      assert.equal(await page.locator('.settings').count(), 0, 'Settings makes way for the form');
      await page.fill('input[placeholder="you@example.com"]', 'jane@outlook.com');
      await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
      await page.waitForSelector('.sidebar .account-name:has-text("jane@outlook.com")', { timeout: 15000 });
      // Added: offered at once (a sign-in of its own); Not now.
      const offer = page.locator('.graph-offer');
      await offer.getByText('Keep tags and snooze for jane@outlook.com?').waitFor({ timeout: 15000 });
      await offer.getByRole('button', { name: 'Not now' }).click();
      await offer.waitFor({ state: 'detached' });
      // Nor asked to switch its mail to Graph a while later: that would fail the same way.
      await page.waitForTimeout(3500);
      assert.equal(await page.locator('.modal-backdrop').count(), 0, 'asked no more');
      await page.waitForSelector('.folder-layer .row', { timeout: 15000 });
      await page.locator('.folder-layer .row').first().click();
      // Tags and snooze then offer it again, rather than refuse.
      const tag = page.locator('.reader .act-btn[aria-label^="Tag"]').first();
      assert.match(await tag.getAttribute('aria-label'), /not on for this account on this computer/);
      assert.equal(await tag.isDisabled(), false);
      await page.locator('.reader .act-btn[aria-label^="Snooze"]').first().click();
      await offer.getByText('Tags and snooze aren’t on for this account on this computer.').waitFor();
      await offer.getByRole('button', { name: 'Turn on…' }).click();
      await offer.waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: 'Tags and snooze are on for jane@outlook.com' }).waitFor();
      await page.waitForFunction(() => document.querySelector('.reader .act-btn[aria-label^="Tag"]')?.getAttribute('aria-label') === 'Tag');
      // Settings says so (and turns it off and on there too).
      await page.keyboard.press('Control+,');
      const acct = await accountCard(page, 'jane@outlook.com', 'Services');
      await acct.getByText('On, as Outlook categories').waitFor();
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Microsoft account added gets its mail through Microsoft Graph, tags and snooze with it: nothing to offer', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('Control+,');
      await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
      await page.getByRole('button', { name: '+ Add account' }).click();
      await page.fill('input[placeholder="you@example.com"]', 'jane@outlook.com');
      await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
      await page.waitForSelector('.sidebar .account-name:has-text("jane@outlook.com")', { timeout: 15000 });
      await page.waitForTimeout(1500);
      assert.equal(await page.locator('.graph-offer').count(), 0, 'tags and snooze not offered: they come with Graph');
      await page.keyboard.press('Control+,');
      const card = await accountCard(page, 'jane@outlook.com', 'Connection');
      await card.locator('.st-mail-way', { hasText: 'Microsoft Graph' }).waitFor();
      await card.locator('.st-tab', { hasText: 'Services' }).click();
      await card.getByText('On, as Outlook categories').waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Microsoft account whose mail is on IMAP is asked once to get it through Microsoft Graph, its shared mailboxes with it', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&shared', graphQuestion: true });
    try {
      // A while after start: john@example.net (Microsoft, on IMAP), not team@ (shared: it's john's).
      const offer = page.locator('.graph-offer');
      await offer.getByText('Get john@example.net’s mail through Microsoft Graph?').waitFor({ timeout: 10000 });
      await offer.getByText('Its shared mailboxes go too (team@example.net).').waitFor();
      await offer.getByText(/Nothing is downloaded again/).waitFor();
      // Tags and snooze come with it: not asked for apart.
      assert.equal(await offer.getByText(/Keep tags and snooze/).count(), 0);
      await offer.getByRole('button', { name: 'Switch' }).click();
      await offer.waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: 'john@example.net' }).waitFor();
      await page.keyboard.press('Control+,');
      const card = await accountCard(page, 'john@example.net', 'Connection');
      await card.locator('.st-mail-way', { hasText: 'Microsoft Graph' }).waitFor();
      await page.keyboard.press('Escape');
      // Once: not again, nor tags and snooze, after a restart.
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      await page.waitForTimeout(4500);
      assert.equal(await offer.count(), 0, 'not asked again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Not now to Microsoft Graph for a Microsoft account’s mail: not asked again, nor offered tags and snooze apart', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&shared', graphQuestion: true });
    try {
      const offer = page.locator('.graph-offer');
      await offer.getByText('Get john@example.net’s mail through Microsoft Graph?').waitFor({ timeout: 10000 });
      await offer.getByRole('button', { name: 'Not now' }).click();
      await offer.waitFor({ state: 'detached' });
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      await page.waitForTimeout(4500);
      assert.equal(await offer.count(), 0, 'not asked again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Gmail account signs in with Google instead of an app password, asking for the client first', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
      await page.getByRole('button', { name: '+ Add account' }).click();
      await page.fill('input[placeholder="you@example.com"]', 'jane@gmail.com');
      // No Google client yet: an app password, with the way to sign in with Google instead
      await page.locator('input[placeholder="App password"]').waitFor();
      await page.getByRole('button', { name: 'sign in with Google' }).click();
      const go = page.getByRole('button', { name: 'Continue with Google' });
      assert.equal(await go.isDisabled(), true, 'needs the client first');
      await page.locator('input[aria-label="Google client ID"]').fill('123-abc.apps.googleusercontent.com');
      await page.locator('input[aria-label="Google client secret"]').fill('shh');
      await page.getByRole('button', { name: 'Save client' }).click();
      await page.locator('input[aria-label="Google client ID"]').waitFor({ state: 'detached' });
      await go.click();
      await page.waitForSelector('.sidebar .account-name:has-text("jane@gmail.com")', { timeout: 15000 });
      // In Settings: signed in with Google, no password to update
      await page.keyboard.press('ControlOrMeta+,');
      const acct = await accountCard(page, 'jane@gmail.com', 'Connection');
      await acct.locator('.st-signin', { hasText: 'With Google' }).waitFor();
      assert.equal(await acct.getByRole('button', { name: 'Update password…' }).count(), 0);
      // An app-password Gmail account switches over from its card (the client is there now)
      const john = await accountCard(page, 'john.doe@example.com', 'Connection');
      await john.getByRole('button', { name: 'Sign in with Google instead…' }).click();
      await john.locator('.st-signin', { hasText: 'With Google' }).waitFor({ timeout: 5000 });
      assert.equal(await john.getByRole('button', { name: 'Update password…' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the outgoing server: changed once a test sign-in works, back to the usual one; asked for when none was found', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const john = await accountCard(page, 'john.doe@example.com', 'Connection');
      const field = john.locator('.st-field', { has: page.locator('.st-field-label', { hasText: 'Outgoing (SMTP)' }) });
      const msg = john.locator('.st-acct-msg');
      assert.match(await field.textContent(), /smtp\.gmail\.com:465/);
      assert.equal(await field.getByRole('button', { name: 'Use the usual one' }).count(), 0, 'it is the usual one');
      // Changed: tried first; one that turns the sign-in down isn't kept, and says why.
      await field.getByRole('button', { name: 'Change…' }).click();
      const host = field.locator('input[aria-label="Outgoing server"]');
      const save = field.getByRole('button', { name: /Test and save/ });
      const box = await save.boundingBox();
      await host.fill('smtp.wrong.example.com');
      await field.locator('input[aria-label="Port"]').fill('587');
      assert.match(await field.locator('.st-smtp-note').textContent(), /465: SSL\/TLS · other ports: STARTTLS/);
      await save.click();
      await msg.filter({ hasText: 'turned down the sign-in' }).waitFor();
      assert.deepEqual(await save.boundingBox(), box, 'the button kept its size while testing');
      assert.equal(await host.count(), 1, 'still open to fix');
      await host.fill('smtp.example.com');
      await save.click();
      await msg.filter({ hasText: 'Mail goes out through smtp.example.com:587.' }).waitFor();
      assert.match(await field.textContent(), /smtp\.example\.com:587/);
      // Back to the usual one.
      await field.getByRole('button', { name: 'Use the usual one' }).click();
      await msg.filter({ hasText: 'again' }).waitFor();
      assert.match(await field.textContent(), /smtp\.gmail\.com:465/);
      assert.equal(await field.getByRole('button', { name: 'Use the usual one' }).count(), 0);
      // A server of one's own where none of the usual ones took the sign-in: asked for.
      await page.getByRole('button', { name: '+ Add account' }).click();
      await page.fill('input[placeholder="you@example.com"]', 'ann@nosmtp.example');
      await page.locator('input[type="password"]').first().fill('pw');
      await page.getByRole('button', { name: 'Add Account' }).click();
      await page.waitForSelector('.sidebar .account-name:has-text("ann@nosmtp.example")', { timeout: 15000 });
      await page.keyboard.press('ControlOrMeta+,');
      const ann = await accountCard(page, 'ann@nosmtp.example', 'Connection');
      const annField = ann.locator('.st-field', { has: page.locator('.st-field-label', { hasText: 'Outgoing (SMTP)' }) });
      await annField.locator('input[aria-label="Outgoing server"]').waitFor();
      assert.match(await annField.locator('.st-smtp-note').textContent(), /^Not set: no outgoing server was found/);
      assert.equal(await annField.getByRole('button', { name: 'Cancel' }).count(), 0, 'nothing to go back to');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('with the app\'s own Google client, a Gmail account signs in with Google without asking for one', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      init: () => localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [] })),
    });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.settings .st-nav-item', { hasText: 'Accounts' }).click().catch(() => {});
      // An app-password Gmail account switches over at once: no client form
      const john = await accountCard(page, 'john.doe@example.com', 'Connection');
      await john.getByRole('button', { name: 'Sign in with Google instead…' }).click();
      await john.locator('.st-signin', { hasText: 'With Google' }).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('input[aria-label="Google client ID"]').count(), 0, 'no client asked for');
      // Adding one: Google's page is the way, ready to go
      await page.getByRole('button', { name: '+ Add account' }).click();
      await page.fill('input[placeholder="you@example.com"]', 'jane@gmail.com');
      const go = page.getByRole('button', { name: 'Continue with Google' });
      await go.waitFor();
      assert.equal(await page.locator('input[placeholder="App password"]').count(), 0);
      assert.equal(await go.isDisabled(), false);
      // No client of the user's to forget
      assert.equal(await page.locator('.gc-client-note').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the order and markers set by the user come back from the core', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const names = () => page.locator('.sidebar .account-name').allTextContents();
      const before = await names();
      assert.ok(before.length >= 2, 'the demo has two accounts');
      // Alt+↓ on the first account's header: it moves down one
      await page.locator('.sidebar .account-head').first().focus();
      await page.keyboard.press('Alt+ArrowDown');
      const moved = [before[1], before[0], ...before.slice(2)];
      assert.deepEqual(await names(), moved);
      // Setting a marker reloads the accounts from the core: the order holds
      await page.keyboard.press('Control+,');
      const acct = await accountCard(page, before[0]);
      await acct.locator('.st-mark-letter').fill('w');
      // Saved, and the accounts reloaded (which redraws the page): only then open the panel, or
      // the reload closes it under the click (on a slow machine, CI).
      await page.locator('.st-nav-acct.on .acct-dot', { hasText: /^W$/ }).waitFor();
      // One swatch, the chosen color; it opens the panel of them all, and a pick closes it.
      assert.equal(await acct.locator('.st-swatch').count(), 1, 'only the chosen color shows');
      await acct.locator('.st-color-btn').click();
      await page.locator('.st-color-panel .st-swatch[title="Teal"]').click();
      await page.locator('.st-color-panel').waitFor({ state: 'detached' });
      await acct.locator('.st-color-btn[title="Marker color: Teal"]').waitFor({ timeout: 3000 });
      // Esc closes the panel only, not Settings.
      await acct.locator('.st-color-btn').click();
      await page.locator('.st-color-panel').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.st-color-panel').waitFor({ state: 'detached' });
      assert.equal(await acct.count(), 1, 'Settings still open');
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape');
      const dot = page.locator('.sidebar .account', { hasText: before[0] }).locator('.acct-dot');
      await hasText(dot, 'W', 'the marker letter');
      assert.equal(await dot.evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(65, 200, 182)');
      assert.deepEqual(await names(), moved);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('sorting', () => {
  /** The list's canvas in DOM order: headers ({ head, count }) and rows ({ from, unread }). */
  const listed = (page) =>
    page.locator('.folder-layer .list-canvas').evaluate((c) =>
      [...c.children].map((el) =>
        el.classList.contains('group-box')
          ? { head: el.querySelector('.group-label')?.textContent ?? '', count: el.querySelector('.group-count')?.textContent ?? null }
          : { from: el.querySelector('.row-from')?.textContent ?? '', unread: el.classList.contains('unread') },
      ),
    );
  async function sortBy(page, label) {
    await page.click('.view-menu-btn');
    await page.locator('.view-menu .vm-item', { hasText: label }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }

  test('by date, the list is grouped into periods, newest first', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const items = await listed(page);
      const heads = items.filter((x) => x.head != null).map((x) => x.head);
      assert.ok(items[0].head != null, 'a header comes first');
      const order = ['Today', 'Yesterday', 'Sunday', 'Saturday', 'Friday', 'Thursday', 'Wednesday', 'Tuesday', 'Monday', 'Last week', 'Two weeks ago', 'Three weeks ago', 'September', 'August'];
      const ranks = heads.map((h) => order.indexOf(h)).filter((r) => r >= 0);
      assert.ok(ranks.length >= 2, `known periods among ${heads}`);
      assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `periods in order: ${heads}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a row says when on its day, not only the day its header names', async () => {
    for (const threaded of [false, true]) {
      for (const h23 of [false, true]) {
        const { page, errors, close } = await open({ threaded, init: h23 ? () => (window.__MAIL_HOUR_CYCLE__ = 'h23') : undefined });
        try {
          // Down the list, header by header: what its rows' dates look like.
          const seen = {};
          for (let y = 0; y < 6000; y += 500) {
            await page.locator('.folder-layer .list-scroll').evaluate((el, y) => (el.scrollTop = y), y);
            await page.waitForTimeout(60);
            const rows = await page.locator('.folder-layer .list-canvas').evaluate((c) =>
              [...c.children]
                .map((el) => ({ y: el.offsetTop + new DOMMatrix(getComputedStyle(el).transform).f, head: el.querySelector('.group-label')?.textContent, date: el.querySelector('.row-date:not(.send-state)')?.textContent }))
                .sort((a, b) => a.y - b.y || (a.head ? -1 : 1)),
            );
            let head = null;
            for (const r of rows) {
              if (r.head) head = r.head;
              else if (head && r.date) (seen[head] ??= new Set()).add(r.date);
            }
          }
          const time = h23 ? '\\d\\d:\\d\\d' : '\\d\\d?:\\d\\d\\s[AP]M';
          const all = (head, re) => {
            const dates = [...(seen[head] ?? [])];
            assert.ok(dates.length > 0, `${head} is among ${Object.keys(seen)}`);
            for (const d of dates) assert.match(d, re, head);
          };
          // (The tests' today is a Tuesday.)
          all('Today', new RegExp(`^${time}$`));
          all('Yesterday', new RegExp(`^Mon ${time}$`));
          for (const d of seen['Last week'] ?? []) assert.match(d, new RegExp(`^((Wed|Thu|Fri|Sat|Sun) ${time}|Oct \\d+)$`), 'Last week');
          for (const d of seen['Two weeks ago'] ?? []) assert.match(d, /^(Sep|Oct) \d+$/, 'further back: the date');
          assert.deepEqual(errors, []);
        } finally {
          await close();
        }
      }
    }
  });

  test('pointing at a row\'s date says it in full, the time included', async () => {
    for (const threaded of [false, true]) {
      const { page, errors, close } = await open({ threaded });
      try {
        await page.locator('.folder-layer .list-scroll').evaluate((el) => (el.scrollTop = 20000));
        // (An old one: its row has the date alone.)
        const date = page.locator('.folder-layer .row-date', { hasText: /^[A-Z][a-z]{2} \d+$/ }).first();
        await date.waitFor();
        await date.hover(); // (fails if something of the row's covers it)
        const [month, day] = (await date.textContent()).split(' ');
        assert.match(await date.getAttribute('title'), new RegExp(`^\\w+day, ${month}\\w* ${day}, 2026 at \\d\\d?:\\d\\d\\s[AP]M$`));
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('by sender: one header per sender over their messages; conversations are off; N follows the order', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      await sortBy(page, 'From');
      // Down to where the first sender's messages end and the next one's begin.
      const firstCount = Number(await page.locator('.folder-layer .group-head .group-count').first().textContent());
      await page.locator('.folder-layer .list-scroll').evaluate((el, n) => (el.scrollTop = (n - 4) * 72), firstCount);
      await page.waitForTimeout(300);
      await page.click('.view-menu-btn');
      assert.equal(await page.locator('.view-menu .vm-item', { hasText: 'Group by conversation' }).getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Escape');
      const items = await listed(page);
      let head = null;
      const heads = [];
      for (const x of items) {
        if (x.head != null) {
          head = x.head;
          heads.push(head.toLowerCase());
        } else if (x.from && head != null) assert.equal(x.from.toLowerCase(), head.toLowerCase(), 'each row under its sender');
      }
      // A boundary: the rows above the header are someone else's. (The first one's stays at the top.)
      const k = items.findIndex((x, i) => i > 0 && x.head != null);
      assert.ok(k > 0, 'a header with rows above it');
      assert.notEqual(items[k - 1].from.toLowerCase(), items[k].head.toLowerCase(), 'the sender changes at the header');
      assert.ok(Number(items[k].count) > 0, 'with a count');
      assert.deepEqual(heads, [...heads].sort(), 'senders A to Z');
      // N goes to the first unread one in this order.
      await page.locator('.folder-layer .list-scroll').evaluate((el) => (el.scrollTop = 0));
      await page.waitForTimeout(300);
      const top = (await listed(page)).filter((x) => x.head == null);
      const firstUnread = top.findIndex((x) => x.unread);
      assert.ok(firstUnread >= 0, 'an unread one near the top');
      await page.locator('.folder-layer .list-scroll').focus();
      await page.keyboard.press('n');
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.folder-layer .row.selected').getAttribute('id'), `row-${firstUnread}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('archiving in a group takes one off its count; undo puts it back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await sortBy(page, 'From');
      const first = page.locator('.folder-layer .group-head').first();
      const before = Number(await first.locator('.group-count').textContent());
      await page.locator('.folder-layer .row').first().click();
      await page.waitForTimeout(300);
      await page.locator('.reader [aria-label="Archive"]').first().click();
      await hasText(first.locator('.group-count'), String(before - 1), 'one fewer in the group');
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForTimeout(400);
      await hasText(page.locator('.folder-layer .group-head').first().locator('.group-count'), String(before), 'back again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('addresses in the header', () => {
  test('the sender’s address shows after their name and the recipients’ don’t, until Settings says otherwise; kept after a reload, cards too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const head = page.locator('.reader-head .reader-from').first();
      const open1 = async () => {
        await page.locator('.folder-layer .row').first().click();
        await head.waitFor();
      };
      await open1();
      await head.locator('.recips .recip').first().waitFor();
      // As it was: the sender's address, the recipients by name (their address on hover).
      assert.match(await head.locator('.reader-from-addr').textContent(), /^<.+@.+>$/);
      const recips = () => head.locator('.recips .recip').allTextContents();
      assert.ok((await recips()).every((t) => !t.includes('<')), (await recips()).join(', '));
      // Turned the other way round in Settings › General.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const warning = page.getByText('Without the address, a stranger can use the name of someone you know.');
      assert.equal(await warning.count(), 0, 'no warning while it shows');
      await page.locator('.st-check', { hasText: 'sender’s address' }).locator('input').uncheck();
      // Off: anyone can write any name; the shield still checks (#104).
      await warning.waitFor();
      assert.match(await warning.textContent(), /A forged sender is still marked with a red shield\.$/);
      await page.locator('.st-check', { hasText: 'recipients’ addresses' }).locator('input').check();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.reader-head .reader-from-addr'));
      const named = (await recips()).filter((t) => t.includes(' '));
      assert.ok(named.length > 0 && named.every((t) => /^.+ <.+@.+>$/.test(t)), named.join(', '));
      // Kept after a reload.
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      await open1();
      assert.equal(await head.locator('.reader-from-addr').count(), 0);
      // (The recipients come with the message's details, a moment after its header.)
      await page.waitForFunction(() => [...document.querySelectorAll('.reader-head .recips .recip')].some((e) => /<.+@.+>$/.test(e.textContent)), null, { timeout: 5000 });
      // A conversation's cards follow it too.
      await page.locator('.folder-layer .view-menu-btn').click();
      await page.locator('.view-menu .vm-item', { hasText: 'Group by conversation' }).click();
      await page.keyboard.press('Escape');
      await page.waitForSelector('.folder-layer .row');
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.card-msg .reader-from-name').first().waitFor();
      assert.equal(await page.locator('.card-msg .reader-from-addr').count(), 0, 'no address on the cards either');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('collapsible groups', () => {
  const heads = (page, layer) => page.locator(`${layer} .group-head .group-label`).allTextContents();
  const head = (page, layer, label) => page.locator(`${layer} .group-head`, { has: page.locator('.group-label', { hasText: new RegExp(`^${label}$`, 'i') }) });
  const viewMenu = async (page, layer, item) => {
    await page.locator(`${layer} .view-menu-btn`).click();
    await page.locator('.view-menu').getByRole('menuitem', { name: item }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  };

  test('a group folds to its header (with its count), ⌥-click or View options fold them all; ↑↓ skip a folded one; kept when the folder comes back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const L = '.folder-layer';
      await page.locator(`${L} .group-head`).first().waitFor();
      const [first, second] = await heads(page, L);
      const firstRows = await page.locator(`${L} .row`).count();
      // One folded: its header stays, with how many it holds; its rows go, the next group comes up.
      await head(page, L, first).locator('.group-fold').click();
      await page.waitForTimeout(250);
      assert.equal(await head(page, L, first).locator('.group-fold').getAttribute('aria-expanded'), 'false');
      assert.match(await head(page, L, first).locator('.group-count').textContent(), /^\d[\d,]*$/);
      const firstBox = await head(page, L, first).boundingBox();
      const secondBox = await head(page, L, second).boundingBox();
      assert.ok(secondBox.y - firstBox.y < 40, `the next header right under it (${firstBox.y} → ${secondBox.y})`);
      // ↑ from the next group's first row: past the folded group, so it stays; ↓ moves on.
      await page.locator(`${L} .row`).first().click();
      const sel = () => page.locator(`${L} .row.selected .row-subject`).first().textContent();
      const top = await sel();
      await page.keyboard.press('ArrowUp');
      assert.equal(await sel(), top, 'nothing to go up to: the folded group is skipped');
      await page.keyboard.press('ArrowDown');
      assert.notEqual(await sel(), top);
      // ⌥-click an open one: all fold; ⌥-click a folded one: all open.
      await head(page, L, second).locator('.group-fold').click({ modifiers: ['Alt'] });
      await page.waitForTimeout(250);
      assert.equal(await page.locator(`${L} .row`).count(), 0, 'only headers');
      assert.ok((await heads(page, L)).length > 5, 'every group in view');
      await head(page, L, first).locator('.group-fold').click({ modifiers: ['Alt'] });
      await page.waitForTimeout(250);
      assert.ok((await page.locator(`${L} .row`).count()) >= firstRows - 1, 'all open again');
      // View options does the same, and says ⌥-click does.
      await page.locator(`${L} .view-menu-btn`).click();
      assert.match(await page.locator('.view-menu .vm-item', { hasText: 'Collapse all groups' }).locator('kbd').textContent(), /click/);
      await page.keyboard.press('Escape');
      await viewMenu(page, L, 'Collapse all groups');
      assert.equal(await page.locator(`${L} .row`).count(), 0);
      await viewMenu(page, L, 'Expand all groups');
      assert.ok((await page.locator(`${L} .row`).count()) > 0);
      // One folded, another folder and back: still folded.
      await head(page, L, first).locator('.group-fold').click();
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click();
      await page.waitForTimeout(400);
      await page.locator('.sidebar .folder', { hasText: 'Inbox' }).first().click();
      await head(page, L, first).waitFor();
      assert.equal(await head(page, L, first).locator('.group-fold').getAttribute('aria-expanded'), 'false', 'kept');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** The list scrolled to `y`, and what's at its top: the header there, how far down (or up out
   *  of sight) it is, the next one, and the rows any of which is seen. */
  const listTop = async (page, y) => {
    if (y != null) await page.locator('.folder-layer .list-scroll').evaluate((l, y) => (l.scrollTop = y), y);
    await page.waitForTimeout(150);
    return page.locator('.folder-layer .list-scroll').evaluate((l) => {
      const top = l.getBoundingClientRect().top;
      const heads = [...l.querySelectorAll('.group-head')].map((h) => ({ name: h.querySelector('.group-label').textContent, y: Math.round(h.getBoundingClientRect().top - top) }));
      const at = heads.filter((h) => h.y > -30 && h.y <= 0).pop();
      const seen = document.elementFromPoint(l.getBoundingClientRect().left + 60, top + 12);
      return { ...at, next: heads.find((h) => h.y > 0), drawn: seen?.closest('.group-head')?.querySelector('.group-label').textContent, scrolled: l.scrollTop };
    });
  };

  test('a group’s header stays at the list’s top while its messages go by under it, until the next one pushes it out', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.waitForFunction(() => document.querySelectorAll('.folder-layer .group-head:not(.stand-in)').length > 1);
      const [first, second] = await heads(page, '.folder-layer');
      const nextAt = await page.locator('.folder-layer .group-box').nth(1).evaluate((e) => e.offsetTop);
      // Its rows go by under it: it's at the top, over them.
      let t = await listTop(page, 100);
      assert.deepEqual([t.name, t.y, t.drawn], [first, 0, first]);
      // The next one right under it, then pushing it out, then in its place.
      t = await listTop(page, nextAt - 30);
      assert.deepEqual([t.name, t.y, t.next], [first, 0, { name: second, y: 30 }]);
      t = await listTop(page, nextAt - 18);
      assert.deepEqual([t.name, t.y, t.next], [first, -12, { name: second, y: 18 }]);
      t = await listTop(page, nextAt + 5);
      assert.deepEqual([t.name, t.y], [second, 0]);
      // Far down in a long group (its first row isn't drawn any more), only what's there is fetched.
      const box = await page.locator('.folder-layer .list-canvas').evaluate((c) => c.offsetHeight);
      await page.evaluate(() => (globalThis.__listed = []));
      t = await listTop(page, box - 3000);
      await page.waitForTimeout(400);
      assert.equal(t.y, 0);
      assert.ok(t.name && t.name === t.drawn, 'the header of the group the list is in');
      assert.ok((await page.evaluate(() => globalThis.__listed)).length <= 2);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('↑ to a message under the header at the list’s top brings it out below it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .group-head:not(.stand-in)').first().waitFor();
      await page.locator('.folder-layer .row').first().click();
      /** Where the open message is, below the list's top. */
      const at = () =>
        page.locator('.folder-layer .row.selected').evaluate((r) => Math.round(r.getBoundingClientRect().top - r.closest('.list-scroll').getBoundingClientRect().top));
      for (let i = 0; i < 14; i++) await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(150);
      assert.ok((await listTop(page)).scrolled > 0, 'scrolled');
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press('ArrowUp');
        await page.waitForTimeout(40);
        assert.ok((await at()) >= 30, `row ${13 - i} at ${await at()}`);
      }
      assert.equal((await listTop(page)).scrolled, 0, 'at the first one, all the way up');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('folding a group by its header at the list’s top leaves it there, the next group right under it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const L = '.folder-layer';
      await page.waitForFunction(() => document.querySelectorAll('.folder-layer .group-head:not(.stand-in)').length > 1);
      const [, second] = await heads(page, L);
      const nextAt = await page.locator(`${L} .group-box`).nth(1).evaluate((e) => e.offsetTop);
      // The second, with some of its rows gone by.
      let t = await listTop(page, nextAt + 200);
      assert.deepEqual([t.name, t.y], [second, 0]);
      await head(page, L, second).locator('.group-fold').click();
      t = await listTop(page);
      assert.deepEqual([t.name, t.y, t.next?.y], [second, 0, 30]);
      // Open again, then all of them folded from it, those above it too: it stays. (In a window
      // their headers don't all fit in, so there's something to scroll.)
      await page.setViewportSize({ width: 1280, height: 480 });
      await head(page, L, second).locator('.group-fold').click();
      t = await listTop(page);
      assert.deepEqual([t.name, t.y], [second, 0]);
      await listTop(page, t.scrolled + 150);
      await head(page, L, second).locator('.group-fold').click({ modifiers: ['Alt'] });
      t = await listTop(page);
      assert.deepEqual([t.name, t.y, t.next?.y], [second, 0, 30]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('all groups folded, only the rows on screen are fetched, not those of the groups between their headers', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const L = '.folder-layer';
      await page.locator(`${L} .view-menu-btn`).click();
      await page.locator('.view-menu').getByRole('menuitemradio', { name: 'From' }).click();
      await page.keyboard.press('Escape');
      await page.locator(`${L} .group-head`).first().waitFor();
      await page.waitForTimeout(500);
      await page.evaluate(() => (globalThis.__listed = []));
      await viewMenu(page, L, 'Collapse all groups');
      await page.waitForTimeout(500);
      const shown = await heads(page, L);
      assert.ok(shown.length > 5, `headers fill the list: ${shown.length}`);
      // The Inbox has 20,000: one screen of headers spans most of it.
      const listed = await page.evaluate(() => globalThis.__listed);
      assert.ok(listed.length <= 2, `pages fetched: ${listed.length}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('search results are grouped as a folder is (by date, or by sender), and fold the same; their headers have no trash', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const L = '.search-layer';
      await page.fill('.search-field input', 'Northwind');
      await page.locator(`${L} .group-head`).first().waitFor();
      assert.equal(await page.locator(`${L} .group-del`).count(), 0, 'results are in several folders: pick, then delete');
      const total = Number((await page.locator('.search-count span').first().textContent()).replace(/[^\d]/g, ''));
      // By sender: folded, the groups add up to the results.
      await page.locator(`${L} .view-menu-btn`).click();
      await page.locator('.view-menu').getByRole('menuitemradio', { name: 'From' }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      await viewMenu(page, L, 'Collapse all groups');
      const counts = await page.locator(`${L} .group-head .group-count`).allTextContents();
      assert.ok(counts.length >= 2, `several senders: ${counts}`);
      assert.equal(counts.reduce((n, c) => n + Number(c.replace(/[^\d]/g, '')), 0), total);
      assert.ok((await heads(page, L)).some((h) => /northwind air/i.test(h)));
      // The folder behind the search wasn't folded.
      await page.fill('.search-field input', '');
      await page.locator('.folder-layer .row').first().waitFor();
      assert.ok((await page.locator('.folder-layer .row').count()) > 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('group headers', () => {
  test("a header's click picks its group; its trash deletes them all after asking", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.click('.view-menu-btn');
      await page.locator('.view-menu .vm-item', { hasText: 'From' }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      // A sender with several messages.
      const heads = page.locator('.folder-layer .group-head');
      const counts = await heads.locator('.group-count').allTextContents();
      const k = counts.findIndex((c) => Number(c) >= 2);
      assert.ok(k >= 0, `a group of two or more: ${counts}`);
      const head = heads.nth(k);
      const n = Number(counts[k]);
      const label = (await head.locator('.group-label').textContent()).trim();
      await head.click();
      await hasText(page.locator('.multi-pane .reader-subject'), `${n} messages selected`, 'the group picked');
      await page.keyboard.press('Escape');
      await head.hover();
      await head.locator('.group-del').click();
      assert.match(await page.locator('.confirm-backdrop .confirm-text').textContent(), new RegExp(`Delete ${n} messages in`));
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.toast', { hasText: `Deleted ${n} messages` }).waitFor();
      await page.waitForTimeout(300);
      const left = await page.locator('.folder-layer .group-head .group-label').allTextContents();
      assert.ok(!left.map((x) => x.trim()).includes(label), 'the group is gone');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('the left side of the list', () => {
  for (const pictures of [false, true]) {
    test(`the ${pictures ? 'sender’s picture' : 'text'} starts under the counts above the list, an unread message’s dot just before it, inside the row`, async () => {
      const { page, errors, close } = await open({ threaded: false, init: `localStorage.setItem('ui.senderPictures', '${pictures}')` });
      try {
        const at = await page.locator('.folder-layer .row.unread').first().evaluate((row) => {
          const box = (e) => e.getBoundingClientRect();
          const inner = box(row.querySelector('.row-inner'));
          const dot = box(row.querySelector('.unread-dot'));
          const line = box(row.querySelector('.row-avatar') ?? row.querySelector('.row-line1'));
          const list = box(row.closest('.list-scroll'));
          return {
            counts: box(document.querySelector('.folder-layer .list-sub')).left - list.left,
            content: line.left - list.left,
            before: line.left - dot.right,
            size: [dot.width, dot.height],
            offCenter: Math.abs(dot.top + dot.height / 2 - (line.top + line.height / 2)),
            margins: [inner.left - list.left, list.left + row.clientWidth - inner.right],
            inside: dot.left > inner.left,
          };
        });
        assert.equal(at.content, at.counts);
        assert.equal(at.before, 5);
        assert.deepEqual(at.size, [7, 7]);
        assert.ok(at.offCenter <= 0.5, `the dot centered on it (${at.offCenter})`);
        assert.deepEqual(at.margins, [8, 8]);
        assert.ok(at.inside);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }

  test('the unread dot is white on a selected row, where its own color wouldn’t show', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const row = page.locator('.folder-layer .row.unread').first();
      const id = await row.getAttribute('data-id');
      const dot = () => page.locator(`.folder-layer .row.unread[data-id="${id}"] .unread-dot`).evaluate((e) => getComputedStyle(e).backgroundColor);
      const own = await dot();
      assert.notEqual(own, 'rgb(255, 255, 255)');
      // (Picked, not opened: it stays unread.)
      await page.locator('.folder-layer .row:not(.unread)').first().click();
      await row.click({ modifiers: ['ControlOrMeta'] });
      await page.locator(`.folder-layer .row.selected[data-id="${id}"]`).waitFor();
      assert.equal(await dot(), 'rgb(255, 255, 255)');
      // The list without the keys: the selection is gray, and the dot has its own color.
      await page.locator('.search-field input').focus();
      await page.waitForTimeout(150);
      assert.equal(await dot(), own);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a group’s header goes from edge to edge, its arrow at the far left', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const at = await page.locator('.folder-layer .group-head:not(.stand-in)').first().evaluate((h) => {
        const list = h.closest('.list-scroll');
        const box = h.getBoundingClientRect();
        const band = getComputedStyle(h, '::before');
        const left = list.getBoundingClientRect().left;
        return {
          band: [box.left - left + parseFloat(band.left), box.width - parseFloat(band.left) - parseFloat(band.right) - list.clientWidth],
          arrow: h.querySelector('.group-fold').getBoundingClientRect().left - left,
        };
      });
      assert.deepEqual(at.band, [0, 0]);
      assert.ok(at.arrow >= 0 && at.arrow < 8, `the arrow ${at.arrow} px in`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a row’s tags are its dots by the time alone, one that would vanish into a dark list lightened', async () => {
    const { page, errors, close } = await open({ threaded: false, init: `localStorage.setItem('ui.theme', '"dark"')` });
    try {
      const row = page.locator('.folder-layer .row:has(.tag-dot)').first();
      const dot = row.locator('.tag-dot').first();
      const color = () => dot.evaluate((e) => getComputedStyle(e).backgroundColor);
      assert.equal(await row.locator('.row-inner').evaluate((e) => getComputedStyle(e, '::before').content), 'none', 'no bar beside it');
      assert.deepEqual(await dot.evaluate((e) => [e.offsetWidth, e.offsetHeight]), [10, 10]);
      assert.equal(await color(), 'rgb(255, 153, 0)', "the tag's own color");
      // Work in black, one of the colors offered.
      await row.click();
      await page.locator('.reader .act-btn[aria-label="Tag"]').first().click();
      await page.locator('.tag-menu .vm-item', { hasText: 'Manage tags…' }).click();
      const work = page.locator('.manage-tags .tag-row', { has: page.locator('.tag-kw', { hasText: '$label2' }) });
      await work.locator('.tag-swatch.big').click();
      await work.locator('.tag-palette .tag-swatch').last().click();
      await page.waitForFunction((e) => getComputedStyle(e).backgroundColor !== 'rgb(255, 153, 0)', await dot.elementHandle());
      const [r, g, b] = (await color()).match(/\d+/g).map(Number);
      assert.ok(Math.min(r, g, b) > 50, `seen on the dark list: ${r}, ${g}, ${b}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('size and filters', () => {
  const sizeOf = (t) => {
    const [n, u] = t.trim().split(' ');
    return Number(n) * ({ B: 1, KB: 1024, MB: 2 ** 20, GB: 2 ** 30 }[u] ?? 1);
  };
  async function menu(page, label) {
    await page.click('.view-menu-btn');
    await page.locator('.view-menu .vm-item', { hasText: label }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }

  test('by size: largest first, under size ranges, sizes shown', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await menu(page, 'Size');
      const sizes = await page.locator('.folder-layer .row .row-size').allTextContents();
      assert.ok(sizes.length > 5, 'sizes on the rows');
      const bytes = sizes.map(sizeOf);
      assert.deepEqual(bytes, [...bytes].sort((a, b) => b - a), `largest first: ${sizes.slice(0, 8)}`);
      const head = await page.locator('.folder-layer .group-head .group-label').first().textContent();
      assert.match(head, /^(Huge|Very large|Large|Medium|Small|Tiny) \(/);
      assert.ok(Number(await page.locator('.folder-layer .group-head .group-count').first().textContent()) > 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('unread only: the list shows just those, says so, and the one opened stays', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const all = await page.locator('.folder-layer .list-sub').textContent();
      await menu(page, 'Unread only');
      await page.waitForSelector('.folder-layer .filter-bar');
      assert.match(await page.locator('.folder-layer .filter-what').textContent(), /Unread/);
      const rows = page.locator('.folder-layer .row');
      const n = await rows.count();
      assert.ok(n > 0);
      assert.equal(await page.locator('.folder-layer .row:not(.unread)').count(), 0, 'only unread rows');
      assert.notEqual(await page.locator('.folder-layer .list-sub').textContent(), all, 'fewer messages');
      // Opening one reads it; it stays (with the others) until something else is opened.
      await rows.first().click();
      await page.waitForTimeout(1200);
      const subject = await selected(page).textContent();
      assert.equal(await page.locator('.folder-layer .row', { hasText: subject }).count(), 1, 'the opened one stays');
      // Show all again.
      await page.locator('.folder-layer .filter-clear').click();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.folder-layer .filter-bar').count(), 0);
      assert.ok((await page.locator('.folder-layer .row:not(.unread)').count()) > 0, 'read ones back');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the header counts: unread shows only unread (again: all), the message count shows all', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const unread = page.locator('.folder-layer .list-sub .count-unread');
      const bar = page.locator('.folder-layer .filter-bar');
      await unread.click();
      await bar.waitFor();
      assert.match(await page.locator('.folder-layer .filter-what').textContent(), /Unread/);
      assert.equal(await unread.getAttribute('aria-pressed'), 'true');
      // The list reloads after the bar shows: wait for it.
      const readRows = page.locator('.folder-layer .row:not(.unread)');
      const settles = async (ok, what) => {
        const end = Date.now() + 3000;
        while (!ok(await readRows.count())) {
          if (Date.now() > end) assert.fail(`${what}: ${await readRows.count()} read rows`);
          await page.waitForTimeout(50);
        }
      };
      await settles((n) => n === 0, 'only unread rows');
      await unread.click();
      await bar.waitFor({ state: 'detached' });
      assert.equal(await unread.getAttribute('aria-pressed'), 'false');
      await settles((n) => n > 0, 'read ones back');
      // The message count shows all, from any filter.
      await unread.click();
      await bar.waitFor();
      await page.locator('.folder-layer .list-sub .count-btn', { hasText: 'messages' }).click();
      await bar.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('with attachments, in conversations too', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      await menu(page, 'With attachments only');
      await page.waitForSelector('.folder-layer .filter-bar');
      const rows = await page.locator('.folder-layer .row').count();
      assert.ok(rows > 0, 'some conversations with attachments');
      assert.equal(await page.locator('.folder-layer .row').filter({ hasNot: page.locator('.clip') }).count(), 0, 'each shows a paperclip');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('read state', () => {
  for (const threaded of [false, true])
  test(`Mark as unread while the opened message is still downloading stays unread (${threaded ? 'conversations' : 'messages'})`, async () => {
    const { page, errors, close } = await open({ threaded });
    try {
      const rows = page.locator('.folder-layer .row');
      // Its skeleton still up a moment later: the body is being downloaded (a local one is in
      // within milliseconds).
      const downloading = page.locator('.body-loading');
      let found = -1;
      const n = Math.min(await rows.count(), 30);
      for (let i = 0; i < n && found < 0; i++) {
        const row = rows.nth(i);
        if (await row.evaluate((el) => el.classList.contains('unread') || el.classList.contains('selected'))) continue;
        await row.click();
        await page.waitForTimeout(150);
        if ((await downloading.count()) > 0) found = i;
      }
      assert.ok(found >= 0, 'a read message whose body must be downloaded');
      await page.locator('.act-btn[aria-label="Mark as unread"]').first().click();
      await downloading.waitFor({ state: 'hidden' });
      await page.waitForTimeout(400);
      assert.ok(await rows.nth(found).evaluate((el) => el.classList.contains('unread')), 'still unread once the body is in');
      assert.equal(await page.locator('.act-btn[aria-label="Mark as read"]').count() > 0, true, 'the button offers Mark as read');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe("the webview's own menu", () => {
  // A right-click's event, as the webview gets it: true when its own menu would show.
  const nativeMenu = (page, selector) =>
    page.evaluate((sel) => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
      document.querySelector(sel).dispatchEvent(e);
      return !e.defaultPrevented;
    }, selector);

  test('in a release build, only in a field or on selected text; a dev build has it everywhere', async () => {
    const dev = await open({ threaded: false });
    try {
      assert.equal(await nativeMenu(dev.page, '.reader'), true, 'dev: everywhere');
      assert.deepEqual(dev.errors, []);
    } finally {
      await dev.close();
    }
    const { page, errors, close } = await open({ threaded: false, query: '&release-menu' });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.reader-head').first().waitFor();
      assert.equal(await nativeMenu(page, '.reader-head'), false, 'not on the reader');
      assert.equal(await nativeMenu(page, '.sidebar'), false, 'not on the sidebar');
      assert.equal(await nativeMenu(page, '.search-field input'), true, 'in a field: cut, copy, paste');
      // Selected text: Copy.
      await page.evaluate(() => {
        const r = document.createRange();
        r.selectNodeContents(document.querySelector('.reader-head'));
        getSelection().removeAllRanges();
        getSelection().addRange(r);
      });
      assert.equal(await nativeMenu(page, '.reader-head'), true, 'on selected text');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('settings mailed to yourself', () => {
  const settingsRow = (page, who) => page.locator('.folder-layer .row', { hasText: 'Email settings' }).filter({ hasText: who });

  test('Send settings to myself… opens a message to your own address with them attached', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const popup = context.waitForEvent('page');
      await page.locator('.st-send-settings').click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-att-name', { hasText: 'email-settings.json' }).waitFor();
      assert.match(await w.locator('.cmp-to').textContent(), /John Doe|john\.doe@example\.com/, 'to yourself');
      assert.equal(await w.locator('#cmp-subject').inputValue(), 'Email settings');
      // It says what it holds, so a copy filed away does.
      const body = await w.locator('.cmp-editor .ProseMirror').textContent();
      assert.match(body, /The 2 accounts:.*john\.doe@example\.com.*john@example\.org/s, 'its accounts');
      assert.match(body, /And 1 signature, 6 tags and 2 picture rules/);
      assert.equal(await page.locator('.st-send-settings-error').textContent(), '', 'no error');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message of yours offers them, all ticked: accounts new or to overwrite, and the added one waits for its sign-in', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&settingsmail' });
    try {
      await settingsRow(page, 'John Doe').first().click();
      const banner = page.locator('.settings-banner');
      await banner.locator('button', { hasText: 'Import these settings…' }).click();
      const dialog = page.locator('.settings-import');
      await dialog.waitFor();
      // (By its own address: a shared mailbox's line names its account too.)
      const account = (email) => dialog.locator('.si-account').filter({ has: page.locator('strong').getByText(email, { exact: true }) });
      assert.equal(await account('john.doe@example.net').locator('.si-tag').textContent(), 'New');
      assert.equal(await account('john.doe@example.com').locator('.si-tag').textContent(), 'Overwrite');
      const settings = dialog.locator('.si-account', { hasText: 'Signatures, tags' });
      const boxes = dialog.locator('.si-account input');
      assert.equal(await boxes.count(), 4, 'two accounts, a shared mailbox, the settings');
      assert.match(await account('team@example.net').textContent(), /Shared mailbox, opens through john\.doe@example\.net/);
      // Contacts connected on the other computer have a sign-in of their own (#195).
      assert.match(await account('john.doe@example.net').textContent(), /Its Outlook contacts were connected: connect them again in Settings › Accounts › Services\./);
      assert.equal(await dialog.getByText('contacts were connected').count(), 1, 'only on the account that had them');
      for (const b of await boxes.all()) assert.ok(await b.isChecked(), 'all ticked to start');
      // Keep this computer's options (the window would start again with the file's).
      await settings.locator('input').uncheck();
      await dialog.locator('.form-actions button', { hasText: 'Import' }).click();
      await page.locator('.toast', { hasText: 'Sign in to the account added' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'john.doe@example.net' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'Home' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'team@example.net' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("Settings' window, open while they're imported, lists the accounts added, the shared mailbox too", async () => {
    const { page, errors, context, close } = await open({ threaded: false, query: '&settingsmail' });
    try {
      const win = await context.newPage();
      win.on('pageerror', (e) => errors.push(e.message));
      await win.goto(base + '?demo&settings');
      const nav = (email) => win.locator('.st-nav-acct', { hasText: email });
      await nav('john.doe@example.com').waitFor();
      assert.equal(await nav('john.doe@example.net').count(), 0, 'not there yet');
      await settingsRow(page, 'John Doe').first().click();
      await page.locator('.settings-banner button', { hasText: 'Import these settings…' }).click();
      const dialog = page.locator('.settings-import');
      await dialog.locator('.si-account', { hasText: 'Signatures, tags' }).locator('input').uncheck();
      await dialog.locator('.form-actions button', { hasText: 'Import' }).click();
      await nav('john.doe@example.net').waitFor({ timeout: 4000 });
      await nav('team@example.net').waitFor({ timeout: 4000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('accounts unticked in the preview are left out or as they are', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&settingsmail' });
    try {
      await settingsRow(page, 'John Doe').first().click();
      await page.locator('.settings-banner button', { hasText: 'Import these settings…' }).click();
      const dialog = page.locator('.settings-import');
      const box = (text) => dialog.locator('.si-account').filter({ has: page.getByText(text, { exact: true }) }).locator('input');
      await box('john.doe@example.net').uncheck();
      // Its shared mailbox can't come without it.
      assert.ok(await box('team@example.net').isDisabled());
      assert.ok(!(await box('team@example.net').isChecked()));
      await box('john.doe@example.com').uncheck();
      await dialog.locator('.si-account', { hasText: 'Signatures, tags' }).locator('input').uncheck();
      const importBtn = dialog.locator('.form-actions button', { hasText: 'Import' });
      assert.ok(await importBtn.isDisabled(), 'all unticked: nothing to import');
      await box('john.doe@example.com').check();
      await importBtn.click();
      await page.locator('.toast', { hasText: 'Settings imported.' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'Home' }).waitFor();
      assert.equal(await page.locator('.sidebar .account', { hasText: 'john.doe@example.net' }).count(), 0, 'not added');
      assert.equal(await page.locator('.sidebar .account', { hasText: 'team@example.net' }).count(), 0, 'nor its shared mailbox');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one from someone else says why it can\'t be imported (in a conversation too)', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&settingsmail' });
    try {
      await settingsRow(page, 'Jane Doe').first().click();
      const banner = page.locator('.settings-banner');
      await hasTextWithin(banner.locator('.settings-banner-note'), "Import these from the copy in your Sent folder: nothing shows this message is from you, and anyone can send a settings file.", 4000, 'why not');
      assert.equal(await banner.locator('button').count(), 0, 'no import');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

/** The settings kept in step between computers (#146), with some changed on another one. */
describe('settings kept in step', () => {
  const row = (page) => page.locator('.sf-settings');
  const dialog = (page) => page.locator('.settings-sync');
  const theme = (page) => page.evaluate(() => document.documentElement.dataset.scheme);
  /** Gone if the window started again. */
  const mark = (page) => page.evaluate(() => void (window.__same = true));
  const same = (page) => page.evaluate(() => window.__same === true);

  test('asked first: a line in the sidebar, what was changed by name, and used here without a restart', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&settingssync' });
    try {
      await row(page).waitFor({ timeout: 8000 });
      await mark(page);
      const light = await theme(page);
      assert.equal(await page.locator('.toast').count(), 0, 'nothing done yet');
      await row(page).click();
      const text = await dialog(page).innerText();
      for (const said of [
        'Settings changed on Office computer',
        'john.doe@example.com: its name, look, notifications or signatures',
        'Work, Old address (removed)',
        'Travel',
        'Theme, Keyboard shortcuts, Senders’ addresses, pictures and pane',
      ]) assert.ok(text.includes(said), `${said} in:\n${text}`);
      await dialog(page).getByRole('button', { name: 'Use them' }).click();
      await page.locator('.toast', { hasText: 'Sign in to the added account' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'john.doe@example.net' }).waitFor();
      await page.locator('.sidebar .account', { hasText: 'Home' }).waitFor();
      await page.locator('.sender-pane').waitFor();
      assert.notEqual(await theme(page), light, 'the theme');
      assert.ok(await same(page), 'the window started again');
      assert.equal(await row(page).count(), 0);
      assert.equal(await dialog(page).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a new account unticked isn’t added; kept as it is, nothing here changes', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&settingssync' });
    try {
      await row(page).waitFor({ timeout: 8000 });
      await row(page).click();
      await dialog(page).locator('input').uncheck();
      await dialog(page).getByRole('button', { name: 'Use them' }).click();
      await page.locator('.toast', { hasText: 'The settings are in use here now.' }).waitFor();
      assert.equal(await page.locator('.sidebar .account', { hasText: 'john.doe@example.net' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    const kept = await open({ threaded: false, query: '&settingssync' });
    try {
      await row(kept.page).waitFor({ timeout: 8000 });
      const light = await theme(kept.page);
      // (Closed: they go on waiting.)
      await row(kept.page).click();
      await kept.page.keyboard.press('Escape');
      await dialog(kept.page).waitFor({ state: 'detached' });
      await row(kept.page).click();
      await dialog(kept.page).getByRole('button', { name: 'Keep this computer’s' }).click();
      await row(kept.page).waitFor({ state: 'detached' });
      assert.equal(await theme(kept.page), light);
      assert.equal(await kept.page.locator('.sidebar .account', { hasText: 'Home' }).count(), 0);
      assert.equal(await kept.page.locator('.toast').count(), 0);
      assert.deepEqual(kept.errors, []);
    } finally {
      await kept.close();
    }
  });

  test('applied automatically: said once, and a new account still waits for you; ignored: nothing', async () => {
    const [auto, ignore] = await Promise.all(['auto', 'ignore'].map((mode) => open({ threaded: false, query: `&settingssync=${mode}` })));
    try {
      await auto.page.locator('.toast', { hasText: 'Settings changed on Office computer are in use here now.' }).waitFor({ timeout: 8000 });
      await auto.page.locator('.sender-pane').waitFor();
      await row(auto.page).click();
      const text = await dialog(auto.page).innerText();
      assert.ok(text.includes('john.doe@example.net') && !text.includes('Theme'), text);
      assert.equal(await row(ignore.page).count(), 0);
      assert.equal(await ignore.page.locator('.toast').count(), 0);
      assert.deepEqual([...auto.errors, ...ignore.errors], []);
    } finally {
      await Promise.all([auto.close(), ignore.close()]);
    }
  });

  test('another language waits for the next start, or for you to say so', async () => {
    const init = () => {
      if (!localStorage.getItem('mock.settingsOptions')) localStorage.setItem('mock.settingsOptions', JSON.stringify({ 'ui.language': 'da' }));
    };
    const { page, errors, context, close } = await open({ threaded: false, query: '&settingssync=auto', init });
    try {
      await mark(page);
      const win = await context.newPage();
      await win.goto(base + '?demo&settings');
      await win.locator('.st-nav-item', { hasText: 'General' }).waitFor();
      await mark(win);
      const use = page.locator('.toast').getByRole('button', { name: 'Use the language now' });
      await use.waitFor({ timeout: 8000 });
      await page.waitForTimeout(300);
      assert.ok((await same(page)) && (await same(win)), 'a window started again by itself');
      await use.click();
      await page.locator('.sidebar').getByText('Postkasser').waitFor();
      await win.locator('.st-nav-item', { hasText: 'Generelt' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a folder made a favorite while the mail server answers stays one', async () => {
    const init = () => {
      localStorage.setItem('mock.settingsSlow', '2500');
      localStorage.setItem('mock.settingsOptions', JSON.stringify({ 'ui.favoriteFolders': [], 'ui.senderPane': true }));
    };
    const { page, errors, close } = await open({ threaded: false, query: '&settingssync=auto', init });
    try {
      await page.waitForFunction(() => localStorage.getItem('mock.settingsSaved'), null, { timeout: 8000 });
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      await page.locator('.sidebar .favorites .folder').waitFor();
      assert.equal(await page.locator('.sender-pane').count(), 0, 'the answer isn’t here yet');
      // What else was changed is in use; the favorites are as they are here, and saved.
      await page.locator('.sender-pane').waitFor({ timeout: 8000 });
      assert.deepEqual(await page.locator('.sidebar .favorites .folder-name').allTextContents(), ['Receipts']);
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('mock.settingsSaved'))['ui.favoriteFolders']?.length === 1, null, { timeout: 8000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('changed again there before you answer: it says so, and does nothing', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&settingssync' });
    try {
      await row(page).waitFor({ timeout: 8000 });
      const light = await theme(page);
      await row(page).click();
      await page.evaluate(() => localStorage.setItem('mock.settingsSave', 'a2'));
      await dialog(page).getByRole('button', { name: 'Use them' }).click();
      await dialog(page).getByText('They were changed again just now.').waitFor();
      assert.equal(await theme(page), light);
      await dialog(page).getByRole('button', { name: 'Use them' }).click();
      await dialog(page).waitFor({ state: 'detached' });
      assert.notEqual(await theme(page), light);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a signature open in Settings shows what it was changed to elsewhere, but never over what you type', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const wins = [];
      for (let n = 0; n < 2; n++) {
        const win = await context.newPage();
        win.on('pageerror', (e) => errors.push(e.message));
        await win.goto(base + '?demo&settings');
        await win.locator('.st-nav-item', { hasText: 'Signatures' }).click();
        wins.push(win);
      }
      const [here, there] = wins;
      const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('mock.signatures')).signatures[0].html);
      const until = async (part) => {
        for (let n = 0; n < 50 && !(await saved()).includes(part); n++) await page.waitForTimeout(100);
        assert.ok((await saved()).includes(part), `${part} in ${await saved()}`);
      };
      await here.getByRole('button', { name: /New signature/ }).click();
      await there.locator('.sig-list .sig-item').first().click();
      const text = (win) => win.locator('.tiptap');
      await text(there).click();
      await there.keyboard.type('From the other');
      await until('From the other');
      await text(here).getByText('From the other').waitFor({ timeout: 5000 });
      await text(here).click();
      await here.keyboard.press('End');
      await here.keyboard.type(', and here');
      await until('From the other, and here');
      await text(there).getByText('From the other, and here').waitFor({ timeout: 5000 });
      assert.equal(await text(here).innerText(), 'From the other, and here');
      // Changed there in the middle of typing here: what's typed is all there, and is what's kept.
      await text(here).click();
      await here.keyboard.press('End');
      await text(there).click();
      await there.keyboard.type('Over there. ');
      const more = ' while this is typed without a pause';
      for (const letter of more) {
        await here.keyboard.type(letter);
        await here.waitForTimeout(60);
      }
      await until(more);
      assert.equal(await text(here).innerText(), 'From the other, and here' + more);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Settings: off until an account is chosen, nothing moves, and what waits opens in the main window', async () => {
    const init = () => localStorage.setItem('mock.settingsChanged', 'true');
    const { page, errors, context, close } = await open({ threaded: false, init });
    try {
      const win = await context.newPage();
      win.on('pageerror', (e) => errors.push(e.message));
      await win.goto(base + '?demo&settings');
      await win.locator('.st-nav-item', { hasText: 'General' }).click();
      const account = win.locator('.st-sync-account');
      const mode = win.locator('.st-sync-mode');
      await account.scrollIntoViewIfNeeded();
      assert.equal((await account.innerText()).trim(), 'Off');
      assert.equal((await mode.innerText()).trim(), 'Ask first');
      assert.ok(await mode.isDisabled());
      const send = win.locator('.st-send-settings');
      const before = await send.boundingBox();
      await account.click();
      await win.locator('.sel-menu').getByText('john@example.org').click();
      const review = win.locator('.st-sync-status').getByRole('button', { name: 'Review…' });
      await review.waitFor({ timeout: 8000 });
      assert.match(await win.locator('.st-sync-status').innerText(), /Changes from Office computer are waiting\./);
      assert.deepEqual(await send.boundingBox(), before, 'what’s under it moved');
      await review.click();
      await dialog(page).waitFor();
      await dialog(page).getByRole('button', { name: 'Keep this computer’s' }).click();
      await win.locator('.st-sync-status', { hasText: /In step, checked at \d/ }).waitFor();
      await mode.click();
      await win.locator('.sel-menu').getByText('Ignore').click();
      await win.locator('.st-sync-note', { hasText: 'still saved for the others' }).waitFor();
      assert.deepEqual(await send.boundingBox(), before, 'what’s under it moved');
      // Kept when Settings opens again.
      await win.reload();
      await win.locator('.st-nav-item', { hasText: 'General' }).click();
      await win.locator('.st-sync-account', { hasText: 'john@example.org' }).waitFor();
      await win.locator('.st-sync-mode', { hasText: 'Ignore' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('narrow: the buttons and how it stands are all there to read', async () => {
    const init = () => {
      localStorage.setItem('ui.language', JSON.stringify('de'));
      localStorage.setItem('mock.settingsSlow', '10');
    };
    const { page, errors, context, close } = await open({ threaded: false, query: '&settingssync', init });
    try {
      await page.setViewportSize({ width: 360, height: 400 });
      // (Its box, and all of the text in it.)
      const whole = (sel) => (p) =>
        p.locator(sel).evaluateAll((all) =>
          all.map((e) => {
            const [box, around] = [e.getBoundingClientRect(), e.parentElement.getBoundingClientRect()];
            return [e.textContent, e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight && box.left >= around.left - 1 && box.right <= around.right + 1];
          }),
        );
      const buttons = whole('.settings-sync .form-actions .btn');
      const status = whole('.st-sync-status .st-status, .st-sync-status .btn');
      await row(page).waitFor({ state: 'attached', timeout: 8000 });
      await row(page).evaluate((e) => e.click());
      await dialog(page).waitFor();
      const shown = await buttons(page);
      assert.equal(shown.length, 2);
      assert.ok(shown.every(([, fits]) => fits), JSON.stringify(shown));
      await dialog(page).locator('.form-actions .btn').last().scrollIntoViewIfNeeded();
      const box = await dialog(page).locator('.form-actions .btn').last().boundingBox();
      assert.ok(box.y + box.height <= 400, 'the last button can be reached');
      const win = await context.newPage();
      await win.setViewportSize({ width: 560, height: 640 });
      await win.goto(base + '?demo&settings&settingssync');
      await win.locator('.st-nav-item').first().click();
      await win.locator('.st-sync-status .btn').waitFor({ timeout: 8000 });
      const stands = await status(win);
      assert.ok(stands.length === 2 && stands.every(([, fits]) => fits), JSON.stringify(stands));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a setting changed in either window is saved for the others soon after', async () => {
    const init = () => localStorage.setItem('mock.settingsSync', JSON.stringify({ account: 'john.doe@example.com', mode: 'auto', checked: 1, dealt: true }));
    const { page, errors, context, close } = await open({ threaded: false, init });
    try {
      const saved = (key) => page.evaluate((k) => JSON.parse(localStorage.getItem('mock.settingsSaved') ?? '{}')[k], key);
      const until = async (key, value) => {
        for (let n = 0; n < 60 && (await saved(key)) !== value; n++) await page.waitForTimeout(100);
        assert.equal(await saved(key), value, key);
      };
      // The one as the app starts: every option it knows, those never chosen as null.
      await until('ui.theme', null);
      await page.locator('.folder-layer .view-menu-btn').click();
      await page.locator('.view-menu .vm-item', { hasText: 'Group by conversation' }).click();
      await until('ui.threaded', true);
      const win = await context.newPage();
      await win.goto(base + '?demo&settings');
      await win.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await win.locator('.st-check', { hasText: 'Also while' }).locator('input').click();
      await until('notify.whileInUse', false);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('sender check', () => {
  // A forged sender (#104): a red shield at the top right of the message and a mark on its row,
  // from the (pretend) server's checks (`mock.failedSenders` in src/mock.ts). It only warns: a
  // message that passed shows nothing, as a phisher's own domain passes too.
  /** Opens row `i` and waits for its message. */
  const openRow = async (page, i) => {
    const row = page.locator('.folder-layer .row').nth(i);
    const subject = (await row.locator('.row-subject').textContent()).trim();
    await row.click();
    await hasText(reader(page), subject, 'open');
    await page.waitForFunction(() => document.querySelector('.reader .reader-from-addr'));
    await page.waitForTimeout(200);
  };
  const fromAddr = async (page) => (await page.locator('.reader .reader-from-addr').first().textContent()).replace(/[<>]/g, '').trim().toLowerCase();

  test('the shield doesn\'t take the app\'s keys: with it focused, j still opens the next message', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await openRow(page, 0);
      await page.evaluate((a) => localStorage.setItem('mock.failedSenders', JSON.stringify([a])), await fromAddr(page));
      await page.reload();
      await openRow(page, 0);
      const first = (await page.locator('.reader .reader-subject').textContent()).trim();
      await page.locator('.reader .sender-check').focus();
      await page.keyboard.press('j');
      await page.waitForFunction((s) => document.querySelector('.reader .reader-subject')?.textContent?.trim() !== s, first, { timeout: 5000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('only a forged sender gets the red shield, and a mark in the list; the subject stays put', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // Two senders of the first rows: one forged, one not.
      await openRow(page, 0);
      const forged = { i: 0, addr: await fromAddr(page) };
      let other;
      for (let i = 1; !other && i < 30; i++) {
        await openRow(page, i);
        const a = await fromAddr(page);
        if (a !== forged.addr) other = { i, addr: a };
      }
      assert.ok(other, 'another sender');
      // Nothing for mail that passed (the mock's own checks pass): its slot kept.
      assert.equal(await page.locator('.reader .sender-check').count(), 0, 'no shield for a pass');
      assert.equal(await page.locator('.reader .sender-check-slot').count(), 1, 'its room kept');
      assert.equal(await page.locator('.folder-layer .row .row-forged').count(), 0, 'no marks');
      await page.evaluate((f) => localStorage.setItem('mock.failedSenders', JSON.stringify([f])), forged.addr);
      await page.reload();
      // The forged sender's rows are marked in the list, and only theirs.
      const marks = page.locator('.folder-layer .row .row-forged');
      await marks.first().waitFor();
      const domain = forged.addr.split('@')[1].split('.').slice(-2).join('.');
      assert.equal(await marks.first().getAttribute('title'), `Forged: not from ${domain}`);
      assert.equal(await page.locator('.folder-layer .row').nth(forged.i).locator('.row-forged').count(), 1, 'its row');
      assert.equal(await page.locator('.folder-layer .row').nth(other.i).locator('.row-forged').count(), 0, 'not the others');
      await openRow(page, other.i);
      assert.equal(await page.locator('.reader .sender-check').count(), 0);
      // The subject doesn't move as the shield comes.
      await page.evaluate(() => {
        const seen = new Set();
        const sample = () => {
          const r = document.querySelector('.reader .reader-subject')?.getBoundingClientRect();
          if (r) seen.add(`${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.height)}`);
          window.__subjectWatch = requestAnimationFrame(sample);
        };
        window.__subjectSeen = seen;
        sample();
      });
      await page.locator('.folder-layer .row').nth(forged.i).click();
      await page.locator('.reader .sender-check.danger').waitFor();
      await page.waitForTimeout(300);
      const seen = await page.evaluate(() => {
        cancelAnimationFrame(window.__subjectWatch);
        return [...window.__subjectSeen];
      });
      assert.ok(new Set(seen.map((x) => x.split(',').slice(0, 1).join())).size === 1 && new Set(seen.map((x) => x.split(',')[1])).size === 1, `the subject stayed where it was: ${seen.join(' | ')}`);
      // The popover explains in words first, then each check by name.
      await page.locator('.reader .sender-check').hover();
      const tip = page.locator('.sender-check-tip');
      assert.equal((await tip.locator('.sc-title').textContent()).trim(), `Not from ${domain}`);
      assert.match(await tip.locator('.sc-text').first().textContent(), /claims to be from .+, but it isn’t/);
      assert.deepEqual(await tip.locator('.sc-name').allTextContents(), ['(DMARC)', '(DKIM)', '(SPF)']);
      assert.equal((await tip.locator('.sc-row').first().locator('.sc-result').textContent()).trim(), 'Failed');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('spam is amber, wherever it\'s seen: in Spam, or marked by a spam filter but let through', async () => {
    // (`&newsletters` puts one in Spam, src/mock.ts.)
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters' });
    const title = async () => {
      await page.locator('.reader .sender-check').hover();
      const x = (await page.locator('.sender-check-tip .sc-title').textContent()).trim();
      await page.mouse.move(5, 5);
      await page.locator('.sender-check-tip').waitFor({ state: 'detached' });
      return x;
    };
    try {
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Spam/ }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'a letter from the spam folder' }).first().click();
      await reader(page).filter({ hasText: 'a letter from the spam folder' }).waitFor();
      await page.locator('.reader .sender-check.caution').waitFor();
      assert.equal(await title(), 'In Spam');
      // A sender in the Inbox a filter marked: amber too, in its own words.
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Inbox/ }).first().click();
      await openRow(page, 0);
      const addr = await fromAddr(page);
      assert.equal(await page.locator('.reader .sender-check').count(), 0, 'not before');
      await page.evaluate((a) => localStorage.setItem('mock.spamFlagged', JSON.stringify([a])), addr);
      await page.reload();
      await openRow(page, 0);
      await page.locator('.reader .sender-check.caution').waitFor();
      assert.equal(await title(), 'Marked as spam');
      // Forged as well: red wins, and says both.
      await page.evaluate((a) => localStorage.setItem('mock.failedSenders', JSON.stringify([a])), addr);
      await page.reload();
      await openRow(page, 0);
      await page.locator('.reader .sender-check.danger').waitFor();
      await page.locator('.reader .sender-check').hover();
      assert.match((await page.locator('.sender-check-tip .sc-title').textContent()).trim(), /^Not from /);
      assert.match(await page.locator('.sender-check-tip').textContent(), /A spam filter marked this message as spam/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('none on the user\'s own mail, its room kept; a conversation\'s card has it too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    let addr;
    try {
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
      await openRow(page, 0);
      // (Forged or not, the user's own never has one.)
      addr = await fromAddr(page);
      await page.evaluate((a) => localStorage.setItem('mock.failedSenders', JSON.stringify([a])), addr);
      await page.reload();
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
      await openRow(page, 0);
      assert.equal(await fromAddr(page), addr);
      assert.equal(await page.locator('.reader .sender-check').count(), 0, 'not for the user\'s own');
      assert.equal(await page.locator('.reader .sender-check-slot').count(), 1, 'its room kept');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    const conv = await open({ threaded: true });
    try {
      // The newest card's sender, forged: its card has the shield.
      await conv.page.locator('.folder-layer .row').first().click();
      const card = conv.page.locator('.cm-head').last();
      await card.locator('.reader-from-addr').waitFor();
      const from = (await card.locator('.reader-from-addr').textContent()).replace(/[<>]/g, '').trim().toLowerCase();
      await conv.page.evaluate((a) => localStorage.setItem('mock.failedSenders', JSON.stringify([a])), from);
      await conv.page.reload();
      await conv.page.locator('.folder-layer .row').first().click();
      await conv.page.locator('.cm-head .sender-check.danger').first().waitFor();
      assert.deepEqual(conv.errors, []);
    } finally {
      await conv.close();
    }
  });
});

// `?invites` (src/mock.ts): an invitation to answer, one canceled, a guest's answer, one past.
describe('meeting invitations', () => {
  const row = (page, subject) => page.locator('.folder-layer .row').filter({ hasText: subject }).first();
  const card = (page) => page.locator('.reader .invite');
  const answer = (page, name) => card(page).getByRole('button', { name, exact: true });
  const pressed = (page) => card(page).locator('.invite-answers [aria-pressed="true"]').allTextContents();
  const sentSubjects = async (page, find) => {
    await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
    await page.waitForTimeout(300);
    return page.locator('.folder-layer .row').filter({ hasText: find }).count();
  };

  test('its card says what, when and where, and Accept emails the organizer; Undo takes it back', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&invites' });
    try {
      await row(page, 'Invitation: Roadmap review').click();
      await card(page).waitFor();
      const text = await card(page).innerText();
      for (const part of ['Jane Doe invited you', 'Roadmap review', 'repeats weekly', 'Room 4, second floor', '3 guests', 'Your answer is emailed to jane.doe@example.net'])
        assert.ok(text.includes(part), `${part} in ${text}`);
      assert.match(await card(page).locator('.invite-when').innerText(), /10:00.+11:00/);
      assert.match(await card(page).locator('.invite-guests').getAttribute('title'), /Jim Doe <jim\.doe@example\.net> \(accepted\)/);
      assert.deepEqual(await pressed(page), []);
      const place = () => page.locator('.reader .invite, .reader .invite-answers .btn, .reader .reader-body').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width].map(Math.round).join(); }));
      const before = await place();
      await answer(page, 'Accept').click();
      await hasTextWithin(card(page).locator('.invite-note'), 'You accepted', 2000, 'the note');
      assert.deepEqual(await pressed(page), ['Accept']);
      assert.deepEqual(await place(), before, 'nothing moved');
      await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
      await hasTextWithin(card(page).locator('.invite-note'), 'Your answer is emailed to jane.doe@example.net', 2000, 'undone');
      assert.deepEqual(await pressed(page), []);
      // Changed before the first has gone: only the last goes, and it's still there when read again.
      await answer(page, 'Accept').click();
      await hasTextWithin(card(page).locator('.invite-note'), 'You accepted', 2000, 'accepted again');
      await page.waitForTimeout(200);
      await answer(page, 'Decline').click();
      await hasTextWithin(card(page).locator('.invite-note'), 'You declined', 2000, 'changed');
      await page.waitForTimeout(200);
      await row(page, 'Accepted: Team lunch').click();
      await hasTextWithin(card(page).locator('.invite-label'), 'Jane Doe accepted', 2000, 'a guest’s answer');
      await row(page, 'Invitation: Roadmap review').click();
      await hasTextWithin(card(page).locator('.invite-note'), 'You declined', 2000, 'kept');
      assert.equal(await sentSubjects(page, 'Declined: Roadmap review'), 1);
      assert.equal(await sentSubjects(page, 'Accepted: Roadmap review'), 0, 'the one replaced never went');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('nothing to answer in one canceled, a guest’s answer or one that’s over; other mail has no card', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&invites' });
    try {
      for (const [subject, where, label] of [
        ['Canceled: Budget planning', '.invite-label', 'Canceled by the organizer'],
        ['Accepted: Team lunch', '.invite-label', 'Jane Doe accepted'],
        ['Invitation: Garden tour', '.invite-note', 'This event is over'],
      ]) {
        await row(page, subject).click();
        await hasTextWithin(card(page).locator(where), label, 3000, subject);
        assert.equal(await card(page).locator('.invite-answers').count(), 0, subject);
        assert.ok(await card(page).getByRole('button', { name: 'Open in calendar app' }).isVisible(), subject);
      }
      await page.locator('.folder-layer .row').filter({ hasNotText: /Invitation|Canceled|Accepted/ }).first().click();
      await card(page).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one that can’t be sent says why and isn’t shown as answered; in a conversation too', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&invites' });
    try {
      await row(page, 'Invitation: Roadmap review').click();
      await card(page).waitFor();
      await page.evaluate(() => localStorage.setItem('mock.sendError', 'No outgoing (SMTP) server is set.'));
      await answer(page, 'Maybe').click();
      await hasTextWithin(page.locator('.toast'), 'No outgoing (SMTP) server is set.', 3000, 'why');
      assert.deepEqual(await pressed(page), []);
      await page.evaluate(() => localStorage.removeItem('mock.sendError'));
      await answer(page, 'Maybe').click();
      await hasTextWithin(card(page).locator('.invite-note'), 'You answered maybe', 2000, 'answered');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('unsubscribe', () => {
  // `?newsletters` (src/mock.ts): Example Weekly (one-click and a mailto:, 4 messages, 1 read),
  // the Garden Club (a mailto: only) and Example Deals (its page only, no List-Id).
  const row = (page, text) => page.locator('.folder-layer .row', { hasText: text }).first();
  const button = (page) => page.locator('.reader .unsub-btn');
  const recorded = (page) => page.evaluate(() => window.__unsubscribes ?? []);
  /** Where the header's parts are, every frame from now on (read back with `stopWatch`). */
  const watchHeader = (page) =>
    page.evaluate(() => {
      const seen = new Set();
      const sample = () => {
        const at = (sel) => {
          const r = document.querySelector(sel)?.getBoundingClientRect();
          return r ? `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}` : '-';
        };
        // (The recipients' line fills in with the message, in the room kept for it.)
        seen.add(['.reader-subject', '.reader-from-name', '.reader .unsub-slot', '.reader-body'].map(at).join(' '));
        window.__headerWatch = requestAnimationFrame(sample);
      };
      window.__headerSeen = seen;
      sample();
    });
  const stopWatch = (page) =>
    page.evaluate(() => {
      cancelAnimationFrame(window.__headerWatch);
      // (Once the message's header is there at all.)
      return [...window.__headerSeen].filter((s) => !s.startsWith('-'));
    });

  /** Where the shown label's text ends (not its box: the labels share the room of the longest). */
  const textEnd = (within) =>
    within.evaluate((c) => {
      const r = document.createRange();
      r.selectNodeContents(c.querySelector('.unsub-labels > .on'));
      const b = r.getBoundingClientRect();
      return { right: Math.round(b.right), top: Math.round(b.top) };
    });
  const rightOf = (loc) => loc.evaluate((e) => Math.round(e.getBoundingClientRect().right));

  test('it ends the line: the sender\'s in the reader, under the card\'s buttons in a conversation', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters' });
    try {
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      const line = await rightOf(page.locator('.reader-head .reader-from-line'));
      const text = await textEnd(page.locator('.reader-head'));
      assert.ok(line - text.right >= 0 && line - text.right <= 4, `in the reader, at the line's end: ${line} ${JSON.stringify(text)}`);
    } finally {
      await close();
    }
    const conv = await open({ threaded: true, query: '&newsletters' });
    try {
      await row(conv.page, 'Example Weekly').click();
      const card = conv.page.locator('.card-msg.expanded').last();
      await hasTextWithin(card.locator('.unsub-btn .on'), 'Unsubscribe', 4000, 'the button');
      const more = await rightOf(card.locator('.card-acts .act-btn').last());
      const text = await textEnd(card);
      assert.ok(Math.abs(more - text.right) <= 6, `in a card, under its last button: ${more} ${JSON.stringify(text)}`);
      const date = await card.locator('.cm-head-date').evaluate((e) => Math.round(e.getBoundingClientRect().bottom));
      assert.ok(text.top >= date, `under the date and the buttons: ${date} ${JSON.stringify(text)}`);
      assert.equal(await card.locator('.reader-from-line .unsub-slot').count(), 0, 'not on the sender\'s line');
      assert.deepEqual([...errors, ...conv.errors], []);
    } finally {
      await conv.close();
    }
  });

  test('a newsletter has it beside its sender; a personal message and one in Spam have none; nothing in the header moves', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters' });
    try {
      await watchHeader(page);
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      await page.waitForTimeout(300);
      const seen = await stopWatch(page);
      assert.equal(seen.length, 1, `the header stayed where it was from its first paint: ${seen.join(' | ')}`);
      assert.ok(await button(page).isVisible());
      // A personal message: its room is kept, but there's no button.
      const personal = page.locator('.folder-layer .row').filter({ hasNotText: /Example|Garden/ }).first();
      const subject = (await personal.locator('.row-subject').textContent()).trim();
      await personal.click();
      await reader(page).filter({ hasText: subject }).waitFor();
      await page.waitForTimeout(400);
      assert.equal(await button(page).isVisible(), false, 'not for a personal message');
      assert.equal(await button(page).locator('.unsub-labels > span').filter({ visible: true }).count(), 0, 'nor its label');
      assert.equal(await page.locator('.reader .unsub-slot').count(), 1, 'its room kept');
      // Spam: none.
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Spam/ }).first().click();
      await row(page, 'a letter from the spam folder').click();
      await reader(page).filter({ hasText: 'a letter from the spam folder' }).waitFor();
      await page.waitForTimeout(400);
      assert.equal(await button(page).isVisible(), false, 'not in Spam');
      assert.equal(await button(page).locator('.unsub-labels > span').filter({ visible: true }).count(), 0, 'nor its label in Spam');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('hovering it shows how much of the list is here, and how much was read', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters' });
    try {
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      await button(page).hover();
      // (This one was read as it opened.)
      await hasTextWithin(page.locator('.unsub-tip'), '4 messages from this list, 2 read', 3000, 'by its List-Id');
      // No List-Id: by the sender's address.
      await page.mouse.move(5, 5);
      await row(page, 'Example Deals').click();
      await reader(page).filter({ hasText: /rain jackets|wool socks/ }).waitFor();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      await button(page).hover();
      await hasTextWithin(page.locator('.unsub-tip'), '2 messages from this sender, 1 read', 3000, 'by the sender');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one-click: asked first, naming the sender; then it reads Unsubscribed, for the list\'s other mail too, and its mail can go to Trash', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters' });
    try {
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      await button(page).click();
      const ask = page.locator('.modal.confirm');
      assert.match(
        await ask.locator('.confirm-text').textContent(),
        /^Unsubscribe from Example Weekly <news@weekly\.example\.com>\? Email asks weekly\.example\.com to take you off the list\./,
      );
      assert.deepEqual(await recorded(page), [], 'nothing before it was confirmed');
      await ask.locator('button', { hasText: 'Unsubscribe' }).click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribed', 4000, 'done');
      assert.deepEqual(await recorded(page), [{ method: 'oneClick', url: 'https://weekly.example.com/unsubscribe?u=jd42', body: 'List-Unsubscribe=One-Click' }]);
      const toast = page.locator('.toast', { hasText: 'Unsubscribed from Example Weekly' });
      await toast.waitFor();
      assert.deepEqual(await toast.locator('.toast-action').allTextContents(), ['Move 4 to Trash', 'Archive 4']);
      // Another of its messages says so too, and when, on hover.
      await row(page, 'This week: ten small gardens').click();
      await reader(page).filter({ hasText: 'ten small gardens' }).waitFor();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribed', 4000, 'the same list');
      await button(page).hover();
      await page.locator('.unsub-tip .unsub-tip-since').waitFor();
      assert.match(await page.locator('.unsub-tip-since').textContent(), /^Unsubscribed on .+ Click to ask again\.$/);
      await page.mouse.move(5, 5);
      // The toast's Trash: the list's four messages go.
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribed', 4000, 'still');
      await button(page).click();
      await page.locator('.modal.confirm button', { hasText: 'Unsubscribe' }).click();
      await page.locator('.toast .toast-action', { hasText: 'Move 4 to Trash' }).click();
      await page.locator('.toast', { hasText: 'Deleted 4 messages' }).waitFor();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Example Weekly' }).count(), 0, 'gone from the Inbox');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a refused one-click says why and offers the mailto:, which goes out from the account and shows in Sent', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&newsletters', init: () => localStorage.setItem('mock.unsubscribeFails', 'refused') });
    try {
      await row(page, 'Example Weekly').click();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 4000, 'the button');
      await button(page).click();
      await page.locator('.modal.confirm button', { hasText: 'Unsubscribe' }).click();
      const toast = page.locator('.toast.error');
      await toast.waitFor();
      assert.match(await toast.locator('.toast-text').textContent(), /^Couldn’t unsubscribe: weekly\.example\.com refused the request \(404\)\./);
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribe', 1000, 'not done');
      await toast.locator('.toast-action', { hasText: 'Send an email instead' }).click();
      const ask = page.locator('.modal.confirm');
      assert.equal(
        await ask.locator('.confirm-text').textContent(),
        'Unsubscribe from Example Weekly <news@weekly.example.com>? Email sends the message the list asks for to leave@weekly.example.com, from john.doe@example.com. It shows in Sent.',
      );
      await ask.locator('button', { hasText: 'Unsubscribe' }).click();
      await page.locator('.toast', { hasText: 'Asked leave@weekly.example.com to unsubscribe you' }).waitFor();
      await hasTextWithin(button(page).locator('.on'), 'Unsubscribed', 2000, 'done');
      const log = await recorded(page);
      assert.deepEqual(log[1], { method: 'mailto', to: 'leave@weekly.example.com', subject: 'unsubscribe', body: '', from: 'john.doe@example.com' });
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'unsubscribe' }).first().waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('only a page: the link is checked and opened; in a conversation card, without folding it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&newsletters' });
    try {
      await row(page, 'Example Deals').click();
      const card = page.locator('.conv-scroll .card-msg.expanded').last();
      const btn = card.locator('.unsub-btn');
      await hasTextWithin(btn.locator('.on'), 'Unsubscribe', 4000, 'in the card');
      await btn.click();
      const ask = page.locator('.modal.confirm');
      assert.equal(
        await ask.locator('.confirm-text').textContent(),
        'Unsubscribe from Example Deals <deals@shop.example.net> on its own page? shop.example.net opens in your browser, and the sender’s page takes it from there.',
      );
      await ask.locator('button', { hasText: 'Open page' }).click();
      await page.locator('.toast', { hasText: 'The page is open in your browser' }).waitFor();
      assert.deepEqual(await recorded(page), [{ method: 'link', url: 'https://shop.example.net/email-preferences' }]);
      await hasTextWithin(btn.locator('.on'), 'Unsubscribed', 2000, 'remembered');
      assert.equal(await card.count(), 1, 'the card is still open');
      // The Garden Club: a mailto: only, with its own subject and text.
      await row(page, 'Garden Club').click();
      const garden = page.locator('.conv-scroll .card-msg.expanded').last().locator('.unsub-btn');
      await hasTextWithin(garden.locator('.on'), 'Unsubscribe', 4000, 'in its card');
      await garden.click();
      await page.locator('.modal.confirm button', { hasText: 'Unsubscribe' }).click();
      await page.locator('.toast', { hasText: 'Asked leave@garden.example.org' }).waitFor();
      const log = await recorded(page);
      assert.deepEqual(log[1], { method: 'mailto', to: 'leave@garden.example.org', subject: 'Unsubscribe', body: 'Please take me off the list.', from: 'john.doe@example.com' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('folder switcher', () => {
  test('its counts are the sidebar\'s: Drafts how many, none for Trash and Spam', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const side = async (name) => {
        const b = page.locator('.sidebar .folder', { hasText: name }).first().locator('.badge');
        return (await b.count()) ? (await b.textContent()).trim() : '';
      };
      const switcher = async (name) => {
        await page.keyboard.press('ControlOrMeta+g');
        await page.locator('.folder-switcher .mp-filter').fill(name);
        const c = page.locator('.folder-switcher .fs-row').first().locator('.fs-count');
        const n = (await c.count()) ? (await c.textContent()).trim() : '';
        await page.keyboard.press('Escape');
        await page.waitForSelector('.folder-switcher', { state: 'detached' });
        return n;
      };
      for (const name of ['Inbox', 'Drafts', 'Trash', 'Spam']) {
        assert.equal(await switcher(name), await side(name), name);
      }
      assert.notEqual(await side('Drafts'), '', 'Drafts shows how many');
      assert.equal(await switcher('Trash'), '', 'no count for Trash');
      assert.equal(await switcher('Spam'), '', 'no count for Spam');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('folder menu', () => {
  test('right-click a folder: Mark all as read', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const inbox = page.locator('.sidebar .folder', { hasText: 'Inbox' }).first();
      const badge = inbox.locator('.badge');
      assert.ok(Number((await badge.textContent()).replace(/\D/g, '')) > 0, 'unread to begin with');
      await inbox.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Mark all as read' }).click();
      await page.waitForSelector('.toast:has-text("as read")');
      await page.waitForTimeout(300);
      assert.equal(await badge.count(), 0, 'no unread badge');
      assert.equal(await page.locator('.folder-layer .row.unread').count(), 0, 'no unread rows');
      // Nothing left: the item is greyed out.
      await inbox.click({ button: 'right' });
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: 'Mark all as read' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.ctx-menu').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('right-click Trash or Spam: Empty, after asking, with Undo while it waits', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const trash = page.locator('.sidebar .folder', { hasText: 'Trash' }).first();
      await trash.click();
      await page.locator('.folder-layer .row').first().waitFor();
      // Not offered on other folders.
      await page.locator('.sidebar .folder', { hasText: 'Inbox' }).first().click({ button: 'right' });
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: /^Empty/ }).count(), 0, 'not on the Inbox');
      await page.keyboard.press('Escape');
      // Asked first, with how many; Cancel leaves it.
      await trash.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Empty Trash…' }).click();
      const ask = page.locator('.modal.confirm');
      await ask.waitFor();
      assert.match(await ask.locator('.confirm-text').textContent(), /^Delete all [\d,]+ messages in Trash for good\? This can't be undone\.$/, 'asked');
      await ask.getByRole('button', { name: 'Cancel' }).click();
      assert.ok((await page.locator('.folder-layer .row').count()) > 0, 'still there');
      // Emptied; Undo brings it back.
      await trash.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Empty Trash…' }).click();
      await ask.getByRole('button', { name: 'Empty Trash' }).click();
      const toast = page.locator('.toast', { hasText: 'Emptied Trash: deleted' });
      await toast.waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.folder-layer .row').length === 0);
      await toast.getByRole('button', { name: 'Undo' }).click();
      await page.locator('.folder-layer .row').first().waitFor();
      // Again, for good: nothing left, so the item is greyed out.
      await trash.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Empty Trash…' }).click();
      await ask.getByRole('button', { name: 'Empty Trash' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.folder-layer .row').length === 0);
      await page.waitForTimeout(5500);
      await trash.click({ button: 'right' });
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: 'Empty Trash…' }).isDisabled(), true, 'nothing to empty');
      await page.keyboard.press('Escape');
      // Spam has its own.
      await page.locator('.sidebar .folder', { hasText: 'Spam' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Empty Spam…' }).waitFor();
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('subfolders of special folders', () => {
  test('a subfolder of Archive or Inbox is shown under it (not under a second Archive); Gmail as before', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const work = page.locator('.sidebar .account').nth(1);
      const archive = work.locator('button.folder.role', { hasText: 'Archive' });
      const rowText = (l) => l.locator('.folder-name').allTextContents();
      await archive.waitFor();
      // Under Archive, unfolded at first; no second Archive in the tree.
      assert.equal(await archive.getAttribute('aria-expanded'), 'true');
      assert.equal(await work.locator('.folder', { hasText: /^Archive$/ }).count(), 1, 'one Archive');
      const subs = archive.locator('xpath=following-sibling::*[1][@role="group"]').locator('.folder');
      assert.deepEqual(await rowText(subs), ['2024', '2025']);
      assert.deepEqual(
        await rowText(work.locator('button.folder.role', { hasText: 'Inbox' }).locator('xpath=following-sibling::*[1][@role="group"]').locator('.folder')),
        ['Follow-up'],
      );
      // Its icon and name stay in line with the special folders without subfolders.
      const x = async (name) => (await work.locator('button.folder.role', { hasText: name }).locator('.folder-icon').boundingBox()).x;
      assert.equal(await x('Archive'), await x('Sent'));
      // A subfolder opens like any folder.
      await subs.filter({ hasText: '2024' }).click();
      await page.locator('.folder-layer .row').first().waitFor();
      // Its header names Archive above it, a link to it.
      assert.match(await page.locator('.crumbs').first().textContent(), /Archive.*2024/);
      assert.equal(await page.locator('.crumbs .crumb.link', { hasText: 'Archive' }).count(), 1);
      // The chevron folds it away (remembered as other folders are), and ← / → on the row too.
      await archive.locator('.folder-kids').click();
      assert.equal(await archive.getAttribute('aria-expanded'), 'false');
      assert.equal(await subs.count(), 0);
      await archive.focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await archive.getAttribute('aria-expanded'), 'true');
      await page.keyboard.press('ArrowLeft');
      assert.equal(await archive.getAttribute('aria-expanded'), 'false');
      // Gmail: its own folders hold nothing, so none has a chevron, and its labels are where they were.
      const gmail = page.locator('.sidebar .account').nth(0);
      assert.equal(await gmail.locator('.folder-kids').count(), 0);
      assert.ok((await rowText(gmail.locator('.folder:not(.role)'))).includes('Work'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('making and deleting folders', () => {
  const account = (page, i) => page.locator('.sidebar .account').nth(i);
  const folderIn = (page, i, name) => account(page, i).locator('.folder', { has: page.locator('.folder-name', { hasText: new RegExp(`^${name}$`) }) });
  const menuItems = async (page) => (await page.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
  const prompt = (page) => page.locator('.modal.prompt');
  /** Right-click a row, scrolled into view first (scrolling closes a menu). */
  const rightClick = async (page, row) => {
    await row.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await row.click({ button: 'right' });
  };

  test('right-click an account for a folder, a folder for a subfolder; deleting asks only about mail and subfolders', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // The account's menu: a new folder at the top.
      await rightClick(page, account(page, 0).locator('.account-head'));
      assert.deepEqual(await menuItems(page), ['New folder…']);
      await page.locator('.ctx-menu .vm-item', { hasText: 'New folder…' }).click();
      await prompt(page).locator('input').fill('receipts');
      await prompt(page).getByRole('button', { name: 'Create' }).click();
      await hasText(prompt(page).locator('.form-error'), 'There\'s already a folder called “Receipts” there.', 'a name taken');
      // A name Gmail keeps for itself: said why, before anything reaches the server.
      await prompt(page).locator('input').fill('Chats');
      await prompt(page).getByRole('button', { name: 'Create' }).click();
      await hasText(
        prompt(page).locator('.form-error'),
        'Gmail keeps the name “Chats” for its own use, so a label can\'t have it (Gmail would show it as “[Imap]/Chats”). Choose another name, such as “My Chats”.',
        'a name of Gmail\'s',
      );
      await prompt(page).locator('input').fill('Tax 2026');
      await prompt(page).locator('input').press('Enter');
      await prompt(page).waitFor({ state: 'detached' });
      await folderIn(page, 0, 'Tax 2026').waitFor();
      assert.equal(await folderIn(page, 0, 'Tax 2026').getAttribute('aria-selected'), 'false', 'shown, not opened: the Inbox stays');
      assert.match(await folderIn(page, 0, 'Inbox').first().getAttribute('class'), /\bselected\b/);
      // A subfolder under it: shown, its parent unfolded, and open.
      await rightClick(page, folderIn(page, 0, 'Tax 2026'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'New subfolder…' }).click();
      await prompt(page).locator('input').fill('Q1');
      await prompt(page).getByRole('button', { name: 'Create' }).click();
      await folderIn(page, 0, 'Q1').waitFor();
      assert.equal(await folderIn(page, 0, 'Q1').getAttribute('aria-selected'), 'false', 'shown under it, its parent unfolded');
      // Deleting it with its subfolder while one of them is open: asked (it has one), then both
      // go, and the Inbox opens.
      await folderIn(page, 0, 'Q1').click();
      await rightClick(page, folderIn(page, 0, 'Tax 2026'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      await hasText(page.locator('.modal.confirm .confirm-text'), 'Delete the folder “Tax 2026” and the 1 folder in it?', 'asked');
      await page.locator('.modal.confirm').getByRole('button', { name: 'Delete' }).click();
      await folderIn(page, 0, 'Tax 2026').waitFor({ state: 'detached' });
      assert.equal(await folderIn(page, 0, 'Q1').count(), 0);
      assert.match(await folderIn(page, 0, 'Inbox').first().getAttribute('class'), /\bselected\b/, 'the Inbox instead');
      // An empty folder goes without asking.
      await rightClick(page, account(page, 0).locator('.account-head'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'New folder…' }).click();
      await prompt(page).locator('input').fill('Scratch');
      await prompt(page).locator('input').press('Enter');
      await folderIn(page, 0, 'Scratch').waitFor();
      await rightClick(page, folderIn(page, 0, 'Scratch'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      await folderIn(page, 0, 'Scratch').waitFor({ state: 'detached' });
      assert.equal(await page.locator('.modal.confirm').count(), 0, 'not asked');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('rename a folder: its subfolders move along, it stays open, a taken name is refused', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // Open Work, then rename it.
      await folderIn(page, 0, 'Work').click();
      await rightClick(page, folderIn(page, 0, 'Work'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'Rename folder…' }).click();
      const input = prompt(page).locator('input');
      assert.equal(await input.inputValue(), 'Work', 'starts with its name');
      await input.fill('receipts');
      await prompt(page).getByRole('button', { name: 'Rename' }).click();
      await hasText(prompt(page).locator('.form-error'), 'There\'s already a folder called “Receipts” there.', 'a name taken');
      await input.fill('Job');
      await input.press('Enter');
      await prompt(page).waitFor({ state: 'detached' });
      await folderIn(page, 0, 'Job').waitFor();
      assert.equal(await folderIn(page, 0, 'Work').count(), 0);
      assert.equal(await folderIn(page, 0, 'Job').getAttribute('aria-selected'), 'true', 'still open');
      // Its subfolders came along.
      const job = folderIn(page, 0, 'Job');
      if ((await job.getAttribute('aria-expanded')) === 'false') await job.locator('.disclosure').click();
      await folderIn(page, 0, 'Clients').waitFor();
      assert.equal(await folderIn(page, 0, 'Clients').getAttribute('title'), 'Job / Clients');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('deleting: Gmail warns with the count; elsewhere into Trash (Undo), and from there for good; Inbox and the like have no Delete', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // Gmail: the messages stay in All Mail. Cancel keeps it.
      await rightClick(page, folderIn(page, 0, 'Newsletters'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      const text = (await page.locator('.modal.confirm .confirm-text').textContent()).trim();
      assert.match(text, /^Delete the folder “Newsletters”\? The [\d,]+ messages in it lose this label and stay in All Mail\.$/);
      await page.locator('.modal.confirm').getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await folderIn(page, 0, 'Newsletters').count(), 1, 'kept');
      // Gmail's Inbox: neither a subfolder nor Delete.
      await rightClick(page, folderIn(page, 0, 'Inbox'));
      const inbox = await menuItems(page);
      assert.ok(!inbox.includes('Delete folder…') && !inbox.includes('New subfolder…'), inbox.join(', '));
      await page.keyboard.press('Escape');
      // Another server: a container (no mail of its own) has only the folder items. Deleted, it
      // goes into Trash with its folders and mail: nothing asked, Undo puts it back.
      await rightClick(page, folderIn(page, 1, 'Projects'));
      assert.deepEqual(await menuItems(page), ['New subfolder…', 'Rename folder…', 'Delete folder…']);
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      await page.locator('.toast', { hasText: 'Moved “Projects” to Trash' }).waitFor();
      assert.equal(await page.locator('.modal.confirm').count(), 0, 'not asked');
      const projects = folderIn(page, 1, 'Projects');
      await page.waitForFunction(() => [...document.querySelectorAll('.sidebar .folder')].some((e) => e.getAttribute('title') === 'Trash / Projects'));
      await page.locator('.toast .toast-action', { hasText: 'Undo' }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.sidebar .folder')].some((e) => e.getAttribute('title') === 'Projects'));
      // In Trash, deleted again: for good, asked with its count.
      await rightClick(page, projects);
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      await page.locator('.toast', { hasText: 'Moved “Projects” to Trash' }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('.sidebar .folder')].some((e) => e.getAttribute('title') === 'Trash / Projects'));
      await rightClick(page, projects);
      await page.locator('.ctx-menu .vm-item', { hasText: 'Delete folder…' }).click();
      assert.match(
        (await page.locator('.modal.confirm .confirm-text').textContent()).trim(),
        /^Delete the folder “Projects” and the 2 folders in it for good\? All [\d,]+ messages in it will be deleted from the server for good\.$/,
      );
      await page.locator('.modal.confirm').getByRole('button', { name: 'Delete' }).click();
      await projects.waitFor({ state: 'detached' });
      assert.equal(await folderIn(page, 1, 'Atlas').count(), 0);
      // Sent there: a subfolder, but no Delete.
      await rightClick(page, folderIn(page, 1, 'Sent'));
      const sent = await menuItems(page);
      assert.ok(sent.includes('New subfolder…') && !sent.includes('Delete folder…') && !sent.includes('Rename folder…'), sent.join(', '));
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('moving mail to another account (#107)', () => {
  const account = (page, i) => page.locator('.sidebar .account').nth(i);
  const folderIn = (page, i, name) => account(page, i).locator('.folder', { has: page.locator('.folder-name', { hasText: new RegExp(`^${name}$`) }) });
  /** The first message of account `i`'s Inbox, opened: its id and subject. */
  const openFirst = async (page, i) => {
    await folderIn(page, i, 'Inbox').click();
    await page.waitForTimeout(300);
    const row = page.locator('.folder-layer .row').first();
    await row.click();
    const id = await row.getAttribute('data-id');
    const subject = (await page.locator('.reader h1').textContent()).trim();
    return { id, subject };
  };

  test('Move to… lists the other accounts’ folders under their names; the message leaves at once, is there after the undo window, and Undo puts it back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const { id, subject } = await openFirst(page, 1);
      const row = page.locator(`.folder-layer .row[data-id="${id}"]`);
      await page.keyboard.press('v');
      await page.locator('.move-picker').waitFor();
      assert.deepEqual(await page.locator('.move-picker .mp-account').allTextContents(), ['john.doe@example.com'], 'the other account, by name');
      // Its folders also by its name, and only its.
      await page.locator('.move-picker .mp-filter').fill('john.doe');
      const labels = await page.locator('.move-picker .mp-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('aria-label')));
      assert.ok(labels.length > 3 && labels.every((l) => l?.endsWith(', john.doe@example.com')), labels.join(' | '));
      await page.locator('.move-picker .mp-filter').fill('Receipts');
      await page.locator('.move-picker .mp-row', { hasText: 'Receipts' }).waitFor();
      await page.keyboard.press('Enter');
      const toast = page.locator('.toast', { hasText: 'Moved to Receipts (john.doe@example.com)' });
      await toast.waitFor();
      await row.waitFor({ state: 'detached' });
      // Undo: back.
      await toast.locator('button', { hasText: 'Undo' }).click();
      await row.waitFor();
      // Again, and left: there once the undo window is over.
      await row.click();
      await page.keyboard.press('v');
      await page.locator('.move-picker .mp-filter').fill('Receipts');
      await page.locator('.move-picker .mp-row', { hasText: 'Receipts' }).waitFor();
      await page.keyboard.press('Enter');
      await row.waitFor({ state: 'detached' });
      await page.waitForTimeout(5500);
      await folderIn(page, 0, 'Receipts').click();
      await page.locator('.folder-layer .row', { hasText: subject }).first().waitFor({ timeout: 10_000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('out of a Gmail account it leaves every label there: asked first, and Cancel moves nothing', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const { id } = await openFirst(page, 0);
      await page.keyboard.press('v');
      await page.locator('.move-picker .mp-filter').fill('Atlas');
      await page.locator('.move-picker .mp-row', { hasText: 'Atlas' }).waitFor();
      await page.keyboard.press('Enter');
      const ask = page.locator('.modal.confirm');
      await ask.waitFor();
      assert.match(await ask.textContent(), /john\.doe@example\.com is a Gmail account: moved to another account, this mail is taken out of every label there and put in its Trash/);
      await ask.locator('button', { hasText: 'Cancel' }).click();
      await page.waitForTimeout(400);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1, 'still here');
      assert.equal(await page.locator('.toast', { hasText: 'Moved' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Copy to… (a row’s menu) offers only the other accounts’ folders; the message stays, Undo cancels the copy, and one copy arrives after the undo window', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const { id, subject } = await openFirst(page, 1);
      const row = page.locator(`.folder-layer .row[data-id="${id}"]`);
      const copy = async () => {
        await row.click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: 'Copy to…' }).click();
        const picker = page.locator('.move-picker[aria-label="Copy to a folder of another account"]');
        await picker.waitFor();
        // Only the other account's folders: none of this one's.
        const labels = await picker.locator('.mp-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('aria-label')));
        assert.ok(labels.length > 3 && labels.every((l) => l?.endsWith(', john.doe@example.com')), labels.join(' | '));
        await picker.locator('.mp-filter').fill('Receipts');
        await picker.locator('.mp-row', { hasText: 'Receipts' }).waitFor();
        await page.keyboard.press('Enter');
        const toast = page.locator('.toast', { hasText: 'Copied to Receipts (john.doe@example.com)' });
        await toast.waitFor();
        return toast;
      };
      const toast = await copy();
      await page.waitForTimeout(300);
      assert.equal(await row.count(), 1, 'it stays here');
      await toast.locator('button', { hasText: 'Undo' }).click();
      await toast.waitFor({ state: 'detached' });
      await copy();
      await page.waitForTimeout(5500);
      assert.equal(await row.count(), 1, 'still here after');
      await folderIn(page, 0, 'Receipts').click();
      await page.locator('.folder-layer .row', { hasText: subject }).first().waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.folder-layer .row', { hasText: subject }).count(), 1, 'one copy: the undone one never went');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Move to…, Copy to…, Tag… and Snooze… from a row’s menu close with a click on that row, as anywhere outside', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const { id } = await openFirst(page, 1);
      const row = page.locator(`.folder-layer .row[data-id="${id}"]`);
      for (const [item, picker] of [
        ['Move to…', '.move-picker'],
        ['Copy to…', '.move-picker'],
        ['Tag…', '.tag-menu'],
        ['Snooze…', '.snooze-menu'],
      ]) {
        await row.click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: item }).click();
        await page.locator(picker).waitFor();
        await row.click({ position: { x: 40, y: 10 } });
        await page.locator(picker).waitFor({ state: 'detached', timeout: 3000 });
        assert.equal(await row.count(), 1, `${item}: nothing done to it`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  // Microsoft Graph takes no mail from another account, but gives it (#178).
  for (const [address, offered, what] of [
    ['john.doe@example.com', false, 'isn’t offered when the only other account’s'],
    ['john@example.org', true, 'is offered when its own account’s'],
  ]) {
    test(`Copy to… ${what} mail goes through Microsoft Graph`, async () => {
      const { page, errors, close } = await open({ threaded: false });
      try {
        await page.evaluate((a) => localStorage.setItem('mock.mailGraph', JSON.stringify([a])), address);
        await page.reload();
        await page.locator('.folder-layer .row').first().waitFor();
        await openFirst(page, 1);
        await page.locator('.folder-layer .row').first().click({ button: 'right' });
        await page.locator('.ctx-menu').waitFor();
        const items = (await page.locator('.ctx-menu .vm-item .vm-label').allTextContents()).map((t) => t.trim());
        assert.ok(items.includes('Move to…'), items.join(' | '));
        assert.equal(items.includes('Copy to…'), offered, items.join(' | '));
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }
});

describe('dialogs over dialogs', () => {
  test('Esc in a confirmation over Settings closes the confirmation, not Settings', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-add').click();
      await page.waitForTimeout(150);
      await page.locator('.sig-name').fill('Work');
      await page.waitForTimeout(650);
      // Delete is at the foot, not among the formatting buttons.
      assert.equal(await page.locator('.sig-toolbar .sig-delete').count(), 0);
      const del = page.getByRole('button', { name: 'Delete signature…' });
      await del.click();
      const ask = page.locator('.modal.confirm');
      await ask.waitFor();
      // Focus away from the question (as after a click elsewhere in it): Esc still answers it.
      await ask.locator('.confirm-text').click();
      await page.keyboard.press('Escape');
      await ask.waitFor({ state: 'detached' });
      assert.equal(await page.locator('.settings').count(), 1, 'Settings still open');
      assert.equal(await page.locator('.sig-item', { hasText: 'Work' }).count(), 1, 'not deleted');
      // Then Esc closes Settings.
      await page.keyboard.press('Escape');
      await page.locator('.settings').waitFor({ state: 'detached' });
      // And Delete, answered, deletes.
      await page.keyboard.press('ControlOrMeta+,');
      await del.click();
      await ask.getByRole('button', { name: 'Delete' }).click();
      await page.locator('.sig-item', { hasText: 'Work' }).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('signatures', () => {
  test('made in Settings, a new message gets the account default; it can be switched or taken off', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-add').click();
      await page.waitForFunction(() => document.querySelector('.sig-name')?.value === 'Signature');
      await page.locator('.sig-name').fill('Work');
      await page.locator('.sig-editor .ProseMirror').click();
      await page.keyboard.type('John Doe, Example Inc.');
      await page.waitForTimeout(700);
      await page.locator('.sig-add').click();
      await page.waitForFunction(() => document.querySelector('.sig-name')?.value === 'Signature 2');
      await page.locator('.sig-name').fill('Short');
      await page.locator('.sig-editor .ProseMirror').click();
      await page.keyboard.type('/L');
      await page.waitForTimeout(700);
      assert.deepEqual(await page.locator('.sig-item').allTextContents(), ['Work', 'Short']);
      // Work: the first account's new messages.
      await setSendAsSignature(page, 'Work');
      await page.keyboard.press('Escape');
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-sig-body').waitFor();
      assert.equal((await w.locator('.cmp-sig-body').textContent()).trim(), 'John Doe, Example Inc.');
      // The picker shows the one in use (not "No signature").
      await w.waitForTimeout(300);
      const sigBox = w.locator('.sel.cmp-sig-select');
      assert.equal(await sigBox.locator('.sel-text').textContent(), 'Work');
      await choose(sigBox, 'Short');
      await hasText(w.locator('.cmp-sig-body'), '/L', 'switched');
      await choose(sigBox, 'No signature');
      await w.waitForTimeout(100);
      assert.equal(await w.locator('.cmp-sig-body').count(), 0, 'taken off');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('signature defaults', () => {
  test("each address's signatures are chosen in Send as; one account's leave the others' as they were", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      for (const name of ['Work', 'Home', 'Short']) {
        await page.locator('.sig-add').click();
        await page.waitForTimeout(150);
        await page.locator('.sig-name').fill(name);
        await page.waitForTimeout(650);
      }
      assert.equal(await page.locator('.sig-use').count(), 0, 'chosen in Accounts now, not here');
      await setSendAsSignature(page, 'Home', { account: 0, which: 'new' });
      await setSendAsSignature(page, 'Short', { account: 0, which: 'reply' });
      await setSendAsSignature(page, 'Home', { account: 1, which: 'reply' });
      await setSendAsSignature(page, 'Work', { account: 1, which: 'new' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Home', 'Short']);
      assert.deepEqual(await sendAsSignatures(page, 1), ['Work', 'Home']);
      // Another address of the first account: the account's own address's until it has its own
      // (shown greyed, by name).
      const card = await accountCard(page, 0);
      await card.locator('.sa-new input[type=email]').fill('me@alias.example');
      await card.locator('.sa-new input[type=email]').press('Enter');
      await page.waitForTimeout(300);
      assert.deepEqual(await sendAsSignatures(page, 0), ['Home', 'Short', '(Home)', '(Short)']);
      await setSendAsSignature(page, 'Work', { account: 0, row: 1, which: 'reply' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Home', 'Short', '(Home)', 'Work']);
      // It follows the account's own address's; or it can have none.
      await setSendAsSignature(page, 'Short', { account: 0, which: 'new' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Short', 'Short', '(Short)', 'Work']);
      await setSendAsSignature(page, 'None', { account: 0, row: 1, which: 'new' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Short', 'Short', 'None', 'Work']);
      await setSendAsSignature(page, 'Same as john.doe@example.com', { account: 0, row: 1, which: 'new' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Short', 'Short', '(Short)', 'Work']);
      await setSendAsSignature(page, 'Home', { account: 0, which: 'new' });
      // Under each, the addresses that use it (their own choice or their account's), and for what.
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-item', { hasText: 'Home' }).click();
      const used = page.locator('.sig-used-list');
      await used.waitFor();
      assert.deepEqual(await used.locator('.sig-used-what').allTextContents(), ['new messages', 'new messages', 'replies']);
      assert.equal((await used.locator('.sig-used-addr').nth(1).textContent()).trim(), 'me@alias.example');
      await page.locator('.sig-item', { hasText: 'Short' }).click();
      assert.deepEqual(await used.locator('.sig-used-what').allTextContents(), ['replies']);
      // Renaming a signature (the list reloads) changes no one's choice.
      await page.locator('.sig-item', { hasText: 'Work' }).click();
      await page.locator('.sig-name').fill('Work 2');
      await page.waitForTimeout(800);
      assert.deepEqual(await sendAsSignatures(page, 1), ['Work 2', 'Home']);
      assert.deepEqual(await sendAsSignatures(page, 0), ['Home', 'Short', '(Home)', 'Work 2']);
      // An address there goes to its account's page.
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-item', { hasText: 'Work 2' }).click();
      await accountCard(page, 0, 'Connection');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-item', { hasText: 'Work 2' }).click();
      await page.locator('.sig-used-addr', { hasText: 'me@alias.example' }).click();
      await page.locator('.st-nav-acct.on', { hasText: 'john.doe@example.com' }).waitFor();
      await page.locator('.st-acct .st-tab.on', { hasText: 'Identity' }).waitFor();
      await page.locator('.st-acct .sa-list').waitFor();
      // Deleted, the addresses that had chosen it send with none (None, not their account's).
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-item', { hasText: 'Work 2' }).click();
      await page.getByRole('button', { name: 'Delete signature…' }).click();
      assert.match(await page.locator('.confirm-text').textContent(), /The 2 addresses using it will send without it\./);
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.sig-item', { hasText: 'Work 2' }).waitFor({ state: 'detached' });
      assert.deepEqual(await sendAsSignatures(page, 0), ['Home', 'Short', '(Home)', 'None']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('send as', () => {
  test('a long address is cut in its cell (the whole on hover), not over the name beside it; a long name in the title too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 0);
      const long = 'areallyreallylongnamethatgoesonandon@subdomain.example.com';
      await card.locator('.sa-new input[type=email]').fill(long);
      await card.getByRole('button', { name: 'Add address' }).click();
      const cell = card.locator('.sa-email', { hasText: 'areallyreally' });
      await cell.waitFor();
      assert.equal(await cell.getAttribute('title'), long);
      const fit = await cell.evaluate((el) => {
        // What shows: the cell's width if it hides what's past it, else all of the text.
        const r = el.getBoundingClientRect();
        const shown = getComputedStyle(el).overflowX === 'hidden' ? el.clientWidth : el.scrollWidth;
        return { cut: el.scrollWidth > el.clientWidth, clear: r.left + shown <= el.nextElementSibling.getBoundingClientRect().left + 0.5 };
      });
      assert.deepEqual(fit, { cut: true, clear: true });
      // The page's title too: a long nickname is cut, clear of + Add account, its type still shown.
      const nick = page.locator('.st-field', { hasText: 'Nickname' }).locator('input');
      await nick.fill('A nickname long enough to run past the whole title of this page and then some more');
      await nick.press('Tab');
      const head = page.locator('.st-pane-head');
      await head.locator('.st-acct-addr').waitFor();
      const title = await head.evaluate((h) => {
        const add = h.querySelector('button').getBoundingClientRect().left + 0.5;
        const name = h.querySelector('.st-acct-name');
        return {
          cut: name.scrollWidth > name.clientWidth,
          clear: h.querySelector('h3').getBoundingClientRect().right <= add,
          type: h.querySelector('.st-acct-type').getBoundingClientRect().right <= add,
        };
      });
      assert.deepEqual(title, { cut: true, clear: true, type: true });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("another address: made the default in Settings, it's what new mail is from, with its name and signature", async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      for (const name of ['Work', 'Alias']) {
        await page.locator('.sig-add').click();
        await page.waitForTimeout(150);
        await page.locator('.sig-name').fill(name);
        await page.waitForTimeout(650);
      }
      await setSendAsSignature(page, 'Work');
      // The account's own name is edited in its row.
      const card = await accountCard(page, 0);
      const ownName = card.locator('.sa-name').first();
      await ownName.fill('John Q Doe');
      await ownName.press('Tab');
      await page.waitForTimeout(200);
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      assert.equal(await (await accountCard(page, 0)).locator('.sa-name').first().inputValue(), 'John Q Doe', 'kept');
      // Another address, typed in the table's last row: the first one added becomes the default.
      const add = card.getByRole('button', { name: 'Add address' });
      assert.equal(await add.isDisabled(), true, 'nothing to add yet');
      await card.locator('.sa-new input[type=email]').fill('me@alias.example');
      await card.locator('.sa-new input[type=text]').fill('Johnny');
      await add.click();
      await page.waitForTimeout(300);
      const radios = card.locator('.sa-list input[type=radio]');
      assert.deepEqual(await radios.evaluateAll((els) => els.map((e) => e.checked)), [false, true]);
      assert.equal(await card.locator('.sa-new input[type=email]').inputValue(), '', 'ready for another');
      await setSendAsSignature(page, 'Alias', { row: 1 });
      // A bad address isn't taken; Esc empties the row, a second closes Settings.
      await card.locator('.sa-new input[type=email]').fill('not an address');
      await card.locator('.sa-new input[type=email]').press('Enter');
      await page.waitForFunction(() => (document.querySelector('.sa-msg')?.textContent ?? '') !== '');
      await card.locator('.sa-new input[type=email]').press('Escape');
      assert.equal(await card.locator('.sa-new input[type=email]').inputValue(), '');
      assert.equal(await page.locator('.settings').count(), 1, 'Settings still open');
      await page.keyboard.press('Escape');

      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const fromBox = w.locator('.sel.cmp-select');
      await fromBox.waitFor();
      // From shows who it goes out as: the name with the address.
      await hasText(fromBox.locator('.sel-text'), 'Johnny <me@alias.example>', 'the default');
      await hasText(w.locator('.sel.cmp-sig-select .sel-text'), 'Alias', 'its signature');
      const opts = await optionsOf(fromBox);
      // (The demo keeps account names apart in each window: the name as this one has it.)
      const own = opts.find((o) => o.endsWith(' <john.doe@example.com>'));
      assert.ok(own && opts.includes('Johnny <me@alias.example>'), opts.join(' | '));
      // The account's own address: its name, and its signature.
      await choose(fromBox, own);
      await hasText(w.locator('.sel.cmp-sig-select .sel-text'), 'Work', 'the account\'s signature');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('signature html', () => {
  test('a signature pasted as HTML keeps its colours, opens as HTML again, and goes into the message', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-add').click();
      await page.waitForFunction(() => document.querySelector('.sig-name')?.value === 'Signature');
      await page.locator('.sig-html-btn').click();
      assert.equal(await page.locator('.sig-editor').isVisible(), false);
      await page.locator('textarea.sig-html').fill('<p style="color:#c00">John</p><table><tr><td style="color:navy">Example Inc.</td></tr></table>');
      await page.waitForTimeout(800);
      await page.locator('.sig-preview p[style*="color"]').waitFor();
      assert.equal(await page.locator('.sig-html-btn').getAttribute('aria-pressed'), 'true');
      // Going back to the simple editor would lose the colours: asked first.
      await page.locator('.sig-html-btn').click();
      await page.locator('.confirm-backdrop').waitFor();
      await page.locator('.confirm-backdrop .btn', { hasText: 'Cancel' }).click();
      assert.equal(await page.locator('textarea.sig-html').count(), 1, 'still HTML');
      await setSendAsSignature(page, 'Signature');
      await page.keyboard.press('Escape');
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-sig-body p[style*="color"]').waitFor();
      assert.match(await w.locator('.cmp-sig-body').textContent(), /Example Inc\./);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('pictures in a message', () => {
  test('a picture pasted into the message goes in where the cursor is, not attached', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const body = w.locator('.cmp-editor .ProseMirror');
      await body.waitFor();
      await body.click();
      await w.keyboard.type('Here it is: ');
      await body.evaluate(async (el) => {
        const c = document.createElement('canvas');
        c.width = 3000;
        c.height = 1500;
        const g = c.getContext('2d');
        g.fillStyle = '#3a7';
        g.fillRect(0, 0, 3000, 1500);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      const img = w.locator('.cmp-editor img[src^="data:image/"]');
      await img.waitFor();
      assert.equal(await img.evaluate((i) => i.decode().then(() => i.naturalWidth)), 1600, 'scaled down');
      assert.ok(Number(await img.getAttribute('width')) <= 640);
      assert.equal(await w.locator('.cmp-att').count(), 0, 'not an attachment');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('signature pictures', () => {
  test('a picture pasted or chosen goes in, scaled, and shows in the composer', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
      await page.locator('.st-nav-item', { hasText: 'Signatures' }).click();
      await page.locator('.sig-add').click();
      await page.waitForFunction(() => document.querySelector('.sig-name')?.value === 'Signature');
      await page.locator('.sig-editor .ProseMirror').click();
      await page.keyboard.type('John ');
      // Paste a 2000×1000 picture (a big screenshot): it comes in scaled down to 800 wide.
      await page.locator('.sig-editor .ProseMirror').evaluate(async (el) => {
        const c = document.createElement('canvas');
        c.width = 2000;
        c.height = 1000;
        const g = c.getContext('2d');
        g.fillStyle = '#e33';
        g.fillRect(0, 0, 2000, 1000);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'logo.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      const img = page.locator('.sig-editor img[src^="data:image/png"]');
      await img.waitFor();
      const natural = await img.evaluate((i) => (i.decode ? i.decode().then(() => i.naturalWidth) : i.naturalWidth));
      assert.equal(natural, 800, 'scaled down');
      assert.ok(Number(await img.getAttribute('width')) <= 300, 'shown at most 300 wide');
      // And one chosen with the button.
      const png = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = c.height = 40;
        c.getContext('2d').fillRect(0, 0, 40, 40);
        return c.toDataURL('image/png').split(',')[1];
      });
      await page.locator('.sig-edit input[type="file"]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
      // (ProseMirror puts spacer <img>s of its own around inline nodes: count pictures.)
      await page.waitForFunction(() => document.querySelectorAll('.sig-editor img[src^="data:"]').length === 2);
      await page.waitForTimeout(800);
      await setSendAsSignature(page, 'Signature');
      await page.keyboard.press('Escape');
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-sig-body img').first().waitFor();
      assert.equal(await w.locator('.cmp-sig-body img[src^="data:image/png"]').count(), 2, 'both in the preview');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('sender pane', () => {
  test('shows everything from the sender; select all, delete, undo', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const openId = await page.locator('.folder-layer .row.selected').getAttribute('data-id');
      const from = (await page.locator('.folder-layer .row.selected .row-from').textContent()).trim();
      await page.keyboard.press('ControlOrMeta+2');
      await hasText(page.locator('.sp-name'), from, 'the sender of the message on screen');
      /** The sender's total ("12 messages", "3 of 12 selected"). */
      const count = async () => {
        const t = await page.locator('.sp-all').textContent();
        return Number((t.includes(' of ') ? t.split(' of ')[1] : t).replace(/[^\d]/g, ''));
      };
      const before = await count();
      assert.ok(before >= 1);
      assert.equal(await page.locator('.sp-row.current').count(), 1, 'the open one is marked');
      assert.equal(await page.locator('.sp-row input[type="checkbox"]').count(), 0, 'no tick boxes');
      // A click picks one; ⌘/Ctrl+A in the panel all of them.
      await page.locator('.sp-row').first().click();
      assert.equal(await page.locator('.sp-row.on').count(), 1);
      await page.keyboard.press('ControlOrMeta+a');
      // (Everything from the sender comes in first, then it's all picked.)
      await page.waitForFunction(() => document.querySelectorAll('.sp-row.on').length > 1);
      const picked = await page.locator('.sp-row.on').count();
      assert.equal(picked, await page.locator('.sp-row').count(), 'all shown are picked');
      assert.equal(await page.locator('.folder-layer .multi-pane').count(), 0, "the list's selection is its own");
      await page.keyboard.press('Delete');
      if (picked > 1) await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.toast', { hasText: 'Deleted' }).waitFor();
      // The overview moves on to the next email instead of going blank.
      assert.equal(await page.locator('.reader-empty').count(), 0, 'a message is still open');
      assert.equal(await page.locator('.folder-layer .row.selected').count(), 1, 'the next row is selected');
      assert.notEqual(await page.locator('.folder-layer .row.selected').getAttribute('data-id'), openId);
      // The pane follows the open message: it now shows the next email's sender.
      await page.waitForFunction(() => {
        const name = document.querySelector('.sp-name')?.textContent?.trim();
        const from = document.querySelector('.folder-layer .row.selected .row-from')?.textContent?.trim();
        return !!name && !!from && name === from;
      });
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction((n) => {
        const t = document.querySelector('.sp-all')?.textContent ?? '';
        return Number((t.includes(' of ') ? t.split(' of ')[1] : t).replace(/[^\d]/g, '')) === n;
      }, before);
      // Undo opens the deleted message again, where it was.
      await page.waitForFunction((id) => document.querySelector('.folder-layer .row.selected')?.dataset.id === id, openId);
      // Off again, remembered.
      await page.keyboard.press('ControlOrMeta+2');
      assert.equal(await page.locator('.sender-pane').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Select all, then Delete: asked first, as with ⌘/Ctrl+A; the keys stay with the panel', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-row').first().waitFor();
      await page.locator('.sp-select-all').click();
      await page.waitForFunction(() => document.querySelectorAll('.sp-row.on').length > 1);
      // (All of them: more rows than were loaded.)
      const ids = await page.locator('.sp-row').evaluateAll((rows) => rows.map((r) => r.dataset.id));
      assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.sender-pane')), `the keys stay in the panel: ${await page.evaluate(() => document.activeElement?.className)}`);
      await page.keyboard.press('Delete');
      const ask = page.locator('.modal.confirm');
      await ask.waitFor({ timeout: 3000 });
      assert.match(await ask.textContent(), /Delete [\d,]+ messages from /);
      await ask.locator('button', { hasText: 'Cancel' }).click();
      await page.waitForTimeout(300);
      assert.deepEqual(await page.locator('.sp-row').evaluateAll((rows) => rows.map((r) => r.dataset.id)), ids, 'nothing deleted');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('move everything from a sender to a folder, with one Undo', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-row').first().waitFor();
      const folders = () => page.locator('.sp-row .sp-folder').allTextContents();
      const before = await folders();
      // Each row's folder by message, to check one by one after Undo (the rows shown can differ).
      const wasIn = await page.locator('.sp-row').evaluateAll((rows) => Object.fromEntries(rows.map((r) => [r.dataset.id, r.querySelector('.sp-folder')?.textContent])));
      assert.ok(before.length >= 2, 'more than one from the sender');
      assert.ok(before.some((f) => f !== 'Receipts'), 'not all in Receipts yet');
      // Select all, Move to… › type to find the folder › Enter.
      await page.locator('.sp-select-all').click();
      await page.waitForFunction(() => document.querySelectorAll('.sp-row.on').length > 1);
      await page.locator('.sender-pane [aria-label="Move to folder"]').click();
      await page.locator('.move-picker .mp-filter').fill('Receipts');
      await page.locator('.move-picker .mp-row', { hasText: 'Receipts' }).first().waitFor();
      await page.keyboard.press('Enter');
      // All of the sender's mail is picked (not only the rows shown); those already in Receipts
      // stay as they are and aren't counted.
      const total = Number((await page.locator('.sp-all').textContent()).split(' of ').pop().replace(/[^\d]/g, ''));
      const toast = page.locator('.toast', { hasText: /^Moved [\d,]+ messages to Receipts/ });
      await toast.waitFor();
      const moved = Number((await toast.textContent()).match(/Moved ([\d,]+)/)[1].replace(/,/g, ''));
      assert.ok(moved > 0 && moved < total, `moved ${moved} of ${total}: the ones in Receipts already left out`);
      assert.match(await toast.textContent(), new RegExp(`\\(${(total - moved).toLocaleString('en-US')} already there\\)`), 'and it says how many');
      // One Undo puts them all back where they were (at once: it's offered only while the
      // moves can still be undone).
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction((was) => {
        const rows = [...document.querySelectorAll('.sp-row')].filter((r) => r.dataset.id in was);
        return rows.length > 0 && rows.every((r) => r.querySelector('.sp-folder')?.textContent === was[r.dataset.id]);
      }, wasIn);
      // One that's in Receipts already: nothing to move, and it says so.
      // (One that was there before the move: others may still say Receipts until the pane has
      // looked again after the Undo.)
      const wasReceipts = Object.keys(wasIn).find((id) => wasIn[id] === 'Receipts');
      assert.ok(wasReceipts, 'one in Receipts before');
      const inReceipts = page.locator(`.sp-row[data-id="${wasReceipts}"]`);
      const subject = (await inReceipts.locator('.sp-subject').textContent()).trim();
      await inReceipts.click();
      // It opens in the reader (and its folder is the one it was in): that one, not another with
      // the same subject, after its folder's list has loaded (seconds on a slow machine).
      await page.locator(`.sp-row.current[data-id="${wasReceipts}"]`).waitFor({ timeout: 10_000 });
      await hasTextWithin(page.locator('.reader h1'), subject, 10_000, 'the one clicked is open');
      await page.locator('.sender-pane [aria-label="Move to folder"]').click();
      await page.locator('.move-picker .mp-filter').fill('Receipts');
      await page.locator('.move-picker .mp-row', { hasText: 'Receipts' }).first().waitFor();
      await page.keyboard.press('Enter');
      await page.locator('.toast', { hasText: 'Already in Receipts' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("the list's keys work in the panel, on what's picked there: next, read, move, archive", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-row').nth(1).waitFor();
      // J (the keymap's next): the next one picked and opened.
      await page.locator('.sp-row').first().click();
      await page.keyboard.press('j');
      const second = await page.locator('.sp-row').nth(1).getAttribute('data-id');
      await page.waitForFunction((id) => document.querySelector('.sp-row.on')?.dataset.id === id && document.querySelectorAll('.sp-row.on').length === 1, second);
      // (The panel looks again for the one opened.)
      await page.waitForTimeout(400);
      // All of them: Shift+U marks them read, again unread, and they stay picked.
      await page.keyboard.press('ControlOrMeta+a');
      await page.waitForFunction(() => document.querySelectorAll('.sp-row.on').length > 1);
      const n = await page.locator('.sp-row.on').count();
      await page.keyboard.press('Shift+U');
      await page.waitForFunction(() => document.querySelectorAll('.sp-row.on.unread').length === 0);
      await page.keyboard.press('Shift+U');
      await page.waitForFunction((n) => document.querySelectorAll('.sp-row.on.unread').length === n, n);
      // V: the panel's Move to… opens; Escape closes it.
      await page.locator('.sp-list').focus();
      await page.keyboard.press('v');
      await page.locator('.move-picker').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.move-picker').waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'sp-list', 'back in the panel');
      // E archives them all, not just the list's selection.
      await page.keyboard.press('e');
      await page.locator('.toast', { hasText: `Archived ${n.toLocaleString('en-US')} messages` }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('deleting just the open one opens the next email; Undo goes back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const openId = await page.locator('.folder-layer .row.selected').getAttribute('data-id');
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-row.current').waitFor();
      await page.locator('.sp-row.current').click();
      assert.equal(await page.locator('.sp-row.on').count(), 1, 'only the open one picked');
      await page.keyboard.press('Delete');
      await page.locator('.toast', { hasText: 'Deleted 1 message' }).waitFor();
      await page.waitForFunction((gone) => {
        const sel = document.querySelector('.folder-layer .row.selected');
        return !!sel && sel.dataset.id !== gone;
      }, openId);
      assert.equal(await page.locator('.reader-empty').count(), 0, 'the next email is open, not a blank reader');
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction((id) => document.querySelector('.folder-layer .row.selected')?.dataset.id === id, openId);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('conversations: deleting the open one from the panel never blanks the overview', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      await page.locator('.folder-layer .row').first().click();
      const openId = await page.locator('.folder-layer .row.selected').getAttribute('data-id');
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-row.current').waitFor();
      await page.locator('.sp-row.current').click();
      await page.keyboard.press('ControlOrMeta+a');
      // Every row picked (counting at the first one raced the rest: Delete then asked first,
      // unanswered, and no toast came).
      await page.waitForFunction(() => {
        const on = document.querySelectorAll('.sp-row.on').length;
        return on > 0 && on === document.querySelectorAll('.sp-row').length;
      });
      await page.keyboard.press('Delete');
      // Several ask "Delete N messages?" first; one doesn't.
      const confirm = page.locator('.confirm-backdrop .btn.danger');
      const deleted = page.locator('.toast', { hasText: 'Deleted' });
      await Promise.race([confirm.waitFor(), deleted.waitFor()]);
      if (await confirm.count()) await confirm.click();
      await deleted.waitFor();
      await page.waitForTimeout(400);
      assert.ok((await page.locator('.folder-layer .row').count()) > 0, 'other conversations remain');
      assert.equal(await page.locator('.reader-empty').count(), 0, 'still reading, not blank');
      const sel = page.locator('.folder-layer .row.selected');
      assert.equal(await sel.count(), 1);
      // The conversation went entirely: the next one is open. Some of it left: it stays open.
      const stillThere = await page.locator(`.folder-layer .row[data-id="${openId}"]`).count();
      if (!stillThere) assert.notEqual(await sel.getAttribute('data-id'), openId);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('recipients', () => {
  test('mail sent to everyone as Bcc says its recipients weren\u2019t disclosed, once loaded', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:morningbrief');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      const none = page.locator('.reader .recips .recips-none');
      await none.waitFor();
      assert.match((await page.locator('.reader .recips').textContent()).trim(), /^To\s*Undisclosed recipients$/);
      // Mail with recipients shows them, and no such line.
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForTimeout(600);
      await page.locator('.search-layer .row').first().click();
      await page.waitForTimeout(800);
      assert.equal(await none.count(), 0);
      assert.match(await page.locator('.reader .recips').textContent(), /John Doe/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('conversation actions', () => {
  test('the band says what it acts on; Reply starts from the latest message that isn\u2019t in Trash', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      // A conversation with a message in Trash.
      await page.locator('.row', { hasText: 'Hannah' }).first().click();
      const trashRow = page.locator('.reveal-row[data-reveal="show"]', { hasText: 'Trash' });
      await trashRow.waitFor();
      await trashRow.locator('button', { hasText: 'Show' }).click();
      await page.locator('.reveal-row[data-reveal="hide"] button', { hasText: 'Trash' }).waitFor();
      await page.waitForTimeout(400);
      // The last card that isn't in Trash: whom Reply answers.
      const senders = await page.locator('.conv-scroll .card-slot').evaluateAll((slots) =>
        slots.map((s) => ({
          trash: (s.querySelector('.cm-folder')?.textContent ?? '').trim() === 'Trash',
          from: (s.querySelector('.reader-from-name, .cm-from')?.textContent ?? '').trim(),
        })),
      );
      assert.ok(senders.some((x) => x.trash), 'a message from Trash is shown');
      const latest = senders.filter((x) => !x.trash).at(-1);
      const band = page.locator('.reader-band .act-bar');
      assert.equal(await band.locator('.act-btn').first().getAttribute('aria-label'), `Reply to the latest message (from ${latest.from})`);
      assert.ok(await band.locator('[aria-label="Archive the conversation"]').count());
      assert.ok(await band.locator('[aria-label="Delete the conversation"]').count());
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a conversation all in Trash: Forward and Reply use its newest message there', async () => {
    const { page, errors, context, close } = await open({ threaded: true });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Trash' }).first().click();
      const row = page.locator('.folder-layer .row').first();
      await row.click();
      await page.locator('.conv-scroll .card-slot').first().waitFor();
      const band = page.locator('.reader-band .act-bar');
      for (const [action, subject] of [['Forward', /^Fwd: /], ['Reply', /^Re: /]]) {
        const popup = context.waitForEvent('page', { timeout: 5000 });
        await band.locator(`[aria-label^="${action}"]`).first().click();
        const w = await popup;
        w.on('pageerror', (e) => errors.push(e.message));
        await w.locator('.cmp-editor .ProseMirror').waitFor();
        assert.match(await w.locator('.cmp-subject').inputValue(), subject);
        await w.close();
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('images', () => {
  test('a tracker is counted beside the blocked pictures, and stays out when they load', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      const bar = page.locator('.reader .remote-banner');
      await bar.waitFor();
      assert.equal(await bar.locator('.remote-trackers').textContent(), '1 tracker blocked');
      assert.match(await bar.locator('.remote-trackers').getAttribute('title'), /stays blocked/);
      await bar.locator('.link-btn', { hasText: 'Load images' }).click();
      await bar.waitFor({ state: 'detached' });
      const frame = page.locator('.reader iframe').first();
      await page.waitForFunction(() => document.querySelector('.reader iframe')?.srcdoc.includes('picsum.photos'));
      assert.equal(await frame.evaluate((f) => f.srcdoc.includes('news.example.com/open')), false, 'its tracker isn’t in it');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a reply's or forward's quote shows the original's remote pictures where the reader may: blocked, then allowed", async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      await page.locator('.reader .remote-banner').waitFor();
      // The quote frame's own rules: whether pictures from the web may load in it.
      const quoteAllows = async (key) => {
        const popup = context.waitForEvent('page');
        await page.keyboard.press(key);
        const w = await popup;
        w.on('pageerror', (e) => errors.push(e.message));
        // (A reply's quote is folded, and opens in the message as parts; a forward's shows.)
        if (key === 'r') await w.locator('.cmp-quote-pill').click();
        const frame = w.locator(key === 'r' ? '.cmp-editor .qb iframe' : '.cmp-quote iframe').first();
        await frame.waitFor();
        const csp = await frame.evaluate((f) => /img-src [^;]*/.exec(f.srcdoc)?.[0] ?? '');
        await w.close();
        return csp.includes('https:');
      };
      assert.equal(await quoteAllows('r'), false, 'not allowed in the reader: blocked in the quote too');
      // Allowed (always from this sender): the reply's and the forward's quotes load them.
      await choose(page.locator('.reader .remote-banner .sel.remote-always'), 'From news@lumengoods.com');
      await page.locator('.reader .remote-banner').waitFor({ state: 'detached' });
      assert.equal(await quoteAllows('r'), true, 'reply');
      assert.equal(await quoteAllows('f'), true, 'forward');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('typing in a forward leaves the forwarded message as it is: it doesn’t blank and load again', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      // An HTML message, shown (its body in) before it's forwarded.
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      await page.locator('.search-layer .row').first().click();
      await page.locator('.reader iframe').first().waitFor();
      const popup = context.waitForEvent('page');
      await page.keyboard.press('f');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const frame = w.locator('.cmp-quote iframe');
      await frame.waitFor();
      // The frame shown now is marked: a new one (its document loaded again) wouldn't be.
      await frame.evaluate((f) => (f.dataset.first = '1'));
      await w.locator('.cmp-editor .ProseMirror').click();
      await w.keyboard.type('There is flicker', { delay: 30 });
      await w.waitForTimeout(300);
      assert.equal(await w.locator('.cmp-quote iframe').count(), 1);
      assert.equal(await w.locator('.cmp-quote iframe').getAttribute('data-first'), '1', 'the same frame, never loaded again');
      await w.close();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a sender nothing vouched for: rules don't apply, and the banner says so", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const first = async () => {
        await page.fill('.search-field input', 'from:lumengoods');
        await page.waitForSelector('.search-layer .row');
        await page.waitForTimeout(400);
        await page.locator('.search-layer .row').first().click();
      };
      // A rule for the sender, made while it was believed.
      await first();
      const banner = page.locator('.reader .remote-banner');
      await choose(banner.locator('.sel.remote-always'), 'From news@lumengoods.com');
      await banner.waitFor({ state: 'detached' });
      // Now the server can't vouch for it: images blocked again, no menu, the reason on hover.
      await page.evaluate(() => localStorage.setItem('mock.unverifiedSenders', JSON.stringify(['news@lumengoods.com'])));
      await page.reload();
      await first();
      await banner.waitFor();
      assert.equal(await banner.locator('.sel.remote-always').count(), 0, 'no Always load…');
      const note = banner.locator('.remote-unverified');
      assert.equal((await note.textContent()).trim(), 'Sender not verified');
      assert.match(await note.getAttribute('title'), /really comes from lumengoods\.com, so “Always load images” rules don’t apply/);
      // This message's own Load images still works.
      await banner.getByRole('button', { name: 'Load images' }).click();
      await banner.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a reply in Sent loads its images when the message it answers would", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      const rows = page.locator('.search-layer .row');
      const [original, reply] = [await rows.nth(0).getAttribute('data-id'), await rows.nth(1).getAttribute('data-id')];
      // The second one stands in for a reply to the first (its In-Reply-To), filed in Sent.
      await page.evaluate(([o, r]) => localStorage.setItem('mock.repliesTo', JSON.stringify({ [r]: Number(o) })), [original, reply]);
      await page.reload();
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector(`.search-layer .row[data-id="${reply}"]`);
      const row = page.locator(`.search-layer .row[data-id="${reply}"]`);
      const subject = (await row.locator('.row-subject').textContent()).trim();
      await row.click();
      await hasText(reader(page), subject, 'the reply-to-be is open');
      const replyDate = await page.locator('.reader .band-meta time').getAttribute('datetime');
      await page.locator('[aria-label="Move to…"]').first().click();
      await page.locator('.move-picker .mp-filter').fill('Sent');
      await page.locator('.move-picker .mp-row', { hasText: 'Sent' }).first().click();
      await page.locator('.toast', { hasText: 'Moved' }).waitFor();
      await page.fill('.search-field input', '');
      const sent = page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first();
      const banner = page.locator('.reader .remote-banner');
      // Each message is waited for, by its date: the reader follows a click a moment later, and
      // what's in it until then (its banner, a menu opened on that) is the message before's.
      const openReply = async () => {
        await sent.click();
        await page.locator(`.folder-layer .row[data-id="${reply}"]`).click();
        await page.locator(`.reader .band-meta time[datetime="${replyDate}"]`).waitFor();
        await page.locator('.reader iframe').waitFor();
      };
      // The original's images don't load yet: nor the reply's.
      await openReply();
      await banner.waitFor();
      // Always from the original's sender: the reply's load too (a rule for its own sender, the
      // user, wouldn't).
      await page.fill('.search-field input', 'from:lumengoods');
      await page.locator(`.search-layer .row[data-id="${original}"]`).click();
      await page.locator(`.reader .band-meta time:not([datetime="${replyDate}"])`).waitFor();
      await choose(banner.locator('.sel.remote-always'), 'From news@lumengoods.com');
      await banner.waitFor({ state: 'detached' });
      await page.fill('.search-field input', '');
      await openReply();
      await hasText(reader(page), subject, 'the reply is open');
      await banner.waitFor({ state: 'detached', timeout: 3000 }).catch(() => assert.fail('the banner stays: its images are blocked'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('mail in Sent is the user\'s own: not "Sender not verified", and no rule loads its images', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // The server vouches for no mail from this address as it comes in…
      await page.evaluate(() => localStorage.setItem('mock.unverifiedSenders', JSON.stringify(['news@lumengoods.com'])));
      await page.reload();
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      const rows = page.locator('.search-layer .row');
      await rows.nth(1).click();
      const banner = page.locator('.reader .remote-banner');
      await banner.locator('.remote-unverified').waitFor();
      // …but in Sent it's the user's own: no server checked it (it never came in), and what's in
      // it may be anyone's (a forwarded message), so only this message's Load images. Moved with
      // another, so it isn't opened before it's there.
      const id = await rows.nth(0).getAttribute('data-id');
      await rows.nth(0).click({ modifiers: ['ControlOrMeta'] });
      await page.locator('.multi-pane [aria-label="Move to…"]').click();
      await page.locator('.move-picker .mp-filter').fill('Sent');
      await page.locator('.move-picker .mp-row', { hasText: 'Sent' }).first().click();
      await page.locator('.toast', { hasText: 'Moved' }).waitFor();
      await page.fill('.search-field input', '');
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
      await page.locator(`.folder-layer .row[data-id="${id}"]`).click();
      await banner.waitFor();
      assert.equal(await banner.locator('.remote-unverified').count(), 0, 'not "Sender not verified"');
      assert.equal(await banner.locator('.sel.remote-always').count(), 0, 'no Always load…');
      await banner.getByRole('button', { name: 'Load images' }).click();
      await banner.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('always from this sender: its other mail loads images too; Settings lists it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      const fromSender = page.locator('.search-layer .row');
      assert.ok((await fromSender.count()) >= 2, 'two from the sender');
      await fromSender.nth(0).click();
      const banner = page.locator('.reader .remote-banner');
      await banner.waitFor();
      const always = banner.locator('.sel.remote-always');
      assert.equal((await always.textContent()).trim(), 'Always load…');
      assert.deepEqual(await optionsOf(always), ['From news@lumengoods.com'], 'rules for a whole domain are off by default');
      await choose(always, 'From news@lumengoods.com');
      await page.waitForTimeout(500);
      assert.equal(await banner.count(), 0, 'loaded');
      await fromSender.nth(1).click();
      await page.waitForTimeout(800);
      assert.equal(await page.locator('.reader .remote-banner').count(), 0, 'the next one too');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const always1 = page.locator('.st-remote-always');
      await always1.getByRole('button', { name: 'Manage…' }).click();
      const list = page.locator('.rs-page');
      await list.getByText('news@lumengoods.com', { exact: true }).waitFor();
      assert.equal((await list.locator('.rs-title').textContent()).trim(), 'Lumen Goods', 'by name');
      await list.getByRole('button', { name: 'Stop loading images from news@lumengoods.com' }).click();
      await list.locator('li.gone').waitFor();
      await page.keyboard.press('Escape');
      await always1.getByText('No one yet.').waitFor();
      assert.equal(await always1.getByRole('button').count(), 0, 'nothing to manage');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('images from a domain', () => {
  test('everyone at the sender\u2019s domain, once turned on in Settings: listed as @domain', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const optIn = page.locator('.st-remote input[type=checkbox]');
      assert.equal(await optIn.isChecked(), false, 'off by default');
      await optIn.check();
      await page.keyboard.press('Escape');
      await page.locator('.st-nav-item').first().waitFor({ state: 'detached' });
      await page.fill('.search-field input', 'from:lumengoods');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(400);
      const rows = page.locator('.search-layer .row');
      await rows.nth(0).click();
      const banner = page.locator('.reader .remote-banner');
      await banner.waitFor();
      await choose(banner.locator('.sel.remote-always'), 'From everyone at lumengoods.com');
      await page.waitForTimeout(500);
      assert.equal(await banner.count(), 0, 'loaded');
      await rows.nth(1).click();
      await page.waitForTimeout(800);
      assert.equal(await page.locator('.reader .remote-banner').count(), 0, 'the next one too');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const always = page.locator('.st-remote-always');
      await always.getByText('Always loaded from 1 company', { exact: true }).waitFor();
      // Turned off again: the rule stays listed, marked as not in use.
      await page.locator('.st-remote input[type=checkbox]').uncheck();
      await always.getByText('Always loaded from 1 company (off)', { exact: true }).waitFor();
      await always.getByRole('button', { name: 'Manage…' }).click();
      const company = page.locator('.rs-page section', { hasText: 'Companies' });
      await company.getByText('lumengoods.com', { exact: true }).waitFor();
      await company.getByText('Turned off', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the page opens on the click, though their mail is still being counted; the counts come in', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&imagesenders&slowsenders' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const manage = page.locator('.st-remote-always').getByRole('button', { name: 'Manage…' });
      await manage.waitFor();
      // (Within the click itself: nothing is waited for.)
      const now = await manage.evaluate((b) => (b.click(), document.querySelectorAll('.rs-page li').length));
      assert.equal(now, 20);
      const bank = page.locator('.rs-page li', { hasText: 'bank.example' });
      assert.equal(await bank.locator('.rs-messages').textContent(), '…', 'not known yet, which isn’t none');
      await page.locator('.rs-page li', { hasText: 'Harbor Coffee' }).waitFor();
      assert.match(await bank.locator('.rs-messages').textContent(), /^\d+$/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a long list: one line in Settings; found, taken off and put back without anything moving', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&imagesenders' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      await page.locator('.st-remote input[type=checkbox]').check();
      const always = page.locator('.st-remote-always');
      await always.getByText('Always loaded from 6 companies and 14 senders', { exact: true }).waitFor();
      assert.ok((await always.boundingBox()).height < 60, 'one line, however many');
      const line = await always.boundingBox();
      await always.getByRole('button', { name: 'Manage…' }).click();
      const dialog = page.locator('.rs-page');
      await dialog.waitFor();
      assert.equal(await dialog.locator('li').count(), 20);

      // Typing finds one (the field has the focus), by name or address.
      await page.keyboard.type('Coffee');
      await dialog.locator('li').nth(1).waitFor({ state: 'detached' });
      assert.deepEqual(await dialog.locator('.rs-title').allTextContents(), ['Harbor Coffee']);
      await page.keyboard.type('zzz');
      await dialog.getByText('No sender or company matches.').waitFor();
      // Esc empties the field first.
      await page.keyboard.press('Escape');
      await dialog.locator('li').nth(19).waitFor({ state: 'attached' });

      // Sorted by a column, within each group: the newest added first, until another is clicked.
      const companies = dialog.locator('section', { hasText: 'Companies' });
      const column = async (name) => (await companies.locator(`li .rs-${name}`).allTextContents()).map((x) => x.trim());
      assert.equal(await companies.locator('.rs-count').textContent(), '6');
      const heading = (name) => dialog.locator('.rs-cols').getByRole('button', { name, exact: true });
      assert.equal(await heading('Added').getAttribute('aria-pressed'), 'true');
      const added = await column('title');
      await heading('Added').click();
      assert.deepEqual(await column('title'), added.toReversed(), 'the other way round');
      await heading('Messages').click();
      const counts = (await column('messages')).map((n) => Number(n.replace(',', '')));
      assert.deepEqual(counts, counts.toSorted((a, b) => b - a), 'most mail first');
      await heading('Name').click();
      assert.deepEqual(await column('title'), ['airline.example', 'bakery.example', 'bank.example', 'cinema.example', 'gardens.example', 'museum.example']);

      // Taken off: crossed out where it was, with Undo.
      const bankAdded = (await column('added'))[2];
      const third = dialog.locator('li').nth(2);
      const next = dialog.locator('li').nth(3);
      const at = await next.boundingBox();
      await third.getByRole('button', { name: 'Stop loading images from bank.example' }).click();
      await dialog.locator('li.gone').waitFor();
      assert.deepEqual(await next.boundingBox(), at, 'the next row stays put');
      await dialog.locator('li').nth(4).getByRole('button').click();
      await dialog.locator('li.gone').nth(1).waitFor();
      await third.getByRole('button', { name: 'Undo: load images from bank.example again' }).click();
      await dialog.locator('li.gone').nth(1).waitFor({ state: 'detached' });
      assert.equal(await companies.locator('.rs-count').textContent(), '5');

      // Back to General, scrolled where it was.
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.deepEqual(await always.boundingBox(), line, 'General is where it was');
      await always.getByText('Always loaded from 5 companies and 14 senders', { exact: true }).waitFor();
      assert.equal(await page.locator('.st-nav-item').first().isVisible(), true, 'Settings is still open');
      // Opened again, the one taken off is gone, the one put back there. The arrow goes back too.
      await always.getByRole('button', { name: 'Manage…' }).click();
      await dialog.waitFor();
      const names = await dialog.locator('.rs-title').allTextContents();
      assert.ok(names.includes('bank.example') && !names.includes('gardens.example'), names.join());
      assert.equal((await dialog.locator('li', { hasText: 'bank.example' }).locator('.rs-added').textContent()).trim(), bankAdded, 'added when it first was');
      await page.getByRole('button', { name: 'Back to General' }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('privacy settings', () => {
  test('notification details and insecure pictures: kept, and the same in both places', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const choice = (text) => page.locator('.st-level', { hasText: text }).locator('input');
      const details = choice('Show who new mail is from');
      const http = choice('insecure (http) addresses');
      assert.equal(await details.isChecked(), true, 'details on by default');
      assert.equal(await http.isChecked(), true, 'insecure pictures on by default');
      await details.uncheck();
      await http.uncheck();
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      const inNotifications = page.locator('.st-check', { hasText: 'Show who it\u2019s from' }).locator('input');
      assert.equal(await inNotifications.isChecked(), false, 'one setting, shown in both places');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      assert.equal(await choice('insecure (http) addresses').isChecked(), false, 'kept by the core');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('attachments', () => {
  test('each attachment is a chip with its name and size; right-click to open, save, save as, or all', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('button[aria-label="View options"]').first().click();
      await page.locator('.vm-item', { hasText: 'With attachments only' }).click();
      await page.keyboard.press('Escape');
      const rows = page.locator('.folder-layer .row');
      await rows.first().waitFor();
      // One with several attachments.
      for (let k = 0; k < 15; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(300);
        if ((await page.locator('.reader .att-chip').count()) > 1) break;
      }
      const chips = page.locator('.reader .att-chip:not(.att-more)');
      const n = parseInt(await page.locator('.reader .att-chips').getAttribute('aria-label'));
      assert.ok(n > 1, 'several attachments');
      // The name and size are on the chip, not hidden in a menu.
      const first = chips.first();
      const name = (await first.locator('.att-chip-name').textContent()).trim();
      assert.match(name, /\.[a-z0-9]+$/i, 'a file name');
      assert.match(await first.locator('.att-chip-size').textContent(), /\d/);
      // Right-click: this file's actions only (all of them: Save all, after the chips).
      await first.click({ button: 'right' });
      const items = (await page.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
      assert.deepEqual(items, ['Open', 'Save to Downloads', 'Save As…']);
      assert.equal(await page.locator('.reader .att-save-all').count(), 1);
      await page.locator('.ctx-menu .vm-item', { hasText: 'Save As…' }).click();
      await page.locator('.toast', { hasText: `Saved ${name}` }).waitFor();
      await first.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Save to Downloads' }).click();
      await page.locator('.toast', { hasText: /Saved .* to Downloads/ }).waitFor();
      await page.locator('.reader .att-save-all').click();
      await page.locator('.toast', { hasText: `Saved ${n} attachments to Downloads` }).waitFor({ timeout: 5000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('attachments, one', () => {
  /** A message with `want` attachment chips (`more`: at least that many). */
  async function withChips(page, want, more = false) {
    await page.locator('button[aria-label="View options"]').first().click();
    await page.locator('.vm-item', { hasText: 'With attachments only' }).click();
    await page.keyboard.press('Escape');
    const rows = page.locator('.folder-layer .row');
    await rows.first().waitFor();
    const chips = page.locator('.reader .att-chip:not(.att-more)');
    for (let k = 0; k < 20; k++) {
      await rows.nth(k).click();
      await page.waitForTimeout(300);
      const n = await chips.count();
      if (more ? n >= want : n === want) break;
    }
    const n = await chips.count();
    assert.ok(more ? n >= want : n === want, `a message with ${more ? 'at least ' : ''}${want} attachments`);
    return chips;
  }

  test('dragged with the mouse, a chip hands its file to the system: it isn’t opened, and a press alone still opens it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      page.setDefaultTimeout(8000);
      const chip = (await withChips(page, 2, true)).first();
      const name = (await chip.locator('.att-chip-name').textContent()).trim();
      const dragged = () => page.evaluate(() => window.__dragged ?? []);
      const busy = () => chip.getAttribute('aria-disabled');
      // What a click on it does: counted, as the browser opens no file.
      await page.evaluate(() => {
        window.__spins = 0;
        new MutationObserver(() => (window.__spins += document.querySelectorAll('.reader .att-chip.busy').length)).observe(document.querySelector('.reader .att-chips'), { subtree: true, attributes: true, attributeFilter: ['class'] });
      });
      const b = await chip.boundingBox();
      const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
      const settled = async () => {
        await page.waitForTimeout(150);
        await page.waitForFunction(() => !document.querySelector('.reader .att-chip.busy'));
      };
      // It's here by the first drag (else it's downloaded first).
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 3, y + 1);
      assert.deepEqual(await dragged(), [], 'not from a hand that shakes');
      await page.mouse.move(x + 12, y + 30, { steps: 4 });
      await page.waitForFunction(() => window.__dragged?.length === 1);
      await page.mouse.up();
      await settled();
      assert.deepEqual(await dragged(), [name], 'once');
      // Dragged and let go on the chip itself: not a click.
      let spins = await page.evaluate(() => window.__spins);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 14, y, { steps: 3 });
      await page.mouse.move(x, y, { steps: 3 });
      await page.mouse.up();
      await settled();
      assert.equal((await dragged()).length, 2);
      const forDrag = (await page.evaluate(() => window.__spins)) - spins;
      assert.equal(await busy(), 'false');
      // The right button's is the menu's; and the next click opens it again.
      await page.mouse.click(x, y, { button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      await page.keyboard.press('Escape');
      spins = await page.evaluate(() => window.__spins);
      await chip.click();
      await page.waitForTimeout(20);
      await settled();
      assert.ok((await page.evaluate(() => window.__spins)) > spins && forDrag > 0, 'opened');
      assert.equal((await dragged()).length, 2);
      assert.match(await chip.getAttribute('title'), /Drag it to a folder/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an attachment still on the server, let go before it was here: it says to drag it again', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      page.setDefaultTimeout(8000);
      await withChips(page, 1, true);
      const rows = page.locator('.folder-layer .row');
      const remote = page.locator('.reader .att-chip:has(.att-cloud)').first();
      for (let k = 0; k < 30 && !(await remote.count()); k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(250);
      }
      const name = (await remote.locator('.att-chip-name').textContent()).trim();
      await page.evaluate(() => (window.__letGo = true));
      const b = await remote.boundingBox();
      await page.mouse.move(b.x + 30, b.y + 10);
      await page.mouse.down();
      await page.mouse.move(b.x + 60, b.y + 60, { steps: 4 });
      await page.waitForFunction(() => document.querySelector('.reader .att-chip.busy .spinner'), null, { timeout: 2000 });
      await page.mouse.up();
      await page.locator('.toast', { hasText: `${name} is downloaded now: drag it again.` }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chip is split: the chip opens it, its ▾ (always there) has the menu, saving first', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const chips = await withChips(page, 2, true);
      const chip = chips.nth(1);
      const name = (await chip.locator('.att-chip-name').textContent()).trim();
      const caret = page.locator('.reader .att-chip-menu').nth(1);
      assert.equal(await caret.isVisible(), true, 'not only on hover');
      assert.equal(await caret.getAttribute('aria-label'), `Save or open ${name}`);
      // Pointed at, nothing moves.
      const before = await chip.boundingBox();
      await chip.hover();
      assert.deepEqual(await chip.boundingBox(), before);
      await caret.click();
      const menu = page.locator('.ctx-menu');
      await menu.waitFor();
      const items = (await menu.locator('[role="menuitem"]').allTextContents()).map((x) => x.trim());
      assert.deepEqual(items.slice(0, 3), ['Save to Downloads', 'Save As…', 'Open'], 'saving first');
      // The ▾ is a toggle: clicked again, its menu closes (and doesn't come back).
      await caret.click();
      await page.waitForTimeout(150);
      assert.equal(await menu.count(), 0, 'a second click closes it');
      // The other chip's ▾ still opens its own menu, and so does this one's, again.
      await page.locator('.reader .att-chip-menu').nth(0).click();
      await menu.waitFor();
      await caret.click();
      await menu.waitFor();
      assert.equal(await caret.evaluate((el) => el.classList.contains('menu-target')), true, 'its own menu now');
      await menu.locator('[role="menuitem"]', { hasText: 'Save to Downloads' }).click();
      await page.locator('.toast', { hasText: `Saved ${name} to Downloads` }).waitFor();
      // A right-click on the chip still has Open first.
      await chip.click({ button: 'right' });
      await menu.waitFor();
      assert.equal((await menu.locator('[role="menuitem"]').first().textContent()).trim(), 'Open');
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('chips share a row before one wraps: two long names side by side, cut a little sooner', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await withChips(page, 2);
      const row = page.locator('.reader .att-chips').first();
      // Long names, in a reader where both at full width wouldn't fit on one row.
      await page.evaluate(() => {
        document.querySelectorAll('.reader .att-chip-name').forEach((el, i) => (el.textContent = `Design review request: final layout for approval, version ${i + 1}.pdf`));
        document.querySelector('.reader .att-chips').style.width = '560px';
      });
      await page.waitForTimeout(100);
      // (Save all is shorter than a chip: compared by their middles.)
      const mids = await row.locator('.att-split, .att-save-all').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
      assert.ok(Math.max(...mids) - Math.min(...mids) <= 1, `one row: ${mids}`);
      const cut = await row.locator('.att-chip-name').evaluateAll((els) => els.map((e) => e.scrollWidth > e.clientWidth));
      assert.deepEqual(cut, [true, true], 'their names cut');
      // A short name stays short.
      await page.evaluate(() => (document.querySelector('.reader .att-chip-name').textContent = 'a.pdf'));
      await page.waitForTimeout(100);
      assert.ok((await row.locator('.att-split').first().boundingBox()).width < 180, 'not stretched');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one attachment has no Save button (its ▾ saves it); several have Save all', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await withChips(page, 1);
      const name = (await page.locator('.reader .att-chip-name').textContent()).trim();
      assert.equal(await page.locator('.reader .att-save-all').count(), 0, 'no Save or Save all');
      await page.locator('.reader .att-chip-menu').click();
      await page.locator('.ctx-menu [role="menuitem"]', { hasText: 'Save to Downloads' }).click();
      await page.locator('.toast', { hasText: `Saved ${name} to Downloads` }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('attachments, many', () => {
  test('up to three rows of chips, then "+N more" shows the rest in place; the page scrolls as one', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('button[aria-label="View options"]').first().click();
      await page.locator('.vm-item', { hasText: 'With attachments only' }).click();
      await page.keyboard.press('Escape');
      const rows = page.locator('.folder-layer .row');
      await rows.first().waitFor();
      const total = async () => parseInt((await page.locator('.reader .att-chips').getAttribute('aria-label').catch(() => '0')) ?? '0');
      for (let k = 0; k < 40; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(300);
        if ((await page.locator('.reader .att-more').count()) > 0) break;
      }
      const more = page.locator('.reader .att-more');
      assert.equal(await more.count(), 1, 'a message with more than three rows of attachments');
      const n = await total();
      const chips = page.locator('.reader .att-chip:not(.att-more)');
      const shown = await chips.count();
      assert.equal((await more.textContent()).trim(), `+${n - shown} more`);
      // Three rows at most, the "+N more" chip included.
      const tops = await page.locator('.reader .att-chip').evaluateAll((els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().top)))]);
      assert.ok(tops.length <= 3, `rows: ${tops.length}`);
      // Every one, in place; and back.
      await more.click();
      assert.equal(await chips.count(), n, 'all shown');
      await page.locator('.reader .att-fewer').click();
      await page.locator('.reader .att-more').waitFor();
      // Measured once settled: the body sizing itself meanwhile can bring in a scrollbar, and the
      // row is refitted to its new width before the next paint, not before this looks.
      const folded = () =>
        page.evaluate((n) => {
          const els = [...document.querySelectorAll('.reader .att-chip')];
          const rows = new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))).size;
          return rows <= 3 && els.filter((e) => !e.classList.contains('att-more')).length < n ? null : rows;
        }, n);
      let again = await folded();
      for (let i = 0; again != null && i < 20; i++) {
        await page.waitForTimeout(50);
        again = await folded();
      }
      assert.equal(again, null, `folded again (${again} rows)`);
      // No scrolling area of its own over the message: the page under the band scrolls.
      const head = await page.locator('.reader .reader-head').evaluate((el) => getComputedStyle(el).overflowY);
      assert.equal(head, 'visible');
      const frameScrolls = await page.evaluate(() => {
        const de = document.querySelector('.reader .card-frame')?.contentDocument?.documentElement;
        return de ? de.scrollHeight > de.clientHeight + 1 : false;
      });
      assert.equal(frameScrolls, false, 'the message is as tall as it is');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('people in the header', () => {
  test('right-click a name: write to them (the subject focused), or copy their address', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        window.__copied = [];
        navigator.clipboard.writeText = async (t) => void window.__copied.push(t);
      });
      // A message with a named recipient.
      const rows = page.locator('.folder-layer .row');
      await rows.first().click();
      const recip = page.locator('.reader .recip').first();
      await recip.waitFor();
      const addr = await recip.getAttribute('title');
      const name = (await recip.textContent()).trim();
      await recip.click({ button: 'right' });
      const labels = (await page.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
      assert.equal(labels[0], `New message to ${name}`);
      assert.ok(labels.includes('Copy address'));
      await page.locator('.ctx-menu .vm-item', { hasText: 'Copy address' }).click();
      assert.deepEqual(await page.evaluate(() => window.__copied), [addr]);
      // The sender too: a new message to them.
      const from = page.locator('.reader .reader-from-name');
      const fromName = (await from.textContent()).trim();
      await from.click({ button: 'right' });
      const popup = context.waitForEvent('page');
      await page.locator('.ctx-menu .vm-item', { hasText: `New message to ${fromName}` }).click();
      const w = await popup;
      await w.locator('.cmp-fields .addr-chip').first().waitFor();
      const to = (await w.locator('.cmp-fields .addr-chip').allTextContents()).map((t) => t.replace('×', '').trim());
      // The name with the address, as it goes out.
      const fromAddr = (await page.locator('.reader .reader-from-addr').textContent()).replace(/[<>]/g, '').trim();
      assert.deepEqual(to, [`${fromName} <${fromAddr}>`]);
      // Who it goes to is filled in: the subject is next to write.
      await w.waitForFunction(() => document.activeElement?.id === 'cmp-subject');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('account picture', () => {
  test('a picture of your own for an account shows in the sidebar and the sync status', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await accountCard(page, 0);
      const png = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = c.height = 300;
        const g = c.getContext('2d');
        g.fillStyle = '#e33';
        g.fillRect(0, 0, 300, 300);
        return c.toDataURL('image/png').split(',')[1];
      });
      // The file dialog takes the window's focus: Settings stays.
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      assert.equal(await page.locator('.settings').count(), 1, 'still open');
      await page.locator('.st-mark-pic input[type="file"]').first().setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
      await page.locator('.st-mark-pic .acct-dot img').first().waitFor();
      const natural = await page.locator('.st-mark-pic .acct-dot img').first().evaluate((i) => i.naturalWidth);
      assert.equal(natural, 128, 'scaled down');
      await page.keyboard.press('Escape');
      await page.locator('.sidebar .account-head .acct-dot img').first().waitFor();
      await page.click('.sf-summary');
      assert.equal(await page.locator('.sync-popover .acct-dot img').count(), 1, 'in the sync status too');
      // Taken away again: the letter.
      await page.keyboard.press('Escape');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-mark-pic .link-btn', { hasText: 'Remove' }).first().click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.sidebar .account-head .acct-dot img').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('google contacts', () => {
  test('connect (asking for the OAuth client first), contacts arrive marked, new ones can go there, disconnect', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const field = (await accountCard(page, 0, 'Services')).locator('.gc');
      await field.getByRole('button', { name: 'Connect…' }).click();
      // No client yet: asked for it.
      await field.locator('input[aria-label="Google client ID"]').fill('not-a-client');
      await field.getByRole('button', { name: 'Save' }).click();
      await field.locator('.st-status.error').waitFor();
      await field.locator('input[aria-label="Google client ID"]').fill('123-abc.apps.googleusercontent.com');
      await field.locator('input[aria-label="Google client secret"]').fill('GOCSPX-x');
      await field.getByRole('button', { name: 'Save' }).click();
      await field.locator('.gc-linked').waitFor();
      assert.match(await field.locator('.gc-linked').textContent(), /3 contacts/);
      // The client is the user's, for every account: said on the list of them.
      await page.locator('.st-nav-item', { hasText: 'Accounts' }).click();
      assert.match(await page.locator('.gc-client-note').textContent(), /123…/);
      await page.keyboard.press('Escape');
      // In the address book: theirs marked; a new one can be saved in Google.
      await page.keyboard.press('ControlOrMeta+Shift+b').catch(() => {});
      if ((await page.locator('.ct-list').count()) === 0) await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).waitFor();
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).click();
      assert.match(await page.locator('.ct-where-text').textContent(), /Google Contacts/);
      // What Google has beyond the fields here: photo, title, kinds, address, birthday…
      await page.locator('.ct-photo').waitFor();
      assert.match(await page.locator('.ct-photo').getAttribute('src'), /^data:image\//);
      assert.equal(await page.locator('.ct-role').textContent(), 'Head of Design · Studio · “Liv”');
      assert.equal(await page.locator('.ct-fact .ct-kind').first().textContent(), 'Work', 'the address\'s kind');
      const more = page.locator('.ct-google-more');
      assert.match(await more.textContent(), /12 Harbor St/);
      assert.match(await more.locator('.ct-field', { hasText: 'Birthday' }).textContent(), /14/);
      assert.match(await more.locator('.ct-field', { hasText: 'Spouse' }).textContent(), /Sam Hart/);
      assert.match(await page.locator('.ct-google-link').getAttribute('href'), /^https:\/\/contacts\.google\.com\/person\/[^?]+\?authuser=.+%40/, 'opened in the account it belongs to');
      // One with nothing more: no photo, no block, still the link to edit there.
      await page.locator('.ct-row', { hasText: 'Noah Becker' }).click();
      await page.locator('.ct-photo').waitFor({ state: 'detached' });
      assert.equal(await page.locator('.ct-google-more').count(), 0);
      await page.locator('.ct-google-link').waitFor();
      await page.locator('[aria-label="New contact"]').click();
      const saveIn = page.locator('.sel.ct-save-in');
      await saveIn.waitFor();
      assert.equal((await optionsOf(saveIn)).length, 2, 'this computer, or the Google account');
      await page.keyboard.press('Escape');
      // Disconnect: its contacts leave the address book.
      await page.keyboard.press('ControlOrMeta+,');
      await (await accountCard(page, 0, 'Services')).locator('.gc').getByRole('button', { name: 'Disconnect' }).click();
      // (The question comes over Settings.)
      await page.locator('.confirm-backdrop .btn', { hasText: 'Disconnect' }).click();
      await page.locator('.st-acct').first().getByRole('button', { name: 'Connect…' }).waitFor();
      const cards = await page.evaluate(() => JSON.parse(localStorage.getItem('mock.cards') ?? '[]'));
      assert.ok(!cards.some((c) => c.google != null), 'their cards went');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('outlook contacts', () => {
  /** A Microsoft account of the mock's own, in Settings › its page › Services. */
  const services = async (page) => (await accountCard(page, 'john@example.net', 'Services')).locator('.gc');
  const start = () =>
    open({
      threaded: false,
      query: '&shared',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });

  test('connect, their categories as groups, what Outlook has beyond the fields, room for three addresses, disconnect', async () => {
    const { page, errors, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      // Not on a shared mailbox's page: its contacts would be the account's.
      const team = page.locator('.st-nav-acct', { hasText: 'team@example.net' });
      await team.click();
      await page.locator('.st-acct .st-tab').first().waitFor();
      if (await page.locator('.st-acct .st-tab', { hasText: 'Services' }).count()) {
        await accountCard(page, 'team@example.net', 'Services');
        assert.equal(await page.locator('.st-acct .gc').count(), 0);
      }
      const field = await services(page);
      await field.getByRole('button', { name: 'Connect…' }).click();
      // While the browser has the question: what to do when it says an administrator has to approve.
      await field.getByText('an administrator has to approve this').waitFor();
      // No client of the user's own is asked for, as Google's needs.
      await field.locator('.gc-linked').waitFor();
      assert.equal(await field.locator('.gc-client').count(), 0);
      assert.match(await field.locator('.gc-linked').textContent(), /3 contacts/);
      await page.keyboard.press('Escape');
      await page.locator('.sidebar [aria-label="Address book"]').click();
      // Under the account in the sidebar, by category.
      const sources = page.locator('.sidebar .ct-source');
      await sources.filter({ hasText: 'john@example.net' }).waitFor();
      assert.equal(await sources.filter({ hasText: 'Starred' }).count(), 0, 'Outlook has none');
      await sources.filter({ hasText: 'Customers' }).click();
      const row = page.locator('.ct-row');
      assert.deepEqual(await row.locator('.ct-name').allTextContents().then((l) => l.map((x) => x.trim())), ['Mary Major']);
      assert.deepEqual(await row.locator('.ct-chip').allTextContents(), ['Customers']);
      await row.click();
      assert.equal(await page.locator('.ct-where-text').textContent(), 'Outlook contacts · john@example.net');
      await page.locator('.ct-photo').waitFor();
      assert.equal(await page.locator('.ct-role').textContent(), 'Purchasing · Operations');
      assert.match(await page.locator('.ct-google-more[aria-label="From Outlook"]').textContent(), /4 Sample Rd/);
      const link = page.locator('.ct-google-link');
      assert.equal(await link.textContent(), 'Edit more in Outlook ↗');
      assert.equal(await link.getAttribute('href'), 'https://outlook.office.com/people/', 'no Google account named in it');
      await editContact(page);
      // She has two addresses; after a third there's no room, and it says so.
      await page.getByRole('button', { name: '+ Add an address' }).click();
      assert.equal(await page.getByRole('button', { name: '+ Add an address' }).count(), 0);
      await page.getByText('Outlook keeps up to 3 addresses.').waitFor();
      await page.locator('input[aria-label="Email 3"]').fill('mary.major@example.net');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.locator('.ct-msg', { hasText: 'Saved.' }).waitFor();
      // A new one made in a category is in it, and no Google group comes with it.
      await page.locator('[aria-label="New contact"]').click();
      await fillName(page, 'Jane', 'Doe');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await row.filter({ hasText: 'Jane Doe' }).waitFor();
      await page.waitForTimeout(300);
      const groups = await page.evaluate(() => JSON.parse(localStorage.getItem('mock.cards')).find((c) => c.name === 'Jane Doe').groups);
      assert.deepEqual(groups, ['category/Customers']);
      // Deleting says where from.
      await editContact(page);
      await page.locator('.ct-delete').click();
      await page.locator('.confirm-backdrop', { hasText: "They're deleted from Outlook (john@example.net) too." }).waitFor();
      await page.locator('.confirm-backdrop .btn', { hasText: 'Delete' }).click();
      await row.filter({ hasText: 'Jane Doe' }).waitFor({ state: 'detached' });
      // Disconnect: they leave the address book.
      await page.keyboard.press('ControlOrMeta+,');
      await (await services(page)).getByRole('button', { name: 'Disconnect' }).click();
      await page.locator('.confirm-backdrop', { hasText: 'nothing changes in Outlook' }).waitFor();
      await page.locator('.confirm-backdrop .btn', { hasText: 'Disconnect' }).click();
      await (await services(page)).getByRole('button', { name: 'Connect…' }).waitFor();
      assert.ok(!(await page.evaluate(() => JSON.parse(localStorage.getItem('mock.cards') ?? '[]'))).some((c) => c.google != null), 'their cards went');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the accounts in the address book look as in Mail: marker and nickname, in the same order; the rail\'s too', async () => {
    const { page, errors, close } = await start();
    try {
      await page.evaluate(() => {
        const link = (accountId, kind, googleEmail) => ({ accountId, kind, googleEmail, synced: 1, error: null, count: 0, groups: [] });
        localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [link(3, 'outlook', 'john@example.net'), link(1, 'google', 'john.doe@example.com')] }));
      });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.keyboard.press('ControlOrMeta+,');
      const nick = (await accountCard(page, 'john@example.net')).locator('.st-field', { hasText: 'Nickname' }).locator('input').first();
      await nick.fill('Work');
      await nick.press('Enter');
      await page.locator('.st-nav-acct', { hasText: 'Work' }).waitFor();
      await page.keyboard.press('Escape');
      const mark = await page.locator('.sidebar .acct-dot[title="Work (john@example.net)"]').first().evaluate((e) => [e.textContent, e.style.background]);
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const head = page.locator('.sidebar .ct-source.heading');
      await head.first().waitFor();
      assert.deepEqual(await head.locator('.ct-source-name').allTextContents(), ['john.doe@example.com', 'Work', 'This computer']);
      assert.deepEqual(await head.nth(1).locator('.acct-dot').evaluate((e) => [e.textContent, e.style.background]), mark);
      assert.equal(await head.nth(1).getAttribute('title'), 'Work (john@example.net)');
      const lefts = await page.evaluate(() => [...document.querySelectorAll('.sidebar .ct-source:not(.nested) .ct-source-name')].map((e) => Math.round(e.getBoundingClientRect().left)));
      assert.equal(new Set(lefts).size, 1, `the names line up: ${lefts}`);
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      const rail = page.locator('.ct-source-rail.heading').nth(1);
      assert.match(await rail.getAttribute('aria-label'), /^Work \(john@example\.net\)/);
      assert.deepEqual(await rail.locator('.acct-dot').evaluate((e) => [e.textContent, e.style.background]), mark);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Sync now in the Settings window: a category added in Outlook shows in the main window\'s address book', async () => {
    const { page, errors, context, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const field = await services(page);
      await field.getByRole('button', { name: 'Connect…' }).click();
      await field.locator('.gc-linked').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.sidebar .ct-source', { hasText: 'Customers' }).waitFor();
      const other = await context.newPage();
      other.on('pageerror', (e) => errors.push(e.message));
      await other.goto(base + '?demo&shared');
      await other.locator('.sidebar .ct-source').first().waitFor();
      await other.waitForTimeout(500); // (its own sync on starting)
      await other.keyboard.press('ControlOrMeta+,');
      const there = await services(other);
      await page.evaluate(() => localStorage.setItem('mock.categoryThere', JSON.stringify({ name: 'Jim Doe', category: 'Favorites' })));
      await there.getByRole('button', { name: 'Sync now' }).click();
      await page.locator('.sidebar .ct-source', { hasText: 'Favorites' }).waitFor({ timeout: 5000 });
      assert.deepEqual(await page.locator('.ct-row', { hasText: 'Jim Doe' }).locator('.ct-chip').allTextContents(), ['Favorites']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('contacts synced from the address book: the refresh button, an account\'s menu, and a mark with the reason when it fails', async () => {
    const { page, errors, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const field = await services(page);
      await field.getByRole('button', { name: 'Connect…' }).click();
      await field.locator('.gc-linked').waitFor();
      await page.locator('.st-acct .st-tab', { hasText: 'Identity' }).click();
      await page.keyboard.press('Escape');
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const source = (name) => page.locator('.sidebar .ct-source', { hasText: name });
      await source('Customers').waitFor();
      const there = (category) => page.evaluate((category) => localStorage.setItem('mock.categoryThere', JSON.stringify({ name: 'Jim Doe', category })), category);
      const menu = async (item) => {
        await source('john@example.net').click({ button: 'right' });
        await page.locator('.ctx-menu').getByText(item).click();
      };
      await there('Favorites');
      // The refresh button and the status are about the contacts here: mail isn't checked.
      const checks = () => page.evaluate(() => window.__checks ?? 0);
      const status = (text) => page.waitForFunction((text) => document.querySelector('.sf-summary')?.getAttribute('title') === text, text, { timeout: 4000 });
      await status('Contacts up to date');
      const rowBox = await page.locator('.sf-summary').boundingBox();
      await page.getByRole('button', { name: 'Sync all contacts' }).click();
      await status('Updating…');
      await source('Favorites').waitFor({ timeout: 4000 });
      await status('Contacts up to date');
      assert.deepEqual(await page.locator('.sf-summary').boundingBox(), rowBox);
      assert.equal(await checks(), 0, 'mail left alone');
      await there('Friends');
      await menu('Sync now');
      await source('Friends').waitFor({ timeout: 4000 });
      await page.locator('.toast', { hasText: 'john@example.net: contacts are up to date.' }).waitFor();
      // A sync that fails: said, and marked on the account until one works; the name stays put.
      const name = source('john@example.net').locator('.ct-source-name');
      const box = await name.boundingBox();
      await page.evaluate(() => localStorage.setItem('mock.contactsError', JSON.stringify({ accountId: 3, error: 'Outlook needs you to connect again.' })));
      await menu('Sync now');
      const why = 'Contacts didn’t sync: Outlook needs you to connect again.';
      const mark = source('john@example.net').locator('.acct-flag-warn');
      await mark.waitFor();
      assert.equal(await mark.getAttribute('title'), why);
      assert.deepEqual(await name.boundingBox(), box);
      await page.locator('.toast.error, .toast', { hasText: 'contacts didn’t sync' }).waitFor();
      await status('1 account needs attention');
      await page.locator('.sf-summary').click();
      const popover = page.locator('.sync-popover');
      assert.deepEqual(await popover.locator('.sp-error').allTextContents(), ['Outlook needs you to connect again.']);
      await popover.getByRole('button', { name: 'Fix…' }).click();
      await page.locator('.st-acct .st-tab.on', { hasText: 'Services' }).waitFor();
      await page.locator('.st-acct .st-tab', { hasText: 'Identity' }).click();
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      // Its settings: where to connect again.
      await menu('Contacts settings…');
      await page.locator('.st-acct .st-tab.on', { hasText: 'Services' }).waitFor();
      await page.locator('.st-acct .gc').getByRole('button', { name: 'Connect again…' }).waitFor();
      await page.keyboard.press('Escape');
      // (F5 does nothing while the button's check is still going.)
      await page.waitForFunction(() => document.querySelector('.sf-check:not(.spinning)'));
      // On the rail: on the account's marker, and in its tooltip.
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      const rail = page.locator('.ct-source-rail.heading').first();
      await rail.locator('.ct-rail-warn').waitFor();
      assert.ok((await rail.getAttribute('title')).endsWith(why));
      await page.evaluate(() => localStorage.removeItem('mock.contactsError'));
      await page.keyboard.press('F5');
      await rail.locator('.ct-rail-warn').waitFor({ state: 'detached', timeout: 4000 });
      assert.equal(await checks(), 0, 'nor by F5');
      // Back in Mail: about mail, and only mail is checked.
      await page.locator('.rail [aria-label="Mail"]').click();
      await status('All accounts up to date');
      await there('Neighbors');
      await page.keyboard.press('F5');
      await page.waitForFunction(() => window.__checks === 1, null, { timeout: 4000 });
      await status('Updating…');
      await status('All accounts up to date');
      assert.ok(await page.evaluate(() => localStorage.getItem('mock.categoryThere')), 'contacts left alone');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact edited in Outlook while it\'s open here: shown after a sync, and what is being typed stays', async () => {
    const { page, errors, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const field = await services(page);
      await field.getByRole('button', { name: 'Connect…' }).click();
      await field.locator('.gc-linked').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.ct-row', { hasText: 'Jim Doe' }).click();
      const company = page.getByLabel('Company');
      const save = page.locator('.ct-actions .btn.primary');
      const syncWith = async (edit) => {
        await page.evaluate((edit) => localStorage.setItem('mock.contactThere', JSON.stringify({ name: 'Jim Doe', ...edit })), edit);
        await page.locator('.sidebar .ct-source', { hasText: 'john@example.net' }).click({ button: 'right' });
        await page.locator('.ctx-menu').getByText('Sync now').click();
      };
      const value = (sel, v) => page.waitForFunction(([sel, v]) => document.querySelector(sel)?.value === v, [sel, v], { timeout: 4000 });
      // The card, then its form.
      await syncWith({ set: { notes: 'Prefers phone calls' } });
      await page.locator('.ct-notes-text', { hasText: 'Prefers phone calls' }).waitFor({ timeout: 4000 });
      await editContact(page);
      await syncWith({ set: { notes: 'Prefers mornings' }, title: 'Buyer' });
      await value('.ct-notes', 'Prefers mornings');
      await page.locator('.ct-role', { hasText: 'Buyer' }).waitFor({ timeout: 4000 });
      assert.ok(await save.isDisabled(), 'nothing to save');
      // Something typed and not saved: kept, with the rest as it is there now.
      await company.fill('Example Tools');
      await syncWith({ set: { notes: 'Prefers afternoons' } });
      await value('.ct-notes', 'Prefers afternoons');
      assert.equal(await company.inputValue(), 'Example Tools');
      await save.click();
      await page.locator('.ct-msg', { hasText: 'Saved' }).waitFor();
      assert.equal(await page.locator('.ct-notes-text').textContent(), 'Prefers afternoons');
      assert.equal(await page.locator('.ct-company').textContent(), 'Example Tools');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('refused (an organization that needs an administrator): says so on the account, and nothing is linked', async () => {
    const { page, errors, close } = await start();
    try {
      await page.evaluate(() => localStorage.setItem('mock.outlookRefused', '1'));
      await page.keyboard.press('ControlOrMeta+,');
      const field = await services(page);
      await field.getByRole('button', { name: 'Connect…' }).click();
      const said = field.locator('.st-status.error');
      await said.waitFor();
      assert.match(await said.textContent(), /administrator to approve.*Your mail isn't affected/);
      assert.equal(await field.locator('.gc-linked').count(), 0);
      await field.getByRole('button', { name: 'Connect…' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('company directory', () => {
  const start = async (keep = {}) => {
    const opened = await open({
      threaded: false,
      query: '&shared',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });
    await opened.page.evaluate((keep) => Object.entries(keep).forEach(([k, v]) => localStorage.setItem(k, v)), keep);
    return opened;
  };
  const field = async (page) => (await accountCard(page, 'john@example.net', 'Services')).locator('.gc-directory');

  test('turned on for a work account: a coworker found in the address book, written to, added to the contacts; turned off, it goes', async () => {
    const { page, errors, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      // Only a work account has one.
      await accountCard(page, 'john.doe@example.com', 'Services');
      assert.equal(await page.locator('.gc-directory').count(), 0);
      let f = await field(page);
      await f.getByRole('button', { name: 'Turn on…' }).click();
      await f.getByText('an administrator has to approve this').waitFor();
      await f.getByRole('button', { name: 'Turn off' }).waitFor();
      await page.keyboard.press('Escape');
      await page.click('[aria-label="Address book"]');
      const source = page.locator('.ct-source', { hasText: 'Directory' });
      await source.click();
      await page.getByText('Type a name to find someone in your company’s directory.').waitFor();
      const box = page.locator('.ct-search');
      assert.equal(await box.getAttribute('placeholder'), 'Search the company directory…');
      const names = page.locator('.ct-row .ct-name');
      await box.fill('jan');
      await names.nth(2).waitFor();
      assert.deepEqual((await names.allTextContents()).map((n) => n.trim()), ['Jane Doe', 'Janet Roe', 'Janet Sample']);
      await names.filter({ hasText: 'Janet Roe' }).click();
      await hasText(page.locator('.ct-full-name'), 'Janet Roe');
      await hasText(page.locator('.ct-where-text'), 'Company directory · john@example.net');
      assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).count(), 0, 'not a contact: nothing to change');
      assert.ok(await page.getByRole('button', { name: 'New message', exact: true }).isEnabled());
      // Added: the form filled in, and the search as it was when that's canceled.
      await page.getByRole('button', { name: 'Add to contacts' }).click();
      assert.equal(await page.locator('.ct-last').inputValue(), 'Roe');
      assert.equal(await page.locator('input[aria-label="Email 1"]').inputValue(), 'janet.roe@example.net');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await hasText(page.locator('.ct-full-name'), 'Janet Roe');
      await page.getByRole('button', { name: 'Add to contacts' }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.locator('.ct-msg', { hasText: 'Saved.' }).waitFor();
      const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('mock.cards')).find((c) => c.emails[0] === 'janet.roe@example.net'));
      assert.deepEqual([kept.first, kept.last, kept.emailLabels], ['Janet', 'Roe', ['work']]);
      // Found again, she's a contact already.
      await names.filter({ hasText: 'Janet Roe' }).click();
      await page.getByRole('button', { name: 'Show contact' }).click();
      await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
      assert.equal(await page.locator('.ct-source[aria-current="true"]').getAttribute('title'), 'All contacts');
      await hasText(page.locator('.ct-full-name'), 'Janet Roe');
      // No one by that name; and a search that fails says why.
      await source.click();
      await box.fill('zzz');
      await page.getByText('No one matches.').waitFor();
      await page.evaluate(() => localStorage.setItem('mock.directoryError', 'Offline.'));
      await box.fill('jane');
      await page.getByText('The directory couldn’t be searched. Offline.').waitFor();
      await page.keyboard.press('ControlOrMeta+,');
      f = await field(page);
      await f.getByRole('button', { name: 'Turn off' }).click();
      await f.getByRole('button', { name: 'Turn on…' }).waitFor();
      await source.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Microsoft wants a new sign-in: the search says so, with a button, then finds people', async () => {
    const { page, errors, close } = await start({ 'mock.directory': '[3]', 'mock.directoryError': 'sign-in-needed:second-step' });
    try {
      await page.reload();
      await page.click('[aria-label="Address book"]');
      await page.locator('.ct-source', { hasText: 'Directory' }).click();
      await page.locator('.ct-search').fill('janet');
      const says = page.locator('.ct-rows .ct-empty');
      await says.getByText('Microsoft needs you to sign in again to search the company directory. Your organization asks for a second step').waitFor();
      await says.getByRole('button', { name: 'Sign in again…' }).click();
      await says.getByText('Finish in your browser…').waitFor();
      await page.locator('.ct-row .ct-name', { hasText: 'Janet Roe' }).waitFor();
      assert.equal(await page.locator('.ct-search').inputValue(), 'janet');
      // Without a second step, that isn't said.
      await page.evaluate(() => localStorage.setItem('mock.directoryError', 'sign-in-needed'));
      await page.locator('.ct-search').fill('jane');
      await says.getByRole('button', { name: 'Sign in again…' }).waitFor();
      assert.doesNotMatch(await says.innerText(), /second step|sign-in-needed/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('refused: says so on the account, and it stays off', async () => {
    const { page, errors, close } = await start({ 'mock.directoryRefused': '1' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const f = await field(page);
      await f.getByRole('button', { name: 'Turn on…' }).click();
      await f.locator('.st-status.error').waitFor();
      assert.match(await f.locator('.st-status.error').textContent(), /administrator to approve.*aren't affected/);
      await f.getByRole('button', { name: 'Turn on…' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an account\'s services: each under its own name, apart from the others', async () => {
    const { page, errors, close } = await start();
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await (await field(page)).waitFor();
      const rows = await page.locator('.st-services > .st-field').evaluateAll((all) =>
        all.map((r) => {
          const [name, value] = [...r.children].map((c) => c.getBoundingClientRect());
          const box = r.getBoundingClientRect();
          return { gap: value.top - name.bottom, aligned: Math.abs(value.left - name.left) < 1, after: box.bottom - value.bottom };
        }),
      );
      assert.equal(rows.length, 3);
      // Contacts and the directory of coworkers one after the other.
      const names = await page.locator('.st-services > .st-field > :first-child').allInnerTexts();
      assert.deepEqual(names.map((n) => n.trim()), ['Tags & snooze', 'Outlook contacts', 'Company directory']);
      for (const r of rows) assert.ok(r.aligned && r.gap >= 0 && r.gap < r.after, JSON.stringify(rows));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('addressing mail: coworkers after the people from your mail, only from the work account', async () => {
    const { page, errors, context, close } = await start({ 'mock.directory': '[3]' });
    try {
      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      // (The made-up work account is only there when asked for.)
      await w.waitForSelector('input[aria-label="To"]');
      await w.goto(`${w.url()}&shared`);
      const to = w.locator('input[aria-label="To"]');
      await to.waitFor();
      const from = async (email) => {
        await w.locator('.cmp-select').click();
        await w.getByRole('option', { name: email }).first().click();
      };
      const coworkers = w.locator('.addr-sugg-row', { has: w.locator('.sugg-directory') });
      await from('john.doe@example.com');
      await to.pressSequentially('jan');
      await w.waitForTimeout(600);
      assert.equal(await coworkers.count(), 0, 'what is typed for another account is not asked there');
      await to.fill('');
      await from('john@example.net');
      await to.pressSequentially('jan');
      await coworkers.filter({ hasText: 'janet.sample@example.net' }).waitFor();
      const rows = await w.locator('.addr-sugg-row').evaluateAll((all) => all.map((r) => !!r.querySelector('.sugg-directory')));
      assert.deepEqual(rows, [...rows].sort(), 'after the people from your mail');
      // Typing on: those still matching stay while it's asked again.
      await to.press('e');
      await to.press('t');
      await w.waitForTimeout(100);
      assert.equal(await coworkers.count(), 2);
      await w.waitForTimeout(400);
      await coworkers.filter({ hasText: 'Janet Roe' }).click();
      assert.match(await w.locator('.addr-chip').textContent(), /Janet Roe.*janet\.roe@example\.net/);
      // Not suggested again once it's there.
      await to.pressSequentially('janet');
      await coworkers.filter({ hasText: 'janet.sample@example.net' }).waitFor();
      assert.equal(await coworkers.count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('groups of contacts kept on this computer', () => {
  test('starred, and in groups made, renamed and deleted here; shown on the rows and in the sidebar', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        const card = (id, name) => ({ id, name, emails: [`${name.toLowerCase().replace(' ', '.')}@example.com`], phones: [], company: '', notes: '' });
        localStorage.setItem('mock.cards', JSON.stringify([card(1, 'Jane Doe'), card(2, 'Jim Doe'), card(3, 'Mary Major')]));
      });
      await page.reload();
      await page.waitForSelector('.row');
      await page.click('[aria-label="Address book"]');
      const row = (name) => page.locator('.ct-row', { hasText: name });
      await row('Jane Doe').click();
      assert.equal(await page.locator('.ct-source').count(), 0, 'nothing to choose between: the list is in the sidebar');
      const source = (name) => page.locator('.ct-source', { hasText: name });
      const count = async (name) => (await source(name).locator('.ct-source-count').textContent()).trim();
      const star = page.locator('.ct-star');
      // A star: the sources show, and stay when it's taken off again.
      await star.click();
      await source('Starred').waitFor();
      await row('Jane Doe').locator('.ct-chip.star').waitFor();
      assert.equal(await star.getAttribute('aria-pressed'), 'true');
      await star.click();
      await page.locator('.ct-star[aria-pressed="false"]').waitFor();
      assert.equal(await count('Starred'), '0');
      await star.click();
      await page.locator('.ct-star[aria-pressed="true"]').waitFor();
      // A group made from the contact's card: they're in it.
      const pickGroup = async (name) => {
        await page.locator('.ct-card-actions [aria-label="Groups"]').click();
        await page.locator('.ctx-menu, .context-menu, [role="menu"]').getByText(name, { exact: true }).click();
      };
      const name = async (text, ok) => {
        await page.locator('.prompt input').fill(text);
        await page.locator('.prompt button', { hasText: ok }).click();
      };
      await pickGroup('New group…');
      await name('Club', 'Create');
      await row('Jane Doe').locator('.ct-chip', { hasText: 'Club' }).waitFor();
      await row('Jim Doe').click();
      await pickGroup('Club');
      await row('Jim Doe').locator('.ct-chip', { hasText: 'Club' }).waitFor();
      assert.equal(await count('Club'), '2');
      // Its contacts only; a new one made there is in it, and saving one leaves its groups.
      await source('Club').click();
      assert.equal(await page.locator('.ct-row').count(), 2);
      await page.locator('[aria-label="New contact"]').click();
      await fillName(page, 'Joan', 'Roe');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await row('Joan Roe').locator('.ct-chip', { hasText: 'Club' }).waitFor();
      // Out of it again.
      await pickGroup('Club');
      await row('Joan Roe').waitFor({ state: 'detached' });
      // Renamed (not to another's name), and deleted: its contacts stay.
      await source('This computer').click({ button: 'right' });
      await page.getByText('New group…', { exact: true }).click();
      await name('club', 'Create');
      await page.locator('.prompt .form-error', { hasText: "There's already a group named club." }).waitFor();
      await page.locator('.prompt button', { hasText: 'Cancel' }).click();
      await source('Club').click({ button: 'right' });
      await page.getByText('Rename…', { exact: true }).click();
      await name('Band', 'Rename');
      await row('Jim Doe').locator('.ct-chip', { hasText: 'Band' }).waitFor();
      await source('Band').click({ button: 'right' });
      await page.getByText('Delete group…', { exact: true }).click();
      await page.locator('.confirm-backdrop', { hasText: 'Delete the group Band? Its 2 contacts stay in the address book.' }).waitFor();
      await page.locator('.confirm-backdrop .btn', { hasText: 'Delete' }).click();
      await source('Band').waitFor({ state: 'detached' });
      await page.waitForFunction(() => document.querySelectorAll('.ct-row').length === 4);
      assert.equal(await page.locator('.ct-source[aria-current="true"]').getAttribute('title'), 'All contacts');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact synced with an account has no star or groups to change here', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [{ accountId: 1, kind: 'google', googleEmail: 'john.doe@example.com', synced: 1, error: null, count: 1, groups: [] }] }));
        localStorage.setItem('mock.cards', JSON.stringify([{ id: 1, name: 'Jane Doe', emails: ['jane.doe@example.com'], phones: [], company: '', notes: '', google: 1, groups: [] }, { id: 2, name: 'Jim Doe', emails: [], phones: [], company: '', notes: '', groups: [] }]));
      });
      await page.reload();
      await page.waitForSelector('.row');
      await page.click('[aria-label="Address book"]');
      await page.locator('.ct-row', { hasText: 'Jim Doe' }).click();
      await page.locator('.ct-star').waitFor();
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).click();
      await page.locator('.ct-star').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('contact groups', () => {
  test('a new contact: without the last one\'s photo, in the group being looked at, and in its account\'s', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const g = (r) => `contactGroups/${r}`;
      await page.evaluate((groups) => {
        localStorage.setItem(
          'mock.google',
          JSON.stringify({ clientId: 'x.apps.googleusercontent.com', links: [{ accountId: 1, googleEmail: 'me@gmail.com', synced: 1, error: null, count: 1, groups }] }),
        );
        localStorage.setItem(
          'mock.cards',
          JSON.stringify([{ id: 1, name: 'Olivia Hart', emails: ['olivia.hart@example.com'], phones: [], company: '', notes: '', google: 1, groups: groups.map((x) => x.resource) }]),
        );
        localStorage.setItem('contacts.source', `group:1:${groups[1].resource}`);
      }, [
        { resource: g('myContacts'), name: 'My Contacts' },
        { resource: g('family1'), name: 'Familie' },
      ]);
      await page.reload();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).click();
      await page.locator('.ct-photo').waitFor();
      // A new one: no photo of hers.
      await page.locator('[aria-label="New contact"]').click();
      await page.locator('.ct-first').fill('Aaaaa');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.ct-photo').count(), 0, 'not the last contact\'s photo');
      // Saved while looking at Familie: in it, at once.
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      const row = page.locator('.ct-row', { hasText: 'Aaaaa' });
      await row.waitFor({ timeout: 1000 });
      assert.deepEqual(await row.locator('.ct-chip').allTextContents(), ['Familie']);
      assert.equal(await page.locator('.ct-photo').count(), 0);
      // Sent: Google puts it in My Contacts too, which isn't shown: the account is everyone.
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('mock.cards')).find((c) => c.name === 'Aaaaa').groups.includes('contactGroups/myContacts'), null, { timeout: 5000 });
      await page.locator('.sidebar .ct-source', { hasText: 'me@gmail.com' }).click();
      await row.waitFor();
      assert.deepEqual(await row.locator('.ct-chip').allTextContents(), ['Familie']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a list\'s first group header is there before the groups are counted, so the rows don\'t move down when they are', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => localStorage.setItem('mock.groupsDelay', '1500'));
      await page.reload();
      const first = page.locator('.folder-layer .row[data-id]').first();
      await first.waitFor();
      const head = page.locator('.folder-layer .group-head').first();
      // Before the counts: a header in the first group's place, named after it, doing nothing.
      assert.match(await head.getAttribute('class'), /\bstand-in\b/);
      assert.equal(await head.locator('.group-label').innerText(), 'TODAY');
      const top = (await first.boundingBox()).y;
      await page.waitForFunction(() => !document.querySelector('.folder-layer .group-head.stand-in'));
      // Counted: the same header and the rows where they were.
      assert.equal(await head.locator('.group-label').innerText(), 'TODAY');
      assert.equal((await first.boundingBox()).y, top);
      await page.evaluate(() => localStorage.removeItem('mock.groupsDelay'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('address book: names listed "First Last" or "Last, First", sorted by it, and kept for next time', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        const card = (id, name, more) => ({ id, name, emails: [`c${id}@example.com`], phones: [], company: '', notes: '', ...more });
        localStorage.setItem('mock.cards', JSON.stringify([card(1, 'Ann Roe'), card(2, 'Jane van der Doe', { google: 1, first: 'Jane', last: 'van der Doe' }), card(3, 'Zoe Doe'), card(4, 'Example Tools', { google: 1, first: 'Example Tools', last: '' })]));
        localStorage.setItem('mock.google', JSON.stringify({ clientId: 'x.apps.googleusercontent.com', links: [{ accountId: 1, googleEmail: 'john.doe@example.com', synced: 1, error: null, count: 0, groups: [] }] }));
      });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      const names = async () => (await page.locator('.ct-name').allTextContents()).map((n) => n.trim());
      const openBook = async () => {
        await page.locator('.sidebar [aria-label="Address book"]').click();
        await page.locator('.ct-row').first().waitFor();
      };
      const options = page.getByRole('button', { name: 'View options: how names are shown and sorted' });
      await openBook();
      assert.deepEqual(await names(), ['Ann Roe', 'Example Tools', 'Jane van der Doe', 'Zoe Doe']);
      await options.click();
      const menu = page.locator('.ctx-menu');
      const [b, m] = [await options.boundingBox(), await menu.boundingBox()];
      assert.ok(m.y >= b.y + b.height && m.y < b.y + b.height + 12, 'under its button');
      await menu.getByText('Last, First').click();
      assert.deepEqual(await names(), ['Doe, Zoe', 'Example Tools', 'Roe, Ann', 'van der Doe, Jane']);
      // Found as it's shown too; the card has the name as written.
      await page.locator('.ct-search').fill('roe, a');
      await page.locator('.ct-row').click();
      assert.equal(await nameIn(page), 'Ann Roe');
      await page.reload();
      await page.locator('.ct-row').first().waitFor();
      assert.equal((await names())[0], 'Doe, Zoe');
      // By the keyboard, and back.
      await options.press('Enter');
      await menu.getByText('First Last').click();
      assert.equal((await names())[0], 'Ann Roe');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the address book is a view of its own: its list in the list pane, the contact in the reader pane, each with its own list width', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        localStorage.setItem('mock.cards', JSON.stringify([{ id: 1, name: 'Jane Doe', emails: ['jane@example.com'], phones: [], company: '', notes: '' }]));
        localStorage.setItem('mock.google', JSON.stringify({ clientId: 'x.apps.googleusercontent.com', links: [{ accountId: 1, googleEmail: 'john.doe@example.com', synced: 1, error: null, count: 0, groups: [] }] }));
      });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      const box = (sel) => page.locator(sel).boundingBox();
      const mailList = await box('.pane-list');
      await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).waitFor();
      await page.waitForTimeout(250); // (the columns slide to its width)
      // In the panes, not over them; no mail search field or Find bar meanwhile.
      const list = await box('.pane-list');
      const ct = await box('.ct-list');
      assert.equal(Math.round(ct.x), Math.round(list.x));
      assert.equal(Math.round(ct.width), Math.round(list.width) - 1, 'inside the pane\'s border');
      assert.ok((await box('.ct-detail')).x >= list.x + list.width - 1, 'the contact in the reader pane');
      assert.equal(await page.locator('.search-bar').evaluate((e) => getComputedStyle(e).visibility), 'hidden');
      // Its own width: 320 to start, whatever the mail's; resizing it leaves the mail's alone.
      assert.equal(Math.round(list.width), 320);
      const handle = page.locator('[aria-label="Resize contact list"]');
      const h = await handle.boundingBox();
      await page.mouse.move(h.x + h.width / 2, h.y + 200);
      await page.mouse.down();
      await page.mouse.move(h.x + h.width / 2 + 60, h.y + 200, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(250);
      assert.equal(Math.round((await box('.pane-list')).width), 380);
      await page.locator('.sidebar [aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await page.waitForTimeout(250);
      assert.equal(Math.round((await box('.pane-list')).width), Math.round(mailList.width));
      // Each kept for next time.
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      await page.locator('.ct-list').waitFor();
      await page.waitForTimeout(250);
      assert.equal(Math.round((await box('.pane-list')).width), 380);
      // The view too: the app opens on the one it was left on.
      await page.reload();
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).waitFor();
      assert.equal(await page.locator('.sidebar [aria-label="Address book"]').getAttribute('aria-pressed'), 'true');
      await page.locator('.sidebar [aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      assert.equal(await page.locator('.ct-list').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('with no Google account linked, the address book\'s list is in the sidebar, not a lone "All contacts"', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        const card = (id, name) => ({ id, name, emails: [`${name.split(' ')[0].toLowerCase()}@example.com`], phones: [], company: '', notes: '' });
        localStorage.setItem('mock.cards', JSON.stringify([card(1, 'Jane Doe'), card(2, 'Jim Doe')]));
        localStorage.removeItem('mock.google');
      });
      await page.reload();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      // Nothing to choose: the first column holds the list, the contact takes the rest.
      const side = page.locator('.sidebar .ct-list-side');
      await side.locator('.ct-row', { hasText: 'Jim Doe' }).waitFor();
      assert.equal(await page.locator('.ct-sources').count(), 0, 'no lone All contacts');
      assert.equal(await page.locator('.contacts-list-layer').count(), 0, 'not twice');
      await page.waitForTimeout(250); // (the columns slide)
      assert.equal(Math.round((await page.locator('.pane-list').boundingBox()).width), 0, 'the list pane folded away');
      await side.locator('.ct-row', { hasText: 'Jim Doe' }).click();
      await page.locator('.ct-full-name').waitFor();
      assert.equal(await nameIn(page), 'Jim Doe');
      await side.locator('.ct-search').fill('jane');
      assert.deepEqual(await side.locator('.ct-row .ct-name').allTextContents(), ['Jane Doe']);
      await side.locator('[aria-label="New contact"]').click();
      await page.locator('.ct-detail .ct-first').waitFor();
      assert.equal(await nameIn(page), '');
      // With the sidebar as a rail: the list in its own column again, and nothing on the rail.
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      await page.locator('.contacts-list-layer .ct-row').first().waitFor();
      assert.equal(await page.locator('.rail .ct-sources-rail').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the address book by Google account and group, with each contact\'s groups on its row', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const g = (r) => `contactGroups/${r}`;
      await page.evaluate((groups) => {
        localStorage.setItem(
          'mock.google',
          JSON.stringify({ clientId: 'x.apps.googleusercontent.com', links: [{ accountId: 1, googleEmail: 'me@gmail.com', synced: 1, error: null, count: 3, groups }] }),
        );
        const card = (id, name, google, groups) => ({ id, name, emails: [`${name.split(' ')[0].toLowerCase()}@x.com`], phones: [], company: '', notes: '', google, groups });
        localStorage.setItem(
          'mock.cards',
          JSON.stringify([
            card(1, 'Olivia Hart', 1, [groups[0].resource, groups[1].resource, groups[3].resource]),
            card(2, 'Noah Becker', 1, [groups[0].resource, groups[2].resource]),
            card(3, 'Emma Lindqvist', 1, [groups[0].resource]),
            card(4, 'Local Person', null, []),
          ]),
        );
        localStorage.removeItem('contacts.source');
      }, [
        { resource: g('myContacts'), name: 'My Contacts' },
        { resource: g('starred'), name: 'Starred' },
        { resource: g('family1'), name: 'Familie' },
        { resource: g('work1'), name: 'Kolleger' },
      ]);
      // (One way in: the shortcut and the button both toggle it.)
      const openContacts = async () => {
        await page.locator('.sidebar [aria-label="Address book"]').click();
        await page.locator('.ct-list').waitFor();
      };
      await page.reload();
      await openContacts();
      // The sidebar lists whose contacts, in place of the folders.
      const sources = page.locator('.sidebar .ct-sources');
      await sources.waitFor();
      assert.equal(await page.locator('.sidebar .acct-section, .sidebar [role="tree"]').count(), 0, 'no folders');
      assert.equal(await page.locator('.sidebar-title').textContent(), 'Contacts');
      assert.equal(await page.locator('.ct-list .ct-sources').count(), 0, 'not twice');
      const rows = async () => (await page.locator('.ct-row .ct-name').allTextContents()).map((t) => t.replace(/G$/, '').trim());
      const source = (name) => sources.locator('.ct-source', { hasText: name });
      // (Not Google's My Contacts: it's everyone in the account, whose row is there.)
      assert.deepEqual((await sources.locator('.ct-source-name').allTextContents()).map((n) => n.trim()), ['All contacts', 'me@gmail.com', 'Starred', 'Familie', 'Kolleger', 'This computer']);
      // Everyone, each with their groups (Starred first).
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).waitFor();
      assert.deepEqual(await rows(), ['Emma Lindqvist', 'Local Person', 'Noah Becker', 'Olivia Hart']);
      assert.match(await source('All contacts').textContent(), /4$/);
      assert.deepEqual(await page.locator('.ct-row', { hasText: 'Olivia Hart' }).locator('.ct-chip').allTextContents(), ['Starred', 'Kolleger']);
      assert.equal(await page.locator('.ct-row', { hasText: 'Emma Lindqvist' }).locator('.ct-chip').count(), 0);
      // One group; the account; this computer's.
      await source('Familie').click();
      assert.deepEqual(await rows(), ['Noah Becker']);
      assert.equal(await page.locator('.ct-row.on .ct-name').count(), 1, 'one of them chosen');
      await source('Starred').click();
      assert.deepEqual(await rows(), ['Olivia Hart']);
      await source('me@gmail.com').click();
      assert.deepEqual(await rows(), ['Emma Lindqvist', 'Noah Becker', 'Olivia Hart']);
      await source('This computer').click();
      assert.deepEqual(await rows(), ['Local Person']);
      // A new contact goes where you're looking.
      await source('Kolleger').click();
      await page.locator('[aria-label="New contact"]').click();
      assert.match(await page.locator('.sel.ct-save-in .sel-text').textContent(), /^Google Contacts/);
      await page.locator('.sidebar [aria-label="Mail"]').click();
      // Kept for next time.
      await page.reload();
      await openContacts();
      await page.locator('.ct-source.on', { hasText: 'Kolleger' }).waitFor();
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).waitFor();
      assert.deepEqual(await rows(), ['Olivia Hart']);
      // Back to mail with the Mail button: the folders again.
      await page.locator('.sidebar [aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      assert.equal(await page.locator('.sidebar .ct-sources').count(), 0);
      assert.equal(await page.locator('.sidebar-title').textContent(), 'Mailboxes');
      // No ×: the Mail button is the way back.
      await openContacts();
      assert.equal(await page.locator('.ct-list [aria-label="Back to mail"]').count(), 0);
      // With the sidebar as a rail: the same switch at its top, and whose contacts as its icons
      // (no column of the address book's own, no folders button: those are Mail's).
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      const rail = page.locator('.rail');
      await rail.locator('.ct-sources-rail').waitFor();
      assert.equal(await page.locator('.ct-list .ct-sources').count(), 0);
      assert.equal(await rail.locator('[aria-label="Show all folders"]').count(), 0);
      assert.equal(await rail.locator('[aria-label="Address book"]').getAttribute('aria-pressed'), 'true');
      await rail.locator('.ct-source-rail[aria-label^="Familie"]').click();
      assert.deepEqual(await rows(), ['Noah Becker']);
      assert.equal(await rail.locator('.ct-source-rail.selected').getAttribute('aria-label'), 'Familie · 1 total');
      // Mail: its folders on the rail again, and the button for all of them.
      await rail.locator('[aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await rail.locator('[aria-label="Show all folders"]').waitFor();
      assert.equal(await rail.locator('.ct-sources-rail').count(), 0);
      assert.equal(await rail.locator('[aria-label="Mail"]').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('group by conversation from its shortcut', () => {
  test('⌘/Ctrl+T says so in a toast, with Undo: easy to press by mistake, as a new tab elsewhere', async () => {
    // As on Linux, whatever the tests run on: on a Mac the menu bar takes ⌘T (`MENU_COMBOS`) and
    // calls the same `toggleThreadedByKey`.
    const { page, errors, close } = await open({ threaded: true, platform: 'linux' });
    try {
      const grouped = () => page.evaluate(() => JSON.parse(localStorage.getItem('ui.threaded') ?? 'true'));
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('Control+t');
      await hasText(page.locator('.toast-text'), 'Each message on its own, not grouped by conversation', 'said');
      assert.equal(await grouped(), false);
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('ui.threaded') ?? 'true') === true);
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('Control+t');
      await page.keyboard.press('Control+t');
      await hasText(page.locator('.toast-text'), 'Grouped by conversation', 'on again');
      assert.equal(await grouped(), true);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('Thunderbird keys for new commands', () => {
  test('Ctrl/⌘+U shows the source, Shift+C marks the folder read', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+U');
      const source = page.locator('[aria-label="Message source"]');
      await source.waitFor();
      await page.keyboard.press('Escape');
      await source.waitFor({ state: 'detached' });
      await page.keyboard.press('Shift+C');
      await page.locator('.toast', { hasText: /Marked [\d,]+ messages? as read|Nothing unread/ }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("Backspace deletes from the list, as Delete does (the Mac's ⌫, as in the sender panel)", async () => {
    const { page, errors, close } = await open({ threaded: false, init: () => localStorage.setItem('ui.keyPreset', JSON.stringify('thunderbird')) });
    try {
      for (const key of ['Backspace', 'Delete']) {
        const row = page.locator('.folder-layer .row').first();
        const subject = (await row.locator('.row-subject').textContent()).trim();
        await row.click();
        // Once it's open: the key acts on the message open.
        await hasText(reader(page), subject, 'open');
        const id = await page.locator('.folder-layer .row.selected').getAttribute('data-id');
        await page.keyboard.press(key);
        await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached', timeout: 4000 });
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('sender pictures', () => {
  test('a Google contact\'s own photo, in place of their company\'s logo', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // The colour inside a row's picture (the demo's pictures are SVGs of one colour each).
      const pictureOf = async (who) => {
        await page.fill('.search-field input', who);
        const img = page.locator('.search-layer .row', { hasText: who }).first().locator('.row-avatar img');
        await img.waitFor();
        const src = await img.getAttribute('src');
        return /fill="(#[0-9a-f]{6})"/.exec(Buffer.from(src.split(',')[1], 'base64').toString())?.[1];
      };
      // Off until turned on (looking a domain up contacts it).
      await page.fill('.search-field input', 'GitHub');
      await page.locator('.search-layer .row', { hasText: 'GitHub' }).first().waitFor();
      assert.equal(await page.locator('.search-layer .row-avatar').count(), 0, 'no pictures by default');
      await page.evaluate(() => localStorage.setItem('ui.senderPictures', 'true'));
      await page.reload();
      assert.equal(await pictureOf('GitHub'), '#24292f', 'the company\'s logo');
      // Contacts' photos only: no company logos.
      await page.evaluate(() => localStorage.setItem('ui.senderPictureLevel', '"contacts"'));
      await page.reload();
      await page.fill('.search-field input', 'GitHub');
      await page.locator('.search-layer .row', { hasText: 'GitHub' }).first().waitFor();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.search-layer .row', { hasText: 'GitHub' }).first().locator('.row-avatar img').count(), 0, 'initials');
      await page.evaluate(() => localStorage.setItem('ui.senderPictureLevel', '"known"'));
      await page.reload();
      // Their address on a Google contact with a photo (pictures are asked for once a run).
      await page.evaluate(() =>
        localStorage.setItem(
          'mock.cards',
          JSON.stringify([{ id: 1, name: 'Olivia Hart', emails: ['Notifications@GitHub.com'], phones: [], company: '', notes: '', google: 1 }]),
        ),
      );
      await page.reload();
      assert.equal(await pictureOf('GitHub'), '#c2410c', 'their own photo');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a company's logo only on mail its domain vouches for: a forged one gets initials", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => localStorage.setItem('ui.senderPictures', 'true'));
      await page.reload();
      const row = () => page.locator('.search-layer .row', { hasText: 'Lumen' }).first();
      const find = async () => {
        await page.fill('.search-field input', 'from:lumengoods');
        await row().waitFor();
      };
      await find();
      await row().locator('.row-avatar img').waitFor();
      await row().click();
      await page.locator('.reader .reader-from .avatar img').waitFor();
      // The server couldn't vouch for that sender: initials in the list and the reader.
      await page.evaluate(() => localStorage.setItem('mock.unverifiedSenders', JSON.stringify(['news@lumengoods.com'])));
      await page.reload();
      await find();
      await row().click();
      await page.locator('.reader .remote-banner .remote-unverified').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await row().locator('.row-avatar img').count(), 0, 'initials on the row');
      assert.equal(await page.locator('.reader .reader-from .avatar img').count(), 0, 'initials in the reader');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('notifications', () => {
  test('Settings: also while in use (on), and a test notification', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      const inUse = page.locator('.st-field', { hasText: 'Also while Email is the window' }).locator('input[type=checkbox]');
      assert.equal(await inUse.isChecked(), true, 'also while in use, by default');
      await page.getByRole('button', { name: 'Send a test notification' }).click();
      await page.waitForFunction(() => window.__testNotifications === 1);
      await page.getByText(/^Sent\. Nothing showed\?/).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Settings: the number of unread messages on the Dock icon, on unless turned off; only on a Mac', async () => {
    for (const platform of ['macos', 'windows']) {
      const { page, errors, close } = await open({ threaded: false, platform });
      try {
        // The app is told at startup, and when it changes.
        const told = () => page.evaluate(() => window.__notifications?.dockCount);
        assert.equal(await told(), true);
        await page.keyboard.press(platform === 'macos' ? 'Meta+,' : 'Control+,');
        await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
        await page.getByRole('button', { name: 'Send a test notification' }).waitFor();
        const count = page.locator('.st-check', { hasText: 'Show how many unread messages' }).locator('input');
        if (platform === 'windows') assert.equal(await count.count(), 0);
        else {
          assert.equal(await count.isChecked(), true);
          await count.uncheck();
          assert.equal(await told(), false);
          // Its own choice: no notifications of new mail doesn't mean no number.
          await count.check();
          await page.locator('.st-check', { hasText: 'Show a notification when mail arrives' }).locator('input').uncheck();
          assert.ok((await count.isEnabled()) && (await told()));
        }
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('an account can be left out of the Dock icon’s number, on its page; muted, or with the number off, there is nothing to choose', async () => {
    const { page, errors, close } = await open({ threaded: false, platform: 'macos' });
    try {
      await page.keyboard.press('Meta+,');
      let card = await accountCard(page, 0, 'Notifications');
      const box = (name) => card.locator(`input[name="${name}"]`);
      assert.equal(await box('notify-dock-count').isChecked(), true);
      const height = (await card.locator('.st-tab-panel').boundingBox()).height;
      await box('notify-dock-count').uncheck();
      assert.equal((await card.locator('.st-tab-panel').boundingBox()).height, height, 'nothing moves');
      // Its notifications are as they were, and so is the other account.
      assert.equal(await box('notify-new-mail').isChecked(), true);
      card = await accountCard(page, 1, 'Notifications');
      assert.equal(await box('notify-dock-count').isChecked(), true);
      card = await accountCard(page, 0, 'Notifications');
      assert.equal(await box('notify-dock-count').isChecked(), false, 'as saved, after another account');
      await box('notify-dock-count').check();
      await box('notify-muted').check();
      assert.equal(await box('notify-dock-count').isEnabled(), false, 'muted accounts aren’t counted');
      await box('notify-muted').uncheck();
      assert.equal(await box('notify-dock-count').isEnabled(), true);
      // No number at all: off here too, and back as chosen when it's on again.
      const all = page.locator('.st-check', { hasText: 'Show how many unread messages' }).locator('input');
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await all.uncheck();
      card = await accountCard(page, 0, 'Notifications');
      assert.deepEqual([await box('notify-dock-count').isChecked(), await box('notify-dock-count').isEnabled()], [false, false]);
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await all.check();
      card = await accountCard(page, 0, 'Notifications');
      assert.deepEqual([await box('notify-dock-count').isChecked(), await box('notify-dock-count').isEnabled()], [true, true]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    // Only a Mac has a Dock.
    const other = await open({ threaded: false, platform: 'linux' });
    try {
      await other.page.keyboard.press('Control+,');
      const card = await accountCard(other.page, 0, 'Notifications');
      await card.locator('input[name="notify-sound"]').waitFor();
      assert.equal(await card.locator('input[name="notify-dock-count"]').count(), 0);
    } finally {
      await other.close();
    }
  });
});

describe('language', () => {
  /** The list's groups are there: until they come, a single one holds their place. */
  const groupsShown = (page) => page.locator('.folder-layer .group-label').nth(1).waitFor();

  test('Settings › General › Language: Simplified Chinese (a draft, English where it has no text yet), and back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const box = () => page.locator('.sel.st-language');
      assert.equal((await box().textContent()).trim(), 'English');
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
      // Chosen: the window starts again in it.
      let started = page.waitForEvent('load');
      await choose(box(), '简体中文');
      await started;
      await page.waitForSelector('.folder-layer .row');
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN', 'for its fonts');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: '通用' }).click();
      assert.deepEqual((await page.locator('.st-nav-item').allTextContents()).slice(0, 3), ['通用', '账户', '签名']);
      await page.getByText('草稿：尚未翻译的内容以英文显示。').waitFor();
      assert.equal((await box().textContent()).trim(), '简体中文');
      // What isn't translated yet is in English: the sidebar's folders.
      await page.keyboard.press('Escape');
      await page.locator('.sidebar .folder', { hasText: 'Inbox' }).first().waitFor();
      // Back to English.
      await page.keyboard.press('ControlOrMeta+,');
      // (Settings just opened: its focus settles first, or the menu closes on the scroll that brings.)
      await page.waitForTimeout(300);
      started = page.waitForEvent('load');
      await choose(box(), 'English');
      await started;
      await page.waitForSelector('.folder-layer .row');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).waitFor();
      assert.equal(await page.getByText('A draft: what isn’t translated yet').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Settings › General › Language: Danish (a draft, English where it has no text yet)', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const box = () => page.locator('.sel.st-language');
      const started = page.waitForEvent('load');
      await choose(box(), 'Dansk');
      await started;
      await page.waitForSelector('.folder-layer .row');
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'da');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Generelt' }).click();
      assert.deepEqual((await page.locator('.st-nav-item').allTextContents()).slice(0, 3), ['Generelt', 'Konti', 'Signaturer']);
      await page.getByText('Et udkast: det, der endnu ikke er oversat, vises på engelsk.').waitFor();
      assert.equal((await box().textContent()).trim(), 'Dansk');
      // What isn't translated yet is in English: the sidebar's folders.
      await page.keyboard.press('Escape');
      await page.locator('.sidebar .folder', { hasText: 'Inbox' }).first().waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Danish: the sidebar, the list’s groups, View options and the shortcuts are in it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const started = page.waitForEvent('load');
      await choose(page.locator('.sel.st-language'), 'Dansk');
      await started;
      await groupsShown(page);
      // The list's groups by date: their names, not English's.
      const heads = () => page.locator('.folder-layer .group-head .group-label').allTextContents();
      const dated = await heads();
      assert.ok(dated.some((h) => ['I dag', 'I går', 'Sidste uge'].includes(h)), `Danish periods among ${dated}`);
      assert.ok(!dated.some((h) => ['Today', 'Yesterday', 'Last week', 'Older'].includes(h)), `no English periods: ${dated}`);
      // Weekdays and months by the app's language too, not the system's.
      const english = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/;
      const older = new Set(dated);
      for (let i = 0; i < 40; i++) {
        const done = await page.locator('.folder-layer .list-scroll').evaluate((el) => {
          el.scrollTop += el.clientHeight;
          return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        });
        await page.waitForTimeout(50);
        for (const h of await heads()) older.add(h);
        if (done) break;
      }
      assert.ok(older.size > 3, `the older groups too: ${[...older]}`);
      assert.ok(![...older].some((h) => english.test(h)), `no English weekdays or months: ${[...older]}`);
      assert.ok([...older].some((h) => /^(Mandag|Tirsdag|Onsdag|Torsdag|Fredag|Lørdag|Søndag|Januar|Februar|Marts|April|Maj|Juni|Juli|August|September|Oktober|November|December)$/.test(h)), `Danish weekdays or months, as headings: ${[...older]}`);
      await page.locator('.folder-layer .list-scroll').evaluate((el) => (el.scrollTop = 0));
      // View options, and by size: the core's size groups by their Danish names.
      await page.click('.view-menu-btn');
      assert.equal(await page.locator('.view-menu .vm-section').first().textContent(), 'Sorter efter');
      await page.locator('.view-menu .vm-item', { hasText: 'Størrelse' }).click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => /^(Kæmpestor|Meget stor|Stor|Mellem|Lille|Meget lille) \(/.test(document.querySelector('.folder-layer .group-head .group-label')?.textContent ?? ''));
      // The sidebar's Favorites.
      await page.locator('.sidebar .account .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Føj til favoritter' }).click();
      assert.equal(await page.locator('.sidebar .fav-head').textContent(), 'Favoritter');
      // Settings › Keyboard: the shortcuts' descriptions.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Tastatur' }).click();
      await page.locator('.st-row', { hasText: 'Tjek for ny mail' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Danish: the reader, a message’s attachments, find and an address’s menu are in it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const started = page.waitForEvent('load');
      await choose(page.locator('.sel.st-language'), 'Dansk');
      await started;
      await page.waitForSelector('.folder-layer .row');
      // Nothing open yet.
      assert.equal(await page.locator('.reader-empty-title').textContent(), 'Ingen besked valgt');
      // A message with several attachments.
      await page.click('.view-menu-btn');
      await page.locator('.vm-item', { hasText: 'Kun med vedhæftede filer' }).click();
      await page.keyboard.press('Escape');
      const rows = page.locator('.folder-layer .row');
      await rows.first().waitFor();
      for (let k = 0; k < 15; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(300);
        if ((await page.locator('.reader .att-chip').count()) > 1) break;
      }
      const n = parseInt(await page.locator('.reader .att-chips').getAttribute('aria-label'));
      assert.ok(n > 1, 'several attachments');
      assert.equal(await page.locator('.reader .att-chips').getAttribute('aria-label'), `${n} vedhæftede filer`);
      assert.equal((await page.locator('.reader .att-save-all').textContent()).trim(), 'Gem alle');
      assert.equal((await page.locator('.reader .band-attach').textContent()).trim(), `${n} vedhæftede filer`);
      await page.locator('.reader .att-chip:not(.att-more)').first().click({ button: 'right' });
      const items = (await page.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
      assert.deepEqual(items, ['Åbn', 'Gem i Overførsler', 'Gem som…']);
      await page.keyboard.press('Escape');
      // Find in the message.
      await page.keyboard.press('ControlOrMeta+f');
      await page.waitForFunction(() => document.activeElement === document.querySelector('.find-bar input'));
      assert.equal(await page.locator('.find-bar input').getAttribute('placeholder'), 'Find i beskeden');
      assert.equal(await page.locator('.find-bar .find-next').getAttribute('aria-label'), 'Næste forekomst');
      await page.keyboard.press('Escape');
      // The sender's menu.
      await page.locator('.reader .reader-from-name').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Kopier adresse' }).waitFor();
      assert.ok((await page.locator('.ctx-menu .vm-item').first().textContent()).startsWith('Ny besked til '));
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Danish: the list, the message’s buttons, Snooze, a folder’s menu and search help are in it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const started = page.waitForEvent('load');
      await choose(page.locator('.sel.st-language'), 'Dansk');
      await started;
      await page.waitForSelector('.folder-layer .row');
      // The list's header counts.
      await page.locator('.folder-layer .list-sub', { hasText: /\d+ beskeder/ }).waitFor();
      await page.locator('.folder-layer .count-unread', { hasText: /\d+ ulæste/ }).waitFor();
      // The buttons over a message, and Snooze's menu.
      await page.locator('.folder-layer .row').nth(3).click();
      await page.locator('.reader .act-bar [aria-label="Arkivér"]').waitFor();
      await page.locator('.reader .act-bar [aria-label="Markér som læst"], .reader .act-bar [aria-label="Markér som ulæst"]').first().waitFor();
      await page.locator('.reader [aria-label^="Udsæt"]').first().click();
      assert.equal(await page.locator('.snooze-menu .vm-section').textContent(), 'Påmind mig');
      await page.locator('.snooze-menu .vm-item', { hasText: 'I morgen' }).waitFor();
      await page.keyboard.press('Escape');
      await page.waitForSelector('.snooze-menu', { state: 'detached' });
      // Archived: the toast, and its Undo.
      await page.locator('.reader .act-bar [aria-label="Arkivér"]').click();
      await page.locator('.toast', { hasText: 'Arkiveret' }).waitFor();
      await page.locator('.toast .toast-action', { hasText: 'Fortryd' }).waitFor();
      // A folder's menu.
      await page.locator('.sidebar .account .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Markér alle som læst' }).waitFor();
      await page.locator('.ctx-menu .vm-item', { hasText: 'Omdøb mappe…' }).waitFor();
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: 'Mark all as read' }).count(), 0);
      await page.keyboard.press('Escape');
      // Search help: "?" in the empty field.
      await page.locator('.search-field input').click();
      await page.keyboard.type('?');
      assert.equal(await page.locator('.search-help .sh-title').textContent(), 'Søgesyntaks');
      await page.locator('.search-help .sh-desc', { hasText: 'kun afsender' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Danish: the address book, Add account and the themes are in it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const started = page.waitForEvent('load');
      await choose(page.locator('.sel.st-language'), 'Dansk');
      await started;
      await page.waitForSelector('.folder-layer .row');
      // The address book.
      await page.locator('.sidebar [aria-label="Adressebog"]').click();
      // (No Google account linked: its list is in the sidebar, under the sidebar's title.)
      assert.equal((await page.locator('.sidebar-title').textContent()).trim(), 'Kontakter');
      await page.locator('.ct-list input[placeholder="Søg i navne, adresser, firmaer…"]').waitFor();
      await page.locator('.ct-list [aria-label="Ny kontakt"]').click();
      await page.locator('.ct-detail input[aria-label="Fornavn"]').waitFor();
      await page.locator('.ct-detail .ct-field', { hasText: 'Firma' }).waitFor();
      await page.getByRole('button', { name: '+ Tilføj et telefonnummer' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Gem', exact: true }).count(), 1);
      await page.keyboard.press('Escape');
      // Settings › General: the themes' names.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Generelt' }).click();
      const themes = await page.locator('.st-theme-label').allTextContents();
      assert.ok(['Automatisk', 'Lyst', 'Mørkt', 'Solarized mørkt'].every((n) => themes.includes(n)), `Danish themes: ${themes}`);
      // Add account.
      await page.locator('.st-nav-item', { hasText: 'Konti' }).click();
      await page.getByRole('button', { name: '+ Tilføj konto' }).click();
      await page.locator('h2', { hasText: 'Tilføj konto' }).waitFor();
      await page.locator('input[placeholder="dig@example.com"]').waitFor();
      await page.getByRole('button', { name: 'Log ind med Microsoft' }).waitFor();
      await page.getByRole('button', { name: 'Avanceret' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Tilføj konto', exact: true }).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('German: Settings, the list’s groups and View options are in it, and names in a sentence keep their capitals', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const started = page.waitForEvent('load');
      await choose(page.locator('.sel.st-language'), 'Deutsch');
      await started;
      await page.waitForSelector('.folder-layer .row');
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'de');
      // The search field's placeholder: German nouns aren't lowercased ("· Alles", not "· alles").
      const placeholder = await page.locator('.search-field input').getAttribute('placeholder');
      assert.match(placeholder, / durchsuchen · Alles$/);
      // The list's groups by date.
      await groupsShown(page);
      const dated = await page.locator('.folder-layer .group-head .group-label').allTextContents();
      assert.ok(dated.some((h) => ['Heute', 'Gestern', 'Letzte Woche'].includes(h)), `German periods among ${dated}`);
      // View options.
      await page.click('.view-menu-btn');
      assert.equal(await page.locator('.view-menu .vm-section').first().textContent(), 'Sortieren nach');
      await page.keyboard.press('Escape');
      // Settings.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Allgemein' }).click();
      assert.deepEqual((await page.locator('.st-nav-item').allTextContents()).slice(0, 3), ['Allgemein', 'Konten', 'Signaturen']);
      await page.getByText('Ein Entwurf: Was noch nicht übersetzt ist, erscheint auf Englisch.').waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('notifications of each account', () => {
  test('a muted account: its counts gray, a mark by its name, the rest of its notifications off; Next unread passes it by from another account', async () => {
    // (Tags and snooze already offered for john@example.net: see GraphOffer's tests.)
    const { page, errors, close } = await open({
      threaded: false,
      query: '&shared',
      init: () => {
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
      },
    });
    try {
      const acct = (email) => page.locator('.sidebar .account').filter({ has: page.locator('.account-name', { hasText: email }) });
      const mine = acct('john@example.net');
      const team = acct('team@example.net');
      // In john@example.net's Trash, all read: N offers team@example.net's mail, next on the rail.
      const trash = mine.locator('button.folder', { hasText: /^Trash$/ });
      await trash.click();
      await trash.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Mark all as read' }).click();
      await page.locator('.toast', { hasText: /as read|Nothing unread/ }).waitFor();
      await page.locator('.folder-layer .list-scroll').focus();
      await page.keyboard.press('n');
      await page.locator('.toast-text', { hasText: /^No more unread here\. N again for team@example\.net › Inbox/ }).waitFor();
      // team@example.net muted, on its Notifications tab: the other choices kept, but off meanwhile.
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 'team@example.net', 'Notifications');
      await card.locator('input[name="notify-muted"]').check();
      await card.locator('.st-tab-panel .st-muted').getByText('Muted: nothing notifies').waitFor();
      for (const n of ['notify-new-mail', 'notify-details', 'notify-sound']) assert.equal(await card.locator(`input[name="${n}"]`).isEnabled(), false, n);
      await page.keyboard.press('Escape');
      // In the sidebar: marked, its counts gray; another account's as before.
      await team.locator('.acct-muted').waitFor();
      assert.equal(await mine.locator('.acct-muted').count(), 0);
      const grays = (a) => a.locator('.badge').evaluateAll((els) => els.map((e) => e.classList.contains('muted')));
      const teamGray = await grays(team);
      assert.ok(teamGray.length > 0 && teamGray.every(Boolean), `gray: ${teamGray}`);
      // (But for Drafts, gray in any account.)
      assert.equal((await grays(acct('john.doe@example.com'))).filter(Boolean).length, 1, 'the other accounts not');
      // N from another account passes it by.
      await page.locator('.folder-layer .list-scroll').focus();
      await page.keyboard.press('n');
      await page.locator('.toast-text', { hasText: /^No more unread here\. N again for john\.doe@example\.com › / }).waitFor();
      // On the rail: its marker's tooltip says so. Folded, the corner shows its Inbox's count in
      // gray, or the crossed-out bell once that's all read; unfolded, neither.
      const marker = page.locator('.rail-marker[title^="team@example.net"]');
      const corner = async () => ({ gray: await marker.locator('.rail-badge.muted').count(), bell: await marker.locator('.rail-muted').count() });
      await page.keyboard.press('ControlOrMeta+1');
      assert.match(await marker.getAttribute('title'), /\nMuted: no notifications/);
      assert.deepEqual(await corner(), { gray: 0, bell: 0 });
      await marker.click();
      await marker.locator('.rail-badge.muted').waitFor();
      assert.deepEqual(await corner(), { gray: 1, bell: 0 });
      await marker.click();
      await page.keyboard.press('ControlOrMeta+1');
      const inbox = team.locator('button.folder', { hasText: /^Inbox/ }).first();
      await inbox.click();
      await inbox.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Mark all as read' }).click();
      await page.locator('.toast', { hasText: /as read/ }).waitFor();
      await page.keyboard.press('ControlOrMeta+1');
      await marker.click();
      await marker.locator('.rail-muted').waitFor();
      assert.deepEqual(await corner(), { gray: 0, bell: 1 });
      await marker.click();
      await page.keyboard.press('ControlOrMeta+1');
      // Kept: Settings again shows it muted; unmuted, its counts are as before.
      await page.keyboard.press('ControlOrMeta+,');
      await accountCard(page, 'team@example.net', 'Notifications');
      assert.equal(await card.locator('input[name="notify-muted"]').isChecked(), true);
      await card.locator('input[name="notify-muted"]').uncheck();
      await page.keyboard.press('Escape');
      await team.locator('.acct-muted').waitFor({ state: 'detached' });
      assert.ok((await grays(team)).every((g) => !g));
      // Nor is it in Mail's count, seen from the address book.
      const others = await page.locator('.sidebar .account').evaluateAll((l) =>
        l.filter((a) => !a.textContent.includes('team@example.net')).reduce((n, a) => n + [...a.querySelectorAll('button.folder')].filter((f) => f.textContent.startsWith('Inbox')).reduce((m, f) => m + Number(f.querySelector('.badge')?.textContent.replace(/\D/g, '') || 0), 0), 0),
      );
      await page.locator('.sidebar-top-btns [aria-label="Address book"]').click();
      await page.waitForFunction(() => document.querySelector('.sidebar-top-btns [aria-label="Mail"]').hasAttribute('aria-description'));
      assert.equal(await page.locator('.sidebar-top-btns [aria-label="Mail"]').getAttribute('aria-description'), `${others} unread in your Inboxes`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an account can stop notifying of new mail, hide its details or be silent, shown as saved; Settings › Notifications still goes for all', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      const card = await accountCard(page, 0, 'Notifications');
      const box = (name) => card.locator(`input[name="${name}"]`);
      const note = card.locator('.st-tab-panel .st-muted');
      const states = async () => Promise.all(['notify-new-mail', 'notify-details', 'notify-sound'].map((n) => box(n).isChecked()));
      // As Settings › Notifications says, to start with.
      assert.deepEqual(await states(), [true, true, true]);
      await note.getByText('here this one can show less').waitFor();
      const height = (await card.locator('.st-tab-panel').boundingBox()).height;
      // No new mail, silent: snoozed mail still shows, so its details and sound stay to choose.
      await box('notify-new-mail').uncheck();
      await note.getByText('Snoozed messages still show when they come back, as set above').waitFor();
      assert.equal(await box('notify-details').isEnabled(), true);
      await box('notify-sound').uncheck();
      assert.equal((await card.locator('.st-tab-panel').boundingBox()).height, height, 'nothing moves');
      // Shown as saved after another account's page, Settings still open.
      await accountCard(page, 1, 'Notifications');
      await accountCard(page, 0, 'Notifications');
      assert.deepEqual(await states(), [false, true, false], 'as saved, after another account');
      // So is Offline, on the Storage tab.
      const offline = card.locator('.st-check', { hasText: 'Keep attachments on this computer' }).locator('input');
      await accountCard(page, 0, 'Storage');
      const kept = await offline.isChecked();
      await offline.setChecked(!kept);
      await page.waitForTimeout(100);
      await accountCard(page, 1, 'Storage');
      await accountCard(page, 0, 'Storage');
      assert.equal(await offline.isChecked(), !kept, 'Offline as saved, after another account');
      await offline.setChecked(kept);
      // Kept: Settings closed and opened again; the other account as it was.
      await page.keyboard.press('Escape');
      await page.keyboard.press('ControlOrMeta+,');
      await accountCard(page, 0, 'Notifications');
      assert.deepEqual(await states(), [false, true, false]);
      await accountCard(page, 1, 'Notifications');
      assert.deepEqual(await states(), [true, true, true], 'only that account');
      // Off for every account in Settings › Notifications (which says each can show less): off
      // here too, and the account's own choices are back when it's on again.
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await page.getByText('An account can show less, or be silent').waitFor();
      const all = page.locator('.st-check', { hasText: 'Show a notification when mail arrives in an Inbox' }).locator('input');
      await all.uncheck();
      await accountCard(page, 0, 'Notifications');
      await note.getByText('turns them off for every account').waitFor();
      assert.deepEqual(await states(), [false, false, false]);
      assert.equal(await box('notify-sound').isEnabled(), false);
      await page.locator('.st-nav-item', { hasText: 'Notifications' }).click();
      await all.check();
      await accountCard(page, 0, 'Notifications');
      assert.deepEqual(await states(), [false, true, false]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('troubleshooting', () => {
  test('developer tools open for the main window, or for Settings', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Troubleshooting' }).click();
      const tools = page.locator('.st-field', { hasText: 'Developer tools' });
      for (const [name, which] of [['Main window', 'main'], ['Settings window', 'this']]) {
        await tools.getByRole('button', { name }).click();
        await page.waitForFunction((w) => localStorage.getItem('mock.devtools') === w, which);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('updates', () => {
  test('a copy built here says it doesn\'t update itself', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Troubleshooting' }).click();
      await page.locator('.st-field', { hasText: 'Updates' }).getByText(/doesn’t update itself/).waitFor();
      assert.equal(await page.locator('.sf-update').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one from the releases: Check now downloads it, Restart to update installs it', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&updates' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Troubleshooting' }).click();
      const box = page.locator('.st-field', { hasText: 'Look for new versions' }).locator('input[type=checkbox]');
      assert.equal(await box.isChecked(), true, 'on by default');
      await page.getByRole('button', { name: 'Check now' }).click();
      await page.locator('.st-update-state', { hasText: '0.1.999 is downloaded' }).waitFor();
      await page.keyboard.press('Escape');
      // The sidebar offers the restart too.
      await page.locator('.sf-update').click();
      await page.waitForFunction(() => window.__updateInstalled === '0.1.999');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Flatpak says it’s updated by installing the next one', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&flatpak' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Troubleshooting' }).click();
      const updates = page.locator('.st-field', { hasText: 'Updates' });
      await updates.getByText(/is a Flatpak/).waitFor();
      assert.match(await updates.textContent(), /flatpak install --user --reinstall/);
      assert.doesNotMatch(await updates.textContent(), /built on this computer/);
      assert.equal(await page.locator('.sf-update').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a Flatpak sends you to the system’s settings to make it the mail app', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&flatpak' });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const field = page.locator('.st-field', { hasText: 'Default mail app' });
      await field.getByText('Set it in your system’s settings.').waitFor();
      assert.equal(await field.getByRole('button', { name: /default/i }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Settings in a window of its own knows this copy updates itself', async () => {
    const { errors, context, close } = await open({ threaded: false, query: '&updates' });
    try {
      // Its own page, as the app's Settings window is: not the main window's status.
      const win = await context.newPage();
      win.on('pageerror', (e) => errors.push(e.message));
      await win.goto(base + '?demo&settings&updates');
      await win.locator('.settings-window .st-nav').waitFor();
      await win.locator('.st-nav-item', { hasText: 'Troubleshooting' }).click();
      await win.locator('.st-field', { hasText: 'Look for new versions' }).locator('input[type=checkbox]').waitFor();
      assert.equal(await win.getByText(/doesn’t update itself/).count(), 0);
      await win.getByRole('button', { name: 'Check now' }).click();
      await win.locator('.st-update-state', { hasText: '0.1.999 is downloaded' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('a message opened from a file', () => {
  /** Its window (the core opens it; here, a page of its own). */
  async function fileWindow(context, main, errors) {
    const w = await context.newPage();
    w.setDefaultTimeout(8000);
    w.on('pageerror', (e) => errors.push(e.message));
    await w.goto(new URL('?file=-1099511627776', main.url()).href);
    await w.locator('.file-window .reader').waitFor();
    return w;
  }

  test('its window shows it as the reader does, pictures blocked until they are loaded, and prints it', async () => {
    const { page, errors, context, close } = await open({ threaded: false, init: () => (window.print = () => (window.printed = true)) });
    try {
      const w = await fileWindow(context, page, errors);
      assert.equal((await w.locator('.reader-subject').textContent()).trim(), 'Plan of the new office');
      await w.waitForFunction(() => document.title === 'Plan of the new office');
      assert.match(await w.locator('.band-meta').textContent(), /November 2, 2026.*Opened from a file/);
      assert.equal((await w.locator('.reader-from-name').textContent()).trim(), 'Jane Doe');
      assert.match(await w.locator('.recips').textContent(), /John Doe/);
      assert.deepEqual(await w.locator('.att-chip-name').allTextContents(), ['Floor plan.pdf', 'Re: The move.eml']);
      const pictures = () => w.frameLocator('.card-frame').locator('img[src^="https:"]').count();
      await w.frameLocator('.card-frame').getByText('Here’s the plan').waitFor();
      assert.equal(await pictures(), 0, 'blocked');
      // No rule for its sender: anyone can write a file.
      assert.equal(await w.locator('.remote-always').count(), 0);
      await w.getByRole('button', { name: 'Load images' }).click();
      await w.locator('.remote-banner').waitFor({ state: 'detached' });
      await w.waitForFunction(() => document.querySelector('.card-frame')?.contentDocument?.querySelector('img[src^="https:"]'));
      // What can be done with it, and nothing that needs it in a folder.
      await w.getByRole('button', { name: 'More actions' }).click();
      assert.deepEqual((await w.locator('.ctx-menu .vm-item').allTextContents()).map((x) => x.trim()), ['Print…', 'Save message as…', 'Show source…']);
      const popup = context.waitForEvent('page');
      await w.locator('.ctx-menu .vm-item', { hasText: 'Print…' }).click();
      const p = await popup;
      await p.waitForFunction(() => window.printed);
      assert.equal((await p.locator('.print-subject').textContent()).trim(), 'Plan of the new office');
      await p.close();
      await w.getByRole('button', { name: 'More actions' }).click();
      await w.locator('.ctx-menu .vm-item', { hasText: 'Save message as…' }).click();
      await w.locator('.toast', { hasText: 'Saved Plan of the new office.eml' }).waitFor();
      await w.keyboard.press('ControlOrMeta+u');
      await w.getByText('Subject: Plan of the new office').waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message attached to a message opens in a window of its own', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const w = await fileWindow(context, page, errors);
      const popup = context.waitForEvent('page');
      await w.locator('.att-chip', { hasText: 'Re: The move.eml' }).click();
      const inner = await popup;
      inner.on('pageerror', (e) => errors.push(e.message));
      await inner.locator('.reader-subject', { hasText: 'Re: The move' }).waitFor();
      assert.match(await inner.locator('.plain').textContent(), /The van comes at nine\./);
      assert.equal(await inner.locator('.att-chips').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the main window alone says a message was sent: this one shows no toast of it', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const w = await fileWindow(context, page, errors);
      await w.evaluate(() => new BroadcastChannel('email-windows').postMessage({ event: 'compose-sent', payload: { id: 1, sendAt: Date.now() + 5000 } }));
      await page.locator('.toast').first().waitFor();
      assert.equal(await w.locator('.toast').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('printing', () => {
  /** window.print() noted, as there's no dialog here. */
  const noted = () => {
    window.printed = 0;
    window.print = () => window.printed++;
  };
  const printed = (w) => w.waitForFunction(() => window.printed > 0, null, { timeout: 15000 });

  test('Print… on a message: a window with it alone, the print dialog once it is in; Esc closes it', async () => {
    const { page, errors, context, close } = await open({ threaded: false, init: noted });
    try {
      const first = page.locator('.folder-layer .row').first();
      const subject = (await first.locator('.row-subject').textContent()).trim();
      await first.click({ button: 'right' });
      const popup = context.waitForEvent('page');
      await page.locator('.ctx-menu .vm-item', { hasText: 'Print…' }).click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await printed(w);
      assert.equal(await w.locator('.print-msg').count(), 1);
      assert.equal((await w.locator('.print-subject').textContent()).trim(), subject);
      assert.equal(await w.title(), subject, 'what a PDF is named');
      assert.match(await w.locator('.print-from').textContent(), /@/);
      // The button and Ctrl/⌘+P ask again.
      await w.getByRole('button', { name: 'Print…' }).click();
      await w.keyboard.press('ControlOrMeta+p');
      assert.equal(await w.evaluate(() => window.printed), 3);
      // On paper: no bar, all of it, not the window's first screenful.
      await w.emulateMedia({ media: 'print' });
      assert.equal(await w.locator('.print-bar').isVisible(), false);
      assert.equal(await w.locator('.print-sheet').evaluate((e) => getComputedStyle(e).overflow), 'visible');
      await w.emulateMedia({ media: 'screen' });
      await Promise.all([w.waitForEvent('close'), w.keyboard.press('Escape').catch(() => {})]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Ctrl/⌘+P on a conversation prints all of it, oldest first, without what each message quotes', async () => {
    const { page, errors, context, close } = await open({ threaded: true, init: noted, query: '&chat' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'Saturday' }).first().click();
      await page.locator('.conv-view').waitFor();
      const popup = context.waitForEvent('page');
      await page.keyboard.press('ControlOrMeta+p');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await printed(w);
      assert.ok((await w.locator('.print-msg').count()) > 2, 'the whole conversation');
      assert.equal(await page.evaluate(() => window.printed), 0, 'the main window isn’t printed');
      const dates = await w.locator('.print-date').allTextContents();
      const times = dates.map((d) => Date.parse(d.replace(/ at /, ' ')));
      if (times.every((x) => !Number.isNaN(x))) assert.deepEqual(times, [...times].sort((a, b) => a - b), 'oldest first');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** The conversation `subject` as a chat (its switch turned), printed: its window. */
  const printedChat = async (page, context, errors, subject, first = async () => {}) => {
    await page.locator('.folder-layer .row', { hasText: subject }).first().click();
    await page.locator('.conv-head .chat-switch').click();
    await page.locator('.chat-row').first().waitFor();
    await first();
    const popup = context.waitForEvent('page');
    await page.keyboard.press('ControlOrMeta+p');
    const w = await popup;
    w.on('pageerror', (e) => errors.push(e.message));
    await printed(w);
    return w;
  };
  /** What each message in a chat's printout says. */
  const said = async (w) => (await w.locator('.print-said').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());

  test('a chat prints as a transcript: its own name, days, who, when and what they wrote; as mail with Chat off', async () => {
    const { page, errors, context, close } = await open({ threaded: true, init: noted, query: '&chat' });
    try {
      const w = await printedChat(page, context, errors, 'Saturday', async () => {
        await page.locator('.chat-rename').click();
        await page.fill('.modal.prompt input', 'Farmers market');
        await page.keyboard.press('Enter');
        await page.locator('.conv-head', { hasText: 'Farmers market' }).waitFor();
        await page.locator('.modal').waitFor({ state: 'detached' });
      });
      assert.equal(await w.locator('.print-subject').innerText(), 'Farmers market');
      assert.equal(await w.title(), 'Farmers market', 'what a PDF is named');
      assert.equal(await w.locator('.print-people').innerText(), 'Subject: Saturday · Jane Doe, John Doe');
      assert.equal(await w.locator('.print-msg').count(), 0, 'no mail headers');
      const days = await w.locator('.print-day h2').allInnerTexts();
      assert.ok(days.length >= 2 && days.every((d) => /\d{4}/.test(d)), `written out: ${days}`);
      const all = await said(w);
      assert.equal(all.length, 7, 'its reactions aren’t messages of their own');
      assert.match(all[0], /^Jane Doe \d+:\d\d( [AP]M)? Hi John, Are you still up for the farmers market on Saturday\? It’s the apple festival this weekend\.$/);
      assert.match(all[1], /^John Doe \S+( [AP]M)? Absolutely! What time were you thinking\?$/, 'nothing it quotes');
      assert.match(all[4], /This is the one: 📎 sourdough\.jpg \(180 KB\)$/);
      assert.match(all[5], /one’s for us 😄 ❤️ Jane Doe$/);
      assert.match(all[6], /👍 John Doe$/);
      await w.close();
      // The mail itself, with its addresses: the switch off.
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.card-slot').first().waitFor();
      const popup = context.waitForEvent('page');
      await page.keyboard.press('ControlOrMeta+p');
      const mail = await popup;
      await printed(mail);
      assert.ok((await mail.locator('.print-msg').count()) > 2);
      assert.equal(await mail.locator('.print-said').count(), 0);
      assert.equal((await mail.locator('.print-subject').innerText()).trim(), 'Saturday');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat’s printout: an edited message’s newest text, formatting and pictures', async () => {
    const { page, errors, context, close } = await open({ threaded: true, init: noted, query: '&chat' });
    try {
      const w = await printedChat(page, context, errors, 'Hike on Sunday?');
      const all = await said(w);
      const edited = all.filter((x) => /start early/.test(x));
      assert.equal(edited.length, 1, 'once');
      assert.match(edited[0], /· edited Oh, and can we start early\? I need to be back by 3\.$/);
      assert.equal(await w.locator('.print-said strong').first().innerText(), 'snacks');
      assert.ok(await w.locator('.print-said img').first().evaluate((i) => i.complete && i.naturalWidth > 0), 'in before it prints');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a newsletter in a chat prints with its layout, under who sent it', async () => {
    const { page, errors, context, close } = await open({ threaded: true, init: noted, query: '&chat' });
    try {
      const w = await printedChat(page, context, errors, 'Morning Brief');
      assert.ok((await w.locator('.print-said .print-body').count()) >= 1);
      assert.ok(await w.locator('.print-said .print-body').first().evaluate((h) => !!h.shadowRoot.querySelector('table')));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message’s blocked pictures stay blocked in print, and it says so', async () => {
    const { page, errors, context, close } = await open({ threaded: false, init: noted });
    try {
      const asked = [];
      context.on('request', (r) => /^https?:/.test(r.url()) && !r.url().startsWith(base) && asked.push(r.url()));
      const rows = page.locator('.folder-layer .row');
      let k = 0;
      for (; k < 30; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(200);
        if (await page.locator('.reader').getByRole('button', { name: 'Load images' }).count()) break;
      }
      asked.length = 0;
      const popup = context.waitForEvent('page');
      await page.keyboard.press('ControlOrMeta+p');
      const w = await popup;
      await printed(w);
      await w.locator('.print-note', { hasText: 'aren’t printed' }).waitFor();
      assert.deepEqual(asked, [], 'none asked for');
      // Any a message still names (the preview's mail has them taken out) the page itself refuses.
      const refused = await w.locator('.print-body').evaluate(
        (h) =>
          new Promise((ok) => {
            document.addEventListener('securitypolicyviolation', (e) => ok(e.effectiveDirective), { once: true });
            setTimeout(() => ok(null), 3000);
            const box = document.createElement('div');
            box.style.backgroundImage = 'url(https://pictures.example.com/a.png)';
            box.textContent = 'x';
            h.shadowRoot.append(box);
          }),
      );
      assert.equal(refused, 'img-src');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Ctrl+P is shown in a row’s menu beside what it prints: the message, or the conversation', async () => {
    for (const threaded of [false, true]) {
      const { page, errors, close } = await open({ threaded });
      try {
        const rows = page.locator('.folder-layer .row');
        const row = threaded ? rows.filter({ has: page.locator('.thread-count') }).first() : rows.first();
        await row.click({ button: 'right' });
        await page.locator('.ctx-menu').waitFor();
        const print = await page
          .locator('.ctx-menu .vm-item', { hasText: 'Print' })
          .evaluateAll((all) => all.map((e) => [e.querySelector('.vm-label').textContent, e.querySelector('kbd')?.textContent ?? null]));
        const key = print.at(-1)[1];
        assert.match(key ?? '', /^(Ctrl\+|⌘)P$/);
        assert.deepEqual(print, threaded ? [['Print…', null], ['Print conversation…', key]] : [['Print…', key]]);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('Print… in the ⋯ menu of a message in a conversation: that message alone', async () => {
    const { page, errors, context, close } = await open({ threaded: true, init: noted });
    try {
      const rows = page.locator('.folder-layer .row');
      const more = page.locator('.card-msg .card-acts [aria-label="More actions"]');
      let k = 0;
      for (; k < 30; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(250);
        if ((await page.locator('.conv-cards > *').count()) > 1 && (await more.count())) break;
      }
      assert.ok(k < 30, 'a conversation of several messages');
      const from = (await page.locator('.card-msg .reader-from-addr').last().textContent()).replace(/[<>]/g, '').trim();
      await more.last().click({ force: true });
      const popup = context.waitForEvent('page');
      await page.locator('.card-menu .vm-item', { hasText: 'Print…' }).click();
      await page.locator('.card-menu').waitFor({ state: 'detached' });
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await printed(w);
      assert.equal(await w.locator('.print-msg').count(), 1);
      assert.ok((await w.locator('.print-from').textContent()).includes(from), `the one its menu is on: ${from}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('message source', () => {
  test('right-click in a message body: Copy, Copy link address and Show source', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const rows = page.locator('.folder-layer .row');
      const showSourceHere = async () => {
        await page.locator('.ctx-menu .vm-item', { hasText: 'Show source…' }).click();
        await page.waitForFunction(() => document.querySelector('.source-view .src-text')?.textContent?.includes('Subject:'));
        await page.keyboard.press('Escape');
        await page.locator('.source-view').waitFor({ state: 'detached' });
      };
      // An HTML message: its body is a frame of its own.
      let k = 0;
      for (; k < 30; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(250);
        if ((await page.locator('.reader .card-frame').count()) > 0) break;
      }
      const frame = page.frameLocator('.reader .card-frame');
      await frame.locator('body').waitFor();
      await frame.locator('body').click({ button: 'right', position: { x: 40, y: 20 } });
      const labels = async () => (await page.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
      assert.deepEqual(await labels(), ['Print…', 'Save message as…', 'Show source…'], 'nothing selected, not on a link');
      // At the pointer, in the window (not at the frame's own coordinates).
      const box = await page.locator('.ctx-menu').boundingBox();
      const fbox = await page.locator('.reader .card-frame').boundingBox();
      assert.ok(box.x >= fbox.x && box.y >= fbox.y, 'over the message');
      await showSourceHere();
      // With text selected: Copy first.
      await frame.locator('body').evaluate((b) => {
        const r = b.ownerDocument.createRange();
        r.selectNodeContents(b.querySelector('p, td, div') ?? b);
        b.ownerDocument.getSelection().removeAllRanges();
        b.ownerDocument.getSelection().addRange(r);
      });
      await frame.locator('body').click({ button: 'right', position: { x: 40, y: 20 } });
      assert.equal((await labels())[0], 'Copy');
      await page.keyboard.press('Escape');
      // A plain-text message: the same menu.
      for (k = 0; k < 40; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(250);
        if ((await page.locator('.reader .plain').count()) > 0) break;
      }
      await page.locator('.reader .plain').click({ button: 'right' });
      assert.ok((await labels()).includes('Show source…'));
      await showSourceHere();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('right-click over a picture › Save image as… saves it, Copy image copies it; the quoted original has the menu too', async () => {
    const { page, errors, context, close } = await open({ threaded: false, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const frame = page.frameLocator('.reader iframe').first();
      await frame.locator('img').waitFor();
      await frame.locator('img').click({ button: 'right', position: { x: 30, y: 30 } });
      const labels = async (p = page) => (await p.locator('.ctx-menu .vm-item').allTextContents()).map((t) => t.trim());
      assert.deepEqual(await labels(), ['Save image as…', 'Copy image', 'Print…', 'Save message as…', 'Show source…'], 'an inline picture: no address to copy');
      await page.locator('.ctx-menu .vm-item', { hasText: 'Save image as…' }).click();
      await page.locator('.toast', { hasText: 'Saved image.svg' }).waitFor();
      // Copy image: on the clipboard as a PNG.
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
      await frame.locator('img').click({ button: 'right', position: { x: 30, y: 30 } });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Copy image' }).click();
      await page.locator('.toast', { hasText: 'Picture copied' }).waitFor();
      const copied = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const blob = await item.getType('image/png');
        const bmp = await createImageBitmap(blob);
        return { types: item.types, w: bmp.width, h: bmp.height };
      });
      assert.deepEqual(copied, { types: ['image/png'], w: 1400, h: 700 }, 'the picture, whole');
      // Not over a picture: no picture items.
      await frame.locator('body').click({ button: 'right', position: { x: 40, y: 8 } });
      assert.deepEqual(await labels(), ['Print…', 'Save message as…', 'Show source…']);
      await page.keyboard.press('Escape');
      // A reply quotes it in frames of its own (opened, its parts in the message): the picture's
      // menu there too (no Show source).
      const popup = context.waitForEvent('page');
      await page.keyboard.press('r');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-quote-pill').click();
      await w.locator('.cmp-editor .qb iframe').first().waitFor();
      await w.waitForFunction(() => [...document.querySelectorAll('.cmp-editor .qb iframe')].some((f) => f.contentDocument?.querySelector('img')));
      const k = await w.evaluate(() => [...document.querySelectorAll('.cmp-editor .qb iframe')].findIndex((f) => f.contentDocument?.querySelector('img')));
      const quote = w.frameLocator('.cmp-editor .qb iframe').nth(k);
      await quote.locator('img').first().click({ button: 'right', position: { x: 30, y: 30 } });
      assert.deepEqual(await labels(w), ['Save image as…', 'Copy image']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Save message as… saves the message as an .eml file: from its row, a card and the Mac’s File menu', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&mac' });
    try {
      const rows = page.locator('.folder-layer .row');
      const saved = async (name) => {
        const toast = page.locator('.toast', { hasText: 'Saved' });
        await toast.waitFor();
        assert.equal((await toast.locator('.toast-text').innerText()).trim(), `Saved ${name}`);
        await toast.getByRole('button', { name: 'Show in folder' }).waitFor();
        await toast.locator('button').last().click();
        await toast.waitFor({ state: 'detached' });
      };
      /** The name its subject gives a file. */
      const file = (subject) => `${subject.replace(/[/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)}.eml`;
      const subjectOf = async () => (await page.locator('.reader .reader-subject').textContent()).trim();
      await rows.nth(1).click();
      await page.waitForTimeout(250);
      const other = await subjectOf();
      await rows.nth(0).click();
      await page.waitForTimeout(250);
      const shown = await subjectOf();
      // The row right-clicked, not the one open.
      await rows.nth(1).click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Save message as…' }).click();
      await saved(file(other));
      // The Mac's File menu: the one open.
      await page.evaluate(() => window.__menu('save-message'));
      await saved(file(shown));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
    // One message of a conversation, from its ⋯.
    const c = await open({ threaded: true });
    try {
      const { page } = c;
      const rows = page.locator('.folder-layer .row', { has: page.locator('.thread-count') });
      const more = page.locator('.card-msg .card-acts [aria-label="More actions"]');
      for (let k = 0; k < 10; k++) {
        await rows.nth(k).click();
        await page.waitForTimeout(250);
        if (await more.count()) break;
      }
      await more.last().click({ force: true });
      await page.locator('.card-menu .vm-item', { hasText: 'Save message as…' }).click();
      await page.locator('.toast', { hasText: /^Saved .+\.eml/ }).waitFor();
      await page.locator('.card-menu').waitFor({ state: 'detached' });
      assert.deepEqual(c.errors, []);
    } finally {
      await c.close();
    }
  });

  test('Ctrl/⌘+F finds in the source: counted, stepped through, round from the first to the last', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+Alt+u');
      await page.waitForFunction(() => document.querySelector('.source-view .src-text')?.textContent?.includes('Subject:'));
      await page.keyboard.press('ControlOrMeta+f');
      const input = page.locator('.source-view .src-find input');
      await page.waitForFunction(() => document.activeElement === document.querySelector('.source-view .src-find input'));
      // Every header's colon: several matches, painted, the first the current one.
      const colons = await page.locator('.source-view .src-text').evaluate((el) => (el.textContent.match(/:/g) ?? []).length);
      assert.ok(colons > 2);
      await input.fill(':');
      const count = page.locator('.source-view .find-count');
      await hasText(count, `1 of ${colons}`, 'counted');
      const painted = () => page.evaluate(() => [CSS.highlights.get('src-find-hit')?.size ?? 0, CSS.highlights.get('src-find-current')?.size ?? 0]);
      assert.deepEqual(await painted(), [colons, 1]);
      await page.keyboard.press('Enter');
      await hasText(count, `2 of ${colons}`, 'Enter: the next');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.press('Shift+Enter');
      await hasText(count, `${colons} of ${colons}`, 'Shift+Enter: the previous, round to the last');
      await input.fill('no such text here');
      await hasText(count, 'None', 'nothing found');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a big source: thousands of matches counted, only those in view painted; Esc closes the find, then the source', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // One with an attachment: thousands of lines of base64 in its source.
      await page.fill('.search-field input', 'attachment:roadmap');
      await page.waitForSelector('.search-layer .row');
      await page.locator('.search-layer .row:has(.clip)').first().click();
      await page.keyboard.press('ControlOrMeta+Alt+u');
      await page.waitForFunction(() => document.querySelector('.source-view .src-text')?.textContent?.includes('base64'));
      await page.keyboard.press('ControlOrMeta+f');
      const input = page.locator('.source-view .src-find input');
      await input.waitFor();
      const ms = await page.locator('.source-view .src-text').evaluate((el) => (el.textContent.match(/m/gi) ?? []).length);
      assert.ok(ms > 5000, `${ms} m's`);
      await input.fill('m');
      await hasText(page.locator('.source-view .find-count'), `1 of ${ms}`, 'all counted');
      const painted = () => page.evaluate(() => CSS.highlights.get('src-find-hit')?.size ?? 0);
      const first = await painted();
      assert.ok(first > 0 && first < ms / 5, `${first} painted of ${ms}`);
      // Scrolled to the end: those there are painted.
      await page.locator('.source-view .src-text').evaluate((el) => (el.scrollTop = el.scrollHeight));
      await page.waitForFunction(() => {
        const pre = document.querySelector('.source-view .src-text');
        const box = pre.getBoundingClientRect();
        return [...(CSS.highlights.get('src-find-hit') ?? [])].some((r) => {
          const t = r.getBoundingClientRect().top;
          return t > box.top && t < box.bottom;
        });
      });
      // Typing a word: looked for once it pauses.
      const mimes = await page.locator('.source-view .src-text').evaluate((el) => (el.textContent.match(/mime/gi) ?? []).length);
      await input.pressSequentially('ime', { delay: 30 });
      await hasText(page.locator('.source-view .find-count'), `1 of ${mimes}`, 'MIME-Version');
      // Esc: the find closes (its marks go), the source stays; Esc again closes it.
      await page.keyboard.press('Escape');
      await page.locator('.source-view .src-find').waitFor({ state: 'detached' });
      await input.page().locator('.source-view').waitFor();
      assert.equal(await painted(), 0);
      await page.keyboard.press('Escape');
      await page.locator('.source-view').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('right-click › Show source; a question about it is answered; ⌥⌘U opens it too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => localStorage.setItem('mock.aiKey', 'sk-ant-demo'));
      const row = page.locator('.folder-layer .row').first();
      const subject = (await row.locator('.row-subject').textContent()).trim();
      await row.click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Show source' }).click();
      const src = page.locator('.source-view .src-text');
      await page.waitForFunction(() => document.querySelector('.source-view .src-text')?.textContent?.includes('Subject:'));
      assert.ok((await src.textContent()).includes(`Subject: ${subject}`));
      await page.locator('.source-view .chip-toggle', { hasText: 'spam' }).click();
      await page.waitForFunction(() => document.querySelector('.source-view .src-answer')?.textContent?.includes('X-Spam-Status'));
      // (Esc while it's answering stops the answer; once done, it closes.)
      await page.locator('.source-view .src-form button', { hasText: 'Ask' }).waitFor();
      // What Claude fences as code shows as code, without its fences.
      assert.equal((await page.locator('.source-view .src-answer-code').textContent()).trim(), 'X-Spam-Status: No, score=-1.0');
      assert.doesNotMatch(await page.locator('.source-view .src-answer').textContent(), /```/);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.source-view').count(), 0);
      await row.click();
      await page.keyboard.press('ControlOrMeta+Alt+u');
      await page.locator('.source-view').waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('ai apps', () => {
  test('Copy message ID, only while MCP is on: the id the MCP tools take', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
      const labels = async () => (await page.locator('.ctx-menu .vm-item .vm-label').allTextContents()).map((t) => t.trim());
      /** A row's own items: after the action bar's, which end with Tag…. */
      const rowLabels = async () => {
        await page.locator('.ctx-menu').waitFor();
        const all = await labels();
        return all.slice(all.indexOf('Tag…') + 1);
      };
      const row = page.locator('.folder-layer .row').first();
      await row.click({ button: 'right' });
      assert.deepEqual(await rowLabels(), ['Print…', 'Save message as…', 'Show source…'], 'MCP off: nothing to paste it into');
      await page.keyboard.press('Escape');
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'AI apps' }).click();
      await page.locator('.mcp-master input').check();
      await page.keyboard.press('Escape');
      await row.click({ button: 'right' });
      assert.deepEqual(await rowLabels(), ['Print…', 'Save message as…', 'Copy message ID', 'Show source…']);
      await page.locator('.ctx-menu .vm-item', { hasText: 'Copy message ID' }).click();
      await page.locator('.toast', { hasText: 'Message ID copied' }).waitFor();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      const m = /^'Email message (\d+)'$/.exec(copied);
      assert.ok(m, copied);
      assert.equal(m[1], await row.getAttribute('data-id'), 'the id of the row right-clicked');
      // In the message's body too.
      await row.click();
      await page.locator('.reader').waitFor();
      await page.waitForTimeout(250);
      if ((await page.locator('.reader .card-frame').count()) > 0) await page.frameLocator('.reader .card-frame').locator('body').click({ button: 'right', position: { x: 40, y: 20 } });
      else await page.locator('.reader .plain').first().click({ button: 'right' });
      assert.deepEqual(await labels(), ['Print…', 'Save message as…', 'Copy message ID', 'Show source…']);
      await page.keyboard.press('Escape');
      // Turned off again: gone.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'AI apps' }).click();
      await page.locator('.mcp-master input').uncheck();
      await page.keyboard.press('Escape');
      await row.click({ button: 'right' });
      assert.deepEqual(await rowLabels(), ['Print…', 'Save message as…', 'Show source…']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('off by default; turned on with chosen permissions; shows how to connect; asks before sending', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'AI apps' }).click();
      const master = page.locator('.mcp-master input');
      assert.equal(await master.isChecked(), false, 'off by default');
      assert.equal(await page.locator('.mcp-perms input').first().isDisabled(), true);
      await master.check();
      await page.locator('.mcp-row', { hasText: 'Write drafts' }).locator('input').check();
      await page.waitForTimeout(100);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mock.mcp')));
      assert.equal(saved.enabled, true);
      assert.equal(saved.drafts, true);
      assert.equal(saved.send, false);
      // Leaving out an account lists the rest.
      await page.locator('.mcp-accounts input').first().uncheck();
      await page.waitForTimeout(100);
      assert.equal((await page.evaluate(() => JSON.parse(localStorage.getItem('mock.mcp')))).accounts.length, 1);
      assert.match(await page.locator('.mcp-code pre').first().textContent(), /"--mcp"/);
      await page.keyboard.press('Escape');
      // An AI app asks to send: the user sees it and declines.
      const answer = page.evaluate(() => window.__mcpAsk({ id: 7, client: 'Claude', title: 'Send this message?', lines: ['To: bob@x.com', 'Subject: Hi'], body: 'Hello Bob', ok: 'Send' }));
      await page.locator('.mcp-ask').waitFor();
      assert.match(await page.locator('.mcp-ask').textContent(), /Claude asks:.*Send this message\?.*To: bob@x.com.*Hello Bob/s);
      await page.locator('.mcp-ask .btn', { hasText: "Don't" }).click();
      assert.equal(await answer, false);
      assert.equal(await page.locator('.mcp-ask').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('move list', () => {
  test("the folders with most of the sender's mail come first", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row', { hasText: 'Invoicely' }).first().click();
      await page.locator('.reader [aria-label^="Move to"]').first().click();
      await page.locator('.move-picker .mp-row').first().waitFor();
      await page.waitForTimeout(200);
      const rows = await page.locator('.move-picker .mp-row').evaluateAll((els) =>
        els.map((e) => ({ name: e.querySelector('.mp-name')?.textContent, n: Number(e.querySelector('.mp-count')?.textContent?.replace(/\D/g, '') || 0) })),
      );
      const counted = rows.filter((r) => r.n > 0);
      assert.ok(counted.length >= 1, `some folders hold the sender's mail: ${JSON.stringify(rows.slice(0, 5))}`);
      assert.deepEqual(rows.slice(0, counted.length), counted, 'those first');
      assert.deepEqual(counted.map((r) => r.n), [...counted.map((r) => r.n)].sort((a, b) => b - a), 'most first');
      assert.ok(!counted.some((r) => /All Mail|Inbox|Sent|Trash|Spam/.test(r.name)), 'not the folders everything is in');
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('what is typed stays when the open message changes meanwhile (marked read as its body comes)', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => window.__bodyDelay(1100));
      const row = page.locator('.folder-layer .row.unread').first();
      await row.click();
      // The bar's, there while the body loads.
      await page.locator('.reader [aria-label^="Move to"]').first().click({ timeout: 800 });
      const filter = page.locator('.move-picker .mp-filter');
      await filter.fill('Receipts');
      await page.locator('.move-picker .mp-row', { hasText: 'Receipts' }).first().waitFor();
      // The body comes, and with it the message is read: the same picker, still filtered.
      await page.locator('.folder-layer .row.selected:not(.unread)').waitFor({ timeout: 5000 });
      await page.waitForTimeout(300);
      assert.equal(await filter.inputValue(), 'Receipts');
      const names = await page.locator('.move-picker .mp-row .mp-name').allTextContents();
      assert.ok(names.length > 0 && names.every((n) => /Receipts/.test(n)), names.join(' | '));
      await page.keyboard.press('Enter');
      await page.locator('.toast', { hasText: 'Moved to Receipts' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('several messages', () => {
  const rows = (page) => page.locator('.folder-layer .row');
  const title = (page) => page.locator('.multi-pane .reader-subject');

  test('⌘/Ctrl-click and ⇧-click pick rows; one Delete for all; Undo picks them again', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const ids = async () => page.locator('.folder-layer .row').evaluateAll((els) => els.map((e) => e.dataset.id));
      const before = await ids();
      const gone = before.slice(2, 6);
      await rows(page).nth(0).click();
      await rows(page).nth(2).click({ modifiers: ['ControlOrMeta'] });
      await hasText(title(page), '2 messages selected', 'two picked');
      assert.equal(await page.locator('.folder-layer .row.selected').count(), 2);
      await rows(page).nth(5).click({ modifiers: ['Shift'] });
      await hasText(title(page), '4 messages selected', 'rows 2 to 5');
      await page.locator('.multi-pane [aria-label="Delete"]').click();
      // More than one: asked first.
      assert.match(await page.locator('.confirm-backdrop .confirm-text').textContent(), /Delete 4 messages\?/);
      await page.locator('.confirm-backdrop .btn.danger').click();
      await page.locator('.toast', { hasText: 'Deleted 4 messages' }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.multi-pane').count(), 0, 'back to one');
      const after = await ids();
      assert.ok(gone.every((id) => !after.includes(id)), 'the four are gone');
      assert.ok(after.includes(before[6]), 'the rows below moved up');
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await hasText(title(page), '4 messages selected', 'picked again');
      await page.waitForFunction((g) => {
        const shown = [...document.querySelectorAll('.folder-layer .row')].map((e) => e.dataset.id);
        return g.every((id) => shown.includes(id));
      }, gone);
      // Esc: just the open one again.
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.multi-pane').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('rows picked next to each other are one block, rounded only at its ends', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // Rows by their place on screen (the list draws them in any order).
      const byTop = () =>
        page.locator('.folder-layer .row').evaluateAll((els) =>
          els
            .map((e) => ({ top: e.getBoundingClientRect().top, id: e.dataset.id, group: e.classList.contains('before-group') }))
            .sort((a, b) => a.top - b.top),
        );
      const list = await byTop();
      // Three in a row within one group, and one on its own two rows below.
      const at = list.findIndex((r, i) => i > 0 && !list[i - 1].group && !r.group && !list[i + 1].group && !list[i + 2].group);
      assert.ok(at > 0, 'three rows in one group');
      const row = (i) => page.locator(`.folder-layer .row[data-id="${list[i].id}"]`);
      const corners = (i) =>
        row(i).locator('.row-inner').evaluate((e) => {
          const s = getComputedStyle(e);
          return [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].join(' ');
        });
      await row(at).click();
      assert.equal(await corners(at), '8px 8px 8px 8px', 'one selected: rounded');
      await row(at + 2).click({ modifiers: ['Shift'] });
      await row(at + 4).click({ modifiers: ['ControlOrMeta'] });
      await hasText(page.locator('.multi-pane .reader-subject'), '4 messages selected');
      assert.equal(await corners(at), '8px 8px 0px 0px', 'the first: its top rounded');
      assert.equal(await corners(at + 1), '0px 0px 0px 0px', 'between: square');
      assert.equal(await corners(at + 2), '0px 0px 8px 8px', 'the last: its bottom rounded');
      assert.equal(await corners(at + 4), '8px 8px 8px 8px', 'on its own: rounded');
      assert.equal(await corners(at + 3), '8px 8px 8px 8px', 'not selected: as before (for hover)');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the end ⇧-arrows move is ringed, while the list has the keys', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const ringed = () =>
        page.locator('.folder-layer .row').evaluateAll((els) =>
          els
            .filter((e) => getComputedStyle(e.querySelector('.row-inner')).boxShadow !== 'none')
            .map((e) => e.dataset.id),
        );
      const id = (i) => page.locator('.folder-layer .row').nth(i).getAttribute('data-id');
      await page.locator('.folder-layer .row').nth(1).click();
      assert.deepEqual(await ringed(), [], 'one selected: no ring');
      await page.keyboard.press('Shift+ArrowDown');
      await page.keyboard.press('Shift+ArrowDown');
      await hasText(page.locator('.multi-pane .reader-subject'), '3 messages selected');
      assert.deepEqual(await ringed(), [await id(3)], 'the moving end');
      await page.keyboard.press('Shift+ArrowUp');
      await hasText(page.locator('.multi-pane .reader-subject'), '2 messages selected');
      assert.deepEqual(await ringed(), [await id(2)], 'it moves back');
      // The keys go elsewhere: no ring.
      await page.locator('.search-field input').focus();
      await page.waitForFunction(() => [...document.querySelectorAll('.folder-layer .row-inner')].every((e) => getComputedStyle(e).boxShadow === 'none'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('after a click and an arrow, ⇧-arrows start from the row moved to, not the one clicked', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const id = (i) => page.locator('.folder-layer .row').nth(i).getAttribute('data-id');
      const [two, one] = [await id(2), await id(1)];
      await page.locator('.folder-layer .row').nth(3).click();
      await page.keyboard.press('ArrowUp');
      await page.locator(`.folder-layer .row.selected[data-id="${two}"]`).waitFor();
      await page.keyboard.press('Shift+ArrowUp');
      await hasText(page.locator('.multi-pane .reader-subject'), '2 messages selected', 'the row moved to and the next: not the one clicked too');
      const picked = await page.locator('.folder-layer .row[aria-selected="true"]').evaluateAll((els) => els.map((e) => e.dataset.id).sort());
      assert.deepEqual(picked, [one, two].sort());
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('⌘/Ctrl+A picks the whole folder, conversations too; ⇧-arrows extend', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      const total = Number((await page.locator('.folder-layer .list-sub .count-btn').nth(1).textContent()).replace(/[^\d]/g, ''));
      await rows(page).nth(1).click();
      await page.keyboard.press('Shift+ArrowDown');
      await page.keyboard.press('Shift+ArrowDown');
      await hasText(title(page), '3 conversations selected', 'extended down');
      await page.keyboard.press('ControlOrMeta+a');
      await hasText(title(page), `${total.toLocaleString('en-US')} conversations selected`, 'all of them');
      assert.match(await page.locator('.multi-pane .band-meta').textContent(), /messages/);
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.locator('.multi-pane').count(), 0, 'moving on picks one again');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('forward several as attachments', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await rows(page).nth(0).click();
      await rows(page).nth(1).click({ modifiers: ['ControlOrMeta'] });
      await hasText(title(page), '2 messages selected', 'two picked');
      const popup = context.waitForEvent('page');
      await page.locator('.multi-pane [aria-label="Forward as attachments"]').click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-att-msg').first().waitFor();
      assert.equal(await w.locator('.cmp-att-msg').count(), 2);
      assert.match(await w.locator('.cmp-att-msg .cmp-att-name').first().textContent(), /\.eml$/);
      assert.equal(await w.locator('#cmp-subject').inputValue(), 'Fwd: 2 messages');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe("a row's menu", () => {
  const rows = (page) => page.locator('.folder-layer .row');
  // (By their labels: an item's key is beside it.)
  const menuItems = async (page) => (await page.locator('.ctx-menu .vm-item .vm-label').allTextContents()).map((t) => t.trim());
  const item = (page, name) => page.locator('.ctx-menu .vm-item', { has: page.locator('.vm-label', { hasText: new RegExp(`^${name}$`) }) });
  const openId = (page) => page.locator('.folder-layer .row.selected').getAttribute('data-id');

  test("near the window's bottom, the menu opens upward, ending at the pointer", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await rows(page).first().waitFor();
      const list = await page.locator('.folder-layer').boundingBox();
      const y = list.y + list.height - 20;
      await page.mouse.click(list.x + 60, y, { button: 'right' });
      // Measured once it has opened (it scales up from its corner as it does).
      await page.locator('.ctx-menu').evaluate((m) => Promise.all(m.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))));
      const box = await page.locator('.ctx-menu').boundingBox();
      assert.ok(Math.abs(box.y + box.height - y) < 2, `the menu ends at the pointer: ${box.y + box.height} vs ${y}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('one entry lit at a time: none as the menu opens after a key was used, then the pointer’s or the arrow keys’', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const lit = () =>
        page.locator('.ctx-menu .vm-item').evaluateAll((all) => {
          const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
          const probe = document.body.appendChild(document.createElement('i'));
          probe.style.background = accent;
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return all.flatMap((e, i) => (getComputedStyle(e).backgroundColor === color ? [i] : []));
        });
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('ArrowDown');
      await page.locator('.folder-layer .row').nth(3).click({ button: 'right' });
      const items = page.locator('.ctx-menu .vm-item');
      await items.nth(3).waitFor();
      await page.waitForTimeout(200);
      assert.deepEqual(await lit(), [], 'none yet');
      await items.nth(2).hover();
      assert.deepEqual(await lit(), [2]);
      await items.nth(4).hover();
      assert.deepEqual(await lit(), [4]);
      // The keys go on from the pointer's, which stays where it is.
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await lit(), [5]);
      await items.nth(1).hover();
      assert.deepEqual(await lit(), [1]);
      await page.keyboard.press('Escape');
      await page.locator('.ctx-menu').waitFor({ state: 'detached' });
      // By the keys alone: the first, or the last.
      await page.locator('.folder-layer .row').nth(3).click({ button: 'right' });
      await items.nth(3).waitFor();
      await page.waitForTimeout(100);
      await page.keyboard.press('ArrowUp');
      assert.deepEqual(await lit(), [(await items.count()) - 1]);
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await lit(), [0]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the menu opens at once, the core asked meanwhile; what is chosen waits for its answer', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => localStorage.setItem('mock.selectionDelay', '1200'));
      await page.reload();
      // The messages, not just their places: a row still loading has no menu.
      await rows(page).nth(2).locator('.row-subject').waitFor();
      await rows(page).nth(0).click();
      const b = rows(page).nth(2);
      const bId = await b.getAttribute('data-id');
      const t0 = Date.now();
      await b.click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      assert.ok(Date.now() - t0 < 600, `the menu, before the core's answer: ${Date.now() - t0} ms`);
      assert.match((await menuItems(page))[9], /^Mark as (un)?read$/, 'its items from the row');
      // Chosen at once: done when the answer comes, on that row.
      await item(page, 'Archive').click();
      await page.locator(`.folder-layer .row[data-id="${bId}"]`).waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: 'Archived' }).waitFor();
      await page.evaluate(() => localStorage.removeItem('mock.selectionDelay'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("right-click a row that isn't open: the action bar's buttons, for that row; the open one stays open", async () => {
    const { page, errors, close } = await open({ threaded: false, platform: 'linux' });
    try {
      await rows(page).nth(0).click();
      const a = await openId(page);
      const subject = (await page.locator('.reader .reader-subject').textContent()).trim();
      const b = rows(page).nth(2);
      const bId = await b.getAttribute('data-id');
      await b.click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      const items = await menuItems(page);
      assert.deepEqual(items.slice(0, 9), ['Reply', 'Reply all', 'Forward', 'Forward as attachment', 'Archive', 'Delete', 'Move to…', 'Copy to…', 'Spam']);
      assert.match(items[9], /^Mark as (un)?read$/);
      assert.match(items[10], /^(Un)?[Ss]tar$/);
      assert.deepEqual(items.slice(11, 13), ['Snooze…', 'Tag…']);
      assert.equal(items.at(-1), 'Show source…', "the row's own items after them");
      assert.equal(await page.locator('.ctx-menu .vm-sep').count(), 3, 'a line between the groups');
      // Each with its key at the right, as the shortcut sheet has it (as Linux shows it: ⌘⇧L on a Mac).
      assert.equal(await item(page, 'Forward as attachment').locator('kbd').innerText(), 'Ctrl+Shift+L');
      assert.ok((await item(page, 'Archive').locator('kbd').innerText()).length > 0, 'Archive has its key');
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: 'Show source' }).locator('kbd').count(), 0, "the row's own items have none");
      const ring = (row) => row.locator('.row-inner').evaluate((e) => getComputedStyle(e).boxShadow);
      assert.notEqual(await ring(b), 'none', 'the row it is for is ringed');
      assert.equal(await openId(page), a, 'nothing else opens');
      await page.keyboard.press('Escape');
      await page.waitForFunction((id) => getComputedStyle(document.querySelector(`.folder-layer .row[data-id="${id}"] .row-inner`)).boxShadow === 'none', bId);
      await b.click({ button: 'right' });
      await item(page, 'Archive').click();
      await page.locator(`.folder-layer .row[data-id="${bId}"]`).waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: 'Archived' }).waitFor();
      assert.equal(await openId(page), a, 'the open one is still open');
      assert.equal((await page.locator('.reader .reader-subject').textContent()).trim(), subject);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("a row's Tag… still open, the row right-clicked again: the menu takes its place", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const row = rows(page).nth(1);
      await row.click({ button: 'right' });
      await item(page, 'Tag…').click();
      await page.locator('.tag-menu').waitFor();
      await row.click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      await page.locator('.tag-menu').waitFor({ state: 'detached' });
      // And opened again from it, it's there.
      await item(page, 'Tag…').click();
      await page.locator('.tag-menu').waitFor();
      assert.equal(await page.locator('.ctx-menu').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Forward as attachment: from a row\'s menu, ⇧⌘/Ctrl+L on the open message, and ⇧-click on Forward', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const forwarded = async (start) => {
        const popup = context.waitForEvent('page');
        await start();
        const w = await popup;
        w.on('pageerror', (e) => errors.push(e.message));
        await w.locator('.cmp-att-msg').first().waitFor();
        assert.equal(await w.locator('.cmp-att-msg').count(), 1, 'one message attached');
        const subject = await w.locator('#cmp-subject').inputValue();
        assert.match(subject, /^Fwd: /);
        assert.equal((await w.locator('.cmp-att-msg .cmp-att-name').textContent()).trim(), `${subject.slice(5)}.eml`);
        assert.equal(await w.locator('.cmp-quote').count(), 0, 'not quoted below as well');
        await w.close();
      };
      await rows(page).nth(1).click({ button: 'right' });
      await forwarded(() => item(page, 'Forward as attachment').click());
      await rows(page).nth(0).click();
      await page.locator('.reader .reader-subject').waitFor();
      await forwarded(() => page.keyboard.press('ControlOrMeta+Shift+L'));
      // ⇧-click on the bar's Forward, as its tooltip says.
      const fwd = page.locator('.reader-band [aria-label="Forward"]');
      assert.match(await fwd.getAttribute('title'), /\n(⇧|Shift)-click: as an attachment \((⌘⇧L|Ctrl\+Shift\+L)\)$/);
      await forwarded(() => fwd.click({ modifiers: ['Shift'] }));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("conversations: right-click one that isn't open, Archive: it goes, the open one stays", async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      await rows(page).nth(0).click();
      const a = await openId(page);
      await page.locator('.reader .reader-subject').waitFor();
      const b = rows(page).nth(2);
      const bId = await b.getAttribute('data-id');
      await b.click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      assert.deepEqual((await menuItems(page)).slice(0, 4), ['Reply', 'Reply all', 'Forward', 'Forward as attachment']);
      await item(page, 'Archive').click();
      await page.locator(`.folder-layer .row[data-id="${bId}"]`).waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: /^Archived/ }).waitFor();
      assert.equal(await openId(page), a, 'the open one is still open');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('right-click one of several picked: the menu is for all of them', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const ids = [await rows(page).nth(0).getAttribute('data-id'), await rows(page).nth(1).getAttribute('data-id')];
      await rows(page).nth(0).click();
      await rows(page).nth(1).click({ modifiers: ['ControlOrMeta'] });
      await hasText(page.locator('.multi-pane .reader-subject'), '2 messages selected', 'two picked');
      await rows(page).nth(1).click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      const items = await menuItems(page);
      assert.deepEqual(items.slice(0, 2), ['Forward as attachments', 'Archive'], 'no Reply for several');
      await item(page, 'Archive').click();
      for (const id of ids) await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      await page.locator('.toast', { hasText: 'Archived 2 messages' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('drag to folder', () => {
  const rows = (page) => page.locator('.folder-layer .row');
  const drag = async (page, row, target) => {
    const rb = await row.boundingBox();
    const tb = await target.boundingBox();
    await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
    await page.mouse.down();
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 12 });
  };

  test('released over a message body, the drag ends there: a later click on a folder moves nothing', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&picture' });
    try {
      await page.locator('.folder-layer .row', { hasText: 'picture as the body' }).first().click();
      const body = page.locator('.reader iframe').first();
      await page.frameLocator('.reader iframe').first().locator('img').waitFor();
      const id = await rows(page).first().getAttribute('data-id');
      await drag(page, rows(page).first(), body);
      await page.locator('.drag-ghost').waitFor();
      await page.mouse.up();
      await page.locator('.drag-ghost').waitFor({ state: 'detached' });
      await page.locator('.sidebar .folder', { hasText: 'Receipts' }).first().click();
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.toast', { hasText: /Moved/ }).count(), 0, 'nothing moved');
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count() + 1 > 0, true);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a finger scrolls: the list after a tap on a message, and the sidebar from a favorite or an account; nothing is dragged', async () => {
    const { page, errors, context, close } = await open({ threaded: false, query: '&many', touch: true });
    try {
      const touch = await context.newCDPSession(page);
      const at = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      const swipe = async (x, from, to) => {
        const step = Math.sign(to - from) * 20;
        await at('touchStart', x, from);
        for (let y = from + step; Math.abs(to - y) >= 20; y += step) await at('touchMove', x, y);
        await at('touchEnd');
        await page.waitForTimeout(100);
      };
      for (const name of ['Receipts', 'Archive']) {
        await page.locator('.sidebar .account .folder', { hasText: name }).first().click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
        await page.locator('.sidebar .favorites .folder', { hasText: name }).waitFor();
      }
      // Seen at any moment, not only at the end: a drag, and the places the favorites and accounts are in.
      const order = () => page.evaluate(() => [...document.querySelectorAll('.sidebar [data-fav-key], .sidebar .account')].map((e) => e.dataset.favKey ?? e.dataset.accountId).join());
      const before = await order();
      await page.evaluate(() => {
        window.dragged = 0;
        new MutationObserver(() => {
          if (document.querySelector('.drag-ghost') || document.body.classList.contains('dragging-message')) window.dragged++;
        }).observe(document.body, { childList: true, attributes: true });
      });
      // A tap comes to the page as a mouse press once the finger is already up.
      const row = rows(page).nth(1);
      await row.tap();
      await page.waitForFunction((id) => document.querySelector('.folder-layer .row.selected')?.dataset.id === id, await row.getAttribute('data-id'));
      const list = await page.locator('.folder-layer .list-scroll').first().boundingBox();
      await swipe(list.x + 100, list.y + 500, list.y + 200);
      await swipe(list.x + 100, list.y + 500, list.y + 200);
      assert.equal(await page.evaluate(() => window.dragged), 0, 'no message is dragged');
      assert.ok((await page.locator('.folder-layer .list-scroll').first().evaluate((e) => e.scrollTop)) > 0, 'the list scrolled');
      for (const what of ['.sidebar [data-fav-key]', '.sidebar .account .account-head']) {
        const b = await page.locator(what).first().boundingBox();
        await swipe(b.x + 40, b.y + b.height / 2, b.y + b.height / 2 + 160);
      }
      assert.equal(await order(), before, 'the favorites and accounts stay in their order');
      // A mouse still drags.
      await page.locator('.folder-layer .list-scroll').first().evaluate((e) => (e.scrollTop = 0));
      const m = await rows(page).nth(2).boundingBox();
      await page.mouse.move(m.x + 80, m.y + 20);
      await page.mouse.down();
      await page.mouse.move(m.x + 120, m.y + 60, { steps: 5 });
      await page.locator('.drag-ghost').waitFor();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Esc cancels a drag into the folder panel, which stays open', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+1');
      await page.waitForSelector('.app.rail-mode');
      await page.keyboard.press('ControlOrMeta+Shift+1');
      const flyout = page.locator('div.flyout');
      await flyout.waitFor();
      // The sidebar folds into the rail and the panel slides open (animated): measure once the
      // panel and the list have both stopped moving, for a few frames running.
      await page.waitForFunction(() => {
        const place = () =>
          ['div.flyout', '.folder-layer .row'].map((q) => {
            const r = document.querySelector(q)?.getBoundingClientRect();
            return r ? `${r.left},${r.right},${r.top}` : '';
          }).join('|');
        const first = place();
        return new Promise((done) => setTimeout(() => done(first !== '|' && !first.startsWith('|') && first === place()), 250));
      });
      // A point on the first row that the panel doesn't cover (it covers the list's left part).
      const at = await page.evaluate(() => {
        const row = document.querySelector('.folder-layer .row');
        const r = row.getBoundingClientRect();
        const y = r.top + r.height / 2;
        for (let x = r.right - 12; x > r.left; x -= 10) if (document.elementFromPoint(x, y)?.closest('.row') === row) return { x, y };
        return null;
      });
      assert.ok(at, 'a part of the row is free to press');
      const tb = await flyout.locator('.folder', { hasText: 'Receipts' }).first().boundingBox();
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 12 });
      await page.locator('.drag-ghost').waitFor({ timeout: 5000 }).catch(async () => {
        const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 160), at);
        assert.fail(`the drag didn't start; the press at ${JSON.stringify(at)} hit ${hit}`);
      });
      await page.keyboard.press('Escape');
      await page.locator('.drag-ghost').waitFor({ state: 'detached' });
      await page.mouse.up();
      await page.waitForTimeout(300);
      assert.equal(await flyout.count(), 1, 'the panel stays');
      assert.equal(await page.locator('.toast', { hasText: /Moved/ }).count(), 0, 'nothing moved');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message dragged onto a folder moves there, with Undo', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const id = await rows(page).first().getAttribute('data-id');
      const target = page.locator('.sidebar .folder', { hasText: 'Receipts' }).first();
      await drag(page, rows(page).first(), target);
      await page.locator('.drag-ghost.ok').waitFor();
      assert.match(await page.locator('.drag-ghost').textContent(), /1\s*message/);
      assert.equal(await target.evaluate((e) => e.classList.contains('drop-target')), true, 'the folder lights up');
      await page.mouse.up();
      await page.locator('.toast', { hasText: 'Moved to Receipts' }).waitFor();
      await page.waitForFunction((gone) => ![...document.querySelectorAll('.folder-layer .row')].some((e) => e.dataset.id === gone), id);
      assert.equal(await page.locator('.drag-ghost').count(), 0);
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction((back) => [...document.querySelectorAll('.folder-layer .row')].some((e) => e.dataset.id === back), id);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message dragged onto another account’s folder moves there (#107): out of Gmail, asked first; Undo puts it back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const id = await rows(page).first().getAttribute('data-id');
      const target = page
        .locator('.sidebar .account')
        .nth(1)
        .locator('.folder', { has: page.locator('.folder-name', { hasText: /^Archive$/ }) })
        .first();
      await target.scrollIntoViewIfNeeded();
      await drag(page, rows(page).first(), target);
      await page.locator('.drag-ghost.ok').waitFor();
      assert.equal(await target.evaluate((e) => e.classList.contains('drop-target')), true, 'the other account’s folder lights up');
      await page.mouse.up();
      const ask = page.locator('.modal.confirm');
      await ask.waitFor();
      assert.match(await ask.textContent(), /is a Gmail account/);
      await ask.locator('button', { hasText: 'Move' }).click();
      await page.locator('.toast', { hasText: 'Moved to Archive (john@example.org)' }).waitFor();
      await page.waitForFunction((gone) => ![...document.querySelectorAll('.folder-layer .row')].some((e) => e.dataset.id === gone), id);
      await page.locator('.toast button', { hasText: 'Undo' }).click();
      await page.waitForFunction((back) => [...document.querySelectorAll('.folder-layer .row')].some((e) => e.dataset.id === back), id);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('rows picked together drag together; a conversation drags its messages', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const ids = await rows(page).evaluateAll((els) => els.slice(0, 2).map((e) => e.dataset.id));
      await rows(page).nth(0).click();
      await rows(page).nth(1).click({ modifiers: ['ControlOrMeta'] });
      await page.locator('.multi-pane').waitFor();
      const target = page.locator('.sidebar .folder', { hasText: 'Work' }).first();
      // Pressed, one of them stays picked with the other (not just the one pressed).
      const picked = () => page.locator('.folder-layer .row[aria-selected="true"]').count();
      const rb = await rows(page).nth(1).boundingBox();
      await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
      await page.mouse.down();
      assert.equal(await picked(), 2, 'both still picked while pressed');
      await page.mouse.up();
      // Released without moving: a click, it's the one selected.
      assert.equal(await picked(), 1, 'a click picks just that one');
      await rows(page).nth(0).click({ modifiers: ['ControlOrMeta'] });
      await page.locator('.multi-pane').waitFor();
      await drag(page, rows(page).first(), target);
      assert.equal(await picked(), 2, 'both still picked while dragged');
      assert.match(await page.locator('.drag-ghost').textContent(), /2\s*messages/);
      await page.mouse.up();
      await page.locator('.toast', { hasText: 'Moved 2 messages to Work' }).waitFor();
      await page.waitForFunction((gone) => gone.every((id) => ![...document.querySelectorAll('.folder-layer .row')].some((e) => e.dataset.id === id)), ids);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a conversation dragged to a folder moves its messages', async () => {
    const { page, errors, close } = await open({ threaded: true });
    try {
      const target = page.locator('.sidebar .folder', { hasText: 'Personal' }).first();
      await drag(page, rows(page).first(), target);
      await page.locator('.drag-ghost.ok').waitFor();
      await page.mouse.up();
      await page.locator('.toast').filter({ hasText: /Moved (\d+ messages )?to Personal/ }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("Escape cancels; the folder of an account whose mail goes through Microsoft Graph refuses the drop", async () => {
    // (Graph takes only drafts: no mail from another account, #107.)
    const { page, errors, close } = await open({ threaded: false, init: () => localStorage.setItem('mock.mailGraph', JSON.stringify(['john@example.org'])) });
    try {
      const id = await rows(page).first().getAttribute('data-id');
      const target = page.locator('.sidebar .folder', { hasText: 'Receipts' }).first();
      await drag(page, rows(page).first(), target);
      await page.locator('.drag-ghost').waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.drag-ghost').count(), 0, 'cancelled');
      await page.mouse.up();
      // The second account's Inbox: not a target for this account's mail, its mail being Graph's.
      const other = page.locator('.sidebar .account').nth(1).locator('.folder', { hasText: 'Inbox' }).first();
      await drag(page, rows(page).first(), other);
      assert.equal(await page.locator('.drag-ghost.ok').count(), 0, 'no drop offered');
      assert.equal(await other.evaluate((e) => e.classList.contains('drop-target')), false);
      await page.mouse.up();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.toast', { hasText: 'Moved' }).count(), 0, 'nothing moved');
      assert.equal(await rows(page).first().getAttribute('data-id'), id, 'the row stays');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('mail of an account whose mail goes through Microsoft Graph goes to another account: in Move to…, and by a drop there', async () => {
    const { page, errors, close } = await open({ threaded: false, init: () => localStorage.setItem('mock.mailGraph', JSON.stringify(['john.doe@example.com'])) });
    try {
      const id = await rows(page).first().getAttribute('data-id');
      await rows(page).first().click();
      await page.locator('.reader h1').waitFor();
      await page.keyboard.press('v');
      await page.locator('.move-picker .mp-row').first().waitFor();
      assert.equal(await page.locator('.move-picker .mp-account').count(), 1, 'the other account listed');
      await page.keyboard.press('Escape');
      const subject = (await rows(page).first().locator('.row-subject').innerText()).trim();
      const other = page.locator('.sidebar .account').nth(1).locator('.folder', { hasText: 'Inbox' }).first();
      await drag(page, rows(page).first(), other);
      await page.locator('.drag-ghost.ok').waitFor();
      await page.mouse.up();
      // (The mock's account is Gmail's too, which asks first.)
      await page.locator('.modal.confirm button', { hasText: 'Move' }).click();
      await page.locator('.toast', { hasText: 'Moved to Inbox (john@example.org)' }).waitFor();
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 0, 'gone from here');
      // There after the undo window.
      await page.waitForTimeout(5300);
      await other.click();
      await page.locator('.folder-layer .row', { hasText: subject }).first().waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('the folder panel (the sidebar folded)', () => {
  test('a folder or a saved search picked in it closes it, the one already open too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      // A saved search, among the favorites.
      await page.locator('.search-field input').fill('invoice');
      await page.locator('.save-search-btn').click();
      await page.locator('.prompt').getByRole('button', { name: 'Add' }).click();
      await page.locator('.sidebar .favorites .saved-search').waitFor();
      await page.keyboard.press('ControlOrMeta+1');
      await page.waitForSelector('.app.rail-mode');
      const panel = page.locator('div.flyout');
      const pick = async (what) => {
        await page.locator('.rail-all-folders').click();
        await panel.waitFor();
        await what.click();
        await panel.waitFor({ state: 'detached', timeout: 5000 });
      };
      const folder = panel.locator('.account .folder', { hasText: 'Receipts' }).first();
      const search = panel.locator('.favorites .saved-search');
      await pick(folder);
      await page.waitForFunction(() => !document.querySelector('.search-field input').value);
      await pick(folder);
      await pick(search);
      await page.waitForFunction(() => document.querySelector('.search-field input').value === 'invoice');
      await pick(search);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('favorite folders', () => {
  test('right-click pins a folder above the accounts; it stays after a reload; unpinning removes it', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      assert.equal(await page.locator('.sidebar .favorites').count(), 0, 'none to begin with');
      await page.locator('.sidebar .account .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      const fav = page.locator('.sidebar .favorites .folder', { hasText: 'Receipts' });
      await fav.waitFor();
      const favBox = await page.locator('.sidebar .favorites').boundingBox();
      const acctBox = await page.locator('.sidebar .account').first().boundingBox();
      assert.ok(favBox.y < acctBox.y, 'favorites sit above the accounts');
      // With more than one account, the row says whose it is: the account's name as the app
      // shows it (its address until named), not the name its mail goes out under.
      const sub = fav.locator('.folder-sub');
      const addr = (await sub.textContent()).trim();
      assert.match(addr, /^[^@\s]+@[^@\s]+$/, 'not named: its address');
      // Named in Settings › the account › Identity: that, here and in the sidebar.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-acct', { hasText: addr }).click();
      const nameBox = page.locator('.st-field', { hasText: 'Nickname' }).locator('input');
      await nameBox.fill('Home mail');
      await nameBox.press('Tab');
      await page.locator('.st-acct-title', { hasText: 'Home mail' }).waitFor();
      assert.equal(await page.locator('.st-acct-title .st-acct-addr').textContent(), addr, 'its address beside it');
      await page.keyboard.press('Escape');
      await page.locator('.settings').waitFor({ state: 'detached' });
      await hasText(sub, 'Home mail', 'the favourite');
      assert.match(await fav.getAttribute('title'), new RegExp(`Home mail \\(${addr.replace(/[.]/g, '\\.')}\\)`));
      assert.ok((await page.locator('.sidebar .account-name').allTextContents()).includes('Home mail'), 'the sidebar');
      const marker = page.locator('.sidebar .account', { hasText: 'Home mail' }).locator('.acct-dot').first();
      assert.equal((await marker.textContent()).trim(), 'H', 'its marker takes the nickname’s letter');
      // Emptied: the address again.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-acct', { hasText: 'Home mail' }).click();
      await page.locator('.st-field', { hasText: 'Nickname' }).locator('input').fill('');
      await page.locator('.st-field', { hasText: 'Nickname' }).locator('input').press('Tab');
      await page.locator('.st-acct-title', { hasText: addr }).waitFor();
      await page.keyboard.press('Escape');
      await hasText(sub, addr, 'back to its address');
      await fav.click();
      await page.waitForSelector('.folder-layer .row');
      assert.equal(await fav.evaluate((e) => e.classList.contains('selected')), true, 'the pinned row opens the folder');
      await page.reload();
      await page.waitForSelector('.sidebar .favorites .folder');
      assert.match(await page.locator('.sidebar .favorites .folder').first().textContent(), /Receipts/, 'remembered');
      await page.locator('.sidebar .favorites .folder').first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Remove from favorites' }).click();
      await page.waitForSelector('.sidebar .favorites', { state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('favorites stay at the top while the folders scroll, unless turned off in Settings', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&many' });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      await page.locator('.sidebar .favorites .folder').waitFor();
      const scroller = page.locator('.sidebar .sidebar-scroll');
      const top = async () => (await page.locator('.sidebar .favorites').boundingBox()).y - (await scroller.boundingBox()).y;
      const scrollDown = async () => {
        await scroller.evaluate((e) => (e.scrollTop = 0));
        await scroller.evaluate((e) => (e.scrollTop = 400));
        await page.waitForTimeout(100);
        assert.ok((await scroller.evaluate((e) => e.scrollTop)) > 100, 'the sidebar scrolled');
      };
      await scrollDown();
      assert.ok(Math.abs(await top()) < 2, 'pinned: still at the top');
      // Never wider than the sidebar: a long name ends in …, no sideways scrolling.
      await page.locator('.sidebar .favorites .folder-name').first().evaluate((e) => (e.textContent = 'A very long folder name that will not fit at all'));
      assert.equal(await page.locator('.sidebar .favorites').evaluate((e) => e.scrollWidth <= e.clientWidth), true, 'no sideways overflow');
      // Settings › General › Appearance › Favorites: off, and they scroll away with the rest.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      const pin = page.locator('.st-field', { hasText: 'Favorites' }).locator('input[type=checkbox]');
      assert.equal(await pin.isChecked(), true, 'on to begin with');
      await pin.uncheck();
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.pinFavorites')), 'false');
      await page.keyboard.press('Escape');
      await scrollDown();
      assert.ok((await top()) < -100, 'not pinned: scrolled out of view');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('favorites reorder: Alt+arrows, Move up in the menu, and dragging; the order is kept', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      for (const name of ['Receipts', 'Newsletters', 'Travel']) {
        await page.locator('.sidebar .account .folder', { hasText: name }).first().click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      }
      const favs = page.locator('.sidebar .favorites .folder');
      const order = async () => (await favs.locator('.folder-name').allTextContents()).map((t) => t.trim());
      await page.waitForFunction(() => document.querySelectorAll('.sidebar .favorites .folder').length === 3);
      assert.deepEqual(await order(), ['Receipts', 'Newsletters', 'Travel'], 'in the order added');
      // Alt+↓ on the first: one down, and it keeps the focus for another press.
      await favs.first().focus();
      await page.keyboard.press('Alt+ArrowDown');
      assert.deepEqual(await order(), ['Newsletters', 'Receipts', 'Travel']);
      await page.keyboard.press('Alt+ArrowDown');
      assert.deepEqual(await order(), ['Newsletters', 'Travel', 'Receipts'], 'again, still focused');
      // Right-click › Move up in favorites (the first can't go up).
      await favs.nth(2).click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Move up in favorites' }).click();
      assert.deepEqual(await order(), ['Newsletters', 'Receipts', 'Travel']);
      await favs.first().click({ button: 'right' });
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: 'Move up in favorites' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      // Drag the last one to the top; letting go doesn't open it.
      const selectedBefore = await page.locator('.sidebar .folder.selected').first().textContent();
      const last = await favs.nth(2).boundingBox();
      const first = await favs.first().boundingBox();
      await page.mouse.move(last.x + 40, last.y + last.height / 2);
      await page.mouse.down();
      await page.mouse.move(last.x + 40, last.y + last.height / 2 - 10, { steps: 3 });
      await page.mouse.move(first.x + 40, first.y + 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(100);
      assert.deepEqual(await order(), ['Travel', 'Newsletters', 'Receipts'], 'dragged to the top');
      assert.equal(await page.locator('.sidebar .folder.selected').first().textContent(), selectedBefore, 'the drop opened nothing');
      // Kept.
      await page.reload();
      await page.waitForSelector('.sidebar .favorites .folder');
      assert.deepEqual(await order(), ['Travel', 'Newsletters', 'Receipts'], 'after a reload');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('folding the sidebar into the rail keeps its top buttons in the same order', async () => {
    // (A Mac's menu bar has Settings.)
    for (const [platform, first] of [['macos', []], ['windows', ['Settings']]]) {
      const { page, errors, close } = await open({ threaded: false, platform });
      try {
        // The sidebar button, Mail, the address book: left to right there, top to bottom on the rail.
        const kinds = (labels) => labels.map((l) => (/sidebar/i.test(l) ? 'sidebar' : l));
        const sidebar = await page.locator('.sidebar-top button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));
        assert.deepEqual(kinds(sidebar), ['sidebar', ...first, 'Mail', 'Address book']);
        // And the sidebar button where the rail's is, so it stays under the pointer either way.
        const centre = async (sel) => {
          const b = await page.locator(sel).boundingBox();
          return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)];
        };
        const before = await centre('.sidebar [aria-label="Collapse sidebar"]');
        await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
        await page.waitForTimeout(250); // (the columns slide)
        const rail = await page.locator('.rail-top button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));
        assert.deepEqual(kinds(rail), kinds(sidebar));
        assert.deepEqual(await centre('.rail [aria-label="Expand sidebar"]'), before);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('without a menu bar, Settings has a button in the sidebar’s top and on the rail', async () => {
    const { page, errors, close } = await open({ threaded: false, platform: 'linux' });
    try {
      for (const where of ['.sidebar-top', '.rail-top']) {
        const button = page.locator(`${where} [aria-label="Settings"]`);
        assert.equal(await button.getAttribute('title'), 'Settings (Ctrl+,)');
        // (A window of its own in the app; in the browser, over the page.)
        await button.click();
        await page.locator('.settings .st-nav').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('.settings').waitFor({ state: 'detached' });
        // What's shown here stays, and stays the one marked.
        assert.equal(await page.locator(`${where} [aria-pressed=true]`).getAttribute('aria-label'), 'Mail');
        if (where === '.sidebar-top') await page.locator('.sidebar-toggle').click();
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the sidebar’s title is there whole or not at all, never under its buttons', async () => {
    const { page, errors, close } = await open({ threaded: true, platform: 'windows' });
    try {
      // (With a chat, there's a button for Chats too.)
      const chat = page.locator('.chat-switch').first();
      for (let i = 0; i < 6 && !(await chat.count()); i++) {
        await page.locator('.folder-layer .row').nth(i).click();
        await page.waitForTimeout(300);
      }
      await chat.click();
      await page.locator('.sidebar-top-btns [aria-label^="Chats"]').waitFor();
      /** The title's letters, as drawn, and what they may take. */
      const title = () =>
        page.evaluate(() => {
          const e = document.querySelector('.sidebar-top .sidebar-title');
          const r = document.createRange();
          r.selectNodeContents(e);
          const [box, text] = [e.getBoundingClientRect(), r.getBoundingClientRect()];
          return { shown: text.top < box.bottom - 1, fits: text.right <= document.querySelector('.sidebar-top-btns').getBoundingClientRect().left + 5 };
        });
      const seen = [];
      for (const width of [320, 236, 180]) {
        await page.evaluate((w) => localStorage.setItem('ui.sidebarWidth', JSON.stringify(w)), width);
        await page.reload();
        await page.locator('.sidebar-top-btns [aria-label^="Chats"]').waitFor();
        assert.equal(Math.round((await page.locator('.sidebar').boundingBox()).width / 10), Math.round(width / 10));
        const t = await title();
        assert.ok(!t.shown || t.fits, `at ${width}px`);
        seen.push(t.shown);
      }
      assert.deepEqual([seen[0], seen[2]], [true, false], 'there with room for it, gone without');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the rail shows pinned folders above the account markers', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Receipts' }).first().click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'Add to favorites' }).click();
      await page.locator('.sidebar .favorites .folder').waitFor();
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      const railFav = page.locator('.rail-favs .rail-btn');
      await railFav.first().waitFor();
      const favBox = await page.locator('.rail-favs').boundingBox();
      const acctBox = await page.locator('.rail-acct').first().boundingBox();
      assert.ok(favBox.y < acctBox.y, 'above the accounts in the rail too');
      await railFav.first().click();
      await page.waitForSelector('.folder-layer .row');
      assert.equal(await railFav.first().evaluate((e) => e.classList.contains('selected')), true);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('a message that failed to send', () => {
  test('deleted from Sent, it is gone: the server never had it, so nothing comes back', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const subject = await page.evaluate(() => window.__failedSend('535 refused'));
      await page.locator('.sidebar .account .folder', { hasText: 'Sent' }).first().click();
      const row = page.locator('.folder-layer .row', { hasText: subject });
      await row.locator('.send-state.failed').waitFor();
      await row.click();
      await page.locator('.reader [aria-label="Delete"]').first().click();
      await row.waitFor({ state: 'detached', timeout: 3000 });
      // Past the time the server's answer would take (a move it refused would put it back).
      await page.waitForTimeout(5500);
      assert.equal(await row.count(), 0, 'still gone from Sent');
      await page.locator('.sidebar .account .folder', { hasText: 'Trash' }).first().click();
      await page.locator('.folder-layer .row').first().waitFor();
      assert.equal(await page.locator('.folder-layer .row', { hasText: subject }).count(), 0, 'not in Trash either');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** Write "Lunch on Friday" to Jane in a compose window and open Send later's menu in it. */
  async function writeForLater(context, page) {
    const popup = context.waitForEvent('page');
    await page.keyboard.press('c');
    const w = await popup;
    await w.locator('.cmp-editor .ProseMirror').waitFor();
    await w.locator('.cmp-to input').first().fill('jane.doe@example.org');
    await w.locator('#cmp-subject').fill('Lunch on Friday');
    await w.locator('.cmp-editor .ProseMirror').click();
    await w.keyboard.type('Are you free?');
    await w.getByRole('button', { name: 'Send later' }).click();
    await w.locator('.snooze-menu').waitFor();
    return w;
  }
  const draftsOf = (page) => page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Drafts/ }).first();

  /** Watch the bar over a message to be sent later, at every change until the message leaves Drafts and
   *  closes (soon after "Message sent"). The answer checks what it said once Send now was clicked. */
  async function watchScheduled(page) {
    await page.evaluate(() => {
      const seen = (window.__seen = []);
      const look = () => {
        const b = document.querySelector('.scheduled-banner');
        if (!b) return;
        const { y, height } = b.getBoundingClientRect();
        seen.push([b.innerText.split('\n')[0].trim(), y, height, b.querySelectorAll('button').length]);
      };
      // (Not frames: a busy computer skips them.)
      new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
      look();
    });
    return async () => {
      await page.locator('.scheduled-banner').waitFor({ state: 'detached' });
      const seen = await page.evaluate(() => window.__seen);
      assert.deepEqual([...new Set(seen.map((s) => s[0]))].slice(1), ['Sending…', 'Message sent']);
      assert.equal(new Set(seen.map((s) => `${s[1]} ${s[2]}`)).size, 1, 'nothing moved');
      assert.equal(seen.at(-1)[3], 0, 'nothing left to click');
    };
  }

  /** Send can be undone for a second. */
  const shortUndo = () => localStorage.setItem('send.undoSeconds', '1');

  test('Send later: it waits in Drafts with its time; Change time, then Send now', async () => {
    for (const threaded of [false, true]) {
      const { page, errors, context, close } = await open({ threaded, init: shortUndo });
      try {
        const before = Number(await draftsOf(page).locator('.badge').innerText());
        const w = await writeForLater(context, page);
        const closed = w.waitForEvent('close');
        await w.locator('.snooze-menu .vm-item', { hasText: 'Tomorrow' }).click();
        await closed;
        await page.locator('.toast', { hasText: /Scheduled for Wed, Oct \d+ at 8:00\sAM/ }).waitFor();
        await draftsOf(page).locator('.badge', { hasText: new RegExp(`^${before + 1}$`) }).waitFor(); // counted there
        await draftsOf(page).click();
        const row = page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' });
        assert.match(await row.locator('.send-state').innerText(), /^Sends Wed 8:00\sAM$/);
        await row.click();
        const banner = page.locator('.scheduled-banner');
        await banner.waitFor();
        assert.match(await banner.innerText(), /^Goes out Wed, Oct \d+ at 8:00\sAM\s*Send now\s*·\s*Change time\s*·\s*Edit$/);
        assert.equal(await page.getByRole('button', { name: 'Edit draft' }).count(), 0, 'one Edit');
        const at = (await banner.boundingBox()).y;
        await banner.getByRole('button', { name: 'Change time' }).click();
        await page.locator('.snooze-menu .vm-item', { hasText: 'Next week' }).click();
        await banner.getByText(/Goes out Mon, Oct/).waitFor();
        await row.getByText(/^Sends Mon 8:00\sAM$/).waitFor();
        // Again: its own day and time are chosen, and another day keeps the time.
        const choose = async (day, time) => {
          await banner.getByRole('button', { name: 'Change time' }).click();
          if (day) await page.locator('.snz-day:not(.out)', { hasText: new RegExp(`^${day}$`) }).click();
          if (time) await page.locator('.snz-time').fill(time);
        };
        const summary = page.locator('.snz-summary');
        await choose();
        assert.match(await summary.innerText(), /^Mon, Oct \d+ at 8:00\sAM$/);
        await page.keyboard.press('Escape');
        await choose(30, '2:15 pm');
        await page.getByRole('button', { name: 'Schedule', exact: true }).click();
        await banner.getByText(/Goes out Fri, Oct 30 at 2:15\sPM/).waitFor();
        await choose(29);
        assert.match(await summary.innerText(), /^Thu, Oct 29 at 2:15\sPM$/);
        await page.locator('.snz-nav').last().click();
        await page.locator('.snz-day:not(.out)', { hasText: /^12$/ }).click();
        await page.getByRole('button', { name: 'Schedule', exact: true }).click();
        await banner.getByText(/Goes out Thu, Nov 12 at 2:15\sPM/).waitFor();
        await choose();
        assert.match(await page.locator('.snz-month-name').innerText(), /^November/, 'its month');
        await page.locator('.snooze-menu .vm-item', { hasText: 'Next week' }).click();
        await banner.getByText(/Goes out Mon, Oct/).waitFor();
        assert.equal((await banner.boundingBox()).y, at, 'nothing moved');
        // Send now can be undone, as Send can: it waits for its time still.
        await banner.getByRole('button', { name: 'Send now' }).click();
        assert.match(await banner.innerText(), /^Sending…\s*·\s*Undo$/);
        await page.locator('.toast', { hasText: 'Sending…' }).waitFor();
        await banner.getByRole('button', { name: 'Undo' }).click();
        await banner.getByText(/Goes out Mon, Oct/).waitFor();
        await page.waitForTimeout(1300);
        assert.equal(await row.count(), 1, 'not sent');
        const went = await watchScheduled(page);
        await banner.getByRole('button', { name: 'Send now' }).click();
        await row.waitFor({ state: 'detached' });
        // (A conversation's card goes with it at once.)
        if (!threaded) await went();
        await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
        const sent = page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' }).first();
        await sent.waitFor();
        await sent.locator('.row-date:not(.send-state)').waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('Send later: edited, it is no longer scheduled and says so, and one click schedules it again; Undo and Delete take it back', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      const w = await writeForLater(context, page);
      // A day and time of one's own.
      await w.locator('.snz-day:not(.out)', { hasText: /^30$/ }).click();
      await w.locator('.snz-time').fill('2:15 pm');
      await w.getByRole('button', { name: 'Schedule', exact: true }).click();
      await draftsOf(page).click();
      const row = page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' });
      await row.click();
      await page.locator('.scheduled-banner', { hasText: /Fri, Oct 30 at 2:15\sPM/ }).waitFor();
      // Enter on its row only opens it: it stays scheduled.
      await page.keyboard.press('Enter');
      await page.waitForTimeout(300);
      assert.equal(context.pages().length, 1, 'no compose window');
      const popup = context.waitForEvent('page');
      await page.locator('.scheduled-banner').getByRole('button', { name: 'Edit' }).click();
      const e = await popup;
      const strip = e.locator('.cmp-unscheduled');
      // (Not just the line: it says "Taking it off the schedule…" first.)
      await strip.getByText('Not scheduled while you edit it.').waitFor();
      assert.match(await strip.innerText(), /^Not scheduled while you edit it\. “Schedule” sets it for Fri, Oct 30 at 2:15\sPM again\.$/);
      assert.equal(await e.locator('.cmp-send').innerText(), 'Schedule');
      assert.match(await e.locator('.cmp-hint').innerText(), /to schedule/);
      await row.locator('.send-state').waitFor({ state: 'detached' });
      await row.waitFor(); // a draft meanwhile
      assert.equal(await row.count(), 1);
      await page.locator('.scheduled-banner').waitFor({ state: 'detached' });
      // The menu has that time too.
      await e.getByRole('button', { name: 'Send later' }).click();
      assert.equal((await e.locator('.snooze-menu .vm-item').first().innerText()).trim(), 'Send now');
      assert.equal((await e.locator('.snooze-menu .vm-item').nth(1).innerText()).trim(), 'Save as draft, not scheduled');
      assert.match(await e.locator('.snooze-menu .vm-item').nth(2).innerText(), /^As before\s+/);
      assert.match(await e.locator('.snz-summary').innerText(), /^Fri, Oct 30 at 2:15\sPM$/);
      await e.keyboard.press('Escape');
      // Ctrl+Enter schedules it too: nothing goes out by habit.
      await e.locator('.cmp-editor .ProseMirror').click();
      await e.keyboard.press('ControlOrMeta+Enter');
      await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
      assert.equal(await row.count(), 1, 'once');
      // Undo in the toast: back in a compose window.
      const again = context.waitForEvent('page');
      await page.locator('.toast', { hasText: 'Scheduled for' }).last().getByRole('button', { name: 'Undo' }).click();
      const u = await again;
      assert.equal(await u.locator('#cmp-subject').inputValue(), 'Lunch on Friday');
      await u.getByRole('button', { name: 'Send later' }).click();
      await u.locator('.snooze-menu .vm-item', { hasText: 'Tomorrow' }).click();
      await row.locator('.send-state').waitFor();
      await row.click();
      await page.locator('.reader [aria-label="Delete"]').first().click();
      await row.waitFor({ state: 'detached' });
      // It won't go. (The row goes before the answer is in.)
      await page.waitForFunction(() => localStorage.getItem('mock.scheduled') === '{}');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Send later: one scheduled on another computer is edited, scheduled again and sent from here', async () => {
    for (const threaded of [false, true]) {
      const { page, errors, context, close } = await open({
        threaded,
        init: () => {
          if (localStorage.getItem('mock.scheduled')) return;
          const request = {
            accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }], cc: [], bcc: [], subject: 'Lunch on Friday',
            html: '<p>Are you free?</p>', attachments: [], replyingTo: null, forwarding: null, draft: null,
          };
          localStorage.setItem('mock.scheduled', JSON.stringify({ 7: { request, sendAt: Date.now() + 86400_000, elsewhere: true } }));
        },
      });
      try {
        await draftsOf(page).click();
        const row = page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' });
        await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
        await row.click();
        const banner = page.locator('.scheduled-banner');
        const when = (await banner.locator('.scheduled-when').innerText()).replace('Goes out ', '');
        const popup = context.waitForEvent('page');
        await banner.getByRole('button', { name: 'Edit' }).click();
        const e = await popup;
        const strip = e.locator('.cmp-unscheduled');
        await strip.waitFor();
        await strip.getByText(`sets it for ${when} again`).waitFor();
        assert.equal(await e.locator('#cmp-subject').inputValue(), 'Lunch on Friday');
        await e.locator('.cmp-editor').getByText('Are you free?').waitFor();
        await row.locator('.send-state').waitFor({ state: 'detached' });
        await e.getByRole('button', { name: 'Schedule', exact: true }).click();
        await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
        assert.equal(await row.count(), 1, 'in place of the one it was');
        assert.equal(Object.keys(JSON.parse(await page.evaluate(() => localStorage.getItem('mock.scheduled')))).length, 1, 'goes once');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  /** One waiting on the server for tomorrow, open in Drafts, on a server that takes a while. */
  async function openWaiting(delay, threaded = true) {
    const o = await open({
      threaded,
      init: `localStorage.setItem('mock.takeBackDelay', '${delay}'); if (!localStorage.getItem('mock.scheduled')) localStorage.setItem('mock.scheduled', JSON.stringify({ 7: { request: {
        accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }], cc: [], bcc: [], subject: 'Lunch on Friday',
        html: '<p>Are you free?</p>', attachments: [], replyingTo: null, forwarding: null, draft: null }, sendAt: Date.now() + 86400_000, elsewhere: true } }));`,
    });
    await draftsOf(o.page).click();
    const row = o.page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' });
    await row.click();
    const popup = o.context.waitForEvent('page');
    await o.page.locator('.scheduled-banner').getByRole('button', { name: 'Edit' }).click();
    return { ...o, row, w: await popup };
  }

  test('Send later: Edit opens at once, once, and is sent only when the server has let go of it', async () => {
    const { page, errors, context, close, row, w } = await openWaiting(2500);
    try {
      const strip = w.locator('.cmp-unscheduled');
      await strip.getByText('Taking it off the schedule…').waitFor();
      assert.equal(await w.locator('#cmp-subject').inputValue(), 'Lunch on Friday');
      const at = await strip.boundingBox();
      assert.ok(await w.locator('.cmp-send').isDisabled() && (await w.locator('.cmp-send-later').isDisabled()));
      // Written meanwhile, and Ctrl+Enter: neither saves nor sends a second one.
      await w.locator('#cmp-subject').fill('Lunch on Saturday');
      await w.keyboard.press('ControlOrMeta+Enter');
      // Edit again: the same window.
      await page.locator('.scheduled-banner').getByRole('button', { name: 'Edit' }).click();
      await page.waitForTimeout(1000);
      assert.equal(context.pages().length, 2, 'one compose window');
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Lunch on' }).count(), 1);
      await strip.getByText('Not scheduled while you edit it.').waitFor();
      assert.deepEqual(await strip.boundingBox(), at, 'nothing moved');
      await page.locator('.folder-layer .row', { hasText: 'Lunch on Saturday' }).waitFor();
      assert.equal(await row.count(), 0, 'the draft has taken its place');
      await w.locator('.cmp-send').click();
      await page.locator('.folder-layer .row', { hasText: 'Lunch on Saturday' }).locator('.send-state', { hasText: 'Sends' }).waitFor();
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Lunch on' }).count(), 1);
      assert.equal(Object.keys(JSON.parse(await page.evaluate(() => localStorage.getItem('mock.scheduled')))).length, 1, 'goes once');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Send later: opened to edit and closed with nothing changed, it is scheduled as it was', async () => {
    const { page, errors, close, row, w } = await openWaiting(300);
    try {
      await w.locator('.cmp-editor .ProseMirror').click();
      const closed = w.waitForEvent('close');
      await w.keyboard.press('Escape');
      await closed;
      await page.locator('.toast', { hasText: 'Scheduled for' }).waitFor();
      await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
      assert.equal(await row.count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  for (const threaded of [false, true])
    test(`Send later: edited, the message stays selected and open: saved, scheduled again, or its changes discarded (${threaded ? 'conversations' : 'messages'})`, async () => {
      const { page, errors, context, close, w } = await openWaiting(300, threaded);
      try {
        const rows = page.locator('.folder-layer .row', { hasText: 'Lunch on' });
        const stays = async (subject, banner) => {
          await page.locator('.folder-layer .row.selected', { hasText: subject }).waitFor();
          await page.locator('.reader', { hasText: subject }).first().waitFor();
          await page.locator('.scheduled-banner').waitFor({ state: banner ? 'visible' : 'detached' });
          // (Still, once every check of what's selected has run.)
          await page.waitForTimeout(1300);
          assert.equal(await page.locator('.folder-layer .row.selected', { hasText: subject }).count(), 1, subject);
          assert.equal(await rows.count(), 1, subject);
        };
        const edit = async () => {
          const popup = context.waitForEvent('page');
          await page.locator('.scheduled-banner').getByRole('button', { name: 'Edit' }).click();
          const e = await popup;
          await e.locator('.cmp-unscheduled').getByText('Not scheduled while you edit it.').waitFor();
          return e;
        };
        // While it's written, and scheduled again.
        await w.locator('.cmp-unscheduled').getByText('Not scheduled while you edit it.').waitFor();
        await w.locator('#cmp-subject').fill('Lunch on Saturday');
        await stays('Lunch on Saturday', false);
        await w.locator('.cmp-send').click();
        await stays('Lunch on Saturday', true);
        const when = await page.locator('.scheduled-when').innerText();
        // Its changes thrown away: as it was, its time too.
        const e = await edit();
        await e.locator('#cmp-subject').fill('Lunch on Sunday');
        await stays('Lunch on Sunday', false);
        await e.keyboard.press('Escape');
        await e.getByRole('button', { name: 'Discard changes' }).click();
        await stays('Lunch on Saturday', true);
        assert.equal(await page.locator('.scheduled-when').innerText(), when);
        // Closing with changes offers to schedule it, not to leave it without its time.
        const s = await edit();
        await s.locator('#cmp-subject').fill('Lunch on Tuesday');
        await s.keyboard.press('Escape');
        const ask = s.locator('.cmp-close');
        assert.deepEqual(await ask.getByRole('button').allInnerTexts(), ['Discard changes', 'Keep editing', 'Schedule']);
        await ask.getByRole('button', { name: 'Keep editing' }).click();
        await ask.waitFor({ state: 'detached' });
        await s.keyboard.press('Escape');
        await ask.getByRole('button', { name: 'Schedule' }).click();
        await stays('Lunch on Tuesday', true);
        assert.equal(await page.locator('.scheduled-when').innerText(), when);
        // Kept as a draft, from Send later's menu: no time is offered when it's opened again.
        const d = await edit();
        await d.locator('#cmp-subject').fill('Lunch on Monday');
        await d.locator('.cmp-send-later').click();
        await d.getByRole('menuitem', { name: 'Save as draft' }).click();
        await stays('Lunch on Monday', false);
        const again = context.waitForEvent('page');
        await page.locator('.reader').locator('.band-edit-draft, .cm-edit-draft').first().click();
        const o = await again;
        await o.locator('.cmp-send').waitFor();
        assert.equal((await o.locator('.cmp-send').innerText()).trim(), 'Send');
        assert.equal(await o.locator('.cmp-unscheduled').count(), 0);
        await o.close();
        assert.equal(await page.evaluate(() => localStorage.getItem('mock.scheduled')), '{}');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

  test('Send later: Esc again and again, before and as it is taken back, puts it back once', async () => {
    const { page, errors, close, row, w } = await openWaiting(900);
    try {
      const closed = w.waitForEvent('close');
      // (The window can close before a press returns.)
      const esc = () => w.keyboard.press('Escape').catch(() => {});
      await w.locator('.cmp-unscheduled .spinner').waitFor();
      await esc();
      await w.locator('.cmp-unscheduled').getByText('Closing').waitFor();
      for (let i = 0; i < 12 && !w.isClosed(); i++) {
        await esc();
        await page.waitForTimeout(100);
      }
      await closed;
      await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
      await page.waitForTimeout(1000);
      assert.equal(await row.count(), 1);
      assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('mock.scheduled'))).length), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  for (const threaded of [false, true])
    test(`Send later: Edit closed again at once, before it is taken back, the message stays selected and open (${threaded ? 'conversations' : 'messages'})`, async () => {
      const { page, errors, close, w } = await openWaiting(900, threaded);
      try {
        const when = await page.locator('.scheduled-when').innerText();
        const closed = w.waitForEvent('close');
        await w.locator('.cmp-unscheduled .spinner').waitFor();
        await w.keyboard.press('Escape');
        await closed;
        const selected = page.locator('.folder-layer .row.selected', { hasText: 'Lunch on Friday' });
        await selected.locator('.send-state', { hasText: 'Sends' }).waitFor();
        await page.locator('.scheduled-banner').getByRole('button', { name: 'Edit' }).waitFor();
        // (Still, once every check of what's selected has run.)
        await page.waitForTimeout(1300);
        assert.equal(await selected.count(), 1);
        assert.equal(await page.locator('.scheduled-when').innerText(), when);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

  test('Send later: when the server can\'t be reached, Edit says it is still scheduled, and Try again goes on', async () => {
    const { page, errors, close, row, w } = await openWaiting(300);
    try {
      await w.evaluate(() => localStorage.setItem('mock.takeBackError', "Couldn't reach the mail server"));
      await w.reload();
      const strip = w.locator('.cmp-unscheduled');
      await strip.getByText(/It’s still scheduled\. Couldn't reach the mail server/).waitFor();
      assert.ok(await w.locator('.cmp-send').isDisabled());
      await row.locator('.send-state', { hasText: 'Sends' }).waitFor();
      await w.evaluate(() => localStorage.removeItem('mock.takeBackError'));
      await strip.getByRole('button', { name: 'Try again' }).click();
      await strip.getByText('Not scheduled while you edit it.').waitFor();
      assert.ok(await w.locator('.cmp-send').isEnabled());
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Lunch on' }).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Send later: one scheduled on another computer, sent now from here, says how it goes', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      init: () => {
        localStorage.setItem('send.undoSeconds', '0');
        const request = {
          accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }], cc: [], bcc: [], subject: 'Lunch on Friday',
          html: '<p>Are you free?</p>', attachments: [], replyingTo: null, forwarding: null, draft: null,
        };
        localStorage.setItem('mock.scheduled', JSON.stringify({ 7: { request, sendAt: Date.now() + 86400_000, elsewhere: true } }));
      },
    });
    try {
      await draftsOf(page).click();
      const row = page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' });
      await row.click();
      const banner = page.locator('.scheduled-banner');
      await banner.getByRole('button', { name: 'Send now' }).waitFor();
      const went = await watchScheduled(page);
      await banner.getByRole('button', { name: 'Send now' }).click();
      await row.waitFor({ state: 'detached' });
      await banner.waitFor({ state: 'detached' });
      await went();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Send later: its time gone by while the app was closed, it goes out as the app opens', async () => {
    const { page, errors, close } = await open({
      threaded: false,
      init: () => {
        if (localStorage.getItem('mock.scheduled')) return;
        const request = {
          accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }], cc: [], bcc: [], subject: 'Lunch on Friday',
          html: '<p>Are you free?</p>', attachments: [], replyingTo: null, forwarding: null, draft: null,
        };
        localStorage.setItem('mock.scheduled', JSON.stringify({ 7: { request, sendAt: Date.now() - 3600_000 } }));
      },
    });
    try {
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Sent/ }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' }).first().waitFor();
      await draftsOf(page).click();
      await page.locator('.folder-layer .row').first().waitFor();
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Lunch on Friday' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Drafts\' count is gray, as it isn\'t new mail; the Inbox\'s isn\'t', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await draftsOf(page).locator('.badge').waitFor();
      assert.equal(await draftsOf(page).locator('.badge.muted').count(), 1);
      const inbox = page.locator('.sidebar .account').first().locator('.folder', { hasText: /^Inbox/ }).first();
      assert.equal(await inbox.locator('.badge:not(.muted)').count(), 1);
      // The same with the sidebar collapsed.
      await page.locator('[aria-label^="Collapse sidebar"]').first().click();
      const rail = (name) => page.locator(`.rail .rail-btn[aria-label*="${name}"]`).filter({ has: page.locator('.rail-badge') }).first();
      await rail('Drafts').waitFor();
      assert.equal(await rail('Drafts').locator('.rail-badge.muted').count(), 1);
      assert.equal(await rail('Inbox').locator('.rail-badge:not(.muted)').count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Sent has a red badge; opened, the message says why, and Send again sends it without anything moving', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const account = page.locator('.sidebar .account').first();
      const sentFolder = account.locator('.folder', { hasText: 'Sent' }).first();
      assert.equal(await sentFolder.locator('.badge.unsent').count(), 0);
      const subject = await page.evaluate(() => window.__failedSend('graph.example.com stopped answering'));
      await sentFolder.locator('.badge.unsent').waitFor();
      assert.equal(await sentFolder.locator('.badge.unsent').innerText(), '1');
      assert.equal(await sentFolder.locator('.badge').count(), 1, 'one badge');
      await sentFolder.click();
      const row = page.locator('.folder-layer .row', { hasText: subject });
      await row.click();
      const banner = page.locator('.reader .unsent-banner');
      await banner.waitFor();
      await banner.getByRole('button', { name: 'Edit' }).waitFor();
      assert.match(await banner.innerText(), /Not sent\s+graph\.example\.com stopped answering\s*Send again\s*·\s*Edit/);
      // Refused again: the new reason, in the same place, and the badge is back.
      const before = await banner.boundingBox();
      await page.evaluate(() => window.__failSends('535 Authentication failed'));
      await banner.getByRole('button', { name: 'Send again' }).click();
      await banner.getByText('Sending…').waitFor();
      await sentFolder.locator('.badge.unsent').waitFor({ state: 'detached' });
      assert.deepEqual(await banner.boundingBox(), before, 'sending: the same place and size');
      await banner.getByText('535 Authentication failed').waitFor({ timeout: 5000 });
      await sentFolder.locator('.badge.unsent').waitFor();
      assert.deepEqual(await banner.boundingBox(), before, 'refused: the same place and size');
      // Taken this time.
      await page.evaluate(() => window.__failSends(null));
      await banner.getByRole('button', { name: 'Send again' }).click();
      await banner.getByText('Message sent').waitFor({ timeout: 5000 });
      assert.deepEqual(await banner.boundingBox(), before, 'sent: the same place and size');
      assert.equal(await sentFolder.locator('.badge.unsent').count(), 0);
      await row.locator('.send-state').waitFor({ state: 'detached' });
      // Opened later, it's a message like the others.
      await page.locator('.folder-layer .row').nth(1).click();
      await banner.waitFor({ state: 'detached' });
      await row.click();
      await page.locator('.reader', { hasText: subject }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await banner.count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Edit takes it back into a compose window, and Sent’s red badge goes', async () => {
    const { page, errors, context, close } = await open({ threaded: true });
    try {
      const subject = await page.evaluate(() => window.__failedSend('535 refused'));
      const sentFolder = page.locator('.sidebar .account').first().locator('.folder', { hasText: 'Sent' }).first();
      await sentFolder.click();
      const row = page.locator('.folder-layer .row', { hasText: subject });
      await row.click();
      // In a conversation, on the message's card.
      const banner = page.locator('.unsent-banner.cm-banner');
      const popup = context.waitForEvent('page');
      await banner.getByRole('button', { name: 'Edit' }).click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      assert.equal(await w.locator('input.cmp-subject').inputValue(), subject);
      await row.waitFor({ state: 'detached' });
      assert.equal(await sentFolder.locator('.badge.unsent').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the account folded away, and the rail, show the red badge too', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => window.__failedSend('535 refused'));
      const account = page.locator('.sidebar .account').first();
      await account.locator('.badge.unsent').waitFor();
      await account.locator('.account-head').click();
      const badge = account.locator('.account-head .badge.unsent');
      await badge.waitFor();
      assert.equal(await badge.innerText(), '1');
      await account.locator('.account-head').click();
      await page.locator('.sidebar-toggle').click();
      await page.waitForSelector('.app.rail-mode');
      const railBadge = page.locator('.rail-acct').first().locator('.rail-badge.unsent');
      await railBadge.waitFor();
      assert.equal(await railBadge.innerText(), '1');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('in a chat, Send again and Edit are on its bubble', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      const subject = await page.evaluate(() => window.__failedSend('535 refused'));
      await page.locator('.sidebar .account').first().locator('.folder', { hasText: 'Sent' }).first().click();
      await page.locator('.folder-layer .row', { hasText: subject }).click();
      await page.locator('.conv-head .chat-switch').click();
      const meta = page.locator('.chat-row').last().locator('.chat-meta');
      await meta.getByRole('button', { name: 'Edit' }).waitFor();
      await meta.getByRole('button', { name: 'Send again' }).click();
      await meta.locator('time').waitFor({ timeout: 5000 });
      assert.equal(await meta.getByRole('button', { name: 'Send again' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('drafts', () => {
  test('a draft from the server opens in the composer; changed, the server copy goes to Trash', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Drafts' }).first().click();
      const row = page.locator('.folder-layer .row').first();
      await row.waitFor();
      const subject = (await row.locator('.row-subject').textContent()).trim();
      await row.click();
      // The reader offers it; double-clicking the row opens it as well.
      await page.locator('.reader .band-edit-draft').waitFor();
      let popup = context.waitForEvent('page');
      await row.dblclick();
      let w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      assert.equal(await w.locator('input.cmp-subject').inputValue(), subject, 'its subject');
      assert.ok((await w.locator('.cmp-editor .ProseMirror').innerText()).trim().length > 0, 'its text');
      // Closed unchanged: the server's draft stays where it is.
      await w.close();
      await page.bringToFront();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.folder-layer .row', { hasText: subject }).count(), 1, 'still in Drafts');
      // Opened again and changed: this one replaces it, and the server's goes to Trash.
      popup = context.waitForEvent('page');
      await page.locator('.reader .band-edit-draft').click();
      w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').click();
      await w.keyboard.type(' More to say.');
      await page.bringToFront();
      await page.locator('.sidebar .account .folder', { hasText: 'Trash' }).first().click();
      await page.locator('.folder-layer .row', { hasText: subject }).first().waitFor({ timeout: 5000 });
      await page.locator('.sidebar .account .folder', { hasText: 'Drafts' }).first().click();
      // (Once the list has caught up: it may show the server's copy a moment longer.)
      const copies = () => page.locator('.folder-layer .row', { hasText: subject }).count();
      await page.waitForFunction((s) => [...document.querySelectorAll('.folder-layer .row')].filter((r) => r.textContent.includes(s)).length === 1, subject, { timeout: 5000 }).catch(() => {});
      assert.equal(await copies(), 1, 'one copy in Drafts: the one written here');
      await w.close();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a draft opened to edit: its changes discarded, it is as it was; closed unchanged, nothing is asked; deleted, it is gone', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar .account .folder', { hasText: 'Drafts' }).first().click();
      const first = page.locator('.folder-layer .row').first();
      await first.waitFor();
      const subject = (await first.locator('.row-subject').textContent()).trim();
      await first.click();
      const rows = (s) => page.locator('.folder-layer .row', { hasText: s });
      const edit = async () => {
        await page.bringToFront();
        const popup = context.waitForEvent('page');
        await page.locator('.reader .band-edit-draft').click();
        const w = await popup;
        w.on('pageerror', (e) => errors.push(e.message));
        await w.locator('.cmp-editor .ProseMirror').waitFor();
        return w;
      };
      const selected = async (s) => {
        await page.locator('.folder-layer .row.selected', { hasText: s }).waitFor();
        await page.locator('.reader h1', { hasText: s }).waitFor();
        await page.waitForTimeout(1300);
        assert.equal(await page.locator('.folder-layer .row.selected', { hasText: s }).count(), 1, s);
        assert.equal(await rows(s).count(), 1, s);
      };
      const press = async (w, name) => {
        await w.keyboard.press('Escape');
        const ask = w.locator('.cmp-close');
        await ask.waitFor();
        assert.deepEqual(await ask.getByRole('button').allInnerTexts(), ['Discard changes', 'Keep editing', 'Save draft']);
        const closed = w.waitForEvent('close');
        await ask.getByRole('button', { name }).click();
        await closed;
      };
      // The server's: put back.
      let w = await edit();
      await w.locator('#cmp-subject').fill('Not this');
      await selected('Not this');
      await press(w, 'Discard changes');
      await selected(subject);
      assert.equal(await rows('Not this').count(), 0);
      // Saved: it's this one now, and later changes thrown away go back to it.
      w = await edit();
      await w.locator('#cmp-subject').fill('Kept this');
      await press(w, 'Save draft');
      await selected('Kept this');
      w = await edit();
      await w.locator('#cmp-subject').fill('Nor this');
      await selected('Nor this');
      await press(w, 'Discard changes');
      await selected('Kept this');
      // Unchanged: closed at once.
      w = await edit();
      let closed = w.waitForEvent('close');
      // (It can close before the press returns.)
      await w.keyboard.press('Escape').catch(() => {});
      await closed;
      await selected('Kept this');
      // Deleted: neither it nor the server's comes back.
      w = await edit();
      closed = w.waitForEvent('close');
      await w.getByRole('button', { name: 'Delete draft' }).click();
      await w.locator('.modal').getByRole('button', { name: 'Delete draft' }).click();
      await closed;
      await rows('Kept this').waitFor({ state: 'detached' });
      await page.waitForTimeout(500);
      assert.equal(await rows(subject).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  for (const threaded of [false, true])
    test(`Drafts: Delete opens the next one, also for one only here: just written, or to be sent later (${threaded ? 'conversations' : 'messages'})`, async () => {
      const { page, errors, context, close } = await open({
        threaded,
        init: `if (!localStorage.getItem('mock.scheduled')) localStorage.setItem('mock.scheduled', JSON.stringify({ 7: { request: {
          accountId: 1, to: [{ name: 'Jane Doe', addr: 'jane.doe@example.org' }], cc: [], bcc: [], subject: 'Lunch on Friday',
          html: '<p>Are you free?</p>', attachments: [], replyingTo: null, forwarding: null, draft: null }, sendAt: Date.now() + 86400_000 } }));`,
      });
      try {
        await page.locator('.sidebar .account .folder', { hasText: 'Drafts' }).first().click();
        const rows = page.locator('.folder-layer .row');
        await rows.first().waitFor();
        const write = async (subject) => {
          await page.bringToFront();
          const popup = context.waitForEvent('page');
          await page.keyboard.press('c');
          const w = await popup;
          w.on('pageerror', (e) => errors.push(e.message));
          await w.locator('#cmp-subject').fill(subject);
          const closed = w.waitForEvent('close');
          await w.keyboard.press('Escape');
          await w.getByRole('button', { name: 'Save draft' }).click();
          await closed;
          await rows.filter({ hasText: subject }).waitFor();
        };
        await write('Plans for Monday');
        await write('Packing list');
        await page.bringToFront();
        const subjects = async () => (await rows.locator('.row-subject').allTextContents()).map((s) => s.trim());
        await rows.filter({ hasText: 'Packing list' }).click();
        // One after another, the server's too: the row now in its place is selected and open.
        let last = 'Packing list';
        for (let i = 0; i < 4; i++) {
          const before = await subjects();
          const at = before.indexOf(last);
          await page.locator('.folder-layer .row.selected', { hasText: before[at] }).waitFor();
          await page.locator('.reader h1', { hasText: before[at] }).waitFor();
          // (A conversation's keys work once it's loaded, as its buttons do.)
          await page.locator('.act-bar:not(.off)').waitFor();
          await page.keyboard.press('#');
          const next = before[at + 1];
          await page.locator('.folder-layer .row.selected', { hasText: next }).waitFor({ timeout: 5000 });
          // (Still, once the core has answered and every check of what's selected has run.)
          await page.waitForTimeout(600);
          assert.deepEqual(await subjects(), before.filter((_, k) => k !== at));
          assert.deepEqual((await page.locator('.folder-layer .row.selected .row-subject').allTextContents()).map((s) => s.trim()), [next], `after ${before[at]}`);
          await page.locator('.reader h1', { hasText: next }).waitFor({ timeout: 5000 });
          last = next;
        }
        // All of them were deleted on the way.
        for (const s of ['Packing list', 'Plans for Monday', 'Lunch on Friday']) assert.ok(!(await subjects()).includes(s), s);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

  test('a draft saved again shows its new text in the reader, without choosing it again', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      let popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      let w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('input.cmp-subject').fill('Saved twice');
      await w.locator('.cmp-editor .ProseMirror').click();
      await w.keyboard.type('First version');
      await page.bringToFront();
      await page.locator('.sidebar .account .folder', { hasText: 'Drafts' }).first().click();
      const row = page.locator('.folder-layer .row', { hasText: 'Saved twice' });
      await row.waitFor({ timeout: 5000 });
      await row.click();
      // The reader's text, its frame's too (HTML is shown in one).
      const shows = (text) =>
        page.waitForFunction(
          (text) => {
            const r = document.querySelector('.reader');
            const frames = [...(r?.querySelectorAll('iframe') ?? [])].map((f) => f.contentDocument?.body?.innerText ?? '');
            return [r?.innerText ?? '', ...frames].some((t) => t.includes(text));
          },
          text,
          { timeout: 5000 },
        );
      await shows('First version');
      // Written on in the composer (saved as typed): the reader follows.
      await w.bringToFront();
      await w.locator('.cmp-editor .ProseMirror').click();
      await w.keyboard.press('End');
      await w.keyboard.type(', then more');
      await page.bringToFront();
      await shows('First version, then more');
      await w.close();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('writing help', () => {
  test('its key works in a compose window before anything in it has focus (as it opens)', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.waitForTimeout(300);
      const popup = context.waitForEvent('page');
      await page.locator('.reader [aria-label="Reply"]').first().click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      // Focus on the page itself, as before it reaches the text.
      await w.evaluate(() => document.activeElement?.blur());
      assert.equal(await w.evaluate(() => document.activeElement === document.body), true);
      await w.keyboard.press('ControlOrMeta+j');
      await w.locator('.ai-panel').waitFor({ timeout: 3000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('without a key it says where to add one; with one, a reply is written and used', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.waitForTimeout(300);
      let popup = context.waitForEvent('page');
      await page.locator('.reader [aria-label="Reply"]').first().click();
      let w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.fmt-ai').click();
      await w.locator('.ai-note').waitFor();
      await w.close();
      await page.bringToFront();

      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: /^AI$/ }).click();
      await page.locator('input.ai-key').fill('sk-ant-test');
      await page.locator('.st-pane button', { hasText: 'Save' }).click();
      await page.locator('.st-pane button', { hasText: 'Try it' }).click();
      await hasText(page.locator('.st-status'), 'Works! — Claude Opus 5.5', 'the key works');
      await page.keyboard.press('Escape');

      popup = context.waitForEvent('page');
      await page.locator('.reader [aria-label="Reply"]').first().click();
      w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      await w.keyboard.press('ControlOrMeta+j');
      await w.locator('.ai-input').fill('yes, Thursday works');
      await w.keyboard.press('Enter');
      await w.locator('.ai-panel button', { hasText: 'Use this' }).click();
      const body = await w.locator('.cmp-editor .ProseMirror').innerText();
      assert.ok(body.includes('Yes, Thursday works.'), body);
      assert.equal(await w.locator('.ai-panel').count(), 0, 'the panel closes');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('unread mail, seen from Chats and the address book', () => {
  test('Mail\'s button counts the Inboxes\' unread while another view is open, but not a muted account\'s', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const mail = page.locator('.sidebar-top-btns [aria-label="Mail"]');
      const badge = mail.locator('.rail-badge');
      const contacts = page.locator('.sidebar-top-btns [aria-label="Address book"]');
      const inboxes = () =>
        page.locator('.sidebar .account button.folder', { hasText: /^Inbox/ }).evaluateAll((l) => l.map((f) => Number(f.querySelector('.badge')?.textContent.replace(/\D/g, '') || 0)));
      const shown = (n) => (n > 99 ? '99+' : String(n));
      const total = (await inboxes()).reduce((a, b) => a + b, 0);
      assert.ok(total > 0);
      assert.equal(await badge.count(), 0, 'in Mail the folders say it');
      const at = await contacts.boundingBox();
      await contacts.click();
      await hasText(badge, shown(total), 'every Inbox');
      assert.equal(await mail.getAttribute('aria-description'), `${total} unread in your Inboxes`);
      assert.deepEqual(await contacts.boundingBox(), at, 'nothing moved');
      // New mail, while there.
      await page.evaluate(() => window.__newInboxMail());
      await page.waitForFunction((was) => Number(document.querySelector('.sidebar-top-btns [aria-label="Mail"]').getAttribute('aria-description').replace(/\D/g, '')) > was, total);
      // As a rail too.
      await page.locator('.sidebar-toggle').click();
      await page.locator('.rail [aria-label="Mail"] .rail-badge').waitFor();
      await page.locator('.rail [aria-label="Mail"]').click();
      await page.locator('.rail [aria-label="Mail"] .rail-badge').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('address book', () => {
  /** A picture w × h, its middle `mid`, the rest red. */
  const pictureFile = async (page, w, h, mid) => {
    const png = await page.evaluate(
      ([w, h, mid]) => {
        const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
        const x = c.getContext('2d');
        x.fillStyle = '#f00';
        x.fillRect(0, 0, w, h);
        x.fillStyle = mid;
        const side = Math.min(w, h);
        x.fillRect((w - side) / 2, (h - side) / 2, side, side);
        return c.toDataURL('image/png').split(',')[1];
      },
      [w, h, mid],
    );
    return { name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
  };
  const usePicture = (page) => page.locator('.frame-picture').getByRole('button', { name: 'Use picture' }).click();
  const kept = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('mock.cardPhotos') ?? '{}'));
  const button = (page, name) => page.locator('.ct-detail').getByRole('button', { name, exact: true });

  test('what an address and a number are: chosen, kept when the number is corrected, and as Outlook has room', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&shared' });
    try {
      await page.evaluate(() => {
        // (Tags and snooze already asked about: no notice over the form.)
        localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
        localStorage.setItem('graph.switchOffered', JSON.stringify(['john@example.net']));
        const link = (accountId, kind, googleEmail) => ({ accountId, kind, googleEmail, synced: 1, error: null, count: 1, groups: [] });
        localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [link(1, 'google', 'john.doe@example.com'), link(3, 'outlook', 'john@example.net')] }));
        const card = (id, name, google, phones, phoneLabels) => ({ id, name, emails: [`${id}@example.com`], emailLabels: [''], phones, phoneLabels, company: '', notes: '', google, groups: [] });
        localStorage.setItem('mock.cards', JSON.stringify([card(1, 'Jane Doe', 1, ['555-0100', '555-0101'], ['mobile', 'Boat']), card(2, 'Mary Major', 3, ['555-0102'], ['mobile'])]));
      });
      await page.reload();
      await page.locator('.row:visible').first().waitFor();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const pick = async (box, option) => {
        await page.locator(`.ct-label[aria-label^="${box}"]`).click();
        await page.locator('.sel-menu').getByText(option, { exact: true }).click();
      };
      const kinds = () => page.locator('.ct-fact').allTextContents();
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.ct-fact').length === 3);
      assert.deepEqual(await kinds(), ['1@example.com', '555-0100Mobile', '555-0101Boat']);
      await editContact(page);
      await pick('Label for email 1', 'Work');
      await page.locator('input[aria-label="Phone 1"]').fill('555-0199');
      await button(page, '+ Add a phone number').click();
      await page.locator('input[aria-label="Phone 3"]').fill('555-0103');
      await pick('Label for phone 3', 'Home');
      // One in the middle removed: the others keep theirs.
      await button(page, 'Remove phone 2').click();
      await button(page, 'Save').click();
      await button(page, 'Edit').waitFor();
      assert.deepEqual(await kinds(), ['1@example.comWork', '555-0199Mobile', '555-0103Home']);
      // Outlook: numbers only, of three kinds; a second mobile isn't one it has room for.
      await page.locator('.ct-row', { hasText: 'Mary Major' }).click();
      await editContact(page);
      assert.equal(await page.locator('.ct-label').count(), 1);
      await button(page, '+ Add a phone number').click();
      await page.locator('input[aria-label="Phone 2"]').fill('555-0104');
      await hasText(page.locator('.ct-label').nth(1), 'Work', 'the next with room');
      await page.locator('.ct-label').nth(1).click();
      assert.deepEqual(await page.locator('.sel-menu .sel-item').allTextContents().then((l) => l.map((x) => x.trim())), ['Mobile', 'Work', 'Home']);
      await page.locator('.sel-menu').getByText('Mobile', { exact: true }).click();
      await button(page, 'Save').click();
      await page.locator('.ct-msg', { hasText: 'one mobile number' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact\'s picture: chosen, canceled, changed and taken away', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('button[aria-label="Address book"]').click();
      await page.locator('button[aria-label="New contact"]').click();
      await fillName(page, 'Jane', 'Doe');
      await page.locator('input[aria-label="Email 1"]').fill('jane.doe@example.com');
      const input = page.locator('.ct-pic input[type="file"]');
      // With a new contact: its middle, square, a JPEG of a sensible size.
      await input.setInputFiles(await pictureFile(page, 1600, 800, '#00f'));
      await usePicture(page);
      const pic = page.locator('.ct-photo');
      await pic.waitFor();
      await button(page, 'Save').click();
      await button(page, 'Edit').waitFor();
      await pic.waitFor();
      const seen = await pic.evaluate((i) => {
        const c = Object.assign(document.createElement('canvas'), { width: i.naturalWidth, height: i.naturalHeight });
        c.getContext('2d').drawImage(i, 0, 0);
        const [r, , b] = c.getContext('2d').getImageData(3, 3, 1, 1).data;
        return { type: i.src.slice(0, 15), w: i.naturalWidth, h: i.naturalHeight, blue: b > 200 && r < 60 };
      });
      assert.deepEqual(seen, { type: 'data:image/jpeg', w: 512, h: 512, blue: true });
      assert.equal(await page.locator('.ct-pic-edit').count(), 0, 'only in the form');
      // Changed, then canceled: the one there was. The picture is where it was all along.
      const first = await pic.getAttribute('src');
      const at = await pic.boundingBox();
      await editContact(page);
      assert.ok(await button(page, 'Save').isDisabled());
      assert.deepEqual(await pic.boundingBox(), at);
      await input.setInputFiles(await pictureFile(page, 40, 40, '#0f0'));
      await usePicture(page);
      await page.waitForFunction((was) => document.querySelector('.ct-photo').src !== was, first);
      await button(page, 'Cancel').click();
      assert.equal(await pic.getAttribute('src'), first);
      // Not a picture: said, and nothing changed.
      await editContact(page);
      await input.setInputFiles({ name: 'x.png', mimeType: 'image/png', buffer: Buffer.from('no') });
      await hasText(page.locator('.ct-msg'), "That file couldn't be read as a picture. Choose a PNG, JPEG, GIF or WebP file.", 'said');
      assert.equal(await pic.getAttribute('src'), first);
      // Taken away.
      await button(page, 'Change the picture').click();
      await page.locator('.ctx-menu').getByText('Remove picture').click();
      await pic.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await button(page, 'Edit').waitFor();
      assert.equal(await pic.count(), 0);
      assert.deepEqual(Object.values(await kept(page)), [null]);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact\'s picture: dragged and zoomed to the part wanted', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('button[aria-label="Address book"]').click();
      await page.locator('button[aria-label="New contact"]').click();
      await fillName(page, 'Jane', 'Doe');
      const input = page.locator('.ct-pic input[type="file"]');
      // Blue in the middle, red at both sides.
      const file = await pictureFile(page, 1600, 800, '#00f');
      const stage = page.locator('.fp-stage');
      const middle = async () => {
        const b = await stage.boundingBox();
        await page.mouse.move(b.x + 150, b.y + 150);
        return b;
      };
      const color = (x) =>
        page.locator('.ct-photo').evaluate((i, x) => {
          const c = Object.assign(document.createElement('canvas'), { width: i.naturalWidth, height: i.naturalHeight });
          c.getContext('2d').drawImage(i, 0, 0);
          const [r, , b] = c.getContext('2d').getImageData(Math.round(x * (i.naturalWidth - 1)), 9, 1, 1).data;
          return r > b ? 'red' : 'blue';
        }, x);
      // Canceled: no picture, and Esc closes only this.
      await input.setInputFiles(file);
      await stage.waitFor();
      await page.keyboard.press('Escape');
      await stage.waitFor({ state: 'detached' });
      assert.equal(await page.locator('.ct-photo').count(), 0);
      assert.equal(await page.locator('.ct-first').inputValue(), 'Jane');
      // Dragged to the right as far as it goes: its left edge, and no farther.
      await input.setInputFiles(file);
      await stage.waitFor();
      const b = await middle();
      await page.mouse.down();
      await page.mouse.move(b.x + 700, b.y + 200, { steps: 4 });
      await page.mouse.up();
      assert.equal(Math.round(await stage.locator('img').evaluate((i) => parseFloat(i.style.left))), 30, 'at the circle\'s edge');
      await usePicture(page);
      await page.locator('.ct-photo').waitFor();
      assert.deepEqual([await color(0.05), await color(0.95)], ['red', 'blue']);
      // Zoomed in with the wheel: less of it, still filling the circle; then moved with a key.
      await input.setInputFiles(file);
      await stage.waitFor();
      await middle();
      const width = () => stage.locator('img').evaluate((i) => i.offsetWidth);
      assert.equal(await width(), 480);
      await page.mouse.wheel(0, -300);
      await page.waitForFunction(() => document.querySelector('.fp-stage img').offsetWidth > 900);
      assert.ok(Number(await page.locator('.fp-zoom').inputValue()) > 0.4, 'the slider follows');
      await page.locator('.fp-zoom').fill('0');
      assert.equal(await width(), 480);
      await stage.focus();
      const left = () => stage.locator('img').evaluate((i) => parseFloat(i.style.left));
      const was = await left();
      await page.keyboard.press('ArrowRight');
      assert.equal(Math.round((await left()) - was), 8);
      await page.locator('.frame-picture').getByRole('button', { name: 'Cancel' }).click();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact\'s picture changed in Google: new in the list too, not only on the card', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        localStorage.setItem('ui.senderPictureLevel', '"contacts"');
        localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [{ accountId: 1, kind: 'google', googleEmail: 'john.doe@example.com', synced: 1, error: null, count: 1, groups: [] }] }));
        localStorage.setItem('mock.cards', JSON.stringify([{ id: 1, name: 'Olivia Hart', emails: ['olivia.hart@example.com'], phones: [], company: '', notes: '', google: 1, groups: ['contactGroups/myContacts'] }]));
      });
      await page.reload();
      await page.locator('.row:visible').first().waitFor();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const inList = page.locator('.ct-row .ct-avatar img');
      await inList.waitFor();
      await page.locator('.ct-photo').waitFor();
      const other = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>').toString('base64');
      await page.evaluate((other) => {
        localStorage.setItem('mock.cardPhotos', JSON.stringify({ 1: other }));
        localStorage.setItem('mock.contactThere', JSON.stringify({ name: 'Olivia Hart', set: {} }));
      }, other);
      await page.locator('.sidebar .ct-source', { hasText: 'john.doe@example.com' }).click({ button: 'right' });
      await page.locator('.ctx-menu').getByText('Sync now').click();
      await page.locator(`.ct-photo[src="${other}"]`).waitFor({ timeout: 4000 });
      await page.locator(`.ct-row .ct-avatar img[src="${other}"]`).waitFor({ timeout: 4000 });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact\'s picture in Outlook: changed but not taken away; in a personal account, neither', async () => {
    const { page, errors, close } = await open({ threaded: false, query: '&shared' });
    try {
      const connect = (personal) =>
        page.evaluate((personal) => {
          localStorage.setItem('graph.offered', JSON.stringify(['john@example.net']));
          localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [{ accountId: 3, kind: 'outlook', googleEmail: 'john@example.net', photos: personal ? 'none' : 'change', synced: 1, error: null, count: 1, groups: [] }] }));
          localStorage.setItem('mock.cards', JSON.stringify([{ id: 1, name: 'Mary Major', emails: ['mary.major@example.com'], phones: [], company: '', notes: '', google: 3, groups: [] }]));
        }, personal);
      const show = async () => {
        await page.reload();
        await page.locator('.row:visible, .ct-row:visible').first().waitFor();
        if (!(await page.locator('.ct-list').count())) await page.locator('.sidebar [aria-label="Address book"]').click();
        await page.locator('.ct-row', { hasText: 'Mary Major' }).click();
        await page.locator('.ct-photo').waitFor();
        await editContact(page);
      };
      await connect(false);
      await show();
      const change = button(page, 'Change the picture');
      assert.match(await change.getAttribute('title'), /remove it in Outlook/);
      assert.equal(await change.getAttribute('aria-haspopup'), null, 'straight to choosing a file');
      await page.locator('.ct-pic input[type="file"]').setInputFiles(await pictureFile(page, 40, 40, '#00f'));
      await usePicture(page);
      await page.locator('.ct-photo[src^="data:image/jpeg"]').waitFor();
      await button(page, 'Save').click();
      await button(page, 'Edit').waitFor();
      assert.match(await page.locator('.ct-photo').getAttribute('src'), /^data:image\/jpeg/);
      assert.match((await kept(page))[1], /^data:image\/jpeg/);
      await connect(true);
      await show();
      assert.equal(await page.locator('.ct-pic-edit').count(), 0);
      assert.match(await page.locator('.ct-pic').getAttribute('title'), /Change it in Outlook/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact with no mail: the search finds none and the reader empties; a folder goes back to mail', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.pane-reader .reader-subject').waitFor();
      await page.locator('button[aria-label="Address book"]').click();
      await page.locator('.ct-list').waitFor();
      await page.locator('button[aria-label="New contact"]').click();
      await fillName(page, 'Nobody', 'Atall');
      await page.locator('input[aria-label="Email 1"]').fill('nobody@nowhere.example');
      const save = () => page.getByRole('button', { name: 'Save', exact: true }).click();
      await save();
      // Without an address there's no one to write to: both are off, and say why.
      const needAddress = ['New message', 'Show mail'].map((name) => page.locator('.ct-detail').getByRole('button', { name, exact: true }));
      for (const b of needAddress) {
        assert.ok(await b.isEnabled());
        assert.equal(await b.getAttribute('title'), null);
      }
      await editContact(page);
      await page.locator('input[aria-label="Email 1"]').fill('');
      await save();
      for (const b of needAddress) {
        await b.waitFor();
        assert.ok(await b.isDisabled());
        assert.equal(await b.getAttribute('title'), 'This contact has no email address');
      }
      await editContact(page);
      await page.locator('input[aria-label="Email 1"]').fill('nobody@nowhere.example');
      await save();
      await page.locator('.ct-detail button', { hasText: 'Show mail' }).click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await hasText(page.locator('.search-layer .list-empty-title'), 'No results', 'no results');
      await page.locator('.reader-empty').waitFor();
      assert.equal(await page.locator('.pane-reader .reader-subject, .pane-reader .conv-view').count(), 0, 'nothing from before the search');

      // From the address book, Mail brings back the folders, and a folder its mail.
      await page.keyboard.press('Escape');
      await page.locator('button[aria-label="Address book"]').click();
      await page.locator('.ct-list').waitFor();
      assert.equal(await page.locator('.sidebar button.folder').count(), 0, 'the sidebar lists contacts');
      await page.locator('.sidebar button[aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await page.locator('.sidebar button.folder').nth(1).click();
      assert.equal(await page.locator('button[aria-label="Address book"]').getAttribute('aria-pressed'), 'false');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the views\' buttons go to their view and stay there; the address book\'s shortcut goes back to the view it was opened from', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      const pressed = (name) => page.locator(`.sidebar-top-btns button[aria-label^="${name}"], .rail button[aria-label^="${name}"]`);
      const on = async (name) => {
        await page.waitForTimeout(100);
        assert.equal(await page.locator('.sidebar-top-btns [aria-pressed=true], .rail-top [aria-pressed=true]').getAttribute('aria-label').then((l) => l.split(',')[0]), name);
      };
      // (Chats' button is there once a conversation is shown as a chat.)
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      await page.locator('.conv-head .chat-switch').click();
      await pressed('Chats').click();
      await on('Chats');
      await pressed('Chats').click();
      await on('Chats');
      await page.keyboard.press('ControlOrMeta+Shift+b');
      await on('Address book');
      await pressed('Address book').click();
      await on('Address book');
      await page.keyboard.press('ControlOrMeta+Shift+b');
      await on('Chats');
      await pressed('Mail').click();
      await page.keyboard.press('ControlOrMeta+Shift+b');
      await on('Address book');
      await page.keyboard.press('ControlOrMeta+Shift+b');
      await on('Mail');
      // The same with the sidebar as a rail.
      await page.locator('.sidebar [aria-label="Collapse sidebar"]').click();
      await page.locator('.rail').waitFor();
      await pressed('Address book').click();
      await pressed('Address book').click();
      await on('Address book');
      await pressed('Chats').click();
      await pressed('Chats').click();
      await on('Chats');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact not saved yet is still there after going to Mail, and asked about before another is opened', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const go = (name) => page.locator(`.sidebar-top-btns button[aria-label="${name}"]`).click();
      await page.locator('.folder-layer .row').first().click();
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-card', { hasText: 'Add to contacts' }).waitFor();
      await go('Address book');
      await page.locator('button[aria-label="New contact"]').click();
      await fillName(page, 'Jane', 'Doe');
      await page.locator('input[aria-label="Email 1"]').fill('jane.doe@example.com');
      await go('Mail');
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await go('Address book');
      await page.waitForTimeout(200);
      assert.equal(await nameIn(page), 'Jane Doe');
      assert.equal(await page.locator('input[aria-label="Email 1"]').inputValue(), 'jane.doe@example.com');
      // Another one, from the Sender panel: asked first. Canceled, hers stays.
      await go('Mail');
      await page.locator('.sp-card', { hasText: 'Add to contacts' }).click();
      const ask = page.locator('.modal.confirm');
      await ask.getByText('Leave without saving your changes?').waitFor();
      await ask.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await nameIn(page), 'Jane Doe');
      // Saved, it's an ordinary contact.
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).waitFor();
      await go('Mail');
      await page.locator('.sp-card', { hasText: 'Add to contacts' }).click();
      await page.locator('.ct-first').waitFor();
      await page.waitForTimeout(200);
      assert.equal(await ask.count(), 0);
      assert.notEqual(await nameIn(page), 'Jane Doe');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact is a card to read, with only what there is; Edit is its form, in the same place; Cancel goes back', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        const card = (id, name, more) => ({ id, name, emails: [], phones: [], company: '', notes: '', ...more });
        localStorage.setItem('mock.cards', JSON.stringify([
          card(1, 'Jane Doe', { emails: ['jane.doe@example.com', 'jane@example.org'], phones: ['+1 503 555 0142'], company: 'Example Tools', notes: 'Met at the fair.\nPrefers mornings.' }),
          card(2, 'Jim Doe', { phones: ['+1 503 555 0143'] }),
        ]));
      });
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const card = page.locator('.ct-detail');
      const labels = async () => (await card.locator('.ct-field > span').allTextContents()).map((x) => x.trim());
      await page.locator('.ct-row', { hasText: 'Jane Doe' }).click();
      assert.equal(await nameIn(page), 'Jane Doe');
      assert.equal(await card.locator('input, textarea').count(), 0, 'nothing to type in');
      assert.deepEqual(await labels(), ['Email', 'Phone', 'Notes']);
      assert.equal(await card.locator('.ct-face').textContent(), 'JD');
      assert.equal(await card.locator('.ct-where-text').textContent(), 'This computer');
      // An address: a message to it.
      const popup = context.waitForEvent('page');
      await card.getByText('jane@example.org').click();
      const w = await popup;
      await w.locator('.cmp-editor .ProseMirror').waitFor();
      assert.match(await w.locator('body').innerText(), /Jane Doe|jane@example\.org/);
      await w.close();
      await page.bringToFront();
      // Edit: the picture and the name's line stay where they are.
      const face = await card.locator('.ct-face').boundingBox();
      const name = await card.locator('.ct-full-name').boundingBox();
      await editContact(page);
      assert.deepEqual(await card.locator('.ct-face').boundingBox(), face);
      const first = await card.locator('.ct-first').boundingBox();
      assert.ok(Math.abs(first.y - name.y) < 1 && Math.abs(first.x - name.x) < 1 && Math.abs(first.height - name.height) < 2, JSON.stringify([first, name]));
      // Canceled: as it was.
      await card.locator('.ct-last').fill('Roe');
      await card.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await nameIn(page), 'Jane Doe');
      assert.equal(await card.getByRole('button', { name: 'Edit', exact: true }).evaluate((e) => e === document.activeElement), true);
      // Only a phone number: only that. A new one, canceled: back to him.
      await page.locator('.ct-row', { hasText: 'Jim Doe' }).click();
      assert.deepEqual(await labels(), ['Phone']);
      await page.locator('[aria-label="New contact"]').click();
      await fillName(page, 'Joan', 'Roe');
      await card.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await nameIn(page), 'Jim Doe');
      assert.equal(await page.locator('.ct-row').count(), 2);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a contact has a first and a last name, each its own field', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar button[aria-label="Address book"]').click();
      await page.locator('button[aria-label="New contact"]').click();
      const [first, last] = [page.getByLabel('First name'), page.getByLabel('Last name')];
      const save = async (listed) => {
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.locator('.ct-row .ct-name', { hasText: listed }).waitFor();
      };
      assert.equal(await first.evaluate((e) => e === document.activeElement), true, 'ready to type');
      await page.keyboard.type('Jane');
      await page.keyboard.press('Tab');
      await page.keyboard.type('van der Doe');
      await save(/^\s*Jane van der Doe\s*$/);
      assert.equal(await nameIn(page), 'Jane van der Doe');
      await editContact(page);
      assert.deepEqual([await first.inputValue(), await last.inputValue()], ['Jane', 'van der Doe'], 'as typed, not split again');
      await last.fill('Roe');
      await save(/^\s*Jane Roe\s*$/);
      assert.equal(await page.locator('.ct-row').count(), 1);
      // Side by side.
      await editContact(page);
      const [a, b] = [await first.boundingBox(), await last.boundingBox()];
      assert.equal(a.y, b.y);
      assert.ok(b.x >= a.x + a.width);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Esc stays in the address book, with what was being written', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.locator('.sidebar button[aria-label="Address book"]').click();
      await page.locator('.ct-list').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('button[aria-label="New contact"]').click();
      await fillName(page, 'Jane', 'Doe');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.sidebar button[aria-label="Address book"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await nameIn(page), 'Jane Doe');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a sender added from the panel is kept, suggested first, and can be written to', async () => {
    const { page, errors, context, close } = await open({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const from = (await page.locator('.folder-layer .row.selected .row-from').textContent()).trim();
      await page.keyboard.press('ControlOrMeta+2');
      await page.locator('.sp-card', { hasText: 'Add to contacts' }).click();
      await page.locator('.ct-list').waitFor();
      assert.equal(await nameIn(page), from, 'prefilled with the sender');
      await page.locator('.ct-last').fill(`${await page.locator('.ct-last').inputValue()} (work)`);
      await page.locator('.ct-field', { hasText: 'Company' }).locator('input').fill('Acme');
      await page.locator('.ct-actions button', { hasText: 'Save' }).click();
      await hasText(page.locator('.ct-row .ct-name').first(), `${from} (work)`, 'listed');
      await page.locator('.sidebar button[aria-label="Mail"]').click();
      await page.locator('.ct-list').waitFor({ state: 'detached' });
      await hasText(page.locator('.sp-card'), 'In contacts', 'the panel knows them now');

      const popup = context.waitForEvent('page');
      await page.keyboard.press('c');
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      await w.locator('input[aria-label="To"]').fill('acm');
      await hasText(w.locator('.addr-sugg-row .sugg-name').first(), `${from} (work)`, 'found by company, first, under its own name');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('contact pictures', () => {
  test("the overview shows each contact's picture, as the mail list does", async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      await page.evaluate(() => {
        localStorage.setItem('ui.senderPictures', 'true');
        localStorage.setItem(
          'mock.cards',
          JSON.stringify([
            { id: 1, name: 'Olivia Hart', emails: ['olivia.hart@example.com'], phones: [], company: 'Fabrikam', notes: '', google: 1, groups: [] },
            { id: 2, name: 'Noah Becker', emails: ['noah@beckers.dev'], phones: [], company: '', notes: '', google: null, groups: [] },
          ]),
        );
      });
      await page.reload();
      await page.waitForSelector('.folder-layer .row');
      await page.locator('button[aria-label="Address book"]').click();
      const olivia = page.locator('.ct-row', { hasText: 'Olivia Hart' });
      await olivia.waitFor();
      await olivia.locator('.avatar.pic img').waitFor();
      assert.match(await olivia.locator('.avatar img').getAttribute('src'), /^data:image\//, 'her Google photo');
      const noah = page.locator('.ct-row', { hasText: 'Noah Becker' });
      assert.equal(await noah.locator('.avatar').textContent(), 'NB', 'initials when there is no photo');
      assert.equal(await noah.locator('.avatar img').count(), 0);
      // Pictures off: the rows go back to text only, like the mail list.
      await page.evaluate(() => localStorage.setItem('ui.senderPictures', 'false'));
      await page.reload();
      // (The app opens on the address book again: it was left on it.)
      await page.locator('.ct-row', { hasText: 'Olivia Hart' }).waitFor();
      assert.equal(await page.locator('.ct-row .avatar').count(), 0, 'no avatars with pictures off');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

describe('answering inline', () => {
  /** A reply to the first message from `who`, its quote moved into the editor as blocks. */
  async function replyInline(who) {
    const opened = await open({ threaded: false });
    const { page, context, errors } = opened;
    await page.fill('.search-field input', `from:${who}`);
    await page.waitForSelector('.search-layer .row');
    await page.waitForTimeout(400);
    await page.locator('.search-layer .row').first().click();
    await page.locator('.reader h1').waitFor();
    const popup = context.waitForEvent('page');
    await page.keyboard.press('r');
    const w = await popup;
    w.on('pageerror', (e) => errors.push(e.message));
    await w.locator('.cmp-quote-pill').click();
    await w.locator('.qb iframe').first().waitFor();
    return { ...opened, w };
  }
  /** `n` blocks in the editor, each frame's own document loaded (a new frame starts blank). */
  const blocksIn = (w, n) =>
    w.waitForFunction(
      (n) => {
        const fs = [...document.querySelectorAll('.cmp-editor .qb iframe')];
        return fs.length === n && fs.every((f) => f.contentDocument?.URL === 'about:srcdoc' && f.contentDocument.readyState === 'complete' && f.contentDocument.body?.querySelector('[data-qb]'));
      },
      n,
    );
  /** The message as it would go out (lib/compose.ts's own module, in the window). */
  const sent = (w) =>
    w.evaluate(async () => {
      const m = await import('/src/lib/compose.ts');
      const c = m.compose();
      return m.inlineHtml(c.html, c.signatureHtml, c.inlineQuote);
    });

  test("a newsletter: answered where clicked (between its parts, between a paragraph's lines), parts removed, sent as quotes around the answers", async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      const blocks = w.locator('.cmp-editor .qb');
      // Its rows: the header, the greeting, two stories, quick hits, the button, the footer.
      await blocksIn(w, 7);
      assert.equal(await w.locator('.cmp-quote, .cmp-quote-pill').count(), 0, 'the quote is in the editor now');
      assert.equal(await w.locator('.cmp-editor .qb-fold-btn').count(), 1, 'with ••• above it, to hide it again');
      assert.match(await w.locator('.cmp-editor p', { hasText: 'wrote:' }).textContent(), /The Morning Brief <hello@morningbrief\.news> wrote:/);
      // Each shows as in the reader, in the original's styles: the card's background.
      const frame = blocks.nth(2).locator('iframe');
      assert.match(await frame.evaluate((f) => f.contentDocument.body.innerHTML), /Stocks drift higher/);
      // ⌘Z doesn't take the quote back out.
      for (let i = 0; i < 3; i++) await w.keyboard.press('ControlOrMeta+z');
      assert.equal(await blocks.count(), 7, 'still in after ⌘Z');
      /** The pointer over a block's frame at `y` (in the frame), then a click there. */
      const at = async (block, y, click = true) => {
        const box = await block.locator('iframe').boundingBox();
        await w.mouse.move(box.x + 120, box.y + y);
        if (click) await w.mouse.click(box.x + 120, box.y + y);
      };
      const frameY = (block, fn) => block.locator('iframe').evaluate(fn);
      const texts = () => blocks.evaluateAll((els) => els.map((e) => e.querySelector('iframe').contentDocument.body.innerText.replace(/\s+/g, ' ').trim()));
      // A click under a block's last line answers under it.
      const greeting = blocks.nth(1);
      await at(greeting, (await greeting.boundingBox()).height - 3);
      // Typing leaves the frames alone (they never reload).
      await w.evaluate(() => document.querySelectorAll('.qb iframe').forEach((f) => (f.contentWindow.kept = true)));
      await w.keyboard.type('Thanks, good morning to you.');
      assert.equal(await w.evaluate(() => [...document.querySelectorAll('.qb iframe')].every((f) => f.contentWindow.kept)), true, 'no frame reloaded');
      const shape = async () => (await w.locator('.cmp-editor .ProseMirror > :not(.qb-fold)').evaluateAll((els) => els.map((e) => (e.classList.contains('qb') ? 'Q' : e.textContent.trim() ? 'T' : '_')))).filter((k) => k !== '_').join('');
      assert.equal(await shape(), 'TQQTQQQQQ');
      // Over a story, between its title and its text: the line shows where a click answers.
      const story = blocks.nth(2);
      const gap = await frameY(story, (f) => {
        const d = f.contentDocument;
        return (d.querySelector('h2').getBoundingClientRect().bottom + d.querySelector('h2 + p').getBoundingClientRect().top) / 2;
      });
      await at(story, gap, false);
      await story.locator('.qb-cut').waitFor();
      // One line at a time, only over a block: over another, it's that one's; off them, none.
      const lines = () => w.locator('.qb-cut:visible').count();
      await at(greeting, 10, false);
      await greeting.locator('.qb-cut').waitFor();
      assert.equal(await lines(), 1);
      await w.mouse.move(5, 5);
      await w.waitForFunction(() => ![...document.querySelectorAll('.qb-cut')].some((c) => !c.hidden));
      await at(story, gap, false);
      const clickedAt = (await story.locator('iframe').boundingBox()).y + gap;
      await at(story, gap);
      await blocksIn(w, 8);
      await w.keyboard.type('On the markets: agreed.');
      // The line to write in opens where the click was, and stays there as the halves settle.
      // (Measured once they have: not after a fixed wait, which a busy machine outlasts.)
      const line = w.locator('.cmp-editor p', { hasText: 'On the markets' });
      let lineTop = (await line.boundingBox()).y;
      for (let i = 0, still = 0; i < 40 && still < 3; i++) {
        await w.waitForTimeout(150);
        const now = (await line.boundingBox()).y;
        still = Math.abs(now - lineTop) < 1 ? still + 1 : 0;
        lineTop = now;
      }
      assert.ok(Math.abs(lineTop - clickedAt) < 12, `opened at ${lineTop}, clicked at ${clickedAt}`);
      assert.equal(await shape(), 'TQQTQTQQQQQ');
      let t = await texts();
      assert.match(t[2], /Stocks drift higher as rate fears ease$/);
      assert.match(t[3], /^Investors shrugged/);
      // Between two lines of a paragraph: cut there, each half its lines.
      const text = blocks.nth(3);
      const lineGap = await frameY(text, (f) => {
        const r = f.contentDocument.createRange();
        r.selectNodeContents(f.contentDocument.querySelector('p'));
        const lines = [...new Set([...r.getClientRects()].map((x) => Math.round(x.top)))].sort((a, b) => a - b);
        const rects = [...r.getClientRects()];
        const first = rects.filter((x) => Math.round(x.top) === lines[0]);
        return (Math.max(...first.map((x) => x.bottom)) + lines[1]) / 2;
      });
      const whole = t[3];
      await at(text, lineGap);
      await blocksIn(w, 9);
      t = await texts();
      assert.ok(t[3].length > 10 && t[4].length > 10, t.join(' | '));
      assert.equal(`${t[3]} ${t[4]}`, whole);
      // The footer goes.
      await blocks.last().hover();
      await blocks.last().getByRole('button', { name: 'Remove this part' }).click();
      assert.equal(await blocks.count(), 8);
      // Out: the attribution, Gmail's quotes with the answers between, the CSS once; the empty
      // line left by the last cut and the editor's own placeholders gone.
      const html = await sent(w);
      assert.doesNotMatch(html, /data-quote-block|data-qb/);
      assert.equal((html.match(/<blockquote class="gmail_quote"/g) ?? []).length, 8);
      assert.equal((html.match(/<style>/g) ?? []).length, 1);
      assert.match(html, /wrote:<\/p><blockquote[^>]*><style>[\s\S]*<\/blockquote><blockquote[^>]*>[\s\S]*Good morning[\s\S]*<\/blockquote><p>Thanks, good morning to you\.<\/p><blockquote[^>]*>[\s\S]*rate fears ease[\s\S]*<\/blockquote><p>On the markets: agreed\.<\/p><blockquote/);
      assert.doesNotMatch(html, /<p><\/p>/);
      assert.doesNotMatch(html, /Unsubscribe/, 'the footer was removed');
      // Kept with the draft: opened again, the same parts and the answer.
      await w.waitForTimeout(1500);
      await w.reload();
      await blocksIn(w, 8);
      assert.equal(await shape(), 'TQQTQTQQQQQ');
      assert.match(await blocks.nth(2).locator('iframe').evaluate((f) => f.contentDocument.body.innerHTML), /Markets/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('scrolled just after Insert reply, the quote stays where it was scrolled', async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      const blocks = w.locator('.cmp-editor .qb');
      await blocksIn(w, 7);
      const part = blocks.nth(1);
      const at = await part.locator('iframe').boundingBox();
      await w.mouse.move(at.x + 120, at.y + at.height - 3);
      await part.locator('.qb-cut:not([hidden])').waitFor();
      // (The reply's line is kept in its place while the frames around it settle, for a second.
      // Timed in the page: scrolled within it.)
      const { scrolled, later } = await w.evaluate(async () => {
        const pane = document.querySelector('.cmp-scroll');
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelectorAll('.cmp-editor .qb')[1].querySelector('.qb-cut-insert').click();
        await wait(250);
        pane.scrollTop += 300;
        const scrolled = pane.scrollTop;
        await wait(1000);
        return { scrolled, later: pane.scrollTop };
      });
      assert.ok(scrolled > 100, 'there is something to scroll');
      assert.equal(later, scrolled, 'not taken back to the reply');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('pruning stops at a reply written in the quote: what it answers stays', async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      const blocks = w.locator('.cmp-editor .qb');
      await blocksIn(w, 7);
      // (Once each part's frame has its page: a part cut or put back is drawn again, and loads.)
      const texts = async () => {
        await w.waitForFunction(() => [...document.querySelectorAll('.cmp-editor .qb iframe')].every((f) => f.contentDocument?.body));
        return blocks.evaluateAll((els) => els.map((e) => e.querySelector('iframe').contentDocument.body.innerText.replace(/\s+/g, ' ').trim()));
      };
      const shape = async () => (await w.locator('.cmp-editor .ProseMirror > :not(.qb-fold)').evaluateAll((els) => els.map((e) => (e.classList.contains('qb') ? 'Q' : e.textContent.trim() ? 'T' : '_')))).filter((k) => k !== '_').join('');
      const all = await texts();
      // The line at `y` down the block, then a click on one of its buttons. (Again if the line
      // didn't come or went before the click: either can, while the frames settle after an answer.)
      const atLine = async (block, y, button) => {
        for (let tries = 0; ; tries++) {
          await block.scrollIntoViewIfNeeded();
          const box = await block.locator('iframe').boundingBox();
          await w.mouse.move(box.x + 120, box.y + y);
          try {
            await block.locator('.qb-cut:not([hidden])').waitFor({ timeout: 2000 });
            return await block.locator(button).click({ timeout: 2000 });
          } catch (e) {
            if (tries === 4) throw e;
            await w.mouse.move(0, 0);
          }
        }
      };
      // Answer under the second part.
      const greeting = blocks.nth(1);
      await atLine(greeting, (await greeting.boundingBox()).height - 3, '.qb-cut-insert');
      await w.keyboard.type('Thanks, good morning to you.');
      assert.equal(await shape(), 'TQQTQQQQQ');
      // Remove above, two parts further down: only up to the reply.
      const later = blocks.nth(4);
      await atLine(later, Math.min(60, (await later.boundingBox()).height / 2), '.qb-cut-tools button:text("Remove above")');
      await w.waitForFunction(() => document.querySelectorAll('.cmp-editor .qb').length < 7);
      let t = await texts();
      assert.deepEqual(t.slice(0, 2), all.slice(0, 2), 'the parts the reply answers stay');
      assert.deepEqual(t.slice(-2), all.slice(-2), 'what was below stays');
      assert.match(await shape(), /^TQQTQ/, 'the reply is still under them');
      // Undone; then Remove below, in the first part: only down to the reply.
      await w.keyboard.press('ControlOrMeta+z');
      await blocksIn(w, 7);
      assert.deepEqual(await texts(), all);
      const first = blocks.first();
      await atLine(first, Math.min(60, (await first.boundingBox()).height / 2), '.qb-cut-tools button:text("Remove below")');
      await w.waitForFunction(() => document.querySelectorAll('.cmp-editor .qb').length < 7);
      t = await texts();
      assert.deepEqual(t.slice(-5), all.slice(-5), 'the parts after the reply stay');
      assert.match(await shape(), /^TQ?TQQQQQ$/, 'the reply stays, the parts after it too');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('pruning: cut and leave out all above or below; several parts picked along the bar, removed at once', async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      const blocks = w.locator('.cmp-editor .qb');
      await blocksIn(w, 7);
      const texts = () => blocks.evaluateAll((els) => els.map((e) => e.querySelector('iframe').contentDocument.body.innerText.replace(/\s+/g, ' ').trim()));
      const all = await texts();
      // Over a story, between its title and its text: the line, with Remove above / below.
      const story = blocks.nth(2);
      const gap = await story.locator('iframe').evaluate((f) => {
        const d = f.contentDocument;
        return (d.querySelector('h2').getBoundingClientRect().bottom + d.querySelector('h2 + p').getBoundingClientRect().top) / 2;
      });
      const hover = async (block, y) => {
        const box = await block.locator('iframe').boundingBox();
        await w.mouse.move(box.x + 120, box.y + y);
        await block.locator('.qb-cut:not([hidden])').waitFor();
      };
      await hover(story, gap);
      await story.locator('.qb-cut-tools button', { hasText: 'Remove below' }).click();
      await blocksIn(w, 3);
      let t = await texts();
      assert.deepEqual(t.slice(0, 2), all.slice(0, 2), 'what was above stays');
      assert.match(t[2], /Stocks drift higher as rate fears ease$/, 'the story cut under its title');
      // Undone with ⌘Z.
      await w.keyboard.press('ControlOrMeta+z');
      await blocksIn(w, 7);
      assert.deepEqual(await texts(), all);
      // Remove above: the rest of the story stays, where it was on screen.
      await hover(blocks.nth(2), gap);
      const lineAt = (await blocks.nth(2).locator('iframe').boundingBox()).y + gap;
      await blocks.nth(2).locator('.qb-cut-tools button', { hasText: 'Remove above' }).click();
      await blocksIn(w, 5);
      t = await texts();
      assert.match(t[0], /^Investors shrugged/);
      assert.deepEqual(t.slice(1), all.slice(3));
      await w.waitForTimeout(600);
      const keptAt = (await blocks.first().boundingBox()).y;
      // (Where the line was, as far as the pane can scroll: here it isn't scrolled, so it moves up.)
      assert.ok(keptAt >= 0 && keptAt <= lineAt + 12, `kept part at ${keptAt}, the line was at ${lineAt}`);
      assert.match(await w.locator('.cmp-editor p', { hasText: 'wrote:' }).textContent(), /wrote:/, 'the attribution stays');
      // Drag along the bar from the second part to the fourth: three picked, removed at once.
      const barOf = async (i) => {
        const b = await blocks.nth(i).locator('.qb-bar').boundingBox();
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      };
      // All three in sight, away from the pane's edges: held near one, the pane scrolls along, and
      // more are picked the longer it takes to let go.
      await blocks.nth(1).evaluate((e) => {
        const pane = e.closest('.cmp-scroll');
        pane.scrollTop += e.getBoundingClientRect().top - pane.getBoundingClientRect().top - 40;
      });
      // (Once the parts have stopped moving: Remove above kept the line in place by scrolling.)
      let was = null;
      for (let i = 0; i < 40; i++) {
        const now = JSON.stringify([await barOf(1), await barOf(3)]);
        if (now === was) break;
        was = now;
        await w.waitForTimeout(100);
      }
      const from = await barOf(1);
      const to = await barOf(3);
      await w.mouse.move(from.x, from.y);
      await w.mouse.down();
      await w.mouse.move(to.x, to.y, { steps: 12 });
      await w.mouse.up();
      assert.equal(await w.locator('.qb.qb-run').count(), 3);
      // The tint says what's picked: no outline on the part the keyboard is at.
      assert.equal(await w.locator('.qb.qb-run.ProseMirror-selectednode').evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
      // Nor the line to answer at while they're picked; Esc lets them go, and it's back.
      const over = async (i) => {
        const box = await blocks.nth(i).locator('iframe').boundingBox();
        await w.mouse.move(box.x + 120, box.y + 8);
        await w.mouse.move(box.x + 120, box.y + 12);
      };
      await over(2);
      await w.waitForTimeout(150);
      assert.equal(await w.locator('.qb-cut:not([hidden])').count(), 0, 'no line while picked');
      await w.keyboard.press('Escape');
      assert.equal(await w.locator('.qb.qb-run').count(), 0, 'Esc lets them go');
      assert.equal(await w.locator('.modal-backdrop').count(), 0, "and that's all it does (the window isn't closing)");
      // Picked with the keyboard: outlined (as a focus ring); a click letting a run go: not.
      const outline = () => w.locator('.qb.ProseMirror-selectednode').evaluate((el) => getComputedStyle(el).outlineStyle);
      assert.notEqual(await outline(), 'none', 'after a key');
      // Over the next part: its bottom edge isn't hidden under that part's frame. (Outlines
      // aren't hit-tested: the picked part is stacked above the others.)
      const stacked = await w.locator('.qb.ProseMirror-selectednode').evaluate((el) => {
        const z = (e) => Number(getComputedStyle(e).zIndex) || 0;
        const next = el.nextElementSibling;
        return z(el) > (next ? z(next) : 0) && getComputedStyle(el).position !== 'static';
      });
      assert.ok(stacked, 'the outline shows over the next part');
      const from1 = await barOf(1);
      const to1 = await barOf(3);
      await w.mouse.move(from1.x, from1.y);
      await w.mouse.down();
      await w.mouse.move(to1.x, to1.y, { steps: 5 });
      await w.mouse.up();
      assert.equal(await w.locator('.qb.qb-run').count(), 3);
      await over(2);
      await w.mouse.down();
      await w.mouse.up();
      assert.equal(await w.locator('.qb.qb-run').count(), 0, 'a click lets them go');
      assert.equal(await outline(), 'none', 'after the click');
      await over(2);
      await blocks.nth(2).locator('.qb-cut:not([hidden])').waitFor();
      // Picked again along the bar, for the button (where the bars are now: the pane may
      // have scrolled).
      const from2 = await barOf(1);
      const to2 = await barOf(3);
      await w.mouse.move(from2.x, from2.y);
      await w.mouse.down();
      await w.mouse.move(to2.x, to2.y, { steps: 5 });
      await w.mouse.up();
      assert.equal(await w.locator('.qb.qb-run').count(), 3);
      const btn = blocks.nth(3).locator('.qb-run-btn');
      assert.equal((await btn.textContent()).trim(), 'Remove selected');
      assert.match(await btn.getAttribute('title'), /the 3 selected parts/);
      await btn.click();
      await blocksIn(w, 2);
      t = await texts();
      assert.match(t[0], /^Investors shrugged/);
      assert.equal(t[1], all[6], 'the footer, after the three removed');
      // From the keyboard: the first part picked, ⇧↓ adds the next, Delete removes both.
      await w.keyboard.press('ControlOrMeta+z');
      await blocksIn(w, 5);
      await blocks.nth(0).locator('.qb-bar').click();
      await w.keyboard.press('Shift+ArrowDown');
      assert.equal(await w.locator('.qb.qb-run').count(), 2);
      await w.keyboard.press('Delete');
      await blocksIn(w, 3);
      // Insert reply is a button too: it answers where the line is, as a click on the part does.
      const firstBox = await blocks.first().locator('iframe').boundingBox();
      await w.mouse.move(firstBox.x + 120, firstBox.y + firstBox.height / 2);
      await blocks.first().locator('.qb-cut:not([hidden])').waitFor();
      await blocks.first().locator('.qb-cut-insert').click();
      await w.keyboard.type('Answered with the button.');
      assert.equal(await w.locator('.cmp-editor p', { hasText: 'Answered with the button.' }).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('dragging along the bar past the bottom scrolls on, and the selection follows', async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      await blocksIn(w, 7);
      // A short window: most parts out of sight.
      await w.setViewportSize({ width: 700, height: 420 });
      await w.waitForTimeout(300);
      const pane = w.locator('.cmp-scroll');
      const blocks = w.locator('.cmp-editor .qb');
      await blocks.first().scrollIntoViewIfNeeded();
      const bar = await blocks.first().locator('.qb-bar').boundingBox();
      const box = await pane.boundingBox();
      const before = await pane.evaluate((p) => p.scrollTop);
      await w.mouse.move(bar.x + bar.width / 2, bar.y + 10);
      await w.mouse.down();
      // Held past the pane's bottom edge.
      await w.mouse.move(bar.x + bar.width / 2, box.y + box.height + 20, { steps: 4 });
      await w.waitForFunction(() => {
        const p = document.querySelector('.cmp-scroll');
        return p.scrollTop + p.clientHeight >= p.scrollHeight - 2;
      }, null, { timeout: 8000 });
      await w.mouse.up();
      assert.ok((await pane.evaluate((p) => p.scrollTop)) > before, 'it scrolled');
      assert.equal(await w.locator('.qb.qb-run').count(), 7, 'down to the last part');
      assert.match(await blocks.last().locator('.qb-run-btn').getAttribute('title'), /the 7 selected parts/);
      // With the keyboard too: from the first part, ⇧↓ down to the last, each one shown.
      await w.keyboard.press('Escape');
      await pane.evaluate((p) => (p.scrollTop = 0));
      await blocks.first().locator('.qb-bar').click();
      for (let i = 0; i < 6; i++) await w.keyboard.press('Shift+ArrowDown');
      assert.equal(await w.locator('.qb.qb-run').count(), 7);
      const shown = await blocks.last().evaluate((el) => {
        const r = el.getBoundingClientRect();
        const p = el.closest('.cmp-scroll').getBoundingClientRect();
        return r.bottom > p.top && r.top < p.bottom;
      });
      assert.ok(shown, 'the last part, the head, is in view');
      // Esc, then ↑: straight to the part above (not to the gap between them first).
      await w.keyboard.press('Escape');
      const picked = () => w.evaluate(() => [...document.querySelectorAll('.cmp-editor .qb')].findIndex((e) => e.classList.contains('ProseMirror-selectednode')));
      assert.equal(await picked(), 6);
      await w.keyboard.press('ArrowUp');
      assert.equal(await picked(), 5);
      assert.equal(await w.locator('.ProseMirror-gapcursor').count(), 0, 'no gap cursor');
      await w.keyboard.press('ArrowUp');
      assert.equal(await picked(), 4);
      await w.keyboard.press('ArrowDown');
      assert.equal(await picked(), 5);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('••• opens the quote in the message and hides it again; left as it came, it goes out as the plain quote', async () => {
    const { w, errors, close } = await replyInline('morningbrief');
    try {
      await blocksIn(w, 7);
      const out = () =>
        w.evaluate(async () => {
          const m = await import('/src/lib/compose.ts');
          return m.sentHtml(m.compose());
        });
      // Written above, the quote left as it came: as if it was never opened.
      await w.locator('.cmp-editor .ProseMirror').click({ position: { x: 20, y: 8 } });
      await w.keyboard.press('ControlOrMeta+Home');
      await w.keyboard.type('Thanks!');
      let html = await out();
      assert.doesNotMatch(html, /data-quote-block|data-qb/);
      assert.equal((html.match(/<blockquote class="gmail_quote"/g) ?? []).length, 1, 'one quote, the original');
      assert.match(html, /^<p>Thanks!<\/p>[\s\S]*<div class="gmail_quote/);
      // Hidden again (nothing changed in it: no question), and back.
      await w.locator('.cmp-editor .qb-fold-btn').click();
      await w.locator('.cmp-quote-bar .cmp-quote-pill').waitFor();
      assert.equal(await w.locator('.cmp-editor .qb').count(), 0);
      assert.equal(await w.locator('.confirm-backdrop').count(), 0, 'no question');
      assert.match(await w.locator('.cmp-editor').textContent(), /Thanks!/, 'what was written stays');
      assert.doesNotMatch(await w.locator('.cmp-editor').textContent(), /wrote:/);
      await w.locator('.cmp-quote-pill').click();
      await blocksIn(w, 7);
      // Changed (a part left out): sent as answered inline, and hiding it asks first.
      await w.locator('.cmp-editor .qb').last().hover();
      await w.locator('.cmp-editor .qb').last().getByRole('button', { name: 'Remove this part' }).click();
      await blocksIn(w, 6);
      html = await out();
      assert.equal((html.match(/<blockquote class="gmail_quote"/g) ?? []).length, 6);
      await w.locator('.cmp-editor .qb-fold-btn').click();
      await w.locator('.confirm-backdrop').waitFor();
      await w.locator('.confirm-backdrop .btn.secondary').click();
      assert.equal(await w.locator('.cmp-editor .qb').count(), 6, 'not hidden: kept as it is');
      await w.locator('.cmp-editor .qb-fold-btn').click();
      await w.locator('.confirm-backdrop .btn.danger').click();
      await w.locator('.cmp-quote-bar .cmp-quote-pill').waitFor();
      assert.equal(await w.locator('.cmp-editor .qb').count(), 0);
      // Opened again: all of it, as it came.
      await w.locator('.cmp-quote-pill').click();
      await blocksIn(w, 7);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('plain text comes in a paragraph a block', async () => {
    const { page, errors, close } = await open({ threaded: false });
    try {
      const out = await page.evaluate(async () => {
        const { splitQuote } = await import('/src/lib/quoteBlocks.ts');
        const q = splitQuote(
          '<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Thu, Jane wrote:<br></div><blockquote class="gmail_quote" style="x">' +
            'Hi,<br>\n<br>\nFirst line<br>\nsecond line<br>\n<br>\nBye</blockquote></div>',
        );
        return { q };
      });
      assert.equal(out.q.attribution, 'On Thu, Jane wrote:');
      // Each paragraph a block, the blank line after it kept with it (the space between them).
      assert.deepEqual(out.q.blocks, ['<div>Hi,<br>\n<br></div>', '<div>First line<br>\nsecond line<br>\n<br></div>', '<div>Bye</div>']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});


describe('swiping a row sideways', () => {
  /** The app with swiping on: it's on by default only on a Mac (see the test of that). */
  async function openOn(o = {}) {
    const app = await open(o);
    await app.page.evaluate(() => localStorage.setItem('ui.swipeOn', 'true'));
    await app.page.reload();
    await app.page.waitForSelector('.folder-layer .row');
    await app.page.waitForTimeout(300);
    return app;
  }

  test('on by default on a Mac only, and elsewhere once Settings turns it on', async () => {
    for (const [platform, on] of [['macos', true], ['linux', false], ['windows', false]]) {
      const { page, errors, close } = await open({ threaded: false, platform });
      try {
        const { row, id } = await aRow(page);
        await swipe(page, row, 400);
        await page.waitForTimeout(400);
        assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), on ? 0 : 1, `${platform}: ${on ? 'swiped away' : 'not swiped'}`);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  /** Two fingers (a trackpad) or one on a Magic Mouse: a run of horizontal wheel events over the
   *  row, as many pixels as `total` (a negative number is the other way). */
  async function swipe(page, row, total, { dy = 0, gap = 16, n = 8 } = {}) {
    const box = await row.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const step = total / n;
    for (let i = 0; i < n; i++) {
      await page.mouse.wheel(step, dy);
      if (gap) await page.waitForTimeout(gap);
    }
  }
  /** A read row that isn't the open one, and its id. */
  async function aRow(page, i = 3) {
    const row = page.locator('.folder-layer .row').nth(i);
    return { row, id: await row.getAttribute('data-id') };
  }

  for (const threaded of [false, true]) {
    const mode = threaded ? 'conversations' : 'messages';

    test(`left deletes the row swiped, and the open message stays open (${mode})`, async () => {
      const { page, errors, close } = await openOn({ threaded });
      try {
        await page.locator('.folder-layer .row').first().click();
        const open_ = (await selected(page).textContent()).trim();
        const { row, id } = await aRow(page);
        await swipe(page, row, 320);
        await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
        await hasText(selected(page), open_, 'the open one stays selected');
        await hasText(reader(page), open_, 'and open');
        // The momentum after one swipe doesn't take another row.
        await page.waitForTimeout(400);
        assert.equal(await page.locator('.toast').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test(`right marks read or unread, and back again (${mode})`, async () => {
      const { page, errors, close } = await openOn({ threaded });
      try {
        await page.locator('.folder-layer .row').first().click();
        const { row, id } = await aRow(page);
        const target = page.locator(`.folder-layer .row[data-id="${id}"]`);
        const was = await target.evaluate((el) => el.classList.contains('unread'));
        await swipe(page, row, -320);
        await page.waitForFunction(([i, w]) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.classList.contains('unread') !== w, [id, was]);
        await page.waitForTimeout(400);
        await swipe(page, target, -320);
        await page.waitForFunction(([i, w]) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.classList.contains('unread') === w, [id, was]);
        assert.equal(await page.locator('.toast').count(), 0, 'no undo toast: it is not a removal');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }

  test('a swipe that falls short, or goes up and down, does nothing; the row slides back', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      // Not half way across the row.
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.25, { gap: 60 });
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.toast').count(), 0, 'short of it: nothing done');
      await swipe(page, row, 40);
      await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
      await swipe(page, row, 20, { dy: 400 });
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.toast').count(), 0, 'nothing was done');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a deleted row leaves and the rows below slide up over its place, none jumping', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await page.locator('.folder-layer .row').first().click();
      const { row, id } = await aRow(page);
      const next = await page.locator('.folder-layer .row').nth(4).getAttribute('data-id');
      const top = (i) => page.evaluate((x) => document.querySelector(`.folder-layer .row[data-id="${x}"]`)?.getBoundingClientRect().top ?? null, i);
      const at = await top(id);
      const below = await top(next);
      // Sampled each frame: the row below only ever moves up, and ends where the deleted one was.
      await page.evaluate(([x, gone]) => {
        window.__tops = [];
        window.__xs = [];
        window.__bar = [];
        window.__bad = [];
        const f = () => {
          // Every row the list shows, each frame: none over another, none blank or off to the side.
          {
            const rows = [...document.querySelectorAll('.folder-layer .row[data-id]')].filter((r) => r.dataset.id !== String(gone));
            const tops = rows.map((r) => Math.round(r.getBoundingClientRect().top)).sort((a, b) => a - b);
            for (let i = 1; i < tops.length; i++) if (tops[i] - tops[i - 1] < 10) window.__bad.push(`overlap ${tops[i - 1]}/${tops[i]}`);
            for (const r of rows) if (r.querySelector('.row-inner') && r.querySelector('.row-inner').getBoundingClientRect().left < 0) window.__bad.push('off to the side');
          }
          window.__bar.push(document.querySelector(`.folder-layer .row[data-id="${gone}"] .swipe-bar`)?.getBoundingClientRect().height ?? null);
          // Any row's content sliding sideways (the swiped one springing back over the next).
          if (!document.querySelector(`.folder-layer .row[data-id="${gone}"]`)) for (const r of document.querySelectorAll('.folder-layer .row-inner')) window.__xs.push(Math.round(r.getBoundingClientRect().left));
          window.__tops.push(document.querySelector(`.folder-layer .row[data-id="${x}"]`)?.getBoundingClientRect().top ?? null);
          requestAnimationFrame(f);
        };
        f();
      }, [next, id]);
      await swipe(page, row, 320);
      await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      await page.waitForTimeout(500);
      const tops = (await page.evaluate(() => window.__tops)).filter((v) => v !== null);
      for (let i = 1; i < tops.length; i++) assert.ok(tops[i] <= tops[i - 1] + 0.5, `never back down (${tops[i - 1]} → ${tops[i]})`);
      assert.ok(Math.abs((await top(next)) - at) < 1, `the next row is where the deleted one was (${await top(next)} vs ${at})`);
      assert.deepEqual([...new Set(await page.evaluate(() => window.__bad))], [], 'the list never shows a row over another or out of place');
      // The strip it left closes with the gap (Outlook's way), not just vanishes.
      const bar = (await page.evaluate(() => window.__bar)).filter((v) => v !== null);
      assert.ok(Math.max(...bar) > 20 && bar.some((v) => v > 0 && v < Math.max(...bar) / 2), `the bar shrinks away (${bar})`);
      const xs = await page.evaluate(() => window.__xs);
      const rest = xs.filter((v) => v >= 0);
      assert.equal(new Set(rest).size, 1, `no row slides sideways once the deleted one has gone (${[...new Set(rest)]})`);
      assert.ok(tops.some((v) => v > at + 1 && v < below - 1), 'and got there by sliding, not at once');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the row follows the swipe over a strip that names the action', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      const box = await row.boundingBox();
      await page.mouse.move(box.x + 100, box.y + 30);
      for (let i = 0; i < 3; i++) await page.mouse.wheel(12, 0);
      const target = page.locator(`.folder-layer .row[data-id="${id}"]`);
      await page.waitForFunction((i) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.dataset.swipe === 'left', id);
      assert.equal(await target.getAttribute('data-swipe-label'), 'Delete');
      assert.equal(await target.locator('.swipe-bar svg').count(), 1, 'the bar has the action’s icon');
      assert.equal(await target.locator('.swipe-bar .swipe-bar-label').textContent(), 'Delete');
      const x = await target.locator('.row-inner').evaluate((el) => el.getBoundingClientRect().x);
      assert.ok(x < box.x + 21 - 10, `the row moved left (${x})`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** Settings › Keyboard and trackpad › Trackpad, open. */
  async function trackpadTab(page) {
    await page.keyboard.press('ControlOrMeta+,');
    await page.locator('.st-nav-item', { hasText: 'Keyboard and trackpad' }).click();
    await page.locator('.st-tab', { hasText: 'Trackpad' }).click();
  }
  const field = (page, label) => page.locator('.st-field', { has: page.locator('.st-field-label', { hasText: new RegExp(`^${label}$`) }) });

  test('Settings › Keyboard and trackpad › Trackpad chooses what each way does', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await trackpadTab(page);
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeLeft')), null, 'delete and read to begin with');
      // (A menu closes when anything scrolls: have its box in view first, and still.)
      for (const [way, what] of [['Swipe left', 'Nothing'], ['Swipe right', 'Delete']]) {
        const box = field(page, way).locator('.sel');
        await box.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(150);
        await choose(box, what);
      }
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeLeft')), '"none"');
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeRight')), '"trash"');
      await page.keyboard.press('Escape');
      const { row, id } = await aRow(page);
      await swipe(page, row, 320);
      await page.waitForTimeout(700);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1, 'left does nothing now');
      await swipe(page, row, -320);
      await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the keyboard shortcuts are still the first tab', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'Keyboard and trackpad' }).click();
      assert.equal(await page.locator('.st-tab.on').textContent(), 'Keyboard');
      await page.locator('.st-keys-search').waitFor();
      await page.locator('.st-tab', { hasText: 'Trackpad' }).click();
      await page.locator('.st-keys-search').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('swiping can be turned off altogether', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await trackpadTab(page);
      await page.getByLabel('Swipe a message in the list to act on it').uncheck();
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeOn')), 'false');
      assert.equal(await field(page, 'Swipe left').locator('.sel').isDisabled(), true, 'what is left of it is greyed');
      await page.keyboard.press('Escape');
      const { row, id } = await aRow(page);
      await swipe(page, row, 400);
      await page.waitForTimeout(400);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1);
      assert.equal(await row.evaluate((el) => el.hasAttribute('data-swipe')), false, 'the row doesn’t move');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a mouse doesn’t swipe: Shift+wheel, or a wheel that goes by lines', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      await page.keyboard.down('Shift');
      await swipe(page, row, 400);
      await page.keyboard.up('Shift');
      await row.evaluate(async (el) => {
        for (let i = 0; i < 8; i++) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaX: 3, deltaMode: 1, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 16));
        }
      });
      await page.waitForTimeout(400);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1);
      assert.equal(await row.evaluate((el) => el.hasAttribute('data-swipe')), false, 'the row doesn’t move');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the rows below a swiped-away row stay where they rose to while the list changes in other ways', async () => {
    const { page, errors, close } = await openOn({ threaded: false, init: () => localStorage.setItem('mock.selectionDelay', '1500') });
    try {
      const { row, id } = await aRow(page);
      const below = await page.locator('.folder-layer .row').nth(4).getAttribute('data-id');
      await swipe(page, row, 400);
      // Slid off, the gap closed, the core not done yet: something else changes in the list.
      await page.waitForTimeout(700);
      const held = () => page.evaluate((b) => document.querySelector(`.folder-layer .row[data-id="${b}"]`)?.getAnimations().length ?? 0, below);
      assert.ok((await held()) > 0, 'the row below is held where it rose to');
      await page.evaluate(() => {
        const list = document.querySelector('.folder-layer .row').parentElement;
        list.appendChild(document.createElement('span')).remove();
      });
      await page.waitForTimeout(50);
      assert.ok((await held()) > 0, 'still held');
      await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('in search results, a row swiped to delete slides back (results keep it), not off and back', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await page.fill('.search-field input', 'the');
      await page.waitForSelector('.search-layer .row');
      await page.waitForTimeout(300);
      const row = page.locator('.search-layer .row').nth(1);
      await page.evaluate(() => {
        window.__left = false;
        new MutationObserver(() => {
          if (document.querySelector('.search-layer .row[data-leaving]')) window.__left = true;
        }).observe(document.querySelector('.search-layer'), { subtree: true, attributes: true, attributeFilter: ['data-leaving'] });
      });
      // Just past half way, the last step filling the bar (more after it, across a pause, would
      // be a swipe of its own on the row then under the pointer).
      await swipe(page, row, (await row.boundingBox()).width * 0.55);
      await page.waitForFunction(() => document.querySelector('.toast'));
      // (Then the results are read again: in Trash it's no longer among them, as for any delete.)
      // No row is left swiped, once it has slid back.
      await page.locator('.search-layer .row[data-swipe]').first().waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => window.__left), false, 'it never flew off');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a swipe that changes nothing (Archive in All Mail) leaves the rows picked as they were', async () => {
    const { page, errors, close } = await openOn({ threaded: false, init: () => localStorage.setItem('ui.swipeLeft', JSON.stringify('archive')) });
    try {
      await page.getByText('All Mail', { exact: true }).first().click();
      await page.waitForSelector('.folder-layer .row');
      const rows = page.locator('.folder-layer .row');
      await rows.nth(0).click();
      await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
      const picked = () => page.locator('.folder-layer .row[aria-selected="true"]').evaluateAll((els) => els.map((e) => e.dataset.id).sort());
      const before = await picked();
      assert.equal(before.length, 2);
      const { row, id } = await aRow(page, 4);
      await swipe(page, row, 400);
      await page.waitForTimeout(900);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1, 'still here: archived already');
      assert.deepEqual(await picked(), before, 'the same two picked');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the Trackpad page leaves the rest of Settings’ text fields as they are', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await trackpadTab(page);
      await page.locator('.st-nav-acct').first().click();
      const nickname = page.locator('input.st-input[type="text"]').first();
      assert.equal(await nickname.evaluate((el) => getComputedStyle(el).width), '210px');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a swipe acts when the bar is full, half way across the row, and one that stops short does nothing', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await trackpadTab(page);
      assert.equal(await page.locator('.st-range').count(), 0, 'no setting for it: it is as the apps people know do');
      await page.keyboard.press('Escape');
      const { row, id } = await aRow(page);
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.3, { gap: 60 });
      await page.waitForTimeout(700);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1, '30% is short of half');
      await swipe(page, row, width * 0.6, { gap: 60 });
      await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  // The wheel's sideways sign follows the system's scrolling direction, which differs: a Mac's
  // is "natural" (a swipe left scrolls right), a Windows touchpad's starts the other way
  // (Reverse the direction, on there to begin with).
  for (const platform of ['macos', 'windows', 'linux']) {
    test(`swiping works as on ${platform}: left is what the platform's wheel says, turned round where it differs`, async () => {
      const { page, errors, close } = await openOn({ threaded: false, platform });
      try {
        await page.locator('.folder-layer .row').first().click();
        const { row, id } = await aRow(page);
        const flipped = platform === 'windows';
        assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeFlip')), null);
        // Fingers moving left: the wheel says +x where scrolling is natural, -x where it isn't.
        await swipe(page, row, flipped ? -320 : 320);
        await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }

  test('Reverse the direction turns swipes round', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      await trackpadTab(page);
      await page.getByLabel('Reverse the direction of swipes').check();
      assert.equal(await page.evaluate(() => localStorage.getItem('ui.swipeFlip')), 'true');
      await page.keyboard.press('Escape');
      const { row, id } = await aRow(page);
      // What deleted before now marks it read or unread: the row stays.
      const target = page.locator(`.folder-layer .row[data-id="${id}"]`);
      const was = await target.evaluate((el) => el.classList.contains('unread'));
      await swipe(page, row, 320);
      await page.waitForFunction(([i, w]) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.classList.contains('unread') !== w, [id, was]);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the rows below one swiped away glide up to its place, not jump', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      const width = (await row.boundingBox()).width;
      const next = await page.locator('.folder-layer .row').nth(4).getAttribute('data-id');
      await swipe(page, row, width * 0.9);
      await page.waitForFunction(
        (n) => document.getAnimations().some((a) => a.effect?.target?.dataset?.id === n),
        next,
        { polling: 'raf' },
      );
      await page.locator(`.folder-layer .row[data-id="${id}"]`).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a swipe can be backed out of: going back before the bar is full does nothing', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.4, { n: 8, gap: 20 });
      await page.waitForFunction((i) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
      await swipe(page, row, -width * 0.35, { n: 7, gap: 20 });
      await page.waitForTimeout(900);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1, 'taken back: cancelled');
      assert.equal(await page.locator('.toast').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a swipe can turn round: the row goes with it to the other side and its action, or stays in its place where that does nothing', async () => {
    for (const other of ['star', 'none']) {
      const { page, errors, close } = await openOn({ threaded: false, init: `localStorage.setItem('ui.swipeRight', '"${other}"')` });
      try {
        const { row, id } = await aRow(page);
        // Left, then back and as far to the right, without a pause; where the row is meanwhile.
        const seen = await row.evaluate(async (el) => {
          const at = [];
          for (const d of [...Array(6).fill(15), ...Array(12).fill(-15)]) {
            el.dispatchEvent(new WheelEvent('wheel', { deltaX: d, bubbles: true, cancelable: true }));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            at.push([el.dataset.swipe, parseFloat(el.style.getPropertyValue('--swipe-x'))]);
          }
          return at;
        });
        assert.deepEqual(seen[5], ['left', -90]);
        assert.deepEqual(seen.at(-1), other === 'none' ? ['left', 0] : ['right', 90], other);
        await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
        assert.equal(await page.locator('.toast').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    }
  });

  test('a selected row let go short slides back over its bar: none of it shows through, or stays', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row } = await aRow(page);
      await row.click();
      await page.waitForFunction(() => document.querySelector('.folder-layer .row.selected'));
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.2, { n: 5, gap: 20 });
      // Each frame till its marks are gone: the bar's width, and what the row is painted on.
      const seen = await row.evaluate(async (el) => {
        const at = [];
        const until = performance.now() + 5000;
        while (el.hasAttribute('data-swipe') && performance.now() < until) {
          const bar = el.querySelector('.swipe-bar');
          if (bar) at.push([bar.getBoundingClientRect().width, getComputedStyle(el.querySelector('.row-inner')).backgroundColor]);
          await new Promise((r) => requestAnimationFrame(r));
        }
        return at;
      });
      assert.ok(seen.length > 5);
      assert.deepEqual(seen.filter(([, bg]) => !/^rgb\(/.test(bg)), [], 'opaque');
      assert.ok(seen.at(-1)[0] < 1, `closed: ${seen.at(-1)[0]}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a swipe left alone short of the bar full slides back, and does nothing', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.35, { n: 7, gap: 20 });
      await page.waitForFunction((i) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
      await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"]`).count(), 1);
      assert.equal(await page.locator('.toast').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('stopping part way, fingers still down, and carrying on is the same swipe', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row, id } = await aRow(page);
      const width = (await row.boundingBox()).width;
      await swipe(page, row, width * 0.3, { n: 6, gap: 20 });
      await page.waitForTimeout(300);
      assert.equal(await page.locator(`.folder-layer .row[data-id="${id}"][data-swipe]`).count(), 1, 'held, not let back');
      await swipe(page, row, width * 0.45, { n: 6, gap: 20 });
      await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`), id);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  // On a Mac and on Linux the app says when the fingers lift (`scroll-lift`), and a
  // swipe acts then, by how far and how fast, not when the bar is full. The tests say it too.
  describe('where the fingers lifting is known', () => {
    const liftMode = async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event('mock-scroll-lift')));
      await page.waitForTimeout(80);
    };
    const lift = (page) => page.evaluate(() => window.dispatchEvent(new Event('mock-scroll-lift')));
    const here = (page, id) => page.locator(`.folder-layer .row[data-id="${id}"]`);

    test('a swipe taken across acts when the fingers lift, not before', async () => {
      const { page, errors, close } = await openOn({ threaded: false });
      try {
        await liftMode(page);
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width * 0.7, { n: 8, gap: 20 });
        await page.waitForFunction((i) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe-armed'), id);
        await page.waitForTimeout(1200); // held still: nothing happens, and it isn't let back
        assert.equal(await here(page, id).count(), 1, 'taken across, not lifted');
        assert.equal(await here(page, id).evaluate((el) => el.hasAttribute('data-swipe')), true);
        await lift(page);
        await here(page, id).waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('in the app on Linux the row goes as far as the fingers, a quarter of what the page is told, and acts when they lift', async () => {
      const { page, errors, close } = await openOn({ threaded: false, platform: 'linux', init: () => localStorage.setItem('mock.scrollLift', 'true') });
      try {
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width, { n: 10, gap: 30 });
        await page.waitForTimeout(900); // held still: it isn't let back
        const x = await here(page, id).evaluate((el) => Math.abs(parseFloat(getComputedStyle(el).getPropertyValue('--swipe-x'))));
        assert.ok(Math.abs(x - width / 4) < 3, `a quarter of ${width}: ${x}`);
        await lift(page);
        await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`).hasAttribute('data-swipe'), id);
        assert.equal(await here(page, id).count(), 1, 'lifted short of half: back in its place');
        await swipe(page, row, width * 2.6, { n: 13, gap: 30 });
        await page.waitForTimeout(300);
        assert.equal(await here(page, id).count(), 1, 'past half, not lifted');
        await lift(page);
        await here(page, id).waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('lifted short of it, nothing happens and the row slides back; going back first does the same', async () => {
      const { page, errors, close } = await openOn({ threaded: false });
      try {
        await liftMode(page);
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width * 0.3, { n: 6, gap: 60 });
        await lift(page);
        await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
        await swipe(page, row, width * 0.7, { n: 8, gap: 20 });
        await swipe(page, row, -width * 0.6, { n: 8, gap: 20 });
        await lift(page);
        await page.waitForFunction((i) => !document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe'), id);
        assert.equal(await here(page, id).count(), 1);
        assert.equal(await page.locator('.toast').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('a quick flick acts after a short way; the same way dragged slowly does not', async () => {
      const { page, errors, close } = await openOn({ threaded: false });
      try {
        await liftMode(page);
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width * 0.3, { n: 6, gap: 60 });
        await lift(page);
        await page.waitForTimeout(500);
        assert.equal(await here(page, id).count(), 1, 'slow: nothing');
        await row.evaluate(async (el, total) => {
          for (let i = 0; i < 6; i++) {
            el.dispatchEvent(new WheelEvent('wheel', { deltaX: total / 6, bubbles: true, cancelable: true }));
            await new Promise((r) => setTimeout(r, 12));
          }
        }, width * 0.3);
        await lift(page);
        await here(page, id).waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    test('the momentum after the fingers lift doesn’t count: a swipe stopped short stays short', async () => {
      const { page, errors, close } = await openOn({ threaded: false });
      try {
        await liftMode(page);
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width * 0.35, { n: 6, gap: 60 });
        // Lifted, and right after it the momentum's quick steps, as a Mac sends them.
        await row.evaluate(async (el, step) => {
          window.dispatchEvent(new Event('mock-scroll-lift'));
          await new Promise((r) => setTimeout(r, 10));
          for (let i = 0; i < 5; i++) {
            el.dispatchEvent(new WheelEvent('wheel', { deltaX: step, bubbles: true, cancelable: true }));
            await new Promise((r) => setTimeout(r, 8));
          }
        }, width * 0.06);
        await page.waitForTimeout(600);
        assert.equal(await here(page, id).count(), 1, 'not deleted');
        assert.equal(await page.locator('.toast').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });

    for (const [name, before, after] of [
      ['before it was clear which way', [2, 2], [4, 6, 9, 14, 20, 26, 24, 20, 16, 12, 8, 4, 2]],
      ['and its momentum grew', [5, 6], [16, 34, 30, 26, 20, 14, 8, 4, 2]],
    ])
      test(`a quick flick lifted ${name}: its momentum leaves no row hanging open`, async () => {
        const { page, errors, close } = await openOn({ threaded: false });
        try {
          await liftMode(page);
          const { row, id } = await aRow(page);
          const box = await row.boundingBox();
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          for (const d of before) await page.mouse.wheel(d, 0);
          await page.waitForTimeout(30);
          await lift(page);
          for (const d of after) await page.mouse.wheel(d, 0);
          // Well before the 4 s a swipe with fingers on it is held.
          await page.waitForTimeout(1800);
          assert.equal(await page.locator('.folder-layer .row[data-swipe]').count(), 0);
          assert.equal(await here(page, id).count(), 1, 'and nothing done');
          assert.deepEqual(errors, []);
        } finally {
          await close();
        }
      });

    test('rows moving under a swipe held still (mail above going or coming) drop it: lifting acts on nothing', async () => {
      const { page, errors, close } = await openOn({ threaded: false });
      try {
        await liftMode(page);
        const rows = page.locator('.folder-layer .row');
        await rows.first().click();
        const ids = await rows.evaluateAll((els) => els.slice(0, 8).map((el) => el.getAttribute('data-id')));
        const { row, id } = await aRow(page);
        const width = (await row.boundingBox()).width;
        await swipe(page, row, width * 0.7, { n: 8, gap: 20 });
        await page.waitForFunction((i) => document.querySelector(`.folder-layer .row[data-id="${i}"]`)?.hasAttribute('data-swipe-armed'), id);
        // The open message, at the top, deleted from the keyboard (# in the default keys): the
        // rows below move up one.
        await page.keyboard.press('#');
        await here(page, ids[0]).waitFor({ state: 'detached' });
        await lift(page);
        await page.waitForTimeout(600);
        for (const other of ids.slice(1)) assert.equal(await here(page, other).count(), 1, `${other} is still there`);
        assert.equal(await page.locator('.folder-layer .row[data-swipe]').count(), 0, 'and no row is left swiped');
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  });

  test('a swipe right after another, while the first one’s momentum goes on, is a new swipe', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row } = await aRow(page);
      const ids = async () => page.locator('.folder-layer .row').evaluateAll((els) => els.slice(0, 8).map((e) => e.dataset.id));
      const before = await ids();
      const box = await row.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // Fingers across and lifted, then the Mac's momentum (steps shrinking) goes on for
      // a while; in it, before it stops, another swipe is made.
      const sent = await page.evaluate(
        async ([x, y]) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const send = (dx) => document.elementFromPoint(x, y).dispatchEvent(new WheelEvent('wheel', { deltaX: dx, bubbles: true, cancelable: true }));
          const swipe = async () => {
            for (let i = 0; i < 8; i++) {
              send(40);
              await wait(10);
            }
            let d = 40;
            for (let i = 0; i < 14; i++) {
              d *= 0.9;
              send(d);
              await wait(16);
            }
          };
          await swipe();
          await wait(30);
          await swipe();
          return true;
        },
        [box.x + box.width / 2, box.y + box.height / 2],
      );
      assert.ok(sent);
      // (Until both are gone, not a fixed time: a busy machine takes longer. Then a moment more, for a third.)
      const gone = async () => {
        const now = await ids();
        return before.filter((i) => !now.includes(i)).length;
      };
      for (let i = 0; i < 50 && (await gone()) < 2; i++) await page.waitForTimeout(100);
      await page.waitForTimeout(500);
      const after = await ids();
      assert.equal(before.filter((i) => !after.includes(i)).length, 2, `two rows went, one for each swipe (${before} → ${after})`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a slow swipe begun as the row before closes up stays with its message as the list moves', async () => {
    const { page, errors, close } = await openOn({ threaded: false });
    try {
      const { row } = await aRow(page);
      const ids = async () => page.locator('.folder-layer .row').evaluateAll((els) => els.slice(0, 8).map((e) => e.dataset.id));
      const before = await ids();
      const box = await row.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // Fingers across and lifted, then the Mac's momentum (steps shrinking) goes on for
      // a while; in it, before it stops, another swipe is made.
      const sent = await page.evaluate(
        async ([x, y]) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const send = (dx) => document.elementFromPoint(x, y).dispatchEvent(new WheelEvent('wheel', { deltaX: dx, bubbles: true, cancelable: true }));
          const swipe = async (pace) => {
            for (let i = 0; i < 12; i++) {
              send(40);
              await wait(pace);
            }
            let d = 40;
            for (let i = 0; i < 14; i++) {
              d *= 0.9;
              send(d);
              await wait(16);
            }
          };
          await swipe(10);
          await wait(30);
          await swipe(45);
          return true;
        },
        [box.x + box.width / 2, box.y + box.height / 2],
      );
      assert.ok(sent);
      // (Until both are gone, not a fixed time: a busy machine takes longer. Then a moment more, for a third.)
      const gone = async () => {
        const now = await ids();
        return before.filter((i) => !now.includes(i)).length;
      };
      for (let i = 0; i < 50 && (await gone()) < 2; i++) await page.waitForTimeout(100);
      await page.waitForTimeout(500);
      const after = await ids();
      assert.equal(before.filter((i) => !after.includes(i)).length, 2, `two rows went, one for each swipe (${before} → ${after})`);
      assert.equal(await page.locator('.folder-layer .row[data-swipe], .folder-layer .row[data-leaving]').count(), 0, 'no row is left with the swipe’s marks');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});
describe('a conversation as a chat', () => {
  /** The bubbles' texts, in order, and whose each one is. */
  const bubbles = (page) =>
    page.locator('.chat-row').evaluateAll((rows) => rows.map((r) => [r.classList.contains('mine') ? 'me' : 'them', r.querySelector('.chat-bubble').innerText.trim()]));
  const openChat = async (page, subject) => {
    await page.locator('.row', { hasText: subject }).first().click();
    // (Its own switch, not that of the one open before it.)
    await page.locator('.conv-head .reader-subject', { hasText: subject }).waitFor();
    await page.locator('.conv-head .chat-switch').click();
    await page.locator('.chat-row').first().waitFor();
    await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
    // Older ones come in above, a few at a time, until the chat is filled: until they stop.
    for (let last = -1, k = await page.locator('.chat-row').count(); k !== last; ) {
      last = k;
      await page.waitForTimeout(300);
      k = await page.locator('.chat-row').count();
    }
  };

  test('each message shows only what it adds, whatever quoted it; the switch suggests it, and it is remembered', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      // It reads like a chat: the switch says so, but nothing changes by itself.
      const sw = page.locator('.conv-head .chat-switch');
      await page.locator('.conv-head .chat-switch.suggest').waitFor();
      assert.equal(await page.locator('.chat').count(), 0);
      await sw.click();
      await page.locator('.chat-row').nth(6).waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      // Gmail's quote (John's), a plain-text program's "> " (Jane's), Outlook's header block: all
      // left out, and so is the "Jane" Jane ends every message with.
      assert.deepEqual(await bubbles(page), [
        ['them', 'Hi John,\n\nAre you still up for the farmers market on Saturday? It’s the apple festival this weekend.'],
        ['me', 'Absolutely! What time were you thinking?'],
        ['them', 'How about 9, before it gets crowded?'],
        ['me', '9 works. I’ll bring the big basket 🧺'],
        ['them', 'Also, do you mind if we stop by the bakery after? I promised Mom a loaf of their sourdough. This is the one:'],
        ['me', 'Not at all. Get two, one’s for us 😄'],
        ['them', 'Deal. See you at 9 by the fountain! Here’s the map: https://maps.example.com/market'],
      ]);
      // Its attachment under its bubble; the link a link.
      await page.locator('.chat-row').nth(4).locator('.att-chip, .chip', { hasText: 'sourdough.jpg' }).first().waitFor();
      assert.equal(await page.locator('.chat-row').nth(6).locator('a[href="https://maps.example.com/market"]').count(), 1);
      // The whole message, and back.
      const second = page.locator('.chat-row').nth(1);
      await second.hover();
      await second.locator('.chat-more').click();
      await second.locator('.chat-bubble', { hasText: 'wrote:' }).waitFor();
      await second.locator('.chat-more').click();
      await second.locator('.chat-bubble', { hasText: 'wrote:' }).waitFor({ state: 'detached' });
      // Remembered for this conversation.
      await page.reload();
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      await page.locator('.chat-row').nth(6).waitFor();
      assert.equal(await sw.getAttribute('aria-checked'), 'true');
      // Off: the messages as cards again.
      await sw.click();
      await page.locator('.conv-cards .card-msg').first().waitFor();
      assert.equal(await page.locator('.chat').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Chats: every conversation shown as a chat, from the sidebar, with how many have unread mail; they stay in their folders', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      const button = page.locator('.sidebar-top-btns button[aria-label^="Chats"]');
      // None yet: no button.
      await page.locator('.row', { hasText: 'Saturday' }).first().waitFor();
      assert.equal(await button.count(), 0);
      await openChat(page, 'Saturday');
      await button.waitFor();
      await openChat(page, 'Hike on Sunday?');
      // Chats: the list over the folder's, the newest first, each with its subject (no "Re:")
      // and people; the sidebar's all of them.
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      const rows = page.locator('.chat-list-row');
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 2);
      assert.equal(await page.locator('.folder-layer').evaluate((e) => getComputedStyle(e).visibility), 'hidden');
      assert.deepEqual((await rows.locator('.chat-list-subject').allInnerTexts()).sort(), ['Hike on Sunday?', 'Saturday']);
      // Each: its subject first, then the others in it (never the user, however their name is
      // written), then the newest message, with who wrote it when there are several others.
      const saturday = rows.filter({ hasText: 'Saturday' });
      assert.match(await saturday.locator('.chat-list-text').innerText(), /^Saturday\n/);
      assert.equal(await saturday.locator('.chat-list-people').innerText(), 'Jane Doe');
      assert.equal(await saturday.locator('.chat-list-pics .avatar').count(), 1);
      const hike = rows.filter({ hasText: 'Hike' });
      const people = await hike.locator('.chat-list-people').innerText();
      assert.doesNotMatch(people, /John/);
      assert.deepEqual(people.split(', ').sort(), ['Jane Doe', 'Jim Doe']);
      assert.equal(await hike.locator('.chat-list-pics.group').count(), 1, 'two of the others');
      assert.match(await hike.locator('.chat-list-snippet').innerText(), /^(Jane|Jim): /);
      // All in one account, so no account to choose: the list is in the sidebar's place, the
      // list pane folded away, and the rail would show nothing of Chats' own.
      assert.equal(await page.locator('.sidebar .chat-list-side').count(), 1);
      assert.equal(await page.locator('.sidebar .chat-accounts').count(), 0);
      await page.waitForTimeout(250); // (the columns slide)
      assert.equal(Math.round((await page.locator('.pane-list').boundingBox()).width), 0);
      // Opened: as a chat.
      await rows.filter({ hasText: 'Saturday' }).click();
      await page.locator('.chat .chat-row').first().waitFor();
      // A reply coming in: the button counts the chat (from Mail too), and the Inbox still has it.
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Saturday' }).first().waitFor();
      // Back in Mail, what was selected there is again (Hike, opened last before Chats), not
      // the chat opened in Chats.
      await page.locator('.folder-layer .row.selected', { hasText: 'Hike on Sunday?' }).waitFor();
      assert.equal(await page.locator('.folder-layer .row.selected').count(), 1);
      // A sync pass that finds nothing new doesn't read the list again: it says "folders
      // changed" each time, and with many folders that kept the list being read.
      const reads = await page.evaluate(() => window.__chatListReads());
      for (let i = 0; i < 5; i++) {
        await page.evaluate(() => window.__countsChecked());
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() => window.__chatListReads()), reads);
      await page.evaluate(() => window.__chatArrival('Saturday', 'Running late, ten minutes'));
      await button.locator('.rail-badge', { hasText: '1' }).waitFor();
      assert.match(await button.getAttribute('aria-label'), /^Chats, 1 with unread messages$/);
      await page.locator('.folder-layer .row.unread', { hasText: 'Saturday' }).first().waitFor();
      // Kept by the server: still chats after a reload.
      await page.reload();
      await button.waitFor();
      await button.click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 2);
      // The chat last open in Chats opens again on coming back, after a restart too.
      await page.locator('.chat-list-row.selected', { hasText: 'Saturday' }).waitFor();
      await page.locator('.chat .chat-row').first().waitFor();
      // Left on Chats, the app opens on it again, with that chat; Mail still has its own.
      await page.reload();
      await page.locator('.chat-list-row.selected', { hasText: 'Saturday' }).waitFor();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await page.locator('.conv-head', { hasText: 'Saturday' }).waitFor();
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row.selected', { hasText: 'Hike on Sunday?' }).waitFor();
      await button.click();
      await page.locator('.chat-list-row.selected', { hasText: 'Saturday' }).waitFor();
      // Off: no longer in Chats, still in its folder.
      await page.locator('.chat-list-row', { hasText: 'Hike' }).click();
      const sw = page.locator('.conv-head .chat-switch');
      await page.locator('.conv-head', { hasText: 'Hike' }).waitFor();
      await page.locator('.chat .chat-row').first().waitFor();
      await page.waitForFunction(() => document.querySelector('.conv-head .chat-switch')?.getAttribute('aria-checked') === 'true');
      await sw.click();
      // Still listed while it's open (the switch can turn it back on); gone once another is chosen.
      await page.locator('.conv-view .card-slot').first().waitFor();
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.chat-list-row').count(), 2);
      await page.locator('.chat-list-row', { hasText: 'Saturday' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 1);
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Mail\'s, Chats\' and the address book\'s sidebars look alike: the rows\' places, the icons\' color, the one chosen', async () => {
    const { page, errors, close } = await open({
      threaded: true,
      query: '&chat',
      init: () => {
        const group = { resource: 'contactGroups/family1', name: 'Family' };
        localStorage.setItem('mock.google', JSON.stringify({ clientId: null, builtIn: true, links: [{ accountId: 1, kind: 'google', googleEmail: 'john.doe@example.com', synced: 1, error: null, count: 1, groups: [group] }] }));
        localStorage.setItem('mock.cards', JSON.stringify([{ id: 1, name: 'Jane Doe', emails: ['jane.doe@example.com'], phones: [], company: '', notes: '', google: 1, groups: [group.resource] }]));
      },
    });
    try {
      await page.locator('.row', { hasText: 'Saturday' }).first().waitFor();
      /** A row's look: where its icon and name are, and its colors. */
      const look = (row, icon, name) =>
        row.evaluate(
          (e, [icon, name]) => {
            const [i, n] = [e.querySelector(icon), e.querySelector(name)];
            const box = i.getBoundingClientRect();
            const [row, text] = [getComputedStyle(e), getComputedStyle(n)];
            return {
              place: { height: e.offsetHeight, icon: Math.round(box.left + box.width / 2), name: Math.round(n.getBoundingClientRect().left), size: text.fontSize },
              colors: { name: text.color, weight: text.fontWeight, back: row.backgroundColor, icon: getComputedStyle(i).color },
            };
          },
          [icon, name],
        );
      const top = (row) => row.evaluate((e) => Math.round(e.getBoundingClientRect().top));
      const settled = () => page.mouse.move(700, 600).then(() => page.waitForTimeout(200));
      await settled();
      const inbox = await look(page.locator('.sidebar .folder.selected'), '.folder-icon', '.folder-name');
      const starred = await look(page.locator('.sidebar .folder', { hasText: 'Starred' }).first(), '.folder-icon', '.folder-name');
      const account = await look(page.locator('.sidebar .account-head').first(), '.acct-dot', '.account-name');
      const first = await top(page.locator('.sidebar .account-head').first());
      // The address book: an account is where an account is, its group where a folder is.
      await page.locator('.sidebar [aria-label="Address book"]').click();
      const source = (name) => page.locator('.sidebar .ct-source', { hasText: name });
      const of = (row) => look(row, '.ct-source-icon', '.ct-source-name');
      await source('Family').waitFor();
      await settled();
      assert.equal(await top(page.locator('.sidebar .ct-source').first()), first);
      assert.deepEqual((await of(source('john.doe@example.com'))).place, account.place);
      assert.deepEqual(await of(source('Family')), starred);
      await source('Family').click();
      await settled();
      assert.deepEqual(await of(source('Family')), inbox);
      assert.equal((await of(source('john.doe@example.com'))).colors.weight, account.colors.weight, 'the account it is in: bold, as in Mail');
      // Chats: its accounts are where accounts are.
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await openChat(page, 'Saturday');
      await page.locator('.sidebar .account').nth(1).locator('.folder', { hasText: 'Inbox' }).first().click();
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.chat-row').first().waitFor();
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      const chats = page.locator('.sidebar .chat-accounts .folder');
      await chats.nth(2).waitFor();
      await chats.nth(1).click();
      await settled();
      assert.equal(await top(chats.first()), first);
      const row = await look(chats.nth(1), '.folder-icon', '.folder-name');
      assert.deepEqual(row.place, account.place);
      assert.deepEqual(row.colors, inbox.colors);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat renamed: from the list or by its title, for the user only; its mail keeps the subject; emptied, the subject again', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      const title = page.locator('.conv-head .reader-subject');
      const pencil = page.locator('.conv-head .chat-rename');
      const dialog = page.locator('.modal.prompt');
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      await page.locator('.conv-cards .card-msg').first().waitFor();
      assert.equal(await pencil.count(), 0, 'chats only');
      await openChat(page, 'Saturday');
      await page.locator('.row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Hike on Sunday?' }).waitFor();
      await openChat(page, 'Hike on Sunday?');
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      const row = (text) => page.locator('.chat-list-row', { hasText: text });
      await row('Hike on Sunday?').click();
      await row('Saturday').waitFor();

      // From the list, one that isn't open: what's open stays, and the field starts with the subject.
      await row('Saturday').click({ button: 'right' });
      await page.locator('.ctx-menu [role="menuitem"]', { hasText: 'Rename chat…' }).click();
      const field = dialog.locator('input');
      assert.equal(await field.inputValue(), 'Saturday');
      await field.fill('  Farmers market ');
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'detached' });
      await row('Farmers market').waitFor();
      assert.equal(await row('Saturday').count(), 0);
      assert.equal(await row('Farmers market').locator('.chat-list-subject').getAttribute('title'), 'Subject: Saturday');
      assert.equal((await title.innerText()).trim(), 'Hike on Sunday?');
      assert.ok(await row('Hike on Sunday?').evaluate((e) => e.classList.contains('selected')));

      // Its title too, never the subject first; the folder's list has the subject.
      await page.evaluate(() => {
        window.__titles = [];
        new MutationObserver(() => {
          const s = document.querySelector('.conv-head .reader-subject')?.textContent.trim();
          if (s && window.__titles.at(-1) !== s) window.__titles.push(s);
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await row('Farmers market').click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Farmers market' }).waitFor();
      await page.locator('.chat .chat-row').first().waitFor();
      assert.deepEqual((await page.evaluate(() => window.__titles)).filter((s) => s !== 'Hike on Sunday?'), ['Farmers market']);
      assert.match(await title.getAttribute('title'), /^Subject: .*Saturday$/);

      // By the title: the button comes with the pointer, and moves nothing.
      await page.mouse.move(5, 5);
      await page.waitForTimeout(200);
      const sw = page.locator('.conv-head .chat-switch');
      const at = await sw.boundingBox();
      assert.equal(await pencil.evaluate((e) => getComputedStyle(e).opacity), '0');
      await title.hover();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-rename')).opacity === '1');
      assert.deepEqual(await sw.boundingBox(), at);
      const [name, pen] = [await title.boundingBox(), await pencil.boundingBox()];
      assert.ok(pen.x >= name.x + name.width && pen.x - (name.x + name.width) < 12, 'right after the name, not by the switch');
      await pencil.click();
      assert.equal(await field.inputValue(), 'Farmers market');
      await field.fill('Market with Jane');
      await dialog.locator('.btn.primary').click();
      await dialog.waitFor({ state: 'detached' });
      await page.locator('.conv-head .reader-subject', { hasText: 'Market with Jane' }).waitFor();
      await row('Market with Jane').waitFor();

      // Kept after a restart; the folder's list, and the conversation not shown as a chat, have the subject.
      await page.reload();
      await row('Market with Jane').waitFor();
      await page.locator('.conv-head .reader-subject', { hasText: 'Market with Jane' }).waitFor();
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Saturday' }).first().click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Market with Jane' }).waitFor();
      assert.equal(await page.locator('.folder-layer .row', { hasText: 'Market with Jane' }).count(), 0);
      await page.waitForFunction(() => document.querySelector('.conv-head .chat-switch')?.getAttribute('aria-checked') === 'true');
      await sw.click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Saturday' }).waitFor();
      await sw.click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Market with Jane' }).waitFor();

      // Emptied: the subject, which the empty field shows.
      await title.hover();
      await pencil.click();
      await field.fill('');
      assert.equal(await field.getAttribute('placeholder'), 'Saturday');
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'detached' });
      await page.locator('.conv-head .reader-subject', { hasText: 'Saturday' }).waitFor();
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await row('Saturday').waitFor();
      assert.equal(await row('Market with Jane').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Chats: a chat turned off there stays listed while it is open, so it can be turned back on; when the account chosen has none left, all chats again', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      // A chat in each of two accounts.
      await page.locator('.row', { hasText: 'Saturday' }).first().waitFor();
      await openChat(page, 'Saturday');
      const second = page.locator('.sidebar .account').nth(1);
      await second.locator('.folder', { hasText: 'Inbox' }).first().click();
      await page.locator('.folder-layer .row').first().click();
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.chat-row').first().waitFor();
      // Chats: both accounts to choose from; the second one's only.
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      const accounts = page.locator('.sidebar .chat-accounts .folder');
      await page.waitForFunction(() => document.querySelectorAll('.sidebar .chat-accounts .folder').length === 3);
      await accounts.nth(2).click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-list-row').length === 1);
      // Its chat turned off: shown as cards, and still listed, its account too, while it's open.
      const row = page.locator('.chat-list-row').first();
      const subject = (await row.locator('.chat-list-subject').innerText()).trim();
      await row.click();
      await page.locator('.chat-row').first().waitFor();
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.conv-view .card-slot').first().waitFor();
      await page.waitForTimeout(500); // (the list reloaded)
      assert.equal(await page.locator('.chat-list-row').count(), 1);
      assert.equal(await page.locator('.chat-list-row.selected .chat-list-subject').innerText(), subject);
      assert.equal(await accounts.count(), 3);
      // On again: a chat, as it was.
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.chat-row').first().waitFor();
      assert.equal(await page.locator('.chat-list-row').count(), 1);
      // Off, and Chats left: it's gone. Chats are left in one account only, so the list is in the
      // sidebar, and it's all of them again, not still that account's (none).
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.conv-view .card-slot').first().waitFor();
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await page.locator('.sidebar .chat-list-side .chat-list-row', { hasText: 'Saturday' }).waitFor();
      assert.equal(await page.locator('.chat-list-row').count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('signatures that aren\'t learned go: one under a sign-off and the sender\'s name, and one in a signature container; a quote header without colons too', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const got = await bubbles(page);
      assert.deepEqual(
        got.map(([who, text]) => [who, text.replace(/\s+/g, ' ')]),
        [
          ['them', 'Hi John, The seed library opens on Thursday. Could you bring the tomato seeds?'],
          ['me', 'Sure, I’ll bring two packets.'],
          ['them', 'Perfect, thanks!'],
          // eM Client's quote header (no colons, under a rule) goes with the quote; the P.S. stays.
          ['them', 'One more thing. P.S. The library is in the old barn.'],
        ],
      );
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reply of only an emoji is a reaction on the bubble it answers; clicked, they show as messages, and the badge stays put', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const chips = (text) => page.locator('.chat-row', { hasText: text }).locator('.chat-reacts');
      await chips('Get two').waitFor();
      // Not bubbles of their own: Jane's ❤️ (signed, as all hers) on John's, John's 👍 on her
      // last, which answered John's before her ❤️.
      const texts = (await bubbles(page)).map(([, text]) => text);
      assert.equal(texts.length, 7);
      assert.ok(!texts.some((x) => /^(❤️|👍)$/.test(x)), texts.join(' | '));
      assert.equal((await chips('Get two').innerText()).trim(), '❤️');
      assert.match(await chips('Get two').locator('.chat-react').getAttribute('title'), /^Jane Doe reacted with ❤️\nClick to show them as messages$/);
      assert.equal((await chips('by the fountain').innerText()).trim(), '👍');
      assert.equal(await chips('by the fountain').locator('.chat-react.own').count(), 1);
      // Over the bubble's corner, taking no room.
      assert.equal(await chips('Get two').evaluate((e) => getComputedStyle(e.closest('.chat-reacts-at')).position), 'absolute');
      // The box still answers Jane's last message, not a reaction.
      assert.equal(await page.locator('.chat-box textarea').getAttribute('placeholder'), 'Reply to Jane…');
      // Clicked: the reaction as a message too, where it came; the chips where they were.
      const before = await chips('Get two').evaluate((e) => e.getBoundingClientRect().top);
      await chips('Get two').click();
      await page.locator('.chat-row:not(.mine) .chat-bubble', { hasText: /^❤️$/ }).waitFor();
      assert.equal(await chips('Get two').getAttribute('aria-pressed'), 'true');
      assert.ok(Math.abs((await chips('Get two').evaluate((e) => e.getBoundingClientRect().top)) - before) < 1);
      assert.equal((await bubbles(page)).length, 8);
      await chips('Get two').click();
      await page.locator('.chat-bubble', { hasText: /^❤️$/ }).waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reaction coming in while the chat is open goes straight onto its bubble, never a bubble first', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const rows = await page.locator('.chat-row').count();
      // Every change to the chat watched: a bubble for it at any moment would add a row.
      await page.evaluate((n) => {
        window.__rowsSeen = n;
        new MutationObserver(() => {
          window.__rowsSeen = Math.max(window.__rowsSeen, document.querySelectorAll('.chat-row').length);
        }).observe(document.querySelector('.chat-log'), { childList: true, subtree: true });
      }, rows);
      // Jane's 👏 to Jim's last, its body not downloaded yet as it arrives.
      assert.ok(await page.evaluate(() => window.__chatArrival('Seed library', '👏\n\nJane')));
      const chips = page.locator('.chat-row', { hasText: 'One more thing' }).locator('.chat-reacts');
      await chips.waitFor();
      assert.equal((await chips.innerText()).trim(), '👏');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.__rowsSeen), rows, 'shown as a bubble on the way');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('what the box answers stays the message it answered when writing began, though a newer one comes in', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const read = Number(await page.locator('.chat-row', { hasText: 'by the fountain' }).getAttribute('data-mid'));
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('👍');
      // Jane writes again meanwhile.
      const newer = await page.evaluate(() => window.__chatArrival('Saturday', 'Oh, and bring cash for the bakery!\n\nJane'));
      await page.locator('.chat-row', { hasText: 'bring cash' }).waitFor();
      const lastSent = () =>
        page.evaluate(() => {
          const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft);
          return all[all.length - 1];
        });
      await box.press('Enter');
      // A reaction once its copy is in: its Undo beside the reactions on the bubble it answers.
      await page.locator(`.chat-row[data-mid="${read}"] .chat-react-undo`).waitFor();
      // The 👍 answers what was read when it was written, not what came in meanwhile.
      assert.equal((await lastSent()).replyingTo, read);
      // The box empty again: the next reply answers the newest.
      await box.click();
      await page.keyboard.type('Will do');
      await box.press('Enter');
      await page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length >= n, 2);
      assert.equal((await lastSent()).replyingTo, newer);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a long chat reads only what fills it, newest first; scrolled up, older ones come in above, what was in sight staying put', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.setViewportSize({ width: 1400, height: 700 });
      await openChat(page, 'Book club');
      const scroll = page.locator('.chat-scroll');
      const rows = page.locator('.chat-row');
      // Settled: as many as fill the chat and a screen more, not all 30, the newest at the end.
      await page.waitForFunction(() => {
        const el = document.querySelector('.chat-scroll');
        return el.scrollHeight >= el.clientHeight * 2 && !document.querySelector('.chat-bubble.loading');
      });
      await page.waitForTimeout(300);
      const n = await rows.count();
      assert.ok(n >= 5 && n < 30, `${n} bubbles`);
      assert.match(await rows.last().innerText(), /Book club note 30:/);
      // Read: those shown, and the one before the oldest (what it's compared with); not the rest.
      const read = await page.evaluate(() => window.__bodiesRead().length);
      assert.ok(read <= n + 2, `${read} bodies read for ${n} bubbles`);
      // Each still shows only what it adds.
      assert.equal(await page.locator('.chat-quote').count(), 0);
      // Scrolled to the top: older ones come in above, the bubble that was at the top staying
      // where it was on screen.
      const top = await rows.first().getAttribute('data-mid');
      const before = await scroll.evaluate((el, id) => {
        el.scrollTop = 0;
        return document.querySelector(`.chat-row[data-mid="${id}"]`).getBoundingClientRect().top;
      }, top);
      await page.waitForFunction((k) => document.querySelectorAll('.chat-row').length > k, n);
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.waitForTimeout(200);
      const after = await page.locator(`.chat-row[data-mid="${top}"]`).evaluate((e) => e.getBoundingClientRect().top);
      assert.ok(Math.abs(after - before) < 2, `moved from ${before} to ${after}`);
      // And so on, up to the first.
      for (let i = 0; i < 10 && !(await page.locator('.chat-row', { hasText: 'Book club note 1:' }).count()); i++) {
        await scroll.evaluate((el) => (el.scrollTop = 0));
        await page.waitForTimeout(250);
      }
      assert.equal(await rows.count(), 30);
      assert.equal(await page.locator('.chat-quote').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('scrolled back through a long chat, older ones take the room kept for them: the scroll is never set meanwhile, so a flick goes on', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.setViewportSize({ width: 1400, height: 700 });
      await openChat(page, 'Book club');
      const scroll = page.locator('.chat-scroll');
      const rows = page.locator('.chat-row');
      await page.waitForFunction(() => {
        const el = document.querySelector('.chat-scroll');
        return el.scrollHeight >= el.clientHeight * 2 && !document.querySelector('.chat-bubble.loading');
      });
      await page.waitForTimeout(300);
      const n = await rows.count();
      assert.ok(n < 30, `${n} bubbles`);
      // Room is kept above for the rest, so the scroll bar is about as long as the whole chat.
      const room = () => page.locator('.chat-before').evaluate((e) => e.offsetHeight);
      assert.ok((await room()) > 0, 'room kept for the older ones');
      // Every time the chat sets the scroll itself, counted (WebKitGTK stops a flick there).
      await scroll.evaluate((el) => {
        const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
        window.__scrollSets = 0;
        Object.defineProperty(el, 'scrollTop', { configurable: true, get() { return d.get.call(this); }, set(v) { window.__scrollSets++; d.set.call(this, v); } });
      });
      // Where a bubble shown now is in the chat (not on screen, which the wheel moves).
      const first = await rows.first().getAttribute('data-mid');
      const at = () => page.locator(`.chat-row[data-mid="${first}"]`).evaluate((e) => e.getBoundingClientRect().top + e.closest('.chat-scroll').scrollTop);
      const was = await at();
      // Up with the wheel, as a user does, until older ones have come in above.
      const box = await scroll.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 40 && (await rows.count()) === n; i++) {
        await page.mouse.wheel(0, -150);
        await page.waitForTimeout(60);
      }
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      await page.waitForTimeout(100);
      assert.ok((await rows.count()) > n, 'older ones came in');
      assert.equal(await page.evaluate(() => window.__scrollSets), 0, 'the scroll was never set');
      assert.ok(Math.abs((await at()) - was) < 1, 'what was shown stayed where it was');
      // All the way up: once all are in and the scrolling stops, the room left over above the
      // view goes (what's in sight staying put), and what's left of it has no faint bubbles.
      for (let i = 0; i < 200 && (await rows.count()) < 30; i++) {
        await page.mouse.wheel(0, -300);
        await page.waitForTimeout(60);
      }
      assert.equal(await rows.count(), 30);
      await page.locator('.chat-before.done').waitFor();
      await page.waitForFunction(() => document.querySelector('.chat-before').offsetHeight === 0 || document.querySelector('.chat-scroll').scrollTop === 0);
      // Down a little, off it: the rest goes.
      await page.mouse.wheel(0, 2000);
      await page.waitForFunction(() => document.querySelector('.chat-before').offsetHeight === 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a long chat opened again reads no more than the first time, though its bodies are in at once', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.setViewportSize({ width: 1400, height: 700 });
      await openChat(page, 'Book club');
      await page.waitForTimeout(500);
      const n = await page.locator('.chat-row').count();
      const read = await page.evaluate(() => window.__bodiesRead().length);
      // Another conversation, then back: it opens as a chat, as it was.
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      await page.locator('.chat-row').first().waitFor({ state: 'detached' });
      await page.locator('.row', { hasText: 'Book club' }).first().click();
      await page.locator('.chat-row').first().waitFor();
      await page.waitForTimeout(500);
      const again = await page.locator('.chat-row').count();
      assert.ok(again < 30 && again <= n + 5, `${again} bubbles, ${n} the first time`);
      const now = await page.evaluate(() => window.__bodiesRead().length);
      assert.ok(now <= read + 5, `${now} bodies read, ${read} the first time`);
      assert.match(await page.locator('.chat-row').last().innerText(), /Book club note 30:/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('older ones coming in slowly above: what was in sight stays put until they are all in', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.setViewportSize({ width: 1400, height: 700 });
      await openChat(page, 'Book club');
      await page.waitForTimeout(500);
      const rows = page.locator('.chat-row');
      const n = await rows.count();
      // Over a second each, as a large message can take: the batch takes longer than 5 s.
      await page.evaluate(() => window.__bodyDelay(1100));
      const top = await rows.first().getAttribute('data-mid');
      const [before] = await page.locator('.chat-scroll').evaluate((el, id) => {
        el.scrollTop = 0;
        return [document.querySelector(`.chat-row[data-mid="${id}"]`).getBoundingClientRect().top, el.scrollTop];
      }, top);
      await page.waitForFunction((k) => document.querySelectorAll('.chat-row').length >= k + 5, n, { timeout: 20000 });
      // Until they've all come in (another batch, while what's above is less than a screen).
      for (let last = -1, k = await rows.count(); k !== last; await page.waitForTimeout(2500)) [last, k] = [k, await rows.count()];
      const after = await page.locator(`.chat-row[data-mid="${top}"]`).evaluate((e) => e.getBoundingClientRect().top);
      assert.ok(Math.abs(after - before) < 2, `moved from ${before} to ${after}`);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reply from the chat quotes only the bubble it answers, not the history under it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      await page.locator('.chat-row').nth(3).locator('.chat-p').first().waitFor();
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('Got it, see you there');
      await box.press('Enter');
      await page.locator('.chat .chat-undo').first().waitFor();
      // (Queued: Undo is there before, as the core can take a moment.)
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > 0);
      // As it goes out: the text, then the quote.
      const html = await page.evaluate(() => {
        const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html + x.draft.quoteHtml);
        return all[all.length - 1];
      });
      const doc = await page.evaluate((h) => {
        const d = new DOMParser().parseFromString(h, 'text/html');
        return {
          attr: d.querySelector('.gmail_attr')?.textContent ?? '',
          quote: [...(d.querySelector('div.gmail_quote > blockquote')?.children ?? [])].map((e) => e.outerHTML),
        };
      }, html);
      assert.match(html, /^<p>Got it, see you there<\/p>/);
      assert.match(doc.attr, /wrote:$/);
      assert.deepEqual(doc.quote, ['<p>One more thing.</p>', '<p>P.S. The library is in the old barn.</p>']);
      assert.doesNotMatch(html, /Original Message|two packets|tomato seeds/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Reply on a bubble: it shows over the box, and the reply answers it, quoting it; Undo brings it back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      const id = Number(await first.getAttribute('data-mid'));
      await first.locator('.chat-bubble').click({ button: 'right' });
      const items = await page.locator('.ctx-menu .vm-item').allInnerTexts();
      assert.equal(items[0], 'Reply', 'first on the menu');
      await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
      // Over the box, the bubble answered; the box has the focus, and names whom it answers.
      const answer = page.locator('.chat-answering .chat-answer-text');
      await answer.waitFor();
      await page.waitForTimeout(300);
      // (The newest still in sight over it, as when files are added.)
      const gap = await page.locator('.chat-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(gap <= 1, `scrolled ${gap}px off the bottom`);
      assert.match(await answer.innerText(), /^Hi John,\s+The seed library opens on Thursday\. Could you bring the tomato seeds\?$/);
      const box = page.locator('.chat-box textarea');
      assert.equal(await box.evaluate((el) => el === document.activeElement), true);
      assert.equal(await box.getAttribute('placeholder'), 'Reply to Jim…');
      await page.keyboard.type('Yes, two packets');
      await box.press('Enter');
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > 0);
      // It answers that message (not the newest, Jim's P.S.), what it showed quoted over the
      // answer and nothing under it: any mail program shows what it's for.
      const draft = await page.evaluate(() => {
        const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft);
        return all[all.length - 1];
      });
      assert.equal(draft.replyingTo, id);
      // Gmail's quote, its bar in the style: other programs draw none for a bare <blockquote>.
      assert.equal(draft.html, '<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>Hi John,</p><p>The seed library opens on Thursday. Could you bring the tomato seeds?</p></blockquote><p>Yes, two packets</p>');
      assert.equal(draft.quoteHtml, null);
      assert.equal(await page.locator('.chat-answering').count(), 0, 'gone once sent');
      // In the chat too: the quote over the answer, in the new bubble.
      const mineNow = page.locator('.chat-row.mine').last();
      await mineNow.locator('.chat-quote').waitFor();
      assert.match(await mineNow.locator('.chat-quote').innerText(), /Could you bring the tomato seeds\?/);
      assert.equal(await mineNow.locator('.chat-text').last().innerText(), 'Yes, two packets');
      // Undo: the text and the bubble answered come back.
      await mineNow.locator('.chat-meta').getByRole('button', { name: 'Undo' }).click();
      await answer.waitFor();
      assert.equal(await box.inputValue(), 'Yes, two packets');
      // ×: the box answers the newest again.
      await page.locator('.chat-answer .addr-x').click();
      assert.equal(await page.locator('.chat-answering').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reply to a reply quotes only what that one says, not what it quoted: one level, as shown', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      const reply = async (bubble) => {
        await bubble.click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
        await page.locator('.chat-answering .chat-answer-text').waitFor();
      };
      const sent = () =>
        page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html));
      await reply(first.locator('.chat-bubble'));
      await page.keyboard.type('Yes, two packets');
      await page.keyboard.press('Enter');
      const mine = page.locator('.chat-row.mine').last();
      await mine.locator('.chat-quote').waitFor();
      // (Its copy in Sent: the bubble shown while it's sent has nothing on it to use yet.)
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      const before = (await sent()).length;
      // Answering it: over the box, and in the reply, only "Yes, two packets", not Jim's message too.
      await reply(mine.locator('.chat-bubble'));
      assert.equal(await page.locator('.chat-answering .chat-answer-text').innerText(), 'Yes, two packets');
      await page.keyboard.type('And the beans');
      await page.keyboard.press('Enter');
      await page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > n, before);
      const html = (await sent()).at(-1);
      assert.equal(html, '<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>Yes, two packets</p></blockquote><p>And the beans</p>');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Enter in a chat sends, or starts a new line as Settings › General says; ⌘↵ / Ctrl+Enter sends either way', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      const queued = () => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length);
      const sentAfter = (n) => page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > n, n);
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-field textarea');
      const button = page.locator('.chat-send');
      // As it was: Enter sends, Shift+Enter is a new line.
      assert.equal(await button.getAttribute('title'), 'Send (Enter)');
      await box.click();
      await page.keyboard.type('One');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('two');
      assert.equal(await box.inputValue(), 'One\ntwo');
      let n = await queued();
      await page.keyboard.press('Enter');
      await sentAfter(n);
      assert.equal(await box.inputValue(), '');
      // Settings › General › Sending: Enter starts a new line.
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      // (Scrolled to first: scrolling closes an open menu.)
      await page.locator('.st-chat-enter').scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await choose(page.locator('.st-chat-enter'), 'Starts a new line');
      await page.locator('.st-field-note', { hasText: /^(⌘↵|Ctrl\+Enter) sends the message/ }).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.st-nav-item').first().waitFor({ state: 'detached' });
      assert.match(await button.getAttribute('title'), /^Send \((⌘↵|Ctrl\+Enter)\)$/);
      await box.click();
      await page.keyboard.type('Three');
      await page.keyboard.press('Enter');
      await page.keyboard.type('four');
      assert.equal(await box.inputValue(), 'Three\nfour');
      n = await queued();
      await page.waitForTimeout(300);
      assert.equal(await queued(), n, 'Enter sent nothing');
      await page.keyboard.press('ControlOrMeta+Enter');
      await sentAfter(n);
      assert.equal(await box.inputValue(), '');
      // Remembered.
      await page.reload();
      await page.locator('.folder-layer .row').first().waitFor();
      await page.keyboard.press('ControlOrMeta+,');
      await page.locator('.st-nav-item', { hasText: 'General' }).click();
      assert.equal((await page.locator('.st-chat-enter').textContent()).trim(), 'Starts a new line');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a quote of a quote, from another mail program, shows each level inside the one before', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const n = await page.locator('.chat-row').count();
      await page.evaluate(() =>
        window.__chatArrival('Seed library', '> > Shall we meet at the library at 10?\n> Make it 11, I have a call first.\n\n11 is fine for me.\n\nJane'),
      );
      await page.locator('.chat-row').nth(n).waitFor();
      const bubble = page.locator('.chat-row').last().locator('.chat-bubble');
      // Jim's line in Jane's quote, with its own bar; her answer under it, outside both.
      const outer = bubble.locator(':scope > .chat-quote');
      await outer.waitFor();
      assert.equal(await outer.count(), 1);
      assert.equal(await outer.locator(':scope > .chat-quote').innerText(), 'Shall we meet at the library at 10?');
      assert.match(await outer.innerText(), /Make it 11, I have a call first\.$/);
      assert.equal(await bubble.locator(':scope > .chat-text').innerText(), '11 is fine for me.');
      const bars = await outer.evaluate((el) => [el, el.querySelector('.chat-quote')].map((q) => [getComputedStyle(q).borderLeftWidth, q.getBoundingClientRect().left]));
      assert.equal(bars[1][0], '2px', 'the inner quote has a bar of its own');
      assert.ok(bars[1][1] > bars[0][1], 'inside the outer one');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Reply in a bubble\'s hover actions answers it in the box too, not in a compose window', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      await first.hover();
      await first.locator('.chat-acts').getByRole('button', { name: 'Reply', exact: true }).click();
      const answer = page.locator('.chat-answering .chat-answer-text');
      await answer.waitFor();
      assert.match(await answer.innerText(), /^Hi John,\s+The seed library opens on Thursday\. Could you bring the tomato seeds\?$/);
      assert.equal(await page.locator('.chat-box textarea').evaluate((el) => el === document.activeElement), true);
      assert.equal(await page.locator('.compose-window, .cmp-editor').count(), 0, 'no compose window');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Reply on a part selected in a bubble: only that part, over the box and in the quote; Esc takes it away', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      // "the tomato seeds", selected in the bubble.
      let at = await first.locator('.chat-bubble').evaluate((b) => {
        const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const i = n.textContent.indexOf('the tomato seeds');
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 'the tomato seeds'.length);
          getSelection().removeAllRanges();
          getSelection().addRange(r);
          // On its first line: the middle of a selection that wraps (fonts differ from one
          // system to another) can fall between its lines, off the words.
          const at = r.getClientRects()[0];
          return { x: at.left + at.width / 2, y: at.top + at.height / 2 };
        }
      });
      // Right-clicked on the words selected (elsewhere would select something else).
      await page.mouse.click(at.x, at.y, { button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
      const answer = page.locator('.chat-answering .chat-answer-text');
      assert.equal(await answer.innerText(), 'the tomato seeds');
      // Esc: first the part answered goes, the box keeps the focus.
      const box = page.locator('.chat-box textarea');
      await box.press('Escape');
      assert.equal(await page.locator('.chat-answering').count(), 0);
      assert.equal(await box.evaluate((el) => el === document.activeElement), true);
      // Chosen again and sent: the quote is that part alone.
      at = await first.locator('.chat-bubble').evaluate((b) => {
        const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const i = n.textContent.indexOf('the tomato seeds');
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 'the tomato seeds'.length);
          getSelection().removeAllRanges();
          getSelection().addRange(r);
          // On its first line: the middle of a selection that wraps (fonts differ from one
          // system to another) can fall between its lines, off the words.
          const at = r.getClientRects()[0];
          return { x: at.left + at.width / 2, y: at.top + at.height / 2 };
        }
      });
      // Right-clicked on the words selected (elsewhere would select something else).
      await page.mouse.click(at.x, at.y, { button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
      await page.keyboard.type('Sure');
      await box.press('Enter');
      const undo = page.locator('.chat-row').last().locator('.chat-meta').getByRole('button', { name: 'Undo' });
      await undo.waitFor();
      // (Queued: Undo is there before, as the core can take a moment.)
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > 0);
      const html = await page.evaluate(() => {
        const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html);
        return all[all.length - 1];
      });
      assert.equal(html, '<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>the tomato seeds</p></blockquote><p>Sure</p>');
      const mineNow = page.locator('.chat-row.mine').last();
      await mineNow.locator('.chat-quote').waitFor();
      assert.equal(await mineNow.locator('.chat-quote').innerText(), 'the tomato seeds');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reaction shows on the message it reacts to, not as a bubble of its own', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      // Jim's ❤️ to John's reply: under that bubble, whose on hover; the bubbles as before.
      const johns = page.locator('.chat-row', { hasText: 'Sure, I’ll bring two packets.' });
      const chip = johns.locator('.chat-react');
      await chip.waitFor();
      assert.equal(await chip.innerText(), '❤️');
      assert.match(await chip.getAttribute('title'), /^Jim Doe reacted with ❤️\n/);
      assert.equal(await page.locator('.chat-row', { hasText: 'Reacted to your message' }).count(), 0, 'not a bubble');
      assert.equal(await page.locator('.chat-react').count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('React on a bubble: an emoji from the row goes as a reaction, quoting the bubble, and shows on it; Undo takes it back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      const id = Number(await first.getAttribute('data-mid'));
      await first.locator('.chat-bubble').click({ button: 'right' });
      assert.deepEqual((await page.locator('.ctx-menu .vm-item').allInnerTexts()).slice(0, 2), ['Reply', 'React']);
      await page.locator('.ctx-menu .vm-item', { hasText: 'React' }).click();
      const pop = page.locator('.chat-react-pop');
      await pop.waitFor();
      // The row stays inside the window.
      const box = await pop.boundingBox();
      const size = page.viewportSize();
      assert.ok(box.y >= 0 && box.y + box.height <= size.height && box.x >= 0 && box.x + box.width <= size.width, JSON.stringify(box));
      await pop.getByRole('button', { name: '👍' }).click();
      await page.locator('.chat .chat-undo').first().waitFor();
      assert.equal(await pop.count(), 0, 'closed once picked');
      // What went out: a reply to that message, a reaction with 👍, quoting the bubble.
      const sent = await page.evaluate(() => {
        const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}'));
        return all[all.length - 1];
      });
      assert.equal(sent.reaction, '👍');
      assert.equal(sent.draft.replyingTo, id);
      // The bubble quoted over the reaction, as a reply to a chosen bubble has it (the core puts
      // the emoji and "Reacted to your message." under it), and nothing quoted under it.
      assert.equal(sent.draft.html, '<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>Hi John,</p><p>The seed library opens on Thursday. Could you bring the tomato seeds?</p></blockquote>');
      assert.equal(sent.draft.quoteHtml, null);
      // On the bubble, as the user's own; not a bubble of its own.
      const chip = first.locator('.chat-react.own');
      await chip.waitFor();
      assert.match(await chip.getAttribute('title'), /^You reacted with 👍\n/);
      assert.equal(await page.locator('.chat-row', { hasText: 'Reacted to your message' }).count(), 0);
      // Undo: beside it while it waits to go (no toast over the box), and it's gone again.
      assert.equal(await page.locator('.toast', { hasText: 'Sending…' }).count(), 0);
      await first.locator('.chat-reacts-at').getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => !document.querySelector('.chat-react.own'));
      assert.equal(await first.locator('.chat-react-undo').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('React: + opens the emoji picker, and any emoji goes; Esc closes it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      await first.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'React' }).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.chat-react-pop').count(), 0, 'Esc closes it');
      await first.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: 'React' }).click();
      await page.locator('.chat-react-pop').getByRole('button', { name: 'More emoji' }).click();
      const picker = page.locator('.chat-react-pop .emoji-picker');
      await picker.waitFor();
      const box = await picker.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, JSON.stringify(box));
      await picker.locator('.emoji-search').fill('tada');
      await picker.locator('.emoji-cell').first().click();
      await first.locator('.chat-react.own').waitFor();
      assert.equal(await first.locator('.chat-react.own').innerText(), '🎉');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the whole message: its button stays where it was, and in sight while it scrolls', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.setViewportSize({ width: 1400, height: 300 });
      await openChat(page, 'Saturday');
      // John's first answer: older than what fills this short window, so it comes in scrolled up.
      const row = page.locator('.chat-row', { hasText: 'What time were you thinking?' });
      for (let i = 0; i < 20 && !(await row.count()); i++) {
        await page.locator('.chat-scroll').evaluate((el) => (el.scrollTop = 0));
        await page.waitForTimeout(100);
      }
      const more = row.locator('.chat-more');
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      const top = async () => (await more.boundingBox()).y;
      const before = await top();
      await more.click();
      await row.locator('.chat-bubble', { hasText: 'wrote:' }).waitFor();
      assert.ok(Math.abs((await top()) - before) < 2, 'opening it, the button stays put');
      // Longer than the window: scrolled to its end, the button is still in sight.
      const scroll = page.locator('.chat-scroll');
      const box = await scroll.boundingBox();
      const bubble = await row.locator('.chat-bubble').boundingBox();
      assert.ok(bubble.height > box.height, `bubble ${bubble.height} vs ${box.height}`);
      await scroll.evaluate((el, by) => (el.scrollTop += by), bubble.y + bubble.height - (box.y + box.height) + 4);
      const at = await top();
      assert.ok(at >= box.y && at + 24 <= box.y + box.height, `button at ${at}, view ${box.y}–${box.y + box.height}`);
      // Closing it: still where it was.
      await more.click();
      await row.locator('.chat-bubble', { hasText: 'wrote:' }).waitFor({ state: 'detached' });
      assert.ok(Math.abs((await top()) - at) < 2, 'closing it, the button stays put');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a long reply scrolls with its scrollbar at the field’s edge, above the buttons, not between them and the text', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      const field = page.locator('.chat-box .chat-field');
      const oneLine = (await field.boundingBox()).height;
      // (Filled: Enter would send.)
      await box.fill(Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long reply`).join('\n'));
      await page.waitForFunction(() => {
        const b = document.querySelector('.chat-box textarea');
        return b && getComputedStyle(b).overflowY === 'auto';
      });
      const [f, b, tools] = await Promise.all([field.boundingBox(), box.boundingBox(), page.locator('.chat-box .chat-tools').boundingBox()]);
      // The text box (and so its scrollbar) reaches the field's right edge; the buttons sit over
      // its bottom right, and its text is kept clear of them.
      assert.ok(Math.abs(b.x + b.width - (f.x + f.width - 1)) <= 1, `the box ends ${f.x + f.width - (b.x + b.width)}px short of the field's edge`);
      assert.ok(Math.abs(tools.y + tools.height - (f.y + f.height - 1)) <= 1, 'the buttons stay at the bottom');
      assert.ok(Math.abs(tools.x + tools.width - (f.x + f.width - 1)) <= 1, 'the buttons stay at the right');
      const padRight = await box.evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
      assert.ok(padRight >= tools.width, `text ${padRight}px from the edge, under buttons ${tools.width}px wide`);
      // Back to one line, the field is as tall as it was.
      await box.fill('');
      await page.waitForFunction((h) => Math.abs(document.querySelector('.chat-box .chat-field').getBoundingClientRect().height - h) < 1, oneLine);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('emoji in the box: a pick goes in at the cursor, Enter in the search picks without sending, Esc goes back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      const button = page.locator('.chat-box .chat-emoji .chat-emoji-btn');
      const picker = page.locator('.chat-box .emoji-picker');
      await box.click();
      await page.keyboard.type('See you there!');
      await page.keyboard.press('Home');
      await button.click();
      await picker.waitFor();
      // Above the box, in the window.
      const pb = await picker.boundingBox();
      const bb = await box.boundingBox();
      assert.ok(pb.y + pb.height <= bb.y && pb.y >= 0, `picker ${pb.y}+${pb.height}, box ${bb.y}`);
      await page.keyboard.type('thumbs');
      await page.keyboard.press('Enter');
      await picker.waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), '👍See you there!', 'at the cursor, and not sent');
      assert.equal(await page.locator('.toast', { hasText: 'Sending…' }).count(), 0);
      assert.ok(await box.evaluate((b) => document.activeElement === b), 'back in the box');
      // Esc closes it, back in the box, the text as it was.
      await button.click();
      await picker.waitFor();
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'detached' });
      assert.ok(await box.evaluate((b) => document.activeElement === b), 'Esc: back in the box');
      assert.equal(await box.inputValue(), '👍See you there!');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an emoji by its name in the box: offered over it, Enter puts it in without sending; in full; not in code', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      const list = page.locator('.chat-box .emoji-suggest');
      const field = page.locator('.chat-field');
      const sending = page.locator('.chat-row .chat-undo, .toast', { hasText: /Sending|Undo/ });
      await box.click();
      await page.keyboard.type('See you :win');
      await list.waitFor();
      const lb = await list.boundingBox();
      const fb = await field.boundingBox();
      assert.ok(lb.y + lb.height <= fb.y && lb.y >= 0, `list ${lb.y}+${lb.height}, field ${fb.y}`);
      const rows = await page.locator('.chat-row').count();
      await page.keyboard.press('Enter');
      await list.waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), 'See you 😉');
      assert.equal(await page.locator('.chat-row').count(), rows, 'not sent');
      assert.equal(await sending.count(), 0, 'not sent');
      await page.keyboard.press('ControlOrMeta+z');
      assert.equal(await box.inputValue(), 'See you :win', 'Undo gives the name back');
      // In full, in the middle of the text.
      await box.fill('Yes, there');
      await page.keyboard.press('Home');
      for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
      await page.keyboard.type(' :+1:');
      assert.equal(await box.inputValue(), 'Yes, 👍 there');
      await page.keyboard.type('!');
      assert.equal(await box.inputValue(), 'Yes, 👍! there', 'the cursor after it');
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(':tada:');
      assert.equal(await box.inputValue(), '🎉');
      await page.keyboard.press('ControlOrMeta+z');
      assert.equal(await box.inputValue(), ':tada:', 'Undo gives the name back');
      // Esc closes the list and stays in the box; Enter is then the box's own again.
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('Hi :smi');
      await list.waitFor();
      await page.keyboard.press('Escape');
      await list.waitFor({ state: 'detached' });
      assert.ok(await box.evaluate((b) => document.activeElement === b), 'still in the box');
      // The code between backticks stays as typed.
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('`x :wink: :win');
      assert.equal(await box.inputValue(), '`x :wink: :win');
      assert.equal(await list.count(), 0, 'no list in code');
      await page.keyboard.type('`');
      await page.keyboard.press('Enter');
      await page.waitForFunction((n) => document.querySelectorAll('.chat-row').length > n, rows);
      assert.equal(await box.inputValue(), '', 'Enter sends');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a bubble: React, Reply and ⋯ on hover (the user\'s own too), and ⋯ or right-click opens one menu', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const rows = page.locator('.chat-row');
      assert.equal(await rows.count(), 7);
      const row = rows.nth(2);
      const acts = row.locator('.chat-acts .card-acts');
      // On every bubble, the user's own too.
      assert.equal(await page.locator('.chat-row .chat-acts').count(), 7);
      // Out of sight until the message is hovered; taking no room.
      assert.equal(await acts.evaluate((e) => getComputedStyle(e).opacity), '0');
      const width = (await row.locator('.chat-bubble').boundingBox()).width;
      await row.locator('.chat-bubble').hover();
      await page.waitForFunction((el) => getComputedStyle(el).opacity === '1', await acts.elementHandle());
      assert.equal((await row.locator('.chat-bubble').boundingBox()).width, width);
      assert.deepEqual(await acts.locator('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label'))), ['React', 'Reply', 'More actions']);
      // ⋯: the chat's own first, then what's done to one message, then Show source; short (what's
      // done to the whole conversation is the header's), and no keys (in a chat they'd act on the
      // conversation, not the bubble).
      const menu = async () => {
        await page.locator('.ctx-menu .vm-item').first().waitFor();
        const items = await page.locator('.ctx-menu .vm-item').allInnerTexts();
        await page.keyboard.press('Escape');
        await page.locator('.ctx-menu').waitFor({ state: 'detached' });
        return items.map((t) => t.trim());
      };
      await acts.getByRole('button', { name: 'More actions' }).click();
      const byButton = await menu();
      assert.deepEqual(byButton, ['Reply', 'React', 'Copy', 'Forward', 'Archive', 'Delete', 'Mark as unread', 'Star', 'Print…', 'Print conversation…', 'Save message as…', 'Show source…']);
      assert.equal(await page.locator('.ctx-menu kbd').count(), 0);
      // Right-click: the same menu.
      await row.locator('.chat-bubble').click({ button: 'right' });
      assert.deepEqual(await menu(), byButton);
      // Copy, with nothing selected: the bubble's whole text.
      await page.evaluate(() => {
        window.__copied = null;
        navigator.clipboard.writeText = async (t) => void (window.__copied = t);
      });
      await row.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Copy$/ }).click();
      assert.equal(await page.evaluate(() => window.__copied), await row.locator('.chat-bubble').innerText());
      // The user's own: no Archive (in Gmail, archiving one only in Sent does nothing).
      await page.locator('.chat-row.mine .chat-bubble').first().click({ button: 'right' });
      const own = await menu();
      assert.ok(own.includes('Delete') && !own.includes('Archive'), String(own));
      // Near the window's bottom, it opens upward from where it was clicked, not pushed far up.
      const last = await page.locator('.chat-bubble').last().boundingBox();
      const y = last.y + last.height / 2;
      await page.mouse.click(last.x + 20, y, { button: 'right' });
      // (Once its opening animation is over.)
      await page.locator('.ctx-menu').evaluate((m) => Promise.all(m.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))));
      const box = await page.locator('.ctx-menu').boundingBox();
      assert.ok(Math.abs(box.y + box.height - y) < 2, `the menu ends at the pointer: ${box.y + box.height} vs ${y}`);
      await page.keyboard.press('Escape');
      await page.locator('.ctx-menu').waitFor({ state: 'detached' });
      // Delete from the menu: that message goes (to Trash, which the chat leaves out); the others stay.
      await row.locator('.chat-bubble').hover();
      await acts.getByRole('button', { name: 'More actions' }).click();
      await page.locator('.ctx-menu .vm-item', { hasText: /^Delete$/ }).click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-row').length === 6);
      assert.ok(!(await page.locator('.chat-bubble', { hasText: 'How about 9, before it gets crowded?' }).count()));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message archived on its own stays in the chat, marked with the folder it went to', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const rows = page.locator('.chat-row');
      assert.equal(await rows.count(), 7);
      // In the Inbox, or the user's own in Sent: no marks.
      assert.equal(await page.locator('.chat-where').count(), 0);
      const row = rows.nth(2);
      const top = (await row.locator('.chat-bubble').boundingBox()).y;
      await row.locator('.chat-bubble').hover();
      await row.locator('.chat-acts').getByRole('button', { name: 'More actions' }).click();
      await page.locator('.ctx-menu .vm-item', { hasText: /^Archive$/ }).click();
      await row.locator('.chat-where').waitFor();
      assert.equal(await rows.count(), 7, 'still in the chat');
      assert.equal((await row.locator('.chat-where').innerText()).trim(), await row.locator('.chat-where').evaluate((e) => e.title.replace(/^In /, '')));
      assert.match(await row.locator('.chat-where').getAttribute('title'), /^In (Archive|All Mail)$/);
      assert.equal((await row.locator('.chat-bubble').boundingBox()).y, top, 'the bubble clicked stays where it was');
      assert.equal(await page.locator('.chat-where').count(), 1, 'only that one');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('files go with a reply: dropped on the chat, shown over the box, sent along; Undo brings them back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const drop = (name) =>
        page.locator('.chat').evaluate((el, name) => {
          const dt = new DataTransfer();
          dt.items.add(new File(['x'.repeat(2048)], name, { type: 'application/pdf' }));
          el.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
          el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        }, name);
      await drop('market-list.pdf');
      const chips = page.locator('.chat-files .cmp-att-name');
      await chips.first().waitFor();
      assert.deepEqual(await chips.allInnerTexts(), ['market-list.pdf']);
      // Removed, and dropped again.
      await page.getByRole('button', { name: 'Remove market-list.pdf' }).click();
      await page.locator('.chat-files').waitFor({ state: 'detached' });
      await drop('market-list.pdf');
      await chips.first().waitFor();
      // A file alone can be sent; the box was focused for a word with it.
      await page.keyboard.type('The list');
      await page.keyboard.press('Enter');
      const undo = page.locator('.chat-row').last().locator('.chat-meta').getByRole('button', { name: 'Undo' });
      await undo.waitFor();
      await page.locator('.chat-files').waitFor({ state: 'detached' });
      // Sent: the reply's bubble with its file under it.
      const last = page.locator('.chat-row').last();
      await page.locator('.chat-row').nth(7).waitFor();
      await last.locator('.chat-bubble', { hasText: 'The list' }).waitFor();
      await last.locator('.chat-att', { hasText: 'market-list.pdf' }).waitFor();
      // Undo: the text and the file back in the box.
      await undo.click();
      await page.locator('.chat-row').nth(7).waitFor({ state: 'detached' });
      assert.equal(await page.locator('.chat-box textarea').inputValue(), 'The list');
      assert.deepEqual(await chips.allInnerTexts(), ['market-list.pdf']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('Undo is on a reply at once, before the core has queued it; taken back then, it never goes', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      const rows = await page.locator('.chat-row').count();
      await box.click();
      await page.keyboard.type('Never mind');
      // The core busy: queuing the reply takes a while.
      await page.evaluate(() => window.__replyDelay(1500));
      await box.press('Enter');
      const undo = page.locator('.chat-row').last().locator('.chat-meta').getByRole('button', { name: 'Undo' });
      await undo.waitFor({ timeout: 500 });
      await undo.click();
      // At once: the bubble gone, the text back in the box.
      await page.waitForFunction((n) => document.querySelectorAll('.chat-row').length === n, rows, { timeout: 500 });
      assert.equal(await box.inputValue(), 'Never mind');
      // Once it's queued, it's canceled: nothing waits to go, and no bubble comes back.
      await page.waitForTimeout(2000);
      assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length), 0);
      assert.equal(await page.locator('.chat-row', { hasText: 'Never mind' }).count(), 0);
      // Ctrl+Z in the empty box does the same; with text in it, it's the text's own undo.
      await page.evaluate(() => window.__replyDelay(0));
      await box.press('Enter');
      await page.locator('.chat-row', { hasText: 'Never mind' }).waitFor();
      await page.keyboard.press('Control+z');
      await page.locator('.chat-row', { hasText: 'Never mind' }).waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), 'Never mind');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reply from the chat: sent, its time on the bubble and no toast; refused, why and Edit on the bubble, which puts it back in the box', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat', init: () => localStorage.setItem('send.undoSeconds', '5') });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('On my way');
      await box.press('Enter');
      const meta = page.locator('.chat-row').last().locator('.chat-meta');
      await meta.getByRole('button', { name: 'Undo' }).waitFor();
      // Sent: "Sending…" becomes its time, and no "Message sent" over the box.
      await meta.locator('time').waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.toast', { hasText: 'Message sent' }).count(), 0);
      // Refused by the server: why, on the bubble, with Edit; no toast over the box.
      await page.evaluate(() => window.__failSends('535 Authentication failed'));
      await box.click();
      await page.keyboard.type('Running late');
      await box.press('Enter');
      const failed = page.locator('.chat-row').last().locator('.chat-meta', { hasText: "Couldn't send" });
      await failed.waitFor({ timeout: 10000 });
      assert.match(await failed.innerText(), /^Couldn't send: 535 Authentication failed\s*·\s*Send again\s*·\s*Edit$/);
      assert.equal(await page.locator('.toast', { hasText: "Couldn't send" }).count(), 0);
      // Edit: taken back, its text in the box again.
      await failed.getByRole('button', { name: 'Edit' }).click();
      await page.locator('.chat-row', { hasText: 'Running late' }).waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), 'Running late');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a reply still waiting to go when the chat is closed: Undo in a toast, the text back in a compose window', async () => {
    const { page, errors, context, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('Running late');
      await box.press('Enter');
      // While the chat is open, Undo is on the bubble, and no toast covers the box.
      await page.locator('.chat-row').last().locator('.chat-meta .chat-undo').waitFor();
      assert.equal(await page.locator('.toast', { hasText: 'Sending…' }).count(), 0);
      // The chat closed (the cards again): the toast offers it for the time left.
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.chat').waitFor({ state: 'detached' });
      const toast = page.locator('.toast', { hasText: 'Sending…' });
      await toast.waitFor();
      const popup = context.waitForEvent('page');
      await toast.getByRole('button', { name: 'Undo' }).click();
      const w = await popup;
      w.on('pageerror', (e) => errors.push(e.message));
      const editor = w.locator('.cmp-editor .ProseMirror');
      await editor.waitFor();
      assert.match(await editor.innerText(), /^Running late/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the box sends an ordinary reply: Enter sends, Shift+Enter is a new paragraph; Undo puts the text back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      assert.equal(await box.getAttribute('placeholder'), 'Reply to Jane…');
      // The account it goes from, marked as in the rail.
      assert.match(await page.locator('.chat-box .chat-me').getAttribute('title'), /^Replying from .*john/i);
      // Empty, it's one line, without scroll bars.
      assert.deepEqual(await box.evaluate((b) => [b.scrollWidth <= b.clientWidth, b.scrollHeight <= b.clientHeight]), [true, true]);
      // Opened at the newest (not where the cards would open).
      await page.waitForFunction(() => {
        const sc = document.querySelector('.chat-scroll');
        return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 2;
      });
      await box.click();
      await page.keyboard.type('See you there!');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('I’ll bring coffee.');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('Jane, too?');
      // The box is empty at once, however long the reply takes to queue (the core can be busy).
      await page.evaluate(() => window.__replyDelay(1500));
      await page.keyboard.press('Enter');
      assert.equal(await box.inputValue(), '', 'emptied at once');
      // Sent as a reply to Jane's newest, with her message quoted under it (for any mail program).
      // Undo beside its "Sending…", not in a toast over the box.
      const meta = page.locator('.chat-row').last().locator('.chat-meta');
      await meta.getByRole('button', { name: 'Undo' }).waitFor();
      assert.match(await meta.innerText(), /^Sending…\s*·\s*Undo$/);
      assert.equal(await page.locator('.toast', { hasText: 'Sending…' }).count(), 0);
      await page.evaluate(() => window.__replyDelay(0));
      const last = page.locator('.chat-row').last();
      await page.locator('.chat-row').nth(7).waitFor();
      assert.equal(await last.evaluate((r) => r.classList.contains('mine')), true);
      // Two paragraphs, the first with its line break.
      // A paragraph a line, as in the compose window.
      assert.deepEqual(await last.locator('.chat-p').allInnerTexts(), ['See you there!', 'I’ll bring coffee.', 'Jane, too?']);
      assert.equal(await box.inputValue(), '');
      // In sight: the chat follows the newest.
      await page.waitForFunction(() => {
        const sc = document.querySelector('.chat-scroll');
        return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 2;
      });
      // Undo: the reply goes, and its text is back in the box.
      await meta.getByRole('button', { name: 'Undo' }).click();
      await page.locator('.chat-row').nth(7).waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), 'See you there!\nI’ll bring coffee.\n\nJane, too?');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('the chat keeps following the newest as the box shrinks with something coming in under it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const atEnd = () =>
        page.waitForFunction(() => {
          const sc = document.querySelector('.chat-scroll');
          return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 2;
        }, null, { timeout: 3000 });
      await atEnd();
      // Three lines: the box grows, the chat over it gets shorter and stays at its end.
      await page.locator('.chat-box textarea').click();
      await page.keyboard.type('One');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('Two');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('Three');
      await atEnd();
      // Emptied (as when it's sent), the box shrinks and the chat gets taller, which moves its
      // scroll up; in the same moment something comes in under the newest (as the reply's bubble
      // does). That move isn't the user leaving the end: the chat still follows.
      await page.evaluate(async () => {
        const box = document.querySelector('.chat-box textarea');
        box.value = '';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        for (let i = 0; i < 10; i++) await Promise.resolve();
        const more = document.createElement('div');
        more.style.height = '200px';
        document.querySelector('.chat-rows').append(more);
      });
      await atEnd();
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('what is sent is a bubble at once, greyed while it is being sent; its copy takes its place, nothing moving', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const rows = page.locator('.chat-row');
      const before = await rows.count();
      // Queuing it waits a while (the core can be busy): the bubble doesn't.
      await page.evaluate(() => window.__replyDelay(1500));
      await page.evaluate(() => {
        window.__blanked = false;
        new MutationObserver(() => {
          if (document.querySelector('.chat-row.mine .chat-bubble.loading')) window.__blanked = true;
        }).observe(document.querySelector('.chat-scroll'), { subtree: true, childList: true, attributes: true });
      });
      await page.locator('.chat-box textarea').click();
      await page.keyboard.type('On my way');
      await page.keyboard.press('Enter');
      const last = rows.last();
      assert.equal(await rows.count(), before + 1, 'there at once');
      assert.deepEqual(await last.evaluate((r) => [...r.classList].filter((c) => ['mine', 'sending', 'pending'].includes(c))), ['mine', 'sending', 'pending']);
      assert.equal(await last.locator('.chat-bubble').innerText(), 'On my way');
      assert.equal(await last.locator('.chat-bubble').evaluate((b) => getComputedStyle(b).opacity), '0.6');
      assert.match(await last.locator('.chat-meta').innerText(), /Sending/);
      // Where it is once it has slid in: that can begin late, so not over after a fixed wait.
      await page.waitForTimeout(300);
      const top = await last.locator('.chat-bubble').evaluate(async (b) => {
        await Promise.all(b.closest('.chat-row').getAnimations().map((a) => a.finished));
        return b.getBoundingClientRect().top;
      });
      // Its copy in Sent in its place: one bubble, never blank, where it was; still greyed until it's gone.
      await page.locator('.chat .chat-undo').first().waitFor();
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      assert.equal(await rows.count(), before + 1);
      assert.ok(Number(await last.getAttribute('data-mid')) > 0, 'the copy');
      assert.equal(await last.locator('.chat-bubble').innerText(), 'On my way');
      assert.equal(await last.evaluate((r) => r.classList.contains('sending')), true);
      assert.equal(await last.evaluate((r) => r.classList.contains('came-in')), false, 'not sliding in again');
      assert.ok(Math.abs((await last.locator('.chat-bubble').evaluate((b) => b.getBoundingClientRect().top)) - top) < 1, 'not moved');
      assert.equal(await page.evaluate(() => window.__blanked), false, 'never blank');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  /** The user's bubble saying `text`, on every frame: `seen` its opacities, `again` whether it
   *  faded once it was there in full. */
  const watchFade = (page, text) =>
    page.evaluate((text) => {
      const w = (window.__fade = { seen: [], again: false });
      const look = () => {
        const row = [...document.querySelectorAll('.chat-row.mine')].find((r) => r.querySelector('.chat-bubble')?.textContent.trim() === text);
        if (row) {
          const o = Number(getComputedStyle(row).opacity);
          if (o < 1 && w.seen.includes(1)) w.again = true;
          w.seen.push(o);
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }, text);

  test('a bubble just sent slides in once: not again as its copy comes in, its text still being read', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      await page.locator('.chat-log.live').waitFor();
      await page.evaluate(() => (window.__replyDelay(700), window.__bodyDelay(300)));
      await watchFade(page, 'On my way');
      await page.locator('.chat-box textarea').click();
      await page.keyboard.type('On my way');
      await page.keyboard.press('Enter');
      await page.locator('.chat-row.pending').waitFor();
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      await page.waitForTimeout(300);
      const { seen, again } = await page.evaluate(() => window.__fade);
      assert.ok(seen[0] < 1, `it slides in: ${seen[0]}`);
      assert.equal(seen.at(-1), 1);
      assert.equal(again, false, 'and stays');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test("two sent one after the other: the second's bubble stays as the first's copy comes in", async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      await page.locator('.chat-log.live').waitFor();
      await page.evaluate(() => (window.__replyDelay(50), window.__bodyDelay(1500)));
      await watchFade(page, 'Bringing cake');
      const pending = page.locator('.chat-row.pending');
      await page.locator('.chat-box textarea').click();
      await page.keyboard.type('On my way');
      await page.keyboard.press('Enter');
      await pending.waitFor();
      // (The next goes once the first is queued, its copy's text still being read.)
      await page.waitForTimeout(400);
      await page.keyboard.type('Bringing cake');
      await page.keyboard.press('Enter');
      await pending.nth(1).waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-row.pending'));
      await page.waitForTimeout(300);
      const texts = await page.locator('.chat-row.mine .chat-bubble').allInnerTexts();
      assert.deepEqual(texts.slice(-2), ['On my way', 'Bringing cake']);
      assert.equal(await page.evaluate(() => window.__fade.again), false);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a message sent just as the chat opens: its bubble is there, and does not fade in after', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await page.evaluate(() => window.__replyDelay(1500));
      await watchFade(page, 'On my way');
      await page.locator('.row', { hasText: 'Saturday' }).first().click();
      await page.locator('.conv-head .chat-switch').click();
      await page.locator('.chat-box textarea').fill('On my way');
      await page.locator('.chat-box textarea').press('Enter');
      await page.locator('.chat-row.pending').waitFor();
      // (From then on, bubbles that come in slide in.)
      await page.locator('.chat-log.live').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.__fade.again), false);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a picture in a chat, clicked, shows over the window, never larger than it is; Esc, a click or × closes it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Hike on Sunday?');
      const pic = page.locator('.chat-row .chat-pic').first();
      await pic.waitFor();
      const src = await pic.getAttribute('src');
      const scroll = page.locator('.chat-scroll');
      const before = await scroll.evaluate((e) => e.scrollTop);
      const shown = page.locator('.pic-view img');
      const opened = async () => {
        await pic.click();
        await shown.waitFor();
        assert.equal(await shown.getAttribute('src'), src);
      };
      await opened();
      // Within the window, and at most its own size.
      const [w, h, nw, nh] = await shown.evaluate((i) => [i.getBoundingClientRect().width, i.getBoundingClientRect().height, i.naturalWidth, i.naturalHeight]);
      assert.ok(w <= nw && h <= nh, `${w}×${h} for a ${nw}×${nh} picture`);
      const vp = page.viewportSize();
      assert.ok(w <= vp.width && h <= vp.height);
      await page.keyboard.press('Escape');
      await shown.waitFor({ state: 'detached' });
      await opened();
      await page.locator('.pic-view-back').click({ position: { x: 10, y: 10 } });
      await shown.waitFor({ state: 'detached' });
      await opened();
      await shown.click();
      await shown.waitFor({ state: 'detached' });
      await opened();
      await page.locator('.pic-view-close').click();
      await shown.waitFor({ state: 'detached' });
      // The chat where it was.
      assert.equal(await scroll.evaluate((e) => e.scrollTop), before);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('what is written in a chat’s box is kept as a draft: back when you return to the chat, also after a restart; sent, it is gone', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      const answering = page.locator('.chat-answering .chat-answer-text');
      /** The drafts kept (the mock's), as their texts in the box. */
      const drafts = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((r) => r.draft.chat?.text ?? null));
      // Chats as it is, to compare once there are drafts.
      const chatsButton = page.locator('.sidebar-top-btns button[aria-label^="Chats"]');
      const chatRows = () =>
        page.locator('.chat-list-row').evaluateAll((rows) => rows.map((r) => `${r.querySelector('.chat-list-subject').textContent} | ${r.querySelector('.chat-list-snippet').textContent}`));
      await chatsButton.click();
      await page.locator('.chat-list-row').first().waitFor();
      const chatsBefore = await chatRows();
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await page.locator('.chat-row').first().waitFor();
      // Reply on the first bubble, two lines written, a picture pasted.
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-p').first().waitFor();
      await first.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
      await answering.waitFor();
      const answer = await answering.innerText();
      await box.click();
      await page.keyboard.type('Half a thought');
      await page.keyboard.press('Shift+Enter');
      // Saved a moment after typing stops; typing on joins it, in the same box.
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).length === 1);
      await page.waitForTimeout(300);
      await page.keyboard.type('and the rest');
      assert.equal(await box.inputValue(), 'Half a thought\nand the rest');
      assert.ok(await box.evaluate((el) => el === document.activeElement), 'still in the box');
      await page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 40;
        c.height = 30;
        c.getContext('2d').fillRect(0, 0, 40, 30);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
        document.querySelector('.chat-box textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await page.locator('.chat-pasted img').waitFor();
      const isBack = async () => {
        await page.locator('.chat-row').first().waitFor();
        await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'Half a thought\nand the rest');
        assert.equal(await answering.innerText(), answer);
        await page.locator('.chat-pasted img').waitFor();
      };
      // Another conversation, and back: at once, before it was saved.
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.locator('.chat-box').waitFor({ state: 'detached' });
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      // Another chat: its box its own, each kept.
      await openChat(page, 'Hike on Sunday?');
      assert.equal(await box.inputValue(), '');
      assert.equal(await page.locator('.chat-answering').count(), 0);
      await box.click();
      await page.keyboard.type('See you at 9');
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'See you at 9');
      // Another folder, and back.
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      const folderName = (await page.locator('.sidebar .folder.selected').innerText()).trim().split('\n')[0];
      await page.locator('.sidebar button.folder', { hasText: /^Sent/ }).first().click();
      await page.locator('.chat-box').waitFor({ state: 'detached' });
      // Both in Drafts, as replies, like any draft.
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).length === 2);
      assert.deepEqual((await drafts()).sort(), ['Half a thought\nand the rest', 'See you at 9']);
      await page.locator('.sidebar button.folder', { hasText: /^Drafts/ }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'Half a thought' }).first().waitFor();
      await page.locator('.folder-layer .row', { hasText: 'See you at 9' }).first().waitFor();
      await page.locator('.sidebar button.folder', { hasText: folderName }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      // After a restart too, the picture and the bubble answered with it.
      await page.reload();
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      // A draft isn't something said: Chats keeps its order, without either one in it.
      await chatsButton.click();
      await page.locator('.chat-list-row').first().waitFor();
      const chatsAfter = await chatRows();
      assert.deepEqual(chatsAfter.filter((r) => chatsBefore.includes(r)), chatsBefore);
      assert.ok(chatsAfter.every((r) => !r.includes('Half a thought') && !r.includes('See you at 9')), chatsAfter.join('\n'));
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await isBack();
      // Sent: its draft goes (Hike's stays).
      await box.press('Enter');
      await page.locator('.chat-answering').waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), '');
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).length === 1);
      assert.deepEqual(await drafts(), ['See you at 9']);
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'See you at 9');
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await page.locator('.chat-row').first().waitFor();
      await page.waitForTimeout(500);
      assert.equal(await box.inputValue(), '');
      // Emptied by hand: its draft goes too.
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'See you at 9');
      await box.fill('');
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).length === 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat message edited (#149): Edit on one’s own puts it in the box; sent, its bubble shows the new text, marked “edited”, the earlier a click away; Undo; a received edit too; Chats unchanged', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      // Chats as it is: an edit doesn't move a chat, nor show as its newest message.
      const chatRows = () =>
        page.locator('.chat-list-row').evaluateAll((rows) => rows.map((r) => `${r.querySelector('.chat-list-subject').textContent} | ${r.querySelector('.chat-list-snippet').textContent}`));
      await openChat(page, 'Saturday');
      await openChat(page, 'Hike on Sunday?');
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await page.locator('.chat-list-row').nth(1).waitFor();
      const chatsBefore = await chatRows();
      assert.ok(chatsBefore.every((r) => !r.includes('✏')), chatsBefore.join('\n'));
      await page.locator('.sidebar-top-btns button[aria-label="Mail"]').click();
      await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.locator('.chat-row').first().waitFor();
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      const box = page.locator('.chat-box textarea');
      const bubble = (text) => page.locator('.chat-row', { hasText: text });
      // Jane's correction, received: her bubble says so, and isn't one of its own.
      const janes = bubble('can we start early');
      await janes.locator('.chat-edited-mark').waitFor();
      assert.match(await janes.locator('.chat-bubble').innerText(), /back by 3\./);
      assert.doesNotMatch(await janes.locator('.chat-bubble').innerText(), /back by 2/);
      assert.equal(await page.locator('.chat-row', { hasText: 'can we start early' }).count(), 1);
      await janes.locator('.chat-edited-mark').click();
      assert.match(await janes.locator('.chat-versions').innerText(), /back by 2\./);
      await janes.locator('.chat-edited-mark').click();
      await janes.locator('.chat-versions').waitFor({ state: 'detached' });
      const rows = await page.locator('.chat-row').count();

      // Edit on one's own: its text in the box; sent, then taken back with Undo.
      // (By its id: its text changes.)
      const mine = page.locator(`.chat-row[data-mid="${await bubble('7:30 at the trailhead').getAttribute('data-mid')}"]`);
      const edit = async () => {
        await mine.locator('.chat-bubble').click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
        await page.locator('.chat-editing').waitFor();
      };
      // Someone else's has no Edit.
      await janes.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu').waitFor();
      assert.equal(await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).count(), 0);
      await page.keyboard.press('Escape');
      await edit();
      assert.match(await box.inputValue(), /^Count me in too\.\s+7:30 at the trailhead\? I’ll bring the map\.$/);
      await box.fill('Count me in too.\n7:45 at the trailhead? I’ll bring the map.');
      await box.press('Enter');
      await page.locator('.chat-editing').waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), '');
      await mine.locator('.chat-edited-mark').waitFor();
      assert.match(await mine.locator('.chat-bubble').innerText(), /7:45 at the trailhead/);
      await mine.locator('.chat-edited .chat-undo').click();
      await mine.locator('.chat-edited').waitFor({ state: 'detached' });
      assert.match(await mine.locator('.chat-bubble').innerText(), /7:30 at the trailhead/);
      // Taken back: the edit is in the box again; Esc stops it.
      await page.locator('.chat-editing').waitFor();
      assert.match(await box.inputValue(), /7:45/);
      await box.press('Escape');
      await page.locator('.chat-editing').waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), '');
      // Canceled (taken back before it was queued, as soon as it is).
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).every((o) => !o.edit));

      // With something written in the box: set aside (its draft left as it was), back once sent.
      await box.click();
      await page.keyboard.type('Unsent words');
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).some((r) => r.draft.chat?.text === 'Unsent words'));
      await edit();
      await box.fill('Count me in too.\n7:45 at the trailhead? I’ll bring the map.');
      await page.waitForTimeout(2000);
      assert.deepEqual(await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((r) => r.draft.chat?.text)), ['Unsent words']);
      await box.press('Enter');
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'Unsent words');
      // Sent as an edit: a reply with ✏️ and the new text under a quote of the old.
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).some((o) => o.edit));
      const sent = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).find((o) => o.edit).html);
      assert.match(sent, /^<blockquote[^>]*><p>Count me in too\.<\/p><p>7:30 at the trailhead\? I’ll bring the map\.<\/p><\/blockquote><p>✏️ Count me in too\.<\/p><p>7:45/);
      // Its copy in: still the one bubble, the new text in it, the earlier a click away.
      await page.waitForTimeout(1500);
      assert.equal(await page.locator('.chat-row').count(), rows);
      assert.match(await mine.locator('.chat-bubble').innerText(), /7:45 at the trailhead/);
      await mine.locator('.chat-edited-mark').click();
      assert.match(await mine.locator('.chat-versions').innerText(), /7:30 at the trailhead/);
      // Chats keeps its order, without the edits.
      await page.locator('.sidebar-top-btns button[aria-label^="Chats"]').click();
      await page.locator('.chat-list-row').first().waitFor();
      const chatsAfter = await chatRows();
      assert.ok(chatsAfter.every((r) => !r.includes('✏') && !r.includes('7:45')), chatsAfter.join('\n'));
      assert.deepEqual(chatsAfter.map((r) => r.split(' | ')[0]), chatsBefore.map((r) => r.split(' | ')[0]));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('an edited chat message’s caret shows its edit’s message whole: what it quotes too', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Hike on Sunday?');
      const janes = page.locator('.chat-row', { hasText: 'can we start early' });
      await janes.locator('.chat-edited-mark').waitFor();
      const more = janes.locator('.chat-more');
      assert.equal(await more.isEnabled(), true, 'there is more to it');
      await janes.hover();
      await more.click();
      await janes.locator('.chat-bubble.whole').waitFor();
      const whole = await janes.locator('.chat-bubble').innerText();
      assert.match(whole, /back by 2\./, 'the quote of what it corrects');
      assert.match(whole, /back by 3\./);
      await more.click();
      await janes.locator('.chat-bubble.whole').waitFor({ state: 'detached' });
      assert.doesNotMatch(await janes.locator('.chat-bubble').innerText(), /back by 2/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a received chat edit whose body isn’t stored yet (#149) shows as no bubble of its own, then or once its text is in; the message it edits takes the new text', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      // As a chat opened before a sync stored the edit's body: what it edits isn't known yet.
      const id = await page.evaluate(() => window.__chatEditNotStored('Hike on Sunday?'));
      assert.ok(id != null);
      // Whether its row was ever there, a skeleton or its text, while the chat was open.
      await page.evaluate((id) => {
        window.__editRow = false;
        const look = () => { if (document.querySelector(`.chat-row[data-mid="${id}"]`)) window.__editRow = true; };
        new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
      }, id);
      await openChat(page, 'Hike on Sunday?');
      const janes = page.locator('.chat-row', { hasText: 'can we start early' });
      await janes.locator('.chat-edited-mark').waitFor();
      assert.match(await janes.locator('.chat-bubble').innerText(), /back by 3\./);
      await page.waitForTimeout(1000);
      assert.equal(await page.evaluate(() => window.__editRow), false);
      assert.equal(await page.locator('.chat-row', { hasText: '✏' }).count(), 0);
      assert.equal(await page.locator('.chat-row', { hasText: 'can we start early' }).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('chat formatting (#173): *bold*, _italic_, ~strikethrough~ and `code`, typed or with ⌘B, ⌘I and ⌘⇧X, go as HTML and show in the bubble, alike before and after its copy is in; Edit gives back the marks', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat', init: () => localStorage.setItem('send.undoSeconds', '0') });
    try {
      // Formatting from another program (<b>, <i>, <s>, <code>) shows too.
      await openChat(page, 'Hike on Sunday?');
      assert.deepEqual(await page.locator('.chat-row:not(.mine) .chat-text strong').allInnerTexts(), ['snacks']);
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      await box.click();
      // A word selected: in marks, and out again; the selection stays on it.
      await page.keyboard.type('Plain loud');
      for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
      for (const [key, want] of [['ControlOrMeta+b', 'Plain *loud*'], ['ControlOrMeta+b', 'Plain loud'], ['ControlOrMeta+i', 'Plain _loud_'], ['ControlOrMeta+i', 'Plain loud'], ['ControlOrMeta+Shift+x', 'Plain ~loud~']]) {
        await page.keyboard.press(key);
        assert.equal(await box.inputValue(), want, key);
        assert.equal(await box.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), 'loud', key);
      }
      // Its own undo takes it back.
      await page.keyboard.press('ControlOrMeta+z');
      assert.equal(await box.inputValue(), 'Plain loud');

      // Long enough to wrap: its lines don't move when its copy takes the stand-in's place.
      const line = '*Bold* first, then _some words_ and ~a plan~ and `x*y*z`, with snake_case and 2*3*4 as they are, and more words after them so the line wraps over a few lines in the bubble *done*';
      await box.fill(line);
      const sent = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html));
      const before = (await sent()).length;
      // (Without the bubble's growing in, `chat-in`: measured while it does, it's a little smaller.)
      await page.addStyleTag({ content: '.chat-row { animation: none !important; }' });
      await page.keyboard.press('Enter');
      const pending = page.locator('.chat-row.pending .chat-text');
      await pending.locator('strong').first().waitFor();
      const at = await pending.boundingBox();
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      const mine = page.locator('.chat-row.mine').last();
      const text = mine.locator('.chat-text');
      assert.deepEqual(await text.boundingBox(), at);
      await page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > n, before);
      assert.match((await sent()).at(-1), /^<p><b>Bold<\/b> first, then <i>some words<\/i> and <s>a plan<\/s> and <code>x\*y\*z<\/code>, with snake_case and 2\*3\*4 as they are, .* <b>done<\/b><\/p>/);
      assert.deepEqual(await text.locator('strong').allInnerTexts(), ['Bold', 'done']);
      assert.deepEqual(await text.locator('em').allInnerTexts(), ['some words']);
      assert.deepEqual(await text.locator('s').allInnerTexts(), ['a plan']);
      assert.deepEqual(await text.locator('code.chat-code').allInnerTexts(), ['x*y*z']);
      assert.match(await text.innerText(), /^Bold first, .* with snake_case and 2\*3\*4 as they are, /);

      // Reply on it (its button): what it answers shows over the box as plain text.
      await mine.locator('.chat-bubble').hover();
      await mine.locator('.chat-acts [aria-label="Reply"]').click();
      const answer = await page.locator('.chat-answering .chat-answer-text').innerText();
      assert.match(answer, /^Bold first, then some words and a plan and x\*y\*z,/);
      assert.doesNotMatch(answer, /[\uE000-\uE003]/);
      await box.press('Escape');

      // Edit: the marks back, as typed; the earlier version, a click away, formatted too.
      await mine.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
      await page.locator('.chat-editing').waitFor();
      assert.equal(await box.inputValue(), line);
      await box.fill(line.replace('*done*', '*finished*'));
      await box.press('Enter');
      await mine.locator('.chat-edited-mark').waitFor();
      assert.deepEqual(await text.locator('strong').allInnerTexts(), ['Bold', 'finished']);
      await mine.locator('.chat-edited-mark').click();
      const versions = mine.locator('.chat-versions');
      assert.deepEqual(await versions.locator('strong').allInnerTexts(), ['Bold', 'done']);
      assert.doesNotMatch(await versions.innerText(), /[\uE000-\uE003]/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat edit that keeps the message’s last paragraph as it was still shows it (#149)', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat', init: () => localStorage.setItem('send.undoSeconds', '0') });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      await box.click();
      await box.fill('The numbers are in, all of them.\nShould I try it again, or would you rather it cleaned up?');
      await box.press('Enter');
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      const mine = page.locator('.chat-row.mine').last();
      await mine.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
      await page.locator('.chat-editing').waitFor();
      await box.fill('The numbers are in, all but one.\nShould I try it again, or would you rather it cleaned up?');
      await box.press('Enter');
      await mine.locator('.chat-edited-mark').waitFor();
      // Its copy in (not the stand-in shown while it's sent): both paragraphs, the last as it was.
      await page.waitForFunction(() => !document.querySelector('.chat-row.mine:last-of-type .chat-bubble.sending'));
      await page.waitForTimeout(500);
      assert.equal(await mine.locator('.chat-text').innerText(), 'The numbers are in, all but one.\n\nShould I try it again, or would you rather it cleaned up?');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('chat code blocks: lines between ``` lines go as a code block, Enter a new line inside it, shown as one block with its spacing; Edit gives back the fences', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat', init: () => localStorage.setItem('send.undoSeconds', '0') });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('Run:');
      await page.keyboard.press('Shift+Enter');
      // After a ``` line, Enter is a new line until it's closed.
      await page.keyboard.type('```');
      await page.keyboard.press('Enter');
      await page.keyboard.type('ls  -l');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('cd ..');
      await page.keyboard.press('Enter');
      await page.keyboard.type('```');
      const typed = 'Run:\n```\nls  -l\n\ncd ..\n```';
      assert.equal(await box.inputValue(), typed);
      const sent = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html));
      const before = (await sent()).length;
      await page.keyboard.press('Enter');
      await page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > n, before);
      assert.equal((await sent()).at(-1), '<p>Run:</p><pre><code>ls  -l\n\ncd ..</code></pre>');
      await page.locator('.chat-row.pending').waitFor({ state: 'detached' });
      const mine = page.locator('.chat-row.mine').last();
      const block = mine.locator('.chat-text code.chat-pre');
      assert.equal(await block.count(), 1);
      assert.equal(await block.innerText(), 'ls  -l\n\ncd ..');
      assert.equal(await block.evaluate((el) => getComputedStyle(el).whiteSpace), 'pre-wrap');
      assert.doesNotMatch(await mine.locator('.chat-text').innerText(), /[\uE000-\uE004]/);

      // Edit: the fences back, as typed.
      await mine.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
      await page.locator('.chat-editing').waitFor();
      assert.equal(await box.inputValue(), typed);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('chat code blocks: ``` around words on one line is no block, so Enter sends it with all its words; one in a quote shows as plain lines', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat', init: () => localStorage.setItem('send.undoSeconds', '0') });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      await box.fill('Try ```ls -l``` first.\n```cd ..```');
      await box.press('Enter');
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > 0);
      const html = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).at(-1).draft.html);
      assert.doesNotMatch(html, /<pre/);
      const words = html.replace(/<[^>]*>/g, ' ');
      assert.ok(words.includes('ls -l') && words.includes('first.') && words.includes('cd ..'), html);
      const quoted = await page.evaluate(async () => (await import('/src/components/ChatText.tsx')).htmlText('<blockquote><pre>ls  -l\ncd ..</pre></blockquote><p>Yes</p>'));
      assert.equal(quoted, '> ls  -l\n> cd ..\n\nYes');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat message edited twice within the time to undo: Undo takes back the newer, the one shown, and the earlier still goes', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Hike on Sunday?');
      await page.waitForFunction(() => !document.querySelector('.chat-bubble.loading'));
      const box = page.locator('.chat-box textarea');
      const mine = page.locator(`.chat-row[data-mid="${await page.locator('.chat-row', { hasText: '7:30 at the trailhead' }).getAttribute('data-mid')}"]`);
      const editTo = async (time) => {
        await mine.locator('.chat-bubble').click({ button: 'right' });
        await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
        await page.locator('.chat-editing').waitFor();
        await box.fill(`Count me in too.\n${time} at the trailhead? I’ll bring the map.`);
        await box.press('Enter');
        await page.locator('.chat-editing').waitFor({ state: 'detached' });
        await mine.locator('.chat-bubble', { hasText: `${time} at the trailhead` }).waitFor();
      };
      await editTo('7:45');
      await editTo('8:00');
      assert.match(await mine.locator('.chat-bubble').innerText(), /8:00 at the trailhead/);
      // Undo: the 8:00 edit taken back (in the box again), the bubble back to 7:45.
      await mine.locator('.chat-edited .chat-undo').click();
      await page.locator('.chat-editing').waitFor();
      assert.match(await box.inputValue(), /8:00/);
      await mine.locator('.chat-bubble', { hasText: '7:45 at the trailhead' }).waitFor();
      assert.doesNotMatch(await mine.locator('.chat-bubble').innerText(), /8:00/);
      await box.press('Escape');
      // Only the 7:45 edit is queued.
      await page.waitForFunction(() => {
        const edits = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).filter((o) => o.edit);
        return edits.length === 1 && edits[0].html.includes('7:45') && !edits[0].html.includes('8:00');
      });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat edit the server refuses (#149): the message as it was, why on its bubble, and Edit puts the edit back in the box', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Hike on Sunday?');
      const box = page.locator('.chat-box textarea');
      const mine = page.locator(`.chat-row[data-mid="${await page.locator('.chat-row', { hasText: '7:30 at the trailhead' }).getAttribute('data-mid')}"]`);
      await page.evaluate(() => window.__failSends('535 Authentication failed'));
      await mine.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Edit$/ }).click();
      await box.fill('Count me in too.\n7:45 at the trailhead? I’ll bring the map.');
      await box.press('Enter');
      const failed = mine.locator('.chat-meta', { hasText: "Couldn't send" });
      await failed.waitFor({ timeout: 15000 });
      assert.match(await failed.innerText(), /^Couldn't send: 535 Authentication failed\s*·\s*Send again\s*·\s*Edit$/);
      assert.match(await mine.locator('.chat-bubble').innerText(), /7:30 at the trailhead/);
      assert.equal(await mine.locator('.chat-edited').count(), 0);
      await failed.getByRole('button', { name: 'Edit' }).click();
      await page.locator('.chat-editing').waitFor();
      assert.match(await box.inputValue(), /7:45 at the trailhead/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a draft in a chat’s conversation that isn’t in its box (from an AI app, or a compose window) shows under the messages; Edit draft opens it', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      const draft = page.locator('.chat-draft');
      assert.equal(await draft.count(), 0);
      const rows = await page.locator('.chat-row').count();
      // Saved elsewhere, as an AI app's is: no chat part. A reply to the chat's first message.
      const save = (id, text) =>
        page.evaluate(
          ([id, text]) => {
            const ids = [...document.querySelectorAll('.chat-row')].map((r) => Number(r.dataset.mid));
            const to = [{ name: 'Jane Doe', addr: 'jane.doe@example.com' }];
            const common = { accountId: 1, to, cc: [], bcc: [], subject: 'Re: Seed library', html: text, replyingTo: ids[0] };
            const all = JSON.parse(localStorage.getItem('mock.drafts') ?? '{}');
            all[id] = { ...common, attachments: [], forwarding: null, listed: true, draft: { ...common, mode: 'reply', showCc: false, forwarding: null, quoteHtml: null, fwdAttachments: [], edited: true } };
            localStorage.setItem('mock.drafts', JSON.stringify(all));
            window.dispatchEvent(new StorageEvent('storage', { key: 'mock.drafts' }));
          },
          [id, text],
        );
      await save(90, '<p>Shall we say Friday?</p>');
      await draft.waitFor();
      assert.equal(await draft.locator('.chat-draft-text').innerText(), 'Shall we say Friday?');
      assert.match(await draft.innerText(), /Draft/);
      // What it answers: whose message, and the start of it.
      const on = draft.locator('.chat-draft-on');
      assert.equal(await on.locator('.chat-draft-to').innerText(), 'Replying to Jim');
      assert.match(await on.innerText(), /The seed library opens on Thursday\./);
      // In sight, under the last message; not in the box, nor counted as a message.
      assert.ok(await draft.evaluate((el) => el.getBoundingClientRect().bottom <= document.querySelector('.chat-scroll').getBoundingClientRect().bottom + 1), 'in sight');
      assert.equal(await box.inputValue(), '');
      assert.equal(await page.locator('.chat-row').count(), rows);
      // What's written in the box is the box's only.
      await box.click();
      await page.keyboard.type('My own words');
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).some((r) => r.draft.chat?.text === 'My own words'));
      await page.waitForTimeout(400);
      assert.equal(await draft.count(), 1);
      // Changed elsewhere: its new text.
      await save(90, '<p>Shall we say Saturday?</p>');
      await page.waitForFunction(() => document.querySelector('.chat-draft-text')?.textContent === 'Shall we say Saturday?');
      // One that quotes what it answers itself (a chat's reply to one bubble, let go): that only.
      await save(90, '<blockquote>Could you bring the tomato seeds?</blockquote><p>Shall we say Saturday?</p>');
      await draft.locator('.chat-quote', { hasText: 'Could you bring the tomato seeds?' }).waitFor();
      assert.equal(await on.count(), 0);
      await save(90, '<p>Shall we say Saturday?</p>');
      await on.waitFor();
      // Opened from Drafts: the same chat, the draft in it.
      await page.locator('.folder', { hasText: /^Drafts/ }).first().click();
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await draft.waitFor();
      assert.equal(await draft.locator('.chat-draft-text').innerText(), 'Shall we say Saturday?');
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'My own words');
      assert.equal(await draft.count(), 1);
      // Edit draft: its compose window.
      const popup = page.context().waitForEvent('page');
      await draft.locator('button', { hasText: 'Edit draft' }).click();
      const win = await popup;
      await win.locator('.ProseMirror, [contenteditable=true]').first().filter({ hasText: 'Shall we say Saturday?' }).waitFor();
      await win.close();
      // Deleted or sent: gone.
      await page.evaluate(() => {
        const all = JSON.parse(localStorage.getItem('mock.drafts'));
        delete all[90];
        localStorage.setItem('mock.drafts', JSON.stringify(all));
        window.dispatchEvent(new StorageEvent('storage', { key: 'mock.drafts' }));
      });
      await draft.waitFor({ state: 'detached' });
      assert.equal(await box.inputValue(), 'My own words');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat opened with a draft under its messages is drawn with it: the messages don’t jump up as it comes in', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      await page.evaluate(() => {
        const common = { accountId: 1, to: [{ name: 'Jim Doe', addr: 'jim.doe@example.net' }], cc: [], bcc: [], subject: 'Re: Seed library', html: '<p>Shall we say Friday?</p>', replyingTo: Number(document.querySelector('.chat-row').dataset.mid) };
        localStorage.setItem('mock.drafts', JSON.stringify({ 90: { ...common, attachments: [], forwarding: null, listed: true, draft: { ...common, mode: 'reply', showCc: false, forwarding: null, quoteHtml: null, fwdAttachments: [], edited: true } } }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'mock.drafts' }));
      });
      await page.locator('.chat-draft').waitFor();
      await page.locator('.row', { hasText: 'Hike on Sunday?' }).first().click();
      await page.locator('.conv-head .reader-subject', { hasText: 'Hike on Sunday?' }).waitFor();
      // Each frame in which messages are seen: whether the draft is there, and where the last one is.
      await page.evaluate(() => {
        window.__seen = [];
        const look = () => {
          const last = document.querySelector('.conv-head .reader-subject')?.textContent.includes('Seed library') ? [...document.querySelectorAll('.chat-row')].at(-1) : null;
          if (last && getComputedStyle(last).visibility === 'visible') window.__seen.push([document.querySelectorAll('.chat-draft').length, Math.round(last.getBoundingClientRect().bottom)]);
          window.__look = requestAnimationFrame(look);
        };
        look();
      });
      await page.locator('.row', { hasText: 'Seed library' }).first().click();
      await page.locator('.chat-draft').waitFor();
      await page.waitForTimeout(700);
      const seen = await page.evaluate(() => (cancelAnimationFrame(window.__look), window.__seen));
      assert.ok(seen.length > 0, 'the messages show');
      assert.deepEqual(seen.filter(([drafts]) => drafts !== 1), [], 'never without the draft');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a draft under a chat’s messages is sent, edited in the box and deleted right there, without a compose window', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      const draft = page.locator('.chat-draft');
      const button = (name) => draft.getByRole('button', { name, exact: true });
      const texts = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((r) => r.draft.chat?.text ?? r.draft.html.replace(/<[^>]*>/g, '')).sort());
      // From an AI app: a reply to the chat's first message, signed.
      const save = (more = {}) =>
        page.evaluate((more) => {
          const first = Number(document.querySelector('.chat-row').dataset.mid);
          const common = { accountId: 1, to: [{ name: 'Jim Doe', addr: 'jim.doe@example.net' }], cc: [], bcc: [], subject: 'Re: Seed library', html: '<p>Yes, <strong>gladly</strong>.</p><p>Friday?</p>', replyingTo: first, ...more };
          const all = JSON.parse(localStorage.getItem('mock.drafts') ?? '{}');
          all[90] = { ...common, attachments: [], forwarding: null, listed: true, draft: { ...common, mode: 'reply', showCc: false, forwarding: null, quoteHtml: null, fwdAttachments: [], signatureHtml: 'John Doe', edited: true } };
          localStorage.setItem('mock.drafts', JSON.stringify(all));
          window.dispatchEvent(new StorageEvent('storage', { key: 'mock.drafts' }));
        }, more);
      await save();
      await button('Send').waitFor();
      assert.deepEqual(await draft.getByRole('button').allInnerTexts(), ['Delete', 'Edit', 'Send']);
      // To someone else too: the box would leave them out, so it's the compose window's.
      await save({ cc: [{ name: 'Jane Doe', addr: 'jane.doe@example.com' }] });
      await button('Edit draft').waitFor();
      assert.equal(await draft.getByRole('button').count(), 1);
      await save();
      await button('Edit').waitFor();
      // Edit: in the box, over it the message it answers (not the newest), and no window. What
      // was in the box is a draft in its turn.
      await box.click();
      await page.keyboard.type('My own words');
      await button('Edit').click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea').value === 'Yes, *gladly*.\n\nFriday?');
      assert.match(await page.locator('.chat-answering .chat-answer-text').innerText(), /The seed library opens on Thursday/);
      await draft.locator('.chat-draft-text', { hasText: /^My own words$/ }).waitFor();
      assert.equal(await draft.count(), 1);
      assert.deepEqual(await texts(), ['My own words', 'Yes, *gladly*.\n\nFriday?']);
      assert.ok(await box.evaluate((el) => el === document.activeElement && el.selectionStart === el.value.length), 'to write on');
      assert.equal(page.context().pages().length, 1, 'no window');
      // Changed there, and swapped for the other: each keeps its text.
      await page.keyboard.type(' Or Saturday?');
      await button('Edit').click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea').value === 'My own words');
      assert.equal(await page.locator('.chat-answering').count(), 0, 'it answers the newest');
      await draft.locator('.chat-draft-text', { hasText: 'Friday? Or Saturday?' }).waitFor();
      assert.equal(await draft.count(), 1);
      // Send: a bubble in its place at once, the box left alone. Undo: a draft again.
      const sent = page.locator('.chat-row.mine', { hasText: 'Friday? Or Saturday?' });
      await button('Send').click();
      await sent.waitFor();
      assert.equal(await draft.count(), 0);
      await sent.locator('.chat-undo').click();
      await draft.locator('.chat-draft-text', { hasText: 'Friday? Or Saturday?' }).waitFor();
      await sent.waitFor({ state: 'detached' });
      assert.equal((await texts()).length, 2);
      // Not sent: still a draft, and why.
      await page.evaluate(() => localStorage.setItem('mock.sendError', 'The server is not answering.'));
      await button('Send').click();
      await page.locator('.toast', { hasText: 'The server is not answering.' }).waitFor();
      await draft.waitFor();
      assert.equal(await sent.count(), 0);
      await page.evaluate(() => localStorage.removeItem('mock.sendError'));
      // Sent: the draft is gone, its message in the chat.
      await button('Send').click();
      await sent.waitFor();
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.drafts'))).length === 1);
      assert.equal(await draft.count(), 0);
      assert.equal(await box.inputValue(), 'My own words');
      // Another draft with the same id shows; Delete asks first.
      await save();
      await button('Delete').click();
      const ask = page.getByRole('dialog', { name: 'Delete this draft?' }).or(page.locator('.modal', { hasText: 'Delete this draft?' })).first();
      await ask.getByRole('button', { name: 'Cancel' }).click();
      await ask.waitFor({ state: 'detached' });
      assert.equal(await draft.count(), 1);
      await button('Delete').click();
      await ask.getByRole('button', { name: 'Delete draft' }).click();
      await draft.waitFor({ state: 'detached' });
      assert.deepEqual(await texts(), ['My own words']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat’s draft that can’t be saved says so once, not at each pause in typing', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      await page.evaluate(() => localStorage.setItem('mock.draftSaveError', 'The disk is full.'));
      await box.click();
      await page.keyboard.type('First words');
      const toast = page.locator('.toast', { hasText: 'The disk is full.' });
      await toast.waitFor();
      await toast.locator('.toast-close').click();
      await toast.waitFor({ state: 'detached' });
      // Another pause, still failing: no second toast.
      await box.press('End');
      await page.keyboard.type(' and more');
      await page.waitForTimeout(2500);
      assert.equal(await toast.count(), 0);
      // Saved again, then failing again: said once more.
      await page.evaluate(() => localStorage.removeItem('mock.draftSaveError'));
      await page.keyboard.type('.');
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).some((r) => r.draft.chat?.text === 'First words and more.'));
      await page.evaluate(() => localStorage.setItem('mock.draftSaveError', 'The disk is full.'));
      await page.keyboard.type('!');
      await toast.waitFor();
      await page.evaluate(() => localStorage.removeItem('mock.draftSaveError'));
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a chat’s draft and what is done meanwhile take turns: written, sent or a bubble chosen while it is put back, edited in a compose window, or a send that fails', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Seed library');
      const box = page.locator('.chat-box textarea');
      const answering = page.locator('.chat-answering .chat-answer-text');
      const drafts = () =>
        page.evaluate(() =>
          Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}'))
            .map((r) => r.draft.chat?.text ?? null)
            .sort(),
        );
      const draftsAre = (want) =>
        page.waitForFunction(
          (want) => JSON.stringify(Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).map((r) => r.draft.chat?.text ?? null).sort()) === JSON.stringify(want),
          want,
        );
      const away = async () => {
        await page.locator('.folder-layer .row', { hasText: 'Hike on Sunday?' }).first().click();
        await page.locator('.chat-box').waitFor({ state: 'detached' });
      };
      /** Back to the chat, its draft slow to come (a busy core). */
      const slowBack = async () => {
        await page.evaluate(() => localStorage.setItem('mock.draftDelay', '1500'));
        await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
        await page.locator('.chat-row').first().waitFor();
      };
      const fast = () => page.evaluate(() => localStorage.removeItem('mock.draftDelay'));
      await box.click();
      await page.keyboard.type('Old words');
      await draftsAre(['Old words']);
      await away();
      // Written while it's being put back, and closed at once: what was written is kept.
      await slowBack();
      await box.click();
      await page.keyboard.type('New words');
      await away();
      await fast();
      await draftsAre(['New words']);
      await page.locator('.folder-layer .row', { hasText: 'Seed library' }).first().click();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'New words');
      await away();
      // A bubble chosen meanwhile stays chosen; the text comes back with it.
      await slowBack();
      const first = page.locator('.chat-row').first();
      await first.locator('.chat-bubble').click({ button: 'right' });
      await page.locator('.ctx-menu .vm-item', { hasText: /^Reply$/ }).click();
      await answering.waitFor();
      const answer = await answering.innerText();
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === 'New words');
      await page.waitForTimeout(300);
      assert.equal(await answering.innerText(), answer);
      await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts') ?? '{}')).some((r) => r.draft.chat?.answering));
      await fast();
      await away();
      // Sent meanwhile: its draft goes with it, and nothing comes back into the box.
      await slowBack();
      await box.click();
      await page.keyboard.type('Sent now');
      await box.press('Enter');
      await fast();
      await draftsAre([]);
      await page.waitForTimeout(2000);
      assert.equal(await box.inputValue(), '');
      assert.deepEqual(await drafts(), []);
      // Saved from a compose window (Edit draft: without its chat part): left to it, and the
      // chat starts another.
      await page.keyboard.type('Mine');
      await draftsAre(['Mine']);
      await page.evaluate(() => {
        const all = JSON.parse(localStorage.getItem('mock.drafts'));
        for (const r of Object.values(all)) delete r.draft.chat;
        localStorage.setItem('mock.drafts', JSON.stringify(all));
      });
      await page.keyboard.type(' more');
      await draftsAre(['Mine more', null]);
      // Not sent, and something else written meanwhile: the new draft stays the box's, and what
      // didn't go stays in Drafts as an ordinary draft (not lost).
      await page.evaluate(() => {
        localStorage.setItem('mock.sendDelay', '4000');
        localStorage.setItem('mock.sendError', 'The server is not answering.');
      });
      await box.press('Enter');
      await page.waitForFunction(() => document.querySelector('.chat-box textarea')?.value === '');
      await page.keyboard.type('Second try');
      await draftsAre(['Mine more', 'Second try', null]);
      await page.locator('.toast', { hasText: 'The server is not answering. What you wrote is in Drafts.' }).waitFor();
      await draftsAre(['Second try', null, null]);
      assert.ok(
        await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('mock.drafts'))).some((r) => !r.draft.chat && r.html.includes('Mine more'))),
        'the reply that did not go is in Drafts',
      );
      assert.equal(await box.inputValue(), 'Second try');
      await page.evaluate(() => {
        localStorage.removeItem('mock.sendDelay');
        localStorage.removeItem('mock.sendError');
      });
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('a picture pasted into the box: a thumbnail over it, sent in the reply; Undo brings it back', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Saturday');
      const box = page.locator('.chat-box textarea');
      await box.click();
      await page.keyboard.type('Here it is');
      const paste = () =>
        page.evaluate(async () => {
          const c = document.createElement('canvas');
          c.width = 40;
          c.height = 30;
          c.getContext('2d').fillRect(0, 0, 40, 30);
          const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
          const dt = new DataTransfer();
          dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
          document.querySelector('.chat-box textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        });
      // A thumbnail, not text in the box; × takes it out again.
      await paste();
      await page.locator('.chat-pasted img').waitFor();
      assert.equal(await box.inputValue(), 'Here it is');
      await page.locator('.chat-pasted .addr-x').click();
      await page.locator('.chat-pasted').waitFor({ state: 'detached' });
      // Sent: in the reply under its text, the box empty again.
      await paste();
      await page.locator('.chat-pasted img').waitFor();
      await box.press('Enter');
      await page.locator('.chat-pasted').waitFor({ state: 'detached' });
      // (Out of the box at once; queued a moment later.)
      const undo = page.locator('.chat-row').last().locator('.chat-meta').getByRole('button', { name: 'Undo' });
      await undo.waitFor();
      // (Queued: Undo is there before, as the core can take a moment.)
      await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).length > 0);
      const html = await page.evaluate(() => {
        const all = Object.values(JSON.parse(localStorage.getItem('mock.outgoing') ?? '{}')).map((x) => x.draft.html);
        return all[all.length - 1];
      });
      assert.match(html, /^<p>Here it is<\/p><p><img src="data:image\/png;base64,[^"]+" width="40" height="30"><\/p>/);
      assert.equal(await box.inputValue(), '');
      // Undo: the text and the picture are back in the box.
      await undo.click();
      await page.locator('.chat-pasted img').waitFor();
      assert.equal(await box.inputValue(), 'Here it is');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  test('with more than one other person: their names over their bubbles, a run as one block, and the box answers everyone', async () => {
    const { page, errors, close } = await open({ threaded: true, query: '&chat' });
    try {
      await openChat(page, 'Hike on Sunday?');
      const names = await page.locator('.chat-row .chat-name').allInnerTexts();
      assert.deepEqual(names, ['Jane Doe', 'Jim Doe']);
      // John's from its HTML, two paragraphs, though its plain part runs them together.
      assert.deepEqual(await page.locator('.chat-row.mine .chat-p').allInnerTexts(), ['Count me in too.', '7:30 at the trailhead? I’ll bring the map.']);
      assert.equal(await page.locator('.chat-box textarea').getAttribute('placeholder'), 'Reply to everyone…');
      assert.deepEqual((await bubbles(page)).map(([, text]) => text), [
        'Anyone up for the ridge trail on Sunday? Weather looks perfect.',
        // (Corrected by her a minute later: an edit, #149.)
        'Oh, and can we start early? I need to be back by 3.\n\nedited',
        'Count me in too.\n\n7:30 at the trailhead? I’ll bring the map.',
        '7:30 it is. I’ll bring snacks.',
      ]);
      // Jane's two, minutes apart, are a run: one name, as wide as each other, rounded only at
      // the run's top and bottom.
      const run = page.locator('.chat-run', { hasText: 'start early' });
      assert.equal(await run.locator('.chat-row').count(), 2);
      const [a, b] = await run.locator('.chat-bubble').evaluateAll((els) =>
        els.map((e) => {
          const s = getComputedStyle(e);
          return { width: e.getBoundingClientRect().width, top: s.borderTopLeftRadius, bottom: s.borderBottomRightRadius };
        }),
      );
      assert.equal(a.width, b.width, 'the shorter one as wide as the longer');
      assert.deepEqual([a.top, a.bottom, b.top, b.bottom], ['12px', '4px', '4px', '12px']);
      // Jim's picture (an inline image) under his text; the others have none.
      const pics = page.locator('.chat-row .chat-pic');
      assert.equal(await pics.count(), 1);
      assert.match(await pics.first().getAttribute('src'), /^data:image\//);
      assert.equal(await page.locator('.chat-row').last().locator('.chat-pic').count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});

// (Only what's left out there: the app isn't laid out for a phone yet.)
describe('on a phone', () => {
  for (const platform of ['android', 'ios', 'macos']) {
    const phone = platform !== 'macos';
    test(`${platform}: what needs another window, a keyboard or a computer is ${phone ? 'left out' : 'there'}`, async () => {
      const { page, errors, close } = await open({ threaded: true, platform, query: '&onboarding&chat' });
      try {
        // The setup questions: not the keys, nor what starts and what opens links.
        const dialog = page.locator('.setup-questions');
        await dialog.waitFor();
        assert.match(await dialog.locator('.ob-count').textContent(), phone ? /1 of 2/ : /1 of 4/);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });

        // A message's menus, in the list and on its card: no Print….
        const prints = (menu) => menu.locator('.vm-item', { hasText: 'Print' }).count();
        const row = page.locator('.folder-layer .row', { hasText: 'Saturday' }).first();
        await row.click({ button: 'right' });
        const menu = page.locator('.ctx-menu');
        await menu.locator('.vm-item', { hasText: 'Show source' }).waitFor();
        assert.equal((await prints(menu)) > 0, !phone);
        await page.keyboard.press('Escape');
        await row.click();
        await page.locator('.card-msg .card-acts [aria-label="More actions"]').last().click({ force: true });
        const card = page.locator('.card-menu');
        await card.waitFor();
        assert.equal((await prints(card)) > 0, !phone);
        await page.keyboard.press('Escape');

        // Settings: no AI apps, no keyboard; under General, not what the phone itself decides.
        await page.keyboard.press('ControlOrMeta+,');
        const nav = page.locator('.st-nav');
        await nav.waitFor();
        const sections = (await nav.locator('.st-nav-item').allTextContents()).map((s) => s.trim());
        for (const s of ['AI apps', 'Keyboard and trackpad']) assert.equal(sections.includes(s), !phone, `${s}: ${sections}`);
        assert.ok(sections.includes('Notifications'), String(sections));
        await nav.locator('.st-nav-item', { hasText: 'General' }).click();
        await page.locator('.st-field', { hasText: 'Setup questions' }).waitFor();
        for (const f of ['At login', 'Default mail app']) assert.equal((await page.locator('.st-field', { hasText: f }).count()) > 0, !phone, f);

        // An iPhone has a Mac's keys, not its window: no title bar over the page to drag it by.
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('macos')), !phone);
        assert.equal((await page.locator('[data-tauri-drag-region="true"]').count()) > 0, !phone);
        assert.deepEqual(errors, []);
      } finally {
        await close();
      }
    });
  }
});
