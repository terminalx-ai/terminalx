import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const { ConnectJira, jiraSiteProblem, jiraFormProblem } = await import("./ConnectJira");

beforeEach(() => invoke.mockReset());
afterEach(cleanup);

const fill = (site: string, email: string, token: string) => {
  fireEvent.change(screen.getByRole("textbox", { name: "Jira site" }), { target: { value: site } });
  fireEvent.change(screen.getByLabelText("Jira e-mail"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Jira API token"), { target: { value: token } });
};

describe("Connect Jira", () => {
  it("takes only an https site with nothing after it, as the app checks it", () => {
    for (const site of ["https://acme.atlassian.net", " https://acme.atlassian.net/ ", "https://jira.example.com:8443"]) expect(jiraSiteProblem(site), site).toBeNull();
    expect(jiraSiteProblem("")).toBe("Enter your Jira site.");
    expect(jiraSiteProblem("acme.atlassian.net")).toContain("https://your-domain.atlassian.net");
    expect(jiraSiteProblem("http://acme.atlassian.net")).toBe("The Jira site must start with https://.");
    expect(jiraSiteProblem("https://kim:secret@acme.atlassian.net")).toContain("user name or password");
    for (const site of ["https://acme.atlassian.net/jira", "https://acme.atlassian.net/?x=1", "https://acme.atlassian.net/#top"]) expect(jiraSiteProblem(site), site).toContain("without a path");
    for (const site of ["https://127.0.0.1", "https://[::1]", "https://localhost", "https://jira.local", "https://jira.corp.internal"]) expect(jiraSiteProblem(site), site).not.toBeNull();
    expect(jiraFormProblem("https://acme.atlassian.net", "kim", "t")).toContain("e-mail");
    expect(jiraFormProblem("https://acme.atlassian.net", "kim@example.com", " ")).toBe("Enter an API token.");
    expect(jiraFormProblem("https://acme.atlassian.net", "kim@example.com", "t")).toBeNull();
  });

  it("says what is wrong and sends nothing until the form is right", async () => {
    render(<ConnectJira onConnected={vi.fn()} />);
    expect(screen.getByText("See, edit and create your Jira Cloud issues, and start sessions from them.")).toBeTruthy();
    fill("http://acme.atlassian.net", "kim@example.com", "token");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The Jira site must start with https://.");
    expect((screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("connects with the details trimmed, and shows what Jira said when it refuses them", async () => {
    const onConnected = vi.fn();
    invoke.mockRejectedValueOnce("Jira did not accept the e-mail and API token. Check them in Settings → Connections.");
    render(<ConnectJira onConnected={onConnected} />);
    fill(" https://acme.atlassian.net ", " kim@example.com ", " secret-token ");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toContain("did not accept the e-mail and API token");
    expect(invoke).toHaveBeenCalledWith("jira_set_credentials", { site: "https://acme.atlassian.net", email: "kim@example.com", token: "secret-token" });
    expect(onConnected).not.toHaveBeenCalled();

    const status = { connected: true, site: "https://acme.atlassian.net", email: "kim@example.com", viewer: "Kim" };
    invoke.mockResolvedValueOnce(status);
    fill("https://acme.atlassian.net", "kim@example.com", "secret-token");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(status));
    // The token is not kept in the form once sent.
    expect((screen.getByLabelText("Jira API token") as HTMLInputElement).value).toBe("");
  });
});
