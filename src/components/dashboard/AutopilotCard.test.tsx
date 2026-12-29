import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import { pipelineSummary } from "@/lib/issuePipeline";
import noteCases from "../../../packages/portable/src/pipelineStopNoteCases.json";
import { AgentCard, CloudAgentCard, MachineAgentCard } from "./AgentCard";
import { askingFor } from "./AutopilotCard";

const openUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: openUrl }));
afterEach(() => { cleanup(); openUrl.mockClear(); });

const at = "2026-12-01T10:00:00.000Z";
const C1 = "1".repeat(40);
const session: SessionEntry = {
  id: "author", projectPath: "/repos/orchard-api", cwd: "/repos/orchard-api", worktreeRemoved: false, title: "Add the workspace roles table", branch: "workspace-roles",
  created: at, modified: at, archived: false, pinned: false, activeTab: "t1",
  tabs: [{ id: "t1", harness: "claude", model: "", permissionMode: "auto", status: "completed", created: at, modified: at }],
};
const run = (patch: Partial<IssuePipeline> = {}): IssuePipeline => ({
  id: "p1", projectPath: "/repos/orchard-api", issue: { provider: "github", id: "389", identifier: "#389", title: "Workspace roles", url: "https://github.com/orchard/api/issues/389" },
  branch: "workspace-roles", author: { sessionId: "author", tabId: "t1" }, autoMerge: false, stopped: false, stage: "merge", state: "readyToMerge", reason: { kind: "protectedCategory" },
  note: "Reviewed, checks passed. A person merges this one: it changes database migrations (db/7.sql).", pr: { number: 433, url: "https://github.com/orchard/api/pull/433", base: "main" },
  round: 1, maxRounds: 3, securityAreas: [], events: [], created: at, modified: at,
  checks: { commit: C1, checks: [{ name: "build", state: "success" }, { name: "test", state: "success" }] as never, required: ["build", "test"], limitMinutes: 60 }, ...patch,
});
const summary = { lastPrompt: "Do the ticket", lastReply: "Done, all green", waitingOn: null } as never;
const rest = { agentName: "Claude Code", focused: false, onFocus: () => {}, onOpen: () => {} };
const local = (pipeline: IssuePipeline | null, patch: Partial<SessionEntry> = {}, said = summary) =>
  render(<AgentCard session={{ ...session, ...patch, pipeline: pipeline && pipelineSummary(pipeline) }} summary={said} column="needs" {...rest} />);
const note = () => screen.getByTestId("pipeline-note").textContent;
const chip = () => screen.getByTestId("pipeline-chip");

it("shows a run that is ready to merge: chip, pull request, stages, one sentence and the checks", () => {
  const { container } = local(run());
  expect(chip().textContent).toBe("Ready to merge");
  expect(note()).toBe("A person merges this one: it changes database migrations (db/7.sql).");
  expect(screen.getByRole("img", { name: "Stage 5 of 5: Merge" }).querySelectorAll("[data-stage-mark]")).toHaveLength(5);
  expect(screen.getByTestId("pipeline-checks").textContent).toBe("2 of 2 passed");
  expect(container.textContent).toContain("#389");
  // Its last prompt and reply give way to what the run says.
  expect(container.textContent).not.toContain("Do the ticket");
  expect(container.textContent).not.toContain("Done, all green");
  fireEvent.click(screen.getByRole("button", { name: "Open pull request #433" }));
  expect(openUrl).toHaveBeenCalledWith("https://github.com/orchard/api/pull/433");
});

it("shows what stopped a run, and a closed pull request without asking for anything", () => {
  local(run({ state: "needsYou", reason: { kind: "conflicts" }, note: "The pull request conflicts with its base branch.", checks: null }));
  expect([chip().textContent, chip().dataset.tone, note()]).toEqual(["Needs you", "warning", "The pull request conflicts with its base branch."]);
  expect(screen.queryByTestId("pipeline-checks")).toBeNull();
  cleanup();
  local(run({ state: "needsYou", reason: { kind: "pullRequestClosed" }, note: "The pull request was closed without merging.", checks: null }));
  expect([chip().textContent, chip().dataset.tone, note()]).toEqual(["Pull request closed", "faint", "The pull request was closed without merging."]);
});

it("lets an agent's own question speak before the run", () => {
  local(run({ stage: "work", state: "working", pr: null, checks: null, note: "The author session is working on the issue." }),
    { tabs: [{ ...session.tabs[0], status: "waiting" }], rowStatus: { tabs: [{ status: "waiting", activity: "needs_answer" }] } },
    { lastPrompt: "Do the ticket", lastReply: null, waitingOn: "Which failed deliveries should be retried?" } as never);
  expect([chip().textContent, chip().dataset.tone, note()]).toEqual(["Needs answer", "warning", "Which failed deliveries should be retried?"]);
  expect(screen.getByRole("img", { name: "Stage 1 of 5: Work" }).firstElementChild?.getAttribute("data-stage-mark")).toBe("attention");
});

it("says what to do where the agent waits at a question in its terminal, which it cannot name", () => {
  const { checkNote, card } = noteCases.held[0]!;
  const held = run({ state: "needsYou", reason: { kind: "checksFailed", names: ["e2e"] }, note: checkNote });
  const waiting = (activity?: "setting_up" | "needs_answer") => ({ tabs: [{ ...session.tabs[0], status: "waiting" as const }], rowStatus: { tabs: [{ status: "waiting" as const, ...(activity ? { activity } : {}) }] } });
  for (const activity of [undefined, "setting_up"] as const) {
    local(held, waiting(activity), { lastPrompt: "Do the ticket", lastReply: "Pushed the first commit." } as never);
    expect([chip().textContent, note()]).toEqual(["Needs you", card]);
    cleanup();
  }
  // A question it can name is still the one to answer.
  local(held, waiting("needs_answer"), { lastPrompt: "Do the ticket", lastReply: null, waitingOn: "Which fixture is right?" } as never);
  expect([chip().textContent, note()]).toEqual(["Needs answer", "Which fixture is right?"]);
  cleanup();
  // And a run that is not stopped has nothing to add to it.
  local(run({ stage: "work", state: "working", reason: null, note: "The author session is working on the issue.", pr: null, checks: null }), waiting(), { lastPrompt: "Do the ticket", lastReply: "Reading." } as never);
  expect([chip().textContent, note()]).toEqual(["Needs you", "Reading."]);
});

it("asks in the status's words only while a tab waits", () => {
  expect(askingFor({ tabs: [{ status: "completed" }] })).toBeNull();
  expect(askingFor({ tabs: [{ status: "waiting" }] })).toBe("Needs you");
  expect(askingFor({ tabs: [{ status: "waiting" }], rowStatus: { tabs: [{ status: "waiting", activity: "review_plan" }] } })).toBe("Review plan");
});

it("gives an ordinary chat one line: what it said last, without who said it", () => {
  const { container } = local(null, { tabs: [{ ...session.tabs[0], status: "in_progress" }] });
  expect(container.textContent).toContain("Done, all green");
  expect(container.textContent).not.toContain("Do the ticket");
  expect(screen.queryByTestId("pipeline-chip")).toBeNull();
});

it("shows a sleeping cloud workspace's run as it was last read, and says when", () => {
  const readAt = Date.parse("2026-12-01T09:00:00Z");
  const cloud = { kind: "cloud", id: "cloud:o:w:s", key: "cloud:o:w:s", orgId: "o", orgName: "Orchard", workspaceId: "w", workspaceName: "roles-vm", sessionId: "s", projectPath: "cloud:o:p", projectKey: "cloud:o:p", projectName: "orchard-api",
    repository: null, cwd: "w", title: "Retry webhook deliveries", branch: "webhook-retries", modified: at, created: at, archived: false, pinned: false, connected: false, stopped: true, fresh: true, reportedAt: null,
    tabs: [{ tabId: "t", harness: "claude", title: null, status: "idle", requestIds: [], waitingOn: null, from: "cache" }] } as CloudDashboardSession;
  const place = { orgId: "o", workspaceId: "w", projectKey: "cloud:o:p", repository: "orchard/api", readAt };
  const { container } = render(<CloudAgentCard session={{ ...cloud, pipeline: pipelineSummary(run({ cloud: true, place })) }} column="needs" {...rest} />);
  expect(chip().textContent).toBe("Ready to merge");
  expect(container.textContent).toContain("Cloud, asleep");
  expect(container.textContent).toContain("#389");
  expect(screen.getByTitle(/roles-vm/).title).toContain(`Last read ${new Date(readAt).toLocaleString()}`);
  cleanup();
  const plain = render(<CloudAgentCard session={cloud} column="done" {...rest} />).container;
  expect(plain.textContent).toContain("VM stopped");
  expect(plain.querySelector("[title*=roles-vm]")).toBeTruthy();
});

it("draws a run on a paired machine's card, and leaves the card without one as it was", () => {
  const machine = { kind: "machine", id: "machine:m:P:s", key: "machine:m:P:s", machineId: "m", machineName: "dev-server", projectId: "P", projectPath: "machine:m:P", projectKey: "machine:m:P", projectName: "orchard-web", sessionId: "s",
    cwd: "x", title: "Upgrade the build", branch: "node-24-build", modified: at, created: at, archived: false, pinned: false, connected: true, tabs: [{ tabId: "t", harness: "codex", title: null, status: "idle", pendingApprovals: 0, live: true }] } as unknown as MachineDashboardSession;
  const { container } = render(<MachineAgentCard session={{ ...machine, pipeline: pipelineSummary(run()) }} machine={null} column="needs" {...rest} />);
  expect(chip().textContent).toBe("Ready to merge");
  expect(container.textContent).toContain("dev-server");
  expect(container.textContent).not.toContain("Waiting for your decision");
  cleanup();
  render(<MachineAgentCard session={machine} machine={null} column="done" {...rest} />);
  expect(screen.queryByTestId("pipeline-chip")).toBeNull();
});
