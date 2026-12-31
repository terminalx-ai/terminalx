// A falling ceiling. Update after removing exceptions, never to admit more.
import { readFileSync, writeFileSync } from "node:fs";
import { collectTsxFiles } from "./codemods/type-scale.mjs";

const baseline = new URL("./spacing-budget.json", import.meta.url);
const counts = { halfSteps: 0, pixelRadii: 0 };
for (const file of collectTsxFiles(["src"])) {
  const source = readFileSync(file, "utf8");
  // Count layout distances, not glyph sizes or optical offsets. The two
  // compact gaps inside controls and badges are intentional.
  for (const [token] of source.matchAll(/\b(?:[mp][trblxyse]?|gap(?:-[xy])?|space-[xy])-[0-3]\.5\b/g)) {
    if (/^(?:gap|gap-x|px|py|p)-(?:0|1)\.5$/.test(token)) continue;
    counts.halfSteps++;
  }
  counts.pixelRadii += source.match(/\brounded(?:-[trblse]{1,2})?-\[[\d.]+px\]/g)?.length ?? 0;
}
const limits = JSON.parse(readFileSync(baseline, "utf8"));
for (const [metric, n] of Object.entries(counts)) {
  console.log(`${metric}: ${n} (limit ${limits[metric]})`);
  if (n > limits[metric]) process.exitCode = 1;
}
if (!process.exitCode && process.argv.includes("--tighten")) {
  writeFileSync(baseline, JSON.stringify(counts, null, 2) + "\n");
}
