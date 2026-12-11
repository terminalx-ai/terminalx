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
