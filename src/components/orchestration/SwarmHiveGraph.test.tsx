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
