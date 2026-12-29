// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const craft = readFileSync(new URL("./craft.css", import.meta.url), "utf8");

it("keeps the material of a control in a layer, so that a focus ring and a fill of its own win over it", () => {
  const layered = /@layer components \{\n([\s\S]*?)\n\}/.exec(craft)?.[1] ?? "";
  for (const rule of [".tx-control {", ".tx-control:hover", ".tx-control:active", ".tx-control-solid {"]) {
    expect(layered).toContain(rule);
    expect(craft.replace(layered, "")).not.toContain(rule);
  }
});

it("has no rule for a tooltip's state here: one that animates while it closes takes the Escape of the dialog under it", () => {
  expect(craft).not.toContain("instant-open");
});
