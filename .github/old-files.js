// The files of earlier builds to take off the "latest" release, one name a line: of each kind
// of file this build's is kept, or the newest where it has none (a Flatpak that failed to
// build). Run by the release job in .github/workflows/build.yml once latest.json names this
// build's files: until then the older ones are what the installed apps are sent to.
//
//   gh release view latest --json assets | node .github/old-files.js <version>

const VERSION = /([_-])(\d+\.\d+\.\d+)(?=[_-])/;
/** Newest last. */
const byVersion = (a, b) => {
  const [x, y] = [a, b].map((f) => f.version.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

function oldFiles(names, version) {
  const kinds = new Map();
  for (const name of names) {
    // (macOS's update file had no version in its name up to 0.1.826.)
    const m = VERSION.exec(name.replace(/^Email\.app\.tar\.gz/, 'Email_0.0.0_universal.app.tar.gz'));
    if (!m) continue;
    const kind = m.input.replace(VERSION, '$1*');
    kinds.set(kind, [...(kinds.get(kind) ?? []), { name, version: m[2] }]);
  }
  return [...kinds.values()].flatMap((files) => {
    const keep = files.find((f) => f.version === version) ?? files.sort(byVersion).at(-1);
    return files.filter((f) => f !== keep).map((f) => f.name);
  });
}

const [version] = process.argv.slice(2);
if (!version) {
  console.error('usage: gh release view latest --json assets | old-files.js <version>');
  process.exit(2);
}
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const old = oldFiles((JSON.parse(input).assets ?? []).map((a) => a.name), version);
  process.stdout.write(old.map((n) => `${n}\n`).join(''));
});
