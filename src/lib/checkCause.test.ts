import { expect, it } from "vitest";
import { causeOfLog } from "./checkCause";

const line = (text: string) => `test\tRun tests\t2026-01-01T00:00:00.0000000Z ${text}`;

it("names the failed test rather than the wrap-up line after it", () => {
  expect(causeOfLog([line("✓ setup runs once [12.41ms]"), line("\x1b[31m✗\x1b[0m stops when archived [5003.22ms]"), line("##[error]Process completed with exit code 1.")].join("\n"))).toBe("stops when archived");
});

it("falls back to a marked error, then to a compiler's own", () => {
  expect(causeOfLog(line("##[error]Resource not accessible by integration"))).toBe("Resource not accessible by integration");
  expect(causeOfLog(line("src/app.ts(4,2): error TS2304: Cannot find name 'x'."))).toBe("src/app.ts(4,2): error TS2304: Cannot find name 'x'.");
});

it("says nothing when the log names no cause", () => {
  expect(causeOfLog([line("##[error]Process completed with exit code 1."), line("0 errors")].join("\n"))).toBeNull();
});
