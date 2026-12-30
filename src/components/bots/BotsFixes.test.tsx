import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));

import type { Bot } from "@/types/bots";
import type { BotFix, BotFixList } from "@/types/botFixes";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openBots: vi.fn(),
  openNewSessionWithPrompt: vi.fn(),
  openUrl: vi.fn(async () => undefined),
  bots: [] as Bot[],
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  invoke: mocks.invoke,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    let set = mocks.listeners.get(name);
    if (!set) {
      set = new Set();
      mocks.listeners.set(name, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
}));
vi.mock("@/lib/bots", () => ({ useBotStore: () => ({ loaded: true, bots: mocks.bots, revision: 1, unreadable: 0, error: null, templates: null }) }));
vi.mock("@/lib/sessions", () => ({
  openBots: mocks.openBots,
  openNewSessionWithPrompt: mocks.openNewSessionWithPrompt,
  openWelcome: vi.fn(),
  useSessionStore: () => ({ view: "bots" }),
}));
vi.mock("@/lib/experimentalSettings", () => ({ useExperimentalSettings: () => ({ bots: true }) }));
vi.mock("@/components/machines/MachineHostError", () => ({
  MachineHostError: ({ error, onRestarted }: { error: string; onRestarted: () => void }) => (
    <div role="alert">{error}<button type="button" onClick={onRestarted}>Restart runtime</button></div>
  ),
}));

const { BotsFixes } = await import("./BotsFixes");
const { BotsFrame } = await import("./BotsFrame");
const { getBotsPage, resetBotsPageForTests } = await import("@/lib/botsPage");
const { filesChangedLabel, fixStateWord, formatBotNames, needsYouNote, openFixCount, suggestedNote } = await import("@/lib/botFixes");

const baseBot = (id: string, name: string): Bot => ({
  id, slug: name.toLowerCase(), name, roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac",
  reportsTo: "owner", worksIn: ["personal"], created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z",
});

const atlas = baseBot("b-atlas", "Atlas");
const sentry = baseBot("b-sentry", "Sentry");

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const makeFix = (id: string, extra: Partial<BotFix> = {}): BotFix => ({
  id,
  title: `Fix ${id}`,
  summary: "One sentence explaining the recurring friction and proposed fix.",
  project: "terminalx",
  bots: ["Atlas"],
  occurrences: 2,
  minutesLost: 8,
  state: "suggested",
  diffPreview: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
  filesChanged: ["src/a.ts", "src/b.ts"],
  prUrl: null,
  createdAt: hoursAgo(6),
  updatedAt: hoursAgo(2),
  ...extra,
});

const sampleList = (): BotFixList => ({
  revision: 3,
  unreadable: 0,
  fixes: [
    makeFix("fix-1", {
      title: "Cache cargo target across worktrees",
      summary: "Fresh worktrees rebuild every workspace crate from scratch.",
      bots: ["Atlas", "Sentry"],
      occurrences: 4,
      minutesLost: 18,
      state: "needs_you",
      filesChanged: ["scripts/worktree.sh", "Cargo.toml"],
      updatedAt: hoursAgo(1),
    }),
    makeFix("fix-2", {
      title: "Skip flaky webkit cold start",
      summary: "WebKit layout checks time out on the first cold launch.",
      bots: ["Atlas"],
      occurrences: 2,
      minutesLost: 6,
      state: "suggested",
      updatedAt: hoursAgo(3),
    }),
    makeFix("fix-3", {
      title: "Pin offline pnpm store path",
      summary: "Offline installs miss the shared cache when HOME changes.",
      bots: ["Sentry"],
      occurrences: 3,
      minutesLost: 9,
      state: "in_review",
      prUrl: "https://github.com/acme/terminalx/pull/88",
      updatedAt: hoursAgo(5),
    }),
    makeFix("fix-4", {
      title: "Ignore stale lockfile warning",
      summary: "Old workspace lockfiles noisy-warn on startup.",
      bots: ["Atlas"],
      occurrences: 2,
      state: "applied",
      updatedAt: hoursAgo(24),
    }),
    makeFix("fix-5", {
      title: "Dismissed old check",
      summary: "No longer relevant.",
      bots: ["Atlas"],
      occurrences: 1,
      state: "dismissed",
      updatedAt: hoursAgo(48),
    }),
  ],
});

let currentList: BotFixList | Error;

function route(command: string) {
  switch (command) {
    case "bot_fixes":
      return currentList instanceof Error ? Promise.reject(currentList) : Promise.resolve(currentList);
    case "bot_fix_dismiss":
      return Promise.resolve({ fix: makeFix("fix-1", { state: "dismissed" }) });
    case "bot_fix_apply":
      return Promise.resolve({ fix: makeFix("fix-1", { state: "in_review" }) });
    case "bot_handoffs":
      return Promise.resolve({ revision: 1, handoffs: [], waitingMessages: 0, unreadable: 0 });
    default:
      return Promise.reject(new Error(`unexpected ${command}`));
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-28T12:00:00Z") });
  mocks.listeners.clear();
  mocks.bots = [atlas, sentry];
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(route);
  mocks.openBots.mockClear();
  mocks.openNewSessionWithPrompt.mockClear();
  mocks.openUrl.mockClear();
  resetBotsPageForTests();
  currentList = sampleList();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("botFixes formatting helpers", () => {
  it("formats Needs you notes, suggested lines, file counts, bot names and state words", () => {
    expect(formatBotNames(["b-atlas", "Sentry"], [atlas, sentry])).toBe("Atlas and Sentry");
    expect(needsYouNote({ bots: ["Atlas", "Sentry"], occurrences: 4, minutesLost: 18 }, [atlas, sentry]))
      .toBe("Stopped Atlas and Sentry 4 times, about 18 minutes");
    expect(needsYouNote({ bots: ["Atlas"], occurrences: 1, minutesLost: null }, [atlas]))
      .toBe("Stopped Atlas once");
    expect(suggestedNote({ occurrences: 3, project: "terminalx" })).toBe("3 times · terminalx");
    expect(suggestedNote({ occurrences: 1, project: null })).toBe("Once");
    expect(filesChangedLabel(["a.ts"])).toBe("See changes · 1 file");
    expect(filesChangedLabel(["a.ts", "b.ts"])).toBe("See changes · 2 files");
    expect(fixStateWord("in_review")).toEqual({ tone: "neutral", label: "In review" });
    expect(fixStateWord("suggested")).toEqual({ tone: "attention", label: "Ready to review" });
    expect(openFixCount(sampleList().fixes)).toBe(3);
  });
});

describe("BotsFixes screen", () => {
  it("places needs_you items once in the top NeedsYou strip with plain Dismiss, filled Open pull request, and folded changes", async () => {
    render(<BotsFixes />);
    const needsYou = await screen.findByTestId("page-needs-you");
    expect(within(needsYou).getByText("Cache cargo target across worktrees")).toBeTruthy();
    expect(within(needsYou).getByText("Stopped Atlas and Sentry 4 times, about 18 minutes")).toBeTruthy();

    // Never duplicated in the Suggested list below.
    const suggested = screen.getByTestId("bots-fixes-suggested");
    expect(within(suggested).queryByText("Cache cargo target across worktrees")).toBeNull();

    // Actions: Dismiss (plain/ghost) + Open pull request (filled/secondary, NOT solid accent).
    const dismissButton = within(needsYou).getByRole("button", { name: "Dismiss" });
    const prButton = within(needsYou).getByRole("button", { name: "Open pull request" });
    expect(dismissButton.className).not.toContain("tx-control-solid");
    expect(prButton.className).toContain("tx-control");
    expect(prButton.className).not.toContain("tx-control-solid");

    // Expandable 1-sentence summary + folded See changes · 2 files disclosure (closed by default).
    fireEvent.click(within(needsYou).getByRole("button", { name: /Cache cargo target across worktrees/ }));
    expect(within(needsYou).getByText("Fresh worktrees rebuild every workspace crate from scratch.")).toBeTruthy();
    const changesToggle = within(needsYou).getByRole("button", { name: /See changes · 2 files/ });
    expect(changesToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(changesToggle);
    expect(changesToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(needsYou).getByText("scripts/worktree.sh")).toBeTruthy();
  });

  it("renders Suggested rows with StateWord tones, omits Search under 8 items, and collapses Applied fold without a subtitle", async () => {
    render(<BotsFixes />);
    const suggested = await screen.findByTestId("bots-fixes-suggested");
    expect(screen.queryByRole("searchbox")).toBeNull();

    // Dismissed item is never rendered.
    expect(screen.queryByText("Dismissed old check")).toBeNull();

    // Suggested row shows Ready to review (attention tone) and In review (neutral tone).
    expect(within(suggested).getByText("Skip flaky webkit cold start")).toBeTruthy();
    expect(within(suggested).getByText("2 times · terminalx")).toBeTruthy();
    const ready = within(suggested).getByText("Ready to review");
    expect(ready.parentElement?.querySelector(".bg-warning")).toBeTruthy();

    expect(within(suggested).getByText("Pin offline pnpm store path")).toBeTruthy();
    const inReview = within(suggested).getByText("In review");
    expect(inReview.parentElement?.querySelector(".bg-faint")).toBeTruthy();

    // Applied fold starts collapsed with count and no right-hand subtitle.
    const appliedSection = screen.getByTestId("bots-fixes-applied");
    expect(appliedSection.dataset.state).toBe("closed");
    const foldButton = within(appliedSection).getByRole("button", { name: /Applied\s*1/ });
    expect([...foldButton.querySelectorAll("span")].map((span) => span.textContent)).toEqual(["Applied", "1"]);
    fireEvent.click(foldButton);
    expect(appliedSection.dataset.state).toBe("open");
    expect(within(appliedSection).getByText("Ignore stale lockfile warning")).toBeTruthy();
  });

  it("shows Search only once there are 8 or more visible fixes", async () => {
    currentList = {
      revision: 1,
      unreadable: 0,
      fixes: Array.from({ length: 8 }, (_, index) =>
        makeFix(`fix-${index + 1}`, { title: `Recurring fix ${index + 1}`, state: "suggested" }),
      ),
    };
    render(<BotsFixes />);
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "fix 7" } });
    expect(screen.getByText("Recurring fix 7")).toBeTruthy();
    expect(screen.queryByText("Recurring fix 1")).toBeNull();
  });

  it("invokes dismiss and apply commands and reloads on bot_fixes_changed", async () => {
    render(<BotsFixes />);
    const needsYou = await screen.findByTestId("page-needs-you");
    fireEvent.click(within(needsYou).getByRole("button", { name: "Open pull request" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_fix_apply", { id: "fix-1", prUrl: null, markApplied: false }));

    fireEvent.click(within(needsYou).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_fix_dismiss", { id: "fix-1" }));

    currentList = { revision: 4, unreadable: 0, fixes: [] };
    await act(async () => {
      for (const listener of mocks.listeners.get("bot_fixes_changed") ?? []) {
        listener({ payload: { revision: 4 } });
      }
    });
    expect(await screen.findByTestId("bots-fixes-empty")).toBeTruthy();
  });

  it("shows an error notice instead of empty state when reading fixes fails", async () => {
    currentList = new Error("store unavailable");
    render(<BotsFixes />);
    expect(await screen.findByTestId("bots-fixes-error")).toBeTruthy();
    expect(screen.queryByTestId("bots-fixes-empty")).toBeNull();
  });
});

describe("BotsFrame Fixes tab", () => {
  it("renders Team | Duties | Hand-offs | Fixes | Team brief with open count when > 0", async () => {
    render(<BotsFrame tab="team" fleet={null}><div /></BotsFrame>);
    const tabs = screen.getAllByRole("radio").map((radio) => radio.getAttribute("aria-label") ?? radio.textContent?.trim());
    expect(tabs).toEqual(["Team", "Duties", "Hand-offs", expect.stringMatching(/^Fixes/), "Team brief"]);
    await waitFor(() => expect(screen.getByTestId("bots-fixes-open-count").textContent).toBe("3"));

    fireEvent.click(screen.getByTestId("bots-tab-fixes"));
    expect(getBotsPage()).toEqual({ page: "fixes" });
  });

  it("hides the Fixes open count when there are zero open fixes", async () => {
    currentList = { revision: 1, unreadable: 0, fixes: [makeFix("fix-a", { state: "applied" })] };
    render(<BotsFrame tab="team" fleet={null}><div /></BotsFrame>);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_fixes"));
    expect(screen.queryByTestId("bots-fixes-open-count")).toBeNull();
  });
});
