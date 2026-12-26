import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceSetup } from "@/lib/workspaceSetup";

const state = vi.hoisted(() => ({ run: undefined as WorkspaceSetup | undefined, rerun: vi.fn() }));
vi.mock("@/lib/workspaceSetup", () => ({ useWorkspaceSetup: () => state.run, rerunSetup: state.rerun }));

import { OutsideCodeNotice, setupWaitsText } from "@/components/session/OutsideCodeNotice";

const run = (patch: Partial<WorkspaceSetup> = {}): WorkspaceSetup => ({
  sessionId: "s", paneId: "p", command: "npm install", status: "stopped", exitCode: null, error: null, hasPane: false,
  waits: { from: "sam/app", files: [".env", ".env.local"], moreFiles: 0, actions: ["Dev server"] }, ...patch,
});
beforeEach(() => { state.run = run(); state.rerun.mockReset().mockResolvedValue(undefined); });

it("says before the press what the setup does", () => {
  expect(setupWaitsText(run())).toBe("Run setup turns the project's Git hooks and its Claude and Codex settings on here, copies .env, .env.local into this workspace, runs `npm install` and starts Dev server.");
  expect(setupWaitsText(run({ command: "", waits: { from: "sam/app", files: [], moreFiles: 0, actions: [] } }))).toBe("Run setup turns the project's Git hooks and its Claude and Codex settings on here.");
  expect(setupWaitsText(run({ waits: { from: "sam/app", files: ["a"], moreFiles: 3, actions: [] } }))).toContain("copies a and 3 more into this workspace");
});

it("runs the setup on the press and shows why it could not", async () => {
  state.rerun.mockRejectedValueOnce(new Error("Setup is already queued or running"));
  render(<OutsideCodeNotice session={{ id: "s", outsideCode: "sam/app", outsideCodeHeld: true }} />);
  expect(screen.getByRole("note").textContent).toContain("This is code from sam/app.");
  fireEvent.click(screen.getByRole("button", { name: "Run setup" }));
  expect(state.rerun).toHaveBeenCalledWith("s");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("already queued"));
});

it("is not there for the project's own code, nor once the setup ran", () => {
  const { container, rerender } = render(<OutsideCodeNotice session={{ id: "s" }} />);
  expect(container.textContent).toBe("");
  rerender(<OutsideCodeNotice session={{ id: "s", outsideCode: "sam/app" }} />);
  expect(container.textContent).toBe("");
});
