import "@testing-library/dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import {
  defaultTurnTrackForFollowUps,
  resolveTurnTrackAction,
  TurnTrackPill,
  turnTrackUsesAlternate,
} from "./TurnTrackPill";

afterEach(() => {
  cleanup();
});

describe("TurnTrackPill (PRO-611)", () => {
  it("resolves idle, queue, steer, interrupt, and alternate follow-up routing cleanly", () => {
    expect(defaultTurnTrackForFollowUps("hold")).toBe("queue");
    expect(defaultTurnTrackForFollowUps("now")).toBe("steer");
    expect(defaultTurnTrackForFollowUps(undefined)).toBe("queue");

    expect(resolveTurnTrackAction({ busy: false, track: "interrupt" })).toBe("send");
    expect(resolveTurnTrackAction({ busy: true, track: "queue" })).toBe("queue");
    expect(resolveTurnTrackAction({ busy: true, track: "steer", canSteer: true })).toBe("steer");
    expect(resolveTurnTrackAction({ busy: true, track: "steer", canSteer: false })).toBe("queue");
    expect(resolveTurnTrackAction({ busy: true, track: "interrupt" })).toBe("interrupt");

    // Alternate modifier honors TerminalX's followUpRoute semantics.
    expect(resolveTurnTrackAction({ busy: true, track: "queue", alternateModifier: true, followUps: "hold" })).toBe("interrupt");
    expect(resolveTurnTrackAction({ busy: true, track: "steer", alternateModifier: true, followUps: "now" })).toBe("queue");

    expect(turnTrackUsesAlternate("queue", "hold")).toBe(false);
    expect(turnTrackUsesAlternate("interrupt", "hold")).toBe(true);
    expect(turnTrackUsesAlternate("steer", "hold")).toBe(true);
    expect(turnTrackUsesAlternate("steer", "now")).toBe(false);
    expect(turnTrackUsesAlternate("queue", "now")).toBe(true);
  });

  it("renders Queue, Steer, and Interrupt radios and switches modes on click and arrow keys", () => {
    const onChange = vi.fn();
    const { rerender } = render(<TurnTrackPill value="queue" onChange={onChange} queuedCount={2} />);

    expect(screen.getByTestId("turn-track-pill").getAttribute("data-track")).toBe("queue");
    expect(screen.getByTestId("turn-track-queue").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("turn-track-queue-count").textContent).toBe("2");
    // Stopping the turn to send this one is "Send right away"; "Stop" only ever ends a turn.
    expect(screen.getByTestId("turn-track-interrupt").textContent).toBe("Send right away");
    expect(screen.getByTestId("turn-track-interrupt").getAttribute("title")).toBe("Stop the current turn and send this now");

    fireEvent.click(screen.getByTestId("turn-track-steer"));
    expect(onChange).toHaveBeenCalledWith("steer");

    fireEvent.click(screen.getByTestId("turn-track-interrupt"));
    expect(onChange).toHaveBeenCalledWith("interrupt");

    // ArrowRight cycles Queue -> Steer -> Interrupt -> Queue.
    onChange.mockClear();
    rerender(<TurnTrackPill value="queue" onChange={onChange} />);
    fireEvent.keyDown(screen.getByTestId("turn-track-queue"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("steer");

    onChange.mockClear();
    fireEvent.keyDown(screen.getByTestId("turn-track-queue"), { key: "ArrowLeft" });
    expect(onChange).toHaveBeenCalledWith("interrupt");
  });

  it("disables Steer and falls back to Queue when canSteer is false", () => {
    const onChange = vi.fn();
    render(
      <TurnTrackPill
        value="steer"
        onChange={onChange}
        canSteer={false}
        steerDisabledReason="Compacting context"
      />,
    );

    const steerBtn = screen.getByTestId("turn-track-steer") as HTMLButtonElement;
    expect(steerBtn.disabled).toBe(true);
    expect(steerBtn.title).toBe("Compacting context");
    expect(screen.getByTestId("turn-track-pill").getAttribute("data-track")).toBe("queue");
    expect(screen.getByTestId("turn-track-queue").getAttribute("aria-checked")).toBe("true");

    // ArrowRight skips disabled Steer and moves directly to Interrupt.
    fireEvent.keyDown(screen.getByTestId("turn-track-queue"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("interrupt");
  });
});
