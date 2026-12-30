import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(),
}));
vi.mock("@mobile/ui/LinkedText", () => ({
  linkConfirmationContent: vi.fn(() => ({ title: "", message: "", actionLabel: "Open" })),
}));

import {
  isPlanNeedsYou,
  parsePlanSteps,
  PLAN_NEEDS_YOU_LABEL,
  readFeaturePlanApproval,
} from "./plan-approval";
import { pipelineBadgeLabel, pipelineStateTone } from "@mobile/components/issues/issue-format";

describe("feature plan approval parsing and state labels", () => {
  it("recognizes Plan needs you across pipeline states, stages, reasons, and issue states", () => {
    expect(PLAN_NEEDS_YOU_LABEL).toBe("Plan needs you");
    expect(isPlanNeedsYou({ pipeline: { state: "planNeedsYou" } })).toBe(true);
    expect(isPlanNeedsYou({ pipeline: { state: "needsYou", stage: "plan" } })).toBe(true);
    expect(isPlanNeedsYou({ pipeline: { state: "needsYou", reason: { kind: "planNeedsYou" } } })).toBe(true);
    expect(isPlanNeedsYou({ pipeline: { state: "needsYou", reason: "plan_needs_you" } })).toBe(true);
    expect(isPlanNeedsYou({ issue: { state: "Plan needs you" } })).toBe(true);
    expect(isPlanNeedsYou({ pipeline: { state: "working", stage: "work" } })).toBe(false);
    expect(isPlanNeedsYou({ pipeline: { state: "needsYou", stage: "merge", reason: { kind: "checksFailed" } } })).toBe(false);
    expect(isPlanNeedsYou({ issue: { state: "In Progress" } })).toBe(false);
  });

  it("formats Plan needs you badge label and warning tone in issue-format helpers", () => {
    expect(pipelineBadgeLabel("planNeedsYou", false)).toBe("Plan needs you");
    expect(pipelineStateTone("planNeedsYou", false)).toBe("warning");
    expect(pipelineBadgeLabel("needsYou", false, { stage: "plan" })).toBe("Plan needs you");
    expect(pipelineBadgeLabel("needsYou", false, { reason: "planNeedsYou" })).toBe("Plan needs you");
  });

  it("parses numbered plan steps from structured arrays and markdown text", () => {
    expect(
      parsePlanSteps([
        { title: "Add migration for tokens", detail: "Creates revocable key column." },
        "Wire token validation middleware",
      ]),
    ).toEqual([
      { number: 1, title: "Add migration for tokens", detail: "Creates revocable key column." },
      { number: 2, title: "Wire token validation middleware", detail: null },
    ]);

    expect(
      parsePlanSteps("1. Update session schema\n2. Add mobile approval card\n3. Run test suite"),
    ).toEqual([
      { number: 1, title: "Update session schema", detail: null },
      { number: 2, title: "Add mobile approval card", detail: null },
      { number: 3, title: "Run test suite", detail: null },
    ]);
  });

  it("extracts a FeaturePlanApproval when in Plan needs you and returns null otherwise", () => {
    const approval = readFeaturePlanApproval({
      issue: { id: "iss-1", identifier: "PRO-710", state: "Plan needs you" },
      pipeline: {
        id: "pipe-42",
        state: "needsYou",
        stage: "plan",
        note: "Review the proposed implementation steps before code changes start.",
        plan: {
          title: "Add webhook signing",
          steps: [
            { title: "Verify HMAC signature header", detail: "Reject invalid digests with 401." },
            { title: "Add replay window check" },
          ],
        },
      },
    });

    expect(approval).toEqual({
      id: "pipe-42",
      title: "Add webhook signing",
      note: "Review the proposed implementation steps before code changes start.",
      steps: [
        { number: 1, title: "Verify HMAC signature header", detail: "Reject invalid digests with 401." },
        { number: 2, title: "Add replay window check", detail: null },
      ],
      issueIdentifier: "PRO-710",
      pipelineId: "pipe-42",
    });

    expect(
      readFeaturePlanApproval({
        pipeline: {
          id: "pipe-rust",
          state: "needsYou",
          stage: "plan",
          reason: { kind: "planApproval" },
          plan: {
            planSteps: ["Add endpoint", "Render card"],
            planFiles: ["src/api.ts", "src/Card.tsx"],
            planNote: "Additive wire change.",
          },
        },
      }),
    ).toEqual({
      id: "pipe-rust",
      title: null,
      note: "Additive wire change.",
      steps: [
        { number: 1, title: "Add endpoint", detail: null },
        { number: 2, title: "Render card", detail: null },
      ],
      files: ["src/api.ts", "src/Card.tsx"],
      issueIdentifier: null,
      pipelineId: "pipe-rust",
    });

    expect(
      readFeaturePlanApproval({
        pipeline: { id: "pipe-43", state: "working", stage: "work" },
      }),
    ).toBeNull();
  });
});
