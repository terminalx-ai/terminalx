import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { Project, SessionEntry } from "@/types/session";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { withAutoPr } from "@/lib/autoPr";
import { resetAutoPrForTests } from "@/lib/autoPrChoices";
import { getIssuePipelines, upsertPipeline } from "@/lib/issuePipeline";
import { getSessions, upsertSession, useSessionStore } from "@/lib/sessions";
import { withoutAuthorBrief } from "@terminalx/portable/transcript";
import { SessionAutoPrMenu } from "./AutoPrMenu";

const project = { path: "/repo", name: "App" } as Project;
const place = { isGit: true, forge: null };
let id = 0;
const session = (patch: Partial<SessionEntry> = {}) => ({ id: `s${++id}`, projectPath: "/repo", cwd: "/repo/.raccoon/worktrees/fix", branch: "raccoon/fix", worktreeRemoved: false, title: "Fix", created: "", modified: "", archived: false, pinned: false, tabs: [{ id: "t1" }], ...patch }) as SessionEntry;
const run = (of: SessionEntry, patch: Partial<IssuePipeline> = {}) => ({ id: `p-${of.id}`, projectPath: "/repo", branch: "raccoon/fix", author: { sessionId: of.id, tabId: "t1" }, autoMerge: true, resolveConflicts: true, stopped: false, stage: "work", state: "working", round: 0, maxRounds: 3, securityAreas: [], events: [], created: "", modified: "", ...patch }) as IssuePipeline;
const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
/** The menu as a chat has it: over the session in the store. */
function Menu({ of }: { of: SessionEntry }) {
  const session = useSessionStore().sessions.find((entry) => entry.id === of.id) ?? of;
  return <SessionAutoPrMenu session={session} project={project} place={place} />;
}
const stored = (id: string) => getSessions().sessions.find((entry) => entry.id === id)!;
const open = () => { fireEvent.click(screen.getByTestId("auto-pr")); return within(screen.getByTestId("auto-pr-menu")); };
const on = (row: string) => screen.getByTestId(`auto-pr-${row}`).getAttribute("data-on");

beforeEach(() => {
  localStorage.clear();
  resetAutoPrForTests();
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "issue_pipeline_start") return { pipeline: run({ id: args.sessionId } as SessionEntry, { autoMerge: !!args.autoMerge, resolveConflicts: !!args.resolveConflicts, standby: !!args.standby }), authorBrief: "BRIEF" };
    return null;
  });
});
afterEach(cleanup);

it("is on with all four steps for a session nobody set up, new or old", async () => {
  const chat = session();
  render(<SessionAutoPrMenu session={chat} project={project} place={place} />);
  expect(screen.getByRole("button", { name: "Auto PR: on" })).toBeTruthy();
  open();
  expect(["create", "review", "resolve", "merge"].map(on)).toEqual(["true", "true", "true", "true"]);
  expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Fix the date" })).toBe("Fix the date\n\nBRIEF");
  // One request, which says that nobody asked for it: a question then stays a question.
  expect(calls("issue_pipeline_start")).toEqual([{ sessionId: chat.id, tabId: "t1", autoMerge: true, resolveConflicts: true, standby: true }]);
  // The next message finds the run there.
  expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "And the time" })).toBe("And the time");
  expect(calls("issue_pipeline_start")).toHaveLength(1);
});

it("starts what the switches say, keeps them with the session, and starts nothing once it is off", async () => {
  const chat = session();
  upsertSession(chat);
  render(<Menu of={chat} />);
  open();
  expect(screen.getByTestId("auto-pr-mode").textContent).toContain("all the way to a merged pull request");
  fireEvent.click(screen.getByTestId("auto-pr-merge"));
  await waitFor(() => expect(on("merge")).toBe("false"));
  expect(screen.getByTestId("auto-pr-mode").textContent).toContain("to a reviewed pull request. You merge it.");
  expect(calls("set_session_auto_pr")).toEqual([{ sessionId: chat.id, choice: { autoMerge: false } }]);
  await withAutoPr({ session: stored(chat.id), tabId: "t1", project, place, text: "Go" });
  expect(calls("issue_pipeline_start")[0]).toMatchObject({ autoMerge: false, resolveConflicts: true });

  expect(await withAutoPr({ session: session({ autoPr: { on: false } }), tabId: "t1", project, place, text: "Go" })).toBe("Go");
  expect(calls("issue_pipeline_start")).toHaveLength(1);
});

it("goes back to what it was, and says why, when a change cannot be kept", async () => {
  const chat = session();
  upsertSession(chat);
  render(<Menu of={chat} />);
  const menu = open();
  invoke.mockRejectedValue(new Error("The runtime did not answer."));
  fireEvent.click(screen.getByTestId("auto-pr-mode"));
  await waitFor(() => expect(menu.getByRole("alert").textContent).toContain("The runtime did not answer."));
  expect(stored(chat.id).autoPr).toBeUndefined();
});

it("still opens and reviews a pull request with both switches off", async () => {
  const chat = session({ autoPr: { on: true, autoMerge: false, resolveConflicts: false } });
  expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" })).toContain("BRIEF");
});

it("never holds a message back: one that cannot start goes as written, and the menu says why", async () => {
  invoke.mockRejectedValue(new Error("Autopilot needs the session on a branch."));
  const chat = session();
  expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" })).toBe("Go");
  render(<SessionAutoPrMenu session={chat} project={project} place={place} />);
  expect(open().getByRole("alert").textContent).toContain("Autopilot needs the session on a branch.");
});

it("does not wait for a slow start: the message goes, and the next one carries the instructions", async () => {
  vi.useFakeTimers();
  try {
    const chat = session();
    let answer = (_: unknown) => {};
    invoke.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const sent = withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await sent).toBe("Go");
    answer({ pipeline: run(chat, { standby: true }), authorBrief: "BRIEF" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "And this" })).toBe("And this\n\nBRIEF");
    expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Last" })).toBe("Last");
  } finally {
    vi.useRealTimers();
  }
});

it("leaves commands, base branches, folders, bots, runs' workers and other forges alone", async () => {
  const send = (chat: SessionEntry, text = "Go", where: Parameters<typeof withAutoPr>[0]["place"] = place) => withAutoPr({ session: chat, tabId: "t1", project, place: where, text });
  await send(session(), "/compact");
  await send(session(), "!git status");
  await send(session({ cwd: "/repo", branch: "main" }));
  await send(session({ worktreeRemoved: true }));
  await send(session({ runWorker: true }));
  await send(session({ bot: { id: "b" } as SessionEntry["bot"] }));
  await send(session({ issue: { provider: "jira" } as SessionEntry["issue"] }));
  await send(session(), "Go", { isGit: false });
  await send(session(), "Go", { isGit: true, forge: "localOnly" });
  expect(calls("issue_pipeline_start")).toEqual([]);
  render(<SessionAutoPrMenu session={session({ cwd: "/repo", branch: "main" })} project={project} place={place} />);
  expect(screen.getByRole("button", { name: "Auto PR: not available here" })).toBeTruthy();
  open();
  expect(screen.getByTestId("auto-pr-mode").textContent).toContain("You are working on main itself");
});

it("follows a project that turned it off, has a person merge, or is in Trial", async () => {
  const settings = (patch: object) => ({ ...project, issuePipeline: { enabled: true, requirePerson: false, ...patch } }) as Project;
  const start = async (of: Project) => { const before = calls("issue_pipeline_start").length; await withAutoPr({ session: session(), tabId: "t1", project: of, place, text: "Go" }); return calls("issue_pipeline_start").slice(before)[0]; };
  expect(await start(settings({ enabled: false }))).toBeUndefined();
  expect(await start(settings({ autoMerge: false, resolveConflicts: false }))).toBeUndefined();
  expect(await start(settings({ requirePerson: true }))).toMatchObject({ autoMerge: false, resolveConflicts: true });
  expect(await start(settings({ trial: true, autoMerge: false }))).toMatchObject({ autoMerge: false, trial: true });
  render(<SessionAutoPrMenu session={session()} project={settings({ requirePerson: true })} place={place} />);
  open();
  expect(screen.getByTestId("auto-pr-merge").getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByTestId("auto-pr-merge").textContent).toContain("has a person merge");
});

it("shows and steers a run that is under way", async () => {
  const chat = session();
  upsertPipeline(run(chat, { stage: "review", state: "working", note: "Reviewing.", pr: { number: 12, url: "https://github.com/a/b/pull/12", base: "main" } }));
  render(<SessionAutoPrMenu session={chat} project={project} place={place} />);
  expect(screen.getByTestId("auto-pr").textContent).toContain("#12 In review");
  open();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    const now = getIssuePipelines().find((value) => value.id === args.id)!;
    if (command === "issue_pipeline_set_auto_merge") return { ...now, autoMerge: args.value };
    if (command === "issue_pipeline_act") return { ...now, stopped: args.action === "stop", state: "stopped" };
    return null;
  });
  fireEvent.click(screen.getByTestId("auto-pr-merge"));
  await waitFor(() => expect(on("merge")).toBe("false"));
  fireEvent.click(screen.getByTestId("auto-pr-mode"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Auto PR: off", hidden: true })).toBeTruthy());
  expect(calls("issue_pipeline_act")).toEqual([{ id: `p-${chat.id}`, action: "stop" }]);
});

it("keeps the agent's instructions out of the reader's own message", () => {
  const brief = "---\n\nTerminalX carries this work on from here. When you report…\n\n`checks` is \"none\" when the project has nothing to run.";
  expect(withoutAuthorBrief(`Fix the date\n\n${brief}`)).toBe("Fix the date");
  expect(withoutAuthorBrief(`Before\n\n${brief}\n\nAfter`)).toBe("Before\n\nAfter");
  expect(withoutAuthorBrief(brief)).toBe(brief);
  expect(withoutAuthorBrief("A line\n\n---\n\nmine")).toBe("A line\n\n---\n\nmine");
});
