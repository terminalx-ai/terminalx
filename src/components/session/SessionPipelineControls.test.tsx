import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project, SessionEntry } from "@/types/session";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ notePipelineState: vi.fn() }));
const { SessionPipelineControls: Controls } = await import("./SessionPipelineControls");
const { getSessions, upsertSession, useSessionStore } = await import("@/lib/sessions");
/** As the Branch tab has it: over the session in the store, where a choice is kept. */
function SessionPipelineControls(props: Parameters<typeof Controls>[0]) {
  if (!getSessions().sessions.some((entry) => entry.id === props.session.id)) upsertSession(props.session);
  const stored = useSessionStore().sessions.find((entry) => entry.id === props.session.id);
  return <Controls {...props} session={{ ...props.session, autoPr: stored?.autoPr }} />;
}

// A project that chose nothing for the launch switches.
const project = { path: "/repo", name: "Raccoon", kind: "git", issuePipeline: { enabled: true } } as Project;
const issue = { provider: "linear", id: "lin-700", identifier: "ENG-700", title: "Merge issue sessions when green", url: "https://example.test/linear/ENG-700" };
beforeEach(() => { const kept = getSessions().sessions.find((entry) => entry.id === "session-1"); if (kept) upsertSession({ ...kept, autoPr: undefined }); });
const session = (patch: Partial<SessionEntry>) => ({ id: "session-1", projectPath: "/repo", cwd: "/repo/.raccoon/worktrees/eng-700", title: "Work", tabs: [{ id: "tab-1" }], ...patch }) as SessionEntry;
const switches = () => ["Resolve conflicts automatically", "Merge when green"].map((name) => screen.getByRole("switch", { name }).getAttribute("aria-checked"));

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "issue_pipeline_start") return { pipeline: { id: "p1", resolveConflicts: false }, authorBrief: "HANDOFF BRIEF" };
    if (command === "issue_pipeline_set_resolve_conflicts") return { id: "p1", resolveConflicts: args?.value };
    return null;
  });
});
afterEach(cleanup);

const offProject = { ...project, issuePipeline: { ...project.issuePipeline, enabled: true, autoMerge: false, resolveConflicts: false } } as Project;

it("offers automation for an issue's session that has none with both switches on, as an issue's start has them (#700)", async () => {
  render(<SessionPipelineControls session={session({ issue })} project={project} tabId="tab-1" />);
  expect(switches()).toEqual(["true", "true"]);
  fireEvent.click(screen.getByRole("button", { name: "Turn on autopilot" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_start", { sessionId: "session-1", tabId: "tab-1", autoMerge: true, resolveConflicts: true }));
});

it("offers it for any other session with both on too, and off where the project turned them off", () => {
  const { unmount } = render(<SessionPipelineControls session={session({})} project={project} tabId="tab-1" />);
  expect(switches()).toEqual(["true", "true"]);
  unmount();
  render(<SessionPipelineControls session={session({})} project={offProject} tabId="tab-1" />);
  expect(switches()).toEqual(["false", "false"]);
  expect(screen.getByRole("button", { name: "Turn on autopilot" }).hasAttribute("disabled")).toBe(true);
});

it("in the Branch tab's plain form, offers nothing to press until a switch is on", () => {
  render(<SessionPipelineControls session={session({})} project={offProject} tabId="tab-1" plain />);
  expect(screen.queryByRole("button", { name: "Turn on autopilot" })).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "Merge when green" }));
  expect(screen.getByRole("button", { name: "Turn on autopilot" })).toBeTruthy();
  // Kept with the session: the chat box and the next message follow it.
  expect(invoke).toHaveBeenCalledWith("set_session_auto_pr", { sessionId: "session-1", choice: { on: true, autoMerge: true, resolveConflicts: false } });
});

it("says why autopilot could not be turned on, and sends the agent nothing", async () => {
  invoke.mockImplementation(async (command: string) => { if (command === "issue_pipeline_start") throw new Error("This session runs on develop itself."); return null; });
  render(<SessionPipelineControls session={session({})} project={project} tabId="tab-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Turn on autopilot" }));
  expect((await screen.findByRole("alert")).textContent).toContain("runs on develop itself");
  // Asked for, so not on standby.
  expect(invoke.mock.calls.find(([command]) => command === "issue_pipeline_start")![1]).not.toHaveProperty("standby");
  expect(invoke.mock.calls.some(([command]) => command === "send_message")).toBe(false);
});

const trialProject = { ...project, issuePipeline: { enabled: true, trial: true, autoMerge: false, resolveConflicts: false } } as Project;

it("starts an issue's session in Trial in a project that is in it, though both other switches are off", async () => {
  render(<SessionPipelineControls session={session({ issue })} project={trialProject} tabId="tab-1" />);
  expect(screen.queryByRole("switch", { name: "Merge when green" })).toBeNull();
  expect(screen.getByRole("switch", { name: "Start in Trial" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/This project is in Trial/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Turn on autopilot" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_start", { sessionId: "session-1", tabId: "tab-1", autoMerge: false, trial: true, resolveConflicts: false }));
});

it("starts nothing once Trial is switched off for the session", () => {
  render(<SessionPipelineControls session={session({ issue })} project={trialProject} tabId="tab-1" />);
  fireEvent.click(screen.getByRole("switch", { name: "Start in Trial" }));
  expect(screen.getByRole("button", { name: "Turn on autopilot" }).hasAttribute("disabled")).toBe(true);
});

it("fixes failed checks for a new run where the project does, only beside a switch that starts one", async () => {
  invoke.mockImplementation(async (command: string) => command === "issue_pipeline_start" ? { pipeline: { id: "p1", fixChecks: true }, authorBrief: "HANDOFF BRIEF" } : { id: "p1" });
  const fixing = { ...project, issuePipeline: { enabled: true, fixChecks: { enabled: true, maxRounds: 3, rerunFirst: true } } } as Project;
  render(<SessionPipelineControls session={session({ issue })} project={fixing} tabId="tab-1" />);
  const fix = screen.getByRole("switch", { name: "Fix failed checks" }) as HTMLButtonElement;
  expect([fix.getAttribute("aria-checked"), fix.disabled]).toEqual(["true", false]);
  // Off for this run alone: the engine started it as the project says, so it is told.
  fireEvent.click(fix);
  fireEvent.click(screen.getByRole("button", { name: "Turn on autopilot" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_set_fix_checks", { id: "p1", value: false }));
  // It starts no run by itself.
  for (const name of ["Resolve conflicts automatically", "Merge when green"]) fireEvent.click(screen.getByRole("switch", { name }));
  await waitFor(() => expect(fix.disabled).toBe(true));
  expect(fix.closest("label")!.title).toBe("Turn on another Autopilot switch first. This one does not start a run.");
  expect((screen.getByRole("button", { name: "Turn on autopilot" }) as HTMLButtonElement).disabled).toBe(true);
});

it("neither offers nor sends the fixing of failed checks where the project's settings do not have it", async () => {
  render(<SessionPipelineControls session={session({ issue })} project={project} tabId="tab-1" />);
  expect(screen.queryByRole("switch", { name: "Fix failed checks" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Turn on autopilot" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_set_resolve_conflicts", { id: "p1", value: true }));
  expect(invoke.mock.calls.some(([command]) => command === "issue_pipeline_set_fix_checks")).toBe(false);
  // Nor what a launch carries on from elsewhere.
  const { usePipelineLaunch } = await import("@/lib/pipelineLaunch");
  const { pipelineSettings } = await import("@/lib/issuePipeline");
  const carried = { autoMerge: true, resolveConflicts: true, fixChecks: true };
  const value = (stored: Project) => renderHook(() => usePipelineLaunch("/repo", pipelineSettings(stored), undefined, undefined, carried)).result.current.value;
  expect(value(project)).toEqual({ autoMerge: true, resolveConflicts: true });
  expect(value({ ...project, issuePipeline: { enabled: true, fixChecks: { enabled: false, maxRounds: 3, rerunFirst: true } } } as Project)).toEqual(carried);
});
