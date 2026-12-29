// PRO-179: production sidebar interactions with synthetic native state.
// Run in the local VM after pnpm build. No host UI or real sessions are used.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { LEGACY_SIDEBAR_SCRIPT, launch, open, serve, sidebar } from "./harness.mjs";

const fixture = (layout) => `(() => {
  const { answers, emit } = window.__PW_STUB__;
  const prefs = JSON.parse(localStorage.getItem('raccoon.prefs') || '{}');
  localStorage.setItem('raccoon.prefs', JSON.stringify({ ...prefs, sidebarLayout: ${JSON.stringify(layout)}, sidebarWidth: 268, branchSessions: 'sidebar', animations: false, colourLineCounts: true, shortcuts: { 'session.archive': ['mod+shift+e'] } }));
  const session = (id, branch, modified) => ({ id, title: 'First request ' + id, projectPath: '/repo', cwd: '/repo/' + id, branch, worktreeName: id, worktreeRemoved: false, created: modified, modified, archived: false, pinned: false, activeTab: id + '-tab', tabs: [{ id: id + '-tab', title: 'First request ' + id, harness: 'gemini', model: '', permissionMode: 'auto', created: modified, modified, status: 'waiting' }] });
  let sessions = JSON.parse(localStorage.getItem('pro179.sessions') || 'null') || [session('one', 'feature/fix-sidebar', '2026-11-07T12:00:00Z'), session('two', 'feature/check-routes', '2026-11-07T11:00:00Z')];
  answers.list_sessions = () => structuredClone(sessions);
  answers.list_projects = { projects: [{ path: '/repo', name: 'Example', kind: 'git' }], lastSelected: null };
  answers.list_workspaces = sessions.map((s, i) => ({ path: s.cwd, name: s.id, branch: s.branch, head: 'abc', isMain: false, managed: true, additions: i ? 8 : 23, deletions: i ? 2 : 7, uncommitted: 1, unpushed: 0, ahead: 0, behind: 0 }));
  answers.list_harnesses = [{ id: 'gemini', name: 'Gemini', available: true }];
  answers.listening_sessions = ['one'];
  answers.pty_shells = [];
  answers.pty_busy = [];
  answers.pane_agents = [];
  answers.session_summaries = [];
  answers.local_sections = { revision: 0, sections: [] };
  answers.chats_dir = '/Chats';
  answers.load_tab_events = [];
  answers.tab_queued_messages = [];
  answers.tab_status = ({ sessionId }) => sessions.find(s => s.id === sessionId)?.tabs[0].status;
  answers.start_tab = null;
  const save = (session) => { localStorage.setItem('pro179.sessions', JSON.stringify(sessions)); emit('session_updated', structuredClone(session)); };
  answers.set_tab_unread = ({ sessionId, tabId, unread }) => { const s = sessions.find(s => s.id === sessionId); s.tabs.find(t => t.id === tabId).markedUnread = unread; save(s); return null; };
  answers.set_tabs_unread = ({ tabs, unread }) => { const touched = new Set(); for (const { sessionId, tabId } of tabs) { const s = sessions.find(s => s.id === sessionId); const t = s?.tabs.find(t => t.id === tabId); if (t) { t.markedUnread = unread; touched.add(s); } } for (const s of touched) save(s); return [...touched].map(s => structuredClone(s)); };
  answers.mark_tab_read = ({ sessionId, tabId }) => { const s = sessions.find(s => s.id === sessionId); s.tabs.find(t => t.id === tabId).markedUnread = false; save(s); return null; };
})();`;

const server = await serve();
const browser = await launch();
const extraCases = process.env.SCREENSHOTS
  ? ["simple", "list"].flatMap((layout) => ["light", "dark"].map((colorScheme) => [layout, colorScheme]))
  : [["simple", "dark"], ["list", "light"]];
try {
  if (process.env.SCREENSHOTS) await mkdir(process.env.SCREENSHOTS, { recursive: true });
  for (const [layout, colorScheme] of extraCases) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, { width: 1100, height: 760 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n${fixture(layout)}`, colorScheme });
    page.setDefaultTimeout(15_000);
    await sidebar(page);
    const row = (id) => page.locator(`[data-row-sessions="${id}"]`);
    await row("one").getByText("+23", { exact: true }).waitFor();
    await row("one").getByRole("img", { name: "Open port", exact: true }).waitFor();
    assert.equal(await row("one").getByText("−7", { exact: true }).count(), 1);
    await row("one").hover();
    await row("one").getByRole("button", { name: /^Menu for/ }).focus();
    await page.keyboard.press("ArrowDown");
    await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).waitFor();
    await page.keyboard.press("r");
    await page.getByRole("menuitem", { name: "Mark as read", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.reload();
    await sidebar(page);
    await row("one").hover();
    await row("one").getByRole("button", { name: /^Menu for/ }).focus();
    await page.keyboard.press("ArrowDown");
    await page.getByRole("menuitem", { name: "Mark as read", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    // A real shortcut opens the first waiting session, and the next follows dashboard recency.
    // ⌥⌘L: "Meta", not "ControlOrMeta", which is Ctrl on a Linux host while the page is a Mac's (harness.mjs).
    await page.keyboard.press("Meta+Alt+l");
    await row("one").locator('button[aria-current="true"]').waitFor();
    await page.waitForFunction(() => !JSON.parse(localStorage.getItem('pro179.sessions'))[0].tabs[0].markedUnread);
    const composer = page.locator("textarea").first();
    await composer.fill("Finish the regression test before pushing");
    await row("one").getByTestId("row-draft").waitFor();
    await page.keyboard.press("Meta+Alt+l");
    await row("two").locator('button[aria-current="true"]').waitFor();
    await page.keyboard.press("Meta+Alt+l");
    await row("one").locator('button[aria-current="true"]').waitFor();
    assert.equal(await composer.inputValue(), "Finish the regression test before pushing");
    assert.equal(await page.getByTestId("conversation-list").evaluate(el => el.scrollWidth > el.clientWidth + 1), false, "row extras fit the sidebar");
    await page.mouse.move(700, 350);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/${layout}-${colorScheme}.png` });
    await row("one").hover();
    await row("one").getByRole("button", { name: /^Archive / }).hover();
    // The row's own card may still be closing beside it.
    const archiveTip = page.getByRole("tooltip").filter({ hasText: "Archive" });
    await archiveTip.waitFor();
    assert.ok((await archiveTip.innerText()).includes("E"), "Archive tooltip includes its configured shortcut");
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/${layout}-${colorScheme}-archive.png` });
    await page.close();
    console.log(`ok sidebar extras: ${layout}, ${colorScheme}`);
  }
} finally {
  await browser.close();
  server.close();
}
