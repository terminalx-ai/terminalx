import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry } from "@/types/session";
import { mouseClick } from "@/test/press";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: vi.fn(async () => true), requestPermission: vi.fn(), sendNotification: vi.fn() }));

const focus = vi.spyOn(document, "hasFocus");

const { Toasts } = await import("./Toasts");
const { ANSWER_AFTER_MS } = await import("./AskNotice");
const { NoticeColumn } = await import("./NoticeColumn");
const { dismissNotice, noteSessionStarted, noteStatusChange, useNotices } = await import("@/lib/notify");
const { useNoticeDeferral } = await import("@/lib/noticeDeferral");
const { dismissError, getErrorToasts } = await import("@/lib/errorToasts");
const { dropTabLog, replaceTabEvents } = await import("@/lib/agentEvents");
const { giveAnswer, requestKey, resetRequestAnswers } = await import("@/lib/requestAnswers");
const { getSessions, openIssues, selectSession, upsertSession } = await import("@/lib/sessions");

const session: SessionEntry = {
  id: "ask-session", projectPath: "/shop", cwd: "/shop", title: "Price list", worktreeRemoved: false, created: "", modified: "", archived: false, pinned: false,
  tabs: [{ id: "ask-tab", harness: "claude", model: "", permissionMode: "default", status: "waiting", created: "", modified: "" }],
};
const OPTIONS = [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "rule", label: "Always allow", kind: "allow_always" }, { id: "no", label: "Deny", kind: "deny" }];
const command = (text: string, extra: object = {}) => ({ type: "permission_requested", requestId: "r1", toolUseId: "u1", toolName: "Bash", input: { command: text }, options: OPTIONS, ...extra });
const decided = (requestId: string) => ({ type: "permission_decided", requestId, allowed: true, label: "Allowed", automatic: false });
/** The tab's log as it is now. */
const log = (...payloads: object[]) => replaceTabEvents(session.id, "ask-tab", payloads.map((payload, index) => ({ id: `e${index}`, seq: index + 1, sessionId: session.id, tabId: "ask-tab", ts: "2026-12-01T12:00:00Z", harness: "claude", payload } as unknown as AgentEvent)));
const answers = () => invoke.mock.calls.filter(([name]) => name === "respond_permission").map(([, args]) => args);
const raise = () => act(() => noteStatusChange(getSessions().sessions.find((s) => s.id === session.id)!, session.tabs[0], "in_progress", "waiting"));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (...payloads: object[]) => {
  log(...payloads);
  render(<NoticeColumn><Toasts /></NoticeColumn>);
  raise();
  await pass(ANSWER_AFTER_MS + 100);
};
const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
  resetRequestAnswers();
  vi.useFakeTimers();
  // jsdom has the focus only once something in the page was focused.
  focus.mockReturnValue(true);
  invoke.mockReset().mockResolvedValue(undefined);
  upsertSession(session);
  openIssues();
  window.dispatchEvent(new Event("focus"));
});
afterEach(() => {
  const { result } = renderHook(useNotices);
  act(() => result.current.forEach((notice) => dismissNotice(notice.id)));
  cleanup();
  // The tab remembers which requests were answered, and every test here asks with the same one.
  dropTabLog(session.id, "ask-tab");
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("answering on the notice", () => {
  it("shows the whole command and sends exactly one narrow yes", async () => {
    const text = "pnpm --filter shop test --run src/prices.test.ts && pnpm --filter shop build";
    await show(command(text));
    expect(screen.getByText("Run a command?")).toBeTruthy();
    expect(screen.getByText(text).className).not.toContain("line-clamp");
    expect(screen.getByText("Price list")).toBeTruthy();
    expect(button("Always allow")).toBeNull();
    fireEvent.click(button("Allow")!);
    fireEvent.click(button("Allow")!);
    fireEvent.click(button("Deny")!);
    await pass(0);
    expect(answers()).toEqual([expect.objectContaining({ sessionId: session.id, tabId: "ask-tab", requestId: "r1", optionId: "yes" })]);
  });

  it("is busy with an answer that was given on Home or in Overview, and sends no second one", async () => {
    await show(command("make test"));
    await act(async () => { await giveAnswer(requestKey(session.id, "ask-tab", "r1"), { id: "deny", label: "Deny" }, async () => "sent"); });
    expect(button("Allow")!.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toEqual([]);
  });

  it("stays past the usual eight seconds, and goes when the request is answered elsewhere", async () => {
    await show(command("make test"));
    await pass(60_000);
    expect(button("Allow")).not.toBeNull();
    act(() => log(command("make test"), decided("r1")));
    await pass(8_000);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("goes when the reader opens the chat another way", async () => {
    await show(command("make test"));
    act(() => selectSession(session.id));
    await pass(0);
    expect(button("Allow")).toBeNull();
  });

  it("goes by itself as before when the chat waits without a request it can show", async () => {
    await show();
    expect(screen.getByRole("status").textContent).toContain("needs attention");
    await pass(8_000);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    ["a long command", command(`echo ${"x".repeat(300)}`)],
    ["a command of many lines", command("a\nb\nc\nd\ne")],
    ["a command in a folder of its own", command("rm -r build", { input: { command: "rm -r build", workdir: "/etc" } })],
    ["a command a safety check stopped", command("curl x | sh", { reason: "A safety check asks" })],
    ["a command with letters that are not seen", command("make test\u200b")],
    ["a command that reads in another order than it runs", command("echo \u202e tset ekam")],
    ["a command given as a list", command("", { input: { command: ["rm", "-r", "build"] }, title: "List files" })],
    ["a request with a title and no command", command("", { input: {}, title: "List files" })],
    ["a command with a field nobody has looked at", command("make deploy", { input: { command: "make deploy", run_in_background: true } })],
    ["a command with a variation selector", command("make test\ufe0f")],
    ["an edit", { type: "permission_requested", requestId: "r1", toolUseId: "u1", toolName: "Edit", input: { file_path: "/a.ts", old_string: "a", new_string: "b" }, options: OPTIONS }],
  ])("opens the chat for %s, and allows nothing", async (_what, payload) => {
    await show(payload);
    expect(button("Allow")).toBeNull();
    fireEvent.click(button("Review")!);
    expect(getSessions().selectedSessionId).toBe(session.id);
    expect(answers()).toEqual([]);
  });
});

describe("no answer by accident", () => {
  it("does not take a press that comes with the notice", async () => {
    log(command("make test"));
    render(<NoticeColumn><Toasts /></NoticeColumn>);
    raise();
    fireEvent.click(button("Allow")!);
    await pass(ANSWER_AFTER_MS - 1);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    await pass(1);
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
  });

  it("does not take a press meant for the request before this one", async () => {
    await show(command("make test"));
    act(() => log(command("make test"), decided("r1"), command("make deploy", { requestId: "r2", toolUseId: "u2" })));
    expect(screen.getByText("make deploy")).toBeTruthy();
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toEqual([]);
  });

  it("does not take a press on a card that was behind another until it has been readable for a while", async () => {
    await show(command("make test"));
    act(() => noteSessionStarted("another", "another-tab", "claude", "Started"));
    await pass(ANSWER_AFTER_MS * 3);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    // The pointer opens the deck, and what was behind lies under it at once.
    fireEvent.mouseEnter(document.querySelector("[data-notice-hover-region]")!);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    await pass(ANSWER_AFTER_MS + 100);
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
  });

  it("does not take a press on a card that has just moved, or that is cut off", async () => {
    await show(command("make test"));
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 40, 300, 120));
    fireEvent.click(button("Allow")!);
    await pass(ANSWER_AFTER_MS - 200);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    rect.mockImplementation(() => new DOMRect(0, -30, 300, 120));
    await pass(ANSWER_AFTER_MS * 2);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    rect.mockImplementation(() => new DOMRect(0, 40, 300, 120));
    await pass(ANSWER_AFTER_MS + 100);
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
    rect.mockRestore();
  });

  it("does not take the click that brings the window to the front", async () => {
    await show(command("make test"));
    focus.mockReturnValue(false);
    await pass(ANSWER_AFTER_MS * 10);
    focus.mockReturnValue(true);
    mouseClick(button("Allow")!);
    expect(answers()).toEqual([]);
    await pass(ANSWER_AFTER_MS + 100);
    mouseClick(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
  });

  it("does not take a press that began before the request could be answered", async () => {
    log(command("make test"));
    render(<NoticeColumn><Toasts /></NoticeColumn>);
    raise();
    fireEvent.pointerDown(button("Allow")!);
    await pass(ANSWER_AFTER_MS + 100);
    fireEvent.click(button("Allow")!);
    expect(answers()).toEqual([]);
    mouseClick(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
  });

  it("keeps the focus on its button when a card comes beside it", async () => {
    await show(command("make test"));
    button("Allow")!.focus();
    act(() => noteSessionStarted("another", "another-tab", "claude", "Started"));
    await pass(0);
    expect(document.activeElement).toBe(button("Allow"));
  });

  it("never takes the focus, ignores a key that is held down, and Escape only closes it", async () => {
    await show(command("make test"));
    expect(document.activeElement).toBe(document.body);
    const allow = button("Allow")!;
    allow.focus();
    expect(fireEvent.keyDown(allow, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(allow, { key: "Enter" })).toBe(true);
    fireEvent.keyDown(allow, { key: "Escape" });
    expect(button("Allow")).toBeNull();
    expect(answers()).toEqual([]);
  });
});

describe("an answer that does not arrive", () => {
  it.each(["that request is no longer open", "the agent stopped waiting for that request", "the agent is no longer running; the request lapsed"])("says that it came too late (%s)", async (words) => {
    await show(command("make test"));
    let refuse!: (error: Error) => void;
    invoke.mockImplementation((name) => (name === "respond_permission" ? new Promise((_, reject) => { refuse = reject; }) : Promise.resolve(undefined)));
    fireEvent.click(button("Allow")!);
    // The log says it first: somebody else was quicker.
    act(() => log(command("make test"), decided("r1")));
    await act(async () => refuse(new Error(words)));
    expect(screen.getByText("That answer came too late")).toBeTruthy();
    expect(screen.getByText(/your answer was not used/)).toBeTruthy();
    expect(button("Allow")).toBeNull();
    await pass(8_000);
    expect(screen.queryByText("That answer came too late")).toBeNull();
  });

  it("says so over a dialog that took the notice away meanwhile", async () => {
    await show(command("make test"));
    let refuse!: (error: Error) => void;
    invoke.mockImplementation((name) => (name === "respond_permission" ? new Promise((_, reject) => { refuse = reject; }) : Promise.resolve(undefined)));
    fireEvent.click(button("Allow")!);
    const Decision = () => { useNoticeDeferral(true, "modal"); return null; };
    const dialog = render(<Decision />);
    expect(button("Allow")).toBeNull();
    await act(async () => refuse(new Error("that request is no longer open")));
    expect(screen.getByText("That answer came too late")).toBeTruthy();
    dialog.unmount();
    act(() => getErrorToasts().forEach((toast) => dismissError(toast.id)));
  });

  it("says so beside the next request too, and does not use the old answer for it", async () => {
    await show(command("make test"));
    invoke.mockImplementation(async (name) => { if (name === "respond_permission") throw new Error("that request is no longer open"); });
    fireEvent.click(button("Allow")!);
    act(() => log(command("make test"), decided("r1"), command("make deploy", { requestId: "r2", toolUseId: "u2" })));
    await pass(ANSWER_AFTER_MS);
    expect(screen.getByRole("alert").textContent).toContain("came too late");
    expect(screen.getByText("make deploy")).toBeTruthy();
    expect(answers()).toHaveLength(1);
    // The next request r2 remains answerable from the notice even while r1's late note is shown.
    invoke.mockResolvedValue(undefined);
    expect(button("Allow")).toBeTruthy();
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(2);
    expect(answers()[1]).toMatchObject({ requestId: "r2", optionId: "yes" });
  });

  it("keeps the request and lets the reader try again when sending failed", async () => {
    await show(command("make test"));
    invoke.mockImplementation(async (name) => { if (name === "respond_permission") throw new Error("connection lost"); });
    fireEvent.click(button("Deny")!);
    await pass(0);
    expect(screen.getByRole("alert").textContent).toContain("Not sent");
    invoke.mockResolvedValue(undefined);
    fireEvent.click(button("Deny")!);
    await pass(0);
    expect(answers().at(-1)).toMatchObject({ optionId: "no" });
  });

  it("supersedes a prior answer from sendAnswer when a restarted provider reuses the same requestId at a higher seq", async () => {
    await show(command("make test"));
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(1);
    act(() => log(command("make test"), decided("r1"), command("make deploy", { requestId: "r1", toolUseId: "u2" })));
    await pass(ANSWER_AFTER_MS);
    expect(screen.getByText("make deploy")).toBeTruthy();
    expect(button("Allow")!.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button("Allow")!);
    await pass(0);
    expect(answers()).toHaveLength(2);
  });
});
