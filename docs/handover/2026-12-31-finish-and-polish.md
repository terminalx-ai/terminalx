# Finish the front desk, then better type, spacing and logo

A handover, written on 31 December 2026 for the agent that takes this on. It is complete: you need nothing from earlier chats. Read `AGENTS.md` and `docs/DESIGN.md` first; their rules hold. Delete `docs/handover/` in your last commit, so that it never reaches `main`.

You own this from start to end: check, decide, build, review your own work, fix, and hand over something finished. Do not stop between parts to ask. Stop only for what cannot be undone, and for anything in "Not yours to do".

Everything is in one branch, `raccoon/finish-and-polish`, and one pull request, this one, against `main`. Do part A first and part B after it, as separate commits.

**Where things stand.** #2245 (the shared save and Home as the front desk) was merged on 31 December. Fixes of ours that came after an independent review were not in it. They are in this branch, joined with the team's own fixes and with `main` at `ab8282166`, which merged without a conflict:

- One answer to one request, wherever it is given: Home, Overview, a notice, the Island, and on the phone the list, the chat and a notification (`src/lib/requestAnswers.ts`, `mobile/src/data/answered.ts`).
- One count of what waits: Home, the sidebar and the Island read the same queue (`src/lib/deskState.ts`).
- A chat that was set aside stays out of "Ready to review" and out of the phone's list, by one rule for both (`packages/portable/src/setAside.ts`). It can be set aside on its row on Home.
- Merge from Home never rests on an old reading, and says what happened when the answer to a merge was lost.
- The store is the team's version, not mine. Added to it is one test, `a_part_that_is_written_never_differs_from_the_whole`.

**What ran, before the last merge of `main`** (commit `ab1d3ec9d`): types on desktop and phone; 1,812 desktop tests of the parts touched; all 3,287 phone tests; 942 Rust tests of `store`, `session`, `summaries` and `phone::rpc`, with 3 failures that `main` has on that machine too. **Not run after joining:** clippy, the kill test, the layout checks, the whole desktop and Rust suites, and any speed measurement.

**Not yours to do:** merging the pull request, releasing, changing version numbers, force-pushing a branch that somebody else has pushed to, touching `~/.raccoon` or a TerminalX that is running, deleting anything outside your own checkout. Work in a checkout of your own. Real accounts, real VMs and real agents cost money or reach other people: use a throwaway `TERMINALX_HOME`, stand-ins and test repositories.

---

## Part A: check and finish the front desk

Most was tested on Linux only: no macOS, no WebKit, no `desktop` feature, no simulator. Work through the list, fix what you find, and tick the boxes in the pull request.

### A0. First

- [ ] Merge the newest `main` and read the difference to it once, whole. The last merge had no conflicts, which does not prove that both sides still fit: `main` also got long chats and teams (#2251).
- [ ] `pnpm exec tsc --noEmit`, `pnpm check:changed`, and clippy for `src-tauri` and `src-tauri/serve`.
- [ ] Measure the shared save again: 60, 300, 1,000 and 3,000 sessions, one change and 50 at once, release builds of `main` before #2245 (`3b8d0e8d7`) and of this branch. The table in #2245 is from an early version, against an older `main`.

### A1. Checks that need a Mac

- [ ] `cd src-tauri && cargo clippy --locked --all-targets -- -D warnings` **with** the `desktop` feature. It was never compiled with it. Look for code that is dead with it: `lib.rs` allows dead code only without it.
- [ ] `cargo test --locked` in `src-tauri` and in `src-tauri/serve`, whole. On Linux 11 tests fail on `main` as well (root user, no network, no `gh`); on a Mac compare with `main` the same way before you call one ours.
- [ ] `cargo test --locked --features local-ui --test sessions_kill` in `src-tauri/serve`: it kills the real program while twenty clients change sessions.
- [ ] `node scripts/webkit/run-all.mjs`. All layout checks were run in Chrome. `front-desk.mjs` is new; its time in `check-times.json` was measured on Linux.
- [ ] `pnpm vitest run`, `pnpm --dir mobile test`, `python3 -m unittest discover -s infra/ci-runners -p 'test_*.py'`.
- [ ] `bash scripts/perf/bench-app.sh` or what that folder offers: cold start and the size of what `index.html` loads. Home's rows load after the first drawing; no test guards that. Add one if it is cheap.

### A2. Look at the real app

Build it, start it with a throwaway home and stand-in agents, and use it as a person would, in light and dark, at 1440, 900 and 760 × 520, and with Reduce Motion and Increase Contrast.

- [ ] **Home.** Answer with the pointer and with the keyboard. The page must not scroll under the pointer and no other row may slip under it. Two requests from one chat each get their turn.
- [ ] **One answer.** Answer the same request on Home, in Overview, in a notice, in the chat and on the Island, in every order. The others are busy at once. A second answer is never sent.
- [ ] **One count.** The headline, the sidebar line and the Island agree. On purpose the Island leaves out chats whose waiting tabs are all muted, and its "working" counts only this computer's own sessions.
- [ ] **The Island on a Mac with a notch, and on one without.** It now also lists plans, bots' questions, tickets and chats on other computers. Only its logic is tested, never its drawing.
- [ ] **Set aside.** The moon on a row under "Ready to review", its Undo, and the chat coming back by itself when it wants something.
- [ ] **Merge from Home** on a test repository: checks still running, a red optional check, a new commit while the question is open, a stack, a merge queue, a lost connection after pressing. Then hide the window for some minutes and come back: Merge may not rest on the old reading.
- [ ] **A full disk.** Fill a small disk image, point `TERMINALX_HOME` at it, let an agent work. The notice appears from the second failed save, can be closed, and goes when there is room. After a restart nothing is lost.
- [ ] **VoiceOver** through Home: order, names of rows and buttons, what is said after an answer.

### A3. The phone

- [ ] iOS simulator and an Android emulator, a small and a large screen, largest text: the Sessions tab with things waiting, calm, and with the computer away.
- [ ] The + in the header while something waits; it may not jump while a finger is down.
- [ ] Live Activity and lock screen: the count is the desk's. A notification offers Allow only where its text reads as it is.
- [ ] Haptics and VoiceOver, on a real phone if one is there. If not, say so in the pull request.

### A4. Small things that are known

- [ ] `src/lib/islandLive.ts`: when nobody knows whether an answer arrived, the card says "came too late" after a second press. Use `UNKNOWN_WORDS`.
- [ ] The chat's own question card and the one on the bots' pages do not use `src/lib/requestAnswers.ts`. The runtime refuses a second answer, but these cards do not show busy. Let them use it.
- [ ] A phone's notification does not name the folder a command runs in. The runtime builds it in `src-tauri/src/phone/rpc.rs`; add the folder when it is not the session's own.
- [ ] `the_phone_summary_says_what_is_set_aside` accepts a `null` time. Make it ask for a real one.
- [ ] A save clones the whole list once. With 3,000 sessions one change takes about 15 ms, and most of that is this copy. `Arc<SessionEntry>` in `IndexFile` would make it nearly free. Do it only if the change stays small and `a_part_that_is_written_never_differs_from_the_whole` still passes.

**A is done** when every box is ticked or says why not, `main` is merged in, the description of this pull request is true, and an agent that has not seen the work has reviewed the changes you made.

---

## Part B: type, spacing, logo

The aim is that the same app reads calmer and looks more careful, without a new look. No new colours, no boxes, no gray page grounds: the page is pure black or pure white. Keep the three as separate commits, so that each can be judged and taken back by itself.

Before you change anything, take pictures of twelve screens (Home waiting and calm, a long chat, a chat with code and a table, Overview, the review panel, Settings › Appearance, Settings › Agents, Automations, Machines, a menu open, a dialog) in light and dark at 1440 and 760. They are the "before", and the list you compare with after each step.

### B1. Type

What I measured in `src/**/*.tsx`, without tests:

| Finding | Number |
| --- | --- |
| `text-xs` (13 px) carries almost everything | 5,390 of 6,846 uses; `text-sm` (14 px) 893 |
| `DESIGN.md` says 24 for a page's name, 14 to read, 12 to explain. 13 is not in it | the rule and the app disagree |
| `text-3xs` and `text-2xs` are both 12 px, with different line heights | 444 uses |
| Three sizes within 2 px (12, 13, 14): rank has to come from weight and gray | |
| Line heights written in px do not follow Settings › Font size | 62 |
| Settings › Font size "small" makes the 12 px floor 10.3 px | `--type-scale: 0.857` |
| **`JetBrains Mono` leads the code and terminal stacks but is not shipped.** Code looks different on a computer that has it. `fonts.css` says code keeps Geist Mono | `tokens.css`, `fonts.css` |
| `--font-weight-book` (450) is defined and never used | 0 uses |
| Schibsted Grotesk has tabular figures and kerning | features `tnum`, `pnum`, `kern` |

What to do:

1. **Roles, not sizes.** Six, each with size, line height, weight and tracking, in `typeScale.css`, and a class for each:

   | Role | Size / line | Weight | For |
   | --- | --- | --- | --- |
   | title | 24 / 30 | 600, -0.02em | a page's name |
   | heading | 16 / 22 | 600, -0.01em | a part of a page, a dialog's name |
   | body | 14 / 20 | 400, names 500 | what is read: rows, menus, fields, buttons |
   | prose | 15 / 24 | 400 | an agent's answer |
   | support | 12 / 16 | 400 | what explains it, times, counts |
   | code | 13 / 20 | 400 | code, paths, commands |

   Start from these and change a number only when you have seen it on the twelve screens. Try 450 for body on dark, where light text looks thicker: keep it only if it is visibly better.
2. **Map by role, never by search and replace.** Decide for `text-xs` in each kind of place whether it is read (body) or explains (support). Begin with shared parts (`Rows`, `Section`, `PageHeader`, `menu.tsx`, `button.tsx`, fields, sidebar, tabs), since most of the app gets it from them. Then by folder: settings (1,526 uses), bots (503), changes (413), chat (388), cloud (365), session (362). Dense places (diffs, the file tree, tables of checks) may keep 13: write that down as a seventh role "dense" rather than leaving it by accident.
3. **One name for one size.** Remove `3xs` or `2xs`; let `lint-type-scale.mjs` refuse the old name and px line heights.
4. **Code in one face everywhere.** Either ship JetBrains Mono (its licence, OFL, goes into `THIRD-PARTY-NOTICES.md`; mind the size of the bundle) or take it out of the stacks and let Geist Mono lead. I would do the second: it is there already. Check box drawing and Nerd Font signs in the terminal, and that the cell width fits.
5. **The floor holds.** `max(0.75rem, …)` for support at the small setting.
6. **Figures line up:** tabular figures for times, counts, sizes, costs and percentages in anything that is a column or that ticks.
7. **Details:** `text-wrap: balance` for titles and `pretty` for prose; prose no wider than about 72 characters; real quotes, dashes and ellipses in words the app writes itself, never in what an agent or a file says.
8. **The phone** has 12 (574 uses), 13 (538) and 15 (353) written out. Give it the same roles in `mobile/src/ui/theme.tsx` on the system's face, with Dynamic Type kept.

Watch for: names in the sidebar that now break or are cut, buttons that wrap, menus that grow past the window, the composer's height, `headerTokens.test.ts` and `scripts/codemods/type-scale.mjs`.

### B2. Spacing

| Finding | Number |
| --- | --- |
| Half steps (2, 6, 10, 14 px) mixed with whole ones | 4,214 uses: 0.5 × 1,006, 1.5 × 1,924, 2.5 × 975, 3.5 × 309 |
| Radii written in px that are tokens already (6 = `sm`, 8 = `md`, 10 = `lg`, 14 = `xl`) | 352, and 111 more at 4, 9, 11, 12 and 16 |
| Heights of what can be pressed | six: 24, 26, 28, 32, 36, 40 |

What to do:

1. **One ladder:** 4, 8, 12, 16, 24, 32, 48. Inside a control 2 and 6 are allowed as well (a mark beside its word). Write it into `DESIGN.md` under Material.
2. **What goes together stands closer than what does not.** Mark to word 6–8, lines of one row 2–4, row to row 0 with 8–10 of padding, heading to its rows 8, part to part 32, page edge 24 (16 below 900 px).
3. **Four heights:** 24 for a mark alone, 28 in toolbars and rows, 32 as the usual one, 40 in dialogs and for touch. Put them into `button.tsx` and `controls.tsx`, not into each page.
4. **Radii from tokens.** Replace the px ones by a codemod like `type-scale.mjs`. What lies inside something round gets the outer radius less the gap.
5. **Columns that agree.** Left edges of titles, rows, headings and the message box on one line, on every page; Home does this already and is the model. Marks in one column of 16 or 20 px, times in one at the right.
6. **A lint that only gets stricter:** count half steps and px radii outside a short list of exceptions, keep the number in a file, and fail when it rises.

Do shared parts first, then pages, a page at a time with its picture. Do not chase the count to zero: a 6 inside a badge is right.

### B3. The logo: the same mark, drawn better

It stays what it is: an arrow, a cross, an underscore, `>x_`. Nobody may think it is a new logo; they may only think it looks sharper.

**What is wrong now**

- **Home does not show the logo.** `TerminalXEmblem` in `src/components/session/NewSessionView.tsx` is another drawing: round ends, thinner lines, other proportions. The app icon, the phone and the menu bar use `resources/icon-source/logo.svg`.
- In `logo.svg` the parts miss each other's edges. Measured with their stroke ends, in the drawing's own units:

  | Edge | Arrow | Cross | Underscore | Apart |
  | --- | --- | --- | --- | --- |
  | top | 24.34 | 25.76 | | 1.4 |
  | foot | 75.66 | | 74.00 | 1.7 |
  | left | | 55.76 | 51.00 | 4.8 |
  | right | | 84.24 | 84.00 | 0.2 |

- The cross is thinner (6 against 8) **and** paler (80 %), so at 16 and 24 px it turns to gray mush.

**The proposal** is in this folder: `logo-proposal.svg`, drawn by `logo-proposal.py`, which also prints the measurements.

![The mark now and as proposed, on white and on black, on its tile, and at 64, 32, 24 and 16 px](logo-now-and-proposal.webp)

Arrow, cross and underscore share a top (26) and a foot (74); cross and underscore share both sides (56 and 84); the cross is 6.8 wide; corners are softened by 0.9. It is a first draft, not a finished one. Take it further:

1. Correct by eye after the numbers: a diagonal looks thinner than a level line of the same width, and a point looks shorter than a flat edge. Judge at 512, 128, 64, 32, 24 and 16, on both grounds, and blurred.
2. Draw 16 and 24 px by themselves on the pixel grid: whole pixels for the underscore, the cross at full strength. Everything else comes from one drawing.
3. Decide on the paler cross. I would keep 80 % from 32 px up, where it gives depth, and drop it below.
4. The tile: keep black, its fade and its hairline; centre the mark by weight, not by its box.
5. One source: `logo.svg`, and from it `menu-bar-template.svg`, `mobile/src/ui/terminalx-mark.ts` (its test holds it to that file), Home's emblem as a shared `TerminalXMark` for the desktop, and the icons.
6. Icons: `docs/RELEASING.md`, "Regenerating the app icons". **Mind this:** `legacy.icns` is a compiled icon from another repository, and `scripts/test_icons.py` holds the release icon to it byte for byte. A redrawn mark needs a new compiled icon and that test, the provenance in `resources/icon-source/README.md` and `THIRD-PARTY-NOTICES.md` changed with it. Do this step last and in its own commit, so that the mark inside the app can ship without it. If Icon Composer or its project is not there, stop at the mark inside the app and say so.

### B is done when

- [ ] `pnpm check:changed`, all of vitest, the phone's tests, type-scale and the new spacing lint, and the layout checks in WebKit pass.
- [ ] The twelve screens have pictures before and after, side by side, light above dark, in `docs/redesign/` and in this pull request, for the phone as well.
- [ ] You looked at each picture and at the running app: nothing cut, nothing wrapped, no page wider than its window, at Font size 12, 14 and 16 and at 200 % zoom.
- [ ] Contrast tests in `src/styles` pass with Increase Contrast too.
- [ ] `docs/DESIGN.md` says what the app now does.
- [ ] An agent that has not seen the work reviewed the change from a neutral brief, and what it found is fixed.
- [ ] `docs/handover/` is removed, and the description of the pull request says what changed, with the numbers of B1 and B2 before and after, and what was not checked.
