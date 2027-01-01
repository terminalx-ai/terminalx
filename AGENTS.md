# TerminalX

A desktop app that runs coding-agent CLIs side by side, each session in its own git worktree or in the
shared checkout. Tauri 2 and Rust behind, React 19 and Tailwind 4 in front, plus a headless runtime and a phone app.

The older name Raccoon is still in the code: the Rust crate is `raccoon`, the data folder is `~/.raccoon`.

## Where things live

- `src/`: the desktop UI. Shared controls are in `src/components/ui/`, logic and stores in `src/lib/`,
  the calls to Rust in `src/lib/api.ts`, colours and sizes in `src/styles/`.
- `src-tauri/src/`: the Rust library, used by the app, the `terminalx` CLI and the headless runtime.
- `src-tauri/serve/`: `terminalx-serve`, the headless runtime. It is the same library built without the
  `desktop` feature: no Tauri, no WebView, no audio.
- `packages/portable/`: TypeScript shared by the desktop and the phone. No React, Tauri or React Native in it.
- `mobile/`: the phone app (Expo). It has its own `package.json`, tests and `mobile/README.md`.
- `native/`: small helper programs for one operating system each.
- `skill-guides/`: the guides the CLI ships to agents. `skills/` holds only short stubs that point to them.
- `scripts/webkit/`: layout checks of the built UI in a real WebKit.

## Commands

Run them from the repository root. Node 24, pnpm, and the Rust version in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
TERMINALX_HOME=~/.raccoon-dev pnpm tauri:dev                 # the app, with a data folder of its own

pnpm check:changed                                           # the checks that belong to what you changed; --list only names them
pnpm exec tsc --noEmit
pnpm lint:type-scale
pnpm vitest run src/lib/sessionNames.test.ts                 # one test file
pnpm vitest run src/lib/sessionNames.test.ts -t reference    # the tests in it with this word in their name
pnpm vitest run --shard=1/4                                  # a quarter of the suite; without --shard, all of it

pnpm --dir mobile exec tsc --noEmit
pnpm --dir mobile test src/data/session-list.test.ts         # one phone test file; without a path, all

(cd src-tauri && cargo test --locked --lib session_names::)  # one Rust module
(cd src-tauri && cargo clippy --locked --all-targets -- -D warnings)
(cd src-tauri/serve && cargo clippy --locked --all-targets -- -D warnings)
(cd src-tauri/serve && cargo test --locked --features local-ui --test local_issue_start)   # one test file

pnpm build && node scripts/webkit/run-all.mjs settings-navigation   # one layout check
python3 -m unittest discover -s infra/ci-runners -p 'test_*.py'     # the rules that pick CI jobs
```

CI (`.github/workflows/ci.yml`) runs after a merge to `main`, every night and by hand, not on pull requests.
So run the checks for what you changed yourself, before the merge. CI runs these checks in parts on Linux,
with the parts that depend on the system on macOS and Windows too. After a merge it picks the jobs by the
files that changed.

## Things that change together

- **Events:** `src-tauri/src/events.rs` and `packages/portable/src/events.ts`. A test compares them.
- **Commands:** what the UI calls with `invoke` must be registered in `src-tauri/src/lib.rs`. A test checks it.
- **Shared cases:** Rust and TypeScript tests read the same JSON files, for example
  `packages/portable/src/sessionStatusCases.json`. More are in `src/lib/fixtures/` and `src-tauri/src/fixtures/`.
  Change the case first, then both sides.
- **Settings:** a new preference needs its type in `src/lib/prefs.ts`, its default in
  `src/lib/userPreferenceDefaults.json` and its rules in `src-tauri/src/store/settings/schema.rs`.
  `schemas/settings.schema.json` is generated from them. Write it again with
  `cd src-tauri && TERMINALX_WRITE_SCHEMAS=1 cargo test --lib store::settings::schema`.
- **Twins that no test compares:** some code exists once in each language, and a comment names the other side.
  For example `src/lib/issueOps.ts` and `src-tauri/src/issue_ops/mod.rs`, or `issuePrompt` in
  `src/lib/issueSession.ts` and `issue_prompt` in `src-tauri/src/issue_pipeline/prompts.rs`.
  Before you change a module, search the repository for its file name.
- **CLI:** a new or changed `terminalx` command also changes `skill-guides/terminalx-cli.md`.
- **Files read across folders:** when a test starts to read a file from another part of the repository,
  add that path to `infra/ci-runners/macos-rust.py`. Its own tests fail otherwise.
- **Serde enums:** an enum with struct variants must say how its fields are named (`rename_all_fields`).
  `src-tauri/tests/serde_field_naming.rs` checks it, and `cargo test --lib` does not run that file.
- **Wire formats:** the desktop, the runtime and the phone update at different times. Add fields and methods.
  Do not change what an existing one means. `src-tauri/src/remote/protocol.rs` shows how versions are named.

## Rules

- This repository is public. No names, accounts, machine data or secrets in code, fixtures, screenshots or commits.
- No mock data and no stubbed path in the product. What is not finished is not in the change.
- No new dependency when the standard library or a package already here can do it. Otherwise say why in the commit.
- Do not touch `~/.raccoon` or a TerminalX app that is running: both belong to the person at this computer.
- Leave the version numbers alone. A release sets them, in three files at once.
- Comments say why, in full sentences. Test names are sentences about behaviour.
- There is no formatter. Do not run `cargo fmt`: it rewrites almost every Rust file. Match the code around you.
- Commit subject: imperative, at most 100 characters, no `fix:` style prefix, no full stop at the end, no
  trailers such as `Co-Authored-By`. No git hook checks this. Run `node scripts/check-commit-msg.mjs <file>`.

## UI

- Plain words, sentence case ("Stop waiting"). A button names its action. An error says what to do next.
- Name the system through `src/lib/platform.ts` and keys through `src/lib/shortcuts.ts`. Do not write
  "Mac", "Keychain" or "⌘" by hand: the app also runs on Windows and Linux.
- Colours come from the tokens in `src/styles/tokens.css`, text sizes from the semantic type roles (`text-title`, `text-heading`, `text-body`, `text-prose`, `text-support`, `text-code`, `text-dense`, not `text-[12px]`). Look at every change in light and dark, and in a narrow window.
- Ask with `confirmInApp` from `src/lib/confirm.ts`, never `window.confirm`. Copy with `copyText` from
  `src/lib/clipboard.ts`. Reuse the controls in `src/components/ui/`.
- Ask whether the phone needs the change too. Its colours are in `mobile/src/ui/theme.tsx`.

## Traps

- **Rust builds are slow and need a lot of memory.** The first one can take ten minutes, a later one
  several. Run one cargo command at a time, filter the tests, and give the command enough time. While
  `pnpm tauri:dev` runs, set a `CARGO_TARGET_DIR` of its own for cargo.
- **Some Rust tests are batched.** A function without `#[test]` runs inside a test named `..._batch_1`, so a
  filter on its own name runs nothing and still says ok. Filter on the batch, and read how many tests ran.
- **Two crates, two runs.** `cargo clippy` in `src-tauri` does not check `src-tauri/serve`, and only the
  second one builds the library without the `desktop` feature.
- **Tests under `src/` run in jsdom** unless `vite.config.ts` lists them as node tests. Phone tests do not run
  with `pnpm vitest run` at the root.
- **Layout checks need a build** and WebKit (`pnpm exec playwright install webkit`). They test the last
  `pnpm build`, not your sources. A new check must be added to the list in `scripts/webkit/run-all.mjs`.

## Done means

- The behaviour has a test that failed before the change.
- The checks for every part you touched pass, and you ran them after the last edit.
- A visible change was looked at in light and dark, and the pull request has a screenshot of both.
- Twins, schemas and guides changed in the same commit as the code.
- The report says what you did not run or could not check.
