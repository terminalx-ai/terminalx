import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { AgentIdleSettings, idleLimitLabel } = await import("./AgentIdleSettings");

let saved = 60;
let refuse: string | null = null;

beforeEach(() => {
  saved = 60;
  refuse = null;
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    switch (command) {
      case "agent_settings":
        return { idleStopMinutes: saved };
      case "set_agent_idle_stop_minutes":
        if (refuse) throw refuse;
        saved = args.minutes as number;
        return { idleStopMinutes: saved };
      default:
        throw new Error(`Unexpected command: ${command}`);
    }
  });
});

afterEach(cleanup);

const limit = () => screen.getByRole("combobox", { name: "Stop idle agents after" }) as HTMLSelectElement;
const shown = () => limit().selectedOptions[0].textContent;

describe("idle agent settings", () => {
  it("shows the limit the runtime reads, and saves another one", async () => {
    render(<AgentIdleSettings />);
    await waitFor(() => expect(limit().disabled).toBe(false));
    expect(shown()).toBe("1 hour");
    expect(Array.from(limit().options, (option) => option.textContent)).toEqual(["Never", "30 min", "1 hour", "2 hours", "4 hours", "8 hours", "1 day"]);

    fireEvent.change(limit(), { target: { value: "240" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("set_agent_idle_stop_minutes", { minutes: 240 }));
    await waitFor(() => expect(shown()).toBe("4 hours"));

    fireEvent.change(limit(), { target: { value: "0" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("set_agent_idle_stop_minutes", { minutes: 0 }));
    expect(saved).toBe(0);
  });

  it("goes back to what was saved when the change is refused, and says why", async () => {
    render(<AgentIdleSettings />);
    await waitFor(() => expect(limit().disabled).toBe(false));
    expect(shown()).toBe("1 hour");
    refuse = "The settings file could not be written.";
    fireEvent.change(limit(), { target: { value: "30" } });
    expect((await screen.findByRole("alert")).textContent).toBe("The settings file could not be written.");
    expect(shown()).toBe("1 hour");
    expect(saved).toBe(60);
  });

  it("names each limit as the row reads it", () => {
    expect([0, 30, 60, 120, 1440].map(idleLimitLabel)).toEqual(["Never", "30 min", "1 hour", "2 hours", "1 day"]);
  });
});
