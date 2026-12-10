import { describe, expect, it } from "vitest";
import { humanizeStepError, parseStepResult, prettyJson, redactHomePath } from "./stepResult";

const antigravity = JSON.stringify({
  ok: false,
  action: "script",
  intent: "Retry loading the GitHub PR #1869 page with domcontentloaded after initial ERR_CONNECTION_TIMED_OUT.",
  saved_to: "C:\\Users\\someone\\.gemini\\antigravity\\brain\\b15f8ee2-5363-4af9-9dba-63322c3ebccf\\browser_sandbox\\outputs\\step_4.json",
  error: { code: "ACTION_FAILED", message: "page.goto(\"https://github.com/terminalx-ai/terminalx/pull/1869\"): Navigation timeout of 10000ms exceeded" },
  has_screenshot: false,
  has_hud: true,
});

describe("parseStepResult", () => {
  it("reads an Antigravity browser step", () => {
    const step = parseStepResult(antigravity)!;
    expect(step).toMatchObject({
      ok: false,
      action: "Open page",
      intent: "Retry loading the GitHub PR #1869 page with domcontentloaded after initial ERR_CONNECTION_TIMED_OUT.",
      target: { host: "github.com", path: "terminalx-ai/terminalx/pull/1869" },
      error: { code: "ACTION_FAILED", message: "Page didn't finish loading within 10 seconds" },
      file: "step_4.json",
      screenshot: false,
    });
    expect(step.summary).toBe("Timed out after 10 s");
  });

  it("reads the same step inside a json fence", () => {
    const step = parseStepResult("```json\n" + antigravity + "\n```\n");
    expect(step?.target?.host).toBe("github.com");
    expect(step?.file).toBe("step_4.json");
  });

  it("shows the raw output prettified with the home folder and session id hidden", () => {
    const raw = parseStepResult(antigravity)!.raw;
    expect(raw.split("\n").length).toBeGreaterThan(5);
    expect(raw).not.toContain("someone");
    expect(raw).not.toContain("b15f8ee2-5363-4af9-9dba-63322c3ebccf");
    expect(raw).toContain("~\\\\.gemini\\\\antigravity\\\\brain\\\\…\\\\browser_sandbox");
  });

  it("reads a successful step with a screenshot", () => {
    const step = parseStepResult(JSON.stringify({ ok: true, action: "screenshot", intent: "Capture the dashboard", url: "https://app.example.com/dashboard", has_screenshot: true }))!;
    expect(step).toMatchObject({ ok: true, action: "Take screenshot", target: { host: "app.example.com", path: "dashboard" }, error: null, screenshot: true });
    expect(step.summary).toBe("Screenshot taken");
  });

  it.each([
    ["navigate", "Open page"],
    ["click", "Click"],
    ["type", "Type"],
    ["scroll", "Scroll"],
    ["evaluate", "Run script"],
  ])("names the %s action in plain words", (action, words) => {
    expect(parseStepResult(JSON.stringify({ ok: true, action }))?.action).toBe(words);
  });

  it("reads any JSON with ok:false and an error", () => {
    const step = parseStepResult(JSON.stringify({ ok: false, error: "net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/" }))!;
    expect(step.ok).toBe(false);
    expect(step.action).toBe("Step");
    expect(step.target).toEqual({ host: "nope.invalid", path: "", href: "https://nope.invalid/" });
    expect(step.error?.message).toBe("Couldn't find the site (address not found)");
  });

  it("reads a TerminalX browser tool result", () => {
    const step = parseStepResult('{"browserPageId":"p1","url":"https://example.com/docs/start"}', {
      name: "mcp__terminalx__browser_navigate",
      input: { action: "goto", url: "https://example.com/docs/start" },
    })!;
    expect(step).toMatchObject({ ok: true, action: "Open page", target: { host: "example.com", path: "docs/start" }, error: null });

    const failed = parseStepResult("Element @e12 not found on the page", { name: "mcp__terminalx__browser_interact", input: { action: "click", element: "@e12" }, isError: true })!;
    expect(failed).toMatchObject({ ok: false, action: "Click" });
    expect(failed.error?.message).toBe("Couldn't find that element on the page");
  });

  it("leaves other output alone", () => {
    expect(parseStepResult("plain text")).toBeNull();
    expect(parseStepResult('{"ok":true}')).toBeNull();
    expect(parseStepResult('{"files":["a.ts"]}')).toBeNull();
    expect(parseStepResult("[1,2,3]")).toBeNull();
    expect(parseStepResult("{not json")).toBeNull();
  });
});

describe("humanizeStepError", () => {
  it.each([
    ["net::ERR_CONNECTION_TIMED_OUT", "The site didn't respond (connection timed out)"],
    ["net::ERR_CONNECTION_REFUSED at http://localhost:3000", "The site refused the connection"],
    ["Timeout 5000ms exceeded.", "Timed out after 5 seconds"],
    ["locator.click: Error: strict mode violation", "locator.click: Error: strict mode violation"],
  ])("%s", (message, words) => {
    expect(humanizeStepError(message)).toBe(words);
  });
});

describe("redactHomePath", () => {
  it.each([
    ["C:\\Users\\someone\\project\\a.ts", "~\\project\\a.ts"],
    ["C:\\\\Users\\\\someone\\\\project", "~\\\\project"],
    ["/Users/someone/project/a.ts", "~/project/a.ts"],
    ["/home/someone/project", "~/project"],
    ["see https://github.com/Users/x", "see https://github.com/Users/x"],
    ["id 123e4567-e89b-12d3-a456-426614174000 done", "id … done"],
  ])("%s", (text, redacted) => {
    expect(redactHomePath(text)).toBe(redacted);
  });
});

describe("prettyJson", () => {
  it("prettifies JSON objects and arrays, fenced or not, and ignores other text", () => {
    expect(prettyJson('{"a":1,"b":[1,2]}')).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}');
    expect(prettyJson("```json\n[1]\n```")).toBe("[\n  1\n]");
    expect(prettyJson("hello")).toBeNull();
    expect(prettyJson("42")).toBeNull();
  });
});
