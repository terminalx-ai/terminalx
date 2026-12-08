// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { formatGmtOffset, formatTime12h, OnyxSelect, OnyxTimePicker, OnyxTimezonePicker, parseTimeInput } from "./select";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

function ControlledDemo({
  initial = "daily",
  onChange = vi.fn(),
}: {
  initial?: string;
  onChange?: (next: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <OnyxSelect
      aria-label="Schedule cadence"
      variant="pill"
      value={value}
      onValueChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      placeholder="Choose cadence"
      options={[
        { value: "", label: "Default cadence" },
        { value: "daily", label: "Every day" },
        { value: "weekdays", label: "Weekdays" },
        { value: "locked", label: "Unavailable cadence", disabled: true },
      ]}
    />
  );
}

describe("OnyxSelect", () => {
  it("opens a custom popover menu and updates the selected value without native <select> chrome", () => {
    const onChange = vi.fn();
    const { container } = render(<ControlledDemo onChange={onChange} />);

    expect(container.querySelector("select")).toBeNull();

    const trigger = screen.getByRole("combobox", { name: "Schedule cadence" });
    expect(trigger.textContent).toContain("Every day");

    fireEvent.click(trigger);
    const weekdays = screen.getByRole("option", { name: "Weekdays" });
    fireEvent.click(weekdays);

    expect(onChange).toHaveBeenCalledWith("weekdays");
    expect(trigger.textContent).toContain("Weekdays");
  });

  it("supports empty-string sentinel options safely and marks disabled items aria-disabled", () => {
    const onChange = vi.fn();
    render(<ControlledDemo initial="" onChange={onChange} />);

    const trigger = screen.getByRole("combobox", { name: "Schedule cadence" });
    expect(trigger.textContent).toContain("Default cadence");

    fireEvent.click(trigger);
    const locked = screen.getByRole("option", { name: "Unavailable cadence" });
    expect(locked.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(locked);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("option", { name: "Every day" }));
    expect(onChange).toHaveBeenCalledWith("daily");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "Default cadence" }));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("supports keyboard open and selection via ArrowDown and Enter", () => {
    const onChange = vi.fn();
    render(<ControlledDemo initial="daily" onChange={onChange} />);

    const trigger = screen.getByRole("combobox", { name: "Schedule cadence" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const listbox = screen.getByRole("listbox");
    expect(listbox).toBeTruthy();
    const weekdays = screen.getByRole("option", { name: "Weekdays" });
    weekdays.focus();
    fireEvent.keyDown(weekdays, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith("weekdays");
  });

  it("supports character typeahead to jump to matching options", () => {
    const onChange = vi.fn();
    render(<ControlledDemo initial="daily" onChange={onChange} />);

    const trigger = screen.getByRole("combobox", { name: "Schedule cadence" });
    fireEvent.click(trigger);
    const listbox = screen.getByRole("listbox");
    fireEvent.keyDown(listbox, { key: "w" });
    expect(document.activeElement?.textContent).toBe("Weekdays");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("weekdays");
  });

  it("renders grouped options and closes cleanly on Escape without changing value", () => {
    const onChange = vi.fn();
    render(
      <OnyxSelect
        aria-label="Grouped picker"
        value="a"
        onValueChange={onChange}
        groups={[
          { label: "First", options: [{ value: "a", label: "Alpha", note: "default" }] },
          { label: "Second", options: [{ value: "b", label: "Beta" }] },
        ]}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Grouped picker" });
    fireEvent.click(trigger);
    expect(screen.getByText("First")).toBeTruthy();
    expect(screen.getByText("Second")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("focuses the first enabled option when opened in an unset placeholder state", () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    try {
      render(
        <OnyxSelect
          aria-label="Placeholder picker"
          value="__unset__"
          placeholder="Select an option"
          onValueChange={vi.fn()}
          options={[
            { value: "disabled-first", label: "Unavailable", disabled: true },
            { value: "first-enabled", label: "First available" },
            { value: "second-enabled", label: "Second available" },
          ]}
        />,
      );

      const trigger = screen.getByRole("combobox", { name: "Placeholder picker" });
      expect(trigger.textContent).toContain("Select an option");
      fireEvent.click(trigger);

      const firstEnabled = screen.getByRole("option", { name: "First available" });
      expect(document.activeElement).toBe(firstEnabled);
    } finally {
      raf.mockRestore();
    }
  });
});

describe("OnyxTimePicker & OnyxTimezonePicker", () => {
  it("formats 12-hour times, picks preset slots, and accepts custom HH:MM entry", () => {
    expect(formatTime12h("09:00")).toBe("9:00 AM");
    expect(formatTime12h("00:30")).toBe("12:30 AM");
    expect(formatTime12h("17:45")).toBe("5:45 PM");
    expect(parseTimeInput("9:15 pm")).toBe("21:15");
    expect(parseTimeInput("08:05")).toBe("08:05");
    expect(parseTimeInput("25:99")).toBeNull();

    const onChange = vi.fn();
    const { container } = render(<OnyxTimePicker aria-label="Time" value="09:00" onChange={onChange} />);
    expect(container.querySelector('input[type="time"]')).toBeNull();

    const trigger = screen.getByRole("combobox", { name: "Time" });
    expect(trigger.textContent).toContain("9:00 AM");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "10:30 AM" }));
    expect(onChange).toHaveBeenCalledWith("10:30");

    fireEvent.click(trigger);
    fireEvent.change(screen.getByRole("textbox", { name: "Custom time" }), { target: { value: "14:17" } });
    fireEvent.click(screen.getByRole("button", { name: "Set" }));
    expect(onChange).toHaveBeenCalledWith("14:17");

    // Keyboard ArrowDown + Enter navigation on time listbox
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = screen.getByRole("listbox", { name: "Time" });
    const nine = screen.getByRole("option", { name: "9:00 AM" });
    nine.focus();
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("9:30 AM");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("09:30");
  });

  it("renders inline GMT offset chip and supports ArrowDown/Enter selection from timezone search", () => {
    expect(formatGmtOffset("UTC")).toMatch(/^GMT/);
    const onChange = vi.fn();
    render(
      <OnyxTimezonePicker
        aria-label="Timezone"
        variant="inline"
        value="UTC"
        zones={["UTC", "America/New_York", "Europe/Berlin", "Asia/Tokyo"]}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Timezone" });
    fireEvent.click(trigger);
    const search = screen.getByRole("textbox", { name: "Search timezones" });
    fireEvent.change(search, { target: { value: "e" } });
    // Matches America/New_York and Europe/Berlin; ArrowDown selects Europe/Berlin and Enter commits it
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("Europe/Berlin");
  });
});
