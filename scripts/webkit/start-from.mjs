// PRO-184, PRO-396: run the built app with real keyboard events in WebKit (headless in the local macOS VM).
// The new-session box at 1440 wide: its chips, the Start from lists, the `#` list under the caret, and
// that nothing of the box is drawn outside it. WEBKIT_LAYOUT_SCREENSHOTS=<dir> saves each state, light and dark.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launch, open, serve } from "./harness.mjs";

const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await serve();
const browser = process.env.WEBKIT_START_FROM_HEADED ? await launch({ headless: false, timeout: 120000 }) : await launch();
const WIDTH = 1440;
const HEIGHT = 900;
try {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: WIDTH, height: HEIGHT }, { extra: `
    const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
    const pr = (number, title, author, more = {}) => ({ number, title, author, state: "OPEN", isDraft: false, head: "raccoon/pr-" + number, checks: [], url: "https://github.com/acme/app/pull/" + number, ...more });
    const prs = [
      pr(12, "Fix parser from a fork", "alice", { head: "alice/parser", headRepository: "alice/app", checks: [{ name: "ci", state: "failure" }] }),
      pr(14, "Continue parser work", "bob", { head: "feature/in-use", checks: [{ name: "ci", state: "success" }] }),
      pr(15, "Session overview table", "sam-r", { isDraft: true }),
      pr(16, "Notarize release builds", "paresh", { checks: [{ name: "ci", state: "success" }] }),
    ];
    Object.assign(window.__PW_STUB__.answers, {
      work_status: { isRepo: true, branch: "main", defaultBranch: "main" },
      preview_workspace_name: "pr-12-parser",
      check_agent_readiness: { state: "ready", checkedAt: null, version: "1" },
      list_sessions: [{ id: "existing", projectPath: "/repos/p0", cwd: "/repos/p0/.raccoon/worktrees/in-use", branch: "feature/in-use", title: "Continue parser work", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", archived: false, pinned: false, worktreeRemoved: false, tabs: [] }],
      list_workspaces: [{ path: "/repos/p0/.raccoon/worktrees/in-use", name: "in-use", branch: "feature/in-use", head: "abc", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
      list_branches: [
        { name: "main", remote: false, current: true, updated: ago(2), author: "Paresh Dudhat" },
        { name: "feature/parser", remote: false, current: false, updated: ago(72), author: "Alex Kim" },
        { name: "feature/in-use", remote: false, current: false, updated: ago(1), author: "Alex Kim" },
        { name: "origin/release/0.9", remote: true, current: false, updated: ago(26), author: "Sam Rivera" },
      ],
      issues_list: [{ provider: "github", id: "42", number: 42, identifier: "#42", title: "Fix issue parser", body: "Details", state: "OPEN", stateType: "open", url: "https://github.com/acme/app/issues/42", labels: [], assignees: [], updatedAt: "2026-11-01T00:00:00Z" }],
      pr_search: ({ query }) => { window.__PR_QUERY__ = query; return query === "relay" ? [] : query ? prs.filter((row) => String(row.number).includes(query) || row.title.toLowerCase().includes(query.toLowerCase())) : prs; },
      pr_attach: ({ number }) => { window.__ATTACHED_PR__ = number; return "/context/pr-12.md"; },
      search_files: [{ path: "src/components/chat/AskCards.tsx", name: "AskCards.tsx", score: 1 }],
      create_session: ({ req }) => { window.__START_REQUEST__ = req; return new Promise(() => {}); },
    });
  `, navigationTimeout: shots ? 120000 : undefined });
  if (shots) page.setDefaultTimeout(120000);
  const capture = async (name) => {
    if (!shots) return;
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction((mode) => document.documentElement.dataset.mode === mode, colorScheme);
      const png = await page.screenshot({ path: `${shots}/${name}-${colorScheme}.png`, animations: "disabled", timeout: 120000 });
      assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a", "WebKit returns a real PNG screenshot");
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const rect = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; });
  const within = (inner, outer) => inner.x >= outer.x - 0.5 && inner.right <= outer.right + 0.5 && inner.y >= outer.y - 0.5 && inner.bottom <= outer.bottom + 0.5;

  await page.getByTestId("sidebar-rail").waitFor();
  await page.keyboard.press("Meta+Shift+N");
  const search = page.getByRole("combobox", { name: "Search branches, issues or pull requests" });
  await search.waitFor();
  assert.equal(await search.evaluate((el) => el === document.activeElement), true, "shortcut focuses Start from search");
  const popover = page.getByTestId("start-from-popover");
  const tab = (name) => page.getByRole("tab", { name, exact: true });

  // Pull requests first, 540 wide, 40px rows with a mono branch line, fork chip, In use badge and the keys under the list.
  assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Pull requests", "Branches", "Issues"]);
  assert.equal(await tab("Pull requests").getAttribute("aria-selected"), "true", "Start from opens on Pull requests");
  const fork = page.getByRole("option", { name: /#12 Fix parser from a fork/ });
  await fork.waitFor();
  assert.equal(Math.round((await rect(popover)).width), 540, "the Start from popover is 540px wide");
  assert.ok((await rect(fork)).height >= 40, "rows are at least 40px tall");
  assert.equal(await fork.textContent(), "#12Fix parser from a forkfrom alice/appalice/parser · 1 check failingOpenAL");
  assert.equal(await fork.locator("[data-pr-state]").getAttribute("data-pr-state"), "failing");
  assert.match(await page.getByRole("option", { name: /#14 Continue parser work/ }).textContent(), /In use · Open session/);
  assert.equal(await page.getByRole("option", { name: /#15 Session overview table/ }).locator("[data-pr-state]").getAttribute("data-pr-state"), "draft");
  assert.equal(await page.getByTestId("start-from-keys").textContent(), "↑↓ move↵ selectTab next listesc close");
  assert.equal(await page.getByRole("group", { name: "Issue tracker" }).getByRole("button").count(), 3, "GitHub, Linear and Jira are three buttons, not a select");
  assert.equal(await page.locator("select").count(), 0);
  await capture("start-from-pull-requests");

  // An empty list is a card, not a line.
  await search.fill("relay");
  const card = page.getByTestId("start-from-state");
  await card.waitFor();
  assert.equal(await card.textContent(), "No pull requests foundNothing open in this repository matches “relay”.");
  await capture("start-from-empty");
  await search.fill("");

  // Tab goes to the next list. Branches: mono names, who uses one, the default branch, author and age.
  await search.press("Tab");
  assert.equal(await tab("Branches").getAttribute("aria-selected"), "true", "Tab moves to the next list");
  const used = page.getByRole("option", { name: "feature/in-use In use · Open session" });
  await used.waitFor();
  assert.equal(await used.textContent(), "feature/in-useIn use by “Continue parser work”In use · Open session");
  assert.equal(await page.getByRole("option", { name: "main New worktree" }).textContent(), "maindefault branch · updated 2h agoPD · 2h");
  assert.equal(await page.getByRole("option", { name: "feature/parser New worktree" }).textContent(), "feature/parserAK · 3d");
  assert.match(await used.locator("span.font-mono").first().evaluate((el) => getComputedStyle(el).fontFamily), /mono/i, "branch names are set in the mono face");
  await capture("start-from-branches");
  await search.fill("parser");
  await page.getByRole("option", { name: "feature/parser New worktree" }).waitFor();
  await search.press("Enter");

  // What was picked is a chip in the header, with a ×.
  const header = page.getByTestId("new-session-header");
  const branchChip = page.getByTestId("picked-branch");
  await branchChip.waitFor();
  assert.equal(await branchChip.textContent(), "feature/parser");
  assert.ok(within(await rect(branchChip), await rect(header)), "the picked chip sits in the header");
  await page.getByRole("button", { name: "Remove branch", exact: true }).click();
  await branchChip.waitFor({ state: "detached" });

  // The box: unified bottom-pinned 2-layer composer with header tray (project, base branch), + popover (worktree, issue, start from, permissions), and Create.
  const box = page.locator("[data-composer-box]");
  const boxRect = await rect(box);
  assert.ok(boxRect.width >= 680 && boxRect.width <= 780, `the box is within the composer width (${boxRect.width})`);
  assert.ok(boxRect.bottom <= HEIGHT && boxRect.y > 0,`the box sits inside the viewport (${boxRect.y}..${boxRect.bottom})`);
  assert.equal(await page.getByTestId("project-chip").evaluate((el) => getComputedStyle(el).fontSize), "14px", "the project picker uses the same body size as the prompt");
  assert.equal(await page.getByTestId("base-branch-chip").textContent(), "from main");
  for (const chip of ["project-chip", "base-branch-chip"]) assert.ok(within(await rect(page.getByTestId(chip)), await rect(header)), `${chip} sits in the header`);
  const create = page.getByTestId("create-button");
  const prompt = page.locator("textarea[data-new-session-prompt]");
  assert.equal(await prompt.evaluate((el) => getComputedStyle(el).fontSize), "14px");

  // Open the unified `+` popover: issue, start from, worktree switch, and permissions radio group live inside it.
  const openPlus = async () => {
    if (!(await page.getByTestId("new-session-plus-popover").isVisible().catch(() => false))) {
      await page.getByTestId("new-session-add-context").click();
      await page.getByTestId("new-session-plus-popover").waitFor();
    }
    return page.getByTestId("new-session-plus-popover");
  };
  const plus = await openPlus();
  assert.ok(await plus.getByTestId("issue-chip").isVisible(), "Issue entry lives in + popover");
  assert.ok(await plus.getByTestId("start-from-menu-item").isVisible(), "Start from entry lives in + popover");
  // Permissions have their own button in the row, and are in one place only.
  assert.equal(await plus.getByRole("radiogroup").count(), 0, "no permissions in the + popover");
  assert.ok(await page.getByTestId("new-session-permission-mode").isVisible(), "Permissions have a button of their own");
  await page.keyboard.press("Escape");
  await plus.waitFor({ state: "detached" });

  // The form is the box: at most the starter prompt pills sit below it (a local form has no notice line under it), and no
  // text of the form is drawn outside it. The heading above the column is the page's, not the form's.
  assert.equal(await box.evaluate((el) => {
    const next = el.nextElementSibling;
    return next === null || (next.matches("[data-testid='home-starter-prompts']") && next.nextElementSibling === null);
  }), true, "nothing is drawn under the box");
  const outside = await box.evaluate((frameElement) => {
    const frame = frameElement.getBoundingClientRect();
    return [...frameElement.parentElement.querySelectorAll("*")].filter((el) => {
      if (el.closest(".sr-only, [data-testid='home-starter-prompts'], [data-testid='new-session-heading']") || [...el.childNodes].every((node) => node.nodeType !== Node.TEXT_NODE || !node.textContent.trim())) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (r.bottom > frame.bottom + 0.5 || r.top < frame.top - 0.5 || r.left < frame.left - 0.5 || r.right > frame.right + 0.5);
    }).map((el) => el.textContent.trim().slice(0, 40));
  });
  assert.deepEqual(outside, [], "no text of the form is drawn outside the box");
  await capture("new-session-box");

  // The base branch has a menu of its own.
  await page.getByTestId("base-branch-chip").click();
  await page.getByRole("option", { name: /^main default branch · updated 2h ago$/ }).waitFor();
  assert.equal(await page.getByRole("option", { name: "feature/in-use In use by “Continue parser work”" }).count(), 1);
  await capture("base-branch");
  await page.keyboard.press("Escape");
  await page.getByTestId("base-branch-menu").waitFor({ state: "detached" });

  // The Issue entry in `+` opens Start from on Issues.
  await openPlus();
  await page.getByTestId("issue-chip").click();
  await page.getByRole("option", { name: /#42 Fix issue parser/ }).waitFor();
  assert.equal(await tab("Issues").getAttribute("aria-selected"), "true");
  await capture("start-from-issues");
  await search.press("Enter");
  const issueChip = page.getByTestId("picked-issue");
  await issueChip.waitFor();
  assert.equal(await issueChip.textContent(), "#42 Fix issue parser");
  // There is no Issue chip left in the header for it to replace (the way in is "Start from an issue…" in `+`):
  // the pick itself is the header's chip.
  assert.ok(within(await rect(issueChip), await rect(header)), "the picked issue sits in the header");
  assert.equal(await header.getByTestId("issue-chip").count(), 0, "the header holds the pick, not a second Issue entry");

  // `#` lists pull requests under the caret, over the box: the prompt and the box stay exactly where they were.
  const before = { prompt: await rect(prompt), box: await rect(box) };
  await prompt.fill("Fix the failing archive test on #1");
  const mention = page.getByTestId("pr-mention-popover");
  const row = mention.getByRole("option", { name: /#12 Fix parser from a fork/ });
  await row.waitFor();
  assert.deepEqual({ prompt: await rect(prompt), box: await rect(box) }, before, "typing # moves neither the prompt nor the box");
  const menu = await rect(mention);
  // The list hangs from the `#` on the prompt's first line (CaretPopover, 8px off the caret): under that line
  // when there is room below, else flipped above it, its bottom edge at the line. Either way it is wholly on
  // screen and touches the line it came from, never somewhere else on the page.
  assert.ok(menu.x >= 0 && menu.y >= 0 && menu.right <= WIDTH && menu.bottom <= HEIGHT, `the list is wholly on screen (${JSON.stringify(menu)})`);
  const hangsUnder = menu.y > before.prompt.y + 20 && menu.y < before.prompt.y + 60;
  const hangsOver = menu.bottom >= before.prompt.y - 16 && menu.bottom <= before.prompt.y + 16;
  assert.ok(hangsUnder || hangsOver, `the list hangs just under or just over the first line (${menu.y}..${menu.bottom} vs ${before.prompt.y})`);
  assert.ok(menu.x > before.prompt.x + 150, "under the #, not at the left edge");
  assert.equal(Math.round(menu.width), 400);
  assert.ok(await row.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), "PR mention is visible and not clipped by the composer");
  assert.equal(await page.getByTestId("pr-mention-query").textContent(), "#1");
  assert.equal(await row.textContent(), "#12Fix parser from a forkchecks failing");
  assert.equal(await mention.getByRole("option", { name: /#15/ }).textContent(), "#15Session overview tabledraft");
  assert.equal(await mention.getByRole("option", { name: /#16/ }).textContent(), "#16Notarize release buildsready");
  assert.match(await mention.textContent(), /Adds the PR’s title, description and diff as a context file\.$/);
  await capture("pr-mention");
  await prompt.press("Enter");
  await page.waitForFunction(() => document.querySelector("textarea[data-new-session-prompt]").value === "Fix the failing archive test on @/context/pr-12.md ");
  assert.equal(await page.evaluate(() => window.__ATTACHED_PR__), 12);

  // A pull request picked in Start from replaces the issue; Escape in the prompt takes it back without closing the form.
  const pickPr = async () => {
    await openPlus();
    await page.getByTestId("start-from-menu-item").click();
    await search.fill("12");
    await page.getByRole("option", { name: /#12 Fix parser from a fork/ }).waitFor();
    assert.equal(await page.evaluate(() => window.__PR_QUERY__), "12");
    const bounds = await rect(popover);
    assert.ok(bounds.x >= 0 && bounds.right <= WIDTH, "popover stays within the viewport");
    await search.press("Enter");
    await page.getByTestId("picked-pr").waitFor();
  };
  await pickPr();
  assert.equal(await page.getByTestId("picked-issue").count(), 0, "PR replaces the issue selection");
  assert.equal(await page.getByTestId("picked-pr").textContent(), "#12 Fix parser from a fork");
  await capture("picked-pull-request");
  await prompt.focus();
  await page.keyboard.press("Escape");
  await page.getByTestId("picked-pr").waitFor({ state: "detached" });
  assert.equal(await page.locator("textarea[data-new-session-prompt]").count(), 1, "Escape clears the pick first, and leaves the form open");
  await pickPr();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.waitForFunction(() => !!window.__START_REQUEST__);
  assert.deepEqual(await page.evaluate(() => ({ pr: window.__START_REQUEST__.checkoutPr, worktree: window.__START_REQUEST__.useWorktree, cwd: window.__START_REQUEST__.cwd })), { pr: 12, worktree: true, cwd: null });
  console.log("PASS: new-session box at 1440 (chips, footer inside, nothing outside), Start from lists and states, # list under the caret, picked chip, PR worktree request");
  await page.close();
} finally {
  await browser.close();
  server.close();
}
