import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { AccountStatus } from "@/lib/api";
import { organizationSwitchingEnabled, useOrganizationSwitchingEnabled } from "./organizationVisibilityGate";

const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, privacy: false, listeners: new Set<() => void>() }));
vi.mock("@/lib/account", () => ({ getAccount: () => ({ status: mocks.status }), subscribeAccount: (fn: () => void) => { mocks.listeners.add(fn); return () => mocks.listeners.delete(fn); } }));
vi.mock("@/lib/dataPrivacy", () => ({ privacyEnabled: () => mocks.privacy, subscribeDataPrivacy: (fn: () => void) => { mocks.listeners.add(fn); return () => mocks.listeners.delete(fn); } }));
beforeEach(() => {
  mocks.privacy = false;
  mocks.status = { state: "signed-in", identity: null, expiresAt: null, lastError: null, organizations: [{ id: "test", name: "Test", role: "member" }] };
});
afterEach(cleanup);
it("allows local membership switching without Phase 2 events or cloud capabilities", () => {
  expect(organizationSwitchingEnabled()).toBe(true);
  mocks.status.phase2Readiness = { test: [] };
  expect(organizationSwitchingEnabled()).toBe(true);
});
it("reacts to privacy and sign-out without remounting", () => {
  const { result } = renderHook(useOrganizationSwitchingEnabled);
  expect(result.current).toBe(true);
  act(() => { mocks.privacy = true; mocks.listeners.forEach((fn) => fn()); });
  expect(result.current).toBe(false);
  act(() => { mocks.privacy = false; mocks.status.state = "signed-out"; mocks.listeners.forEach((fn) => fn()); });
  expect(result.current).toBe(false);
});
