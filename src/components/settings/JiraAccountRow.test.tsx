import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const { JiraAccountRow } = await import("./JiraAccountRow");

beforeEach(() => invoke.mockReset());
afterEach(cleanup);

describe("Settings → Integrations → Jira", () => {
  it("shows the site and account, never a token, and disconnects", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "jira_status") return { connected: true, site: "https://acme.atlassian.net", email: "kim@example.com", viewer: "Kim Lee" };
      if (command === "jira_clear") return { connected: false };
      return undefined;
    });
    render(<JiraAccountRow />);
    const row = await screen.findByTestId("jira-row");
    await waitFor(() => expect(row.textContent).toContain("Connected to https://acme.atlassian.net as Kim Lee."));
    expect(row.textContent).toContain("TerminalX reads issues only.");
    expect(screen.queryByLabelText("Jira API token")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "jira_clear")).toBe(true));
    expect(await screen.findByLabelText("Jira API token")).toBeTruthy();
  });

  it("asks for the site, e-mail and token while not connected", async () => {
    invoke.mockResolvedValue({ connected: false });
    render(<JiraAccountRow />);
    expect(await screen.findByTestId("jira-connect-form")).toBeTruthy();
    expect(screen.getByTestId("jira-row").textContent).toContain("Not connected");
  });

  it("says the stored token can't be read, with the real error, instead of not connected", async () => {
    invoke.mockResolvedValue({
      connected: false,
      lastError: "TerminalX can't read the stored Jira token: the keychain is locked. Connect again to replace it.",
    });
    render(<JiraAccountRow />);
    const row = await screen.findByTestId("jira-row");
    await waitFor(() => expect(row.textContent).toContain("Can't read the stored token"));
    expect(row.textContent).not.toContain("Not connected");
    expect(screen.getByRole("alert").textContent).toContain("the keychain is locked");
  });

  it("shows why the status could not be read instead of not connected", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "jira_status") throw new Error("the app is not answering");
      return undefined;
    });
    render(<JiraAccountRow />);
    const row = await screen.findByTestId("jira-row");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("the app is not answering"));
    expect(row.textContent).toContain("Couldn't check");
    expect(row.textContent).not.toContain("Not connected");
  });
});
