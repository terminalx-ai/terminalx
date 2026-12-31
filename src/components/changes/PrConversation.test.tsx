import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { PrConversation as Conversation, PrConversationAccess, PrConversationAction } from "@terminalx/portable/workspaceGit";
import type { GitSource } from "@/lib/gitSource";
import type { SessionPr } from "@/lib/sessionPrs";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { PrConversation } from "./PrConversation";

vi.mock("@/components/chat/Markdown", () => ({ Markdown: ({ text, remoteImages, webLinksOnly }: { text: string; remoteImages?: boolean; webLinksOnly?: boolean }) => <div data-testid="markdown" data-remote-images={String(remoteImages)} data-web-links-only={String(webLinksOnly)}>{text}</div> }));
const row: SessionPr = { identity: "https://github.com/acme/repo/pull/1", current: true, pr: { number: 1, url: "https://github.com/acme/repo/pull/1", title: "Title", body: "Body", author: "author", state: "OPEN", base: "main", head: "feature", additions: 1, deletions: 0, checks: [], mergeable: "MERGEABLE", isDraft: false, reviewDecision: null } };
const initial = (): Conversation => ({ url: row.identity, title: "Title", body: "**Description**", author: "author", viewer: "reviewer", state: "OPEN", canEdit: true, reviewers: [{ login: "ada", kind: "user", state: "APPROVED", requested: false }], unresolvedThreads: 2, activity: [] });
let data: Conversation;
let access: PrConversationAccess;
let source: Pick<GitSource, "conversation" | "cloud" | "canWrite" | "errorMessage">;
const onEdited = vi.fn();
function view(active = true, key = "first") { return <PrConversation key={key} source={source} row={row} active={active} refresh={0} onEdited={onEdited} />; }

beforeEach(() => {
  data = initial();
  access = {
    read: vi.fn(async () => structuredClone(data)),
    act: vi.fn(async (action: PrConversationAction) => {
      if (action.kind === "request") data.reviewers = [{ login: action.login, kind: "user", state: "PENDING", requested: true }];
      if (action.kind === "remove") data.reviewers = [];
      if (action.kind === "edit") { data.title = action.title; data.body = action.body; }
      return { conversation: structuredClone(data), error: null };
    }),
    search: vi.fn(async () => ["author", "ben"]),
  };
  source = { cloud: false, canWrite: true, conversation: () => access, errorMessage: (error: unknown) => String(error) };
  setPrefs({ prActivityOrder: "newest" });
  onEdited.mockReset();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("requests, re-requests and removes reviewers by refreshing only the conversation", async () => {
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Re-request review from ada" }));
  await screen.findByRole("button", { name: "Remove reviewer ada" });
  expect(access.act).toHaveBeenCalledWith({ kind: "request", login: "ada", team: false });
  fireEvent.click(screen.getByRole("button", { name: "Remove reviewer ada" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Remove reviewer ada" })).toBeNull());
  expect(screen.queryByLabelText("Search reviewers")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Request" }));
  fireEvent.change(screen.getByLabelText("Search reviewers"), { target: { value: "ben" } });
  fireEvent.click(await screen.findByRole("button", { name: "Request ben" }));
  await screen.findByRole("button", { name: "Remove reviewer ben" });
  expect(screen.queryByRole("button", { name: "Request author" })).toBeNull();
  expect(screen.getByText("1 waiting · 2 unresolved")).toBeTruthy();
});

it("shows reviewers with avatars, names, states and ages, and the review summary", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-11-16T12:00:00Z"), shouldAdvanceTime: true });
  data.reviewers = [
    { login: "aisha-khan", name: "Aisha Khan", kind: "user", state: "APPROVED", requested: false, at: "2026-11-16T11:00:00Z" },
    { login: "sam", kind: "user", state: "PENDING", requested: true, at: "2026-11-15T18:00:00Z" },
  ];
  render(view());
  await screen.findByText("1 approved · 1 waiting · 2 unresolved");
  const rows = screen.getAllByTestId("pr-reviewer");
  expect(rows[0].textContent).toBe("AKAisha KhanApproved · 1hRe-request");
  expect(rows[1].textContent).toBe("SAsamRequested · 18hRemove");
  expect(screen.getByRole("heading", { name: "Review" })).toBeTruthy();
});

it("edits title and body, preserves unsaved drafts on refresh, and updates the card", async () => {
  const rendered = render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Edit title and description" }));
  fireEvent.change(screen.getByLabelText("Pull request title"), { target: { value: "New title" } });
  fireEvent.change(screen.getByLabelText("Pull request description"), { target: { value: "New **body**" } });
  data.title = "Concurrent title";
  data.body = "Concurrent body";
  rendered.rerender(<PrConversation source={source} row={row} active refresh={1} onEdited={onEdited} key="first" />);
  await waitFor(() => expect(onEdited).toHaveBeenCalledWith("Concurrent title", "Concurrent body"));
  expect((screen.getByLabelText("Pull request title") as HTMLInputElement).value).toBe("New title");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("New **body**");
  expect(access.act).toHaveBeenCalledWith({ kind: "edit", title: "New title", body: "New **body**", expectedTitle: "Title", expectedBody: "**Description**" });
  expect(onEdited).toHaveBeenCalledWith("New title", "New **body**");
});

it("keeps a failed edit and its error visible after a successful background read", async () => {
  vi.mocked(access.act).mockRejectedValue(new Error("GitHub refused edit"));
  const rendered = render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Edit title and description" }));
  fireEvent.change(screen.getByLabelText("Pull request title"), { target: { value: "Keep my draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Error: GitHub refused edit");
  expect(access.read).toHaveBeenCalledTimes(1);
  rendered.rerender(<PrConversation key="first" source={source} row={row} active refresh={1} onEdited={onEdited} />);
  await waitFor(() => expect(access.read).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("alert").textContent).toContain("GitHub refused edit");
  expect((screen.getByLabelText("Pull request title") as HTMLInputElement).value).toBe("Keep my draft");
});

it("offers approval to a non-author and prevents writes on a read-only source", async () => {
  const rendered = render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  expect(access.act).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog").textContent).toContain("as reviewer");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(access.act).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm approval" }));
  await waitFor(() => expect(access.act).toHaveBeenCalledWith({ kind: "approve", viewer: "reviewer" }));
  data.viewer = "AUTHOR";
  rendered.rerender(view(true, "author"));
  await screen.findByText(/2 unresolved/);
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  source = { ...source, canWrite: false };
  rendered.rerender(view(true, "readonly"));
  await screen.findByText(/2 unresolved/);
  expect(screen.queryByRole("button", { name: "Edit title and description" })).toBeNull();
  expect(screen.queryByLabelText("Search reviewers")).toBeNull();
});

it("asks for changes with a text, as the account it names, and keeps the text when GitHub does not take it", async () => {
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Ask for changes" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(screen.getByRole("dialog").textContent).toContain("as reviewer");
  const send = () => dialog.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  expect(send().disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("What should change?"), { target: { value: "  \n" } });
  expect(send().disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("What should change?"), { target: { value: "Please add a test.\n" } });
  vi.mocked(access.act).mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(send());
  expect((await dialog.findByRole("alert")).textContent).toContain("offline");
  expect((dialog.getByLabelText("What should change?") as HTMLTextAreaElement).value).toBe("Please add a test.\n");
  fireEvent.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(access.act).toHaveBeenLastCalledWith({ kind: "requestChanges", viewer: "reviewer", body: "Please add a test." });
  expect(access.act).toHaveBeenCalledTimes(2);
});

it.each([["your own", { viewer: "AUTHOR" }], ["a closed", { state: "CLOSED" }], ["a bot's", { viewer: "app[bot]" }]])("does not offer to ask for changes on %s pull request", async (_what, change) => {
  Object.assign(data, change);
  render(view());
  await screen.findByText(/2 unresolved/);
  expect(screen.queryByRole("button", { name: "Ask for changes" })).toBeNull();
});

it.each([[true, "app[bot]"], [true, "personal-looking-login"], [false, "app[bot]"]])("does not offer approval for cloud=%s and viewer=%s", async (cloud, viewer) => {
  source = { ...source, cloud };
  data.viewer = viewer;
  render(view());
  await screen.findByText(/2 unresolved/);
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(access.act).not.toHaveBeenCalled();
});

it("does not approve a cloud association through a personal-looking source", async () => {
  const associated: SessionPr = { ...row, association: { url: row.identity, number: 1, head: "feature", scope: { kind: "cloud", workspace: "workspace", repo: "app" } } };
  render(<PrConversation source={source} row={associated} active refresh={0} onEdited={onEdited} />);
  await screen.findByText(/2 unresolved/);
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

it("shows 200 activities as one line each, opens and folds long comments, and persists sort across remounts", async () => {
  data.activity = Array.from({ length: 200 }, (_, i) => ({ id: String(i), kind: "comment", author: `person-${i}`, body: i === 199 ? "x".repeat(1800) : `comment-${i}`, at: "2026-11-07T00:00:00Z", url: null, state: null, before: null, after: null }));
  const rendered = render(view());
  await screen.findByRole("heading", { name: "Activity" });
  expect(screen.getAllByTestId("pr-activity-item")).toHaveLength(200);
  // Only the description is rendered as markdown until a row is opened.
  expect(screen.getAllByTestId("markdown")).toHaveLength(1);
  expect(screen.getAllByTestId("pr-activity-item")[0].textContent).toContain("person-199 commented");
  expect(screen.queryByText("x".repeat(1800))).toBeNull();
  fireEvent.click(within(screen.getAllByTestId("pr-activity-item")[0]).getByRole("button", { expanded: false }));
  for (const markdown of screen.getAllByTestId("markdown")) {
    expect(markdown.dataset.remoteImages).toBe("false");
    expect(markdown.dataset.webLinksOnly).toBe("true");
  }
  expect(screen.queryByText("x".repeat(1800))).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getByText("x".repeat(1800))).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  // Folding the row eases its comment away; it stays drawn, out of reach.
  fireEvent.click(within(screen.getAllByTestId("pr-activity-item")[0]).getByRole("button", { expanded: true }));
  expect(screen.getAllByTestId("markdown").at(-1)!.closest("[inert][aria-hidden='true']")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Activity order" }));
  expect(screen.getAllByTestId("pr-activity-item")[0].textContent).toContain("person-0");
  expect(getPrefs().prActivityOrder).toBe("oldest");
  expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).prActivityOrder).toBe("oldest");
  rendered.rerender(view(true, "remount"));
  await screen.findByRole("heading", { name: "Activity" });
  expect(screen.getAllByTestId("pr-activity-item")[0].textContent).toContain("person-0");
});

describe("visibility and late responses", () => {
  it("discards drafts and a late edit when the transport changes for the same PR", async () => {
    let finishEdit!: () => void;
    vi.mocked(access.act).mockImplementationOnce(() => new Promise((resolve) => { finishEdit = resolve; }));
    const rendered = render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Edit title and description" }));
    fireEvent.change(screen.getByLabelText("Pull request title"), { target: { value: "Old repository draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    let finishRead!: (value: Conversation) => void;
    const replacement: PrConversationAccess = {
      read: vi.fn(() => new Promise<Conversation>((resolve) => { finishRead = resolve; })), act: vi.fn(), search: vi.fn(),
    };
    source = { ...source, conversation: () => replacement };
    rendered.rerender(view());
    expect(screen.queryByLabelText("Pull request title")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await act(async () => finishRead({ ...initial(), title: "Current repository", body: "Current description" }));
    await screen.findByText("Current description");
    onEdited.mockClear();
    await act(async () => finishEdit());
    expect(onEdited).not.toHaveBeenCalled();
    expect(screen.getByText("Current description")).toBeTruthy();
    expect(replacement.act).not.toHaveBeenCalled();
    expect(replacement.read).toHaveBeenCalledTimes(1);
  });

  it("revalidates a changed cloud workspace before allowing another action", async () => {
    source.conversation = vi.fn((_pr, association) => {
      if (association?.scope.kind !== "cloud" || association.scope.workspace !== "first") throw new Error("Reconnect this PR's workspace");
      return access;
    });
    const associated = (workspace: string): SessionPr => ({ ...row, association: { url: row.identity, number: 1, head: "feature", scope: { kind: "cloud", workspace, repo: "app" } } });
    const rendered = render(<PrConversation source={source} row={associated("first")} active refresh={0} onEdited={onEdited} />);
    await screen.findByText(/2 unresolved/);
    rendered.rerender(<PrConversation source={source} row={associated("second")} active refresh={0} onEdited={onEdited} />);
    expect(screen.getByRole("alert").textContent).toContain("Reconnect this PR's workspace");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(access.act).not.toHaveBeenCalled();
    expect(source.conversation).toHaveBeenCalledTimes(2);
  });

  it("polls only while the tab and document are visible", async () => {
    vi.useFakeTimers();
    const rendered = render(view(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(access.read).not.toHaveBeenCalled();
    rendered.rerender(view());
    await act(async () => {});
    expect(access.read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(access.read).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(access.read).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => {});
    expect(access.read).toHaveBeenCalledTimes(3);
    rendered.rerender(view(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(access.read).toHaveBeenCalledTimes(3);
  });

  it.each(["MERGED", "CLOSED"] as const)("reads a %s PR once, including after hiding, but allows explicit refresh and reopening", async (state) => {
    vi.useFakeTimers();
    data.state = state;
    const terminalRow: SessionPr = { ...row, pr: { ...row.pr!, state } };
    const renderPr = (active: boolean, refresh = 0, selected = terminalRow) => <PrConversation source={source} row={selected} active={active} refresh={refresh} onEdited={onEdited} />;
    const rendered = render(renderPr(true));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(access.read).toHaveBeenCalledTimes(1);
    rendered.rerender(renderPr(false));
    rendered.rerender(renderPr(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(access.read).toHaveBeenCalledTimes(1);
    rendered.rerender(renderPr(true, 1));
    await act(async () => {});
    expect(access.read).toHaveBeenCalledTimes(2);
    data.state = "OPEN";
    rendered.rerender(renderPr(true, 1, row));
    await act(async () => {});
    expect(access.read).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(access.read).toHaveBeenCalledTimes(4);
  });

  it("ignores a load superseded by a mutation and an action completing after unmount", async () => {
    let finishRead!: (value: Conversation) => void;
    vi.mocked(access.read).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    const rendered = render(view());
    rendered.rerender(view(true, "second"));
    await screen.findByText(/2 unresolved/);
    await act(async () => finishRead({ ...initial(), body: "Stale old PR body" }));
    expect(screen.queryByText("Stale old PR body")).toBeNull();
    let finishAction!: () => void;
    vi.mocked(access.act).mockImplementationOnce(() => new Promise((resolve) => { finishAction = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm approval" }));
    rendered.unmount();
    const reads = vi.mocked(access.read).mock.calls.length;
    await act(async () => finishAction());
    expect(access.read).toHaveBeenCalledTimes(reads);
  });

  it("ignores stale user searches", async () => {
    let finish!: (value: string[]) => void;
    vi.mocked(access.search).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    fireEvent.change(screen.getByLabelText("Search reviewers"), { target: { value: "alice" } });
    await waitFor(() => expect(access.search).toHaveBeenCalledWith("alice"));
    fireEvent.change(screen.getByLabelText("Search reviewers"), { target: { value: "ben" } });
    await screen.findByRole("button", { name: "Request ben" });
    await act(async () => finish(["alice"]));
    expect(within(screen.getByRole("list", { name: "Reviewer search results" })).queryByText("alice")).toBeNull();
  });

  it("D6: keeps PR Approve explicitly disabled on cloud PRs even when writable and viewer is not the author", async () => {
    source = { ...source, cloud: true, canWrite: true };
    render(view());
    await screen.findByText(/2 unresolved/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });
});
