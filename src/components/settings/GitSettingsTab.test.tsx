import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, preferenceDefault } from "@/lib/prefs";
import { GitSettingsTab } from "./GitSettingsTab";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  files: vi.fn(),
  write: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/configuration", () => ({
  configuration: {
    resolve: (...args: unknown[]) => mocks.resolve(...args),
    files: (...args: unknown[]) => mocks.files(...args),
    write: (...args: unknown[]) => mocks.write(...args),
  },
}));

beforeEach(() => {
  mocks.files.mockReset().mockResolvedValue([]);
  mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.resolve.mockReset().mockResolvedValue({
    registry: [],
    warnings: [],
    trust: null,
    values: {
      removeWorkspaceBehavior: {
        value: "ask",
        source: "defaults",
        locked: false,
        redacted: false,
        layers: [{ layer: "defaults", value: "ask", redacted: false }],
      },
    },
  });
});

afterEach(cleanup);

describe("GitSettingsTab", () => {
  it("loads and updates 'When removing a workspace'", async () => {
    render(<GitSettingsTab />);
    const select = (await screen.findByLabelText("When removing a workspace")) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe("ask");

    mocks.resolve.mockResolvedValueOnce({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        removeWorkspaceBehavior: {
          value: "keep",
          source: "user",
          locked: false,
          redacted: false,
          layers: [
            { layer: "defaults", value: "ask", redacted: false },
            { layer: "user", value: "keep", redacted: false },
          ],
        },
      },
    });
    fireEvent.change(select, { target: { value: "keep" } });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith(null, "user", "removeWorkspaceBehavior", "keep"));
    await waitFor(() => expect(select.value).toBe("keep"));
  });

  it("disables the control when locked by managed policy", async () => {
    mocks.resolve.mockResolvedValue({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        removeWorkspaceBehavior: {
          value: "keep",
          source: "managed",
          locked: true,
          redacted: false,
          layers: [
            { layer: "defaults", value: "ask", redacted: false },
            { layer: "managed", value: "keep", redacted: false },
          ],
        },
      },
    });
    render(<GitSettingsTab />);
    const select = (await screen.findByLabelText("When removing a workspace")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("keep"));
    expect(select.disabled).toBe(true);
    expect(screen.getByText(/Locked by managed configuration/)).toBeTruthy();
  });

  it("defaults 'Allow sessions to merge pull requests' to true and persists toggles", async () => {
    expect(preferenceDefault("allowSessionsToMergePrs")).toBe(true);
    expect(getPrefs().allowSessionsToMergePrs).toBe(true);

    render(<GitSettingsTab />);
    const toggle = (await screen.findByRole("switch", { name: "Allow sessions to merge pull requests" })) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getPrefs().allowSessionsToMergePrs).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getPrefs().allowSessionsToMergePrs).toBe(true);
  });
});
