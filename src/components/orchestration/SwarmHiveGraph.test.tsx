import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { SwarmHiveGraph, SwarmHoneycombGraph, tellingNames } from "./SwarmHiveGraph";

afterEach(cleanup);

const worker = (name: string): SwarmWorker => ({
  id: name,
  name,
  model: "claude-sonnet-4-6",
  state: "working",
  ownedSlice: `src/${name}`,
  machineTarget: { kind: "local", hostId: "local" },
});

it("zooms by growing the graph from its top-left, so every part stays inside the scroll area", () => {
  render(<SwarmHoneycombGraph workers={[worker("coordinator"), worker("ui"), worker("rpc")]} />);
  const svg = screen.getByRole("img", { name: "Agents of the team" });
  const stage = screen.getByTestId("swarm-honeycomb-stage");

  // A centred flex box clips what overflows to the left and top; auto margins centre without that.
  expect(stage.className).toContain("overflow-auto");
  expect(stage.className).not.toContain("justify-center");
  expect(stage.className).not.toContain("items-center");
  expect(svg.getAttribute("class")).toContain("m-auto");
  expect(svg.style.transform).toBe("");
  expect(svg.style.width).toBe("100%");

  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  // The box itself is larger (layout size, which scrollbars measure), not a scaled copy of the same box.
  expect(svg.style.transform).toBe("");
  expect(svg.style.width).toBe("130%");
  expect(svg.style.height).toBe("130%");
  expect(svg.style.maxHeight).toBe("33.8rem");

  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
  expect(svg.style.width).toBe("100%");
  expect(svg.style.maxHeight).toBe("26rem");
});

const overviewWith = (
  tasks: { id: string; state: "queued" | "active" | "blocked" | "needs_you" | "review" | "done" | "failed" }[],
) => ({
  version: 1 as const,
  goal: { title: "Goal" },
  tasks: tasks.map((t) => ({ ...t, title: t.id, owners: ["ui"] })),
  threads: [{ id: "th-a", title: "Stream A", tasks: tasks.map((t) => t.id) }],
});
const cellGlyph = () =>
  screen.getByTestId("swarm-honeycomb-group-th-a").querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel");

it("marks a workstream that waits on the person with the needs-you pinwheel only while a question is pending", () => {
  const overview = overviewWith([
    { id: "t1", state: "needs_you" },
    { id: "t2", state: "done" },
  ]);
  const workers = [worker("coordinator"), { ...worker("ui"), state: "waiting" as const }];
  const { unmount } = render(<SwarmHoneycombGraph workers={workers} overview={overview} questionPending />);
  expect(cellGlyph()).toBe("needs-you");
  expect(screen.getByTestId("swarm-honeycomb-group-th-a").textContent).toContain("1 needs you");
  unmount();

  // No live question: the work waits for the person's go, as queued work, with no attention mark.
  render(<SwarmHoneycombGraph workers={workers} overview={overview} />);
  expect(cellGlyph()).toBeUndefined();
  expect(screen.getByTestId("swarm-honeycomb-group-th-a").textContent).not.toContain("needs you");
});

it("marks workstreams and workers with the shared pinwheel: busy turns, blocked on a worker is neutral, never orange", () => {
  render(
    <SwarmHoneycombGraph
      workers={[worker("coordinator"), worker("ui"), { ...worker("rpc"), state: "blocked" }]}
      overview={overviewWith([{ id: "t1", state: "active" }, { id: "t2", state: "blocked" }])}
    />,
  );
  expect(cellGlyph()).toBe("working");
  const ui = screen.getByTestId("swarm-honeycomb-cell-ui");
  expect(ui.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("working");
  const rpc = screen.getByTestId("swarm-honeycomb-cell-rpc");
  expect(rpc.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("stopped");
  expect(rpc.innerHTML).not.toContain("warning");
});

it("names workers that stand close by what tells them apart, and counts none without a task as done or not", () => {
  const idle = ["review-copy", "review-ui", "review-types", "review-docs", "review-tests"].map((name) => ({ ...worker(name), state: "waiting" as const }));
  const busy = ["review-api", "review-build", "release-notes"].map((name) => ({ ...worker(name), state: "working" as const }));
  render(
    <SwarmHoneycombGraph
      workers={[worker("coordinator"), ...busy, ...idle]}
      overview={{
        version: 1,
        goal: { title: "Goal" },
        tasks: [{ id: "t1", title: "Test", state: "active", owners: busy.map((w) => w.name) }],
        threads: [{ id: "real", title: "Real testing", tasks: ["t1"] }],
      }}
    />,
  );
  const name = (handle: string) => [...screen.getByTestId(`swarm-honeycomb-cell-${handle}`).querySelectorAll("text")].map((el) => el.textContent).join("");
  expect(name("review-api")).toBe("api");
  expect(name("review-build")).toBe("build");
  expect(name("release-notes")).toMatch(/^rel.*…$/);
  const all = [...busy, ...idle].map((w) => name(w.name));
  expect(new Set(all).size).toBe(all.length);

  const other = screen.getByTestId("swarm-honeycomb-group-other").textContent;
  expect(other).toContain("5 members");
  expect(other).not.toContain("/5");
});

it("marks an agent red only for work that failed, not because it was stopped", () => {
  const overview = { version: 1 as const, goal: { title: "Goal" }, tasks: [{ id: "t1", title: "Tests", state: "failed" as const, owners: ["broken", "taken-off"] }], threads: [{ id: "th", title: "Tests", tasks: ["t1"] }] };
  render(<SwarmHoneycombGraph workers={[worker("coordinator"), { ...worker("broken"), state: "waiting" }, { ...worker("taken-off"), state: "killed" }, { ...worker("by-hand"), state: "stopped" }]} overview={overview} />);
  expect(screen.getByTestId("swarm-honeycomb-dot-error-broken")).toBeTruthy();
  expect(screen.queryByTestId("swarm-honeycomb-dot-error-taken-off")).toBeNull();
  expect(screen.queryByTestId("swarm-honeycomb-dot-error-by-hand")).toBeNull();
});

it("leaves a shared start out of a name only while all names stay different", () => {
  expect(tellingNames(["review-api", "review-build", "release-notes"])).toEqual(["api", "build", "release-notes"]);
  expect(tellingNames(["ui-fix", "ui-test", "api-fix", "api-docs"])).toEqual(["ui-fix", "test", "api-fix", "docs"]);
});

it("says states in words, and draws an agent at work as no finished task", () => {
  render(<SwarmHoneycombGraph workers={[worker("coordinator"), { ...worker("ui"), state: "working" }, { ...worker("rpc"), state: "waiting" }]} />);
  const ui = screen.getByTestId("swarm-honeycomb-group-worker-ui");
  expect(ui.textContent).toContain("Working");
  expect(ui.querySelector("polygon.stroke-add")).toBeNull();
  expect(screen.getByTestId("swarm-honeycomb-group-worker-rpc").textContent).toContain("Ready for more");
});

it("avoids orphan trailing digits in hex titles, shows handle labels, puts retired workers in Other, and draws message beams", () => {
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("ui-fixer"), state: "working" },
    { ...worker("qa-verifier"), state: "blocked" },
    { ...worker("retired-a"), state: "killed" },
  ];
  const overview = {
    version: 1 as const,
    goal: { title: "Swarm Polish" },
    tasks: [
      { id: "t1", title: "Fix UI", state: "active" as const, owners: ["ui-fixer"] },
      { id: "t2", title: "Verify", state: "done" as const, owners: ["qa-verifier"] },
    ],
    threads: [
      { id: "th1", title: "Cleanup & Batch 1", tasks: ["t1", "t2"] },
    ],
  };
  const messages = [
    {
      seq: 1,
      sender: "coordinator",
      text: "@ui-fixer please check the hive graph",
      createdAt: "2026-12-11T10:00:00Z",
    },
  ];
  render(
    <SwarmHoneycombGraph
      workers={workers}
      messages={messages}
      overview={overview}
    />,
  );

  // Title should not orphan "1" on its own <text> line
  const group = screen.getByTestId("swarm-honeycomb-group-th1");
  const texts = [...group.querySelectorAll("text")].map((el) => el.textContent?.trim());
  expect(texts).not.toContain("1");

  // Worker handle labels render beneath sprites
  expect(group.textContent).toContain("ui-fixer");

  // Unassigned retired workers get an "Other" hex cell rather than cluttering the active thread
  const other = screen.getByTestId("swarm-honeycomb-group-other");
  expect(other.textContent).toContain("Other");
  expect(other.textContent).toContain("retired-a");

  // Live message beam (coordinator -> ui-fixer) and waiting-on dashed edge (qa-verifier) are drawn
  expect(screen.getByTestId("swarm-honeycomb-beam")).toBeTruthy();
  expect(screen.getByTestId("swarm-honeycomb-waiting-qa-verifier")).toBeTruthy();
});

it("shows a fallback indicator inside a thread hex when its tasks have no active worker sprites", () => {
  render(
    <SwarmHoneycombGraph
      workers={[worker("coordinator")]}
      overview={{
        version: 1,
        goal: { title: "Cleanup" },
        tasks: [
          { id: "t1", title: "Task A", state: "done", owners: ["coordinator"] },
          { id: "t2", title: "Task B", state: "done", owners: ["coordinator"] },
          { id: "t3", title: "Task C", state: "active", owners: ["coordinator"] },
        ],
        threads: [{ id: "cleanup", title: "Cleanup & Batch 1", tasks: ["t1", "t2", "t3"] }],
      }}
    />,
  );
  const group = screen.getByTestId("swarm-honeycomb-group-cleanup");
  // Should not be a blank void inside the hex: renders a compact owner/status indicator
  expect(group.querySelector('[data-testid="swarm-honeycomb-cell-empty-badge"]')).toBeTruthy();
});

it("caps visible sprites at 5 per hex with a +N overflow badge so 11 workers never spill outside the hex", () => {
  const manyWorkers = [
    worker("coordinator"),
    ...Array.from({ length: 11 }, (_, i) => worker(`w-${i + 1}`)),
  ];
  render(
    <SwarmHoneycombGraph
      workers={manyWorkers}
      overview={{
        version: 1,
        goal: { title: "Many Workers" },
        tasks: manyWorkers.slice(1).map((w, i) => ({
          id: `t${i}`,
          title: `Task ${i}`,
          state: i === 0 ? ("done" as const) : ("active" as const),
          owners: [w.name],
        })),
        threads: [
          { id: "workers", title: "Workers", tasks: manyWorkers.slice(1).map((_, i) => `t${i}`) },
        ],
      }}
    />,
  );
  const group = screen.getByTestId("swarm-honeycomb-group-workers");
  const renderedBees = group.querySelectorAll('[data-testid^="swarm-honeycomb-cell-w-"]');
  expect(renderedBees.length).toBe(5);
  expect(group.querySelector('[data-testid="swarm-honeycomb-overflow"]')?.textContent).toBe("+6");
});

it("highlights a clicked hex cell, opens its thread detail view with tasks and events, and keeps worker clicks independent", () => {
  const clickedWorkers: string[] = [];
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("env"), state: "stopped" },
    { ...worker("leftovers"), state: "working" },
  ];
  render(
    <SwarmHoneycombGraph
      workers={workers}
      onSelectWorker={(w) => clickedWorkers.push(w.name)}
      messages={[
        { seq: 1, sender: "env", text: "@coordinator clippy failed on windows", createdAt: "2026-12-11T10:00:00Z" },
      ]}
      overview={{
        version: 1,
        goal: { title: "Swarm" },
        tasks: [
          { id: "t1", title: "Fix clippy warnings", state: "failed", owners: ["env"] },
          { id: "t2", title: "Add command chip scene", state: "active", owners: ["leftovers"] },
        ],
        threads: [
          { id: "t-build", title: "Build and leftovers", tasks: ["t1", "t2"] },
        ],
      }}
    />,
  );

  // Clicking the hex highlights it and opens the detail drawer with tasks + recent messages
  const hex = screen.getByTestId("swarm-honeycomb-group-t-build");
  fireEvent.click(hex);
  expect(hex.getAttribute("data-selected")).toBe("true");
  const detail = screen.getByTestId("swarm-honeycomb-detail");
  expect(detail.textContent).toContain("Build and leftovers");
  expect(detail.textContent).toContain("Fix clippy warnings");
  expect(detail.textContent).toContain("clippy failed on windows");

  // Worker with failed task / stopped state shows destructive status dot
  expect(hex.querySelector('[data-testid="swarm-honeycomb-dot-error-env"]')).toBeTruthy();

  // Clicking a worker inside the hex calls onSelectWorker without closing the hex
  fireEvent.click(screen.getByTestId("swarm-honeycomb-cell-env"));
  expect(clickedWorkers).toEqual(["env"]);
  expect(screen.getByTestId("swarm-honeycomb-detail")).toBeTruthy();

  // Clicking close dismisses the detail panel
  fireEvent.click(screen.getByRole("button", { name: "Close thread details" }));
  expect(screen.queryByTestId("swarm-honeycomb-detail")).toBeNull();
});

it("progressively reveals workers and done counts during replay and draws curved multi-target arcs", () => {
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("picker"), state: "working" },
    { ...worker("writing"), state: "working" },
  ];
  const overview = {
    version: 1 as const,
    goal: { title: "Replay Swarm" },
    tasks: [
      { id: "t1", title: "Picker", state: "done" as const, owners: ["picker"] },
      { id: "t2", title: "Writing", state: "done" as const, owners: ["writing"] },
    ],
    threads: [
      { id: "th-picker", title: "Model picker", tasks: ["t1"] },
      { id: "th-writing", title: "Writing help", tasks: ["t2"] },
    ],
  };

  // Frame 0 of replay: only coordinator visible, 0 of 2 done, outer hexes empty
  const { rerender } = render(
    <SwarmHoneycombGraph
      workers={workers}
      messages={[]}
      overview={overview}
      isReplaying
    />,
  );
  expect(screen.queryByTestId("swarm-honeycomb-cell-picker")).toBeNull();
  expect(screen.queryByTestId("swarm-honeycomb-cell-writing")).toBeNull();
  expect(screen.getByTestId("swarm-honeycomb-group-coordinator-hub").textContent).toContain("0 of 2");

  // Mid-replay: coordinator fans out to BOTH @picker and @writing with curved arcs, and picker reports [done]
  rerender(
    <SwarmHoneycombGraph
      workers={workers}
      overview={overview}
      isReplaying
      messages={[
        { seq: 1, sender: "picker", text: "@coordinator [done] Picker finished", createdAt: "2026-12-11T12:02:00Z" },
        { seq: 2, sender: "coordinator", text: "@picker @writing Sync and verify", createdAt: "2026-12-11T12:03:00Z" },
      ]}
    />,
  );
  expect(screen.getByTestId("swarm-honeycomb-cell-picker")).toBeTruthy();
  expect(screen.getByTestId("swarm-honeycomb-cell-writing")).toBeTruthy();
  expect(screen.getByTestId("swarm-honeycomb-group-coordinator-hub").textContent).toContain("1 of 2");
  expect(screen.getByTestId("swarm-honeycomb-arc-coordinator-picker").tagName.toLowerCase()).toBe("path");
  expect(screen.getByTestId("swarm-honeycomb-arc-coordinator-writing").tagName.toLowerCase()).toBe("path");
  // Curved arcs carry a directional arrowhead marker
  expect(
    screen.getByTestId("swarm-honeycomb-arc-coordinator-picker").getAttribute("marker-end"),
  ).toContain("swarm-arc-arrow");
});

it("derives replay-accurate worker active/retired state per frame instead of showing future kills early", () => {
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("scout"), state: "killed" },
  ];
  const overview = {
    version: 1 as const,
    goal: { title: "Timeline" },
    tasks: [],
    threads: [],
  };
  // At frame #1, scout was just dispatched (active, NOT retired yet even though killed later)
  const { rerender } = render(
    <SwarmHoneycombGraph
      workers={workers}
      overview={overview}
      isReplaying
      messages={[
        { seq: 1, sender: "coordinator", text: "@scout audit files", createdAt: "2026-12-11T12:02:00Z" },
      ]}
    />,
  );
  expect(screen.getByTestId("swarm-honeycomb-cell-scout").getAttribute("data-worker-state")).toBe("working");
  expect(screen.getByTestId("swarm-honeycomb-cell-scout").getAttribute("opacity")).toBe("1");

  // At frame #4 (after scout's lastPostSeq=2), scout is now shown retired/dimmed
  rerender(
    <SwarmHoneycombGraph
      workers={workers}
      overview={overview}
      isReplaying
      messages={[
        { seq: 1, sender: "coordinator", text: "@scout audit files", createdAt: "2026-12-11T12:02:00Z" },
        { seq: 2, sender: "scout", text: "@coordinator [done] audited", createdAt: "2026-12-11T12:03:00Z" },
        { seq: 4, sender: "coordinator", text: "moving on", createdAt: "2026-12-11T12:05:00Z" },
      ]}
    />,
  );
  expect(screen.getByTestId("swarm-honeycomb-cell-scout").getAttribute("data-worker-state")).toBe("killed");
  expect(screen.getByTestId("swarm-honeycomb-cell-scout").getAttribute("opacity")).toBe("0.45");
});

it("names every worker where five share a hexagon, short enough to stand beside each other, with the whole name in the title", () => {
  const handles = ["fix-shell", "fix-desktop", "fix-chat", "fix-panes", "fix-sidebar"];
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    ...handles.map((name) => ({ ...worker(name), state: "done" as const })),
  ];
  render(
    <SwarmHoneycombGraph
      workers={workers}
      overview={{
        version: 1,
        goal: { title: "Parity" },
        tasks: handles.map((name, i) => ({
          id: `t${i}`,
          title: `Task ${i}`,
          state: "done" as const,
          owners: [name],
        })),
        threads: [
          { id: "delivery", title: "Cloud VM Desktop Parity Delivery", tasks: handles.map((_, i) => `t${i}`) },
        ],
      }}
    />,
  );

  const cell = (name: string) => screen.getByTestId(`swarm-honeycomb-cell-${name}`);
  // Each is named in the little room there is, at the size every label has; the whole name is in the title.
  for (const name of handles) {
    const label = cell(name).querySelector("text")!;
    expect(Number(label.getAttribute("font-size"))).toBeGreaterThanOrEqual(12);
    expect(cell(name).querySelector("title")?.textContent).toContain(`@${name}`);
  }
  fireEvent.mouseEnter(cell(handles[3]!));
  expect(cell(handles[3]!).querySelector("text")!.getAttribute("class")).toBe("fill-foreground");
  fireEvent.mouseLeave(cell(handles[3]!));
  expect(cell(handles[3]!).querySelector("text")!.getAttribute("class")).toBe("fill-muted-foreground");
});

it("gives nested StatusPinwheel SVGs explicit numeric user-space width/height so done/working/failed marks never expand across the Hive canvas", () => {
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("w-done"), state: "waiting" },
    { ...worker("w-work"), state: "working" },
    { ...worker("w-stop"), state: "stopped" },
  ];
  render(
    <SwarmHoneycombGraph
      workers={workers}
      overview={{
        version: 1,
        goal: { title: "Parity" },
        tasks: [
          { id: "t1", title: "Done task", state: "done", owners: ["w-done"] },
          { id: "t2", title: "Live task", state: "active", owners: ["w-work"] },
          { id: "t3", title: "Stopped task", state: "failed", owners: ["w-stop"] },
        ],
        threads: [
          { id: "delivery", title: "Cloud VM Desktop Parity Delivery", tasks: ["t1"] },
          { id: "live-work", title: "Active checks", tasks: ["t2"] },
        ],
      }}
    />,
  );

  const deliveryPinwheel = screen.getByTestId("swarm-honeycomb-status-delivery").querySelector("svg");
  expect(deliveryPinwheel).toBeTruthy();
  expect(Number(deliveryPinwheel?.getAttribute("width"))).toBe(12);
  expect(Number(deliveryPinwheel?.getAttribute("height"))).toBe(12);

  const workingBeePinwheel = screen.getByTestId("swarm-honeycomb-cell-w-work").querySelector("svg.status-pinwheel");
  expect(workingBeePinwheel).toBeTruthy();
  expect(Number(workingBeePinwheel?.getAttribute("width"))).toBe(8);
  expect(Number(workingBeePinwheel?.getAttribute("height"))).toBe(8);

  const errorBeePinwheel = screen.getByTestId("swarm-honeycomb-dot-error-w-stop").querySelector("svg.status-pinwheel");
  expect(errorBeePinwheel).toBeTruthy();
  expect(Number(errorBeePinwheel?.getAttribute("width"))).toBe(8);
  expect(Number(errorBeePinwheel?.getAttribute("height"))).toBe(8);
});

it("keeps 11-worker done/working/failed Hive pinwheels bounded and preserves hex selection on zoom", () => {
  const names = [
    "fix-she",
    "fix-des",
    "fix-chat",
    "fix-pan",
    "fix-sid",
    "audit-s",
    "audit-c",
    "audit-d",
    "audit-p",
    "audit-x",
    "verify",
  ];
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    ...names.map((name, idx) => ({
      ...worker(name),
      state: idx === 9 ? ("working" as const) : idx === 10 ? ("stopped" as const) : ("waiting" as const),
    })),
  ];
  render(
    <SwarmHoneycombGraph
      workers={workers}
      overview={{
        version: 1,
        goal: { title: "Parity" },
        tasks: names.map((name, idx) => ({
          id: `t-${idx}`,
          title: `Task ${idx}`,
          state: idx < 9 ? ("done" as const) : idx === 9 ? ("active" as const) : ("failed" as const),
          owners: [name],
        })),
        threads: [
          {
            id: "delivery",
            title: "Cloud VM Desktop Parity Delivery",
            tasks: names.slice(0, 6).map((_, idx) => `t-${idx}`),
          },
          {
            id: "audits",
            title: "Audit follow-ups",
            tasks: names.slice(6).map((_, idx) => `t-${idx + 6}`),
          },
        ],
      }}
    />,
  );

  const pinwheels = document.querySelectorAll("svg.status-pinwheel");
  expect(pinwheels.length).toBeGreaterThanOrEqual(3);
  for (const svg of pinwheels) {
    const w = Number(svg.getAttribute("width"));
    const h = Number(svg.getAttribute("height"));
    expect(w).toBeGreaterThan(0);
    expect(w).toBeLessThanOrEqual(12);
    expect(h).toBeGreaterThan(0);
    expect(h).toBeLessThanOrEqual(12);
  }

  const hex = screen.getByTestId("swarm-honeycomb-group-delivery");
  fireEvent.click(hex);
  expect(hex.getAttribute("data-selected")).toBe("true");
  expect(screen.getByTestId("swarm-honeycomb-detail").textContent).toContain(
    "Cloud VM Desktop Parity Delivery",
  );

  fireEvent.click(screen.getByRole("button", { name: /zoom in/i }));
  expect(screen.getByTestId("swarm-honeycomb-group-delivery").getAttribute("data-selected")).toBe(
    "true",
  );
  expect(screen.getByTestId("swarm-honeycomb-detail")).toBeTruthy();
});

it("gives labels back what fitting the drawing into a narrow panel takes from them, up to what a hexagon holds", async () => {
  const { labelUnits } = await import("./SwarmHiveGraph");
  expect(labelUnits(1)).toBe(12);
  expect(labelUnits(2)).toBe(12);
  expect(labelUnits(0.85) * 0.85).toBeCloseTo(12);
  expect(labelUnits(0.8) * 0.8).toBeCloseTo(12);
  expect(labelUnits(0.4)).toBe(15);
  expect(labelUnits(0)).toBe(12);
});

it("writes the machine under a worker that is not on this computer, in both drawings", () => {
  const workers = [worker("coordinator"), worker("ui"), worker("far")];
  const placeOf = (each: SwarmWorker) => (each.name === "far" ? "Machine · Build box in the back room" : null);
  const { unmount } = render(<SwarmHiveGraph workers={workers} messages={[]} placeOf={placeOf} />);
  // Cut to fit, whole on pointing at it.
  expect(screen.getByTestId("swarm-hive-place-far").textContent).toMatch(/^Build box/);
  expect(screen.getByTestId("swarm-hive-node-far").querySelector("title")!.textContent).toContain("Build box in the back room");
  expect(screen.queryByTestId("swarm-hive-place-ui")).toBeNull();
  unmount();

  render(<SwarmHoneycombGraph workers={workers} placeOf={placeOf} threads={[{ id: "th", title: "Stream", status: "active", ownerWorkers: ["far"], messageSeqs: [] } as never]} />);
  const cell = screen.getByTestId("swarm-honeycomb-cell-far");
  expect(cell.querySelector("title")!.textContent).toContain("Build box in the back room");
  fireEvent.click(cell.closest("[data-testid^=swarm-honeycomb-group-]")!);
  expect(screen.getByTestId("swarm-honeycomb-detail").textContent).toContain("Machine · Build box in the back room");
});
