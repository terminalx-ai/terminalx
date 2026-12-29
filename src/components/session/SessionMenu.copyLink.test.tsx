import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ state: "signed-out" }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), open: vi.fn() }));
vi.mock("@/lib/account", async (original) => ({
  ...(await original<object>()),
  useAccount: () => ({ status: { state: mocks.state, identity: null, expiresAt: null, lastError: null } }),
}));

const { SessionMenu } = await import("./SessionMenu");
const session: SessionEntry = { id: "s1", title: "Add read markers", projectPath: "/w", cwd: "/w", worktreeRemoved: false, created: "", modified: "", archived: false, pinned: false, tabs: [] };

function rows(state: "signed-in" | "signed-out") {
  mocks.state = state;
  render(<TooltipProvider><SessionMenu session={session} branch="main" cloud={false} terminalView={null} onContinue={null} /></TooltipProvider>);
  fireEvent.keyDown(screen.getByTestId("session-menu-trigger"), { key: "Enter" });
  return [...screen.getByTestId("session-menu").querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"));
}
afterEach(cleanup);

it("offers Copy link only with an account to share from; Share, which offers the sign-in, stays", () => {
  expect(rows("signed-in")).toEqual(expect.arrayContaining(["copy-link", "share"]));
  cleanup();
  const signedOut = rows("signed-out");
  expect(signedOut).toContain("share");
  expect(signedOut).not.toContain("copy-link");
});
