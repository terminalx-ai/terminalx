import { act, cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { LoadingIcon, PINWHEEL_LABEL, pinwheelForStatus, ProcessingMark, StatusPinwheel, WorkingIcon, type PinwheelState } from "./StatusPinwheel";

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

const STATES: PinwheelState[] = [
  "working", "thinking", "subagent", "processing", "loading", "retrying", "needs-you", "queued", "done", "stopped", "failed", "offline",
];

describe("StatusPinwheel", () => {
  it("names every state and colours it from the theme", () => {
    const expected: Record<PinwheelState, [string, string]> = {
      working: ["Working", "text-info"],
      thinking: ["Thinking", "text-info"],
      subagent: ["Waiting on subagent", "text-info"],
      processing: ["Processing", "text-info"],
      loading: ["Loading", "text-muted-foreground"],
      retrying: ["Retrying", "text-warning"],
      "needs-you": ["Needs you", "text-warning"],
      queued: ["Queued", "text-muted-foreground"],
      done: ["Done", "text-add"],
      stopped: ["Stopped", "text-muted-foreground"],
      failed: ["Failed", "text-destructive"],
      offline: ["Offline", "text-faint"],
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
      const dots = [...svg.querySelectorAll("circle")];
      expect(dots).toHaveLength(4);
      // The same "+" in every state: each dot sits on its own arm, radius 5.2 from the centre, numbered clockwise.
      expect(dots.map((dot) => dot.parentElement!.getAttribute("transform"))).toEqual(
        ["rotate(0 8 8)", "rotate(90 8 8)", "rotate(180 8 8)", "rotate(270 8 8)"],
      );
      expect(dots.map((dot) => (dot.parentElement as unknown as SVGGElement).style.getPropertyValue("--pinwheel-arm"))).toEqual(["0", "1", "2", "3"]);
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
    expect(frames.length).toBe(2);
    for (const body of frames) {
      const properties = [...body.matchAll(/([a-z-]+)\s*:/g)].map((match) => match[1]);
      expect(properties.every((property) => property === "transform" || property === "opacity")).toBe(true);
    }
    expect(app).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.status-pinwheel \.status-pinwheel-dot \{\s*animation: none !important;/);
    expect(a11y).toMatch(/\[data-screen-reader-mode="true"\] \.status-pinwheel \.status-pinwheel-dot \{\s*animation: none !important;/);
  });
});

describe("ProcessingMark", () => {
  it.each([
    [12, "size-3"],
    [14, "size-3.5"],
    [20, "size-5"],
    [28, "size-7"],
  ] as const)("sizes by place: %spx is %s", (size, cls) => {
    const { container } = render(<ProcessingMark size={size} />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("class")).toContain(cls);
    expect(svg.getAttribute("class")).not.toContain("size-3.5 " + cls);
  });

  it("takes the box of the drawn icon it replaces when the place sets the size", () => {
    const { container } = render(<ProcessingMark size="icon" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
    expect(svg.getAttribute("class")).not.toMatch(/(^|\s)size-/);
  });

  it("is the loading wave in grey by default and names itself", () => {
    render(<ProcessingMark />);
    const mark = screen.getByRole("img", { name: "Loading" });
    expect(mark.getAttribute("data-status-pinwheel")).toBe("loading");
    expect(mark.getAttribute("class")).toContain("text-muted-foreground");
    expect(mark.getAttribute("class")).toContain("size-3.5");
  });

  it("takes a tone, a label, a box size from the replaced icon, and can stand aside", () => {
    const { rerender } = render(<ProcessingMark tone="info" label="Uploading" className="size-4" />);
    const mark = screen.getByRole("img", { name: "Uploading" });
    expect(mark.getAttribute("class")).toContain("text-info");
    expect(mark.getAttribute("class")).not.toContain("text-muted-foreground");
    expect(mark.getAttribute("class")).toContain("size-4");
    expect(mark.getAttribute("class")).not.toContain("size-3.5");
    rerender(<ProcessingMark tone="current" decorative />);
    const svg = document.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("class")).toContain("text-current");
  });
});

describe("mark icons", () => {
  it("stand in for an icon in a state-to-icon table, hidden and sized by the caller", () => {
    const { container } = render(<><WorkingIcon aria-hidden className="size-3 text-accent" /><LoadingIcon className="size-4" /></>);
    const [working, loading] = [...container.querySelectorAll("svg")];
    expect(working.getAttribute("data-status-pinwheel")).toBe("working");
    expect(working.getAttribute("aria-hidden")).toBe("true");
    expect(working.getAttribute("class")).toContain("size-3");
    expect(working.getAttribute("class")).toContain("text-accent");
    expect(working.getAttribute("class")).not.toContain("text-info");
    expect(loading.getAttribute("data-status-pinwheel")).toBe("loading");
    expect(loading.getAttribute("width")).toBe("16");
    expect(loading.getAttribute("class")).toContain("size-4");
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

describe("the matrix working indicator experiment", () => {
  afterEach(() => resetExperimentalSettingsForTests());

  it("draws every working mark as the matrix grid while the experiment is on, wherever it is shown", () => {
    act(() => noteExperimentalSettings({ nativeCodex: false, matrixWorkingIndicator: true }));
    render(
      <>
        <StatusPinwheel state="working" />
        <ProcessingMark state="working" decorative />
        <WorkingIcon />
      </>,
    );
    expect(screen.getAllByTestId("matrix-working-indicator")).toHaveLength(3);
  });

  it("keeps the four dots for every other state, and for working while the experiment is off", () => {
    act(() => noteExperimentalSettings({ nativeCodex: false, matrixWorkingIndicator: true }));
    const { container, rerender } = render(<StatusPinwheel state="queued" />);
    expect(container.querySelector('[data-status-pinwheel="queued"]')).not.toBeNull();
    act(() => resetExperimentalSettingsForTests());
    rerender(<StatusPinwheel state="working" />);
    expect(container.querySelector('[data-status-pinwheel="working"]')).not.toBeNull();
    expect(screen.queryByTestId("matrix-working-indicator")).toBeNull();
  });
});
