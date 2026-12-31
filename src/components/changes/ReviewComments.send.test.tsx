import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GitSource } from "@/lib/gitSource";
import type { ReviewComment } from "@/lib/reviewComments";

const { invoke, send, patchTab, front } = vi.hoisted(() => ({ invoke: vi.fn(), send: vi.fn(), patchTab: vi.fn(), front: { value: "chat" } }));
vi.mock("@/lib/api", () => ({ invoke, agent: { send }, api: { gitIdentity: async () => null }, errorMessage: (error: unknown) => error instanceof Error ? error.message : String(error) }));
vi.mock("@/lib/agentEvents", () => ({ applyEvent: vi.fn(), tabStatusReports: () => 0 }));
vi.mock("@/lib/sessions", () => ({ patchTab, useSessionStore: () => ({ sessions: [{ id: "s1", activeTab: "t1", tabs: [{ id: "t1", front: front.value }] }] }) }));
import { ReviewCommentsProvider } from "./ReviewComments";
import { getDraft, setDraft } from "@/lib/drafts";
import { ANSWER_HINT } from "@/lib/reviewComments";

let comments: ReviewComment[];
const note = (id: string, path: string, text: string): ReviewComment => ({ id, revision: 1, path, side: "after", startLine: 1, endLine: 1, lineText: "code", note: text, sent: false, outdated: false });
const source = (cloud = false) => ({ key: `local:/send-${cloud}`, cloud, canWrite: true, fileContentsAt: vi.fn(async () => ({ before: "", after: "" })) }) as unknown as GitSource;
const show = (cloud = false) => render(<ReviewCommentsProvider source={source(cloud)} tabId="t1"><p>Files</p></ReviewCommentsProvider>);

beforeEach(() => {
  comments = [note("a", "a.ts", "Rename this"), note("b", "b.ts", "Add a test")];
  front.value = "chat";
  setDraft("t1", "");
  patchTab.mockClear();
  send.mockReset().mockResolvedValue({ events: [], queued: false });
  invoke.mockReset().mockImplementation(async (_command, { action }) => {
    if (action.type === "sent") comments = comments.map((c) => action.comments.some((sent: { id: string }) => sent.id === c.id) ? { ...c, sent: true } : c);
    return [...comments];
  });
});
afterEach(cleanup);

it("sends every waiting comment to the agent as one message, then marks them sent", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  await screen.findByText("Sent to the agent.");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("s1", "t1", `a.ts:1 (after) · note a\n> code\n\nRename this\n\nb.ts:1 (after) · note b\n> code\n\nAdd a test\n\n${ANSWER_HINT}`);
  await waitFor(() => expect(screen.getByText("all sent")).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Send all to the agent" })).toBeNull();
});

it("does not tell a chat to answer under the notes when it may not", async () => {
  const stored = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command: string, args: unknown) => (command === "review_answers_allowed" ? false : stored(command, args)));
  show();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("review_answers_allowed", { sessionId: "s1", tabId: "t1" }));
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  await screen.findByText("Sent to the agent.");
  expect(send).toHaveBeenCalledWith("s1", "t1", "a.ts:1 (after)\n> code\n\nRename this\n\nb.ts:1 (after)\n> code\n\nAdd a test");
  const sent = invoke.mock.calls.map(([, args]) => (args as { action?: { type: string } }).action).find((action) => action?.type === "sent");
  expect(sent).not.toHaveProperty("to");
});

it("keeps the comments waiting when the agent could not be reached", async () => {
  send.mockRejectedValue(new Error("The agent is not running"));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  expect((await screen.findByRole("alert")).textContent).toContain("The agent is not running");
  expect(comments.every((comment) => !comment.sent)).toBe(true);
  expect(patchTab).not.toHaveBeenCalled();
});

it("does not offer to send what already waits in the composer", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Add all to chat" }));
  expect(getDraft("t1")).toContain("Rename this");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Send all to the agent" })).toBeNull());
});

it.each([["a cloud VM", true, "chat"], ["a terminal view", false, "terminal"]] as const)("leaves the composer as the way there from %s", async (_name, cloud, view) => {
  front.value = view;
  show(cloud);
  expect(await screen.findByRole("button", { name: "Add all to chat" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send all to the agent" })).toBeNull();
});

it("sends a cloud or machine session's comments through its own agent, and marks them sent", async () => {
  const sendRemote = vi.fn(async (_prompt: string) => ({ queued: true }));
  render(<ReviewCommentsProvider source={source(true)} tabId="t9" sendRemote={sendRemote}><p>Files</p></ReviewCommentsProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  await screen.findByText("Queued. The agent gets them after this turn.");
  expect(sendRemote).toHaveBeenCalledTimes(1);
  expect(sendRemote.mock.calls[0]![0]).toContain("Rename this");
  expect(sendRemote.mock.calls[0]![0]).toContain("Add a test");
  // Never through this computer's agents: the session is not here.
  expect(send).not.toHaveBeenCalled();
  expect(patchTab).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByText("all sent")).toBeTruthy());
});

it("keeps them waiting when that agent could not be reached", async () => {
  render(<ReviewCommentsProvider source={source(true)} tabId="t9" sendRemote={async () => { throw new Error("Can't send until studio is back"); }}><p>Files</p></ReviewCommentsProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  expect((await screen.findByRole("alert")).textContent).toContain("until studio is back");
  expect(comments.every((comment) => !comment.sent)).toBe(true);
});

it("never sends comments twice when they could not be marked as sent", async () => {
  const answer = invoke.getMockImplementation()!;
  let marks = false;
  invoke.mockImplementation(async (command, args) => {
    if (args.action.type === "sent" && !marks) throw new Error("The disk is full");
    return answer(command, args);
  });
  const view = show();
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("The agent has them");
  expect(alert.textContent).toContain("The disk is full");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Send all to the agent" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Add all to chat" })).toBeNull();

  // Nor after the panel was closed and opened again.
  view.unmount();
  show();
  await screen.findByText("all sent");
  expect(screen.queryByRole("button", { name: "Send all to the agent" })).toBeNull();

  marks = true;
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(comments.every((comment) => comment.sent)).toBe(true));
  expect(send).toHaveBeenCalledTimes(1);
});

it("offers a comment again once it was changed after it was sent", async () => {
  const answer = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command, args) => {
    if (args.action.type === "sent") throw new Error("The disk is full");
    return answer(command, args);
  });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  await screen.findByRole("alert");
  comments = [{ ...comments[0]!, revision: 2, note: "Rename this, please" }, comments[1]!];
  fireEvent(window, new Event("focus"));
  fireEvent.click(await screen.findByRole("button", { name: "Send all to the agent" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]![2]).toContain("Rename this, please");
  expect(send.mock.calls[1]![2]).not.toContain("Add a test");
});
