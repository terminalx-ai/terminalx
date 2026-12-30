import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExternalMcpStatusView, SignInRequest } from "@/lib/externalMcp";
import { setExternalMcpStatus } from "@/lib/externalMcpStatus";
import { expectSignIn, resetConnectDialogForTests } from "@/lib/outsideApps";
import { SignInRequestHost } from "./SignInRequestHost";

const { invoke, heard } = vi.hoisted(() => ({ invoke: vi.fn(), heard: { tell: null as null | (() => void) } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_event: string, told: () => void) => { heard.tell = told; return () => {}; }) }));

const request = (over: Partial<SignInRequest> = {}): SignInRequest => ({ id: "r1", clientName: "ChatGPT", goesTo: { kind: "website", name: "chatgpt.com" }, outside: true, numbers: [17, 42, 88], expiresAt: Math.floor(Date.now() / 1000) + 300, ...over });
let status: ExternalMcpStatusView;
beforeEach(() => {
  status = { running: true, tunnelRunning: true, cloudflaredAvailable: true, authorizedClients: [], recentAudit: [], signInRequests: [], settings: { enabled: true, port: 7742, readOnly: true, allowPairedMachines: false, allowCloud: false } };
  invoke.mockImplementation(async (command: string, args: { number: number | null }) => {
    if (command === "external_mcp_status") return status;
    if (command === "external_mcp_answer_sign_in") {
      status = { ...status, signInRequests: [] };
      if (args.number !== null && args.number !== 42) throw new Error("That is not the number on the sign-in page, so the app was not let in.");
      return status;
    }
    throw new Error(`unexpected ${command}`);
  });
});
afterEach(() => { cleanup(); setExternalMcpStatus(null); resetConnectDialogForTests(); invoke.mockReset(); });

const ask = async (over: Partial<SignInRequest> = {}) => {
  render(<SignInRequestHost />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("external_mcp_status"));
  expect(screen.queryByRole("dialog")).toBeNull();
  status = { ...status, signInRequests: [request(over)] };
  await act(async () => { heard.tell!(); });
  await screen.findByTestId("sign-in-request");
};
const ready = (number: string) => waitFor(() => expect((screen.getByRole("button", { name: number }) as HTMLButtonElement).disabled).toBe(false), { timeout: 2000 });

it("asks as soon as an app signs in, and lets it in with the number pressed", async () => {
  // The half second in which it takes no answer is held, so that a busy computer does not run past it.
  const real = window.setTimeout;
  let arm: (() => void) | null = null;
  const held = vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, ms?: number) => (ms === 500 ? ((arm = run), 0) : real(run, ms))) as typeof window.setTimeout);
  await ask();
  expect(screen.getByText("chatgpt.com")).toBeTruthy();
  // A click meant for what was there before does not answer.
  expect((screen.getByRole("button", { name: "42" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => arm!());
  held.mockRestore();
  await ready("42");
  fireEvent.click(screen.getByRole("radio", { name: "Start and steer work" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Also on my cloud VMs" }));
  fireEvent.click(screen.getByRole("button", { name: "42" }));
  await waitFor(() => expect(screen.queryByTestId("sign-in-request")).toBeNull());
  expect(invoke).toHaveBeenCalledWith("external_mcp_answer_sign_in", { id: "r1", number: 42, access: { work: true, machines: false, cloud: true } });
});

it("says that the app was not let in after another number", async () => {
  await ask();
  await ready("17");
  fireEvent.click(screen.getByRole("button", { name: "17" }));
  await screen.findByText("ChatGPT was not let in");
  fireEvent.click(screen.getByText("Close", { selector: "button, button *" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("refuses with Escape, and Return never lets an app in", async () => {
  await ask();
  await ready("42");
  fireEvent.keyDown(screen.getByTestId("sign-in-request"), { key: "Enter" });
  expect(invoke).not.toHaveBeenCalledWith("external_mcp_answer_sign_in", expect.anything());
  fireEvent.keyDown(screen.getByTestId("sign-in-request"), { key: "Escape" });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("external_mcp_answer_sign_in", expect.objectContaining({ number: null })));
});

it("warns about an app it does not know, whatever name it gives itself", async () => {
  await ask({ goesTo: { kind: "website", name: "chatgpt.com.example.net" } });
  expect(screen.getByText("TerminalX does not know this app")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Only look" }).getAttribute("aria-checked")).toBe("true");
});

const chosen = (name: string) => screen.getByRole("radio", { name }).getAttribute("aria-checked");

it("starts with the least access, unless the person has just been sent to that very app", async () => {
  await ask();
  expect(chosen("Only look")).toBe("true");
  cleanup();
  setExternalMcpStatus(null);
  status = { ...status, signInRequests: [] };
  expectSignIn("claudeWeb");
  await ask();
  expect(chosen("Only look")).toBe("true");
  cleanup();
  setExternalMcpStatus(null);
  status = { ...status, signInRequests: [] };
  expectSignIn("chatgptWeb");
  await ask();
  expect(chosen("Start and steer work")).toBe("true");
});

it("does not call an app that signs in over the internet one on this computer", async () => {
  await ask({ goesTo: { kind: "anotherComputer" } });
  expect(screen.getByText("an app on the computer that has the sign-in page open")).toBeTruthy();
  expect(screen.getByText("TerminalX does not know this app")).toBeTruthy();
});

it("does not take a link of the same name for the website the person was sent to", async () => {
  expectSignIn("chatgptWeb");
  await ask({ goesTo: { kind: "app", name: "chatgpt.com" } });
  expect(chosen("Only look")).toBe("true");
});
