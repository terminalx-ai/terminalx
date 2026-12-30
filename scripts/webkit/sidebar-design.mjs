#!/usr/bin/env node
// PRO-384: the sidebar as 02.01, 02.04, 02.13, 02.14, 02.18 and 02.19 draw it, at 1440 wide in dark and light.
// Grouped by project and by status: rows named by their session's title in the UI font at 14px, by project each 48px
// with its branch on a second line, or without that line 32px and a longer title whole over two, with no gap between rows, every session of a project listed, pinned ones in a Pinned group, sections headed by their icon,
// name and count under Sections with Projects below, the designed destinations with their shortcuts, an inset
// rounded selection, 13px list headings, row meta of 12px or more, status headers chevron first with a +, a "View" text
// button with Group by and Sort by, and the cloud organization as one row of its own with no "no repo" folders.
// Synthetic sessions; nothing is contacted.
// pnpm build && node scripts/webkit/sidebar-design.mjs
// Set SCREENSHOTS to a directory to also save the captures.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { FOCUS_NEXT, launch, open, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });

function setup({ layout, secondLine }) {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", sidebarLayout: layout, sidebarWidth: 268, branchSessions: "sidebar", animations: false }));
  if (!secondLine) localStorage.setItem("raccoon.prefs.sidebar.main", JSON.stringify({ sidebarLayout: layout, sidebarSecondLine: false }));
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const session = (id, title, projectPath, branch, minutes, extra = {}, tabStatus = "idle") => ({
    id, title, projectPath, cwd: `${projectPath}/.raccoon/worktrees/${id}`, worktreeName: id, branch, worktreeRemoved: false,
    created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false, activeTab: `${id}-tab`,
    tabs: [{ id: `${id}-tab`, title, titlePinned: true, harness: "claude", model: "", permissionMode: "default", status: tabStatus, created: at(minutes), modified: at(minutes) }],
    ...extra,
  });
  answers.list_projects = { projects: [{ path: "/repos/terminalx", name: "terminalx", kind: "git" }, { path: "/repos/server", name: "terminalx-server", kind: "git" }], lastSelected: null };
  answers.list_sessions = [
    session("s24", "Show the diff inside edit approvals", "/repos/terminalx", "raccoon/approval-diff", 1, {}, "waiting"),
    session("s23", "Fix duplicate permission cards", "/repos/terminalx", "raccoon/dedupe-permission-cards", 2, {}, "in_progress"),
    session("s22", "Per-project setup and run scripts", "/repos/terminalx", "raccoon/project-scripts", 3, {}, "completed"),
    session("s21", "Notarize release builds", "/repos/terminalx", "raccoon/notarize-release", 4, {}, "in_progress"),
    session("s20", "Session overview table", "/repos/terminalx", "raccoon/session-overview", 5, {}, "idle"),
    session("s19", "Push org events to the desktop", "/repos/server", "raccoon/org-event-channel", 6, { pinned: true }, "completed"),
    session("s18", "Seat-based Teams billing", "/repos/server", "raccoon/teams-billing", 7, {}, "idle"),
    session("s17", "Legacy archived migration notes", "/repos/terminalx", "raccoon/archived-notes", 20, { archived: true }),
  ];
  answers.list_workspaces = ({ projectPath }) => answers.list_sessions.filter((s) => s.projectPath === projectPath).map((s) => ({ path: s.cwd, name: s.worktreeName, branch: s.branch, head: "abc", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }));
  answers.session_summaries = [];
  answers.chats_dir = "/Chats";
  // A section across projects: one session of each (02.14).
  const sections = { revision: 1, sections: [{ id: "release", name: "Release 0.9", emoji: "🚀", sessions: ["s21", "s18"] }] };
  answers.local_sections = () => structuredClone(sections);
}

const px = (value) => Number.parseFloat(value);
const server = await serve();
const browser = await launch();
let failed = 0;
const runs = shots
  ? ["simple", "status"].flatMap((layout) => ["dark", "light"].map((colorScheme) => ({ layout, colorScheme, secondLine: true })))
  : [{ layout: "simple", colorScheme: "dark", secondLine: true }, { layout: "simple", colorScheme: "light", secondLine: false }, { layout: "status", colorScheme: "light", secondLine: true }];
try {
  for (const { layout, colorScheme, secondLine } of runs) {
    const name = `${layout === "simple" ? "by project" : "by status"}${secondLine ? "" : " without the second line"}, ${colorScheme}, 1440`;
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout, secondLine })});`, colorScheme });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const rail = await sidebar(page);
    const list = rail.getByTestId("conversation-list");
    await list.locator('[data-row-sessions~="s24"]').waitFor();
    await page.mouse.move(1400, 880);

    const facts = await page.evaluate((byProject) => {
      const box = (node) => node.getBoundingClientRect();
      const nav = document.querySelector('[data-testid="conversation-list"]');
      const local = [...nav.querySelectorAll("[data-row-sessions]")].filter((row) => !row.closest('[data-testid="cloud-org-list"]'));
      const titles = local.map((row) => row.querySelector("[data-row-title]"));
      const style = (node) => getComputedStyle(node);
      const px = (value) => Number.parseFloat(value);
      const group = nav.querySelector('[role="group"][aria-label="terminalx"]');
      const groupRows = group ? [...group.querySelectorAll("[data-row-sessions]")] : [];
      // Beside the word for what the chat wants there is less room: the title is cut there, right where the word stands,
      // and the row keeps its height. The hover card has it whole.
      const cutAtWord = (row) => {
        const word = row.querySelector('[data-testid="row-status-pill"]');
        const title = row.querySelector("[data-row-title]");
        const gap = word ? box(word).left - box(title).right : -1;
        return gap >= 0 && gap <= 12 && box(title).width >= box(row).width * 0.4;
      };
      // A title is whole: on one line in a 32px row, or on two when it is longer. Rows stand edge to edge.
      const whole = (row) => {
        const title = row.querySelector("[data-row-title]");
        if (cutAtWord(row)) return Math.round(box(title).height / Number.parseFloat(getComputedStyle(title).lineHeight)) <= 2 && box(row).height <= 54;
        const lines = Math.round(box(title).height / Number.parseFloat(getComputedStyle(title).lineHeight));
        return title.scrollHeight <= title.clientHeight + 1 && (lines === 1 ? Math.round(box(row).height) === 32 : lines === 2 && box(row).height <= 54);
      };
      // Whole, or cut only where the row's state and time begin: the agent's icon (f04a33859) takes the room of a few letters.
      const reachesMeta = (title) => {
        const row = title.closest("[data-row-sessions]");
        // What the row draws after the title: a state's mark, then the time.
        const after = [...row.querySelectorAll("[data-row-meta], [data-testid^='row-']")].map((node) => box(node)).filter((rect) => rect.width > 0 && rect.left >= box(title).right - 1).map((rect) => rect.left);
        const reaches = after.length > 0 && Math.min(...after) - box(title).right <= 12;
        return (title.scrollWidth <= title.clientWidth + 1 || reaches) && box(title).width >= box(row).width * 0.5;
      };
      // With the second line every row has one height, whatever it says or wants: a title of one line, and one line of 16px under it.
      const twoLines = (row) => {
        const title = row.querySelector("[data-row-title]");
        const line = row.querySelector('[data-testid="row-second-line"]');
        return !!line && Math.round(box(line).height) === 16 && box(line).top >= box(title).bottom - 1 && box(line).bottom <= box(row).bottom
          && Math.round(box(title).height / Number.parseFloat(getComputedStyle(title).lineHeight)) === 1 && (cutAtWord(row) || reachesMeta(title)) && Math.round(box(row).height) === 48;
      };
      const gaps = groupRows.slice(1).map((row, i) => Math.round(box(row).top - box(groupRows[i]).bottom));
      const section = nav.querySelector('[data-local-section="release"]');
      const sectionHeader = section?.querySelector('button[aria-expanded]');
      const sectionTitles = section ? [...section.querySelectorAll("[data-row-title]")] : [];
      const headings = [...nav.querySelectorAll('[data-testid="list-heading"] h2')];
      const meta = [...nav.querySelectorAll("[data-row-meta]")];
      const statusHeaders = [...nav.querySelectorAll("[data-status-group] > div > button[aria-expanded]")];
      const org = document.querySelector('[data-testid="cloud-org-list"]');
      const orgHeader = org?.querySelector("button[id^='list-org']");
      const cloudRows = [...document.querySelectorAll('[data-testid="cloud-session-row"]')];
      return {
        titles: titles.map((title) => title?.textContent),
        fonts: [...new Set(titles.map((title) => title && style(title).fontFamily))],
        sizes: [...new Set(titles.map((title) => title && style(title).fontSize))],
        // A row that wants attention has its project and branch on a second line; its name is still its title.
        branchText: titles.some((title) => /raccoon\/|approval diff/.test(title?.textContent ?? "")),
        monoInRows: local.some((row) => [...row.querySelectorAll("span")].some((span) => span.textContent && !span.closest("[data-row-meta]") && /mono/i.test(style(span).fontFamily))),
        titlesWhole: local.every((row) => whole(row) && !row.querySelector('[data-testid="row-second-line"]')),
        twoLines: local.every(twoLines),
        // Which row breaks the rule, and by how much, so that a failure says it without a second run.
        notWhole: local.filter((row) => !(row.querySelector('[data-testid="row-second-line"]') ? twoLines(row) : whole(row))).map((row) => {
          const title = row.querySelector("[data-row-title]");
          return { title: title.textContent, word: row.querySelector('[data-testid="row-status-pill"]')?.textContent ?? null, row: box(row).height, width: box(title).width, shown: title.clientHeight, needs: title.scrollHeight };
        }),
        // By status: two lines of one fixed height for a session that wants attention, one line for an idle one.
        shaped: local.every((row) => row.dataset.rowLines === "2" ? Math.round(box(row).height) === 46 && !!row.querySelector('[data-testid="row-second-line"]') : box(row).height <= 34 && !row.querySelector('[data-testid="row-second-line"]')),
        faces: document.querySelectorAll('[data-testid="bot-face"], [data-testid="chat-mark"], [data-testid="chat-preview"]').length,
        groupCount: groupRows.length,
        gaps,
        rowHeights: groupRows.map((row) => Math.round(box(row).height)),
        viewAll: [...nav.querySelectorAll("button")].some((button) => /View all|Show less/.test(button.textContent)),
        sectionIcon: sectionHeader ? sectionHeader.firstElementChild?.textContent : null,
        sectionChevronFirst: !!sectionHeader?.firstElementChild?.querySelector("svg.lucide-chevron-down, [data-icon='ChevronDown']"),
        sectionLabel: sectionHeader?.getAttribute("aria-label"),
        sectionTitlesWhole: sectionTitles.length > 0 && sectionTitles.every(reachesMeta),
        sectionLocation: section ? /terminalx ·|raccoon\//.test(section.textContent) : null,
        headings: headings.map((heading) => heading.textContent),
        headingsStyled: headings.length > 0 && headings.every((heading) => style(heading).fontSize === "13px" && Number(style(heading).fontWeight) >= 500),
        sectionsBeforeProjects: (() => {
          const sections = headings.find((heading) => heading.textContent === "Sections");
          // Beside a cloud organization, Local is a row like the organization's and heads the projects (02.04).
          const projects = [...nav.querySelectorAll("h2, button")].find((node) => node.textContent === "Projects" || ["Projects", "Local"].includes(node.getAttribute("aria-label")));
          return byProject ? !!sections && !!projects && box(sections).top < box(section).top && box(section).bottom <= box(projects).top + 1 : true;
        })(),
        pinned: (() => {
          const pinned = nav.querySelector('[data-testid="pinned-group"]');
          return byProject ? !!pinned?.querySelector('[data-row-sessions~="s19"]') && !nav.querySelector('[role="group"][aria-label="terminalx-server"] [data-row-sessions~="s19"]') : true;
        })(),
        metaSizes: [...new Set(meta.map((node) => px(style(node).fontSize)))],
        statusChevronFirst: statusHeaders.length > 0 && statusHeaders.every((button) => button.firstElementChild?.tagName.toLowerCase() === "svg"),
        statusCount: statusHeaders.length,
        orgMark: !!org?.querySelector('[data-testid="cloud-org-mark"]'),
        orgNote: orgHeader?.textContent ?? null,
        noRepo: /no repo\b/.test(document.querySelector('[data-testid="sidebar-rail"]').textContent),
        cloudRowHeights: [...new Set(cloudRows.map((row) => Math.round(box(row).height)))],
        cloudGuideLines: [...document.querySelectorAll('[data-testid="cloud-project-sessions"] ul')].some((ul) => px(style(ul).borderLeftWidth) > 0),
        sideways: nav.scrollWidth > nav.clientWidth + 1,
      };
    }, layout === "simple");

    // What a row had to cut is whole in its hover card.
    const wanting = list.locator('[data-row-sessions~="s24"] button[data-row-trigger]').first();
    await wanting.hover();
    const card = page.getByTestId("session-hover").filter({ visible: true }).first();
    await card.waitFor();
    const cardTitle = await card.evaluate((node) => {
      const title = [...node.querySelectorAll("span")].find((span) => span.textContent === "Show the diff inside edit approvals");
      return !!title && title.scrollWidth <= title.clientWidth + 1 && title.scrollHeight <= title.clientHeight + 1;
    });
    await page.mouse.move(1400, 880);
    await card.waitFor({ state: "hidden" });

    // Compact top chrome: New session and the pages in destination-list, Home + Search in titlebar, utility row in footer.
    const destinations = rail.getByTestId("destination-list");
    const names = await destinations.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.querySelector("[data-destination-label]")?.textContent ?? [...button.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("")));
    const chips = await destinations.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.querySelector("kbd")?.textContent ?? null));
    const titlebar = rail.getByTestId("sidebar-titlebar");
    const titlebarButtons = await titlebar.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    const footer = rail.getByTestId("sidebar-footer");
    const footerButtons = await footer.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    // The row: Settings leads, then Pull requests while a session with a repository is open; Update and Account sit at the
    // far end. Issues is a page of the list above. Usage is the status bar's.
    // Hovering or focusing an icon moves nothing, and at the narrowest sidebar (200px) the row stays on one line.
    const footerRow = async () => footer.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const hasSettingsKbd = !!node.querySelector('[data-testid="sidebar-footer-settings-kbd"]');
      const buttons = [...node.querySelectorAll("button")].map((button) => {
        const r = button.getBoundingClientRect();
        // Positions within the row, so the window settling around the sidebar is not read as a hover or focus shift.
        return { label: button.getAttribute("aria-label"), text: button.textContent.trim(), x: Math.round(r.x - rect.x), top: Math.round(r.top - rect.top), width: Math.round(r.width), height: Math.round(r.height), inside: r.left >= rect.left - 0.5 && r.right <= rect.right + 0.5 };
      });
      return { width: Math.round(rect.width), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, buttons, hasSettingsKbd, overflow: node.scrollWidth > node.clientWidth + 1, oneLine: new Set(buttons.map((button) => button.top)).size <= 1 };
    });
    const footerAtRest = await footerRow();
    let footerShift = false;
    const prsWithoutSession = await footer.getByRole("button", { name: "Pull requests", exact: true }).count();
    for (const label of ["Settings", footerButtons.at(-1)]) {
      await footer.getByRole("button", { name: label, exact: true }).hover();
      footerShift ||= JSON.stringify((await footerRow()).buttons) !== JSON.stringify(footerAtRest.buttons);
    }
    await page.mouse.move(0, 0);
    await footer.getByRole("button", { name: "Settings", exact: true }).focus();
    await page.keyboard.press(FOCUS_NEXT);
    const focusedInFooter = await footer.evaluate((node) => node.contains(document.activeElement) && document.activeElement.getAttribute("aria-label"));
    footerShift ||= JSON.stringify((await footerRow()).buttons) !== JSON.stringify(footerAtRest.buttons);
    // With a session open, its repository's pull requests are one press away; the row is measured at its fullest.
    await list.locator('[data-row-sessions~="s24"] button[data-row-trigger]').first().click();
    const prs = footer.getByRole("button", { name: "Pull requests", exact: true });
    await prs.waitFor();
    await page.mouse.move(0, 0);
    const footerWithSession = await footerRow();
    await prs.hover();
    footerShift ||= JSON.stringify((await footerRow()).buttons) !== JSON.stringify(footerWithSession.buttons);
    const prsLive = (await prs.getAttribute("aria-disabled")) === null && footerWithSession.buttons[1]?.label === "Pull requests";
    await page.mouse.move(0, 0);
    const footerNarrow = await footer.evaluate((node) => {
      const sidebar = node.closest("[data-sidebar-footer-frame]").parentElement;
      const before = sidebar.style.width;
      sidebar.style.width = "200px";
      const rect = node.getBoundingClientRect();
      const boxes = [...node.querySelectorAll("button")].map((button) => {
        const r = button.getBoundingClientRect();
        return { label: button.getAttribute("aria-label"), x: Math.round(r.x - rect.x), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right - rect.x) };
      });
      const tops = new Set(boxes.map((box) => box.top));
      const clipped = [...node.querySelectorAll("button")].some((button) => button.getBoundingClientRect().right > rect.right + 0.5);
      const result = { width: Math.round(rect.width), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, boxes, overflow: node.scrollWidth > node.clientWidth + 1, oneLine: tops.size <= 1, clipped };
      sidebar.style.width = before;
      return result;
    });
    const topChromeHeight = await rail.evaluate((node) => {
      const railRect = node.getBoundingClientRect();
      const navRect = node.querySelector('[data-testid="conversation-list"]')?.getBoundingClientRect();
      return navRect ? Math.round(navRect.top - railRect.top) : 999;
    });
    await titlebar.getByTestId("sidebar-titlebar-home").click();
    const selected = await titlebar.locator('[aria-pressed="true"]').evaluate((button) => {
      const r = button.getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height), radius: getComputedStyle(button).borderTopLeftRadius, label: button.getAttribute("aria-label") };
    });
    // Pinned Archived footer disclosure row opens the dedicated Archived sub-view and returns cleanly.
    const archivedEntry = rail.getByTestId("sidebar-archived-entry");
    const archivedEntryVisible = await archivedEntry.isVisible();
    const archivedEntryCount = archivedEntryVisible ? (await archivedEntry.getByTestId("sidebar-archived-count").textContent())?.trim() : null;
    await archivedEntry.click();
    await rail.getByTestId("sidebar-archived-view").waitFor();
    const archivedViewOk = await rail.evaluate(() => {
      const view = document.querySelector('[data-testid="sidebar-archived-view"]');
      return !!view && !!view.querySelector('[data-testid="sidebar-archived-search"]') && view.textContent.includes("Legacy archived migration notes");
    });
    await rail.getByTestId("sidebar-archived-back").click();
    await list.locator('[data-row-sessions~="s24"]').waitFor();
    if (shots) {
      const box = await rail.boundingBox();
      await page.screenshot({ path: join(shots, `sidebar-design-${layout}-${colorScheme}.png`), clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
    }

    // The View popover: compact 6-row default (Group by >, Sort by >, Archived only, Second line, Select sessions, Advanced), expanding to Filters, Pin automatically, Mark all as read.
    const view = rail.getByTestId("sidebar-filter");
    const viewLabel = ((await view.getAttribute("aria-label")) ?? "").trim();
    await view.click();
    const menu = page.getByTestId("sidebar-view-popover");
    await menu.waitFor();
    const collapsedRows = await menu.locator(':scope > [role^="menuitem"]').evaluateAll((items) => items.map((item) => item.textContent.trim()));
    await menu.getByRole("menuitem", { name: /^Group by/ }).hover();
    await page.getByRole("menuitemradio", { name: "Repo" }).waitFor();
    const groupChoices = await page.getByRole("menu").last().getByRole("menuitemradio").evaluateAll((items) => items.map((item) => item.textContent.trim()));
    await menu.getByRole("menuitemcheckbox", { name: "Archived only" }).hover();
    await menu.getByRole("menuitem", { name: /^Sort by/ }).hover();
    await page.getByRole("menuitemradio", { name: "Manual order" }).waitFor();
    const sortChoices = await page.getByRole("menu").last().getByRole("menuitemradio").evaluateAll((items) => items.map((item) => item.textContent.trim()));
    await menu.getByTestId("view-advanced-toggle").click();
    const expandedRows = await menu.locator(':scope > [role^="menuitem"]').evaluateAll((items) => items.map((item) => item.textContent.trim()));
    if (shots) {
      // After the menu's fade-in.
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `sidebar-design-${layout}-${colorScheme}-view-menu.png`), clip: { x: 0, y: 0, width: 560, height: 700 } });
    }
    await page.keyboard.press("Escape");

    // A status header's + shows on hover.
    let statusAdd = true;
    if (layout === "status") {
      const header = list.locator("[data-status-group] > div").first();
      await header.hover();
      statusAdd = await header.getByRole("button", { name: /^New session/ }).isVisible();
    }

    const titles = ["Show the diff inside edit approvals", "Fix duplicate permission cards", "Per-project setup and run scripts", "Session overview table"];
    // The footer's measurements on their own line, so a fit failure shows its cause without reading the full dump.
    const footerFits = footerAtRest.oneLine && !footerAtRest.overflow && footerAtRest.buttons.every((button) => button.inside) && footerNarrow.oneLine && !footerNarrow.overflow && !footerNarrow.clipped;
    if (!footerFits) console.log(`footer ${name}: ${JSON.stringify({ atRest: footerAtRest, narrow: footerNarrow })}`);
    if (layout === "simple" && facts.notWhole.length) console.log(`rows ${name}: ${JSON.stringify(facts.notWhole)}`);
    failed += report(name, {
      "rows are named by their session's title, not a branch": titles.every((title) => facts.titles.includes(title)) && !facts.branchText,
      "titles are in the UI font at 14px, with no mono label in the row": facts.fonts.every((font) => !/mono/i.test(font)) && facts.sizes.every((size) => size === "14px") && !facts.monoInRows,
      [layout !== "simple" ? "rows are two lines when they want attention and one when idle, with no bot faces"
        : secondLine ? "rows are their title on one line, cut only where its state or time begins, and one line under it, all 48px, with no bot faces"
        : "rows are their title, whole on one line or two, with no bot faces or location lines"]: (layout !== "simple" ? facts.shaped : secondLine ? facts.twoLines : facts.titlesWhole) && facts.faces === 0,
      "the hover card has the whole title of a row that cut it": cardTitle,
      ...(layout === "simple" ? {
        "a section's titles take their row, with no project · branch label": facts.sectionTitlesWhole && facts.sectionLocation === false,
        "a project lists all its sessions, with no View all": facts.groupCount === 4 && !facts.viewAll,
        [`rows stand edge to edge, ${secondLine ? "each 48px" : "32px for a title of one line"}`]: facts.gaps.length > 0 && facts.gaps.every((gap) => gap <= 1 && gap === facts.gaps[0]) && (secondLine ? facts.rowHeights.every((height) => height === 48) : facts.rowHeights.includes(32)),
        "pinned sessions are in the Pinned group, not their project": facts.pinned,
        "a section's header is its icon, name and count, with no leading chevron": facts.sectionIcon === "🚀" && !facts.sectionChevronFirst && facts.sectionLabel === "Release 0.9 2",
        "Sections heads the sections, and Projects (or Local, beside an organization) follows them": facts.headings[0] === "Sections" && facts.sectionsBeforeProjects,
      } : {
        "the list is headed Sessions · by status": facts.headings[0]?.startsWith("Sessions") && facts.headings[0]?.includes("by status"),
        "status headers lead with their chevron": facts.statusChevronFirst && facts.statusCount >= 3,
        "a status header's + shows on hover": statusAdd,
      }),
      "top destination list keeps New session, New team, Overview, Cloud VMs, Automations, Plugins and Issues without boxed keycaps":
        JSON.stringify(names) === JSON.stringify(["New session", "New team", "Overview", "Cloud VMs", "Automations", "Plugins", "Issues"]) && chips.length === 7 && chips.every((chip) => chip === null),
      "titlebar exposes compact Home and Search icon buttons with active rounded state":
        titlebarButtons.includes("Home") && titlebarButtons.includes("Search") && selected.label === "Home" && px(selected.radius) > 0,
      "top chrome height is compacted (<= 264px before conversation list: 230 for five destinations, and Issues' row of 34)": topChromeHeight <= 264,
      "footer is a row led by Settings, with Account last":
        footerButtons.length === 2 && footerButtons[0] === "Settings" &&
        /^(Account|Sign in|Finish signing in)$/.test(footerButtons.at(-1) ?? ""),
      // Without a picture, the account's stands for it with its first letter.
      "footer icons carry no text (including Settings)":
        !footerAtRest.hasSettingsKbd &&
        footerWithSession.buttons.every((button) => button.text === "" || (button.label === "Account" && button.text.length === 1)),
      "footer has no usage button": !footerButtons.some((btn) => /usage/i.test(btn ?? "")),
      "footer icons fit on one line with no overflow at rest": [footerAtRest, footerWithSession].every((row) => row.oneLine && !row.overflow && row.buttons.every((button) => button.inside)),
      "footer icons do not move on hover or keyboard focus": !footerShift && focusedInFooter === footerButtons.at(-1),
      "Pull requests is not drawn while no session is open, and live after Settings once one is": prsWithoutSession === 0 && prsLive,
      "footer row fits a 200px sidebar on one line, nothing clipped": footerNarrow.oneLine && !footerNarrow.overflow && !footerNarrow.clipped,
      "pinned Archived disclosure row opens dedicated searchable Archived sub-view":
        archivedEntryVisible && archivedEntryCount === "1" && archivedViewOk,
      "list headings are 13px and medium-weight": facts.headingsStyled,
      "row meta is at least 12px": facts.metaSizes.length > 0 && facts.metaSizes.every((size) => size >= 12),
      "the organization is one row: its mark, name and cloud note": facts.orgMark && /cloud/.test(facts.orgNote ?? ""),
      "cloud sessions are compact single-line rows, with no no-repo chip or guide line": !facts.noRepo && !facts.cloudGuideLines && facts.cloudRowHeights.every((height) => height >= 30 && height <= 34),
      "View is a compact 6-row popover with Group by / Sort by flyouts and expandable Advanced section, and Select sessions":
        viewLabel.startsWith("View") &&
        collapsedRows.length === 6 &&
        collapsedRows[0].startsWith("Group by") &&
        collapsedRows[1].startsWith("Sort by") &&
        collapsedRows[2] === "Archived only" &&
        collapsedRows[3] === "Second line" &&
        collapsedRows[4] === "Select sessions" &&
        collapsedRows[5] === "Advanced" &&
        JSON.stringify(groupChoices) === JSON.stringify(["Project", "Repo", "Environment", "Status", "None"]) &&
        JSON.stringify(sortChoices) === JSON.stringify(["Last response", "Created", "Manual order"]) &&
        JSON.stringify(expandedRows.slice(6)) === JSON.stringify(["Filters", "Pin automatically", "Mark all as read"]),
      "the sidebar does not scroll sideways": !facts.sideways,
      "no browser errors": errors.length === 0,
    }, { facts, names, chips, titlebarButtons, footerButtons, footerAtRest, footerNarrow, footerWithSession, prsWithoutSession, topChromeHeight, selected, archivedEntryVisible, archivedEntryCount, archivedViewOk, viewLabel, collapsedRows, groupChoices, sortChoices, expandedRows, errors });
    await page.close();
  }

  // The footer's widest case: a session open and an update ready, so Settings, Pull requests, Update and Account, with
  // live usage. The row still fits a 200px sidebar on one line with nothing clipped. Usage is in one place, the status
  // bar along the window's edge, whether the sidebar is open or closed.
  for (const colorScheme of ["dark", "light"]) {
    const name = `footer, live usage and an update, ${colorScheme}, 200px`;
    const busy = () => {
      const { answers } = window.__PW_STUB__;
      const now = Date.now();
      answers.list_harnesses = [{ id: "claude", name: "Claude", available: true }];
      answers.status_bar_settings = () => ({ visible: true, usage: true, resources: false, percent: "used", usageMode: "detailed", usageRefreshMinutes: 5 });
      answers.status_usage_snapshot = () => ({
        revision: 1,
        claude: { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: Date.now() },
        windows: [{ agent: "claude", key: "five_hour", label: "5h", usedPercent: 82, resetsAt: now + 2 * 60 * 60_000, windowMinutes: 300, updatedAt: Date.now(), stale: false }],
      });
      answers.status_usage_refresh = () => answers.status_usage_snapshot();
      answers.status_resource_overview = { agentCount: 0, orphanCount: 0, rssBytes: null, pressure: null };
      // A found update, as the first background check reports it.
      answers.app_update_check = { id: "synthetic-update", version: "99.0.0" };
    };
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout: "simple", secondLine: true })});(${busy})();`, colorScheme });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const rail = await sidebar(page);
    const footer = rail.getByTestId("sidebar-footer");
    await rail.locator('[data-row-sessions~="s24"] button[data-row-trigger]').first().click();
    await footer.getByRole("button", { name: "Pull requests", exact: true }).waitFor();
    // The first update check runs 15 seconds after launch.
    await footer.locator('[data-testid="sidebar-update"], [role="status"][aria-label^="Installing update"]').first().waitFor({ timeout: 40_000 });
    const measure = () => footer.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const controls = [...node.querySelectorAll('button, [role="status"]')].filter((element) => element.getClientRects().length > 0);
      const boxes = controls.map((element) => {
        const r = element.getBoundingClientRect();
        return { label: element.getAttribute("aria-label"), text: element.textContent.trim(), x: Math.round(r.x - rect.x), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right - rect.x) };
      });
      return {
        width: Math.round(rect.width),
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        boxes,
        overflow: node.scrollWidth > node.clientWidth + 1,
        oneLine: new Set(boxes.map((box) => box.top + box.height / 2)).size <= 1,
        clipped: controls.some((element) => element.getBoundingClientRect().right > rect.right + 0.5 || element.getBoundingClientRect().left < rect.left - 0.5),
      };
    });
    const atRest = await measure();
    const narrow = await footer.evaluate((node) => {
      const column = node.closest("[data-sidebar-footer-frame]").parentElement;
      column.dataset.footerProbeWidth = column.style.width;
      column.style.width = "200px";
    }).then(measure);
    await footer.evaluate((node) => {
      const column = node.closest("[data-sidebar-footer-frame]").parentElement;
      column.style.width = column.dataset.footerProbeWidth ?? "";
      delete column.dataset.footerProbeWidth;
    });
    const barUsage = page.locator("[data-status-bar] [data-usage-agent]").first();
    const inBar = () => barUsage.waitFor({ timeout: 5_000 }).then(() => true, () => false);
    const besideOpenSidebar = await inBar();
    const footerUsage = await footer.getByRole("button", { name: /%|usage/i }).count();
    await rail.getByRole("button", { name: "Hide sidebar" }).click();
    const withoutSidebar = await inBar();
    const labels = narrow.boxes.map((box) => box.label ?? "");
    const fits = (row) => row.oneLine && !row.overflow && !row.clipped;
    if (!fits(atRest) || !fits(narrow)) console.log(`footer ${name}: ${JSON.stringify({ atRest, narrow })}`);
    failed += report(name, {
      "every control is present: Settings, Pull requests, Update, Account; no inline shortcut text":
        JSON.stringify(labels.slice(0, 2)) === JSON.stringify(["Settings", "Pull requests"]) &&
        narrow.boxes[0]?.text === "" &&
        labels.some((label) => /^(Install TerminalX|Installing update)/.test(label)) &&
        /^(Account|Sign in|Finish signing in)$/.test(labels.at(-1)),
      "the full row sits on one line, centred, with nothing clipped at rest": fits(atRest),
      "the full row fits a 200px sidebar on one line, centred, with nothing clipped": fits(narrow),
      "usage is in the status bar with the sidebar open and closed, and not in the footer too": besideOpenSidebar && withoutSidebar && footerUsage === 0,
      "no browser errors": errors.length === 0,
    }, { atRest, narrow, besideOpenSidebar, withoutSidebar, footerUsage, errors });
    await page.close();
  }

  // Everything the footer can hold at once: a repository, and updates of agents and of the app. Usage and running agents
  // are on, and stay in the status bar. Every button stays whole and the account last.
  for (const accountRow of [false, true]) {
    const everything = ({ accountRow }) => {
      const later = window.setTimeout.bind(window);
      window.setTimeout = (run, delay, ...rest) => later(run, delay === 15000 || delay === 20000 ? 50 : delay, ...rest);
      if (accountRow) localStorage.setItem("terminalx.sidebar.visibility", JSON.stringify({ showAccountFooter: true }));
      const { answers } = window.__PW_STUB__;
      const now = Date.now();
      answers.list_harnesses = [{ id: "claude", name: "Claude", available: true }];
      answers.status_bar_settings = () => ({ visible: true, usage: true, resources: true, percent: "used", usageMode: "detailed", usageRefreshMinutes: 5 });
      answers.status_usage_snapshot = () => ({
        revision: 1,
        claude: { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now },
        windows: [{ agent: "claude", key: "five_hour", label: "5h", usedPercent: 100, resetsAt: now + 2 * 60 * 60_000, windowMinutes: 300, updatedAt: now, stale: false }],
      });
      answers.status_usage_refresh = () => answers.status_usage_snapshot();
      answers.status_resource_overview = { agentCount: 12, orphanCount: 0, rssBytes: 1_000_000_000, pressure: null };
      answers.app_update_check = { id: "synthetic-update", version: "99.0.0" };
      answers.agent_updates_check = [{ harness: "claude", name: "Claude Code", installed: "2.1.341", latest: "2.1.358", behind: true, offer: { action: "run", command: "claude update", installedWith: null, inPlace: false } }];
    };
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout: "simple", secondLine: true })});(${everything})(${JSON.stringify({ accountRow })});`, colorScheme: "light" });
    page.setDefaultTimeout(30_000);
    const rail = await sidebar(page);
    const footer = rail.getByTestId(accountRow ? "sidebar-account-row" : "sidebar-footer");
    // Before the session opens: that one waits for an answer, and the card steps aside for it.
    await page.getByTestId("agent-updates-card").getByRole("button", { name: "Later" }).click();
    await rail.locator('[data-row-sessions~="s24"] button[data-row-trigger]').first().click();
    for (const id of ["sidebar-update", "sidebar-agent-updates"]) await footer.getByTestId(id).waitFor();
    await page.locator("[data-status-bar]").getByRole("button", { name: /^12 live agents/ }).waitFor();
    const widths = {};
    for (const width of [200, 219, 220, 229, 230, 259, 260, 280, 340]) {
      widths[width] = await footer.evaluate(async (node, width) => {
        const column = node.parentElement.parentElement;
        column.style.width = `${width}px`;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const row = node.getBoundingClientRect();
        const drawn = [...node.querySelectorAll("button")].map((button) => {
          const box = button.getBoundingClientRect();
          // What shows of it: its own box, cut by the row and by the room its group has.
          const room = [row, ...(button.closest(".overflow-hidden") ? [button.parentElement.closest(".overflow-hidden").getBoundingClientRect()] : [])];
          const shown = [Math.max(box.left, ...room.map((r) => r.left)), Math.max(box.top, ...room.map((r) => r.top)), Math.min(box.right, ...room.map((r) => r.right)), Math.min(box.bottom, ...room.map((r) => r.bottom))];
          const seen = shown[2] - shown[0] > 0.5 && shown[3] - shown[1] > 0.5;
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { label: button.getAttribute("aria-label") ?? button.textContent.trim(), left: box.left - row.left, right: box.right - row.left, middle: box.top + box.height / 2 - row.top, seen, whole: shown[0] - box.left < 0.6 && box.right - shown[2] < 0.6 && shown[1] - box.top < 0.6 && box.bottom - shown[3] < 0.6, pressable: button.contains(hit) };
        }).filter((button) => button.seen);
        return { row: row.width, overflow: node.scrollWidth > node.clientWidth + 1, drawn };
      }, width);
    }
    // At 340 the column lies under the page beside it, so there only what it shows is read.
    const rows = Object.entries(widths).filter(([width]) => Number(width) <= 280).map(([, row]) => row);
    const whole = (row) => !row.overflow && row.drawn.every((button) => button.whole && button.pressable) && Math.max(...row.drawn.map((button) => button.middle)) - Math.min(...row.drawn.map((button) => button.middle)) < 1;
    const has = (row, name) => row.drawn.some((button) => name.test(button.label));
    failed += report(`footer, everything at once${accountRow ? ", account row" : ""}`, {
      "every button that shows is whole, in line and can be pressed, from 200 to 280px": rows.every(whole),
      "both updates, Settings and the account show at every width": rows.every((row) => [/agent update/, /^(Install TerminalX|Update)/, /^Settings$/, accountRow ? /^A$/ : /^Account$/].every((name) => has(row, name))),
      "usage and the agent count are not in the footer": Object.values(widths).every((row) => !has(row, /% used|live agents/)),
    }, { widths });
    await page.close();
  }

  // The word for what a chat wants gives way to its name: without room for both, only its coloured dot is left. The word
  // is still read out, and stands in the hover card. Measured at the narrowest sidebar, just above where the later of the two changes (this list scrolls, so 8px less), and at 268.
  {
    const name = "names beside a word, dark";
    const onMain = () => {
      const { answers } = window.__PW_STUB__;
      const [asks, , , , idle] = answers.list_sessions;
      for (const [id, from] of [["m1", asks], ["m2", idle], ["m3", idle]]) {
        answers.list_sessions.push({ ...from, id, title: `Main ${id}`, cwd: "/repos/terminalx", worktreeName: null, branch: "main", activeTab: `${id}-tab`, tabs: [{ ...from.tabs[0], id: `${id}-tab`, title: `Main ${id}` }] });
      }
      const listed = answers.list_workspaces;
      answers.list_workspaces = (args) => [...new Map(listed(args).map((entry) => [entry.path, entry])).values()];
    };
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout: "simple", secondLine: true })});(${onMain})();`, colorScheme: "dark" });
    page.setDefaultTimeout(30_000);
    const list = (await sidebar(page)).getByTestId("conversation-list");
    await list.locator('[data-row-sessions~="s24"]').waitFor();
    const at = async (width) => {
      await page.evaluate((width) => document.documentElement.style.setProperty("--sidebar-w", `${width}px`), width);
      await page.waitForFunction((width) => Math.round(document.querySelector('[data-testid="sidebar-rail"]').getBoundingClientRect().width) === width, width);
      return page.evaluate(() => {
        const box = (node) => node.getBoundingClientRect();
        const read = (row, title) => {
          const word = row.querySelector('[data-testid="row-status-pill"]');
          const [dot, label] = word.firstElementChild.children;
          const button = row.querySelector("button[data-row-trigger]");
          const last = [...button.querySelectorAll(":scope > *")].at(-1);
          return { name: Math.round(box(title).width), share: box(title).width / box(row).width, dot: box(dot).width > 0, word: box(label).width > 0, height: Math.round(box(row).height), end: Math.round(box(row).right - box(last).right), said: document.getElementById(button.getAttribute("aria-describedby"))?.textContent ?? "" };
        };
        const chat = document.querySelector('[data-testid="conversation-list"] [role="group"][aria-label="terminalx"] [data-row-sessions~="s24"]');
        const line = [...document.querySelectorAll('[data-testid="conversation-list"] button[aria-expanded="false"]')].find((button) => /^main/.test(button.textContent));
        return { chat: read(chat, chat.querySelector("[data-row-title]")), folded: read(line.parentElement, line.querySelector(".truncate")) };
      });
    };
    const narrow = await at(200), above = await at(264), usual = await at(268);
    const kinds = ["chat", "folded"];
    failed += report(name, {
      "at 200px only the dot is left, and the name has the room": kinds.every((kind) => narrow[kind].dot && !narrow[kind].word) && narrow.chat.share >= 0.6 && narrow.folded.share >= 0.33,
      "just above the change the word is there and the name can still be read": kinds.every((kind) => above[kind].dot && above[kind].word) && above.chat.name >= 70 && above.folded.name >= 44,
      "at 268px the word is there": kinds.every((kind) => usual[kind].word),
      "the row's height and its end stay where they are": kinds.every((kind) => [narrow, above].every((width) => width[kind].height === usual[kind].height && width[kind].end === usual[kind].end)) && usual.chat.height === 48 && usual.folded.height === 32,
      "a screen reader is told at every width": kinds.every((kind) => [narrow, above, usual].every((width) => /Needs you/.test(width[kind].said))),
    }, { narrow, above, usual });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
