import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project, SessionEntry } from "@/types/session";
import { bootSelfUi, operateSelfUi, registerSelfUiFold, type SelfUiRequest } from "./selfUi";
import { pipelineSettings } from "@/lib/pipelineLaunch";
import { useState } from "react";
import { SessionPipelineControls as Controls } from "@/components/session/SessionPipelineControls";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), selected: "s", open: vi.fn(), panel: vi.fn(), listen: vi.fn(), stored: {} as { id?: string; autoPr?: object }, patch: (_: object) => {} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ selectedSessionId: mocks.selected }), openTarget: mocks.open, getSessions: () => ({ sessions: [mocks.stored] }), patchSession: (_: string, patch: object) => mocks.patch(patch) }));
vi.mock("@/lib/panelTab", () => ({ showPanelTab: mocks.panel }));
vi.mock("@/lib/notify", () => ({ notePipelineState: vi.fn() }));
const session = { id: "s", projectPath: "/repo", cwd: "/repo/worktree", tabs: [{ id: "t" }], issue: { id: "871" } } as SessionEntry;
const project = { path: "/repo", issuePipeline: { enabled: true } } as Project;
/** As the Branch tab has it: over the session in the store, where a choice is kept. */
function SessionPipelineControls(props: Parameters<typeof Controls>[0]) {
  const [autoPr, keep] = useState(props.session.autoPr);
  mocks.stored = { id: props.session.id, autoPr };
  mocks.patch = (patch) => { if ("autoPr" in patch) keep(patch.autoPr as typeof autoPr); };
  return <Controls {...props} session={{ ...props.session, autoPr }} />;
}
/** One whose switches start off. */
const offProject = { path: "/repo", issuePipeline: { enabled: true, autoMerge: false, resolveConflicts: false } } as Project;
function request(action: SelfUiRequest["action"]): SelfUiRequest {
  return { id: "native-request", sessionId: "s", tabId: "t", action, actions: ["toggle-merge", "toggle-conflicts", "start-autopilot", "adopt-pr", "open-autopilot"], expiresAt: Date.now() + 60_000 };
}
beforeEach(() => {
  mocks.selected = "s";
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(null);
  mocks.listen.mockReset();
  mocks.listen.mockResolvedValue(() => {});
  mocks.open.mockReset();
  mocks.panel.mockReset();
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 50 }] as unknown as DOMRectList);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("inspects and operates only approved controls and verifies the new switch value", async () => {
  render(<><aside>Unrelated session: PRIVATE TOKEN</aside><SessionPipelineControls session={session} project={project} tabId="t" /></>);
  const before = await operateSelfUi(request("snapshot"));
  expect(before.controls.find((control) => control.id === "toggle-merge")?.checked).toBe(true);
  let result;
  await act(async () => { result = await operateSelfUi(request("toggle-merge")); });
  expect(result).toMatchObject({ sessionId: "s", tabId: "t", controls: expect.arrayContaining([{ id: "toggle-merge", enabled: true, checked: false }]) });
  expect(screen.getByRole("switch", { name: "Merge when green" }).getAttribute("aria-checked")).toBe("false");
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(mocks.invoke).toHaveBeenCalledWith("self_ui_validate", { id: "native-request" });
});
it("rejects another session, tab, hidden panel, modal, expiry and revoked native request", async () => {
  const view = render(<SessionPipelineControls session={session} project={project} tabId="t" />);
  mocks.selected = "private";
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("not visible");
  mocks.selected = "s";
  await expect(operateSelfUi({ ...request("toggle-merge"), tabId: "other" })).rejects.toThrow("not visible");
  view.container.setAttribute("inert", "");
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("not visible");
  view.container.removeAttribute("inert");
  const dialog = document.createElement("div"); dialog.setAttribute("role", "alertdialog"); document.body.append(dialog);
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("dialog");
  dialog.remove();
  await expect(operateSelfUi({ ...request("toggle-merge"), expiresAt: Date.now() - 1 })).rejects.toThrow("expired");
  await expect(operateSelfUi({ ...request("toggle-merge"), actions: ["start-autopilot"] })).rejects.toThrow("not authorized");
  mocks.invoke.mockRejectedValueOnce(new Error("revoked"));
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("revoked");
  expect(screen.getByRole("switch", { name: "Merge when green" }).getAttribute("aria-checked")).toBe("true");
});
it("opens the authorized session's Branch and Autopilot fold", async () => {
  render(<SessionPipelineControls session={session} project={project} tabId="t" />);
  const open = vi.fn();
  const stop = registerSelfUiFold("s", open);
  const result = await operateSelfUi(request("open-autopilot"));
  expect(mocks.open).toHaveBeenCalledWith({ sessionId: "s", tabId: "t" });
  expect(mocks.panel).toHaveBeenCalledWith("branch");
  expect(open).toHaveBeenCalledOnce();
  expect(result.sessionId).toBe("s");
  stop();
});
it("activates through the native agent path instead of a person handler", async () => {
  mocks.invoke.mockImplementation(async (command) => command === "self_ui_start" ? {
    pipeline: { id: "adopted", author: { sessionId: "s", tabId: "t" }, state: "waiting" }, authorBrief: "brief",
  } : null);
  render(<SessionPipelineControls session={session} project={project} tabId="t" />);
  let result;
  await act(async () => { result = await operateSelfUi(request("adopt-pr")); });
  expect(result).toMatchObject({ pipelineId: "adopted" });
  expect(mocks.invoke).toHaveBeenCalledWith("self_ui_start", { id: "native-request", autoMerge: true, resolveConflicts: true });
  expect(mocks.invoke.mock.calls.some(([name]) => name === "issue_pipeline_start" || name === "issue_pipeline_attach")).toBe(false);
});
it("cannot toggle a person-only merge setting", async () => {
  render(<SessionPipelineControls session={session} project={{ ...project, issuePipeline: { ...pipelineSettings(project), requirePerson: true } }} tabId="t" />);
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("unavailable");
});

const mergeSwitch = () => screen.getByRole("switch", { name: "Merge when green" });
/** A session that starts with automatic merge off, as one not started from an issue does. */
const plain = { ...session, issue: undefined } as SessionEntry;

it("does not let an agent turn automatic merge on, and says who can", async () => {
  render(<SessionPipelineControls session={plain} project={offProject} tabId="t" />);
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("Only a person can turn on automatic merge: in the project's Autopilot settings, or on the issue page in TerminalX.");
  expect(mergeSwitch().getAttribute("aria-checked")).toBe("false");
  // What an agent turned off is not its to turn on again.
  fireEvent.click(mergeSwitch());
  await act(async () => { await operateSelfUi(request("toggle-merge")); });
  await expect(operateSelfUi(request("toggle-merge"))).rejects.toThrow("Only a person");
  expect(mergeSwitch().getAttribute("aria-checked")).toBe("false");
});
it.each([["the project's default", session, project, false], ["a person", plain, offProject, true]] as const)("leaves automatic merge on where %s turned it on, whatever else the agent does", async (_, opened, of, press) => {
  render(<SessionPipelineControls session={opened} project={of} tabId="t" />);
  if (press) fireEvent.click(mergeSwitch());
  await act(async () => { await operateSelfUi(request("toggle-conflicts")); });
  expect(mergeSwitch().getAttribute("aria-checked")).toBe("true");
});
it("starts an agent's run without merge where the switch is only on by default, and with it where a project or a person chose it", async () => {
  const started = async (opened: typeof plain, of: Project) => {
    mocks.invoke.mockImplementation(async (command: string) => command === "self_ui_start" ? { pipeline: { id: "p", author: { sessionId: "other", tabId: "t" } }, authorBrief: "" } : null);
    const view = render(<SessionPipelineControls session={opened} project={of} tabId="t" />);
    expect(mergeSwitch().getAttribute("aria-checked")).toBe("true");
    await act(async () => { await operateSelfUi(request("start-autopilot")); });
    view.unmount();
    return mocks.invoke.mock.calls.filter(([command]) => command === "self_ui_start").at(-1)![1].autoMerge;
  };
  expect(await started(plain, project)).toBe(false);
  expect(await started(session, project)).toBe(true);
  expect(await started(plain, { path: "/repo", issuePipeline: { enabled: true, autoMerge: true } } as Project)).toBe(true);
  expect(await started({ ...plain, autoPr: { autoMerge: true } }, project)).toBe(true);
  // What the agent switched itself is not a person's choice of merging.
  expect(await started({ ...plain, autoPr: { resolveConflicts: false } }, project)).toBe(false);
});
it("tells the native side which refusal it was, and nothing of any other failure", async () => {
  render(<SessionPipelineControls session={plain} project={offProject} tabId="t" />);
  await bootSelfUi();
  const heard = mocks.listen.mock.calls.find(([name]) => name === "self-ui-request")![1] as (event: { payload: { id: string } }) => Promise<void>;
  mocks.invoke.mockImplementation(async (command: string) => command === "self_ui_claim" ? request("toggle-merge") : null);
  await heard({ payload: { id: "native-request" } });
  expect(mocks.invoke).toHaveBeenLastCalledWith("self_ui_reply", { id: "native-request", snapshot: null, error: "personTurnsOnMerge" });
  mocks.selected = "private";
  await heard({ payload: { id: "native-request" } });
  expect(mocks.invoke).toHaveBeenLastCalledWith("self_ui_reply", { id: "native-request", snapshot: null, error: "unavailable" });
});
