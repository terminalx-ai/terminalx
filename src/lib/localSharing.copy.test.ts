import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), copy: vi.fn(async () => undefined), state: "signed-out" }));
vi.mock("@/lib/api", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copy }));
vi.mock("@/lib/account", () => ({ getAccount: () => ({ status: { state: mocks.state } }) }));

const { EMPTY_SHARE, closeSessionShare, copyShareLink, shownShareDialog } = await import("./localSharing");

beforeEach(() => {
  vi.clearAllMocks();
  closeSessionShare();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command !== "session_share_status") return null;
    if (mocks.state !== "signed-in") throw new Error("Sign in to share a session.");
    return { ...EMPTY_SHARE, links: [{ id: "l", url: "https://example.test/s/l", revoked: false, settings: { expiresAt: Date.now() + 60_000 } }] };
  });
});

it("opens Share, which offers the sign-in, when the shortcut is pressed while signed out", async () => {
  mocks.state = "signed-out";
  await copyShareLink("s1");
  expect(shownShareDialog()).toBe("s1");
  expect(mocks.copy).not.toHaveBeenCalled();
});

it("copies the live link while signed in", async () => {
  mocks.state = "signed-in";
  await copyShareLink("s1");
  expect(mocks.copy).toHaveBeenCalledWith("https://example.test/s/l");
  expect(shownShareDialog()).toBeNull();
});
