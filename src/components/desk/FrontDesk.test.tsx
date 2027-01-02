import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const WAITING_SHOWN = 8;

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const chat = (id: string, status: string, minutes: number): SessionEntry => ({
  id, title: `Chat ${id}`, projectPath: "/shop", cwd: "/shop", worktreeRemoved: false, created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false,
  tabs: [{ id: `${id}-t`, harness: "claude", status, created: at(minutes), modified: at(minutes), model: "", permissionMode: "default" }],
}) as unknown as SessionEntry;
let listed: SessionEntry[] = [];
const calls = (name: string) => mocks.invoke.mock.calls.filter(([command]) => command === name).map(([, args]) => args);
/** Each time as after a launch: the stores are read once in a window's life. */
const show = async (box?: import("./FrontDesk").DeskBox) => {
  vi.resetModules();
  const { bootSessions } = await import("@/lib/sessions");
  const { bootIssuePipelines } = await import("@/lib/issuePipeline");
  const { FrontDesk, preloadDeskRows } = await import("./FrontDesk");
  await preloadDeskRows();
  const { DeskKeeper } = await import("@/lib/desk");
  await act(async () => { await bootSessions(); await bootIssuePipelines(); });
  const began = performance.now();
  await act(async () => { render(<TooltipProvider><DeskKeeper /><FrontDesk box={box} greeting={<h1>What should we build today?</h1>}><p>Projects</p></FrontDesk></TooltipProvider>); });
  return performance.now() - began;
};

beforeEach(() => {
  listed = [];
  mocks.invoke.mockReset().mockImplementation(async (name: string) => {
    switch (name) {
      case "list_projects": return { projects: [{ path: "/shop", name: "shop", kind: "git" }], lastSelected: "/shop" };
      case "list_sessions": return listed;
      case "session_row_statuses": return {};
      case "issue_pipelines_list": case "session_summaries": case "load_tab_events": case "machines_list": case "machines_connections": case "list_harnesses": return [];
      default: return name.includes("list") ? [] : null;
    }
  });
});
afterEach(cleanup);

it("greets with one line and nothing else while nothing waits", async () => {
  listed = [chat("a", "in_progress", 1), chat("b", "in_progress", 2)];
  await show();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("What should we build today?");
  expect(screen.getByRole("button", { name: /2 working/ })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
});

it("names the bot of a chat also on a row that is one line, and where the row is read aloud", async () => {
  // As a runtime lists them: every bot has a "Home chat", which runs in the bot's own folder.
  const home = (bot: string, id: string, minutes: number): SessionEntry => ({ ...chat(id, "waiting", minutes), title: "Home chat", kind: "quick", projectPath: `/quick/${id}`, cwd: `/bots/${bot}`, bot: { id: bot, home: true } });
  listed = [home("b1", "a", 50), home("b2", "b", 40), home("gone", "c", 30), home("b1", "d", 20), home("b2", "e", 10), chat("f", "waiting", 5)];
  let named = { revision: 1, name: "Kestrel" };
  const usual = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (name: string, args: unknown) => (name === "bot_list"
    ? { revision: named.revision, bots: [{ id: "b1", name: named.name }, { id: "b2", name: "Wren" }] } : usual(name, args)));
  await show();
  const { bootBots, reloadBots } = await import("@/lib/bots");
  await act(async () => { await bootBots(); });
  const rows = () => within(screen.getByRole("region", { name: "Needs you" })).getAllByRole("listitem");
  const lines = () => rows().filter((row) => row.hasAttribute("data-folded")).map((row) => row.textContent);
  const spoken = () => rows().map((row) => row.querySelector("[data-desk-open]")!.getAttribute("aria-label"));
  expect(lines()).toEqual(["Kestrel · Home chatWaiting for you20 min", "Wren · Home chatWaiting for you10 min", "Chat fWaiting for you5 min"]);
  // A chat whose bot is not known has its title alone, as before.
  expect(spoken()).toEqual(["Kestrel · Home chat", "Wren · Home chat", "Home chat", "Kestrel · Home chat", "Wren · Home chat", "Chat f"].map((name) => `${name}: Waiting for you`));
  named = { revision: 2, name: "Heron" };
  await act(async () => { await reloadBots(); });
  expect(lines()[0]).toBe("Heron · Home chatWaiting for you20 min");
});

it("reads only the chats that wait and are on the page, out of six hundred", async () => {
  listed = [
    ...Array.from({ length: 560 }, (_, index) => chat(`done${index}`, "completed", 60 * 24 * 30 + index)),
    ...Array.from({ length: 40 }, (_, index) => chat(`asks${index}`, "waiting", 100 - index)),
  ];
  // Generous, for a busy machine: a page that draws or reads every chat takes far longer.
  expect(await show()).toBeLessThan(2_000);
  const needs = within(screen.getByRole("region", { name: "Needs you" }));
  expect(needs.getAllByRole("listitem")).toHaveLength(WAITING_SHOWN);
  const read = new Set(calls("load_tab_events").map((args) => args.sessionId as string));
  expect(read.size).toBeLessThanOrEqual(WAITING_SHOWN);
  expect([...read].every((id) => id.startsWith("asks"))).toBe(true);
  for (const { sessionIds } of calls("session_summaries")) expect(sessionIds.length).toBeLessThanOrEqual(WAITING_SHOWN + 5);
  // The first are whole, the next a line each: no answer is offered beside words that are cut.
  expect(needs.getAllByRole("listitem").map((row) => row.hasAttribute("data-folded"))).toEqual([false, false, false, true, true, true, true, true]);
  await act(async () => { fireEvent.click(needs.getByRole("button", { name: "Show 10 more" })); });
  expect(needs.getAllByRole("listitem")).toHaveLength(WAITING_SHOWN + 10);
  // The keyboard is on the first that came, and the button it was on may be gone.
  expect(document.activeElement?.closest("li")).toBe(needs.getAllByRole("listitem")[WAITING_SHOWN]);
});

it("keeps a row that is on the page while somebody is in the list, though others come", async () => {
  listed = Array.from({ length: 9 }, (_, index) => chat(`a${index}`, "waiting", 50 - index));
  await show();
  const last = screen.getByRole("button", { name: /^Chat a8:/ });
  fireEvent.pointerEnter(last.closest("ul")!);
  listed = [...listed, chat("new", "waiting", 1)];
  const { refreshSessions } = await import("@/lib/sessions");
  await act(async () => { await refreshSessions(); });
  expect(last.isConnected).toBe(true);
  expect(screen.getByRole("button", { name: /^Show 1 more/ })).toBeTruthy();
});

it("goes from one thing to the next with the arrow keys", async () => {
  listed = [chat("a", "waiting", 9), chat("b", "waiting", 5)];
  await show();
  const [first, second] = [screen.getByRole("button", { name: /^Chat a:/ }), screen.getByRole("button", { name: /^Chat b:/ })];
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(document.activeElement).toBe(second);
  fireEvent.keyDown(second, { key: "ArrowDown" });
  expect(document.activeElement).toBe(second);
  fireEvent.keyDown(second, { key: "ArrowUp" });
  expect(document.activeElement).toBe(first);
});

it("unfolds a line into a whole row, with the keyboard on it", async () => {
  listed = Array.from({ length: 5 }, (_, index) => chat(`a${index}`, "waiting", 50 - index));
  await show();
  const line = screen.getByRole("button", { name: /^Chat a4:/ });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { fireEvent.click(line); });
  const row = document.querySelector('[data-desk-row="a4"]')!;
  expect(row.hasAttribute("data-folded")).toBe(false);
  expect(row.contains(document.activeElement)).toBe(true);
});

it("goes to the message box it was given, and says whether there is anything above it", async () => {
  const field = document.body.appendChild(document.createElement("textarea"));
  const onBusy = vi.fn();
  await show({ field: { current: field }, onBusy });
  expect(onBusy.mock.calls).toEqual([[false]]);
  cleanup();
  onBusy.mockClear();
  listed = [chat("a", "waiting", 9)];
  await show({ field: { current: field }, onBusy });
  expect(onBusy).toHaveBeenLastCalledWith(true);
  const row = screen.getByRole("button", { name: /^Chat a:/ });
  row.focus();
  fireEvent.keyDown(row, { key: "Escape" });
  expect(document.activeElement).toBe(field);
  field.remove();
});

it("counts out each of two pieces of work whose merges ran at the same time", async () => {
  const branches = ["one", "two", "three"];
  const pr = (branch: string) => ({ number: branches.indexOf(branch) + 1, title: branch, url: `https://github.com/acme/shop/pull/${branches.indexOf(branch) + 1}`, state: "OPEN", isDraft: false, base: "main", head: branch, headSha: "abc1234", additions: 1, deletions: 1, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: null, checks: [{ name: "test", state: "success" }], requiredChecks: ["test"], body: "", author: "octo" });
  // Something waits, so that the line about finished work is there.
  listed = [chat("asks", "waiting", 5), ...branches.map((branch) => ({ ...chat(branch, "completed", 3), branch, rowStatus: { tabs: [{ status: "completed" }], branch, branchStatus: { branch, checked: true, headMatches: true, pr: { number: pr(branch).number, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false } } } }) as unknown as SessionEntry)];
  const usual = mocks.invoke.getMockImplementation()!;
  const arrive: (() => void)[] = [];
  mocks.invoke.mockImplementation(async (name: string, args: { branch?: string; sessionKey?: string }) => {
    switch (name) {
      case "session_row_statuses": return Object.fromEntries(listed.flatMap((entry) => (entry.rowStatus ? [[entry.id, entry.rowStatus]] : [])));
      case "pr_list": return args.branch && branches.includes(args.branch) ? [pr(args.branch)] : [];
      case "pr_associations": return branches.includes(args.sessionKey ?? "") ? [{ url: pr(args.sessionKey!).url, number: pr(args.sessionKey!).number, head: args.sessionKey, scope: { kind: "local", cwd: "/shop" } }] : [];
      case "pr_merge": return new Promise<void>((resolve) => { arrive.push(resolve); });
      case "verify_pr_list_runs": return [];
      default: return usual(name, args);
    }
  });
  await show();
  expect(screen.getByText("Three finished pieces of work to look at")).toBeTruthy();
  for (const branch of ["one", "two"]) {
    fireEvent.click(await screen.findByRole("button", { name: `Merge Chat ${branch}` }));
    const yes = within(await screen.findByTestId("merge-dialog")).getByRole("button", { name: "Squash and merge" });
    await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBeNull());
    await act(async () => { fireEvent.click(yes); });
  }
  expect(arrive).toHaveLength(2);
  await act(async () => { for (const done of arrive) done(); });
  expect(await screen.findByText("Merged #1")).toBeTruthy();
  expect(await screen.findByText("Merged #2")).toBeTruthy();
  expect(screen.getByText("One finished piece of work to look at")).toBeTruthy();
});

it("keeps a ready row mounted while reconciling a lost merge reply even after rowStatus marks it merged", async () => {
  const pr = (state: "OPEN" | "MERGED") => ({
    number: 1, title: "one", url: "https://github.com/acme/shop/pull/1", state, isDraft: false, base: "main", head: "one", headSha: "abc1234",
    additions: 1, deletions: 1, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: null, checks: [{ name: "test", state: "success" }], requiredChecks: ["test"], body: "", author: "octo",
  });
  let state: "OPEN" | "MERGED" = "OPEN";
  let prListCalls = 0;
  let releaseSecondRead = () => {};
  const rowStatusOf = (s: "OPEN" | "MERGED") => ({ tabs: [{ status: "completed" }], branch: "one", branchStatus: { branch: "one", checked: true, headMatches: true, pr: { number: 1, state: s, draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false } } });
  listed = [chat("asks", "waiting", 5), { ...chat("one", "completed", 3), branch: "one", rowStatus: rowStatusOf("OPEN") } as unknown as SessionEntry];
  const usual = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (name: string, args: { branch?: string; sessionKey?: string }) => {
    switch (name) {
      case "session_row_statuses": return { one: rowStatusOf(state) };
      case "pr_list": {
        prListCalls += 1;
        if (prListCalls === 2) await new Promise<void>((resolve) => { releaseSecondRead = resolve; });
        return args.branch === "one" ? [pr(state)] : [];
      }
      case "pr_associations": return args.sessionKey === "one" ? [{ url: pr("OPEN").url, number: 1, head: "one", scope: { kind: "local", cwd: "/shop" } }] : [];
      case "pr_merge": {
        state = "MERGED";
        throw "The connection was closed";
      }
      case "verify_pr_list_runs": return [];
      default: return usual(name, args);
    }
  });
  await show();
  fireEvent.click(await screen.findByRole("button", { name: "Merge Chat one" }));
  const yes = within(await screen.findByTestId("merge-dialog")).getByRole("button", { name: "Squash and merge" });
  await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBeNull());
  await act(async () => { fireEvent.click(yes); });
  expect((await screen.findByRole("alert")).textContent).toContain("Not merged: The connection was closed");
  // Trigger session_row_statuses refresh so ready drops "one" before pr_list returns.
  const { refreshSessionRowSoon } = await import("@/lib/sessionRowStatus");
  await act(async () => { refreshSessionRowSoon("one"); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { releaseSecondRead(); });
  expect(await screen.findByText("Merged #1")).toBeTruthy();
});
