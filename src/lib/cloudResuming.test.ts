import { describe, expect, it } from "vitest";
import type { CloudWorkspaceListItem, CloudWorkspaceOperation } from "@/lib/api";
import { resumeProgress } from "./cloudResuming";

const NOW = 1_700_000_000_000;
function item(operation: Partial<CloudWorkspaceOperation> | null): CloudWorkspaceListItem {
  return {
    workspace: { id: "w1", orgId: "org-a", name: "api-fix", provider: "box", state: "suspended", accessMode: "private", createdAt: 1, updatedAt: 1, releaseDisposition: null },
    latestOperation: operation && { id: "op", workspaceId: "w1", type: "create", action: "resume", state: "running", stage: "queued", createdAt: NOW, updatedAt: NOW, ...operation },
  } as CloudWorkspaceListItem;
}

describe("what a resuming workspace says", () => {
  it("counts from when the resume was asked for", () => {
    expect(resumeProgress(item({ createdAt: NOW - 252_000 }), NOW)?.elapsed).toBe("4m 12s");
  });

  it("names the step the server reports", () => {
    const step = (stage: CloudWorkspaceOperation["stage"]) => resumeProgress(item({ stage }), NOW)?.step;
    expect(step("queued")).toBe("Starting the machine.");
    expect(step("preflight")).toBe("Starting the machine.");
    expect(step("creating-machine")).toBe("Starting the machine.");
    expect(step("bootstrapping")).toBe("The machine is on. Preparing TerminalX on it.");
    expect(step("connecting-relay")).toBe("The machine is on. Waiting for TerminalX on it to connect.");
    expect(step("ready")).toBe("The machine is ready. Opening the connection.");
  });

  it("is slow only after a minute", () => {
    expect(resumeProgress(item({ createdAt: NOW - 59_000 }), NOW)?.slow).toBe(false);
    expect(resumeProgress(item({ createdAt: NOW - 60_000 }), NOW)?.slow).toBe(true);
  });

  it("uses this window's own start until the list has the resume, and never counts below zero", () => {
    expect(resumeProgress(item(null), NOW, NOW - 5_000)).toEqual({ elapsed: "5s", step: "Starting the machine.", slow: false });
    expect(resumeProgress(item({ createdAt: NOW + 30_000 }), NOW)?.elapsed).toBe("0s");
  });

  it("says nothing for a workspace that is not resuming", () => {
    expect(resumeProgress(null, NOW)).toBeNull();
    expect(resumeProgress(item(null), NOW)).toBeNull();
    expect(resumeProgress(item({ state: "succeeded" }), NOW)).toBeNull();
    expect(resumeProgress(item({ action: "suspend" }), NOW)).toBeNull();
  });
});
