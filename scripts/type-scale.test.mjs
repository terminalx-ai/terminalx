// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nearestTypeToken, runCodemod, transformSource, TYPE_SCALE } from "./codemods/type-scale.mjs";
import { findArbitraryTextSizes, lintTypeScale } from "./lint-type-scale.mjs";

describe("PRO-176 shared type scale, codemod and lint rule", () => {
  it("defines tokens from 3xs to 5xl with line-height, tracking and 450 weight in CSS", () => {
    const typeScaleCss = readFileSync(new URL("../src/styles/typeScale.css", import.meta.url), "utf8");
    const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

    expect(typeScaleCss).toContain("--font-weight-book: 450;");
    expect(appCss).toContain("--font-weight-book: var(--font-weight-book);");

    for (const { token } of TYPE_SCALE) {
      expect(typeScaleCss, `--type-${token}`).toContain(`--type-${token}:`);
      expect(typeScaleCss, `--type-${token}-leading`).toContain(`--type-${token}-leading:`);
      expect(typeScaleCss, `--type-${token}-tracking`).toContain(`--type-${token}-tracking:`);
      expect(appCss, `@theme --text-${token}`).toContain(`--text-${token}: var(--type-${token});`);
    }
  });

  it("maps arbitrary pixel text sizes to the nearest type scale token", () => {
    expect(nearestTypeToken(9)).toEqual({ token: "3xs", targetPx: 9, diff: 0 });
    expect(nearestTypeToken(10)).toEqual({ token: "2xs", targetPx: 10.5, diff: 0.5 });
    expect(nearestTypeToken(11)).toEqual({ token: "2xs", targetPx: 10.5, diff: 0.5 });
    expect(nearestTypeToken(12)).toEqual({ token: "xs", targetPx: 12, diff: 0 });
    expect(nearestTypeToken(12.5)).toEqual({ token: "xs", targetPx: 12, diff: 0.5 });
    expect(nearestTypeToken(13)).toEqual({ token: "xs", targetPx: 12, diff: 1 });
    expect(nearestTypeToken(14)).toEqual({ token: "sm", targetPx: 14, diff: 0 });
    expect(nearestTypeToken(15)).toEqual({ token: "sm", targetPx: 14, diff: 1 });
    expect(nearestTypeToken(16)).toEqual({ token: "base", targetPx: 16, diff: 0 });
    expect(nearestTypeToken(20)).toEqual({ token: "xl", targetPx: 20, diff: 0 });
    expect(nearestTypeToken(22)).toEqual({ token: "xl", targetPx: 20, diff: 2 });
    expect(nearestTypeToken(48)).toEqual({ token: "5xl", targetPx: 48, diff: 0 });
  });

  it("transforms TSX source and reports outliers above 1px", () => {
    const sample = `<div className="text-[11px] sm:text-[13px] text-[22px] text-xs">Hello</div>`;
    const result = transformSource(sample);
    expect(result.changed).toBe(true);
    expect(result.output).toBe(`<div className="text-2xs sm:text-xs text-xl text-xs">Hello</div>`);
    expect(result.replacements).toHaveLength(3);
    expect(result.outliers).toHaveLength(1);
    expect(result.outliers[0].from).toBe("text-[22px]");
  });

  it("lint rule rejects arbitrary text sizes and passes after running the codemod", () => {
    const dir = mkdtempSync(join(tmpdir(), "type-scale-test-"));
    try {
      const file = join(dir, "Sample.tsx");
      const testFile = join(dir, "Sample.test.tsx");
      writeFileSync(file, `export const A = () => <span className="text-[11.5px] hover:text-[13px]" />;`);
      writeFileSync(testFile, `export const B = () => <span className="text-[11px]" />;`);

      const before = lintTypeScale([dir]);
      expect(before.filesScanned).toBe(1);
      expect(before.violations).toHaveLength(2);
      expect(before.violations[0]).toMatchObject({ match: "text-[11.5px]", suggestion: "text-xs" });

      const codemodResult = runCodemod({ roots: [dir], dryRun: false });
      expect(codemodResult.filesChanged).toBe(1);
      expect(codemodResult.totalReplacements).toBe(2);

      const after = lintTypeScale([dir]);
      expect(after.violations).toHaveLength(0);
      expect(findArbitraryTextSizes(`<span className="text-[0.8rem]" />`)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces zero arbitrary Tailwind text sizes across non-test src/", () => {
    const result = lintTypeScale(["src"]);
    expect(result.filesScanned).toBeGreaterThan(100);
    expect(result.violations).toEqual([]);
  });
});
