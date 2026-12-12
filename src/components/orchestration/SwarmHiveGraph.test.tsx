import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { SwarmHoneycombGraph } from "./SwarmHiveGraph";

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
  const svg = screen.getByRole("img", { name: "Swarm hive honeycomb grid" });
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
  expect(svg.style.maxHeight).toBe("26rem");

  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
  expect(svg.style.width).toBe("100%");
  expect(svg.style.maxHeight).toBe("20rem");
});

it("avoids orphan trailing digits in hex titles, shows handle labels, puts retired workers in Other, and draws message beams", () => {
  const workers: SwarmWorker[] = [
    worker("coordinator"),
    { ...worker("ui-fixer"), state: "working" },
    { ...worker("qa-verifier"), state: "blocked" },
    { ...worker("retired-a"), state: "killed" },
  ];
  const overview = {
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
      timestamp: "2026-12-11T10:00:00Z",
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
        { seq: 1, sender: "env", text: "@coordinator clippy failed on windows", timestamp: "2026-12-11T10:00:00Z" },
      ]}
      overview={{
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
