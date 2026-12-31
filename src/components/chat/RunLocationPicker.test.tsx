import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RunLocationPicker } from "./RunLocationPicker";

afterEach(cleanup);

describe("RunLocationPicker", () => {
  it("renders nothing for harnesses without vendor cloud support", () => {
    const { container } = render(
      <RunLocationPicker harness="gemini" onChange={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("shows Local for local Codex and switches to codex-cloud when Cloud is picked", () => {
    const onChange = vi.fn();
    render(<RunLocationPicker harness="codex" onChange={onChange} />);

    const trigger = screen.getByTestId("run-location-picker");
    expect(trigger.getAttribute("data-run-location")).toBe("local");
    expect(screen.getByTestId("run-location-picker-label").textContent).toBe("Local");

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const cloudOption = screen.getByTestId("run-location-picker-option-cloud");
    expect(cloudOption.textContent).toContain("File changes it makes stay there.");
    fireEvent.click(cloudOption);

    expect(onChange).toHaveBeenCalledWith("codex-cloud");
  });

  it("shows Cloud for claude-cloud and switches back to claude when Local is picked", () => {
    const onChange = vi.fn();
    render(<RunLocationPicker harness="claude-cloud" onChange={onChange} />);

    const trigger = screen.getByTestId("run-location-picker");
    expect(trigger.getAttribute("data-run-location")).toBe("cloud");
    expect(screen.getByTestId("run-location-picker-label").textContent).toBe("Cloud");

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const cloudOption = screen.getByTestId("run-location-picker-option-cloud");
    expect(cloudOption.textContent).toContain("push a branch");

    const localOption = screen.getByTestId("run-location-picker-option-local");
    fireEvent.click(localOption);

    expect(onChange).toHaveBeenCalledWith("claude");
  });
});
