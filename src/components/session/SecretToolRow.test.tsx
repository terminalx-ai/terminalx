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

beforeEach(() => { resetSecretApprovalsForTests(); invoke.mockReset().mockResolvedValue(null); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("says when the agent gets an approved secret, and starts it again with the restart that keeps the approval", async () => {
  row();
  expect(screen.queryByTestId("secret-approval-note")).toBeNull();
  approve();
  const note = screen.getByTestId("secret-approval-note");
  expect(note.textContent).toContain("The agent gets it the next time it starts, within 5 minutes.");
  fireEvent.click(screen.getByRole("button", { name: "Start it again" }));
  await waitFor(() => expect(note.textContent).toContain("The agent starts again and gets the secret."));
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

it("offers nothing once the approval is over", () => {
  vi.useFakeTimers();
  row();
  approve(Date.now() + 1_000);
  expect(screen.getByRole("button", { name: "Start it again" })).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(screen.getByTestId("secret-approval-note").textContent).toContain("The 5 minutes of this approval are over.");
  expect(screen.queryByRole("button", { name: "Start it again" })).toBeNull();
});
