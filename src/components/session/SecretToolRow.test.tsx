import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteResolvedSecret, noteSecretApproved, resetSecretApprovalsForTests } from "@/lib/secretApprovals";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { SecretToolRow } from "./SecretToolRow";

const request = { requestId: "sec-1", opUri: "op://Shop/Orders/key", envVar: "ORDERS_KEY", command: "pnpm deploy", reason: "Deploy" };
const handle = (expiresAtMs: number) => ({ handleId: "h-1", requestId: "sec-1", envVar: "ORDERS_KEY", opUri: request.opUri, provider: "1password-cli", expiresAtMs, injectedIntoChildEnv: false });
const row = () => render(<SecretToolRow callId="call-1" request={request} state="approved" />);
const approve = (expiresAtMs = Date.now() + 300_000) => act(() => {
  noteResolvedSecret(handle(expiresAtMs), { requestId: "ask-1", toolUseId: "call-1" });
  noteSecretApproved("h-1", "s", "t");
});

beforeEach(() => { resetSecretApprovalsForTests(); invoke.mockReset().mockResolvedValue(true); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("says when the agent gets an approved secret, and starts it again with the restart that keeps the approval", async () => {
  row();
  expect(screen.queryByTestId("secret-approval-note")).toBeNull();
  approve();
  const note = screen.getByTestId("secret-approval-note");
  expect(note.textContent).toContain("Start the agent again within 5 minutes to give it the secret. Stop gives the approval up.");
  fireEvent.click(screen.getByRole("button", { name: "Start it again" }));
  await waitFor(() => expect(note.textContent).toContain("The agent has started again with the secret."));
  expect(invoke.mock.calls).toEqual([["restart_tab_with_approvals", { sessionId: "s", tabId: "t" }]]);
  expect(screen.queryByRole("button", { name: "Start it again" })).toBeNull();
});

it("says why it did not start again", async () => {
  invoke.mockRejectedValue("This approval is no longer there: it was used, or its 5 minutes are over. The agent can ask again.");
  row();
  approve();
  fireEvent.click(screen.getByRole("button", { name: "Start it again" }));
  expect((await screen.findByRole("alert")).textContent).toContain("no longer there");
});

it("does not say that the agent has the secret where it starts with the next message", async () => {
  invoke.mockResolvedValue(false);
  row();
  approve();
  fireEvent.click(screen.getByRole("button", { name: "Start it again" }));
  const note = screen.getByTestId("secret-approval-note");
  await waitFor(() => expect(note.textContent).toMatch(/^The agent gets the secret with your next message, until .*\d/));
  expect(screen.queryByRole("button", { name: "Start it again" })).toBeNull();
});

it("settles every approval of the chat with one start, and no other chat's", async () => {
  row();
  render(<SecretToolRow callId="call-2" request={{ ...request, requestId: "sec-2" }} state="approved" />);
  render(<SecretToolRow callId="call-3" request={{ ...request, requestId: "sec-3" }} state="approved" />);
  approve();
  act(() => {
    for (const [id, tab] of [["2", "t"], ["3", "another"]]) {
      noteResolvedSecret({ ...handle(Date.now() + 300_000), handleId: `h-${id}` }, { requestId: `ask-${id}`, toolUseId: `call-${id}` });
      noteSecretApproved(`h-${id}`, "s", tab!);
    }
  });
  expect(screen.getAllByRole("button", { name: "Start it again" })).toHaveLength(3);
  fireEvent.click(screen.getAllByRole("button", { name: "Start it again" })[0]!);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Start it again" })).toHaveLength(1));
  expect(screen.getAllByTestId("secret-approval-note").map((note) => note.textContent!.startsWith("The agent has started again"))).toEqual([true, true, false]);
});

it("offers nothing once the approval is over", () => {
  vi.useFakeTimers();
  row();
  approve(Date.now() + 1_000);
  expect(screen.getByRole("button", { name: "Start it again" })).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(screen.getByTestId("secret-approval-note").textContent).toContain("The 5 minutes of this approval are over.");
  expect(screen.queryByRole("button", { name: "Start it again" })).toBeNull();
});
