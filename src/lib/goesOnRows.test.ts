import { describe, expect, it } from "vitest";
import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import { sessionColumn } from "@terminalx/portable/dashboard";
import type { SessionEntry, TabEntry } from "@/types/session";
import { botDoing } from "./botChats";
import { startedStateLine } from "./botRuns";
import { buildPaletteIndex } from "./commandPalette";
import { peerIsLive, peerShownStatus, peerStateWords, type PeerTab } from "./sessionTabs";
import { sidebarStatusOf } from "./sidebarView";
import { askingFor } from "@/components/dashboard/AutopilotCard";
import { sessionLine, stateFact, waitingTabLabel } from "@/components/dashboard/sessionFacts";

// A chat whose turn was cut off waits until it goes on by itself: every place that counts or calls the person says that
// it works, and once its time has run out, that it needs them.
const session = (tab: Partial<TabEntry>, extra: Partial<SessionEntry> = {}) => ({
  id: "s", projectPath: "/repo", cwd: "/repo", title: "Check the build", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", archived: false, pinned: false, worktreeRemoved: false,
  bot: { id: "b1" }, tabs: [{ id: "t", harness: "claude", model: "", permissionMode: "default", status: "waiting", created: "", modified: "", ...tab }], ...extra,
}) as SessionEntry;
const soon = () => session({ goesOnAt: Date.now() + 10_000 });
const runOut = () => session({ goesOnAt: Date.now() - GOES_ON_GRACE_MS - 1 });
const asks = () => session({});

describe("a chat that goes on by itself", () => {
  it("is at work in every list, and needs nobody", () => {
    expect(sessionColumn(soon())).toBe("working");
    expect(sidebarStatusOf(soon())).toBe("running");
    // What was last read of the row does not bring the person back.
    expect(sidebarStatusOf(soon(), { tabs: [{ status: "in_progress", activity: "going_on" }] })).toBe("running");
    expect(botDoing([soon()], "b1")).toMatchObject({ state: "working", what: "Check the build" });
    expect(startedStateLine(soon())).toBe("working");
    expect(askingFor(soon())).toBeNull();
    expect(sessionLine(soon(), { waitingOn: "a question" } as never)).not.toBe("a question");
    expect(stateFact({ ...soon(), pipeline: { headline: { tone: "info" }, state: "building" } } as never)?.tone).toBe("working");
  });

  it.each([["asks something", asks], ["has not gone on in its time", runOut]])("needs the person where it %s", (_, make) => {
    expect(sessionColumn(make())).toBe("needs");
    expect(sidebarStatusOf(make())).toBe("needs_attention");
    expect(botDoing([make()], "b1")?.state).toBe("waiting");
    expect(startedStateLine(make())).toBe("waits for you");
    expect(askingFor(make())).toBe("Needs you");
  });

  it("is at work also where its pipeline stopped before, as any turn at work is, until its time has run out", () => {
    const pipeline = { group: "needs", headline: { label: "Checks failed", tone: "warning" }, note: "Checks failed on the last commit.", stages: [], pr: null, checks: null, issue: null, readAt: null };
    const said = (of: SessionEntry) => {
      const one = { ...of, pipeline } as never;
      return [sessionColumn(one), sidebarStatusOf(of, null, pipeline as never), sessionLine(one, { lastReply: "Goes on with the fix", waitingOn: "its next step" } as never), stateFact(one)?.label ?? null];
    };
    expect(said(soon())).toEqual(["working", "running", "Goes on with the fix", null]);
    expect(said(runOut())).toEqual(["needs", "needs_attention", "its next step", null]);
    // Its turn is over, so the stop is what there is to say.
    expect(said(session({ turnFailed: true })).slice(0, 3)).toEqual(["needs", "needs_attention", "Checks failed on the last commit."]);
  });

  it("is not named as the tab that waits beside one that asks", () => {
    const both = soon();
    both.tabs = [{ ...both.tabs[0], title: "Goes on" }, { ...asks().tabs[0], id: "t2", title: "Asks" }];
    expect(waitingTabLabel(both)).toBe("Asks");
    both.tabs = [both.tabs[0], { ...both.tabs[1], status: "idle" }];
    expect(waitingTabLabel(both)).toBeNull();
  });

  it("does not hide another tab that asks", () => {
    const both = soon();
    both.tabs = [...both.tabs, { ...asks().tabs[0], id: "t2" }];
    expect(sessionColumn(both)).toBe("needs");
    expect(sidebarStatusOf(both)).toBe("needs_attention");
  });

  it("is at work on its tab and in the command palette, and still a turn that a close would end", () => {
    const peer = (of: SessionEntry) => ({ kind: "agent", key: "agent:t", id: "t", sessionId: "s", tab: of.tabs[0] }) as unknown as PeerTab;
    const found = (of: SessionEntry) => buildPaletteIndex([of], [], {}, []).tabs![0].status;
    expect([peerShownStatus(peer(soon())), peerStateWords(peer(soon()), true), found(soon())]).toEqual(["in_progress", "working", "in_progress"]);
    expect([peerShownStatus(peer(runOut())), peerStateWords(peer(runOut()), true), found(runOut())]).toEqual(["waiting", "needs attention", "waiting"]);
    expect(peerIsLive(peer(soon()))).toBe(true);
  });
});

describe("a chat whose turn failed and left its warning", () => {
  const failed = () => session({ turnFailed: true }, { hasMessages: true } as Partial<SessionEntry>);
  it("says so in every list, and calls nobody", () => {
    expect(sidebarStatusOf(failed())).toBe("unread");
    expect(sidebarStatusOf(failed(), { tabs: [{ status: "completed", activity: "turn_failed" }] })).toBe("unread");
    expect(botDoing([failed()], "b1")?.state).not.toBe("waiting");
    expect(startedStateLine(failed())).not.toBe("waits for you");
    expect(askingFor(failed())).toBeNull();
    const peer = { kind: "agent", key: "agent:t", id: "t", sessionId: "s", tab: failed().tabs[0] } as unknown as PeerTab;
    expect([peerShownStatus(peer), peerStateWords(peer, true)]).toEqual(["completed", "failed"]);
    expect(buildPaletteIndex([failed()], [], {}, []).tabs![0]).toMatchObject({ status: "completed", turnFailed: true });
  });
});
