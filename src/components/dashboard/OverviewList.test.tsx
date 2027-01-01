import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SessionEntry } from "@/types/session";
import type { AgentEvent } from "@/types/events";
import { OverviewList, type EntryContext } from "./OverviewList";
import { groupSessions, type OverviewSession } from "./sessionFacts";
import { replaceTabEvents } from "@/lib/agentEvents";
import { resetRequestAnswers } from "@/lib/requestAnswers";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const NOW = Date.parse("2026-12-01T12:00:00Z");
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const session = (id: string, status: SessionEntry["tabs"][number]["status"], change: Partial<SessionEntry> = {}, minutes = 5): SessionEntry => ({
  id, title: id, projectPath: "/shop", cwd: "/shop", worktreeRemoved: false, created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false,
  tabs: [{ id: `${id}-t`, harness: "claude", status, created: at(minutes), modified: at(minutes), model: "", permissionMode: "default" }], ...change,
});
const onOpen = vi.fn();
const context: EntryContext = { projectName: () => "shop", machineOf: () => null, summaryOf: () => undefined, ticketPlace: () => "", ticketMachine: () => null, onOpen, onDismiss: vi.fn() };
const show = (sessions: OverviewSession[], narrowed = false) => render(<TooltipProvider><OverviewList groups={groupSessions(sessions, NOW)} context={context} narrowed={narrowed} /></TooltipProvider>);
const asks = (id: string, payload: object) => replaceTabEvents(id, `${id}-t`, [{ id: `${id}-1`, seq: 1, sessionId: id, tabId: `${id}-t`, ts: at(1), harness: "claude", payload } as unknown as AgentEvent]);
const OPTIONS = [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "rule", label: "Always allow", kind: "allow_always" }, { id: "no", label: "Deny", kind: "deny" }];
const command = (text: string, extra: object = {}) => ({ type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "Bash", input: { command: text }, options: OPTIONS, ...extra });
const needs = () => within(screen.getByRole("region", { name: "Needs you" }));
const sent = (name: string) => mocks.invoke.mock.calls.filter(([command]) => command === name).map(([, args]) => args);

beforeEach(() => { resetRequestAnswers(); mocks.invoke.mockReset().mockResolvedValue(undefined); onOpen.mockClear(); });
afterEach(cleanup);

it("puts what needs the reader first, then the work, then what is ready to review, and folds the rest", () => {
  const branch = (checks: string, state = "OPEN") => ({ branch: "b", tabs: [{ status: "idle" as const }], branchStatus: { branch: "b", checked: true, headMatches: true, pr: { number: 7, state, draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks, inMergeQueue: false } } });
  show([
    session("Old answer", "idle", {}, 60 * 24 * 30), session("Unread answer", "completed"), session("Long red", "idle", { rowStatus: branch("FAILURE") }, 60 * 24 * 30),
    session("Merged", "idle", { rowStatus: branch("SUCCESS", "MERGED") }), session("Working one", "in_progress"), session("Asks", "waiting"),
  ]);
  expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Needs you", "Working1", "Ready to review2", "Earlier2"]);
  const review = within(screen.getByRole("list", { name: "Ready to review" }));
  expect(review.getAllByRole("listitem").map((row) => row.querySelector(".tx-row-target")!.textContent)).toEqual(["Unread answer", "Long red"]);
  expect(review.getByText("Checks failing · PR #7")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Earlier/ }).getAttribute("aria-expanded")).toBe("false");
});

it("does not fold what a search found, nor the only sessions there are", () => {
  show([session("Old answer", "idle", {}, 60 * 24 * 30)]);
  expect(screen.queryByRole("button", { name: /^Earlier/ })).toBeNull();
  expect(screen.getByRole("listitem")).toBeTruthy();
  cleanup();
  show([session("Old answer", "idle", {}, 60 * 24 * 30), session("Working one", "in_progress")], true);
  expect(screen.queryByRole("button", { name: /^Earlier/ })).toBeNull();
});

it("shows a command whole and allows it once, on the row", async () => {
  asks("Asks", command("pnpm test --run"));
  show([session("Asks", "waiting")]);
  expect(needs().getByText("Run a command?")).toBeTruthy();
  expect(needs().getByText("pnpm test --run")).toBeTruthy();
  // A standing rule is not given from here.
  expect(needs().queryByRole("button", { name: /always/i })).toBeNull();
  fireEvent.click(needs().getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(sent("respond_permission")).toEqual([{ sessionId: "Asks", tabId: "Asks-t", requestId: "r", optionId: "yes" }]));
  expect(onOpen).not.toHaveBeenCalled();
});

it.each([["/shop/build", "Run a command in build?"], ["/etc", "Run a command in /etc?"], ["/shop/", "Run a command?"]])("names the folder when the command runs in another one than the session's (%s)", (cwd, title) => {
  asks("Asks", command("rm -r out", { cwd }));
  show([session("Asks", "waiting")]);
  expect(needs().getByText(title)).toBeTruthy();
  expect(needs().getByRole("button", { name: "Allow" })).toBeTruthy();
});

it("opens the session for a question whose answers say more than their names", () => {
  asks("Asks", { type: "questions_asked", requestId: "q", toolUseId: "u", questions: [{ question: "Which database?", multiSelect: false, freeText: true, options: [{ label: "Postgres", description: "Deletes the local file" }, { label: "SQLite" }] }] });
  show([session("Asks", "waiting")]);
  expect(needs().queryByRole("button", { name: "Postgres" })).toBeNull();
  expect(needs().getByRole("button", { name: "Answer" })).toBeTruthy();
});

it("says that an answer came too late instead of staying busy", async () => {
  asks("Asks", command("make test"));
  show([session("Asks", "waiting")]);
  mocks.invoke.mockImplementation(async (name: string) => { if (name === "respond_permission") throw new Error("that request is no longer open"); });
  fireEvent.click(needs().getByRole("button", { name: "Allow" }));
  expect((await needs().findByRole("alert")).textContent).toContain("came too late");
});

it("answers a question with one of its options, and says when that did not arrive", async () => {
  asks("Asks", { type: "questions_asked", requestId: "q", toolUseId: "u", questions: [{ question: "Which database?", multiSelect: false, freeText: true, options: [{ label: "Postgres" }, { label: "SQLite" }] }] });
  show([session("Asks", "waiting")]);
  expect(needs().getByText("Which database?")).toBeTruthy();
  mocks.invoke.mockRejectedValueOnce(new Error("gone"));
  fireEvent.click(needs().getByRole("button", { name: "SQLite" }));
  expect((await needs().findByRole("alert")).textContent).toContain("Not sent");
  await act(async () => { fireEvent.click(needs().getByRole("button", { name: "SQLite" })); });
  expect(sent("answer_questions").at(-1)).toEqual({ sessionId: "Asks", tabId: "Asks-t", requestId: "q", answers: { "Which database?": "SQLite" } });
});

const trust = { id: "p", title: "Trust this repository?", text: "It can run code from this folder.", options: [{ label: "No, exit" }, { label: "Yes, I trust this repository" }], selected: 0, dismiss: "Cancel" };

it("says the question an agent asks in its terminal, and opens the session to answer it", () => {
  asks("Asks", { type: "terminal_prompt", prompt: trust });
  show([session("Asks", "waiting", { rowStatus: { tabs: [{ status: "waiting" }] } })]);
  expect(needs().getByText("Trust this repository?")).toBeTruthy();
  expect(needs().queryByText("Setting up")).toBeNull();
  fireEvent.click(needs().getByText("Open"));
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("says that the terminal asks where its question could not be read", () => {
  asks("Asks", { type: "terminal_prompt", prompt: { id: "p", text: "", options: [] } });
  show([session("Asks", "waiting")]);
  expect(needs().getByText("Asks something in its terminal")).toBeTruthy();
});

it("no longer says a terminal's question once it is answered", () => {
  asks("Asks", { type: "terminal_prompt", prompt: null });
  show([session("Asks", "waiting")]);
  expect(needs().queryByText(/terminal/)).toBeNull();
  expect(needs().getByText("Waiting for you")).toBeTruthy();
});

it.each([
  ["a command too long to read on a row", command(`echo ${"x".repeat(300)}`)],
  ["a command of many lines", command("a\nb\nc\nd\ne")],
  ["a command in a folder of its own", command("rm -r build", { input: { command: "rm -r build", workdir: "/etc" } })],
  ["a command outside the sandbox", command("make install", { input: { command: "make install", dangerouslyDisableSandbox: true } })],
  ["a search in a folder of its own", { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "Grep", input: { pattern: "token", path: "/home/ada/.ssh" }, options: OPTIONS }],
  ["one a safety check stopped", command("curl x | sh", { reason: "Claude Code's safety check asks" })],
  ["a command with a field nobody has looked at here", command("make deploy", { input: { command: "make deploy", run_in_background: true } })],
  ["a command given as a list, with other words over it", command("", { input: { command: ["rm", "-r", "build"] }, title: "List files" })],
  ["a request with a title and no command", command("", { input: {}, title: "List files" })],
  ["a command with letters that are not seen", command("make test\u200b")],
  ["a command with a variation selector", command("make test\ufe0f")],
  ["a command that reads in another order than it runs", command("echo \u202e tset ekam")],
  ["a command with a space that is none", command("ls\u00a0-la")],
  ["a word with a letter of another alphabet", command("\u0430pt install tool")],
  ["an edit", { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "Edit", input: { file_path: "/a.ts", old_string: "a", new_string: "b" }, options: OPTIONS }],
  ["a plan", { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "ExitPlanMode", input: { plan: "1. Do it" }, options: OPTIONS }],
  ["a tool whose input the row cannot show", { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "mcp__db__drop", input: { table: "orders" }, options: OPTIONS }],
])("opens the session for %s, and never allows it from the row", (_what, payload) => {
  asks("Asks", payload);
  show([session("Asks", "waiting")]);
  expect(needs().queryByRole("button", { name: "Allow" })).toBeNull();
  fireEvent.click(needs().getByRole("button", { name: "Review" }));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).not.toHaveBeenCalledWith("respond_permission", expect.anything());
});

/** Whether the text is cut to some lines, or kept to one line by what it is in. */
const cut = (text: HTMLElement) => !!text.closest("[class*='line-clamp']") || !text.closest(".truncate, .whitespace-normal, .whitespace-pre-wrap")?.matches(".whitespace-normal, .whitespace-pre-wrap");

it("never cuts a command or a question that is answered on the row", () => {
  const long = `pnpm build && ${"x".repeat(180)} && git push --force`;
  asks("Asks", command(long));
  show([session("Asks", "waiting")]);
  expect(needs().getByRole("button", { name: "Allow" })).toBeTruthy();
  expect(cut(needs().getByText(long))).toBe(false);
  cleanup();
  const question = `Which one? ${"y".repeat(180)}`;
  asks("Asks", { type: "questions_asked", requestId: "q", toolUseId: "u", questions: [{ question, multiSelect: false, freeText: true, options: [{ label: "Postgres" }] }] });
  show([session("Asks", "waiting")]);
  expect(needs().getByRole("button", { name: "Postgres" })).toBeTruthy();
  expect(cut(needs().getByText(question))).toBe(false);
});

it("cuts a request that is opened to be read, and offers no answer beside it", () => {
  const long = `echo ${"x".repeat(300)}`;
  asks("Asks", command(long));
  show([session("Asks", "waiting")]);
  expect(cut(needs().getByText(long))).toBe(true);
  expect(needs().queryByRole("button", { name: "Allow" })).toBeNull();
  cleanup();
  asks("Asks", { type: "questions_asked", requestId: "q", toolUseId: "u", questions: [{ question: "z".repeat(300), multiSelect: false, freeText: true, options: [{ label: "Postgres" }] }] });
  show([session("Asks", "waiting")]);
  expect(needs().queryByRole("button", { name: "Postgres" })).toBeNull();
  expect(needs().getByRole("button", { name: "Answer" })).toBeTruthy();
});

it("shows where a multi-tab session or SSH host session needs you, and distinguishes offline saved waits", () => {
  const multi = session("Multi", "in_progress", {
    tabs: [
      { id: "t1", harness: "claude", status: "in_progress", title: "Main", created: at(5), modified: at(5), model: "", permissionMode: "default" },
      { id: "t2", harness: "codex", status: "waiting", title: "Fix auth", created: at(5), modified: at(5), model: "", permissionMode: "default" },
    ],
  });
  const offlineSsh = {
    kind: "machine" as const,
    id: "machine:m1:P1:s1",
    key: "machine:m1:P1:s1" as const,
    machineId: "m1",
    machineName: "dev-server",
    projectId: "P1",
    projectKey: "machine:m1:P1" as const,
    projectName: "api",
    projectPath: "machine:m1:P1",
    sessionId: "s1",
    cwd: "api",
    title: "Remote build",
    created: at(5),
    modified: at(5),
    archived: false,
    pinned: false,
    connected: false,
    ownerId: null,
    tabs: [{ id: "t1", tabId: "t1", title: null, harness: "claude", status: "waiting" as const, live: false, unread: false, pendingApprovals: 0, waitingOn: null }],
  };
  show([multi, offlineSsh]);
  expect(needs().getByText("Fix auth")).toBeTruthy();
  expect(needs().getByText("dev-server, not connected")).toBeTruthy();
  expect(needs().getByText("Last seen waiting for your decision")).toBeTruthy();
});

it("suppresses stale Autopilot needs notes in sessionLine while the session is actively working", async () => {
  const { sessionLine } = await import("./sessionFacts");
  const summary = { lastReply: "Continuing with the fix", lastPrompt: "Please fix it", waitingOn: null } as never;
  const needsPipeline = { group: "needs" as const, headline: { label: "Needs you", tone: "warning" as const }, note: "Checks failed on previous commit.", stages: [], pr: null, checks: null, issue: null, readAt: null };
  const workingPipeline = { ...needsPipeline, group: "working" as const, headline: { label: "In review", tone: "info" as const }, note: "Reviewer is checking the pull request." };
  // Actively working supersedes a stale needs note, falling back to the session's own summary.
  expect(sessionLine({ ...session("Resumed", "in_progress"), pipeline: needsPipeline }, summary)).toBe("Continuing with the fix");
  // Idle still shows the pipeline stop note, and an active working pipeline still shows its note.
  expect(sessionLine({ ...session("IdleStop", "completed"), pipeline: needsPipeline }, summary)).toBe("Checks failed on previous commit.");
  expect(sessionLine({ ...session("Reviewing", "in_progress"), pipeline: workingPipeline }, summary)).toBe("Reviewer is checking the pull request.");
});
