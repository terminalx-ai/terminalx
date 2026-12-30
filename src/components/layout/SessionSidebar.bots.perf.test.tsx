import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project, SessionEntry, TabStatus } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), drawn: [] as string[] }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
// Every row asks for its draft once each time it is drawn: that is what counts the rows a change draws again.
vi.mock("./SessionRowExtras", async (importOriginal) => {
  const real = await importOriginal<typeof import("./SessionRowExtras")>();
  return { ...real, useSessionDraft: (sessions: readonly SessionEntry[]) => { mocks.drawn.push(sessions[0].id); return real.useSessionDraft(sessions); } };
});

const { TooltipProvider } = await import("@/components/ui/tooltip");
const { ProjectRail } = await import("./ProjectRail");
const store = await import("@/lib/sessions");
const botStore = await import("@/lib/bots");
const prefs = await import("@/lib/prefs");
const experimental = await import("@/lib/experimentalSettings");

const PROJECTS = 10;
const BOTS = 10;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 20) + minute * 60_000).toISOString();
const projects: Project[] = Array.from({ length: PROJECTS }, (_, i) => ({ path: `/repos/p${i}`, name: `p${i}`, kind: "git" }));
const entry = (id: string, minute: number, projectPath: string, extra: Partial<SessionEntry> = {}, status: TabStatus = "idle"): SessionEntry => ({
  id, projectPath, cwd: projectPath, title: `Title ${id}`, created: at(minute), modified: at(minute), pinned: false, archived: false, worktreeRemoved: false, activeTab: `${id}-tab`,
  tabs: [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status, created: at(minute), modified: at(minute) }],
  ...extra,
});
/** 800 sessions: 200 chats of ten bots, 100 sessions those bots started in projects, and 500 of the person's own. */
const sessions: SessionEntry[] = [
  ...Array.from({ length: 200 }, (_, i) => entry(`chat-${i}`, i, `/bots/b${i % BOTS}`, { kind: "quick", bot: { id: `b${i % BOTS}`, home: i < BOTS } })),
  ...Array.from({ length: 100 }, (_, i) => entry(`started-${i}`, 200 + i, `/repos/p${i % PROJECTS}`, { branch: `work-${i}`, botStarted: { id: `b${i % BOTS}` } })),
  ...Array.from({ length: 500 }, (_, i) => entry(`own-${i}`, 300 + i, `/repos/p${i % PROJECTS}`, { branch: `own-${i}` })),
];

beforeEach(() => {
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "data_privacy_status") return { enabled: false, managed: false };
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return sessions;
    if (command === "list_harnesses" || command === "list_workspaces") return [];
    if (command === "chats_dir") return "/store/Chats";
    if (command === "bot_list") return { revision: 1, unreadable: 0, bots: Array.from({ length: BOTS }, (_, i) => ({ id: `b${i}`, slug: `bot-${i}`, name: `Bot ${i}`, roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: at(0), modified: at(0) })) };
    return undefined;
  });
  experimental.noteExperimentalSettings({ bots: true } as never);
});
afterEach(() => { cleanup(); botStore.resetBotsForTests(); experimental.resetExperimentalSettingsForTests(); });

it.each(["simple", "list"] as const)("draws only the touched rows of 800 sessions and 10 bots when one session changes, in the %s layout", async (sidebarLayout) => {
  prefs.setPrefs({ sidebarLayout, sidebarSections: Object.fromEntries(Array.from({ length: BOTS }, (_, i) => [`bot:b${i}`, "expanded"])) } as never);
  await act(async () => { await store.bootSessions(); await store.refreshEverything(); await botStore.bootBots(); });
  const noop = () => {};
  render(<TooltipProvider><ProjectRail onHide={noop} onOpenSettings={noop} onOpenAccount={noop} onOpenHome={noop} onNewSession={noop} onOpenIssues={noop} onOpenAgents={noop} onOpenAutomations={noop} onOpenSkills={noop} onSearch={noop} /></TooltipProvider>);
  await act(async () => {});
  expect(within(screen.getByTestId("bots-sidebar-section")).getAllByTestId("bot-row")).toHaveLength(BOTS);
  const measure = (change: () => void) => {
    mocks.drawn.length = 0;
    act(change);
    return { rows: [...mocks.drawn] };
  };
  const touch = (id: string, extra: Partial<SessionEntry>) => () => store.upsertSession({ ...store.getSessions().sessions.find((session) => session.id === id)!, ...extra });
  // The first change also settles what the first drawing read (workspaces, drafts), so it is not counted.
  measure(touch("own-499", { modified: at(900) }));
  const saved = measure(touch("own-499", { modified: at(901) }));
  const botTurn = measure(() => store.patchTab("chat-190", "chat-190-tab", { status: "in_progress" }));
  const ownTurn = measure(() => store.patchTab("own-498", "own-498-tab", { status: "in_progress" }));
  // Before, each of these drew all 260 rows again in the project layout, and all 700 in the flat list.
  // A project draws its own few rows again (its newest six); no other project and no bot does.
  for (const { rows } of [saved, ownTurn]) {
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(6);
  }
  expect(new Set(botTurn.rows)).toEqual(new Set(["chat-190"]));
}, 30_000);
