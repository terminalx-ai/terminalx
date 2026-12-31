import { describe, expect, it } from "vitest";
import { buildMoveTargets, runsOnLabel } from "./helpers";

describe("where a bot runs, in words", () => {
  const targets = buildMoveTargets([{ id: "m1", label: "Studio" }] as never, null, "Desk computer");

  it("takes the name its destination has", () => {
    expect(runsOnLabel("thisMac", targets)).toBe("Desk computer");
    expect(runsOnLabel("machine:m1", targets)).toBe("Studio");
  });

  it("never shows an id it has no name for", () => {
    expect(runsOnLabel("thisMac", [])).toBe("this computer");
    expect(runsOnLabel("machine:gone", targets)).toBe("another machine");
    expect(runsOnLabel("cloud:org:ws", targets)).toBe("a cloud workspace");
  });
});
