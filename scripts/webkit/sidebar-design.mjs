#!/usr/bin/env node
// PRO-384: the sidebar as 02.01, 02.04, 02.13, 02.14, 02.18 and 02.19 draw it, at 1440 wide in dark and light.
// Grouped by project and by status: rows named by their session's title in the UI font at 12px (PRO-176 --type-xs), one line on a
// 30px pitch, every session of a project listed, pinned ones in a Pinned group, sections headed by their icon,
// name and count under SECTIONS with PROJECTS below, the designed destinations with their shortcuts, an inset
// rounded selection, uppercase list headings, 12px row meta, status headers chevron first with a +, a "View" text
// button with GROUP BY and SORT BY, and the cloud organization as one row of its own with no "no repo" folders.
// Synthetic sessions; nothing is contacted.
// pnpm build && node scripts/webkit/sidebar-design.mjs
// Set SCREENSHOTS to a directory to also save the captures.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });

function setup({ layout }) {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", sidebarLayout: layout, sidebarWidth: 268, branchSessions: "sidebar", animations: false }));
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const session = (id, title, projectPath, branch, minutes, extra = {}) => ({
    id, title, projectPath, cwd: `${projectPath}/.raccoon/worktrees/${id}`, worktreeName: id, branch, worktreeRemoved: false,
    created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false, activeTab: `${id}-tab`,
    tabs: [{ id: `${id}-tab`, title, titlePinned: true, harness: "claude", model: "", permissionMode: "default", status: "idle", created: at(minutes), modified: at(minutes) }],
    ...extra,
  });
  answers.list_projects = { projects: [{ path: "/repos/terminalx", name: "terminalx", kind: "git" }, { path: "/repos/server", name: "terminalx-server", kind: "git" }], lastSelected: null };
  answers.list_sessions = [
    session("s24", "Show the diff inside edit approvals", "/repos/terminalx", "raccoon/approval-diff", 1, { manualStatus: "in_progress" }),
    session("s23", "Fix duplicate permission cards", "/repos/terminalx", "raccoon/dedupe-permission-cards", 2, { manualStatus: "in_progress" }),
    session("s22", "Per-project setup and run scripts", "/repos/terminalx", "raccoon/project-scripts", 3, { manualStatus: "in_review" }),
    session("s21", "Notarize release builds", "/repos/terminalx", "raccoon/notarize-release", 4, { manualStatus: "in_review" }),
    session("s20", "Session overview table", "/repos/terminalx", "raccoon/session-overview", 5, { manualStatus: "backlog" }),
    session("s19", "Push org events to the desktop", "/repos/server", "raccoon/org-event-channel", 6, { manualStatus: "in_review", pinned: true }),
    session("s18", "Seat-based Teams billing", "/repos/server", "raccoon/teams-billing", 7, { manualStatus: "backlog" }),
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
  ? ["simple", "status"].flatMap((layout) => ["dark", "light"].map((colorScheme) => ({ layout, colorScheme })))
  : [{ layout: "simple", colorScheme: "dark" }, { layout: "status", colorScheme: "light" }];
try {
  for (const { layout, colorScheme } of runs) {
    const name = `${layout === "simple" ? "by project" : "by status"}, ${colorScheme}, 1440`;
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout })});`, colorScheme });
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
      const tops = groupRows.map((row) => box(row).top);
      const pitches = tops.slice(1).map((top, i) => Math.round(top - tops[i]));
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
        branchText: local.some((row) => /raccoon\/|approval diff/.test(row.querySelector("button")?.textContent ?? "")),
        monoInRows: local.some((row) => [...row.querySelectorAll("span")].some((span) => span.textContent && !span.closest("[data-row-meta]") && /mono/i.test(style(span).fontFamily))),
        oneLine: local.every((row) => box(row).height <= 34),
        faces: document.querySelectorAll('[data-testid="bot-face"], [data-testid="chat-mark"], [data-testid="chat-preview"]').length,
        groupCount: groupRows.length,
        pitches,
        viewAll: [...nav.querySelectorAll("button")].some((button) => /View all|Show less/.test(button.textContent)),
        sectionIcon: sectionHeader ? sectionHeader.firstElementChild?.textContent : null,
        sectionChevronFirst: !!sectionHeader?.firstElementChild?.querySelector("svg.lucide-chevron-down, [data-icon='ChevronDown']"),
        sectionLabel: sectionHeader?.getAttribute("aria-label"),
        sectionTitlesWhole: sectionTitles.length > 0 && sectionTitles.every((title) => title.scrollWidth <= title.clientWidth + 1 && box(title).width >= box(title.closest("[data-row-sessions]")).width * 0.5),
        sectionLocation: section ? /terminalx ·|raccoon\//.test(section.textContent) : null,
        headings: headings.map((heading) => heading.textContent),
        headingsStyled: headings.length > 0 && headings.every((heading) => style(heading).fontSize === "12px" && Number(style(heading).fontWeight) >= 500),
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

    // Compact top chrome: primary New session pill in destination-list, Home + Search in titlebar, utility icon strip in footer.
    const destinations = rail.getByTestId("destination-list");
    const names = await destinations.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.querySelector("[data-destination-label]")?.textContent ?? [...button.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("")));
    const chips = await destinations.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.querySelector("kbd")?.textContent ?? null));
    const titlebar = rail.getByTestId("sidebar-titlebar");
    const titlebarButtons = await titlebar.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    const footer = rail.getByTestId("sidebar-footer");
    const footerButtons = await footer.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    // The icon row: Settings with its key hint, Pull requests and Issues lead; Update and Account sit at the far end.
    // Usage is not in the footer at all; the status bar keeps it.
    // Hovering or focusing an icon moves nothing, and at the narrowest sidebar (200px) the row stays on one line.
    const footerRow = async () => footer.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const kbd = node.querySelector('[data-testid="sidebar-footer-settings-kbd"]');
      const kbdRects = kbd ? [...kbd.getClientRects()] : [];
      const settingsRect = node.querySelector('[data-testid="sidebar-footer-settings"]').getBoundingClientRect();
      const hint = { text: kbd?.textContent ?? null, visible: kbdRects.length > 0 && kbdRects[0].width > 0, lines: kbdRects.length, inside: kbdRects.every((r) => r.left >= settingsRect.left - 0.5 && r.right <= settingsRect.right + 0.5), fontSize: kbd ? getComputedStyle(kbd).fontSize : null };
      const buttons = [...node.querySelectorAll("button")].map((button) => {
        const r = button.getBoundingClientRect();
        // Positions within the row, so the window settling around the sidebar is not read as a hover or focus shift.
        return { label: button.getAttribute("aria-label"), text: button.textContent.trim(), x: Math.round(r.x - rect.x), top: Math.round(r.top - rect.top), width: Math.round(r.width), height: Math.round(r.height), inside: r.left >= rect.left - 0.5 && r.right <= rect.right + 0.5 };
      });
      return { width: Math.round(rect.width), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, buttons, hint, overflow: node.scrollWidth > node.clientWidth + 1, oneLine: new Set(buttons.map((button) => button.top)).size <= 1 };
    });
    const footerAtRest = await footerRow();
    let footerShift = false;
    for (const label of ["Settings", "Pull requests", "Issues"]) {
      await footer.getByRole("button", { name: label, exact: true }).hover();
      footerShift ||= JSON.stringify((await footerRow()).buttons) !== JSON.stringify(footerAtRest.buttons);
    }
    await page.mouse.move(0, 0);
    await footer.getByRole("button", { name: "Settings", exact: true }).focus();
    await page.keyboard.press("Tab");
    const focusedInFooter = await footer.evaluate((node) => node.contains(document.activeElement) && document.activeElement.getAttribute("aria-label"));
    footerShift ||= JSON.stringify((await footerRow()).buttons) !== JSON.stringify(footerAtRest.buttons);
    const footerPrs = await footer.getByRole("button", { name: "Pull requests", exact: true }).evaluate((button) => ({
      disabled: button.getAttribute("aria-disabled"),
      reason: button.getAttribute("aria-describedby") ? document.getElementById(button.getAttribute("aria-describedby"))?.textContent ?? null : null,
    }));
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
      const kbd = node.querySelector('[data-testid="sidebar-footer-settings-kbd"]');
      const kbdRects = kbd ? [...kbd.getClientRects()] : [];
      const settingsRect = node.querySelector('[data-testid="sidebar-footer-settings"]').getBoundingClientRect();
      // At 200px the hint is still shown, on one line, inside its button.
      const hint = { visible: kbdRects.length > 0 && kbdRects[0].width > 0, lines: kbdRects.length, inside: kbdRects.every((r) => r.left >= settingsRect.left - 0.5 && r.right <= settingsRect.right + 0.5) };
      const result = { width: Math.round(rect.width), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, boxes, hint, overflow: node.scrollWidth > node.clientWidth + 1, oneLine: tops.size <= 1, clipped };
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

    // The View popover: compact 4-row default (Group By >, Sort By >, Archived Only, Advanced), expanding to Filters, Subtitle, Decorations, Auto Pin, Mark All as Read.
    const view = rail.getByTestId("sidebar-filter");
    const viewLabel = ((await view.getAttribute("aria-label")) ?? "").trim();
    await view.click();
    const menu = page.getByTestId("sidebar-view-popover");
    await menu.waitFor();
    const collapsedRows = await menu.locator(':scope > [role^="menuitem"]').evaluateAll((items) => items.map((item) => item.textContent.trim()));
    await menu.getByRole("menuitem", { name: /^Group By/ }).hover();
    await page.getByRole("menuitemradio", { name: "Repo" }).waitFor();
    const groupChoices = await page.getByRole("menu").last().getByRole("menuitemradio").evaluateAll((items) => items.map((item) => item.textContent.trim()));
    await menu.getByRole("menuitemcheckbox", { name: "Archived Only" }).hover();
    await menu.getByRole("menuitem", { name: /^Sort By/ }).hover();
    await page.getByRole("menuitemradio", { name: "Manual Order" }).waitFor();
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
    failed += report(name, {
      "rows are named by their session's title, not a branch": titles.every((title) => facts.titles.includes(title)) && !facts.branchText,
      "titles are in the UI font at 14px, with no mono label in the row": facts.fonts.every((font) => !/mono/i.test(font)) && facts.sizes.every((size) => size === "14px") && !facts.monoInRows,
      "rows are one line, with no bot faces or second lines": facts.oneLine && facts.faces === 0,
      ...(layout === "simple" ? {
        "a section's titles take their row, with no project · branch label": facts.sectionTitlesWhole && facts.sectionLocation === false,
        "a project lists all its sessions, with no View all": facts.groupCount === 4 && !facts.viewAll,
        "rows sit on a 32px pitch": facts.pitches.length > 0 && facts.pitches.every((pitch) => pitch === 32),
        "pinned sessions are in the Pinned group, not their project": facts.pinned,
        "a section's header is its icon, name and count, with no leading chevron": facts.sectionIcon === "🚀" && !facts.sectionChevronFirst && facts.sectionLabel === "Release 0.9 2",
        "Sections heads the sections, and Projects (or Local, beside an organization) follows them": facts.headings[0] === "Sections" && facts.sectionsBeforeProjects,
      } : {
        "the list is headed Sessions · by status": facts.headings[0]?.startsWith("Sessions") && facts.headings[0]?.includes("by status"),
        "status headers lead with their chevron": facts.statusChevronFirst && facts.statusCount >= 3,
        "a status header's + shows on hover": statusAdd,
      }),
      "top destination list keeps New session, Automations, and Customizations without boxed keycaps":
        JSON.stringify(names) === JSON.stringify(["New session", "Automations", "Customizations"]) && chips.length === 3 && chips.every((chip) => chip === null),
      "titlebar exposes compact Home and Search icon buttons with active rounded state":
        titlebarButtons.includes("Home") && titlebarButtons.includes("Search") && selected.label === "Home" && px(selected.radius) > 0,
      "top chrome height is compacted (<= 160px before conversation list)": topChromeHeight <= 160,
      "footer is a row led by Settings, Pull requests and Issues, with Account last":
        JSON.stringify(footerButtons.slice(0, 3)) === JSON.stringify(["Settings", "Pull requests", "Issues"]) &&
        /^(Account|Sign in|Finish signing in)$/.test(footerButtons.at(-1) ?? ""),
      "Settings shows its shortcut beside its icon (Ctrl+, or ⌘,), the other icons carry no text":
        /^(Ctrl\+,|⌘,)$/.test(footerAtRest.hint.text ?? "") && footerAtRest.hint.visible && footerAtRest.hint.lines === 1 && footerAtRest.hint.inside &&
        footerAtRest.buttons.every((button) => (button.label === "Settings" ? button.text === footerAtRest.hint.text : button.text === "")),
      "footer has no usage button": !footerButtons.some((btn) => /usage/i.test(btn ?? "")) && (await footer.getByTestId("sidebar-footer-usage").count()) === 0,
      "footer icons fit on one line with no overflow at rest": footerAtRest.oneLine && !footerAtRest.overflow && footerAtRest.buttons.every((button) => button.inside),
      "footer icons do not move on hover or keyboard focus": !footerShift && focusedInFooter === "Pull requests",
      "Pull requests is inert with its reason when no session is open, live once one is":
        footerPrs.disabled === null ? footerPrs.reason === null : footerPrs.disabled === "true" && footerPrs.reason === "Open a session to see pull requests",
      "footer row fits a 200px sidebar on one line, nothing clipped": footerNarrow.oneLine && !footerNarrow.overflow && !footerNarrow.clipped,
      "at 200px Settings' shortcut still shows on one line inside its button": footerNarrow.hint.visible && footerNarrow.hint.lines === 1 && footerNarrow.hint.inside,
      "pinned Archived disclosure row opens dedicated searchable Archived sub-view":
        archivedEntryVisible && archivedEntryCount === "1" && archivedViewOk,
      "list headings are 12px and medium-weight": facts.headingsStyled,
      "row meta is at least 12px": facts.metaSizes.length > 0 && facts.metaSizes.every((size) => size >= 12),
      "the organization is one row: its mark, name and cloud note": facts.orgMark && /cloud/.test(facts.orgNote ?? ""),
      "cloud sessions are compact single-line rows, with no no-repo chip or guide line": !facts.noRepo && !facts.cloudGuideLines && facts.cloudRowHeights.every((height) => height >= 30 && height <= 34),
      "View is a compact 4-row popover with Group By / Sort By flyouts and expandable Advanced section":
        viewLabel.startsWith("View") &&
        collapsedRows.length === 4 &&
        collapsedRows[0].startsWith("Group By") &&
        collapsedRows[1].startsWith("Sort By") &&
        collapsedRows[2] === "Archived Only" &&
        collapsedRows[3] === "Advanced" &&
        JSON.stringify(groupChoices) === JSON.stringify(["Project", "Repo", "Environment", "Status", "None"]) &&
        JSON.stringify(sortChoices) === JSON.stringify(["Last Updated", "Last Prompt", "Manual Order"]) &&
        JSON.stringify(expandedRows.slice(4)) === JSON.stringify(["Filters", "Subtitle", "Decorations", "Auto Pin", "Mark All as Read"]),
      "the sidebar does not scroll sideways": !facts.sideways,
      "no browser errors": errors.length === 0,
    }, { facts, names, chips, titlebarButtons, footerButtons, footerAtRest, footerNarrow, footerPrs, topChromeHeight, selected, archivedEntryVisible, archivedEntryCount, archivedViewOk, viewLabel, collapsedRows, groupChoices, sortChoices, expandedRows, errors });
    await page.close();
  }

  // The footer's widest case: an update ready beside Settings (with its key hint), Pull requests, Issues and Account,
  // with live usage. The row still fits a 200px sidebar on one line with nothing clipped; usage stays in the status bar
  // with the sidebar open, and the footer has no usage control.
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
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1440, height: 900 }, { extra: `(${setup})(${JSON.stringify({ layout: "simple" })});(${busy})();`, colorScheme });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const rail = await sidebar(page);
    const footer = rail.getByTestId("sidebar-footer");
    await page.locator("[data-status-bar] [data-usage-agent]").first().waitFor();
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
    const statusBarUsage = await page.locator("[data-status-bar] [data-usage-agent]").count();
    const footerUsage = await footer.getByTestId("sidebar-footer-usage").count();
    const labels = narrow.boxes.map((box) => box.label ?? "");
    const fits = (row) => row.oneLine && !row.overflow && !row.clipped;
    if (!fits(atRest) || !fits(narrow)) console.log(`footer ${name}: ${JSON.stringify({ atRest, narrow })}`);
    failed += report(name, {
      "every control is present: Settings with its shortcut, Pull requests, Issues, Update, Account; no usage":
        JSON.stringify(labels.slice(0, 3)) === JSON.stringify(["Settings", "Pull requests", "Issues"]) &&
        /^(Ctrl\+,|⌘,)$/.test(narrow.boxes[0]?.text ?? "") &&
        footerUsage === 0 && !labels.some((label) => /usage/i.test(label)) &&
        labels.some((label) => /^(Install TerminalX|Installing update)/.test(label)) &&
        /^(Account|Sign in|Finish signing in)$/.test(labels.at(-1)),
      "the full row sits on one line, centred, with nothing clipped at rest": fits(atRest),
      "the full row fits a 200px sidebar on one line, centred, with nothing clipped": fits(narrow),
      "the status bar keeps its usage chip with the sidebar open": statusBarUsage > 0,
      "no browser errors": errors.length === 0,
    }, { atRest, narrow, statusBarUsage, footerUsage, errors });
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
