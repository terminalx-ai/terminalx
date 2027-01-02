import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AutoResumeControls } from "@/lib/sessionAutoResume";
import { CutOffTurnNotice } from "./CutOffTurnNotice";

afterEach(cleanup);

const automatic = (status: string) => ({ entry: { status, resumeAtMs: Date.now() + 60_000, attemptsUsed: 3, cutOff: { cause: "restarted" } }, busy: false, onCancel: vi.fn() }) as unknown as AutoResumeControls;

it.each([
  ["counts down", automatic("armed"), true],
  ["was put off", automatic("snoozed"), true],
  ["goes on at this moment", automatic("dispatching"), true],
  ["gave up", automatic("exhausted"), false],
  ["was told not to go on", automatic("cancelled"), false],
  ["has no timer", null, false],
])("has its colour only once it needs the person: %s", (_, timer, quiet) => {
  render(<CutOffTurnNotice busy={false} onContinue={vi.fn()} automatic={timer} />);
  const { classList } = screen.getByTestId("turn-cut-off");
  expect([classList.contains("tx-quiet"), classList.contains("bg-pill-waiting-bg")]).toEqual([quiet, !quiet]);
});
