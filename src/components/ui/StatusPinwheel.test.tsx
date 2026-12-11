import { act, cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PINWHEEL_LABEL, pinwheelForStatus, StatusPinwheel, type PinwheelState } from "./StatusPinwheel";

type Listener = () => void;
let reduced = false;
const listeners = new Set<Listener>();

function setReduced(value: boolean) {
  reduced = value;
  act(() => listeners.forEach((listener) => listener()));
}

beforeEach(() => {
  reduced = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query.includes("reduced-motion") && reduced;
    },
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  }));
});

afterEach(() => {
  cleanup();
  listeners.clear();
  vi.unstubAllGlobals();
});

const STATES: PinwheelState[] = ["working", "thinking", "subagent", "retrying", "needs-you", "done", "stopped", "failed"];

describe("StatusPinwheel", () => {
  it("names every state and colours it from the theme", () => {
    const expected: Record<PinwheelState, [string, string]> = {
      working: ["Working", "text-info"],
      thinking: ["Thinking", "text-info"],
      subagent: ["Waiting on subagent", "text-muted-foreground"],
      retrying: ["Retrying", "text-warning"],
      "needs-you": ["Needs you", "text-warning"],
      done: ["Done", "text-add"],
      stopped: ["Stopped", "text-muted-foreground"],
      failed: ["Failed", "text-destructive"],
    };
    for (const state of STATES) {
      render(<StatusPinwheel state={state} />);
      const mark = screen.getByRole("img", { name: expected[state][0] });
      expect(PINWHEEL_LABEL[state]).toBe(expected[state][0]);
      expect(mark.getAttribute("data-status-pinwheel")).toBe(state);
      expect(mark.getAttribute("class")).toContain(expected[state][1]);
      cleanup();
    }
  });

  it("keeps one fixed box of four dots in every state", () => {
    for (const state of STATES) {
      const { container } = render(<StatusPinwheel state={state} />);
      const svg = container.querySelector("svg")!;
      expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
      expect(svg.getAttribute("class")).toContain("size-3.5");
      expect(svg.getAttribute("class")).toContain("shrink-0");
      expect(svg.querySelectorAll("circle")).toHaveLength(4);
      cleanup();
    }
  });

  it("takes a different label and can stand aside for a row that names itself", () => {
    const { rerender } = render(<StatusPinwheel state="needs-you" label="Needs approval" />);
    expect(screen.getByRole("img", { name: "Needs approval" })).toBeDefined();
    rerender(<StatusPinwheel state="needs-you" decorative />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("stands still when the system asks for less motion", () => {
    render(<StatusPinwheel state="working" />);
    const mark = screen.getByRole("img", { name: "Working" });
    expect(mark.getAttribute("data-motion")).toBe("live");
    setReduced(true);
    expect(mark.getAttribute("data-motion")).toBe("still");
    expect(mark.getAttribute("class")).toContain("size-3.5");
    setReduced(false);
    expect(mark.getAttribute("data-motion")).toBe("live");
  });

  it("moves by transform and opacity only, and holds still for reduced motion and screen reader mode", () => {
    const app = readFileSync(resolve(__dirname, "../../styles/app.css"), "utf8");
    const a11y = readFileSync(resolve(__dirname, "../../styles/accessibility.css"), "utf8");
    const frames = [...app.matchAll(/@keyframes status-pinwheel-[\w-]+\s*\{([\s\S]*?)\n\}/g)].map((match) => match[1]);
    expect(frames.length).toBeGreaterThanOrEqual(6);
    for (const body of frames) {
      const properties = [...body.matchAll(/([a-z-]+)\s*:/g)].map((match) => match[1]);
      expect(properties.every((property) => property === "transform" || property === "opacity")).toBe(true);
    }
    expect(app).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.status-pinwheel \.status-pinwheel-rotor,\s*\.status-pinwheel \.status-pinwheel-dot \{\s*animation: none !important;/);
    expect(a11y).toMatch(/\[data-screen-reader-mode="true"\] \.status-pinwheel \.status-pinwheel-dot \{\s*animation: none !important;/);
  });
});

describe("pinwheelForStatus", () => {
  it.each([
    ["working", "working", "working"],
    ["background", "working", "working"],
    ["setting_up", "working", "working"],
    ["stopping", "working", "working"],
    ["needs_permission", "approval", "needs-you"],
    ["needs_answer", "approval", "needs-you"],
    ["review_plan", "approval", "needs-you"],
    ["setup_failed", "attention", "failed"],
    ["needs_attention", "attention", "needs-you"],
    ["merge_conflict", "attention", "needs-you"],
    ["checks_failing", "failing", "failed"],
    ["open_pr", "pr", null],
    ["merged", "merged", null],
    ["no_changes", "none", null],
  ])("shows a %s row (%s icon) as %s", (id, icon, state) => {
    expect(pinwheelForStatus({ id, icon })).toBe(state);
  });
});
