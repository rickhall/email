# Contributing conventions

Read [docs/DEVELOPING.md](docs/DEVELOPING.md) first: it describes how each part works.
These rules apply to every change, by people and by agents.

## One change per PR

- A PR does one thing. Unrelated fixes go in separate PRs, so one can merge while the other is discussed.
- Don't touch unrelated code (other features, renames, formatting) in a feature PR.
- Don't run `cargo fmt`, Prettier or another formatter over files: the code isn't kept in their
  style, and a sweep buries the real change. Match the formatting around your edit.

## Tests come with the change

- Rust: add a test next to the code you changed (the store's are in `crates/mail-core/src/store.rs`).
- UI: add a test in `app/scripts/ui-tests.js` for what the user sees. For a bug, check the test
  fails without the fix.
- The UI tests run against the mock backend (`app/src/mock.ts`), so new behavior needs a mock version too.
- Don't break existing tests. If one fails, fix your change, not the test, unless the behavior is meant to change.

## Docs come with the change

- `docs/DEVELOPING.md`: update the section for the part you changed.
- `README.md`: update the feature list when a feature is added or changed. A visible feature gets
  a screenshot scene in `app/scripts/screenshots.js` (`npm run screenshots <name>`), shown in the
  README and on the website's Features page (`site/features.html`).
- The README's "Privacy and trust" bullets are also on the website's main page (`site/index.html`):
  change both together.

## Public repo: invented data only

- Tests, mocks, docs and screenshots use the John Doe persona (john.doe@example.com, Jane Doe…) on
  reserved domains: `example.com`, `example.net`, `example.org`, `*.example`. Never real people's
  names or addresses, and never real mail.
- Some older mock senders use other domains. Don't copy them, and don't change them in an
  unrelated PR.
- Never commit passwords, tokens, client IDs or secrets.

## Writing for the user

- US spelling in UI text and docs: color, favorite, behavior, canceled, organize.
- New UI text goes in `app/src/locales/en.ts` and is shown with `t()`, never written inline. It
  also goes in each other catalog there, at the same place, or in `NOT_YET` in
  `app/scripts/i18n-check.js` until it's translated. A component you work on that still has
  inline text: move what you touch, or the whole file if it's small (see "UI text" in `docs/DEVELOPING.md`; the unit tests check converted files).
- Don't name features or themes after another company's product. Naming a service the feature
  uses (Google Contacts, Microsoft Graph) is fine.
- Markdown tables have real column headers. If a table doesn't need them, use a list.

## The interface doesn't move

- Nothing shifts, flickers or blanks while something happens in the background. Reserve space
  for spinners, badges and status lines, use tabular numbers for counts that change, and keep
  the old content up until its replacement is ready.
- After a click that changes the content, what was clicked stays where it was on screen.
- Use the existing structure: if a setting belongs to an account, it goes on that account's page,
  not a new tab.

## Code habits

- Scripts are ES modules named `.js`, never `.mjs`.
- A database change edits `SCHEMA` and appends a step to `MIGRATIONS` in
  `crates/mail-core/src/store.rs`. Don't change `BASE_VERSION`.
- A new dependency, or a newer version of one, must have been released at least two weeks ago.
- Error messages name every likely cause, and say whose permission or setting is missing when that's knowable.
- Add and remove operations take turns, so removing something can't leave behind a part still
  being added. Removing a parent removes its children, and the confirmation names them.

## Before pushing, run what CI runs

```sh
cd app
npm ci
npm run build        # tsc --noEmit && vite build (CI does this in the bundle job)
npm run test:unit
npm run test:ui
cd ..
cargo test --workspace --exclude mail-app
cargo build --workspace   # the desktop crate too: it needs app/dist, built above
```

If you changed sync or server code, also run the server tests against Dovecot and Mailpit in
Docker, as CI does: `eval "$(test-server/test-server.sh up)"`, then `cargo test -p mail-core --test server`.

## Commits

- One commit per change where you can. The subject is `Area: what changed`, as in `git log`
  (for example `Snooze: not for deleted mail or spam`).
- Leave `docs/trust/` alone: the maintainer updates the trust report after merging.
