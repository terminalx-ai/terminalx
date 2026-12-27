import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import { dropEditors, getEditors } from "@/lib/editors";
import { dismissError, getErrorToasts } from "@/lib/errorToasts";
import type { GitSource } from "@/lib/gitSource";
import type { CommitInfo } from "@/types/session";
import type { AgentEvent } from "@/types/events";
import { requestTurnReview, resetTurnReviewScope } from "@/lib/turnReviewScope";

const { invoke, sessions, patchTab } = vi.hoisted(() => ({
  invoke: vi.fn(async (command: string, _args?: unknown) => {
    if (command === "send_message") return { events: [], queued: false };
    if (command === "copy_text") return undefined;
    throw new Error(`A source-backed panel called ${command}`);
  }),
  sessions: { value: [] as unknown[] },
  patchTab: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/sessions", async (original) => ({ ...(await original<typeof import("@/lib/sessions")>()), useSessionStore: () => ({ sessions: sessions.value }), patchTab }));
vi.mock("@/components/ui/tooltip", () => ({ TooltipProvider: ({ children }: { children: React.ReactNode }) => children, WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("./DiffPane", () => ({ DiffPane: ({ path, before, after }: { path: string; before: string; after: string }) => <pre data-testid="diff">{`${path}:${before}->${after}`}</pre> }));

const { ChangesPanel } = await import("./ChangesPanel");
const { Toasts } = await import("@/components/ui/Toasts");

const events: AgentEvent[] = [
  { id: "prompt", sessionId: "s", tabId: "t", harness: "codex", seq: 1, ts: "", payload: { type: "user_message", text: "Go", queued: false, baseline: "base-tree" } },
  { id: "done", sessionId: "s", tabId: "t", harness: "codex", seq: 2, ts: "", payload: { type: "turn_completed", status: "ok", head: "head-tree", authFailed: false } },
];

function fakeSource(key: string): GitSource & { changesBetween: ReturnType<typeof vi.fn>; fileContentsAt: ReturnType<typeof vi.fn>; workingChanges: ReturnType<typeof vi.fn> } {
  const unused = () => Promise.reject(new Error("unused"));
  return {
    key,
    cloud: true,
    canWrite: false,
    reviewRange: vi.fn(async (target: string | null, uncommitted: boolean) => ({ target: uncommitted ? "HEAD" : target ?? "main", base: uncommitted ? "work-head" : "merge-base", head: "snapshot" })),
    workingChanges: vi.fn(async () => ({ head: "work-head", files: [{ path: "dirty.ts", status: "modified" as const, additions: 1, deletions: 0 }] })),
    changesBetween: vi.fn(async () => [{ path: "src/turn.ts", status: "modified" as const, additions: 3, deletions: 1 }]),
    fileContentsAt: vi.fn(async () => ({ before: "old", after: "new" })),
    workStatus: unused,
    logCommits: vi.fn(async () => []),
    branches: vi.fn(async () => [{ name: "main", current: false, remote: false }, { name: "origin/release", current: false, remote: true }]),
    commit: unused,
    push: unused,
    pull: unused,
    ghAvailable: async () => true,
    prs: unused,
    createPr: unused,
    readyPr: unused,
    mergePr: unused,
    errorMessage: (error: unknown) => `source: ${String(error)}`,
  } as never;
}


const SCOPES: Record<string, RegExp> = { all: /^All changes/, uncommitted: /^Uncommitted changes/, turn: /^(Latest turn|This turn)(\s?In progress)?$/, history: /^All commits/ };
/** Pick a scope from the "All changes ▾" popover: a scope's key, or a row's name. */
function pickScope(scope: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name: "Changes scope" }));
  fireEvent.click(screen.getByRole("button", { name: typeof scope === "string" ? SCOPES[scope] : scope }));
}
async function pickCommit(name: RegExp) {
  fireEvent.click(screen.getByRole("button", { name: "Changes scope" }));
  fireEvent.click(await screen.findByRole("button", { name }));
}
const scopeShown = () => screen.getByRole("button", { name: "Changes scope" }).textContent;
const comparing = () => screen.queryByRole("button", { name: "Comparison target" })?.textContent;
const comparesWith = (name: string) => waitFor(() => expect(comparing()).toBe(`vs ${name}`));
/** Type a branch into "vs main ▾" and take it with Enter. */
function compareWith(name: string) {
  if (!screen.queryByLabelText("Branch to compare against")) fireEvent.click(screen.getByRole("button", { name: "Comparison target" }));
  const input = screen.getByLabelText("Branch to compare against");
  fireEvent.change(input, { target: { value: name } });
  fireEvent.submit(input.closest("form")!);
}

afterEach(() => { cleanup(); resetTurnReviewScope(); for (const toast of getErrorToasts()) dismissError(toast.id); localStorage.clear(); invoke.mockClear(); patchTab.mockClear(); sessions.value = []; });

it("diffs the turn's range and reads both sides through the given source", async () => {
  const source = fakeSource("cloud:w1|repo");
  render(<ChangesPanel source={source} events={events} version={2} active live={false} />);
  pickScope("turn");
  fireEvent.click(await screen.findByRole("button", { name: /turn.ts/ }));
  expect((await screen.findByTestId("diff")).textContent).toBe("src/turn.ts:old->new");
  expect(source.changesBetween).toHaveBeenCalledWith("base-tree", "head-tree", false);
  expect(source.fileContentsAt).toHaveBeenCalledWith("src/turn.ts", "base-tree", "head-tree");
  expect(invoke).not.toHaveBeenCalled();
});

it("shows the source's working tree against its head", async () => {
  const source = fakeSource("cloud:w2|repo");
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} workingTree />);
  pickScope("uncommitted");
  fireEvent.click(await screen.findByRole("button", { name: /dirty.ts/ }));
  await waitFor(() => expect(source.fileContentsAt).toHaveBeenCalledWith("dirty.ts", "work-head", null));
  expect(invoke).not.toHaveBeenCalled();
});

it("reports a failed workspace diff in the source's words", async () => {
  const source = fakeSource("cloud:w3|repo");
  source.changesBetween.mockRejectedValueOnce("offline");
  render(<ChangesPanel source={source} events={events} version={2} active live={false} />);
  expect(await screen.findByText("source: offline")).toBeTruthy();
});

for (const cloud of [false, true]) {
  it(`defaults to accumulated work after status-only turns (${cloud ? "cloud" : "local"})`, async () => {
    const source = fakeSource(`default:${cloud}`);
    source.cloud = cloud;
    source.changesBetween.mockResolvedValue([
      { path: "A", status: "added", additions: 1, deletions: 0 },
      { path: "B", status: "modified", additions: 2, deletions: 1 },
      { path: "C", status: "added", additions: 1, deletions: 0 },
    ]);
    const props = { source, events, version: 2, active: true, live: false };
    const view = render(<ChangesPanel {...props} />);
    expect(await screen.findByText("0 of 3 viewed")).toBeTruthy();
    expect(source.changesBetween).toHaveBeenLastCalledWith("merge-base", "snapshot", false);
    expect(comparing()).toBe("vs main");
    view.rerender(<ChangesPanel {...props} events={[]} version={3} />);
    expect(source.changesBetween).toHaveBeenCalledTimes(1);
    expect(screen.getByText("0 of 3 viewed")).toBeTruthy();
  });
}

it("persists explicit scope and target per repository across reopening", async () => {
  const source = fakeSource("remember");
  const props = { source, events, version: 2, active: true, live: false };
  const view = render(<ChangesPanel {...props} />);
  await comparesWith("main");
  compareWith("release");
  await comparesWith("release");
  pickScope("uncommitted");
  await screen.findByRole("button", { name: /dirty.ts/ });
  view.unmount();
  const reopened = render(<ChangesPanel {...props} />);
  expect(scopeShown()).toBe("Uncommitted changes");
  await screen.findByRole("button", { name: /dirty.ts/ });
  pickScope("all");
  await comparesWith("release");
  reopened.rerender(<ChangesPanel {...props} source={fakeSource("different-repo")} />);
  expect(comparing()).not.toBe("vs release");
  await comparesWith("main");
});

it("distinguishes loading, unavailable data, clean workspaces and missing turn snapshots", async () => {
  const source = fakeSource("states");
  source.changesBetween.mockResolvedValue([]);
  const props = { source, events: [], version: 0, active: true, live: false };
  render(<ChangesPanel {...props} />);
  expect(screen.getByText("Loading changes…")).toBeTruthy();
  await screen.findByText("No file changes yet");
  pickScope("turn");
  await screen.findByText(/No turn snapshots are available/);
  // The scope popover reads its counts too: every read fails while offline.
  source.changesBetween.mockRejectedValue("offline");
  pickScope("all");
  await screen.findByText("source: offline");
  expect(screen.queryByText("No file changes yet")).toBeNull();
});

it("reads a rename's original path and surfaces file errors", async () => {
  const source = fakeSource("rename");
  source.changesBetween.mockResolvedValue([{ path: "new", oldPath: "old", status: "renamed", additions: 1, deletions: 0 }]);
  source.fileContentsAt.mockImplementation(async (path: string) => ({ before: path === "old" ? "original" : null, after: "updated" }));
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /new/ }));
  expect((await screen.findByTestId("diff")).textContent).toBe("new:original->updated");
  fireEvent.click(screen.getByRole("button", { name: /new/ }));
  source.fileContentsAt.mockRejectedValueOnce("file unavailable");
  fireEvent.click(screen.getByRole("button", { name: /new/ }));
  await screen.findByText("source: file unavailable");
  expect(screen.queryByTestId("diff")).toBeNull();
});

it("refreshes after terminal edits, commits and branch changes on window focus", async () => {
  // The panel starts listening for focus in an effect that runs a task after
  // the file list is drawn; on a loaded CI runner a focus sent as soon as the
  // list shows can arrive before it, and nothing refreshes.
  const listens = vi.spyOn(window, "addEventListener");
  try {
    const source = fakeSource("refresh");
    render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
    await screen.findByRole("button", { name: /turn.ts/ });
    await waitFor(() => expect(listens).toHaveBeenCalledWith("focus", expect.any(Function)));
    source.changesBetween.mockResolvedValue([{ path: "terminal-edit", status: "added", additions: 1, deletions: 0 }]);
    fireEvent(window, new Event("focus"));
    await screen.findByRole("button", { name: /terminal-edit/ });
    expect(source.reviewRange).toHaveBeenCalledTimes(2);
  } finally { listens.mockRestore(); }
});

it("does not reuse a previous turn when the latest prompt has no snapshot", async () => {
  const source = fakeSource("missing-latest");
  const latest: AgentEvent = { ...events[0], seq: 3, payload: { type: "user_message", text: "Status?", queued: false } };
  render(<ChangesPanel source={source} events={[...events, latest]} version={3} active live />);
  pickScope("turn");
  await screen.findByText(/No turn snapshots are available/);
  expect(screen.queryByText(/Last turn ·/)).toBeNull();
});

it("keeps comparing against the previous branch when the new one can't be used, and says why in a toast (PRO-295)", async () => {
  const source = fakeSource("invalid-target");
  render(<><ChangesPanel source={source} events={[]} version={0} active live={false} /><Toasts /></>);
  await screen.findByRole("button", { name: /turn.ts/ });
  await comparesWith("main");
  const gitError = "git rev-parse --verify --end-of-options origin/release/0.9^{commit}: fatal: Needed a single revision";
  vi.mocked(source.reviewRange).mockRejectedValueOnce(gitError);
  compareWith("origin/release/0.9");

  const toast = await screen.findByRole("alert");
  expect(within(toast).getByText("Couldn't switch to origin/release/0.9")).toBeTruthy();
  expect(toast.textContent).toContain("The branch may have been deleted on its remote, or not fetched here yet. Changes still compare against main.");
  // git's own line, without the command it ran.
  expect(within(toast).getByText("fatal: Needed a single revision").className).toContain("font-mono");
  expect(toast.getAttribute("data-tone")).toBe("error");
  expect(within(toast).getAllByRole("button").map((button) => button.textContent)).toEqual(["Choose another branch", "Copy error", ""]);
  // The comparison stayed where it was: same files, same target, and the typed name is still there to fix.
  expect(screen.getByRole("button", { name: /turn.ts/ })).toBeTruthy();
  expect(comparing()).toBe("vs main");
  expect(Object.values({ ...localStorage }).join(" ")).not.toContain("release/0.9");

  invoke.mockClear();
  await act(async () => fireEvent.click(within(toast).getByRole("button", { name: "Copy error" })));
  expect(invoke).toHaveBeenCalledWith("copy_text", { text: expect.stringContaining("fatal: Needed a single revision") });
  expect(within(toast).getByRole("button", { name: "Copied" })).toBeTruthy();

  await act(async () => fireEvent.click(within(toast).getByRole("button", { name: "Choose another branch" })));
  const input = screen.getByLabelText("Branch to compare against") as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, "origin/release/0.9".length]);
  expect(screen.queryByRole("alert")).toBeNull();

  // A branch that can be used is switched to.
  compareWith("release");
  await comparesWith("release");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps a scope picked while Apply checks the branch (PRO-367)", async () => {
  const source = fakeSource("scope-during-check");
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} workingTree />);
  await comparesWith("main");
  let pass!: () => void;
  const check = new Promise<void>((resolve) => { pass = resolve; });
  vi.mocked(source.reviewRange).mockImplementationOnce(async (target) => { await check; return { target: target ?? "main", base: "merge-base", head: "snapshot" }; });
  compareWith("release");
  expect(screen.getByRole("button", { name: "Comparison target" }).getAttribute("aria-busy")).toBe("true");
  // The person moves on to Uncommitted before the check comes back.
  pickScope("uncommitted");
  await screen.findByRole("button", { name: /dirty.ts/ });
  await act(async () => { pass(); await check; });
  // The check passed: the scope they picked stays, and All changes now compares against the new branch.
  expect(scopeShown()).toBe("Uncommitted changes");
  expect(screen.getByRole("button", { name: /dirty.ts/ })).toBeTruthy();
  pickScope("all");
  await comparesWith("release");
});

it("says a local name that names nothing is not here", async () => {
  const source = fakeSource("missing-local");
  render(<><ChangesPanel source={source} events={[]} version={0} active live={false} /><Toasts /></>);
  await comparesWith("main");
  vi.mocked(source.reviewRange).mockRejectedValueOnce("fatal: Needed a single revision");
  compareWith("missing");
  const toast = await screen.findByRole("alert");
  expect(toast.textContent).toContain("There's no branch or commit by that name here. Changes still compare against main.");
});

it("refreshes while idle without requiring a new agent turn", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const source = fakeSource("idle-refresh");
    const view = render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
    await screen.findByRole("button", { name: /turn.ts/ });
    source.changesBetween.mockResolvedValue([{ path: "terminal-edit", status: "added", additions: 1, deletions: 0 }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    await screen.findByRole("button", { name: /terminal-edit/ });
    view.unmount();
  } finally { vi.useRealTimers(); }
});

it("keeps the empty state on screen while a background refresh reads (#1662)", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const source = fakeSource("idle-empty");
    source.changesBetween.mockResolvedValue([]);
    const view = render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
    await screen.findByText("No file changes yet");
    let finish!: (files: never[]) => void;
    source.changesBetween.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const reads = source.changesBetween.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    await waitFor(() => expect(source.changesBetween.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.queryByText("Loading changes…")).toBeNull();
    expect(screen.getByText("No file changes yet")).toBeTruthy();
    await act(async () => { finish([]); });
    expect(screen.queryByText("Loading changes…")).toBeNull();
    expect(screen.getByText("No file changes yet")).toBeTruthy();
    view.unmount();
  } finally { vi.useRealTimers(); }
});

// ---- a merge left in progress (#736, PRO-293) --------------------------------

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "5555555555555555555555555555555555555555";
const mergeFiles = [
  { path: "CHANGELOG.md", status: "modified" as const, additions: 3, deletions: 1 },
  { path: "notes.txt", status: "added" as const, additions: 1, deletions: 0 },
  { path: "src/a.rs", status: "added" as const, additions: 40, deletions: 0 },
  { path: "src/b.rs", status: "modified" as const, additions: 12, deletions: 4 },
  { path: "src/late.rs", status: "added" as const, additions: 2, deletions: 0 },
];

/** A local checkout part way through merging origin/main: conflicts left, one file edited while merging, two as Git merged them. */
function merging(key: string, conflicted = ["CHANGELOG.md"], counts: Record<string, number> = { "CHANGELOG.md": 2 }) {
  const source = fakeSource(key);
  source.cloud = false;
  source.canWrite = true;
  source.changesBetween.mockResolvedValue(mergeFiles);
  const merge = { head: HEAD, mergeHead: BASE, names: ["origin/main", "main"], incoming: 14, conflicted, changedHere: ["notes.txt", ...(conflicted.length ? [] : ["CHANGELOG.md"])], fromBase: ["src/a.rs", "src/b.rs"],
    branch: "raccoon/teams-billing", conflictCounts: Object.fromEntries(conflicted.map((path) => [path, counts[path] ?? 1])) };
  return Object.assign(source, {
    unfinishedMerge: vi.fn(async () => merge),
    commitMerge: vi.fn(async () => {}),
    abortMerge: vi.fn(async () => {}),
    conflictFile: vi.fn(async () => { throw new Error("unused"); }),
    resolveConflict: vi.fn(async () => { throw new Error("unused"); }),
    markResolved: vi.fn(async () => {}),
    merge,
  });
}

it("lists unresolved files with their conflict counts apart from what the merge brought in, and says what aborting keeps", async () => {
  const source = merging("merge-split", ["CHANGELOG.md", "src/deep/seats.ts"], { "CHANGELOG.md": 2, "src/deep/seats.ts": 1 });
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  pickScope("uncommitted");
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  expect(within(banner).getByText("Merge in progress")).toBeTruthy();
  expect(within(banner).getByText("origin/main → raccoon/teams-billing")).toBeTruthy();
  expect(within(banner).getByText("Resolve the conflicts and stage them to commit the merge, or ask the agent to do it.")).toBeTruthy();
  const unresolved = within(await screen.findByRole("region", { name: "Unresolved conflicts" }));
  expect(screen.getByText("Unresolved conflicts · 2")).toBeTruthy();
  const rows = unresolved.getAllByTitle(/^Unresolved · /).map((row) => row.textContent);
  expect(rows).toEqual(["UCHANGELOG.md2 conflicts", "Useats.tssrc/deep1 conflict"]);
  // A file the merge was read without (src/late.rs) is never claimed for the base.
  expect(screen.getByText("Changed here · 2")).toBeTruthy();
  const here = within(screen.getByRole("region", { name: "Changed here" }));
  expect(here.getByText("notes.txt") && here.getByText("late.rs")).toBeTruthy();
  expect(screen.getByText("Brought in by the merge · 2")).toBeTruthy();
  const base = within(screen.getByRole("region", { name: "Brought in by the merge" }));
  expect(base.getAllByTitle(/·/).map((row) => row.title)).toEqual(["Added · src/a.rs", "Modified · src/b.rs"]);
  expect(base.getByText("+40") && base.getByText("−4")).toBeTruthy();
  expect(base.queryByText("CHANGELOG.md")).toBeNull();
  expect(screen.getByText("Aborting puts the branch back at 1111111 and keeps your uncommitted work.")).toBeTruthy();
  // Conflicts left: ask the agent or abort; nothing is committed.
  expect(within(banner).getByRole("button", { name: "Ask the agent to resolve" })).toBeTruthy();
  expect(within(banner).getByRole("button", { name: "Abort merge…" })).toBeTruthy();
  expect(within(banner).queryByRole("button", { name: "Commit merge" })).toBeNull();
  expect(source.commitMerge).not.toHaveBeenCalled();
});

it("enables Commit merge once no conflict remains, commits the merge that was read, and says why if it cannot", async () => {
  const source = merging("merge-commit", []);
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  expect(screen.queryByRole("region", { name: "Unresolved conflicts" })).toBeNull();
  expect(within(banner).queryByRole("button", { name: "Ask the agent to resolve" })).toBeNull();
  const commit = within(banner).getByRole("button", { name: "Commit merge" }) as HTMLButtonElement;
  expect(commit.disabled).toBe(false);
  expect(within(banner).getByRole("button", { name: "Abort merge…" })).toBeTruthy();
  source.commitMerge.mockRejectedValueOnce("HEAD moved since the merge was read");
  fireEvent.click(commit);
  expect(await within(banner).findByRole("alert")).toHaveProperty("textContent", "source: HEAD moved since the merge was read");
  const reads = source.unfinishedMerge.mock.calls.length;
  source.unfinishedMerge.mockResolvedValue(null as never);
  fireEvent.click(within(banner).getByRole("button", { name: "Commit merge" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Merge in progress" })).toBeNull());
  expect(source.commitMerge).toHaveBeenLastCalledWith(source.merge);
  expect(source.unfinishedMerge.mock.calls.length).toBeGreaterThan(reads);
  expect(source.abortMerge).not.toHaveBeenCalled();
});

it("keeps Commit merge, disabled, for a source that cannot resolve conflicts in the app", async () => {
  const source = merging("merge-no-resolve");
  delete (source as Partial<typeof source>).conflictFile;
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  expect(within(banner).getByText("Resolve the conflicts and stage them to commit the merge.")).toBeTruthy();
  expect(within(banner).queryByRole("button", { name: "Ask the agent to resolve" })).toBeNull();
  expect((within(banner).getByRole("button", { name: "Commit merge" }) as HTMLButtonElement).disabled).toBe(true);
  // Its conflicted rows open nothing.
  expect(within(screen.getByRole("region", { name: "Unresolved conflicts" })).queryByRole("button")).toBeNull();
});

it("aborts the merge only after a confirmation that says what goes and what stays", async () => {
  const source = merging("merge-abort");
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  fireEvent.click(within(banner).getByRole("button", { name: "Abort merge…" }));
  const dialog = await screen.findByRole("dialog", { name: "Abort the merge of origin/main?" });
  expect(within(dialog).getByText("The checkout goes back to 1111111, as it was before the merge (git merge --abort).")).toBeTruthy();
  const said = within(within(dialog).getByRole("list", { name: "What aborting does" })).getAllByRole("listitem").map((item) => item.textContent);
  expect(said).toEqual([
    "What was done while merging is lost, in CHANGELOG.md, notes.txt.",
    "2 files from origin/main leave the checkout. origin/main still has them.",
    "Untracked files stay. Git changes nothing if aborting would throw away an edit it cannot put back.",
  ]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep the merge" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(source.abortMerge).not.toHaveBeenCalled();

  fireEvent.click(within(banner).getByRole("button", { name: "Abort merge…" }));
  source.unfinishedMerge.mockResolvedValue(null as never);
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Abort merge" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Merge in progress" })).toBeNull());
  expect(source.abortMerge).toHaveBeenCalledWith(source.merge);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("says what is being merged in every scope, with the merge's own uncommitted lists beside All changes", async () => {
  const source = merging("merge-all");
  vi.mocked(source.reviewRange).mockImplementation(async (target: string | null, uncommitted: boolean) => ({ target: uncommitted ? "HEAD" : target ?? "main", base: uncommitted ? "work-head" : "merge-base", head: uncommitted ? "work" : "snapshot" }));
  source.changesBetween.mockImplementation(async (base: string) => base === "work-head" ? mergeFiles.slice(0, 3) : mergeFiles);
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  expect(within(banner).queryByText(/Until it is committed/)).toBeNull();
  // The merge's lists are what is uncommitted, read against HEAD, and nothing is listed again under them.
  expect(await screen.findByText("Brought in by the merge · 1")).toBeTruthy();
  expect(screen.queryByText(/of 5 viewed/)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(source.changesBetween).toHaveBeenCalledWith("work-head", "work", false);
});

it("asks the agent tab to resolve every conflicted file, with each file's count, and to stage without committing", async () => {
  sessions.value = [{ id: "s1", activeTab: "t1", tabs: [{ id: "t1", front: "chat" }] }];
  const source = merging("merge-ask", ["CHANGELOG.md", "src/deep/seats.ts"], { "CHANGELOG.md": 2, "src/deep/seats.ts": 1 });
  render(<ChangesPanel source={source} sessionId="s1" events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  fireEvent.click(within(banner).getByRole("button", { name: "Ask the agent to resolve" }));
  expect(await within(banner).findByText("Sent to the agent tab.")).toBeTruthy();
  const send = invoke.mock.calls.find(([command]) => command === "send_message") as unknown as [string, { sessionId: string; tabId: string; text: string }];
  expect(send[1]).toMatchObject({ sessionId: "s1", tabId: "t1" });
  expect(send[1].text).toContain('- "CHANGELOG.md": 2 conflicts');
  expect(send[1].text).toContain('- "src/deep/seats.ts": 1 conflict');
  expect(send[1].text).toContain('"origin/main" into "raccoon/teams-billing"');
  expect(send[1].text).toContain("keeping the intent of both sides");
  expect(send[1].text).toContain("Stage each file once it is resolved");
  expect(send[1].text).toContain("Do not commit the merge");
  expect(patchTab).toHaveBeenCalledWith("s1", "t1", { status: "in_progress" });
});

it("says why the agent cannot be asked without an agent tab", async () => {
  const source = merging("merge-no-agent");
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  const banner = await screen.findByRole("region", { name: "Merge in progress" });
  expect((within(banner).getByRole("button", { name: "Ask the agent to resolve" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(banner).getByText("Open an agent tab in this workspace to ask the agent.")).toBeTruthy();
});

it("opens a conflicted file in a centre conflict tab from its row", async () => {
  const source = merging("local:/merge-repo", ["src/deep/seats.ts"], { "src/deep/seats.ts": 2 });
  render(<ChangesPanel source={source} cwd="/merge-repo" sessionId="centre-conflict" events={[]} version={0} active live={false} />);
  const row = await screen.findByTitle("Unresolved · src/deep/seats.ts");
  expect(row.getAttribute("aria-current")).toBeNull();
  fireEvent.click(row);
  expect(getEditors().editors.find((e) => e.sessionId === "centre-conflict")).toMatchObject({
    kind: "conflict", rel: "src/deep/seats.ts", name: "seats.ts · 2 conflicts", conflict: { head: HEAD, mergeHead: BASE, conflicts: 2 },
  });
  // The row of the file being looked at is marked, as the design draws it.
  await waitFor(() => expect(screen.getByTitle("Unresolved · src/deep/seats.ts").getAttribute("aria-current")).toBe("page"));
  dropEditors((e) => e.sessionId === "centre-conflict");
});

it("shows no merge for a source that cannot tell, and a merge that cannot be read in its words", async () => {
  const cloud = fakeSource("merge-cloud");
  render(<ChangesPanel source={cloud} events={[]} version={0} active live={false} />);
  await screen.findByRole("button", { name: /turn.ts/ });
  expect(screen.queryByRole("region", { name: "Merge in progress" })).toBeNull();
  cleanup();
  const local = merging("merge-unreadable");
  local.unfinishedMerge.mockRejectedValue("index.lock exists");
  render(<ChangesPanel source={local} events={[]} version={0} active live={false} />);
  expect((await screen.findByRole("alert")).textContent).toBe("Whether a merge is in progress could not be read: source: index.lock exists");
  expect(screen.getByText("0 of 5 viewed")).toBeTruthy();
});

it("opens local Changes rows inside the Right Panel stacked diff with the chosen range instead of a center tab", async () => {
  const source = fakeSource("local:/repo");
  source.cloud = false;
  source.changesBetween.mockResolvedValue([{ path: "new.ts", oldPath: "old.ts", status: "renamed", additions: 1, deletions: 1 }]);
  render(<ChangesPanel source={source} cwd="/repo" sessionId="centre" events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /new.ts/ }));
  expect(await screen.findByTestId("combined-diff-view")).toBeTruthy();
  expect(getEditors().editors.find((e) => e.sessionId === "centre")).toBeUndefined();
  await waitFor(() => expect(source.fileContentsAt).toHaveBeenCalledWith("new.ts", "merge-base", "snapshot"));
  expect(screen.getByTestId("combined-file-new.ts").getAttribute("data-active")).toBe("true");
  dropEditors((e) => e.sessionId === "centre");
});

it("discards from the list against the displayed base and opens the row's diff in the Right Panel", async () => {
  const source = fakeSource("local:discard");
  source.cloud = false;
  source.canWrite = true;
  source.discard = vi.fn().mockResolvedValue(undefined);
  render(<ChangesPanel source={source} sessionId="discard" events={events} version={2} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Discard changes to src/turn.ts" }));
  expect(source.discard).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes to src/turn.ts" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(source.discard).toHaveBeenCalledWith("src/turn.ts", "merge-base", undefined));
  expect(document.querySelector("button button")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Modified.*turn.ts/ }));
  expect(await screen.findByTestId("combined-diff-view")).toBeTruthy();
  expect(getEditors().editors.find((e) => e.sessionId === "discard")).toBeUndefined();
  expect(screen.getByTestId("combined-file-src/turn.ts").getAttribute("data-active")).toBe("true");
  dropEditors((e) => e.sessionId === "discard");
});

it("refetches file statistics with the whitespace choice in every scope", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  setPrefs({ diffHideWhitespace: false });
  const source = fakeSource("whitespace-stats");
  const view = render(<ChangesPanel source={source} events={events} version={2} active live={false} />);
  await screen.findByRole("button", { name: /turn.ts/ });
  act(() => setPrefs({ diffHideWhitespace: true }));
  await waitFor(() => expect(source.changesBetween).toHaveBeenLastCalledWith("merge-base", "snapshot", true));
  pickScope("turn");
  await waitFor(() => expect(source.changesBetween).toHaveBeenLastCalledWith("base-tree", "head-tree", true));
  pickScope("uncommitted");
  await waitFor(() => expect(source.workingChanges).toHaveBeenLastCalledWith(true));
  view.unmount();
  setPrefs({ diffHideWhitespace: false });
});

const commitSha = "a".repeat(40), parentSha = "b".repeat(40);
const selectedCommit: CommitInfo = { sha: commitSha, parent: parentSha, tree: "commit-tree", shortSha: "aaaaaaa", subject: "A selected commit", body: "", author: "Author", email: "author@example.com", date: "2026-01-01T00:00:00Z" };

it("selects and restores a commit's exact range and returns to the saved workspace target", async () => {
  const source = fakeSource("commit-scope");
  vi.mocked(source.logCommits).mockImplementation(async (from) => from === parentSha ? [{ ...selectedCommit, sha: parentSha, parent: null, tree: "parent-tree" }] : [selectedCommit]);
  const props = { source, events, version: 2, active: true, live: false };
  const view = render(<ChangesPanel {...props} />);
  await comparesWith("main");
  fireEvent.click(screen.getByRole("button", { name: "Comparison target" }));
  const branches = within(screen.getByRole("dialog", { name: "Branches to compare against" }));
  expect(branches.getAllByRole("button").map((button) => button.textContent)).toEqual(["AutomaticThe branch this one started from", "mainLocal branch", "origin/releaseRemote branch"]);
  fireEvent.click(branches.getByRole("button", { name: /^origin\/release/ }));
  await comparesWith("release");
  await pickCommit(/^aaaaaaa\s*A selected commit/);
  await screen.findByText("0 of 1 viewed");
  expect(scopeShown()).toBe("Commit aaaaaaa");
  expect(source.changesBetween).toHaveBeenLastCalledWith("parent-tree", "commit-tree", false);
  fireEvent.click(screen.getByRole("button", { name: /turn.ts/ }));
  await screen.findByTestId("diff");
  expect(source.fileContentsAt).toHaveBeenLastCalledWith("src/turn.ts", "parent-tree", "commit-tree");
  view.unmount();
  render(<ChangesPanel {...props} />);
  expect(scopeShown()).toBe("Commit aaaaaaa");
  await screen.findByText("0 of 1 viewed");
  pickScope("all");
  await comparesWith("release");
  expect(screen.getByRole("button", { name: "Comparison target" }).title).toBe("Compare against origin/release");
});

it("discards an in-flight commit response when the scope changes", async () => {
  const source = fakeSource("commit-race");
  let resolve!: (value: typeof selectedCommit[]) => void;
  vi.mocked(source.logCommits).mockImplementation((from) => from === selectedCommit.sha ? new Promise((done) => { resolve = done; }) : Promise.resolve([selectedCommit]));
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  await pickCommit(/^aaaaaaa\s*A selected commit/);
  await waitFor(() => expect(resolve).toBeDefined());
  pickScope("all");
  await comparesWith("main");
  await act(async () => resolve([{ ...selectedCommit, parent: null }]));
  expect(scopeShown()).toBe("All changes");
  expect(comparing()).toBe("vs main");
});

it("refreshes viewed identities in Uncommitted after a terminal edit", async () => {
  const source = fakeSource("uncommitted-viewed");
  const dirty = { path: "dirty.ts", status: "modified", additions: 1, deletions: 0, blobHash: "old" };
  source.workingChanges.mockResolvedValue({ head: "work-head", files: [dirty] });
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  pickScope("uncommitted");
  fireEvent.click(await screen.findByLabelText("Viewed dirty.ts"));
  expect(screen.getByText("1 of 1 viewed")).toBeTruthy();
  source.workingChanges.mockResolvedValue({ head: "work-head", files: [{ ...dirty, blobHash: "new" }] });
  // Wait for the refresh effect after the initial range resolves.
  await waitFor(() => expect(source.changesBetween).toHaveBeenCalledWith("work-head", "snapshot", false));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  fireEvent(window, new Event("focus"));
  await screen.findByText("Changed");
  expect(screen.getByLabelText("Viewed dirty.ts")).toHaveProperty("checked", false);
});

const retainedEvents: AgentEvent[] = [
  events[0],
  { ...events[1], id: "checkpoint-1", seq: 2, payload: { type: "turn_checkpoint", seq: 1, base: "first-base", head: "first-head" } },
  { ...events[1], seq: 3, payload: { ...events[1].payload, head: "first-head" } as AgentEvent["payload"] },
  { ...events[0], id: "prompt-2", seq: 4, payload: { type: "user_message", text: "Second turn", queued: false, baseline: "second-base" } },
  { ...events[1], id: "checkpoint-2", seq: 5, payload: { type: "turn_checkpoint", seq: 4, base: "second-base", head: "second-head" } },
  { ...events[1], id: "done-2", seq: 6, payload: { type: "turn_completed", status: "ok", head: "second-head", authFailed: false } },
];

it("reviews only an earlier checkpoint's files and lines, persists its selection, and keeps it out of other tabs", async () => {
  const source = fakeSource("retained-turns");
  source.cloud = false;
  source.canWrite = true;
  source.discard = vi.fn();
  source.changesBetween.mockImplementation(async (base) => [{ path: base === "first-base" ? "earlier.ts" : "latest.ts", status: "modified", additions: 1, deletions: 1, blobHash: base }]);
  source.fileContentsAt.mockImplementation(async (_path, base, head) => ({ before: base, after: head }));
  const props = { source, events: retainedEvents, version: 6, active: true, live: false };
  const view = render(<ChangesPanel {...props} />);
  pickScope(/^Turn 1 · Go/);
  fireEvent.click(await screen.findByRole("button", { name: /earlier.ts/ }));
  expect((await screen.findByTestId("diff")).textContent).toBe("earlier.ts:first-base->first-head");
  expect(screen.queryByRole("button", { name: /latest.ts/ })).toBeNull();
  expect(source.changesBetween).toHaveBeenCalledWith("first-base", "first-head", false);
  expect(screen.queryByRole("button", { name: /Discard/ })).toBeNull();
  view.unmount();
  const reopened = render(<ChangesPanel {...props} />);
  await screen.findByRole("button", { name: /earlier.ts/ });
  expect(scopeShown()).toBe("Turn 1");
  source.changesBetween.mockClear();
  reopened.rerender(<ChangesPanel {...props} events={retainedEvents.map((event) => ({ ...event, tabId: "other-tab" }))} version={7} />);
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: /earlier.ts/ })).toBeNull();
  expect(source.changesBetween).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Back to all changes" }));
  await comparesWith("main");
});

it("reports an expired earlier checkpoint without falling back to workspace lines", async () => {
  const source = fakeSource("expired-turn");
  source.changesBetween.mockImplementation(async (base) => {
    if (base === "first-base") throw new Error("checkpoint tree is unavailable");
    return [];
  });
  render(<ChangesPanel source={source} events={retainedEvents} version={6} active live={false} />);
  pickScope(/^Turn 1 · Go/);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "source: Error: checkpoint tree is unavailable");
  expect(source.changesBetween).toHaveBeenCalledWith("first-base", "first-head", false);
});

it("keeps the current discard dialog and Viewed controls together in All changes", async () => {
  const source = fakeSource("discard-with-viewed");
  source.cloud = false;
  source.canWrite = true;
  source.discard = vi.fn().mockResolvedValue(undefined);
  source.changesBetween.mockResolvedValue([{ path: "edited.ts", status: "modified", additions: 2, deletions: 1, blobHash: "before-discard" }]);
  render(<ChangesPanel source={source} events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByLabelText("Viewed edited.ts"));
  expect(screen.getByText("1 of 1 viewed")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes to edited.ts" }));
  expect(source.discard).not.toHaveBeenCalled();
  const dialog = await screen.findByRole("alertdialog");
  source.changesBetween.mockResolvedValue([]);
  fireEvent.click(within(dialog).getByRole("button", { name: /^Discard$/ }));
  await waitFor(() => expect(source.discard).toHaveBeenCalledWith("edited.ts", "merge-base", undefined));
  await screen.findByText("No file changes yet");
});

it("passes revision byte sizes and the host's open action through the real Changes panel", async () => {
  const source = fakeSource("large-revision");
  source.changesBetween.mockResolvedValue([{ path: "new.ts", oldPath: "old.ts", status: "renamed", additions: 0, deletions: 0 }]);
  source.fileContentsAt.mockImplementation(async (path) => path === "old.ts"
    ? { before: "<file too large to show>", after: null, beforeSize: 6 * 1024 * 1024 }
    : { before: null, after: "small", afterSize: 5 });
  const open = vi.fn();
  render(<ChangesPanel source={source} openFileAction={(path) => () => open(path)} events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /new.ts/ }));
  expect(await screen.findByText("6.0 MB")).toBeTruthy();
  expect(screen.getByTestId("changes-empty-state").textContent).toContain("6.0 MB, over the text preview limit");
  fireEvent.click(screen.getByRole("button", { name: "Open file" }));
  expect(open).toHaveBeenCalledWith("new.ts");
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps missing size metadata unknown and never opens a deleted file", async () => {
  const source = fakeSource("large-deleted");
  source.changesBetween.mockResolvedValue([{ path: "gone.ts", status: "deleted", additions: 0, deletions: 0 }]);
  source.fileContentsAt.mockResolvedValue({ before: "<file too large to show>", after: null });
  render(<ChangesPanel source={source} openFileAction={() => vi.fn()} events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /gone.ts/ }));
  expect((await screen.findByTestId("changes-empty-state")).textContent).toContain("size unknown");
  expect(screen.queryByRole("button", { name: "Open file" })).toBeNull();
  expect(screen.queryByText("0 B")).toBeNull();
});

it("says a scope's changes could not be read, and reads them again on Retry (3.6)", async () => {
  const source = fakeSource("cloud:w9|repo");
  source.changesBetween.mockRejectedValueOnce(new Error("diff timed out"));
  render(<ChangesPanel source={source} events={events} version={2} active live={false} />);
  pickScope("turn");
  const alert = await screen.findByText(/diff timed out/);
  const before = source.changesBetween.mock.calls.length;
  fireEvent.click(within(alert.closest("[role=note]") as HTMLElement).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(source.changesBetween.mock.calls.length).toBeGreaterThan(before));
  expect(await screen.findByRole("button", { name: /turn.ts/ })).toBeTruthy();
  expect(screen.queryByText(/diff timed out/)).toBeNull();
});

it("shows the Pull latest banner when behind base, fast-forwards when possible, and falls back to an agent prompt honoring pull.rebase (PRO-253)", async () => {
  const source = fakeSource("pull-latest-banner");
  source.canWrite = true;
  source.workStatus = vi.fn(async () => ({
    isRepo: true,
    dirty: false,
    branch: "feat/demo",
    upstream: null,
    ahead: 0,
    behind: 0,
    defaultBranch: "main",
    aheadOfBase: 0,
    behindBase: 3,
    head: "abc123",
  }));
  source.pull = vi.fn(async () => null);
  source.pullRebase = vi.fn(async () => true);
  sessions.value = [{ id: "s1", activeTab: "t1", tabs: [{ id: "t1", front: "agent" }] }];

  render(<ChangesPanel source={source} sessionId="s1" events={[]} version={0} active live={false} />);
  const banner = await screen.findByTestId("pull-latest-banner");
  expect(banner.textContent).toContain("Pull latest from main (3 commits)");
  fireEvent.click(within(banner).getByRole("button", { name: "Pull" }));
  await waitFor(() => expect(source.pull).toHaveBeenCalledTimes(1));
  expect((await screen.findByRole("status")).textContent).toContain("Pulled latest from main");

  // When fast-forward fails and an agent tab is available, sends a rebase prompt honoring pull.rebase.
  vi.mocked(source.pull).mockRejectedValueOnce(new Error("fatal: Not possible to fast-forward, aborting."));
  fireEvent.click(within(screen.getByTestId("pull-latest-banner")).getByRole("button", { name: "Pull" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({
    sessionId: "s1",
    tabId: "t1",
    text: expect.stringContaining("Rebase `feat/demo` onto `origin/main`"),
  })));
});

it("opens a turn-scoped Review view with For Turn header and Agent Edits rail, and clears back to All changes", async () => {
  const source = fakeSource("local:/turn-review-repo");
  source.changesBetween.mockResolvedValue([
    { path: "src-tauri/src/session.rs", status: "modified", additions: 28, deletions: 4 },
    { path: "src/components/chat/TurnBlock.tsx", status: "modified", additions: 12, deletions: 2 },
  ]);
  source.fileContentsAt.mockImplementation(async (path: string) => ({
    before: `// ${path} before\n`,
    after: `// ${path} after\n`,
  }));

  requestTurnReview({
    sourceKey: "local:/turn-review-repo",
    sessionId: "s-turn",
    range: { base: "turn-base", head: "turn-head" },
    promptLabel: "yes go ahead and fix it",
    paths: ["src-tauri/src/session.rs", "src/components/chat/TurnBlock.tsx"],
  });

  render(<ChangesPanel source={source} sessionId="s-turn" events={events} version={2} active live={false} />);

  const header = await screen.findByTestId("turn-review-header");
  expect(header.textContent).toContain("One turn");
  expect(header.textContent).toContain("yes go ahead and fix it");

  await waitFor(() => expect(source.changesBetween).toHaveBeenCalledWith("turn-base", "turn-head", false));
  const rail = await screen.findByTestId("agent-edits-rail");
  expect(rail.textContent).toContain("Agent edits");
  expect(rail.textContent).toContain("session.rs");
  expect(rail.textContent).toContain("TurnBlock.tsx");

  // Toggle Agent Edits rail off and back on.
  fireEvent.click(screen.getByTestId("toggle-agent-edits-rail"));
  expect(screen.queryByTestId("agent-edits-rail")).toBeNull();
  fireEvent.click(screen.getByTestId("toggle-agent-edits-rail"));
  expect(screen.getByTestId("agent-edits-rail")).toBeTruthy();

  // Clicking × clears the turn filter and returns to the normal Changes scope toolbar.
  fireEvent.click(screen.getByTestId("turn-review-clear"));
  await waitFor(() => expect(screen.queryByTestId("turn-review-header")).toBeNull());
  expect(screen.getByRole("button", { name: "Changes scope" })).toBeTruthy();
});

it("opens clicked files from local Changes directly inside the Right Panel stacked diff instead of a center editor tab", async () => {
  const source = fakeSource("local:/right-panel-changes");
  source.cloud = false;
  source.changesBetween.mockResolvedValue([
    { path: "src/first.ts", status: "modified", additions: 2, deletions: 1 },
    { path: "src/second.ts", status: "modified", additions: 5, deletions: 0 },
  ]);
  source.fileContentsAt.mockImplementation(async (path: string) => ({
    before: `const old = "${path}";\n`,
    after: `const updated = "${path} with a very long line that wraps cleanly inside the right panel";\n`,
  }));

  render(<ChangesPanel source={source} cwd="/right-panel-changes" sessionId="s-local" events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /second\.ts/ }));

  // Opens CombinedDiffView right inside the panel, focused on src/second.ts, with zero center editor tabs created.
  expect(await screen.findByTestId("combined-diff-view")).toBeTruthy();
  expect(getEditors().editors).toHaveLength(0);
  await waitFor(() => {
    expect(screen.getByTestId("combined-file-src/second.ts").getAttribute("data-active")).toBe("true");
  });
  const line = await within(screen.getByTestId("combined-file-src/second.ts")).findByText(/with a very long line that wraps cleanly/);
  expect(line.className).toContain("whitespace-pre-wrap");
});

it("keeps Agent Edits rail closed by default below 680px, opens on one click, and dismisses on file pick, Escape, or backdrop", async () => {
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    width: 300,
    height: 600,
    top: 0,
    left: 0,
    bottom: 600,
    right: 300,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  }));
  try {
    const source = fakeSource("local:/turn-review-narrow");
    source.changesBetween.mockResolvedValue([
      { path: "src/a.ts", status: "modified", additions: 4, deletions: 1 },
      { path: "src/b.ts", status: "modified", additions: 2, deletions: 0 },
    ]);
    source.fileContentsAt.mockImplementation(async (path: string) => ({
      before: `// ${path} before\n`,
      after: `// ${path} after\n`,
    }));

    requestTurnReview({
      sourceKey: "local:/turn-review-narrow",
      sessionId: "s-narrow",
      range: { base: "turn-base", head: "turn-head" },
      promptLabel: "narrow overlay review",
      paths: ["src/a.ts", "src/b.ts"],
    });

    render(<ChangesPanel source={source} sessionId="s-narrow" events={events} version={2} active live={false} />);
    await screen.findByTestId("turn-review-header");
    await screen.findByTestId("combined-diff-view");

    const toggle = screen.getByTestId("toggle-agent-edits-rail");
    expect(toggle.getAttribute("data-state")).toBe("closed");
    expect(screen.queryByTestId("agent-edits-rail")).toBeNull();

    // Single click opens the overlay rail.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("data-state")).toBe("open");
    expect(screen.getByTestId("agent-edits-rail")).toBeTruthy();

    // Picking a file dismisses the narrow overlay.
    fireEvent.click(screen.getByTestId("agent-edit-item-src/b.ts"));
    expect(screen.queryByTestId("agent-edits-rail")).toBeNull();
    expect(toggle.getAttribute("data-state")).toBe("closed");

    // Reopen and dismiss via Escape.
    fireEvent.click(toggle);
    expect(screen.getByTestId("agent-edits-rail")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("agent-edits-rail")).toBeNull();
    expect(toggle.getAttribute("data-state")).toBe("closed");

    // Reopen and dismiss via backdrop click.
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("agent-edits-rail-backdrop"));
    expect(screen.queryByTestId("agent-edits-rail")).toBeNull();
    expect(toggle.getAttribute("data-state")).toBe("closed");
  } finally {
    rectSpy.mockRestore();
  }
});

it("gives the turn review's Agent Edits rail one Show/Hide toggle, last in its bar, with the icon of its state", async () => {
  const source = fakeSource("local:/turn-review-toggle");
  source.changesBetween.mockResolvedValue([{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0 }]);
  source.fileContentsAt.mockResolvedValue({ before: "a\n", after: "b\n" });
  requestTurnReview({ sourceKey: "local:/turn-review-toggle", sessionId: "s-toggle", range: { base: "turn-base", head: "turn-head" }, promptLabel: "toggle", paths: ["src/a.ts"] });

  render(<ChangesPanel source={source} sessionId="s-toggle" events={events} version={2} active live={false} />);
  const header = await screen.findByTestId("turn-review-header");
  await screen.findByTestId("agent-edits-rail");

  const toggles = within(header).getAllByRole("button", { name: /^(Show|Hide|Toggle) .*(Agent Edits|changed files)/i });
  expect(toggles).toHaveLength(1);
  const toggle = toggles[0]!;
  expect(toggle.getAttribute("aria-label")).toBe("Hide Agent edits");
  expect(toggle.querySelector("svg")?.getAttribute("data-icon")).toBe("panel-right-filled");
  expect(within(header).getAllByRole("button").at(-1)).toBe(toggle);

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-label")).toBe("Show Agent edits");
  expect(toggle.querySelector("svg")?.getAttribute("data-icon")).toBe("panel-right");
});

it("gives the combined view's changed-files rail one Show/Hide toggle, last in the Changes bar", async () => {
  const source = fakeSource("local:/combined-toggle");
  source.cloud = false;
  source.changesBetween.mockResolvedValue([
    { path: "src/first.ts", status: "modified", additions: 2, deletions: 1 },
    { path: "src/second.ts", status: "modified", additions: 5, deletions: 0 },
  ]);
  source.fileContentsAt.mockResolvedValue({ before: "a\n", after: "b\n" });

  render(<ChangesPanel source={source} cwd="/combined-toggle" sessionId="s-local" events={[]} version={0} active live={false} />);
  fireEvent.click(await screen.findByRole("button", { name: /second\.ts/ }));
  await screen.findByTestId("combined-diff-view");

  const bar = screen.getByTestId("changes-header");
  const toggles = screen.getAllByRole("button", { name: /(Agent Edits|changed files)/i });
  expect(toggles).toHaveLength(1);
  const toggle = toggles[0]!;
  expect(toggle.getAttribute("aria-label")).toBe("Hide changed files");
  expect(toggle.querySelector("svg")?.getAttribute("data-icon")).toBe("panel-right-filled");
  expect(within(bar).getAllByRole("button").at(-1)).toBe(toggle);

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-label")).toBe("Show changed files");
  expect(toggle.querySelector("svg")?.getAttribute("data-icon")).toBe("panel-right");
});
