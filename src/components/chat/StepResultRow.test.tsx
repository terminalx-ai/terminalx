import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { parseStepResult } from "@/lib/stepResult";
import { FoldedJson, StepResultRow } from "./StepResultRow";

afterEach(cleanup);

const failedStep = parseStepResult(JSON.stringify({
  ok: false,
  action: "script",
  intent: "Retry loading the PR page",
  saved_to: "C:\\Users\\someone\\.gemini\\antigravity\\brain\\b15f8ee2-5363-4af9-9dba-63322c3ebccf\\outputs\\step_4.json",
  error: { code: "ACTION_FAILED", message: "page.goto(\"https://github.com/acme/app/pull/7\"): Navigation timeout of 10000ms exceeded" },
  has_screenshot: false,
}))!;

describe("StepResultRow", () => {
  it("shows a failed step as one compact row, with the details a click away", () => {
    render(<StepResultRow result={failedStep} durationMs={10_400} />);
    const row = screen.getByTestId("step-result");
    expect(row.getAttribute("data-ok")).toBe("false");
    const toggle = screen.getByRole("button", { name: /Open page/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("github.com › acme/app/pull/7");
    expect(screen.getByTestId("step-result-summary").textContent).toBe("Timed out after 10 s · 10s");
    expect(screen.queryByTestId("step-result-details")).toBeNull();
    expect(row.textContent).not.toContain("{");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const details = screen.getByTestId("step-result-details");
    expect(details.textContent).toContain("Retry loading the PR page");
    expect(details.textContent).toContain("Page didn't finish loading within 10 seconds");
    expect(details.textContent).toContain("ACTION_FAILED");
    expect(screen.getByTestId("step-result-file").textContent).toBe("step_4.json");
    const raw = screen.getByTestId("step-result-raw");
    expect(raw.tagName).toBe("DETAILS");
    expect((raw as HTMLDetailsElement).open).toBe(false);
    expect(raw.textContent).toContain("Show raw output");
    expect(raw.textContent).not.toContain("someone");
    expect(raw.textContent).not.toContain("b15f8ee2");
  });

  it("shows a text status while the step runs and a check when it worked, with its screenshot", () => {
    const ok = parseStepResult(JSON.stringify({ ok: true, action: "screenshot", url: "https://example.com/", screenshot: "data:image/png;base64,AAAA" }))!;
    const { rerender } = render(<StepResultRow result={ok} running />);
    expect(screen.getByTestId("step-result-summary").textContent).toBe("Running…");
    expect(screen.getByTestId("step-result").querySelector(".animate-spin")).toBeNull();
    rerender(<StepResultRow result={ok} />);
    expect(screen.getByTestId("step-result").getAttribute("data-ok")).toBe("true");
    expect(screen.getByTestId("step-result-summary").textContent).toBe("Screenshot taken");
    fireEvent.click(screen.getByRole("button", { name: /Take screenshot/ }));
    expect(screen.getByRole("img", { name: "Screenshot of example.com" }).getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });
});

describe("FoldedJson", () => {
  it("folds JSON longer than 12 lines and opens it on request", () => {
    const json = JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, i])), null, 2);
    render(<FoldedJson json={json} />);
    const pre = screen.getByTestId("folded-json");
    expect(pre.textContent!.split("\n").length).toBe(12);
    fireEvent.click(screen.getByRole("button", { name: "Show all 22 lines" }));
    expect(pre.textContent!.split("\n").length).toBe(22);
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
  });

  it("shows short JSON whole, with no toggle", () => {
    render(<FoldedJson json={'{\n  "a": 1\n}'} />);
    expect(screen.getByTestId("folded-json").textContent).toBe('{\n  "a": 1\n}');
    expect(screen.queryByRole("button")).toBeNull();
  });
});
