import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { closeRenameSession, closeLinkIssue } from "@/lib/dialogs";
import type { SessionEntry } from "@/types/session";
import { SessionDialogs } from "./SessionDialogs";
import { SessionMenu } from "./SessionMenu";

// A session that is kept elsewhere: in a cloud workspace or on a paired machine. Its menu offers the same in both, but for what a machine cannot have.
const mocks = vi.hoisted(() => ({ update: vi.fn(async () => undefined), link: vi.fn(async () => undefined), archive: vi.fn(async () => undefined), archiveCloud: vi.fn(async () => undefined), message: vi.fn(async () => undefined), issues: vi.fn(async () => [] as unknown[]) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: mocks.message, open: vi.fn() }));
vi.mock("@/lib/machineCatalog", async (original) => ({
  ...(await original<object>()),
  updateMachineSession: mocks.update,
  linkMachineSessionIssue: mocks.link,
  findMachineSession: (key: string) => (key === "machine:m-mini:p:s" ? { key, title: "Add read markers" } : null),
}));
vi.mock("@/lib/machineSessionActions", () => ({ setMachineSessionArchived: mocks.archive }));
vi.mock("@/lib/cloudSessions", async (original) => ({ ...(await original<object>()), archiveCloudSessionByKey: mocks.archiveCloud }));
vi.mock("@/lib/api", async (original) => {
  const real = await original<typeof import("@/lib/api")>();
  return { ...real, issues: { ...real.issues, list: mocks.issues } };
});

const MACHINE = "machine:m-mini:p:s";
const CLOUD = "cloud:org:w:s";
const ISSUE = { provider: "linear" as const, id: "i7", identifier: "ENG-7", title: "Fix the date", url: "https://linear.app/acme/issue/ENG-7" };
const session = (id: string, change: Partial<SessionEntry> = {}): SessionEntry => ({ id, title: "Add read markers", projectPath: id.replace(/:s$/, ""), cwd: "/w", worktreeRemoved: false, created: "", modified: "", archived: false, pinned: false, tabs: [], ...change });
const client = { hasCapability: vi.fn((capability: string) => capability === "session/7"), unlinkSessionIssue: vi.fn(async () => undefined) };
const model = (id: string, change: object = {}) => ({
  client, manage: true, orgId: id === CLOUD ? "org" : "", workspaceId: "w", workspaceName: "w", projectName: "api", backend: { readOnlyReason: null, logSessionId: "s" },
  machine: id === MACHINE ? { machineId: "m-mini", name: "Mac mini", record: pairedMachine({ machineId: "m-mini", name: "Mac mini", version: "0.2.80" }) } : undefined, ...change,
}) as unknown as CloudSessionModel;
function show(id: string, change: object = {}, entry: Partial<SessionEntry> = {}) {
  render(<TooltipProvider><SessionMenu session={session(id, entry)} branch="main" cloud cloudModel={model(id, change)} terminalView={null} onContinue={null} /><SessionDialogs /></TooltipProvider>);
  fireEvent.keyDown(screen.getByTestId("session-menu-trigger"), { key: "Enter" });
}
const names = () => [...screen.getByTestId("session-menu").querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"));
const choose = (name: string | RegExp) => fireEvent.click(screen.getByRole("menuitem", { name }));

beforeEach(() => {
  vi.clearAllMocks();
  client.hasCapability.mockImplementation((capability) => capability === "session/7");
  closeRenameSession();
  closeLinkIssue();
});
afterEach(cleanup);

describe("the menu of a session kept elsewhere", () => {
  it("offers on a machine what it offers in the cloud, but for sharing, which is an organization's", () => {
    show(CLOUD);
    const cloud = names();
    cleanup();
    show(MACHINE);
    expect(cloud).toEqual(["rename-session", "link-issue", "share", "branch", "archive"]);
    expect(names()).toEqual(cloud.filter((row) => row !== "share"));
  });

  it("renames a machine's session on the machine", async () => {
    show(MACHINE);
    choose("Rename session…");
    const input = await screen.findByRole("textbox", { name: "Session title" });
    expect((input as HTMLInputElement).value).toBe("Add read markers");
    fireEvent.change(input, { target: { value: "Read markers" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(MACHINE, { title: "Read markers" }));
  });

  it("links an issue to a machine's session, and takes the link away", async () => {
    mocks.issues.mockResolvedValue([{ ...ISSUE, state: "open", labels: [], assignees: [], updatedAt: "" }]);
    show(MACHINE);
    choose(/^Link issue/);
    fireEvent.click(await screen.findByRole("button", { name: /Fix the date/ }));
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(MACHINE, ISSUE));
    cleanup();
    show(MACHINE, {}, { issue: ISSUE });
    choose("Unlink ENG-7");
    expect(mocks.link).toHaveBeenLastCalledWith(MACHINE, null);
    expect(client.unlinkSessionIssue).not.toHaveBeenCalled();
  });

  it("archives each where it is kept, and says so when that fails", async () => {
    mocks.archive.mockRejectedValueOnce(new Error("The machine is not connected"));
    show(MACHINE);
    choose(/^Archive session/);
    expect(mocks.archive).toHaveBeenCalledWith(MACHINE, true);
    await waitFor(() => expect(mocks.message).toHaveBeenCalledWith("The machine is not connected", { title: "Could not archive the session", kind: "error" }));
    cleanup();
    show(CLOUD);
    choose(/^Archive session/);
    expect(mocks.archiveCloud).toHaveBeenCalledWith(CLOUD);
  });

  it("says that a machine's older TerminalX cannot link issues, instead of leaving the entry out", () => {
    client.hasCapability.mockReturnValue(false);
    show(MACHINE);
    const entry = screen.getByRole("menuitem", { name: /^Link issue/ });
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    expect(entry.textContent).toContain("Mac mini runs TerminalX 0.2.80. Update it to link issues from here.");
  });

  it("offers no change to somebody who may only take part, or while the machine is away", () => {
    show(MACHINE, { manage: false, backend: { readOnlyReason: "Mac mini is not connected.", logSessionId: "s" } });
    expect(names()).toEqual(["branch"]);
  });
});
