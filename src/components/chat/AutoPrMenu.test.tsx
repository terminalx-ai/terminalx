import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { Project, SessionEntry } from "@/types/session";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { autoPrLaunch, withAutoPr } from "@/lib/autoPr";
import { resetAutoPrForTests, TRY_AGAIN_MS } from "@/lib/autoPrChoices";
import { getIssuePipelines, upsertPipeline } from "@/lib/issuePipeline";
import { getSessions, upsertSession, useSessionStore } from "@/lib/sessions";
import { withoutAuthorBrief } from "@terminalx/portable/transcript";
import { automates, pipelineSettings, preparePipelineLaunch, usePipelineLaunch, type PipelineLaunch } from "@/lib/pipelineLaunch";
import { LaunchAutoPrMenu, SessionAutoPrMenu } from "./AutoPrMenu";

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
    if (command === "issue_pipeline_stand_by") return { pipeline: run({ id: args.sessionId } as SessionEntry, { standby: true, told: [args.tabId as string] }), authorBrief: "BRIEF" };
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
  // One request, which leaves what it starts with to the runtime: the session's own choice, then the project's.
  expect(calls("issue_pipeline_stand_by")).toEqual([{ sessionId: chat.id, tabId: "t1" }]);
  // The next message finds the run there.
  expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "And the time" })).toBe("And the time");
  expect(calls("issue_pipeline_stand_by")).toHaveLength(1);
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
  expect(calls("issue_pipeline_stand_by")).toHaveLength(1);

  expect(await withAutoPr({ session: session({ autoPr: { on: false } }), tabId: "t1", project, place, text: "Go" })).toBe("Go");
  expect(calls("issue_pipeline_stand_by")).toHaveLength(1);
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

it("does not wait for a slow start, and tells the agent once its reply shows that it was not told", async () => {
  vi.useFakeTimers();
  try {
    const chat = session();
    let answer = (_: unknown) => {};
    invoke.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const sent = withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await sent).toBe("Go");
    answer({ pipeline: run(chat, { standby: true, told: ["t1"] }), authorBrief: "BRIEF" });
    await vi.advanceTimersByTimeAsync(0);
    expect(withAutoPr({ session: chat, tabId: "t1", project, place, text: "And this" })).toBe("And this");
    // The runtime heard a reply that does not end as the instructions ask.
    upsertPipeline(run(chat, { standby: true, told: [], modified: "2" }));
    invoke.mockReset().mockResolvedValue({ pipeline: run(chat, { standby: true, told: ["t1"], modified: "3" }), authorBrief: "BRIEF" });
    expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Then this" })).toBe("Then this\n\nBRIEF");
    expect(withAutoPr({ session: chat, tabId: "t1", project, place, text: "Last" })).toBe("Last");
    // Another tab of the session: the runtime says whether the run goes there, and whether that tab was told.
    invoke.mockResolvedValue({ pipeline: run(chat, { standby: true, told: ["t1", "t2"], modified: "4" }), authorBrief: null });
    expect(await withAutoPr({ session: chat, tabId: "t2", project, place, text: "Here" })).toBe("Here");
  } finally {
    vi.useRealTimers();
  }
});

it("starts nothing by itself in the project's own folder, which other work shares", async () => {
  const chat = session({ cwd: "/repo" });
  expect(withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" })).toBe("Go");
  render(<SessionAutoPrMenu session={chat} project={project} place={place} />);
  expect(screen.getByRole("button", { name: "Auto PR: off" })).toBeTruthy();
  expect(await withAutoPr({ session: { ...chat, autoPr: { on: true } }, tabId: "t1", project, place, text: "Go" })).toBe("Go\n\nBRIEF");
});

it("tries a run that could not start again after a while, as when the runtime has been replaced", async () => {
  vi.useFakeTimers();
  try {
    const chat = session();
    invoke.mockRejectedValue(new Error("unsupported desktop pipeline operation"));
    expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Go" })).toBe("Go");
    expect(withAutoPr({ session: chat, tabId: "t1", project, place, text: "On" })).toBe("On");
    await vi.advanceTimersByTimeAsync(TRY_AGAIN_MS);
    invoke.mockResolvedValue({ pipeline: run(chat, { standby: true, told: ["t1"] }), authorBrief: "BRIEF" });
    expect(await withAutoPr({ session: chat, tabId: "t1", project, place, text: "Again" })).toBe("Again\n\nBRIEF");
  } finally {
    vi.useRealTimers();
  }
});

/** The New Session box's menu, over its launch. */
function Launch({ of = project, start = "session", seen }: { of?: Project; start?: "issue" | "session"; seen: (value: PipelineLaunch) => void }) {
  const launch = usePipelineLaunch(of.path, pipelineSettings(of), undefined, undefined, start);
  seen(launch.value);
  return <LaunchAutoPrMenu launch={launch} project={of} />;
}
const press = (row: string) => fireEvent.click(screen.getByTestId(`auto-pr-${row}`));

it("gives back in New Session what its main switch turned off, and keeps what a person chose for the session", async () => {
  let value!: PipelineLaunch;
  const mine = { ...project, issuePipeline: { enabled: true, autoMerge: false } } as Project;
  // A picked issue makes no difference to what the switch remembers.
  const issue = render(<Launch of={mine} start="issue" seen={(next) => { value = next; }} />);
  open();
  press("mode");
  expect(automates(value)).toBe(false);
  press("mode");
  expect([automates(value), value.autoMerge, value.resolveConflicts]).toEqual([true, false, true]);
  issue.unmount();
  render(<Launch of={mine} seen={(next) => { value = next; }} />);
  open();
  expect([value.on, value.autoMerge, value.resolveConflicts, value.kept]).toEqual([true, false, true, undefined]);
  press("mode");
  expect(value.on).toBe(false);
  press("mode");
  expect([value.on, value.autoMerge, value.resolveConflicts]).toEqual([true, false, true]);
  // With both off it still opens a pull request and has it reviewed, as in an open chat.
  press("resolve");
  expect([value.on, value.resolveConflicts, value.kept]).toEqual([true, false, { on: true, resolveConflicts: false }]);
  expect(await preparePipelineLaunch("new", "t1", "Go", value)).toBe("Go\n\nBRIEF");
  expect(calls("set_session_auto_pr")).toEqual([{ sessionId: "new", choice: { on: true, resolveConflicts: false } }]);
});

it("keeps merging off for the session's later messages where its first could not start a run", async () => {
  let value!: PipelineLaunch;
  render(<Launch seen={(next) => { value = next; }} />);
  open();
  press("merge");
  invoke.mockImplementation(async (command: string) => { if (command === "issue_pipeline_stand_by") throw new Error("no branch"); return null; });
  expect(await preparePipelineLaunch("new", "t1", "Go", value)).toBe("Go");
  expect(calls("set_session_auto_pr")).toEqual([{ sessionId: "new", choice: { on: true, autoMerge: false } }]);
  // Not saved: then nothing starts, or the next message could merge.
  invoke.mockReset().mockRejectedValue(new Error("disk full"));
  expect(await preparePipelineLaunch("other", "t1", "Go", value)).toBe("Go");
  expect(calls("issue_pipeline_stand_by")).toEqual([]);
});

it("keeps Auto PR off for a session started from an issue with it off", async () => {
  const off = { autoMerge: true, resolveConflicts: true, on: false, kept: { on: false } };
  expect(await preparePipelineLaunch("new", "t1", "The issue", off)).toBe("The issue");
  expect(calls("set_session_auto_pr")).toEqual([{ sessionId: "new", choice: { on: false } }]);
});

it("sends a command as a new session's first message as it is", async () => {
  const value = { autoMerge: true, resolveConflicts: true, standby: true, on: true };
  for (const command of ["/review", "!git status", "  /goal ship it"]) expect(await preparePipelineLaunch("new", "t1", command, value)).toBe(command);
  expect(calls("issue_pipeline_stand_by")).toEqual([]);
});

it("reads every row to the arrow keys, with why one cannot be changed", () => {
  render(<SessionAutoPrMenu session={session()} project={{ ...project, issuePipeline: { enabled: true, requirePerson: true } } as Project} place={place} />);
  open();
  for (const row of ["create", "review", "merge"]) {
    const item = screen.getByTestId(`auto-pr-${row}`);
    expect([item.getAttribute("role")?.startsWith("menuitem"), item.getAttribute("aria-disabled"), item.hasAttribute("data-disabled")], row).toEqual([true, "true", false]);
    fireEvent.click(item);
  }
  expect(invoke).not.toHaveBeenCalled();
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
  expect(calls("issue_pipeline_stand_by")).toEqual([]);
  render(<SessionAutoPrMenu session={session({ cwd: "/repo", branch: "main" })} project={project} place={place} />);
  expect(screen.getByRole("button", { name: "Auto PR: not available here" })).toBeTruthy();
  open();
  expect(screen.getByTestId("auto-pr-mode").textContent).toContain("You are working on main itself");
});

it("starts nothing by itself in a session an automation made, and says so, until a person turns it on there", async () => {
  const chat = session({ automation: { id: "a", name: "Nightly", runId: "r", runNumber: 1 } });
  upsertSession(chat);
  const send = (text: string) => withAutoPr({ session: stored(chat.id), tabId: "t1", project, place, text });
  render(<Menu of={chat} />);
  expect(screen.getByRole("button", { name: "Auto PR: off" })).toBeTruthy();
  open();
  expect(screen.getByTestId("auto-pr-mode").textContent).toContain("This session's automation says what happens to its work.");
  expect(await send("Why did you change this?")).toBe("Why did you change this?");
  for (const patch of [{ requirePerson: true }, { trial: true }]) {
    const of = { ...project, issuePipeline: { enabled: true, requirePerson: false, ...patch } } as Project;
    expect(await withAutoPr({ session: stored(chat.id), tabId: "t1", project: of, place, text: "Go" })).toBe("Go");
  }
  expect(calls("issue_pipeline_stand_by")).toEqual([]);

  fireEvent.click(screen.getByTestId("auto-pr-mode"));
  await waitFor(() => expect(screen.getByTestId("auto-pr-mode").getAttribute("aria-checked")).toBe("true"));
  expect(calls("set_session_auto_pr")).toEqual([{ sessionId: chat.id, choice: { on: true } }]);
  expect(await send("Finish it")).toBe("Finish it\n\nBRIEF");
  expect(calls("issue_pipeline_stand_by")).toHaveLength(1);
});

it("follows a project that turned it off, has a person merge, or is in Trial", async () => {
  const settings = (patch: object) => ({ ...project, issuePipeline: { enabled: true, requirePerson: false, ...patch } }) as Project;
  const start = async (of: Project) => { const before = calls("issue_pipeline_stand_by").length; await withAutoPr({ session: session(), tabId: "t1", project: of, place, text: "Go" }); return calls("issue_pipeline_stand_by").slice(before)[0]; };
  expect(await start(settings({ enabled: false }))).toBeUndefined();
  expect(await start(settings({ autoMerge: false, resolveConflicts: false }))).toBeUndefined();
  for (const of of [settings({ requirePerson: true }), settings({ trial: true, autoMerge: false })]) expect(await start(of)).toMatchObject({ tabId: "t1" });
  // What the menu shows of it, whatever the session had chosen.
  const chosen = { autoPr: { autoMerge: true } };
  expect(autoPrLaunch(chosen, settings({ requirePerson: true }))).toMatchObject({ on: true, autoMerge: false, resolveConflicts: true });
  expect(autoPrLaunch(chosen, settings({ trial: true, autoMerge: false }))).toMatchObject({ on: true, autoMerge: false, trial: true });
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
  await waitFor(() => expect(screen.getByTestId("auto-pr-mode").hasAttribute("data-disabled")).toBe(false));
  fireEvent.click(screen.getByTestId("auto-pr-mode"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Auto PR: off", hidden: true })).toBeTruthy());
  expect(calls("issue_pipeline_act")).toEqual([{ id: `p-${chat.id}`, action: "stop" }]);
});

it("keeps the agent's instructions out of the reader's own message", () => {
  const brief = "---\n\nTerminalX carries this work on from here. When you report…\n\n`checks` is \"none\" when the project has nothing to run.";
  expect(withoutAuthorBrief(`Fix the date\n\n${brief}`)).toBe("Fix the date");
  expect(withoutAuthorBrief(`Before\n\n${brief}\n\nAfter`)).toBe("Before\n\nAfter");
  expect(withoutAuthorBrief(brief)).toBe(brief);
  // A handed over chat quotes the one it had, and gets one of its own.
  expect(withoutAuthorBrief(`The history:\n\nOld words\n\n${brief}\n\nGo on\n\n${brief}`)).toBe("The history:\n\nOld words\n\nGo on");
  expect(withoutAuthorBrief("A line\n\n---\n\nmine")).toBe("A line\n\n---\n\nmine");
});

it("says why a run stopped that nobody here stopped, and what to press", () => {
  const chat = session();
  upsertSession(chat);
  const note = "Autopilot stopped because this folder is on code from sam/app; press Resume, or turn on Auto PR, to let it work on that code.";
  upsertPipeline(run(chat, { stopped: true, state: "stopped", note }));
  render(<Menu of={chat} />);
  expect(open().getByTestId("auto-pr-mode").textContent).toContain(note);
  fireEvent.click(screen.getByTestId("auto-pr-mode"));
  expect(calls("issue_pipeline_act")).toEqual([expect.objectContaining({ id: `p-${chat.id}`, action: "resume" })]);
  cleanup();
  // One a person stopped reads as before.
  const other = session();
  upsertSession(other);
  upsertPipeline(run(other, { stopped: true, state: "stopped", note: "Stopped. Nothing further happens until it is resumed." }));
  render(<Menu of={other} />);
  expect(open().getByTestId("auto-pr-mode").textContent).toContain("the pull request is yours to open");
});

/** The computer writes it, and the window and the phone know it by its beginning. */
it("begins the note of such a run with the same words in all three places", () => {
  const written = (path: string, name: string) => new RegExp(`${name}[^=]*= "([^"]+)";`).exec(readFileSync(path, "utf8"))?.[1];
  const words = written("src-tauri/src/outside_code.rs", "RUN_STOPPED");
  expect(words).toMatch(/^Autopilot stopped because /);
  expect([written("src/lib/autoPr.ts", "STOPPED_FOR_OUTSIDE_CODE"), written("mobile/src/ui/composer/AutoPrSheet.tsx", "STOPPED_FOR_OUTSIDE_CODE")]).toEqual([words, words]);
});
