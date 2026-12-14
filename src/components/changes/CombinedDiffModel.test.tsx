import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { buildCombinedDiffModel, type CombinedDiffFileInput } from "@/lib/diffReview";
import { useCombinedDiffModel } from "./CombinedDiffModel";

afterEach(cleanup);

it("preserves unchanged hunk and raw-line identities across progressive loads", () => {
  const inputs: CombinedDiffFileInput[] = [
    { path: "a.ts", status: "modified", before: "a\nb\n", after: "a\nc\n" },
    { path: "b.ts", status: "added", before: "", after: "b\n" },
  ];
  const { result, rerender } = renderHook(({ files, whitespace }) => useCombinedDiffModel(files, whitespace), { initialProps: { files: inputs, whitespace: false } });
  expect(buildCombinedDiffModel(inputs)).toMatchObject(result.current.model);
  const first = result.current.model.files[0];
  const lines = result.current.rawFileLinesByPath.get("a.ts");
  rerender({ files: inputs.map((file) => ({ ...file })), whitespace: false });
  expect(result.current.model.files[0]).toBe(first);
  expect(result.current.rawFileLinesByPath.get("a.ts")).toBe(lines);
  const changed = [inputs[0], { ...inputs[1], after: "new\n" }];
  rerender({ files: changed, whitespace: false });
  expect(result.current.model.files[0]).toBe(first);
  expect(result.current.rawFileLinesByPath.get("a.ts")).toBe(lines);
  expect(buildCombinedDiffModel(changed)).toMatchObject(result.current.model);
  rerender({ files: changed, whitespace: true });
  expect(result.current.model.files[0]).not.toBe(first);
  expect(result.current.rawFileLinesByPath.get("a.ts")).toBe(lines);
  expect(buildCombinedDiffModel(changed, { hideWhitespace: true })).toMatchObject(result.current.model);
});
