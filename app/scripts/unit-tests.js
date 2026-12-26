// Unit tests for the frontend's plain logic (modules without imports beyond types: Node runs
// their TypeScript as is).
//
//   cd app && npm run test:unit

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { switchRecipients } from '../src/lib/recipients.ts';
import { accountMarks, hash } from '../src/lib/accountMarks.ts';
import { parseMailto } from '../src/lib/mailto.ts';
import { inNameOrder, joinName, listedAs, splitName } from '../src/lib/contactNames.ts';
import { monthGrid, parseTime, stepTime } from '../src/lib/clock.ts';
import { inviteMoment, invitePast, inviteWhen } from '../src/lib/inviteTime.ts';
import { declaredSize, rescueHttpImages } from '../src/lib/images.ts';
import { cellLines } from '../src/lib/tables.ts';
import { autoLinks, fencedParts, inCodeBlock } from '../src/lib/textParts.ts';
import { folderLayout } from '../src/lib/folderLayout.ts';
import { analyzePlain } from '../src/lib/quotes.ts';
import { tallFrameMedia, tallMedia } from '../src/lib/frameMedia.ts';
import { EMOJI, emojiName, namedEmoji, searchEmoji, suggestEmoji, typedEmoji } from '../src/lib/emoji.ts';
import { chatLike, CODE_LINE, codeParts, commonTail, editText, FORMAT, formatHtml, formatMarks, formatRuns, marksFormat, mayBeReaction, newText, PICTURE, pictureLine, reactionEmoji, readsAsEdit, toggleMark, unformatted, withoutSignOff, withoutTail } from '../src/lib/chat.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { devConfig, tauriArgs } from './tauri-args.js';
import { translator } from '../src/lib/i18n.ts';
import { highlightRegex, parseQuery, parseTree, positive } from '../src/lib/query.ts';
import { newSwipe, swipeActsOnLift, swipeOffset, swipePast, swipeSpeed, swipeProgress, swipeSide, swipeStep, swipeWait, wheelPixels } from '../src/lib/swipe.ts';
import { en } from '../src/locales/en.ts';
import { da } from '../src/locales/da.ts';
import { de } from '../src/locales/de.ts';
import { zhCN } from '../src/locales/zh-CN.ts';
import { uiTextProblems } from './ui-text-check.js';
import { catalogProblems, i18nProblems } from './i18n-check.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const a = (addr, name = null) => ({ name, addr });
const addrs = (list) => list.map((x) => x.addr);

const reply = { to: [a('ann@example.com', 'Ann')], cc: [] };
const replyAll = { to: [a('ann@example.com', 'Ann'), a('bob@example.com')], cc: [a('cy@example.com'), a('di@example.com')] };

test('a table’s cells go without their paragraphs’ margins; the text around it as it was', () => {
  assert.equal(
    cellLines('<p>Hi</p><table data-grid=""><tbody><tr><th style="a"><p>A</p></th><td><p>1</p><p>2</p></td></tr></tbody></table><p>Bye</p>'),
    '<p>Hi</p><table data-grid=""><tbody><tr><th style="a"><p style="margin:0">A</p></th><td><p style="margin:0">1</p><p style="margin:0">2</p></td></tr></tbody></table><p>Bye</p>',
  );
});

test('reply all adds the others, each in its field', () => {
  const next = switchRecipients({ to: reply.to, cc: [], bcc: [] }, reply, replyAll);
  assert.deepEqual(addrs(next.to), ['ann@example.com', 'bob@example.com']);
  assert.deepEqual(addrs(next.cc), ['cy@example.com', 'di@example.com']);
});

test('back to reply takes out only what reply all put there', () => {
  const cur = { to: [...replyAll.to, a('zoe@example.com')], cc: [...replyAll.cc], bcc: [] };
  const next = switchRecipients(cur, replyAll, reply);
  assert.deepEqual(addrs(next.to), ['ann@example.com', 'zoe@example.com']);
  assert.deepEqual(addrs(next.cc), []);
});

test('someone already there by hand (any field, any case) isn’t added twice', () => {
  // Di moved to Bcc by hand, Cy removed; case differs.
  const cur = { to: [a('Ann@Example.com', 'Ann')], cc: [], bcc: [a('di@example.com')] };
  const next = switchRecipients(cur, reply, replyAll);
  assert.deepEqual(addrs(next.to), ['Ann@Example.com', 'bob@example.com']);
  assert.deepEqual(addrs(next.cc), ['cy@example.com']);
});

test('the same recipients either way: nothing changes', () => {
  const cur = { to: [a('ann@example.com')], cc: [], bcc: [] };
  assert.deepEqual(switchRecipients(cur, reply, reply), { to: cur.to, cc: [] });
});

// ------------------------------------------------------------- account markers

const hueOf = (color) => Number(/hsl\((\d+)/.exec(color)[1]);
const gap = (a, b) => Math.min(Math.abs(a - b) % 360, 360 - (Math.abs(a - b) % 360));

test('accounts with the same initial get different letters', () => {
  const m = accountMarks([
    { id: 1, email: 'john@example.com' },
    { id: 2, email: 'jdoe@example.org' },
    { id: 3, email: 'j.doe@work.example.net' },
  ]);
  assert.deepEqual([1, 2, 3].map((id) => m.get(id).letter), ['J', 'E', 'W']);
});

test('a nickname gives the letter; taken, the address gives it', () => {
  const m = accountMarks([
    { id: 1, email: 'john@example.com', nickname: 'Work' },
    { id: 2, email: 'jdoe@example.org', nickname: ' 2nd' },
    { id: 3, email: 'doe@work.example.net', nickname: 'Weekend' },
    { id: 4, email: 'jane@example.net', nickname: '  ' },
  ]);
  assert.deepEqual([1, 2, 3, 4].map((id) => m.get(id).letter), ['W', '2', 'D', 'J']);
});

test('accounts whose colours would match get different ones', () => {
  // Find two addresses that hash to the same hue (what happened with a real pair).
  const seen = new Map();
  let pair;
  for (let i = 0; !pair; i++) {
    const e = `user${i}@example.com`;
    const h = hash(e) % 360;
    if (seen.has(h)) pair = [seen.get(h), e];
    else seen.set(h, e);
  }
  const m = accountMarks([{ id: 1, email: pair[0] }, { id: 2, email: pair[1] }]);
  assert.ok(gap(hueOf(m.get(1).color), hueOf(m.get(2).color)) >= 40);
});

test('adding an account leaves the existing markers alone', () => {
  const before = accountMarks([{ id: 1, email: 'john@example.com' }, { id: 2, email: 'jane@example.org' }]);
  const after = accountMarks([{ id: 2, email: 'jane@example.org' }, { id: 1, email: 'john@example.com' }, { id: 3, email: 'jo@mail.example.net' }]);
  assert.deepEqual(after.get(1), before.get(1));
  assert.deepEqual(after.get(2), before.get(2));
  assert.equal(after.get(3).letter, 'M');
});

test('a marker the user set is kept, and the automatic ones steer clear of it', () => {
  const m = accountMarks([
    { id: 1, email: 'john@example.com' },
    { id: 2, email: 'kate@example.org', markLetter: 'j', markColor: 'teal' },
  ]);
  assert.equal(m.get(2).letter, 'J');
  assert.equal(m.get(2).color, 'hsl(172 55% 52%)');
  assert.equal(m.get(2).autoLetter, 'K', 'what automatic would be');
  // John's J is taken by Kate's choice: he falls back to his domain's E, his colour clear of teal
  assert.equal(m.get(1).letter, 'E');
  assert.ok(gap(hueOf(m.get(1).color), 172) >= 40);
});

// ------------------------------------------------------------- mailto: links

test('a mailto link with recipients, subject and body', () => {
  const m = parseMailto('mailto:ann@example.com,Bob%20%3Cbob@example.org%3E?cc=cy@example.com&subject=Look%20at%20this&body=Hi%2C%0A%0Ahttps%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2%0Asecond%20line');
  assert.deepEqual(m.to, [{ name: null, addr: 'ann@example.com' }, { name: 'Bob', addr: 'bob@example.org' }]);
  assert.deepEqual(m.cc, [{ name: null, addr: 'cy@example.com' }]);
  assert.equal(m.subject, 'Look at this');
  assert.equal(m.html, '<p>Hi,</p><p>https://example.com/a?b=1&amp;c=2<br>second line</p>');
});

test('a browser\'s "email link": no recipient, a plus kept, markup escaped', () => {
  const m = parseMailto('MAILTO:?subject=C%2B%2B%20%3Ctips%3E&body=1+1');
  assert.deepEqual(m.to, []);
  assert.equal(m.subject, 'C++ <tips>');
  assert.equal(m.html, '<p>1+1</p>');
  assert.equal(parseMailto('https://example.com'), null);
});

// ------------------------------------------------------------- snooze picker

test('times typed by hand', () => {
  assert.equal(parseTime('9'), 9 * 60);
  assert.equal(parseTime('9:30'), 9 * 60 + 30);
  assert.equal(parseTime('2pm'), 14 * 60);
  assert.equal(parseTime('2'), 14 * 60, 'an afternoon hour without am/pm');
  assert.equal(parseTime('2', true), 2 * 60, 'unless the clock is 24-hour');
  assert.equal(parseTime('12am'), 0);
  assert.equal(parseTime('12:15 p.m.'), 12 * 60 + 15);
  assert.equal(parseTime('14:15'), 14 * 60 + 15);
  assert.equal(parseTime('noon'), 12 * 60);
  assert.equal(parseTime('25'), null);
  assert.equal(parseTime('9:75'), null);
  assert.equal(parseTime('soon'), null);
});

test('arrow keys step the time on a 15-minute grid', () => {
  assert.equal(stepTime(9 * 60, 15), 9 * 60 + 15);
  assert.equal(stepTime(9 * 60 + 7, 15), 9 * 60 + 15, 'onto the grid first');
  assert.equal(stepTime(9 * 60 + 7, -15), 9 * 60);
  assert.equal(stepTime(23 * 60 + 45, 15), 0, 'round the day');
  assert.equal(stepTime(0, -60), 23 * 60);
});

test('a month grid starts on the week of the 1st', () => {
  const g = monthGrid(2026, 10); // November 2026: the 1st is a Sunday
  assert.equal(g.length, 42);
  assert.equal(g[0].getDate(), 1);
  const m = monthGrid(2026, 10, 1); // weeks from Monday
  assert.equal(m[0].getMonth(), 9);
  assert.equal(m[0].getDate(), 26);
});

test('an image keeps the shape it is declared at', () => {
  // Outlook: attributes in pixels, inline style in inches (the style is what shows)
  assert.deepEqual(declaredSize('514', '867', 'width:5.3541in;height:9.0312in'), { w: 5.3541 * 96, h: 9.0312 * 96 });
  assert.deepEqual(declaredSize('600', '1', null), { w: 600, h: 1 });
  assert.deepEqual(declaredSize('300px', null, 'height: 150px'), { w: 300, h: 150 });
  assert.deepEqual(declaredSize(null, null, 'border:0; width:2in; height:72pt'), { w: 192, h: 96 });
  // max-width or a percentage is no declared size
  assert.equal(declaredSize('100%', '200', null), null);
  assert.equal(declaredSize(null, '200', 'max-width:300px'), null);
  assert.equal(declaredSize('300', null, null), null);
  assert.equal(declaredSize('0', '10', null), null);
});

// ------------------------------------------------------------- list groups

import { datePeriods, insertRow, labelDateCounts, layoutGroups, removeRows, startsGroup, startsThrough } from '../src/lib/listGroups.ts';

test('a plain-http picture that failed gets one more try through the app', () => {
  const img = (src, complete, naturalWidth) => {
    const attrs = new Map([['src', src], ['srcset', `${src} 2x`]]);
    const listeners = {};
    return {
      complete,
      naturalWidth,
      dataset: {},
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      set src(v) { attrs.set('src', v); },
      // As a browser gives it: tabs and line breaks out, resolved (scheme in lower case, spaces encoded).
      get src() {
        const raw = attrs.get('src');
        try {
          return new URL(raw.replace(/[\t\n\r]/g, '').trim()).href;
        } catch {
          return raw;
        }
      },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      fire: (type) => listeners[type]?.(),
      has: (k) => attrs.has(k),
    };
  };
  const broken = img('http://x.com/a.png?t=1&u=2', true, 0);
  const fine = img('http://x.com/b.png', true, 600);
  const secure = img('https://x.com/c.png', true, 0);
  const loading = img(' HTTP://x.com/d.png', false, 0);
  const proxy = (u) => `mailimg://localhost/${encodeURIComponent(u)}`;
  rescueHttpImages({ images: [broken, fine, secure, loading] }, proxy);
  assert.equal(broken.src, 'mailimg://localhost/http%3A%2F%2Fx.com%2Fa.png%3Ft%3D1%26u%3D2');
  assert.equal(broken.has('srcset'), false);
  assert.equal(fine.src, 'http://x.com/b.png');
  assert.equal(secure.src, 'https://x.com/c.png', 'https pictures are left to the webview');
  assert.equal(loading.src, 'http://x.com/d.png', 'still loading: only if it fails');
  loading.fire('error');
  assert.equal(loading.src, proxy('http://x.com/d.png'));
  // One try only; and nothing outside the app.
  rescueHttpImages({ images: [broken] }, proxy);
  assert.equal(broken.src, 'mailimg://localhost/http%3A%2F%2Fx.com%2Fa.png%3Ft%3D1%26u%3D2');
  // A line break in the attribute can't reach the app's request: the address is the browser's.
  const sneaky = img('http://x.com/f.png\nX-Extra: 1', true, 0);
  rescueHttpImages({ images: [sneaky] }, proxy);
  const asked = decodeURIComponent(sneaky.src.replace('mailimg://localhost/', ''));
  assert.ok(!/[\s\x00-\x1f]/.test(asked), `no line break or space in ${JSON.stringify(asked)}`);
  const preview = img('http://x.com/e.png', true, 0);
  rescueHttpImages({ images: [preview] }, () => null);
  assert.equal(preview.src, 'http://x.com/e.png');
});

test('date periods: today, yesterday, this week by name, weeks, months, years', () => {
  // Saturday 21 November 2026, weeks starting on Monday.
  const p = datePeriods(new Date(2026, 10, 21, 15, 30), en.list.groups, 1, 'en-US');
  assert.deepEqual(
    p.slice(0, 12).map((x) => x.label),
    ['Today', 'Yesterday', 'Thursday', 'Wednesday', 'Tuesday', 'Monday', 'Last week', 'Two weeks ago', 'Three weeks ago', 'October', 'September', 'August'],
  );
  assert.equal(p[0].from, new Date(2026, 10, 21).getTime() / 1000);
  assert.equal(p[6].from, new Date(2026, 10, 9).getTime() / 1000, 'last week starts the Monday before');
  assert.equal(p[9].from, new Date(2026, 9, 1).getTime() / 1000, 'October: the rest of it');
  assert.ok(p.some((x) => x.label === 'January') && p.some((x) => x.label === '2025'));
  for (let i = 1; i < p.length; i++) assert.ok(p[i].from < p[i - 1].from, 'strictly older');
});

test('date periods early in a week and a year', () => {
  // Monday 4 January 2027: no weekday names; the weeks reach into 2026, then years.
  const p = datePeriods(new Date(2027, 0, 4, 9), en.list.groups, 1, 'en-US');
  assert.deepEqual(p.slice(0, 6).map((x) => x.label), ['Today', 'Yesterday', 'Last week', 'Two weeks ago', 'Three weeks ago', '2026']);
  // Sunday-first weeks: on a Sunday nothing but Today/Yesterday before the weeks.
  const s = datePeriods(new Date(2026, 10, 22, 9), en.list.groups, 0, 'en-US');
  assert.deepEqual(s.slice(0, 3).map((x) => x.label), ['Today', 'Yesterday', 'Last week']);
});

test('groups: where they start, and keeping them right through removes and undo', () => {
  const g = layoutGroups(labelDateCounts([{ label: 'Today', from: 0 }, { label: 'Yesterday', from: 0 }], [2, 0, 3], en.list.groups.older));
  assert.deepEqual(g, [
    { label: 'Today', count: 2, start: 0 },
    { label: 'Older', count: 3, start: 2 },
  ]);
  assert.equal(startsThrough(g, 0), 1);
  assert.equal(startsThrough(g, 4), 2);
  assert.equal(startsGroup(g, 2)?.label, 'Older');
  assert.equal(startsGroup(g, 3), undefined);
  const less = removeRows(g, [0, 1]);
  assert.deepEqual(less, [{ label: 'Older', count: 3, start: 0 }]);
  const back = insertRow(removeRows(g, [1]), 1, 'today');
  assert.deepEqual(back, g, 'put back into the group it is named after');
  assert.deepEqual(insertRow(g, 2), [{ label: 'Today', count: 2, start: 0 }, { label: 'Older', count: 4, start: 2 }]);
});

// ------------------------------------------------------------- writing help text

import { clipOriginal, htmlToText, textToHtml } from '../src/lib/aiText.ts';

test('the model’s plain text becomes paragraphs, line breaks and lists', () => {
  assert.equal(textToHtml('Hi Anna,\n\nThursday works.\nSee you <then>.\n\n- one\n- two'), '<p>Hi Anna,</p><p>Thursday works.<br>See you &lt;then&gt;.</p><ul><li><p>one</p></li><li><p>two</p></li></ul>');
  assert.equal(textToHtml('  \n'), '<p></p>');
});

test('a very long original keeps its newest part', () => {
  const long = 'x'.repeat(70_000);
  const c = clipOriginal(long);
  assert.ok(c.length < 61_000 && c.endsWith('left out]'));
  assert.equal(clipOriginal('short'), 'short');
});

test('an email’s text for the prompt leaves out its CSS and scripts', () => {
  const parse = (h) => ({ body: { textContent: h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&') } });
  const html = '<html><head><title>T</title><style>.a{color:red}</style></head><body><p>Hi&amp;bye</p><STYLE type="text/css">p{x:y}</STYLE><ul><li>one</li></ul><script>x()</script>Done</body></html>';
  assert.equal(htmlToText(html, parse), 'Hi&bye\n- one\nDone');
});

import { describeLink, siteOf, textHost } from '../src/lib/linkCheck.ts';

test('a link shows where it goes: the site apart from the rest', () => {
  const l = describeLink('https://www.facebook.com/login/?next=x', 'Log in', en.linkPeek);
  assert.equal(l.host, 'www.facebook.com');
  assert.equal(l.before, 'https://');
  assert.equal(l.after, '/login/?next=x');
  assert.equal(l.warning, null);
  assert.equal(describeLink('mailto:ann@example.com?subject=Hi', 'Ann', en.linkPeek).host, 'ann@example.com');
});

test('text that is an address but leads elsewhere is called out', () => {
  assert.match(describeLink('https://fb-security.example/verify', 'https://www.facebook.com/security', en.linkPeek).warning, /facebook\.com.*fb-security\.example/);
  assert.match(describeLink('http://evil.example/', 'facebook.com', en.linkPeek).warning, /facebook\.com/);
  // The same site, with or without www, or a part of it: fine.
  assert.equal(describeLink('https://www.facebook.com/x', 'facebook.com', en.linkPeek).warning, null);
  assert.equal(describeLink('https://m.facebook.com/x', 'www.facebook.com/x', en.linkPeek).warning, null);
  // Words, not an address: nothing to compare.
  assert.equal(describeLink('https://click.example/abc', 'Click here', en.linkPeek).warning, null);
  assert.equal(textHost('Facebook'), null);
  assert.equal(textHost('version 2.0 notes'), null);
});

test('look-alike letters and bare addresses are called out', () => {
  // A Cyrillic "а" in facebook: the browser sees xn--…
  const l = describeLink('https://fаcebook.com/', 'Facebook', en.linkPeek);
  assert.match(l.host, /^xn--/);
  assert.match(l.warning, /international letters/);
  assert.match(describeLink('http://192.168.1.20/login', 'Log in', en.linkPeek).warning, /bare internet address/);
});

test('a link to a place that isn\u2019t in the message goes nowhere, and says so', () => {
  const dead = describeLink('#unsubscribe', 'opsige abonnementet', en.linkPeek, { targetExists: false });
  assert.match(dead.before, /Goes nowhere \(#unsubscribe\)/);
  assert.match(dead.warning, /doesn.t lead anywhere/);
  assert.match(describeLink('#', 'Unsubscribe', en.linkPeek).warning, /doesn.t lead anywhere/);
  const there = describeLink('#top', 'Back to top', en.linkPeek, { targetExists: true });
  assert.equal(there.warning, null);
  assert.match(there.before, /A place in this message/);
});

test('a link to another site than the sender\u2019s gets a note', () => {
  assert.equal(siteOf('mail.shop.example.co.uk'), 'example.co.uk');
  assert.equal(siteOf('news.example.com'), 'example.com');
  const other = describeLink('https://parcellink-track.example/x', 'Track', en.linkPeek, { sender: 'jessica@jkp.invid.se' });
  assert.match(other.note, /invid\.se/);
  assert.equal(other.warning, null);
  // The sender's own site, or a part of it: nothing to say.
  assert.equal(describeLink('https://www.example.com/a', 'Read', en.linkPeek, { sender: 'news@mail.example.com' }).note, null);
  // No sender known, or not a web link: no note.
  assert.equal(describeLink('https://other.example/', 'Read', en.linkPeek).note, null);
  assert.equal(describeLink('mailto:a@other.example', 'Write', en.linkPeek, { sender: 'b@example.com' }).note, null);
  // A warning says more; the note isn't added to it.
  assert.equal(describeLink('http://evil.example/', 'facebook.com', en.linkPeek, { sender: 'x@facebook.com' }).note, null);
});

test('an answer in parts: fenced code apart from the text, a fence still open runs to the end', () => {
  assert.deepEqual(fencedParts('Yes:\n\n```\nA: 1\n  B: 2\n```\n\nSo.'), [
    { code: false, text: 'Yes:' },
    { code: true, text: 'A: 1\n  B: 2' },
    { code: false, text: 'So.' },
  ]);
  assert.deepEqual(fencedParts('Plain only.'), [{ code: false, text: 'Plain only.' }]);
  assert.deepEqual(fencedParts('Here:\n```text\nA: 1'), [
    { code: false, text: 'Here:' },
    { code: true, text: 'A: 1' },
  ]);
});

test('a header\u2019s x=address is not made a link; addresses and links still are', () => {
  for (const no of ['header.i=@example.com', 'smtp.mailfrom=ann@example.com', 'mailto:smtp.mailfrom=ann@example.com']) assert.equal(autoLinks(no), false, no);
  for (const yes of ['ann@example.com', 'mailto:ann@example.com', 'https://example.com/?a=b@c', 'example.com']) assert.equal(autoLinks(yes), true, yes);
});

// ---- the sidebar's folder layout

let fid = 0;
const fld = (path, role = null, selectable = true) => ({ id: ++fid, accountId: 1, path, displayName: path.at(-1), role, selectable, total: 0, unread: 0, syncedCount: 0 });
const shape = (nodes) => nodes.map((n) => (n.children.length ? [n.name, shape(n.children)] : n.name));

test('subfolders of Inbox, Archive and the like are shown under them, not under a second one', () => {
  const fs = [
    fld(['Inbox'], 'inbox'),
    fld(['Sent Items'], 'sent'),
    fld(['Archive'], 'archive'),
    fld(['Archive', '2024']),
    fld(['Archive', '2024', 'Q1']),
    fld(['Inbox', 'Follow-up']),
    fld(['Deleted Items'], 'trash'),
    fld(['Deleted Items', 'Old', 'Older']),
    fld(['Projects']),
  ];
  const { roles, tree } = folderLayout(1, fs);
  assert.deepEqual(shape(roles), [['Inbox', ['Follow-up']], 'Sent Items', ['Archive', [['2024', ['Q1']]]], ['Deleted Items', [['Old', ['Older']]]]]);
  assert.deepEqual(shape(tree), ['Projects'], 'no second Archive or Inbox');
  assert.equal(roles[2].children[0].depth, 1, 'one level in');
  assert.equal(roles[3].children[0].folder, null, 'a level only implied');
});

test('a subfolder goes under the nearest special folder above it', () => {
  const fs = [fld(['INBOX'], 'inbox'), fld(['INBOX', 'Junk'], 'junk'), fld(['INBOX', 'Junk', 'Old']), fld(['Work'])];
  const { roles, tree } = folderLayout(1, fs);
  assert.deepEqual(shape(roles), ['INBOX', ['Junk', ['Old']]]);
  assert.deepEqual(shape(tree), ['Work']);
});

test("on a server that keeps every folder under INBOX, those are the tree, not Inbox's subfolders", () => {
  const fs = [fld(['INBOX'], 'inbox'), fld(['INBOX', 'Sent'], 'sent'), fld(['INBOX', 'Trash'], 'trash'), fld(['INBOX', 'Work']), fld(['INBOX', 'Work', 'Clients'])];
  const { roles, tree } = folderLayout(1, fs);
  assert.deepEqual(shape(roles), ['INBOX', 'Sent', 'Trash']);
  assert.deepEqual(shape(tree), [['Work', ['Clients']]]);
  assert.equal(tree[0].depth, 0);
});

test('Gmail looks as before: its own folders hold nothing, labels are the tree', () => {
  const fs = [
    fld(['INBOX'], 'inbox'),
    fld(['[Gmail]'], null, false),
    fld(['[Gmail]', 'Sent Mail'], 'sent'),
    fld(['[Gmail]', 'Trash'], 'trash'),
    fld(['Work']),
    fld(['Work', 'Clients']),
    fld(['Trash', 'Old']),
  ];
  const { roles, tree } = folderLayout(1, fs);
  assert.deepEqual(shape(roles), ['INBOX', 'Sent Mail', 'Trash']);
  assert.deepEqual(shape(tree), [['Trash', ['Old']], ['Work', ['Clients']]], 'a label "Trash/Old" is the user\'s, not under Gmail\'s Trash; no "[Gmail]"');
});

test('`tauri dev` gets the dev icons, merged before the caller\'s own --config', () => {
  const own = '{"identifier":"dev.example.desktop.dev"}';
  assert.deepEqual(tauriArgs(['dev']), ['dev', '--config', devConfig]);
  assert.deepEqual(tauriArgs(['dev', '--config', own]), ['dev', '--config', devConfig, '--config', own]);
});

test('other tauri commands are left alone, so release builds never get the dev icons', () => {
  assert.deepEqual(tauriArgs(['build']), ['build']);
  assert.deepEqual(tauriArgs(['info']), ['info']);
});

test('the dev icons are a full set beside the stable ones, each file there', () => {
  const tauri = new URL('../src-tauri/', import.meta.url);
  const icons = JSON.parse(readFileSync(devConfig, 'utf8')).bundle.icon;
  for (const f of icons) assert.ok(existsSync(new URL(f, tauri)), `${f} exists`);
  assert.deepEqual(readdirSync(new URL('icons-dev/', tauri)).sort(), readdirSync(new URL('icons/', tauri)).sort());
  const stable = JSON.parse(readFileSync(new URL('tauri.conf.json', tauri), 'utf8')).bundle.icon;
  assert.deepEqual(icons, stable.map((f) => f.replace('icons/', 'icons-dev/')), 'the same icons as the stable app');
});

// ------------------------------------------------------------- UI text (#92)

test('t fills holes, numbers as numbers, and picks the plural form for the count', () => {
  const { t } = translator(
    { a: { hi: 'Hi {name}', n: { zero: 'No tags', one: '{count} tag', other: '{count} tags' }, m: { one: 'one of {who}', other: '{count} of {who}' } } },
    'en',
  );
  assert.equal(t('a.hi', { name: 'Jane' }), 'Hi Jane');
  assert.equal(t('a.n', { count: 0 }), 'No tags');
  assert.equal(t('a.n', { count: 1 }), '1 tag');
  assert.equal(t('a.n', { count: 1234 }), `${new Intl.NumberFormat().format(1234)} tags`);
  assert.equal(t('a.m', { count: 3, who: 'John' }), '3 of John', 'no zero form: other');
});

test('a language picks its own plural forms; text it lacks comes from the fallback, a missing key shows as itself', () => {
  const { t } = translator({ n: { one: '{count} étiquette', other: '{count} étiquettes' } }, 'fr', { n: { one: '', other: '' }, only: 'English' });
  assert.equal(t('n', { count: 0 }), '0 étiquette', 'French: 0 is singular');
  assert.equal(t('only'), 'English');
  assert.equal(t('nope'), 'nope');
});

test('parts keeps what isn\'t text where its hole is', () => {
  const { parts } = translator({ x: '{email} · new, {how}' }, 'en');
  const bold = { bold: 'john.doe@example.com' };
  assert.deepEqual(parts('x', { email: bold, how: 'Microsoft sign-in' }), [bold, ' · new, Microsoft sign-in']);
});

test('each translation has only keys English has, each with the same holes, counts where English counts', () => {
  const holes = (leaf) => [...new Set((typeof leaf === 'string' ? [leaf] : Object.values(leaf)).flatMap((s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
  const isCount = (v) => typeof v === 'object' && 'other' in v;
  for (const [name, catalog] of [['da', da], ['de', de], ['zh-CN', zhCN]]) {
    const problems = [];
    let leaves = 0;
    const walk = (theirs, ours, path) => {
      for (const [k, v] of Object.entries(theirs)) {
        const key = path + k;
        const o = ours?.[k];
        if (o === undefined) problems.push(`${key}: not in English`);
        else if (typeof v === 'string' || isCount(v)) {
          leaves++;
          if (typeof v !== typeof o || isCount(v) !== isCount(o)) problems.push(`${key}: ${isCount(o) ? 'a count' : typeof o === 'string' ? 'text' : 'a group'} in English`);
          // A count's holes: those of any of its forms (English's "one" may leave {count} out).
          else if (holes(v).join() !== holes(o).join()) problems.push(`${key}: holes ${holes(v).join(', ') || 'none'}, English ${holes(o).join(', ') || 'none'}`);
          if (isCount(v) && isCount(o) && 'zero' in o && !('zero' in v)) problems.push(`${key}: no zero form, as English has`);
        } else walk(v, o, `${key}.`);
      }
    };
    walk(catalog, en, '');
    assert.deepEqual(problems, [], name);
    assert.ok(leaves > 100, `${name}: ${leaves} texts`);
  }
});

test('the English text has no group named other (that marks a count)', () => {
  const groups = (node, path) => {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v !== 'object') continue;
      if (!('other' in v)) groups(v, `${path}${k}.`);
    }
    assert.ok(!('other' in node) || Object.values(node).every((v) => typeof v === 'string'), path);
  };
  groups(en, '');
});

test('UI text: US spelling, and none inline in a file that uses t() (scripts/ui-text-check.js)', () => {
  assert.deepEqual(uiTextProblems(), []);
});

test('each translation has every text English has, in en.ts\'s order, or lists it as not yet (scripts/i18n-check.js)', async () => {
  assert.deepEqual(await i18nProblems(), []);
});

test('the translations check finds a missing text, one out of order, and a NOT_YET that was done', () => {
  const en = { a: { one: 'One', two: 'Two', count: { one: '{count} day', other: '{count} days' } }, b: 'Bee' };
  assert.deepEqual(catalogProblems('xx', { a: { one: 'Un', two: 'Deux', count: { one: '{count} jour', other: '{count} jours' } }, b: 'Abeille' }, en), []);
  assert.deepEqual(catalogProblems('xx', { a: { one: 'Un', count: { other: '{count} jours' } } }, en), ['xx: a.two: not translated (English: "Two")', 'xx: b: not translated (English: "Bee")']);
  assert.deepEqual(catalogProblems('xx', { a: { one: 'Un' } }, en, ['a.two', 'a.count', 'b']), []);
  assert.deepEqual(catalogProblems('xx', { b: 'Abeille', a: { two: 'Deux', one: 'Un', count: { other: '{count} jours' } } }, en), ['xx: a.two: out of order (en.ts has a.one here)', 'xx: b: out of order (en.ts has a here)']);
  assert.deepEqual(catalogProblems('xx', { a: { one: 'Un', two: 'Deux', count: { other: '{count} jours' } }, b: 'Abeille' }, en, ['b']), ['xx: b: translated, so out of NOT_YET']);
});

test('search: OR, NOT and brackets as the core reads them, AND binding tighter', () => {
  /** The tree in short: words, `#tag`, `is:state`, `-` for NOT, `( … )` AND, `[ … | … ]` OR. */
  const show = (n) =>
    n.kind === 'term'
      ? n.term.field === 'tag' ? `#${n.term.raw}` : n.term.state ? `is:${n.term.state}` : n.term.words.join(' ')
      : n.kind === 'not' ? `-${show(n.node)}`
      : n.kind === 'and' ? `(${n.parts.map(show).join(' ')})` : `[${n.parts.map(show).join(' | ')}]`;
  const tree = (q) => {
    const n = parseTree(q);
    return n && positive(n) ? show(n) : null;
  };
  assert.equal(tree('invoice OR receipt'), '[invoice | receipt]');
  assert.equal(tree('a b OR c'), '[(a b) | c]');
  assert.equal(tree('a AND b OR c AND d'), '[(a b) | (c d)]');
  assert.equal(tree('(a OR b) -(c OR d)'), '([a | b] -[c | d])');
  assert.equal(tree('NOT (a OR b) c'), '(-[a | b] c)');
  assert.equal(tree('a !b'), '(a -b)');
  assert.equal(tree('tag:work OR is:starred'), '[#work | is:starred]');
  assert.equal(tree('from:jane OR from:john'), '[jane | john]');
  // Lowercase or quoted, operators are words.
  assert.equal(tree('invoice or receipt "OR"'), '(invoice or receipt or)');
  // Typing never errs: a missing `)` closes at the end; strays and dangling operators are left out.
  assert.equal(tree('(a OR b'), '[a | b]');
  assert.equal(tree('a) OR b'), '(a b)');
  assert.equal(tree('a OR'), 'a');
  assert.equal(tree('OR a OR OR b'), '[a | b]');
  assert.equal(tree('a NOT'), 'a');
  assert.equal(tree('(subject:"q3 (draft)" OR b)'), '[q3 draft | b]');
  // A branch of only exclusions finds nothing; a state's NOT is a state.
  assert.equal(tree('-draft'), null);
  assert.equal(tree('invoice OR -newsletter'), null);
  assert.equal(tree('-is:read'), '-is:read');
  assert.equal(tree('AND OR NOT'), null);
  // The words marked: not those under a NOT.
  assert.deepEqual(parseQuery('(invoice OR receipt) -(spam OR -ham)').map((t) => [t.words.join(' '), t.neg]), [['invoice', false], ['receipt', false], ['spam', true], ['ham', false]]);
  assert.equal(String(highlightRegex('invoice OR receipt -draft')), String(/(^|[^\p{L}\p{N}])(invoice|receipt)/giu));
});

test('is: and has: terms are states, not words; one search doesn\'t know is text', () => {
  const t = parseQuery('invoice -is:read HAS:Attachments is:important');
  assert.deepEqual(t.map((x) => [x.field, x.state ?? null, x.neg]), [['any', null, false], ['state', 'read', true], ['state', 'attachment', false], ['any', null, false]]);
  assert.deepEqual(t[3].words, ['is', 'important']);
});

test("emoji: each once in its category, found by a word's start, the name's matches first", () => {
  for (const c of EMOJI) {
    const seen = c.list.map((x) => x.e);
    assert.equal(new Set(seen).size, seen.length, `a duplicate in ${c.id}`);
    for (const x of c.list) assert.match(x.w, /^[a-z0-9+-]+( [a-z0-9+-]+)*$/, `${x.e}'s words`);
  }
  assert.deepEqual(searchEmoji('  '), []);
  assert.equal(searchEmoji('thumbs')[0].e, '👍');
  assert.deepEqual(searchEmoji('red he').map((x) => x.e), ['❤️']);
  // "party" names 🥳's party face; 🎉 is a party popper, 🎈 a balloon found by it.
  assert.deepEqual(searchEmoji('party').map((x) => x.e), ['🥳', '🎉', '🎈']);
  assert.deepEqual(searchEmoji('PARTY POP').map((x) => x.e), ['🎉']);
  // In two categories, found once.
  assert.equal(searchEmoji('christmas').length, 1);
  assert.deepEqual(searchEmoji('zzzzqq'), []);
});

test('emoji by name: each has one of its own, that brings it back', () => {
  const all = [...new Set(EMOJI.flatMap((c) => c.list).map((x) => x.e))];
  for (const e of all) {
    const name = emojiName(e);
    assert.match(name, /^[a-z0-9_+-]+$/, `${e}'s name`);
    assert.equal(namedEmoji(`:${name}:`)?.e, e, `:${name}: is ${e}`);
  }
  const named = (s) => namedEmoji(s)?.e;
  assert.equal(named('Thanks :+1:'), '👍');
  assert.equal(named('Thanks :thumbs_up:'), '👍');
  assert.equal(named(':Tada:'), '🎉', 'any case');
  assert.equal(named('👍:tada:'), '🎉', 'right after another');
  assert.equal(named('❤️:tada:'), '🎉', 'right after another');
  assert.equal(named(':nothing_like_it:'), undefined);
  assert.equal(named('a:wink:'), undefined, 'inside a word');
  assert.deepEqual(namedEmoji('Hi :wink:'), { e: '😉', at: 3 });
});

test('emoji by name: what counts as a name being typed', () => {
  assert.deepEqual(typedEmoji('See you :win'), { name: 'win', at: 8 });
  assert.deepEqual(typedEmoji(':Win'), { name: 'win', at: 0 });
  assert.deepEqual(typedEmoji('(:+1'), { name: '+1', at: 1 });
  for (const s of ['', ':', ':w', 'at 10:30', 'at :30', 'https://ex', 'Note:call', 'Note: call', ':)', ':D', ':-)', '::win', ':win ', ':wink:', ':100'])
    assert.equal(typedEmoji(s), null, `"${s}"`);
});

test('emoji by name: the likeliest first', () => {
  const first = (q) => suggestEmoji(q)[0]?.e;
  assert.equal(first('win'), '😉');
  assert.equal(first('heart'), '❤️');
  assert.equal(first('he'), '❤️');
  assert.equal(first('thumbs'), '👍');
  assert.equal(first('+1'), '👍');
  assert.equal(first('check'), '✅');
  assert.equal(first('up_arr'), '⬆️');
  assert.equal(first('celebr'), '🥳', "by another of its words");
  assert.deepEqual(suggestEmoji('party')[0], { e: '🥳', name: 'party' }, 'shown by the name it was found by');
  assert.equal(suggestEmoji('s').length, 6);
  assert.deepEqual(suggestEmoji('zzzzqq'), []);
  assert.deepEqual(suggestEmoji('__'), []);
});

test('quotes: a "-- " signature under the quote still folds it, shown under the pill; writing there does not (#20)', () => {
  const quote = '> Please vote on releasing Example Widgets 2.0.\n>\n> The vote is open for at least 72 hours.\n>\n> Jane';
  let r = analyzePlain(`+1\n\nJim\n\nOn Tue, Dec 8, 2026 at 4:47 PM Jane Doe <jane.doe@example.com> wrote:\n${quote}\n\n\n-- \nJim Doe | jim.doe@example.net\n`);
  assert.ok(r.collapsed, r.reason);
  assert.deepEqual(r.tail.map((n) => n.text), ['-- \nJim Doe | jim.doe@example.net']);
  // A mailing list's footer under the quote (a rule, a few lines): folds too, the footer shown.
  r = analyzePlain(`+1\n\nOn Tue Jane Doe wrote:\n${quote}\n\n${'-'.repeat(69)}\nTo unsubscribe, e-mail: dev-unsubscribe@lists.example.org\nFor additional commands, e-mail: dev-help@lists.example.org\n`);
  assert.ok(r.collapsed, r.reason);
  // A rule, then a long answer: writing, never folded.
  r = analyzePlain(`See below.\n\nOn Tue Jane Doe wrote:\n${quote}\n\n${'-'.repeat(30)}\n${'My answer, at length. '.repeat(8)}\n`);
  assert.equal(r.collapsed, null);
  // Written under the quote, then signed: an answer below it, never folded.
  r = analyzePlain(`See below.\n\nOn Tue Jane Doe wrote:\n${quote}\n\nAgreed, ship it.\n\n-- \nJim\n`);
  assert.equal(r.collapsed, null);
  // An attribution broken in two inside the address: all of it goes behind the pill.
  r = analyzePlain(`+1\n\nOn Tue, Dec 8, 2026 at 4:47 PM Jane Doe via dev <\ndev@lists.example.org> wrote:\n\n${quote}\n`);
  assert.equal(r.collapsed[0].text, 'On Tue, Dec 8, 2026 at 4:47 PM Jane Doe via dev <\ndev@lists.example.org> wrote:');
  assert.equal(r.head.map((n) => n.text).join('').trim(), '+1');
  // A line ending a sentence above an attribution stays with the reply.
  r = analyzePlain(`Thanks, that helps.\nOn Tue Jane Doe wrote:\n${quote}\n`);
  assert.equal(r.collapsed[0].text, 'On Tue Jane Doe wrote:');
});

// ------------------------------------------------------------- swiping a row

/** The wheel events of a swipe: `n` of them, `dx` and `dy` each, `gap` ms apart from `at`. */
const wheel = (s, n, dx, dy, at = 0, gap = 16) => {
  for (let i = 0; i < n; i++) s = swipeStep(s, dx, dy, at + i * gap);
  return s;
};
test('a swipe is sideways scrolling, and the row follows it', () => {
  const s = wheel(newSwipe(), 3, 10, 0);
  assert.equal(s.axis, 'x');
  assert.equal(swipeSide(s), 'left', 'scrolled right: the content moved left with the fingers');
  assert.ok(swipeOffset(s, 400) < 0, 'the row follows to the left');
  assert.equal(swipeSide(wheel(newSwipe(), 12, -10, 0)), 'right');
  assert.ok(Math.abs(swipeOffset(wheel(newSwipe(), 80, 20, 0), 400) + 200) < 1e-6, 'and goes no further than where the bar is full (half the row)');
});

test('scrolling up and down, even with a little sideways, is not a swipe', () => {
  const s = wheel(newSwipe(), 30, 3, 20);
  assert.equal(s.axis, 'y');
  assert.equal(swipeSide(s), null);
  assert.equal(swipePast(s, 400), false);
  assert.equal(swipeOffset(s, 400), 0);
});

test('the swipe acts when the bar is full, however fast or slow: only the distance counts', () => {
  // Half of a 400 px row: 200 px.
  assert.equal(swipePast(wheel(newSwipe(), 39, 5, 0, 0, 40), 400), false, '195 px, slowly');
  assert.equal(swipePast(wheel(newSwipe(), 40, 5, 0, 0, 40), 400), true, '200 px, slowly');
  assert.equal(swipePast(wheel(newSwipe(), 5, 40, 0, 0, 4), 400), true, '200 px, at once');
  assert.equal(swipePast(wheel(newSwipe(), 5, 30, 0, 0, 4), 400), false, '150 px, at once');
  assert.ok(swipeProgress(wheel(newSwipe(), 20, 5, 0, 0, 40), 400) === 0.5);
  assert.equal(swipeProgress(wheel(newSwipe(), 80, 5, 0, 0, 40), 400), 1);
});

test('going back takes the row back: stopping and going on is the same swipe', () => {
  let s = wheel(newSwipe(), 30, 5, 0, 0, 16);
  assert.equal(swipePast(s, 400), false);
  // Back toward where it began.
  s = wheel(s, 20, -5, 0, 500, 16);
  assert.ok(Math.abs(s.x - 50) < 1e-6);
  // Held still for half a second (fingers down, nothing sent), then on: the same swipe.
  const held = swipeStep(s, 5, 0, 500 + 20 * 16 + 500);
  assert.equal(held.began, false);
  assert.equal(held.x, s.x + 5);
  // Left alone for good, it is over, and the next is a new one.
  assert.equal(swipeStep(s, 5, 0, 500 + 20 * 16 + 800).began, true);
  assert.ok(swipeWait(s) >= 700);
  assert.ok(swipeWait(wheel(newSwipe(), 30, 3, 20)) < 700, 'up and down is over sooner');
});

test('a swipe begun while the last one’s momentum goes on is a new one', () => {
  let s = { ...wheel(newSwipe(), 12, 20, 0, 0, 8), done: true };
  s = { ...s, last: 18 };
  const before = s.x;
  // The tail goes on, and changes nothing.
  s = swipeStep(s, 10, 0, 120);
  assert.equal(s.done, true);
  assert.equal(s.x, before);
  assert.equal(s.began, false);
  // A step much larger than the last: someone swiping again, right away.
  const again = swipeStep(s, 30, 0, 130);
  assert.equal(again.began, true);
  assert.equal(again.done, false);
  assert.equal(again.x, 30);
  // The other way round too.
  assert.equal(swipeStep(s, -6, 0, 130).began, true);
  // And after a pause, as ever.
  assert.equal(swipeStep(s, 2, 0, 600).began, true);
});

test('the end of a momentum tail, its steps jumping about by a pixel or two, is not a new swipe', () => {
  let s = { ...wheel(newSwipe(), 12, 20, 0, 0, 8), done: true, last: 1 };
  for (const [dx, at] of [[1, 100], [3, 116], [1, 132], [5, 148], [2, 164], [-2, 180], [-5, 196]]) {
    s = swipeStep(s, dx, 0, at);
    assert.equal(s.began, false, `a step of ${dx}`);
    assert.equal(s.done, true);
  }
});

test('where the fingers lifting is known, it acts by how far it went, or how fast', () => {
  // Half of a 400 px row: 200 px.
  const slow = (n) => wheel(newSwipe(), n, 5, 0, 0, 40);
  assert.equal(swipeActsOnLift(slow(34), 400), false, '170 px, slowly (and 15 px more at its speed)');
  assert.equal(swipeActsOnLift(slow(40), 400), true, '200 px, slowly');
  // A third of the way, slowly or slowing down: no. At speed: yes.
  assert.equal(swipeActsOnLift(slow(27), 400), false, '135 px, slowly');
  const flick = wheel(newSwipe(), 6, 22, 0, 0, 10);
  assert.ok(swipeSpeed(flick) > 1.5, 'about 2 px/ms');
  assert.equal(swipeActsOnLift(flick, 400), true, '132 px at 2 px/ms');
  const slowed = wheel(flick, 8, 1, 0, 60 + 10, 16);
  assert.equal(swipeActsOnLift(slowed, 400), false, 'the same, slowed down before lifting');
  // Hardly anywhere, however fast: no. And a burst of events at once isn't fast.
  assert.equal(swipeActsOnLift(wheel(newSwipe(), 3, 8, 0, 0, 2), 400), false);
  assert.equal(swipeSpeed(wheel(newSwipe(), 5, 20, 0, 0, 1)), 0);
  // Held as long as anyone likes, with the word for the fingers lifting.
  const held = swipeStep(wheel(newSwipe(), 10, 5, 0, 0, 16), 5, 0, 3000, 4000);
  assert.equal(held.began, false);
  assert.equal(swipeOffset(wheel(newSwipe(), 80, 20, 0), 400, 0.5, true) + 340 < 1e-6, true, 'and goes further than the bar is full');
});

test('wheel lines and pages are taken as pixels', () => {
  assert.deepEqual(wheelPixels({ deltaX: 2, deltaY: 1, deltaMode: 1 }), [32, 16]);
  assert.deepEqual(wheelPixels({ deltaX: 1, deltaY: 0, deltaMode: 2 }, 500), [500, 0]);
  assert.deepEqual(wheelPixels({ deltaX: 3, deltaY: 4, deltaMode: 0 }), [3, 4]);
});

// ------------------------------------------------------------- a conversation as a chat (#131)

test('chat: a reply shows only what it adds, its quote found by comparing it with the conversation', () => {
  const first = 'Are you still up for the farmers market on Saturday?\n\nJane';
  // Plain text, "> " quotes under "On … wrote:".
  const plain = `How about 9?\n\nJane\n\nOn Thu, Dec 9, 2026, John Doe <john.doe@example.com> wrote:\n> Absolutely! What time?\n>\n> ${first.split('\n').join('\n> ')}`;
  assert.deepEqual(newText(plain, [first, 'Absolutely! What time?']), { text: 'How about 9?', own: 'How about 9?\n\nJane', cut: true });
  // An attribution broken over two lines, in another language: told by its shape, not its words.
  const two = `Ja, gerne!\n\nAm Do., 9. Dez. 2026 um 10:12 schrieb Jane Doe <\njane.doe@example.com>:\n> ${first.split('\n').join('\n> ')}`;
  assert.equal(newText(two, [first]).text, 'Ja, gerne!');
  // Outlook: a rule, the header block, the earlier text unmarked.
  const outlook = `Sounds good.\n\n________________________________\nFrom: Jane Doe <jane.doe@example.com>\nSent: Thursday, December 9, 2026 10:12 AM\nTo: John Doe\nSubject: Saturday\n\n${first}`;
  assert.equal(newText(outlook, [first]).text, 'Sounds good.');
  // A "-- " signature.
  assert.equal(newText('See you then.\n\n-- \nJohn Doe\nDoe Works', []).text, 'See you then.');
  // Nothing quoted: as it is; a short line said before ("Thanks!") isn't taken for a quote.
  assert.deepEqual(newText('Thanks!', ['Thanks!']), { text: 'Thanks!', own: 'Thanks!', cut: false });
  // Written between the quoted lines: those stay (they're what it answers); the rest goes.
  const inline = `> Can we start early?\nYes, 7:30.\n> And bring snacks?\nOf course.\n\n> I need to be back by 2.\n> Jane`;
  assert.equal(newText(inline, ['Can we start early?\nAnd bring snacks?\nI need to be back by 2.\nJane']).text, '> Can we start early?\nYes, 7:30.\n> And bring snacks?\nOf course.');
  // Only a quote: the whole text rather than nothing.
  assert.equal(newText('> Are you still up for the farmers market on Saturday?', [first]).text, '> Are you still up for the farmers market on Saturday?');
});

test("chat: a signature under its writer's name and a sign-off goes, where it isn't learned", () => {
  const signed = 'Hi John,\n\nCould you bring the tomato seeds?\n\nMed venlig hilsen\nJane Doe\nVolunteer coordinator\nPhone: +1 555 0100\nwww.example.org';
  assert.equal(withoutSignOff(signed, 'Jane Doe'), 'Hi John,\n\nCould you bring the tomato seeds?');
  // The first name will do, and a short line ending with a comma is a sign-off too.
  assert.equal(withoutSignOff('See you there.\n\nThanks.\nJane', 'Jane Doe'), 'See you there.');
  assert.equal(withoutSignOff('See you there.\nCheers,\nJane Doe', 'Jane Doe'), 'See you there.');
  // Above the name but not a sign-off: what was written, kept.
  assert.equal(withoutSignOff('Got it.\nSee you at 9.\nJane', 'Jane Doe'), 'Got it.\nSee you at 9.');
  // Never the first line, nor someone else's name, nor with a long line under it (a paragraph).
  assert.equal(withoutSignOff('Jane\nis here', 'Jane Doe'), 'Jane\nis here');
  assert.equal(withoutSignOff('Ask him.\nRegards\nJim Doe', 'Jane Doe'), 'Ask him.\nRegards\nJim Doe');
  const long = `Hi.\nJane\n${'word '.repeat(50)}`;
  assert.equal(withoutSignOff(long, 'Jane Doe'), long);
  assert.equal(withoutSignOff('Hi.\nJane', ''), 'Hi.\nJane');
  // A name that doesn't close the message is what was written: in a list, or as an answer.
  assert.equal(withoutSignOff('Who is coming?\nJane\nJim\nJohn', 'Jane Doe'), 'Who is coming?\nJane\nJim\nJohn');
  assert.equal(withoutSignOff('Who will drive?\n\nJane\n\nI can take four people.', 'Jane Doe'), 'Who will drive?\n\nJane\n\nI can take four people.');
  // A P.S. under the signature stays.
  assert.equal(withoutSignOff('See you Saturday.\n\nThanks,\nJane\nPhone: +1 555 0100\n\nP.S. Bring the tickets!', 'Jane Doe'), 'See you Saturday.\n\nP.S. Bring the tickets!');
});

test('chat: a quote header without colons, under a rule, goes with the quote', () => {
  // As eM Client writes it: "------ Original Message ------", then "From", "To", "Date", "Subject".
  const first = 'Could you bring the tomato seeds on Thursday?';
  const reply = [
    'Sure, two packets.',
    '',
    '------ Original Message ------',
    '',
    'From "Jane Doe" <jane.doe@example.com>',
    '',
    'To "John Doe" <john.doe@example.com>',
    '',
    'Date 12/10/2026 09:26:21',
    '',
    'Subject Seed library',
    '',
    `>${first}`,
  ].join('\n');
  assert.deepEqual(newText(reply, [first]), { text: 'Sure, two packets.', own: 'Sure, two packets.', cut: true });
  // A rule in what was written, with lines under it that aren't a header, isn't one.
  const notes = 'Agenda\n-----\nSeeds\nTools\nCompost\nSoil\nWater\nSun\nRain\n\n> ' + first;
  assert.equal(newText(notes, [first]).text, 'Agenda\n-----\nSeeds\nTools\nCompost\nSoil\nWater\nSun\nRain');
});

test('chat: a reply of only an emoji (one to three) is a reaction', () => {
  for (const [text, want] of [
    ['👍', '👍'],
    ['  ❤️ ', '❤️'],
    ['👍🏽', '👍🏽'],
    ['👨‍👩‍👧', '👨‍👩‍👧'],
    ['🇩🇰', '🇩🇰'],
    ['😂 😂', '😂😂'],
    ['🎉🎉🎉', '🎉🎉🎉'],
  ]) assert.equal(reactionEmoji(text), want, text);
  for (const text of ['👍 Sounds good', 'Thanks 🙏', '🎉🎉🎉🎉', '12', 'OK', '', ':)']) assert.equal(reactionEmoji(text), null, text);
  // From the snippet, before the text is read: emoji first, whatever follows (the quote).
  assert.equal(mayBeReaction('👍 On Tue, Jane wrote:'), true);
  assert.equal(mayBeReaction('❤️'), true);
  assert.equal(mayBeReaction('Sounds good 👍'), false);
  assert.equal(mayBeReaction(null), false);
});

test('chat formatting (#173): marks typed become formatting only at a word’s edges, never in code, links or addresses', () => {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = (l) => formatHtml(marksFormat(l), esc);
  for (const [line, want] of [
    ['*bold* and _it_ and ~gone~', '<b>bold</b> and <i>it</i> and <s>gone</s>'],
    ['*_both_*', '<b><i>both</i></b>'],
    ['end with *bold*.', 'end with <b>bold</b>.'],
    ['(_aside_)', '(<i>aside</i>)'],
    ['`a*b*c` and `x_y_z`', '<code>a*b*c</code> and <code>x_y_z</code>'],
    ['see *https://example.com/a_b_c* now', 'see <b>https://example.com/a_b_c</b> now'],
    ['https://example.com/_x_ ok', 'https://example.com/_x_ ok'],
    ['mail john_doe@example.com _soon_', 'mail john_doe@example.com <i>soon</i>'],
    ['2*3*4, snake_case_name, a * b, * not *', '2*3*4, snake_case_name, a * b, * not *'],
    ['un*fin*ished', 'un*fin*ished'],
    ['1 < 2 & *3 > 2*', '1 &lt; 2 &amp; <b>3 &gt; 2</b>'],
  ]) assert.equal(html(line), want, line);
  // Typed again (Edit): as it was.
  for (const line of ['*bold* and _it_ and ~gone~ and `x*y`', '2*3*4 snake_case']) assert.equal(formatMarks(marksFormat(line)), line);
  // Tags that close out of order still nest.
  assert.equal(formatHtml(`${FORMAT.b}a${FORMAT.i}b${FORMAT.b}c${FORMAT.i}`, esc), '<b>a<i>b</i></b><i>c</i>');
  assert.deepEqual(formatRuns(`a ${FORMAT.b}b${FORMAT.b} c`), [{ text: 'a ', styles: [] }, { text: 'b', styles: ['b'] }, { text: ' c', styles: [] }]);
  assert.equal(unformatted(marksFormat('*x* _y_')), 'x y');
});

test('chat formatting (#173): a quote is found whether the formatting is on the quoted side or the quoting one', () => {
  const b = (s) => FORMAT.b + s + FORMAT.b;
  // A plain-text reply quoting a formatted message.
  const plainReply = newText('Sure, see you there\n\nOn Mon, Jane wrote:\n> Lunch at noon tomorrow, by the river?', [`Lunch at ${b('noon')} tomorrow, by the river?`]);
  assert.equal(plainReply.text, 'Sure, see you there');
  // A formatted reply (an Outlook header in bold) quoting a plain one.
  const formattedReply = newText(`${b('Sure')}, see you there\n\n${b('From:')} Jane Doe\n${b('Sent:')} Monday\n\nLunch at noon tomorrow, by the river?`, ['Lunch at noon tomorrow, by the river?']);
  assert.equal(formattedReply.text, `${b('Sure')}, see you there`);
  // A signature learned whether or not it's bold.
  assert.deepEqual(commonTail([`Hi\n${b('Jane Doe')}`, 'Thanks\nJane Doe']).map(unformatted), ['Jane Doe']);
  assert.equal(withoutTail(`Deal\n${b('Jane Doe')}`, ['Jane Doe']), 'Deal');
  assert.equal(reactionEmoji(b('👍')), '👍');
});

test('chat formatting (#173): ⌘B, ⌘I and ⌘⇧X put the selection in marks, or take them away', () => {
  const apply = (value, start, end, st) => {
    const r = toggleMark(value, start, end, st);
    const v = value.slice(0, r.from) + r.insert + value.slice(r.to);
    return [v, v.slice(r.start, r.end)];
  };
  assert.deepEqual(apply('Plain loud', 6, 10, 'b'), ['Plain *loud*', 'loud']);
  assert.deepEqual(apply('Plain *loud*', 7, 11, 'b'), ['Plain loud', 'loud']);
  assert.deepEqual(apply('Plain *loud*', 6, 12, 'b'), ['Plain loud', 'loud']);
  // Spaces at the selection's ends stay outside the marks.
  assert.deepEqual(apply('Plain loud ', 5, 11, 'i'), ['Plain _loud_ ', 'loud']);
  assert.deepEqual(apply('Plain', 5, 5, 's'), ['Plain~~', '']);
});

test('chat: an edit that ends as the message it edits keeps its end (#149)', () => {
  const old = 'Here are the numbers:\n\nacct 4 141\n\nShould I try it again, or would you rather it cleaned up?';
  // As this app sends one: what it changes quoted above, ✏️ and the new text, its last paragraph unchanged.
  const edit = `> ${old.split('\n').join('\n> ')}\n\n\u270F\uFE0F Here are the numbers:\n\nacct 4 141 (all synced)\n\nShould I try it again, or would you rather it cleaned up?`;
  const n = newText(edit, [old]);
  assert.match(n.text, /\u270F\uFE0F Here are the numbers:\n\nacct 4 141 \(all synced\)\n\nShould I try it again, or would you rather it cleaned up\?$/);
  assert.equal(n.cut, false);
  // A marked quote under it still goes.
  const quoted = `${edit}\n\nOn Monday, Jane Doe wrote:\n> Earlier words that are long enough`;
  assert.match(newText(quoted, [old]).text, /would you rather it cleaned up\?$/);
  // An ordinary reply's quote of the message before is still left out.
  assert.equal(newText(`Sure.\n\n${old}`, [old]).text, 'Sure.');
});

test('chat code blocks: lines between ``` lines in the box, a block in the bubble, and back as typed for Edit', () => {
  // Enter is a new line in a block not closed yet, and sends after it's closed.
  assert.equal(inCodeBlock('Run:\n```'), true);
  assert.equal(inCodeBlock('Run:\n```sh\nls'), true);
  assert.equal(inCodeBlock('Run:\n```\nls\n```'), false);
  assert.equal(inCodeBlock('Plain'), false);
  // ``` with other words on its line is text: no block opened or closed by it, and nothing lost.
  assert.equal(inCodeBlock('```ls -l```'), false);
  assert.deepEqual(fencedParts('Try:\n```ls -l```\nthen this'), [{ code: false, text: 'Try:\n```ls -l```\nthen this' }]);
  assert.equal(inCodeBlock('```\nls\n``` and then'), true);
  assert.deepEqual(fencedParts('```\nls\n``` and then'), [{ code: true, text: 'ls\n``` and then' }]);
  // A bubble's text: each line of a block marked, blank ones too; it's drawn as one block.
  const text = `Run:\n${CODE_LINE}ls  -l\n${CODE_LINE}\n${CODE_LINE}cd ..\nDone.`;
  assert.deepEqual(codeParts(text), [{ text: 'Run:' }, { code: 'ls  -l\n\ncd ..' }, { text: 'Done.' }]);
  // Edit gives the fences back; compared, the marks aren't there.
  assert.equal(formatMarks(text), 'Run:\n```\nls  -l\n\ncd ..\n```\nDone.');
  assert.equal(formatMarks(`${CODE_LINE}x`), '```\nx\n```');
  // As the bubble reads it, paragraphs a blank line apart: not those next to the block.
  assert.equal(formatMarks(`Run:\n\n${CODE_LINE}ls\n\nDone.\n\nBye.`), 'Run:\n```\nls\n```\nDone.\n\nBye.');
  assert.equal(unformatted(text), 'Run:\nls  -l\n\ncd ..\nDone.');
});

test('chat: an edit’s text, and whether a bubble’s text reads as one (#149)', () => {
  assert.equal(editText('\u270F\uFE0F Lunch at 1?'), 'Lunch at 1?');
  assert.equal(editText(' \u270F Lunch at 1?'), 'Lunch at 1?');
  assert.equal(readsAsEdit('\u270F\uFE0F Lunch at 1?'), true);
  assert.equal(readsAsEdit('\n\u270F Lunch at 1?'), true);
  assert.equal(readsAsEdit('Lunch at 1? \u270F\uFE0F'), false);
  assert.equal(readsAsEdit('Lunch at 1?'), false);
});

test('chat: a sender’s signature is what all their messages end with', () => {
  const tail = commonTail(['How about 9?\n\nJane', 'Deal!\nJane', 'Hi John,\n\nAre you up for it?\n\nJane']);
  assert.deepEqual(tail, ['Jane']);
  assert.equal(withoutTail('Hi John,\n\nAre you up for it?\n\nJane', tail), 'Hi John,\n\nAre you up for it?');
  // Never all of a message, and nothing from a single one.
  assert.equal(withoutTail('Jane', tail), 'Jane');
  assert.deepEqual(commonTail(['Only one\nJane']), []);
  assert.deepEqual(commonTail(['Yes\nJane', 'No\nJ.']), []);
});

test('chat: a signature under the quote is set aside first, and a reply said before is still the reply', () => {
  const call = 'Please vote on releasing Example Widgets 2.0. The vote is open for 72 hours.\n\nJane';
  const jim = `+1\n\nJim\n\nOn Tue, Dec 8, 2026 at 4:47 PM Jane Doe <jane.doe@example.com> wrote:\n> ${call.split('\n').join('\n> ')}`;
  // A reply on top, the quote, and the "-- " signature at the very bottom (a mailing list's usual).
  const john = `+1, tested on Linux.\n\nJohn\n\nOn Wed, Dec 9, 2026 at 9:02 AM Jim Doe <jim.doe@example.net> wrote:\n> ${jim.split('\n').join('\n> ')}\n\n\n-- \nJohn Doe | Example Corp | www.example.com`;
  assert.equal(newText(john, [call, jim]).text, '+1, tested on Linux.\n\nJohn');
  // "+1" and the name both said before: the reply is still "+1" (only the sign-off under it goes).
  const again = `+1\n\nJim\n\nOn Thu, Dec 10, 2026 at 8:00 AM John Doe <john.doe@example.com> wrote:\n> ${john.split('\n').join('\n> ')}\n\n-- \nJim Doe | jim.doe@example.net`;
  assert.equal(newText(again, [call, jim, john]).text, '+1');
});

test('chat: pictures stay where they were written, go with a quote, and a logo every message ends with is a signature', () => {
  const pic = pictureLine('data:image/png;base64,AAAA');
  const logo = pictureLine('data:image/png;base64,LOGO');
  assert.match(pic, PICTURE);
  assert.equal(pictureLine('data:image/png;base64,AAAA'), pic, 'the same picture, the same line');
  assert.notEqual(logo, pic);
  const first = 'Here is the trail we talked about, it starts at the lake';
  // Its own picture kept; the quote's copy of the earlier one left out with the quote.
  const reply = `Looks great!\n${pic}\n\nOn Sun, Jim Doe <jim.doe@example.net> wrote:\n> ${first}\n> ${pic}`;
  assert.equal(newText(reply, [`${first}\n${pic}`]).text, `Looks great!\n${pic}`);
  // The quote's header seen before (another reply quoted the same message): the reply's own
  // picture, above it, is still the reply's. A quote's unmarked copy of an earlier one still goes.
  const said = `On Sun, Jim Doe <jim.doe@example.net> wrote:\n> ${first}`;
  assert.equal(newText(`Looks great!\n\n${pic}\n\n${said}`, [`👍\n\n${said}`]).text, `Looks great!\n\n${pic}`);
  assert.equal(newText(`Looks great!\n\n${logo}\n${first}`, [`${first}\n${logo}`]).text, 'Looks great!');
  // A picture alone at the end, nothing quoted: kept.
  assert.equal(newText(`Sunset:\n\n${pic}`, [first]).text, `Sunset:\n\n${pic}`);
  // The same logo under every message: the sender's signature.
  const tail = commonTail([`Hi\n\nJim\n${logo}`, `Bye\n\nJim\n${logo}`]);
  assert.deepEqual(tail, ['Jim', logo]);
  assert.equal(withoutTail(`Hi\n\nJim\n${logo}`, tail), 'Hi');
});

test('chat: a conversation reads like a chat between two to four people taking turns', () => {
  assert.equal(chatLike(['jane@example.com', 'john@example.com', 'jane@example.com']), true);
  assert.equal(chatLike(['jane@example.com', 'john@example.com']), false, 'too short');
  assert.equal(chatLike(['news@example.com', 'news@example.com', 'news@example.com']), false, 'one person');
  assert.equal(chatLike(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com']), false, 'too many');
});

test("an email's queries on its frame's height are answered for a frame as tall as its content", () => {
  // A phone held sideways: never (the frame is as tall as the message); upright: always.
  assert.equal(tallMedia('screen and (max-width: 767px) and (orientation: landscape)'), 'screen and (max-width: 767px) and (max-width: 0px)');
  assert.equal(tallMedia('(orientation:portrait)'), '(min-width: 0px)');
  // Taller than any max-height, as tall as any min-height, narrower than tall.
  assert.equal(tallMedia('(max-height: 500px), (min-height:300px)'), '(max-width: 0px), (min-width: 0px)');
  assert.equal(tallMedia('(min-aspect-ratio: 4/3) and (MAX-ASPECT-RATIO: 16/9)'), '(max-width: 0px) and (min-width: 0px)');
  // The width, and the screen's own height, as they are.
  assert.equal(tallMedia('screen and (max-width:600px) and (max-device-height: 800px)'), 'screen and (max-width:600px) and (max-device-height: 800px)');
  const html = `<style>.a{color:red}@media screen and (max-width: 767px) and (orientation: landscape){.t{width:360px}}</style><style media="(orientation: landscape)">.u{}</style><p>orientation: landscape</p>`;
  assert.equal(
    tallFrameMedia(html),
    `<style>.a{color:red}@media screen and (max-width: 767px) and (max-width: 0px){.t{width:360px}}</style><style media="(max-width: 0px)">.u{}</style><p>orientation: landscape</p>`,
  );
});

// The release scripts (.github/): what CI writes for the updates and the release's notes.
const LINUX_FILES = ['Email_0.1.9_amd64.deb', 'Email-0.1.9-1.x86_64.rpm', 'Email_0.1.9_amd64.AppImage', 'Email_0.1.9_arm64.deb', 'Email-0.1.9-1.aarch64.rpm', 'Email_0.1.9_aarch64.AppImage'];

test('latest.json hands each Linux architecture its own files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sigs-'));
  try {
    for (const f of LINUX_FILES) writeFileSync(join(dir, `${f}.sig`), `sig of ${f}`);
    const out = JSON.parse(execFileSync('node', ['../.github/latest-json.js', dir, '0.1.9', 'abc1234', 'https://x'], { encoding: 'utf8' }));
    const file = (key) => out.platforms[key]?.url.replace('https://x/', '');
    assert.equal(file('linux-x86_64-deb'), 'Email_0.1.9_amd64.deb');
    assert.equal(file('linux-x86_64-rpm'), 'Email-0.1.9-1.x86_64.rpm');
    assert.equal(file('linux-x86_64-appimage'), 'Email_0.1.9_amd64.AppImage');
    assert.equal(file('linux-aarch64-deb'), 'Email_0.1.9_arm64.deb');
    assert.equal(file('linux-aarch64-rpm'), 'Email-0.1.9-1.aarch64.rpm');
    assert.equal(file('linux-aarch64-appimage'), 'Email_0.1.9_aarch64.AppImage');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('while a build before’s files are still on the release, latest.json names this one’s, macOS’s included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sigs-'));
  try {
    for (const v of ['0.1.8', '0.1.9', '0.1.90']) for (const f of [`Email_${v}_amd64.deb`, `Email-${v}-1.x86_64.rpm`, `Email_${v}_universal.app.tar.gz`, `Email_${v}_x64-setup.exe`]) writeFileSync(join(dir, `${f}.sig`), `sig of ${f}`);
    writeFileSync(join(dir, 'Email.app.tar.gz.sig'), 'an older one');
    const out = JSON.parse(execFileSync('node', ['../.github/latest-json.js', dir, '0.1.9', 'abc1234', 'https://x'], { encoding: 'utf8' }));
    for (const p of Object.values(out.platforms)) {
      assert.match(p.url, /[_-]0\.1\.9[_-]/);
      assert.equal(p.signature, `sig of ${p.url.replace('https://x/', '')}`);
    }
    assert.equal(out.platforms['darwin-aarch64'].url, 'https://x/Email_0.1.9_universal.app.tar.gz');
    assert.deepEqual(Object.keys(out.platforms).length, 8);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the older files leave the release: all but this build’s, and the newest of a kind it has none of', () => {
  const old = (names, version = '0.1.10') =>
    execFileSync('node', ['../.github/old-files.js', version], { encoding: 'utf8', input: JSON.stringify({ assets: names.map((name) => ({ name })) }) }).split('\n').filter(Boolean).sort();
  const of = (v) => [`Email_${v}_amd64.deb`, `Email_${v}_amd64.deb.sig`, `Email_${v}_arm64.deb`, `Email-${v}-1.x86_64.rpm`, `Email_${v}_universal.dmg`, `Email_${v}_x64_en-US.msi`, `Email_${v}_universal.app.tar.gz`];
  assert.deepEqual(old([...of('0.1.8'), ...of('0.1.9'), ...of('0.1.10'), 'latest.json']), [...of('0.1.8'), ...of('0.1.9')].sort());
  assert.deepEqual(old([...of('0.1.10'), 'latest.json', 'notes.txt']), []);
  // Its Flatpak didn't build for one architecture: the newest there is stays.
  assert.deepEqual(old(['Email_0.1.8_aarch64.flatpak', 'Email_0.1.9_aarch64.flatpak', 'Email_0.1.9_x86_64.flatpak', 'Email_0.1.10_x86_64.flatpak']), ['Email_0.1.8_aarch64.flatpak', 'Email_0.1.9_x86_64.flatpak']);
  // macOS's update file from when it had no version in its name.
  const mac = ['Email.app.tar.gz', 'Email.app.tar.gz.sig'];
  assert.deepEqual(old([...mac, 'Email_0.1.10_universal.app.tar.gz', 'Email_0.1.10_universal.app.tar.gz.sig']), mac);
  assert.deepEqual(old(mac), []);
});

test('the release notes have a Linux row for each architecture', () => {
  const notes = (names) =>
    execFileSync('node', ['../.github/release-notes.js', '0.1.9', 'abc1234def', 'example/email', 'false'], {
      encoding: 'utf8',
      input: JSON.stringify({ assets: names.map((name) => ({ name })) }),
    });
  const row = (text, system) => text.split('\n').find((l) => l.startsWith(`| **Linux** (${system})`)) ?? '';
  const both = notes(LINUX_FILES);
  assert.match(row(both, 'x86-64'), /amd64\.deb.*x86_64\.rpm/s);
  assert.doesNotMatch(row(both, 'x86-64'), /arm64|aarch64/);
  assert.match(row(both, 'ARM64'), /aarch64\.AppImage.*arm64\.deb.*aarch64\.rpm/s);
  assert.doesNotMatch(row(both, 'ARM64'), /amd64|x86_64/);
  // Without ARM files, no ARM row.
  assert.equal(row(notes(LINUX_FILES.slice(0, 3)), 'ARM64'), '');
});

test('each Linux row links its architecture’s Flatpak, with how to install it', () => {
  const text = execFileSync('node', ['../.github/release-notes.js', '0.1.9', 'abc1234def', 'example/email', 'false'], {
    encoding: 'utf8',
    input: JSON.stringify({ assets: [...LINUX_FILES, 'Email_0.1.9_x86_64.flatpak', 'Email_0.1.9_aarch64.flatpak'].map((name) => ({ name })) }),
  });
  const row = (system) => text.split('\n').find((l) => l.startsWith(`| **Linux** (${system})`)) ?? '';
  assert.match(row('x86-64'), /\[Flatpak\]\([^)]*Email_0\.1\.9_x86_64\.flatpak\)/);
  assert.match(row('ARM64'), /\[Flatpak\]\([^)]*Email_0\.1\.9_aarch64\.flatpak\)/);
  assert.doesNotMatch(row('x86-64'), /aarch64\.flatpak/);
  for (const system of ['x86-64', 'ARM64']) assert.match(row(system), /flatpak install --user --reinstall/);
});

test('each user-select in the styles has its -webkit- form too (WebKit, the Linux app, reads only that)', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const missing = [];
  for (const m of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const plain = [...m[2].matchAll(/(?<![-\w])user-select:\s*([\w-]+)/g)].map((x) => x[1]).sort();
    const webkit = [...m[2].matchAll(/-webkit-user-select:\s*([\w-]+)/g)].map((x) => x[1]).sort();
    if (plain.join() !== webkit.join()) missing.push(m[1].trim().split('\n').pop());
  }
  assert.deepEqual(missing, []);
});

test('an invitation’s times: the moment in a named zone, whole days, and a zone nobody knows', () => {
  const t = (o) => ({ date: null, at: null, local: null, zone: null, ...o });
  const iso = (o) => new Date(inviteMoment(t(o))).toISOString();
  assert.equal(iso({ at: 1_798_124_400 }), new Date(1_798_124_400_000).toISOString());
  assert.equal(iso({ local: '2026-12-24T10:00', zone: 'Europe/Berlin' }), '2026-12-24T09:00:00.000Z');
  assert.equal(iso({ local: '2026-07-01T10:00', zone: 'America/New_York' }), '2026-07-01T14:00:00.000Z', 'summer time');
  // The hours after New York's clocks change (2 AM on March 8).
  assert.equal(iso({ local: '2026-03-08T01:30', zone: 'America/New_York' }), '2026-03-08T06:30:00.000Z');
  assert.equal(iso({ local: '2026-03-08T03:30', zone: 'America/New_York' }), '2026-03-08T07:30:00.000Z');
  const odd = t({ local: '2026-12-24T10:00', zone: 'Company Time' });
  assert.equal(inviteMoment(odd), null);
  assert.equal(inviteWhen(odd, null, 'en-US', {}), '2026-12-24 10:00 Company Time', 'as written');
  const day = (d) => t({ date: d });
  assert.equal(inviteWhen(day('2026-12-24'), day('2026-12-24'), 'en-US', {}), 'Thu, Dec 24, 2026');
  assert.match(inviteWhen(day('2026-12-24'), day('2026-12-26'), 'en-US', {}), /Thu, Dec 24.+Sat, Dec 26, 2026/);
  const at = (s) => new Date(s).getTime();
  assert.equal(invitePast(day('2026-12-24'), day('2026-12-24'), at('2026-12-24T23:59')), false, 'the whole day');
  assert.equal(invitePast(day('2026-12-24'), day('2026-12-24'), at('2026-12-25T00:00')), true);
  assert.equal(invitePast(t({ at: 100 }), t({ at: 200 }), 150_000), false, 'still on');
  assert.equal(invitePast(odd, null, at('2030-01-01T00:00')), false, 'not known');
});

test('contacts listed "First Last" or "Last, First", and sorted by it', () => {
  const card = (name, more) => ({ name, first: splitName(name)[0], last: splitName(name)[1], company: '', emails: [], ...more });
  const both = (name, first, last) => ['first', 'last'].map((o) => listedAs(card(name, last == null ? {} : { first, last }), o));
  assert.deepEqual(both('Jane Q. Doe'), ['Jane Q. Doe', 'Doe, Jane Q.']);
  assert.deepEqual(both('Doe, Jane'), ['Jane Doe', 'Doe, Jane']);
  assert.deepEqual(both('Jane'), ['Jane', 'Jane']);
  assert.deepEqual(both('Jane van der Doe', 'Jane', 'van der Doe'), ['Jane van der Doe', 'van der Doe, Jane']);
  assert.deepEqual(both('John Doe Jr.', 'John', 'Doe'), ['John Doe Jr.', 'Doe, John Jr.']);
  assert.deepEqual(both('Example Tools', 'Example Tools', ''), ['Example Tools', 'Example Tools']);
  assert.equal(listedAs(card('', { company: 'Example Inc.', emails: ['a@example.com'] }), 'last'), 'Example Inc.');
  assert.equal(listedAs(card('', { emails: ['a@example.com'] }), 'last'), 'a@example.com');

  const cards = [card('Zoe Li'), card('Ann Lin'), card('Bob Doe'), card('', { company: 'Fabrikam' }), card('amy Doe')];
  const names = (o) => inNameOrder(cards, o, 'en').map((c) => listedAs(c, o));
  assert.deepEqual(names('first'), ['amy Doe', 'Ann Lin', 'Bob Doe', 'Fabrikam', 'Zoe Li']);
  assert.deepEqual(names('last'), ['Doe, amy', 'Doe, Bob', 'Fabrikam', 'Li, Zoe', 'Lin, Ann']);
});

test('a name taken apart and put together (as the core does it)', () => {
  assert.deepEqual(splitName('Jane Q. Doe'), ['Jane Q.', 'Doe']);
  assert.deepEqual(splitName(' Doe, Jane '), ['Jane', 'Doe']);
  assert.deepEqual(splitName('John Doe Jr.'), ['John', 'Doe Jr.']);
  assert.deepEqual(splitName('Jane Doe, Ph.D.'), ['Jane', 'Doe, Ph.D.']);
  assert.deepEqual(splitName('Jane'), ['Jane', '']);
  assert.deepEqual(splitName(''), ['', '']);
  assert.equal(joinName(' Jane ', 'van der Doe'), 'Jane van der Doe');
  assert.equal(joinName('小明', '王'), '王小明');
});
