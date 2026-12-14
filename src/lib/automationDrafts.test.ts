import { beforeEach, describe, expect, it } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  AUTOMATION_DRAFTS_STORAGE_KEY,
  deleteAutomationDraft,
  loadAutomationDrafts,
  saveAutomationDraft,
  useAutomationDrafts,
} from "./automationDrafts";
import type { AutomationInput } from "@/types/automations";

function sampleInput(overrides: Partial<AutomationInput> = {}): AutomationInput {
  return {
    name: "",
    enabled: true,
    projectPath: "/repo/demo",
    harness: "antigravity",
    model: "",
    effort: null,
    mode: "bypassPermissions",
    prompt: "Check CI",
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: {
      kind: "preset",
      preset: "daily",
      hour: 9,
      minute: 0,
      weekdays: [],
      timezone: "UTC",
      dtstart: "2026-09-05T09:00:00.000Z",
    },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    issueTrigger: null,
    eventTrigger: null,
    ...overrides,
  };
}

describe("automationDrafts", () => {
  beforeEach(() => {
    window.localStorage.removeItem(AUTOMATION_DRAFTS_STORAGE_KEY);
  });

  it("auto-titles blank drafts as 'Untitled draft' and persists them in localStorage", () => {
    const saved = saveAutomationDraft(sampleInput({ name: "   " }));
    expect(saved.title).toBe("Untitled draft");
    expect(loadAutomationDrafts()).toHaveLength(1);
    expect(loadAutomationDrafts()[0].id).toBe(saved.id);
    expect(loadAutomationDrafts()[0].input.prompt).toBe("Check CI");
  });

  it("updates an existing draft in place and removes it on delete", () => {
    const { result } = renderHook(() => useAutomationDrafts());
    let firstId = "";
    act(() => {
      const first = saveAutomationDraft(sampleInput({ name: "Morning sweep" }));
      firstId = first.id;
    });
    expect(result.current).toHaveLength(1);
    expect(result.current[0].title).toBe("Morning sweep");

    act(() => {
      saveAutomationDraft(sampleInput({ name: "Evening sweep", prompt: "Updated prompt" }), firstId);
    });
    expect(result.current).toHaveLength(1);
    expect(result.current[0].id).toBe(firstId);
    expect(result.current[0].title).toBe("Evening sweep");
    expect(result.current[0].input.prompt).toBe("Updated prompt");

    act(() => {
      deleteAutomationDraft(firstId);
    });
    expect(result.current).toHaveLength(0);
  });
});
