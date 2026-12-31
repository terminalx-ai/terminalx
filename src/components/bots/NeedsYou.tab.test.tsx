import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/types/bots";
import type { NeedsYouEntry } from "@/types/botItems";
import type { SessionEntry } from "@/types/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { NeedsYouRow } = await import("./NeedsYou");
const sessions = await import("@/lib/sessions");
const { getTerminalState, setSelectedAgent } = await import("@/lib/terminal");
const { resolveSessionTab } = await import("@/lib/visibleTab");

const now = "2026-11-21T09:00:00Z";
const bot: Bot = { id: "b1", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", harness: "codex", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: now, modified: now } as Bot;
const tab = (id: string) => ({ id, harness: "codex", model: "", permissionMode: "auto", status: "waiting", created: now, modified: now });
const release = { id: "s1", projectPath: "/repo", cwd: "/repo", title: "Release", created: now, modified: now, pinned: false, archived: false, worktreeRemoved: false, activeTab: "first", tabs: [tab("first"), tab("asks")] } as SessionEntry;
const at = { botId: "b1", at: now, sessionId: "s1", tabId: "asks", requestId: "r1", sessionTitle: "Release" };
const question: NeedsYouEntry = { ...at, kind: "agentQuestion", questions: [{ question: "Which database?", options: [{ label: "Main" }] }] } as NeedsYouEntry;
const permission: NeedsYouEntry = { ...at, kind: "permission", tool: "Bash", what: "`git push`", detail: "git push", cut: true, options: ["allow", "deny"] };

/** The tab a session's view shows, as the view works it out. */
const shownTab = () => resolveSessionTab({ requested: getTerminalState().selected.s1, agentIds: release.tabs.map((entry) => entry.id), activeTab: release.activeTab, terminalIds: [] });

beforeEach(() => { sessions.upsertSession(release); sessions.selectSession(null); });
afterEach(() => { cleanup(); sessions.removeSessions(["s1"]); });

it.each([["a question", question], ["a permission", permission]] as const)("opens the session of %s on the tab that asks, not on the one it was left on", (_what, entry) => {
  setSelectedAgent("s1", "first");
  render(<NeedsYouRow bot={bot} entry={entry} />);
  act(() => { fireEvent.click(screen.getByTestId("needs-you-open")); });
  expect(sessions.getSessionStore().selectedSessionId).toBe("s1");
  expect(shownTab()).toEqual({ kind: "agent", id: "asks" });
});
