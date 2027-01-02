// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { SessionSummary } from "@mobile/data/host-api";
import { chatRows } from "@mobile/data/session-list";
import { SessionListRow } from "./SessionListRow";
import { stage } from "./testing/kit";

vi.mock("react-native", () => import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("./notifications/SessionNotifications", () => ({ MutedMark: () => null, useSessionOverride: () => undefined }));

const page = stage();

const show = async (fields: Partial<SessionSummary>) => {
  const [row] = chatRows([{ id: "s1", title: "Fix the login timeout", project: "app", worktree: "", modified: "", branch: "fix/login", tabs: [{ id: "t1", harness: "claude", status: "idle" }], ...fields }]);
  await page.show(<SessionListRow row={row} hostId="h" first last onOpen={() => undefined} />);
  const button = page.container.querySelector('[data-testid="session-row-s1"]')!;
  return { spoken: button.getAttribute("aria-label")!, bot: page.container.querySelector('[data-testid="session-row-bot-s1"]') };
};

it("shows the bot that started a session by its face and name, and VoiceOver says it", async () => {
  const row = await show({ bot: { id: "b1", name: "Atlas", roleTemplateId: "cto" } });
  expect(row.bot?.textContent).toBe("Atlas");
  expect(row.bot?.querySelector('[data-icon="Compass"]')).not.toBeNull();
  expect(row.spoken).toBe("Fix the login timeout, No changes, Started by Atlas, branch fix/login");
});

it("says of a bot's own chat whose it is", async () => {
  const row = await show({ bot: { id: "b1", name: "Atlas", roleTemplateId: "cto", chat: true } });
  expect(row.spoken).toContain("Chat of Atlas");
});

it("stays as it was for a session no bot started, or a computer that does not say", async () => {
  const row = await show({});
  expect(row.bot).toBeNull();
  expect(row.spoken).toBe("Fix the login timeout, No changes, branch fix/login");
});
