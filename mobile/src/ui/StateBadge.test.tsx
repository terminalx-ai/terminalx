// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { badgeLabel, credentialBadge, providerBadge, StateBadge, type BadgeState } from "./StateBadge";
import { appearance, stage } from "./testing/kit";

// PRO-542: the state word of boards 25.03 and 25.04.
vi.mock("react-native", () => import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());

const page = stage();
const pill = () => page.byId("badge")!;

it.each([
  ["connected", "Connected", "#62d991"],
  ["ready", "Ready to use", "#62d991"],
  ["available", "Available", "#62d991"],
  ["attention-required", "Needs attention", "#ff7a7a"],
  ["sign-in-required", "Sign-in required", "#f2b95a"],
  ["not-connected", "Not connected", "#ababab"],
  ["revoked", "Revoked", "#ababab"],
  ["not-offered", "Not offered", "#ababab"],
] as const)("draws %s as “%s”", async (state, words, color) => {
  await page.show(<StateBadge testID="badge" state={state} />);
  expect(pill().textContent).toBe(words);
  expect(badgeLabel(state)).toBe(words);
  expect(page.styleOf(pill())).toMatchObject({ flexDirection: "row", alignItems: "center" });
  // A word with its dot, never a filled badge; grey at rest is quieter still.
  expect(page.styleOf(pill()).backgroundColor).toBeUndefined();
  expect(page.styleOf(pill().firstElementChild).backgroundColor).toBe(color === "#ababab" ? "#8c8c8c" : color);
  expect(page.styleOf(pill().lastElementChild)).toMatchObject({ color, fontSize: 13, fontWeight: "500" });
});

it("uses WCAG AA darker status colours in light, and takes the light palette's grey at rest", async () => {
  appearance.scheme = "light";
  await page.show(<StateBadge testID="badge" state="connected" />);
  expect(page.styleOf(pill().firstElementChild).backgroundColor).toBe("#14532d");
  expect(page.styleOf(pill().lastElementChild).color).toBe("#14532d");
  await page.show(<StateBadge testID="badge" state="not-connected" />);
  expect(page.styleOf(pill().firstElementChild).backgroundColor).toBe("#707070");
  expect(page.styleOf(pill().lastElementChild).color).toBe("#565656");
});

const field = { name: "apiKey", kind: "secret" as const, label: "Agent37 API key" };
it.each<[string, string, boolean, number, BadgeState | null]>([
  ["a connected provider", "available", true, 1, "connected"],
  ["a provider with nothing to connect", "available", true, 0, "ready"],
  ["a provider a member can use", "available", false, 1, "available"],
  ["a provider not connected yet", "not-connected", true, 1, "not-connected"],
  ["a provider a member cannot use yet", "not-connected", false, 1, "not-connected"],
  ["a provider whose key stopped working", "attention-required", true, 1, "attention-required"],
  ["a provider that takes no new workspaces", "disabled-for-create", false, 0, "not-offered"],
  ["an availability this app does not know", "paused-by-policy", true, 1, null],
])("reads %s from the server's answer", (_what, availability, canManage, fields, expected) => {
  expect(providerBadge({ availability, canManage, descriptor: { credentialFields: Array.from({ length: fields }, () => field) } })).toBe(expected);
});

it("reads an agent login's state, and guesses nothing for one it does not know", () => {
  expect(credentialBadge("connected")).toBe("connected");
  expect(credentialBadge("sign-in-required")).toBe("sign-in-required");
  expect(credentialBadge("revoked")).toBe("revoked");
  expect(credentialBadge("disconnected")).toBe("not-connected");
  expect(credentialBadge("quarantined")).toBeNull();
});
