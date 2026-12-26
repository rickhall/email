#!/usr/bin/env node
// The "latest" release's notes: the version, what changed since the build before (one line a
// commit along main, a pull request's title for its merge), then a download table grouped by
// system, from the files actually on the release (GitHub lists assets flat and alphabetically;
// the notes show above them). Written by the release job in .github/workflows/build.yml.
//
//   gh release view latest --json assets | node .github/release-notes.js <version> <commit> <repo> <mac signed: true|false> [branch] [changes file] [previous version]
//
// The changes file: `git log --first-parent --format='%H%x09%s' <previous build>..<this one>`.

const { readFileSync } = require('fs');

const [version, commit, repo, macSigned, branch, changesFile, prevVersion] = process.argv.slice(2);

/** Bookkeeping, not news: the trust report's pin, and fixes to the tests alone. */
const quiet = /^(Trust report: describes|Tests?:)/;
const MAX_CHANGES = 40;
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

/** "What's new" lines from the changes file: newest first, a merged pull request as its title
 *  and number, anything else as its subject linked to the commit. */
function changeLines(text, repo) {
  const lines = [];
  for (const row of text.split('\n')) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const sha = row.slice(0, tab).trim();
    const subject = row.slice(tab + 1).trim();
    if (!sha || !subject || quiet.test(subject)) continue;
    const pr = /^Merge pull request #(\d+)(?: from \S+)?:?\s*(.*)$/.exec(subject);
    lines.push(
      pr
        ? `- ${cap(pr[2]) || 'Pull request'} ([#${pr[1]}](https://github.com/${repo}/pull/${pr[1]}))`
        : `- ${subject} ([${sha.slice(0, 7)}](https://github.com/${repo}/commit/${sha}))`,
    );
  }
  return lines.length > MAX_CHANGES ? [...lines.slice(0, MAX_CHANGES), `- …and ${lines.length - MAX_CHANGES} more`] : lines;
}

// (As a script; loaded by a test, only `changeLines`.)
const main = require.main === module;
module.exports = { changeLines };
if (main && (!version || !commit || !repo)) {
  console.error('usage: … | release-notes.js <version> <commit> <repo> <mac signed> [branch] [changes file] [previous version]');
  process.exit(2);
}

let input = '';
if (main) process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const names = (JSON.parse(input).assets ?? []).map((a) => a.name);
  const base = `https://github.com/${repo}/releases/download/latest/`;
  const link = (label, name) => `[${label}](${base}${encodeURIComponent(name)})`;
  /** The links for the files ending in each suffix, in that order, of those `keep` takes. */
  const links = (kinds, keep = () => true) =>
    kinds.flatMap(([suffix, label]) => names.filter((n) => n.endsWith(suffix) && keep(n)).map((n) => link(label, n))).join(' · ');
  /** ARM's Linux files are named arm64 (.deb) or aarch64 (.rpm, AppImage). */
  const isArm = (n) => /[._-](arm64|aarch64)[._-]/.test(n);
  const linux = [['.AppImage', 'AppImage'], ['.deb', 'Debian/Ubuntu (.deb)'], ['.rpm', 'Fedora/openSUSE (.rpm)'], ['.flatpak', 'Flatpak']];
  const flatpakNote = (arm) =>
    names.some((n) => n.endsWith('.flatpak') && isArm(n) === arm)
      ? 'Flatpak: `flatpak install --user --reinstall Email_*.flatpak`; it doesn’t update itself (install the next one the same way)'
      : '';

  const rows = [
    ['**macOS** (Apple silicon and Intel)', links([['.dmg', 'Disk image (.dmg)']]),
      macSigned === 'true' ? 'Signed and notarized' : 'Signed ad-hoc: the first time, open it, then System Settings › Privacy & Security › Open Anyway'],
    ['**Windows** (64-bit)', links([['-setup.exe', 'Installer (.exe)'], ['.msi', 'MSI']]),
      'Unsigned: if SmartScreen warns, More info › Run anyway'],
    ['**Linux** (x86-64)', links(linux, (n) => !isArm(n)), flatpakNote(false)],
    ['**Linux** (ARM64)', links(linux, isArm), flatpakNote(true)],
  ].filter(([, l]) => l);

  const sha = commit.slice(0, 7);
  // When it was built: GitHub shows the release's first publication date, which editing it (as
  // every build does) doesn't change. UTC, the same wherever it's read.
  const now = new Date();
  const built = `${now.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${now.getUTCDate()}, ${now.getUTCFullYear()} ${now.toISOString().slice(11, 16)} UTC`;
  let changes = [];
  try {
    changes = changesFile ? changeLines(readFileSync(changesFile, 'utf8'), repo) : [];
  } catch {
    // (No list: the notes without it.)
  }
  const out = [
    `**Version ${version}**, built ${built} from ${sha}${branch ? ` (\`${branch}\`)` : ''}.`,
    '',
    ...(changes.length ? [`### What's new${prevVersion ? ` since ${prevVersion}` : ''}`, '', ...changes, ''] : []),
    '| System | Download | Note |',
    '|---|---|---|',
    ...rows.map((r) => `| ${r.join(' | ')} |`),
    '',
    'Installed copies update themselves. The other files (`.sig`, `.app.tar.gz`, `latest.json`) are for those updates: you don’t need to download them.',
  ];
  process.stdout.write(out.join('\n') + '\n');
});
