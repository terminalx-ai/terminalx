import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRelease } from "@/lib/agentUpdates";
import type { SessionEntry } from "@/types/session";

const invoke = vi.hoisted(() => vi.fn());
const startAgentSetup = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ sessions: [], harnesses: [] }), useSessionStore: () => ({ harnesses: [] }), refreshHarnesses: vi.fn() }));
vi.mock("@/lib/tabViews", () => ({ startTabAgent: vi.fn() }));
vi.mock("@/lib/agentSetupFlow", async (original) => ({ ...(await original<object>()), startAgentSetup }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/ui/tooltip", () => {
  const Plain = ({ children }: { children: React.ReactNode }) => children;
  return { TooltipProvider: Plain, WithTooltip: Plain };
});

import { AgentUpdateDialogHost, AgentUpdatesButton, AgentUpdatesCard } from "./AgentUpdates";
import { checkAgentUpdates, resetAgentUpdates } from "@/lib/agentUpdates";
import { syncSessionActivity } from "@/lib/idleUpdate";
import { useNoticeDeferral } from "@/lib/noticeDeferral";

const release = (harness: string, name: string, more: Partial<AgentRelease> = {}): AgentRelease => ({
  harness, name, installed: "1.0.0", latest: "1.1.0", behind: true,
  offer: { action: "run", command: `${harness} update`, installedWith: null, inPlace: false }, ...more,
});
const CLAUDE = release("claude", "Claude Code");
const CODEX = release("codex", "Codex");
const GEMINI = release("gemini", "Gemini CLI", { offer: { action: "run", command: "npm install -g @google/gemini-cli@latest", installedWith: "npm", inPlace: true } });
const BREW = release("codex", "Codex", { offer: { action: "terminal", command: "brew upgrade --cask codex", installedWith: "Homebrew", inPlace: false } });

let outcomes: Record<string, object>;
async function show(...releases: AgentRelease[]) {
  invoke.mockImplementation(async (command: string, args: { harness: string }) => {
    if (command === "agent_updates_check") return releases;
    if (command === "agent_update_run") return outcomes[args.harness];
    if (command === "agent_login_tabs") return [{}];
    return null;
  });
  render(<><AgentUpdatesButton /><AgentUpdatesCard /><AgentUpdateDialogHost /></>);
  await act(() => checkAgentUpdates());
}
const card = () => screen.getByRole("status", { name: "Agent updates" });
const row = (harness: string) => card().querySelector<HTMLElement>(`[data-agent-update="${harness}"]`)!;
const press = (within_: HTMLElement, name: string | RegExp) => act(async () => { fireEvent.click(within(within_).getByRole("button", { name })); });

beforeEach(() => {
  localStorage.clear();
  outcomes = {};
  invoke.mockReset();
  startAgentSetup.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  syncSessionActivity([]);
  localStorage.clear();
  resetAgentUpdates();
});

it("lists every agent that is behind, and Later leaves a button that opens the same list", async () => {
  await show(CLAUDE, CODEX, release("opencode", "OpenCode", { behind: false, offer: null }));
  expect(card().textContent).toContain("2 agent updates available");
  expect(row("claude").textContent).toContain("1.0.0 →to 1.1.0");
  expect(row("opencode")).toBeNull();
  expect(screen.queryByTestId("sidebar-agent-updates")).toBeNull();

  await press(card(), "Later");
  expect(screen.queryByTestId("agent-updates-card")).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "2 agent updates" })); });
  const popover = screen.getByRole("dialog", { name: "2 agent updates" });
  expect(within(popover).getByRole("button", { name: "Update Codex" })).toBeTruthy();
  expect(within(popover).getByRole("button", { name: "Update all" })).toBeTruthy();
});

it("keeps off the corner while the reader has a question to answer", async () => {
  function Question() { useNoticeDeferral(true); return null; }
  const question = render(<Question />);
  await show(CLAUDE);
  expect(screen.queryByTestId("agent-updates-card")).toBeNull();
  act(() => question.unmount());
  expect(card().textContent).toContain("Claude Code 1.1.0 is available");
});

it("shows a single agent without a list", async () => {
  await show(CLAUDE);
  expect(card().textContent).toContain("Claude Code 1.1.0 is available");
  expect(card().querySelector("li")).toBeNull();
  expect(within(card()).queryByRole("button", { name: "Update all" })).toBeNull();
});

it("says which agent was not updated and why, and shows what its updater printed", async () => {
  outcomes = { claude: { ok: true, version: "1.1.0", reason: null, output: "" }, codex: { ok: false, version: "1.0.0", reason: "Still on 1.0.0. The disk is full.", output: "npm error ENOSPC" } };
  await show(CLAUDE, CODEX);
  await press(card(), "Update all");
  await vi.waitFor(() => expect(card().textContent).toContain("1 agent updated, 1 wasn’t"));
  expect(row("claude").textContent).toContain("1.1.0");
  expect(within(row("codex")).getByRole("alert").textContent).toBe("Still on 1.0.0. The disk is full.");
  await press(card(), "Show output");
  const output = screen.getByTestId("agent-update-dialog");
  expect(within(output).getByText("npm error ENOSPC")).toBeTruthy();

  // Try again works from here also when the agent has dropped out of the list meanwhile.
  outcomes.codex = { ok: true, version: "1.1.0", reason: null, output: "" };
  const known = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command: string, args: { harness: string }) => command === "agent_updates_check" ? [] : known(command, args));
  await act(() => checkAgentUpdates());
  await press(output, "Try again");
  await vi.waitFor(() => expect(card().textContent).toContain("2 agents updated"));
});

it("is a corner card like the others: no solid button, and Escape in it closes it", async () => {
  await show(CLAUDE, CODEX);
  expect(card().className).toContain("tx-corner-notice");
  for (const button of within(card()).getAllByRole("button")) expect(button.className).not.toContain("tx-control-solid");
  const pageHeard = vi.fn();
  document.addEventListener("keydown", pageHeard);
  act(() => { fireEvent.keyDown(within(card()).getByRole("button", { name: "Later" }), { key: "Escape" }); });
  document.removeEventListener("keydown", pageHeard);
  expect(pageHeard).not.toHaveBeenCalled();
  expect(screen.queryByTestId("agent-updates-card")).toBeNull();
  expect(screen.getByTestId("sidebar-agent-updates")).toBeTruthy();
});

it("counts the open tabs that still run the old version", async () => {
  outcomes = { claude: { ok: true, version: "1.1.0", reason: null, output: "" } };
  await show(CLAUDE);
  await press(card(), "Update");
  await vi.waitFor(() => expect(card().textContent).toContain("Claude Code updated"));
  expect(card().textContent).toContain("1 open tab still runs the old version until you restart it.");
});

it("waits for a working tab where files are replaced, and says so", async () => {
  outcomes = { gemini: { ok: true, version: "1.1.0", reason: null, output: "" } };
  syncSessionActivity([{ id: "s", archived: false, tabs: [{ id: "t", harness: "gemini", status: "in_progress" }] }] as unknown as SessionEntry[]);
  await show(GEMINI, CLAUDE);
  await press(row("gemini"), "Update Gemini CLI");
  expect(row("gemini").textContent).toContain("Starts when 1 tab finishes its turn. This install replaces files the tab is using.");
  expect(invoke.mock.calls.some(([command]) => command === "agent_update_run")).toBe(false);
  await press(row("gemini"), "Update Gemini CLI now");
  await vi.waitFor(() => expect(card().textContent).toContain("Gemini CLI updated"));
});

it("runs a package manager's update in a terminal and leaves it out of Update all", async () => {
  await show(CLAUDE, BREW);
  expect(row("codex").textContent).toContain("Installed with Homebrew, which updates it.brew upgrade --cask codex");
  expect(within(card()).queryByRole("button", { name: "Update all" })).toBeNull();
  await press(row("codex"), "Update Codex in a terminal");
  expect(startAgentSetup).toHaveBeenCalledWith("codex", "update");
  expect(screen.getByTestId("agent-update-dialog")).toBeTruthy();
});
