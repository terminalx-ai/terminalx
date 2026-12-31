import { expect, it } from "vitest";
import { plainLog } from "./AnsiLog";
import { handOffText, logSteps, parseRunLog, plainLineLower } from "./CheckLogTab";

it("reads gh's job, step and timestamp columns off each line, keeping the step", () => {
  const lines = parseRunLog("test\tSet up job\t2026-11-16T10:00:00.1234567Z Runner 2.320\ntest\tRun bun test\t2026-11-16T10:00:01Z ##[error]Process completed with exit code 1.\nplain line\n");
  expect(lines).toEqual([
    { step: "Set up job", text: "Runner 2.320" },
    { step: "Run bun test", text: "##[error]Process completed with exit code 1." },
    { step: null, text: "plain line" },
  ]);
  expect(logSteps(lines)).toEqual(["Set up job", "Run bun test"]);
});

it("says what Fix errors sends from the log tab", () => {
  expect(handOffText(1)).toBe("Send the failure to the agent. The logs go in as one attachment, trimmed to 256 KB.");
  expect(handOffText(2)).toBe("Send both failures to the agent. The logs go in as one attachment, trimmed to 256 KB.");
  expect(handOffText(3)).toBe("Send all 3 failures to the agent. The logs go in as one attachment, trimmed to 256 KB.");
});

it("D6: resolves cloud check log summary without requiring local git commands", async () => {
  const { cloudCheckLogContent } = await import("./CheckLogTab");
  expect(cloudCheckLogContent({ summary: "AssertionError: expected 1 to be 2" })).toEqual({
    text: "AssertionError: expected 1 to be 2",
    truncated: false,
  });
  expect(cloudCheckLogContent({ summary: "   " })).toEqual({
    text: "",
    truncated: false,
  });
});

it("strips ANSI, gh-escaped SGR, OSC links, and control chars identically to plainLog for Find", () => {
  const samples = [
    "plain ASCII line with Mixed Case 123",
    "\x1b[31;1mERROR\x1b[0m ^[[32mPASSED^[[0m ordinary text",
    "\x1b]52;c;YWJj\x07\x1b]8;;https://example.test\x1b\\LinkText\x1b]8;;\x1b\\\x1b[2J\x1b[38;5;196mRED\x1b[0m",
    "control\x00chars\x07here\x7f and tabs\tkept",
    "^[not-sgr stays literally",
  ];
  for (const sample of samples) {
    expect(plainLineLower(sample)).toBe(plainLog(sample).toLowerCase());
  }
});
