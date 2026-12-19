import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceListItem, CloudWorkspaceStartProgress } from "@/lib/api";
import { cloudStartOperation, cloudStartPhase, cloudStartSteps } from "@/lib/cloudStartProgress";
import { CloudStartProgress } from "./CloudStartProgress";
import { CloudStartLog } from "./CloudStartLog";

afterEach(cleanup);

function workspaceItem(overrides: { workspace?: Record<string, unknown>; latestOperation?: Record<string, unknown> | null } = {}): CloudWorkspaceListItem {
  return {
    workspace: {
      id: "ws-1",
      orgId: "org-1",
      name: "alpha-vm",
      provider: "box",
      state: "suspended",
      accessMode: "private",
      createdAt: 1,
      updatedAt: 2,
      releaseDisposition: null,
      repositories: [],
      ...overrides.workspace,
    },
    latestOperation: overrides.latestOperation === undefined ? null : overrides.latestOperation,
  } as unknown as CloudWorkspaceListItem;
}

describe("CloudStartProgress & cloudStartProgress", () => {
  it("supports wake/resume operations with live phase steps and text-add completed icons", () => {
    const item = workspaceItem({
      workspace: { state: "suspended", runtime: { protocol: "2" } },
      latestOperation: {
        id: "op-resume-1",
        workspaceId: "ws-1",
        type: "lifecycle",
        action: "resume",
        state: "running",
        stage: "connecting-relay",
        cancelable: false,
        createdAt: 1,
        updatedAt: 2,
      },
    });
    expect(cloudStartOperation(item)?.id).toBe("op-resume-1");
    const phase = cloudStartPhase(item);
    expect(phase).toBe("resuming");
    const steps = cloudStartSteps(item, phase!, "Boat");
    expect(steps.map((s) => [s.label, s.state])).toEqual([
      ["Wake the cloud machine", "done"],
      ["Connect the runtime through Relay", "current"],
      ["Restore workspace session", "waiting"],
    ]);

    render(
      <CloudStartProgress
        name="alpha-vm"
        phase={phase!}
        steps={steps}
        hasPrompt={false}
        cancelBusy={false}
        error={null}
      />,
    );
    expect(screen.getByText("Resuming alpha-vm")).toBeTruthy();
    const doneRow = screen.getByText("Wake the cloud machine").closest("li")!;
    expect(doneRow.getAttribute("data-state")).toBe("done");
    const doneIcon = doneRow.querySelector("svg")!;
    expect(doneIcon.getAttribute("class")).toContain("text-add");
    expect(doneIcon.getAttribute("class")).not.toContain("text-success");
  });

  it("marks steps done when finishedAt is present even if durationMs is null", () => {
    const item = workspaceItem({
      workspace: { state: "provisioning", repositories: [{ fullName: "acme/app", primary: true }] },
      latestOperation: {
        id: "op-create-1",
        workspaceId: "ws-1",
        type: "create",
        action: null,
        state: "running",
        stage: "bootstrapping",
        cancelable: true,
        createdAt: 1,
        updatedAt: 2,
      },
    });
    const progress = {
      organizationId: "org-1",
      workspaceId: "ws-1",
      operation: { id: "op-create-1", state: "running", stage: "bootstrapping" },
      steps: [
        { key: "preflight", startedAt: 1000, finishedAt: 1500, durationMs: null },
        { key: "machine-allocation", startedAt: 1500, finishedAt: null, durationMs: null },
      ],
      events: [],
    } as unknown as CloudWorkspaceStartProgress;

    const steps = cloudStartSteps(item, "booting", "Boat", progress, 7500);
    expect(steps[0]).toMatchObject({ label: "Check workspace requirements", state: "done", duration: "00:00:00" });
    expect(steps[1]).toMatchObject({ label: "Allocate the cloud machine", state: "current", duration: "00:00:06" });
  });
});

describe("CloudStartLog", () => {
  it("guards invalid timestamps, copies log text, and auto-scrolls to the bottom", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { rerender } = render(
      <CloudStartLog
        connected
        logs={[
          { occurredAt: "not-a-timestamp" as unknown as number, source: "vm", content: "booting kernel" },
          { occurredAt: 1_700_000_000_000, source: "relay", content: "connected" },
        ]}
      />,
    );

    const logSection = screen.getByTestId("cloud-start-log");
    expect(logSection.textContent).not.toContain("Invalid Date");
    expect(logSection.textContent).toContain("booting kernel");
    expect(logSection.textContent).toContain("connected");

    const list = logSection.querySelector("ol")!;
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 100 });
    list.scrollTop = 300;
    fireEvent.scroll(list);

    rerender(
      <CloudStartLog
        connected
        logs={[
          { occurredAt: "not-a-timestamp" as unknown as number, source: "vm", content: "booting kernel" },
          { occurredAt: 1_700_000_000_000, source: "relay", content: "connected" },
          { occurredAt: 1_700_000_001_000, source: "agent", content: "ready" },
        ]}
      />,
    );
    expect(list.scrollTop).toBe(400);

    fireEvent.click(screen.getByTestId("cloud-start-log-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain("booting kernel");
    expect(writeText.mock.calls[0][0]).toContain("ready");
    expect(screen.getByTestId("cloud-start-log-copy").textContent).toContain("Copied");
  });
});
