import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";

vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

const { addTab, send, openSettingRow } = vi.hoisted(() => ({
  addTab: vi.fn(),
  send: vi.fn(),
  openSettingRow: vi.fn(),
}));

vi.mock("@/lib/sessions", () => ({ addTab }));
vi.mock("@/lib/api", () => ({ agent: { send } }));
vi.mock("@/lib/models", () => ({
  useModels: () => [],
  prettyModelId: (id: string) => id,
  EFFORT_LABEL: { low: "Low", medium: "Medium", high: "High" },
}));
vi.mock("@/lib/settingsLinks", () => ({ openSettingRow }));

const { ReviewMenu } = await import("./ReviewMenu");

beforeEach(() => {
  localStorage.clear();
  setPrefs({ reviewModel: null, lastAgent: "claude", lastModel: { claude: "sonnet" }, lastMode: "ask" });
  addTab.mockReset();
  send.mockReset();
  openSettingRow.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("ReviewMenu (PRO-242)", () => {
  const context = {
    scopeLabel: "All changes",
    scope: "all" as const,
    target: "main",
    base: "abc1234",
    head: "def5678",
    files: [
      { path: "src/a.ts", status: "modified" as const, additions: 4, deletions: 2 },
      { path: "src/b.ts", status: "added" as const, additions: 10, deletions: 0 },
    ],
  };

  it("opens a reviewer tab with Start review and stages in composer with Edit before sending", async () => {
    addTab.mockResolvedValue({ id: "rev-tab-1" });
    send.mockResolvedValue(undefined);

    render(<ReviewMenu sessionId="sess-1" context={context} />);
    const trigger = screen.getByTestId("changes-review-menu");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const startItem = await screen.findByTestId("review-menu-start");
    expect(startItem.textContent).toContain("Start review");
    expect(startItem.textContent).toContain("Opens a reviewer tab over All changes (2 files)");
    fireEvent.click(startItem);

    await waitFor(() => expect(addTab).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith("sess-1", "rev-tab-1", expect.stringContaining("All changes against main"));

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("review-menu-preferences"));
    expect(openSettingRow).toHaveBeenCalledWith("defaultModels.reviewModel");
  });
});
