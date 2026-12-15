import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { WorkspaceConnectionState, WorkspaceNotification } from "@terminalx/portable/workspace";
import {
  applyCloudDesktopAgentResult,
  cloudBrowserAskDetail,
  isCloudBrowserAsk,
  parseDesktopAgent,
  resetCloudDesktopAgentStore,
  useCloudDesktopAgent,
} from "./cloudBrowser";

afterEach(() => {
  resetCloudDesktopAgentStore();
});

it("reads desktop.agent and ignores anything malformed", () => {
  expect(parseDesktopAgent({ event: "desktop.agent", params: { browser: "on", driving: { agent: "Claude Code", tabTitle: "Push org events", action: "Clicking “Sign in”", actions: 6, held: false } } } as any))
    .toEqual({ browser: "on", driving: { agent: "Claude Code", tabTitle: "Push org events", action: "Clicking “Sign in”", actions: 6, held: false } });
  expect(parseDesktopAgent({ event: "desktop.agent", params: { browser: "packages-missing", driving: null } } as any)).toEqual({ browser: "packages-missing", driving: null });
  for (const params of [{ browser: "maybe", driving: null }, { browser: "on", driving: { agent: "" } }, { browser: "on", driving: "x" }]) {
    expect(parseDesktopAgent({ event: "desktop.agent", params } as any)).toBeNull();
  }
  expect(parseDesktopAgent({ event: "desktop.available", params: {} } as any)).toBeNull();
});

it("knows the browser session's card and what it asks", () => {
  expect(isCloudBrowserAsk({ toolName: "mcp__cloud_browser__open" })).toBe(true);
  expect(isCloudBrowserAsk({ toolName: "mcp__cloud_browser__click" })).toBe(false);
  expect(cloudBrowserAskDetail({ input: { url: "http://localhost:3000", plan: " Sign in ", agent: "Codex" } })).toEqual({ url: "http://localhost:3000", plan: "Sign in", agent: "Codex" });
  expect(cloudBrowserAskDetail({ input: null }).agent).toBe("The agent");
});

it("persists full desktop.agent state across remounts and clears it on link/generation reset (P0-5)", () => {
  const notifyListeners = new Set<(event: WorkspaceNotification) => void>();
  const stateListeners = new Set<(state: WorkspaceConnectionState) => void>();
  const client = {
    connection: {
      state: "connected",
      runtimeGeneration: 1,
      runtimeVersion: "1",
      capabilities: ["cloud-desktop/1"],
      authority: "manage",
      link: 1,
    } as WorkspaceConnectionState,
    onNotification(listener: (event: WorkspaceNotification) => void) {
      notifyListeners.add(listener);
      return () => { notifyListeners.delete(listener); };
    },
    onState(listener: (state: WorkspaceConnectionState) => void) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },
  };

  const first = renderHook(() => useCloudDesktopAgent(client, "cloud:org-1:ws-1"));
  expect(first.result.current).toBeNull();

  act(() => {
    for (const fn of notifyListeners) {
      fn({
        event: "desktop.agent",
        params: {
          browser: "on",
          driving: { agent: "Claude Code", tabTitle: "Checkout", action: "Clicking “Pay”", actions: 3, held: false },
        },
      });
    }
  });
  expect(first.result.current?.driving?.held).toBe(false);

  // Applying a takeControl RPC result updates state immediately.
  act(() => {
    applyCloudDesktopAgentResult(client, {
      browser: "on",
      driving: { agent: "Claude Code", tabTitle: "Checkout", action: "Clicking “Pay”", actions: 3, held: true },
    });
  });
  expect(first.result.current?.driving?.held).toBe(true);

  // Unmount and remount (e.g. switching sessions/tabs or toggling Right Panel): state survives!
  first.unmount();
  const second = renderHook(() => useCloudDesktopAgent(client, "cloud:org-1:ws-1"));
  expect(second.result.current).toEqual({
    browser: "on",
    driving: { agent: "Claude Code", tabTitle: "Checkout", action: "Clicking “Pay”", actions: 3, held: true },
  });

  // Link/generation swap clears stale state until the new link syncs.
  act(() => {
    client.connection = { ...client.connection, link: 2 } as WorkspaceConnectionState;
    for (const fn of stateListeners) fn(client.connection);
  });
  expect(second.result.current).toBeNull();
  second.unmount();
});
