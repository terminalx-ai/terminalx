// Use the nearest material corner for controls, keeping tiny details and
// bespoke artwork. Run from the root with node scripts/codemods/radii.mjs.
import { readFileSync, writeFileSync } from "node:fs";
import { collectTsxFiles } from "./type-scale.mjs";

const radius = new Map([
  [4, "xs"], [5, "sm"], [6, "sm"], [7, "sm"], [8, "md"], [9, "md"],
  [10, "lg"], [11, "lg"], [12, "lg"], [14, "xl"], [16, "xl"], [18, "composer"],
]);

for (const file of collectTsxFiles(["src"])) {
  const source = readFileSync(file, "utf8");
  const output = source.replace(/\b(rounded(?:-[trblse]{1,2})?)-\[(\d+)px\]/g, (original, edge, px) =>
    radius.has(Number(px)) ? `${edge}-${radius.get(Number(px))}` : original);
  if (source !== output) writeFileSync(file, output);
}
