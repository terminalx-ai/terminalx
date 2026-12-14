import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@/lib/api";
import type { AgentAccount, AgentAccounts } from "@/lib/agentAccounts";
import type { HarnessInfo } from "@/types/session";
import { openPickerSection } from "@/test/agentPicker";

// The agents' model lists and the Mac's account index are read from the machine; the rest is real.
const catalog = vi.hoisted(() => ({ models: [] as ModelInfo[] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  useModels: (harness?: string) => catalog.models.filter((m) => !harness || m.harness === harness),
}));
const index = vi.hoisted(() => ({ views: {} as Record<string, AgentAccounts> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: { harness: string }) => {
    if (command !== "agent_accounts_list") throw new Error(`unexpected command ${command}`);
    if (!index.views[args.harness]) throw new Error("no index");
    return index.views[args.harness];
  }),
}));

const { SessionAgentControls } = await import("./SessionAgentControls");
const { AgentMenu } = await import("./AgentMenu");
const { forgetAgentAccounts, launchDefaults, useSessionAgent } = await import("@/lib/useSessionAgent");
const { setPrefs } = await import("@/lib/prefs");
type LaunchSettings = import("@/lib/useSessionAgent").LaunchSettings;

const HARNESSES = [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }] as HarnessInfo[];
const WORK = "0123456789abcdef";
const account = (id: string, label: string): AgentAccount => ({
  id, agent: "claude", kind: "subscription", label, email: null, plan: null, organization: null, local: id === "local", isDefault: id === "local", missing: false, addedAt: null,
});
const one: AgentAccounts = { agent: "claude", accounts: [account("local", "This Mac's login")], defaultAccount: "local", projectDefaults: {} };
const two: AgentAccounts = { agent: "claude", accounts: [account("local", "This Mac's login"), account(WORK, "work@example.com · Max")], defaultAccount: "local", projectDefaults: { "/repos/raccoon": WORK } };

/** A handoff's form: it owns its launch settings, and shows what it would send. */
function Form({ project, context }: { project: string | null; context?: "new" | "dialog" | "automation" }) {
  const [value, setValue] = useState<LaunchSettings>(launchDefaults());
  // An automation runs unattended: its form warns about Bypass in place rather than asking to confirm.
  const selection = useSessionAgent(HARNESSES, true, null, { value, onChange: setValue, bypassWarning: context === "automation" }, undefined, project);
  return (
    <>
      <SessionAgentControls selection={selection} />
      <output>{selection.accountId ?? "none"}</output>
      <span data-testid="sent-launch">{`${value.harness}/${value.model}/${value.effort ?? ""}/${value.permissionMode}`}</span>
    </>
  );
}

/** New Session's chip, as it draws from the saved preferences. */
function Chip({ project }: { project: string | null }) {
  const selection = useSessionAgent(HARNESSES, true, null, undefined, undefined, project);
  return <><AgentMenu selection={selection} /><output>{selection.accountId ?? "none"}</output></>;
}

beforeEach(() => {
  localStorage.clear();
  forgetAgentAccounts();
  index.views = {};
  catalog.models = [{ id: "opus", label: "Opus", harness: "claude", efforts: ["low", "high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null }];
});
afterEach(cleanup);

const sent = () => screen.getByRole("status").textContent;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe("the account picker in the shared launch settings (#980)", () => {
  it("is hidden with one account, and the launch names none", async () => {
    index.views.claude = one;
    render(<Form project="/repos/raccoon" />);
    await settle();
    expect(screen.queryByTitle("Account")).toBeNull();
    expect(screen.getByTitle("Agent")).toBeTruthy();
    expect(sent()).toBe("none");
  });

  it("is shown with two accounts, preselects the project's default, and launches on the one picked", async () => {
    index.views.claude = two;
    render(<Form project="/repos/raccoon" />);
    const pill = await screen.findByTitle("Account");
    expect(pill.textContent).toContain("work@example.com · Max");
    expect(sent()).toBe(WORK);
    const items = within(await openPickerSection("Account")).getAllByRole("menuitemradio");
    expect(items.map((item) => item.textContent)).toEqual(["This Mac's logindefault", "work@example.com · Max"]);
    expect(items[1].getAttribute("aria-checked")).toBe("true");
    fireEvent.click(items[0]);
    await waitFor(() => expect(sent()).toBe("local"));
    expect(screen.getByTitle("Account").textContent).toContain("This Mac's login");
  });

  it("starts outside the project on the agent's default", async () => {
    index.views.claude = two;
    render(<Form project={null} />);
    expect((await screen.findByTitle("Account")).textContent).toContain("This Mac's login");
    expect(sent()).toBe("local");
  });

  it("puts the account on New Session's chip only with several accounts", async () => {
    index.views.claude = one;
    const { unmount } = render(<Chip project="/repos/raccoon" />);
    await settle();
    expect(screen.queryByTestId("agent-account")).toBeNull();
    expect(screen.getByTestId("agent-menu").getAttribute("aria-label")).toBe("Opus High, Ask every time");
    unmount();
    forgetAgentAccounts();
    index.views.claude = two;
    render(<Chip project="/repos/raccoon" />);
    await waitFor(() => expect(screen.getByTestId("agent-account").textContent).toBe("work@example.com · Max"));
    expect(screen.getByTestId("agent-menu").getAttribute("aria-label")).toBe("Opus High on work@example.com · Max, Ask every time");
    expect(sent()).toBe(WORK);
  });
});

describe("the launch form's shared model picker", () => {
  const favourite = { provider: "codex", model: "gpt-6", effort: "medium", fast: false };
  beforeEach(() => {
    index.views.claude = one;
    catalog.models.push({ id: "gpt-6", label: "GPT-6", harness: "codex", efforts: ["low", "medium"], defaultEffort: "low", acceptsImages: true, isDefault: true, upgrade: null, description: null });
    setPrefs({ favourites: [favourite], favouritesMigrated: true });
  });

  it.each(["dialog", "automation"] as const)("in a %s form, opens Search and Favourites from the pill, and a favourite only fills the form", async (context) => {
    render(<Form project={null} context={context} />);
    await settle();
    fireEvent.click(screen.getByTestId("session-agent-pill"));
    expect(await screen.findByTestId("model-picker-search")).toBeTruthy();
    const row = screen.getByTestId("model-picker-favorite-codex-gpt-6");
    expect(row.querySelector('[data-agent-id="codex"]')).toBeTruthy();
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByTestId("sent-launch").textContent).toMatch(/^codex\/gpt-6\/medium\//));
    expect(screen.getByTitle("Agent").textContent).toBe("Codex");
    expect(screen.getByTitle("Model").textContent).toBe("GPT-6");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lists the agents with their logos under Agent, and switches the form's agent", async () => {
    render(<Form project={null} />);
    await settle();
    const agents = within(await openPickerSection("Agent")).getAllByRole("menuitem");
    expect(agents.map((item) => item.querySelector("[data-agent-id]")?.getAttribute("data-agent-id"))).toEqual(["claude", "codex"]);
    fireEvent.click(agents[1]);
    await waitFor(() => expect(screen.getByTitle("Agent").textContent).toBe("Codex"));
  });

  it("marks Bypass as a warning on the permission pill and in its menu", async () => {
    render(<Form project={null} context="automation" />);
    await settle();
    const pill = screen.getByTitle("Permissions");
    expect(pill.className).not.toContain("text-warning");
    fireEvent.click(pill);
    const bypass = await screen.findByRole("menuitemradio", { name: /Bypass permissions/ });
    expect(bypass.className).toContain("text-warning");
    fireEvent.click(bypass);
    await waitFor(() => expect(screen.getByTestId("sent-launch").textContent).toMatch(/\/bypassPermissions$/));
    expect(screen.getByTitle("Permissions").className).toContain("text-warning");
  });
});
