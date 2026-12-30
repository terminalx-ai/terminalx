import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExternalMcpStatusView } from "@/lib/externalMcp";
import { setExternalMcpStatus } from "@/lib/externalMcpStatus";
import { openConnectDialog, resetConnectDialogForTests, type LocalAppView } from "@/lib/outsideApps";
import { ConnectAppHost } from "./ConnectAppDialog";

const { invoke, openUrl, copied } = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn(async (_url: string) => {}), copied: [] as string[] }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/lib/clipboard", () => ({ copyText: async (text: string) => { copied.push(text); } }));

const ADDRESS = "https://quiet-river.trycloudflare.com/mcp";
let status: ExternalMcpStatusView;
let apps: LocalAppView[];
let online: () => Promise<ExternalMcpStatusView>;

beforeEach(() => {
  apps = [
    { app: "chatgpt", installed: true, file: "~/.codex/config.toml", connection: "none" },
    { app: "claudeDesktop", installed: true, file: "~/claude.json", connection: "none" },
    { app: "claudeCode", installed: false, file: "~/.claude.json", connection: "none" },
    { app: "cursor", installed: true, file: "~/.cursor/mcp.json", connection: "theirOwn" },
  ];
  status = { running: false, tunnelRunning: false, cloudflaredAvailable: true, authorizedClients: [], recentAudit: [], settings: { enabled: false, port: 7742, readOnly: true, allowPairedMachines: false, allowCloud: false } };
  online = async () => (status = { ...status, running: true, tunnelRunning: true, addressAnswers: true, effectiveUrl: ADDRESS });
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "external_mcp_status") return status;
    if (command === "outside_apps_list") return apps;
    if (command === "external_mcp_go_online") return online();
    if (command === "outside_apps_connect") {
      if (args.app === "cursor") throw new Error("~/.cursor/mcp.json already has a server named “terminalx” that TerminalX did not add, so it was left as it is.");
      apps = apps.map((app) => (app.app === args.app ? { ...app, connection: "connected", access: args.access as LocalAppView["access"] } : app));
      return apps.find((app) => app.app === args.app);
    }
    if (command === "outside_apps_disconnect") { apps = apps.map((app) => (app.app === args.app ? { ...app, connection: "none", access: null } : app)); return apps[0]; }
    throw new Error(`unexpected ${command}`);
  });
});
afterEach(() => { cleanup(); resetConnectDialogForTests(); setExternalMcpStatus(null); invoke.mockReset(); openUrl.mockClear(); copied.length = 0; });

const open = async () => {
  render(<ConnectAppHost />);
  act(() => openConnectDialog());
  await waitFor(() => expect(screen.getByRole("radio", { name: "ChatGPT app and Codex" }).getAttribute("aria-checked")).toBe("true"));
};
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

it("connects an app on this computer with one press", async () => {
  await open();
  expect(screen.queryByRole("radio", { name: "Claude Code" })).toBeNull();
  press("Connect");
  await screen.findByText("ChatGPT app and Codex can use TerminalX");
  expect(invoke).toHaveBeenCalledWith("outside_apps_connect", { app: "chatgpt", access: { work: true, machines: false, cloud: false } });
  expect(invoke).not.toHaveBeenCalledWith("external_mcp_go_online", expect.anything());
  expect(screen.getByText(/Quit ChatGPT and open it again/)).toBeTruthy();
});

it("gives an app only the access that was chosen", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "Claude app" }));
  fireEvent.click(screen.getByRole("radio", { name: "Only look" }));
  press("Connect");
  await screen.findByText("Claude app can use TerminalX");
  expect(invoke).toHaveBeenCalledWith("outside_apps_connect", { app: "claudeDesktop", access: { work: false, machines: false, cloud: false } });
});

it("says why an app could not be connected and stays open", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "Cursor" }));
  press("Connect");
  expect((await screen.findByRole("alert")).textContent).toContain("that TerminalX did not add");
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
});

it("takes a web app from address to connected, opening the app with everything filled in", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "Claude" }));
  press("Connect");
  fireEvent.click(await screen.findByRole("button", { name: "Open Claude" }));
  await waitFor(() => expect(openUrl).toHaveBeenCalledWith(`https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=TerminalX&connectorUrl=${encodeURIComponent(ADDRESS)}`));
  await screen.findByText("Waiting for the sign-in");
  act(() => setExternalMcpStatus({ ...status, authorizedClients: [{ clientId: "c", clientName: "Claude", scopes: ["mcp:read"], createdAt: Math.floor(Date.now() / 1000) + 1, accessExpiresAt: 0 }] }));
  await screen.findByText("Claude is connected.");
});

it("does not take an app that was connected before for the new one", async () => {
  status = { ...status, authorizedClients: [{ clientId: "old", clientName: "Claude", scopes: ["mcp:read"], createdAt: 100, accessExpiresAt: 0 }] };
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "Claude" }));
  press("Connect");
  await screen.findByRole("button", { name: "Open Claude" });
  expect(screen.queryByText("Claude is connected.")).toBeNull();
});

it("hands Grok Bot a message and copies it too", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "Grok Bot" }));
  press("Connect");
  fireEvent.click(await screen.findByRole("button", { name: "Open Grok Bot" }));
  await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
  const link = new URL(openUrl.mock.calls[0]![0]);
  expect(link.protocol).toBe("grokbot:");
  expect(link.searchParams.get("text")).toContain(ADDRESS);
  expect(copied).toEqual([link.searchParams.get("text")]);
});

it("says when the address does not answer, and tries again", async () => {
  const works = online;
  online = async () => { throw new Error("it does not answer yet"); };
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "ChatGPT" }));
  press("Connect");
  expect((await screen.findByRole("alert")).textContent).toContain("does not answer yet");
  online = works;
  press("Try again");
  fireEvent.click(await screen.findByRole("button", { name: "Copy address and open ChatGPT" }));
  await waitFor(() => expect(copied).toEqual([ADDRESS]));
});

it("shows how to install what makes the address, and goes on once it is there", async () => {
  status = { ...status, cloudflaredAvailable: false };
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "ChatGPT" }));
  press("Connect");
  await screen.findByText(/It is not installed yet/);
  expect(invoke).not.toHaveBeenCalledWith("external_mcp_go_online", expect.anything());
  status = { ...status, cloudflaredAvailable: true };
  press("I have installed it");
  await screen.findByRole("button", { name: "Copy address and open ChatGPT" });
});

it("disconnects a connected app", async () => {
  apps = apps.map((app) => (app.app === "claudeDesktop" ? { ...app, connection: "connected", access: { work: true, machines: false, cloud: false } } : app));
  await open();
  fireEvent.click(screen.getByRole("radio", { name: /Claude app/ }));
  press("Disconnect");
  await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());
  expect(invoke).toHaveBeenCalledWith("outside_apps_disconnect", { app: "claudeDesktop" });
});

it("needs no mouse: Return connects, and the arrow keys choose another app", async () => {
  await open();
  const connect = screen.getByRole("button", { name: "Connect" });
  await waitFor(() => expect(document.activeElement).toBe(connect));
  // A Return still held down from the command palette is stopped before it presses the button.
  expect(fireEvent.keyDown(connect, { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(connect, { key: "Enter" })).toBe(true);
  fireEvent.keyDown(screen.getByRole("radio", { name: "ChatGPT app and Codex" }), { key: "ArrowDown" });
  expect(screen.getByRole("radio", { name: "Claude app" }).getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Claude app" }));
});
