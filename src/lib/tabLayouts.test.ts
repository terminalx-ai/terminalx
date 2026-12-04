import { describe, expect, it } from "vitest";
import { followedLayout, layoutOf, MAX_PANES, moveToPane, newPaneId, nextPaneId, panesOf, paneRatio, paneSizesOf, selectPaneTab, mergeOrder, moveKey, settleLayout, sortByLayout, withPaneSizes, workspaceKey, workspaceSessions } from "./tabLayouts";
import type { SessionEntry } from "@/types/session";
import type { TabLayout } from "@/lib/api";

const session = (id: string, patch: Partial<SessionEntry> = {}): SessionEntry => ({
  id, projectPath: "/repo", cwd: "/repo", worktreeRemoved: false, title: id, created: "", modified: "", archived: false, pinned: false, tabs: [], ...patch,
});
const item = (key: string, created: string) => ({ key, created });
const layout = (order: string[], pinned: string[] = []) => ({ order, pinned, muted: [], titles: {} });

describe("a workspace's tabs", () => {
  it("belong to the checkout the sessions share, and a quick chat or a removed worktree stands apart", () => {
    const feature = session("a", { cwd: "/repo/.worktrees/feature/" });
    expect(workspaceKey(feature)).toBe("/repo/.worktrees/feature");
    expect(workspaceKey(session("b", { cwd: "/repo/.worktrees/feature" }))).toBe(workspaceKey(feature));
    expect(workspaceKey(session("main"))).toBe("/repo");
    // A quick chat pointed at the same folder is still its own place.
    expect(workspaceKey(session("q", { kind: "quick", cwd: "/repo" }))).toBe("quick:q");
    // A session whose worktree was removed runs in the project now, but is listed apart from it.
    const removed = session("r", { worktreeRemoved: true, removedWorkspace: { path: "/repo/.worktrees/gone", name: "gone" } });
    expect(workspaceKey(removed)).toBe("removed:/repo/.worktrees/gone");
    expect(workspaceKey(removed)).not.toBe(workspaceKey(session("main")));
  });

  it("are listed for the sessions open in that workspace only", () => {
    const a = session("a", { cwd: "/repo/wt" });
    const all = [a, session("b", { cwd: "/repo/wt" }), session("archived", { cwd: "/repo/wt", archived: true }), session("main"), session("q", { kind: "quick", cwd: "/repo/wt" })];
    expect(workspaceSessions(all, a).map((s) => s.id)).toEqual(["a", "b"]);
    // The open session is in its own row even when it is archived.
    expect(workspaceSessions(all, all[2]).map((s) => s.id)).toEqual(["a", "b", "archived"]);
    // And when the list has not heard of it yet: a row never lacks its own session's tabs.
    expect(workspaceSessions(all, session("new", { cwd: "/repo/wt" })).map((s) => s.id)).toEqual(["new", "a", "b"]);
    expect(workspaceSessions(all, all[4]).map((s) => s.id)).toEqual(["q"]);
  });

  // #721: an empty session was taken over by whichever session in the same folder had tabs, a quick chat or another project's included.
  it("are listed only for sessions of the same project and branch, never a quick chat or another project in the folder", () => {
    const toolquant = "/code/june/toolquant";
    const empty = session("empty", { projectPath: toolquant, cwd: toolquant, branch: "main" });
    const quick = session("quick", { kind: "quick", projectPath: "/home/me/.raccoon/quick/quick", cwd: toolquant });
    const elsewhere = session("elsewhere", { projectPath: "/code/june", cwd: toolquant });
    const sibling = session("sibling", { projectPath: toolquant, cwd: toolquant, branch: "main" });
    const all = [quick, elsewhere, empty, sibling];
    expect(workspaceSessions(all, empty).map((s) => s.id)).toEqual(["empty", "sibling"]);
    expect(workspaceSessions(all, quick).map((s) => s.id)).toEqual(["quick"]);
    expect(workspaceSessions(all, elsewhere).map((s) => s.id)).toEqual(["elsewhere"]);
  });

  it("part conversations in a project's own checkout that work on different branches, as the sidebar does", () => {
    const onMain = session("on-main", { branch: "main" });
    const onFix = session("on-fix", { branch: "fix/login" });
    // One that has not said where it works is on whatever the checkout has: main, by the workspace listing.
    const unsaid = session("unsaid");
    const workspaces = { "/repo": [{ path: "/repo", name: "repo", branch: "main", isMain: true }] } as unknown as Parameters<typeof workspaceSessions>[3];
    const all = [onMain, onFix, unsaid];
    expect(workspaceSessions(all, onMain, null, workspaces).map((s) => s.id)).toEqual(["on-main", "unsaid"]);
    expect(workspaceSessions(all, onFix, null, workspaces).map((s) => s.id)).toEqual(["on-fix"]);
    // Before the listing says, it is on "No branch": a row of its own, as the sidebar lists it, never in every branch's row.
    expect(workspaceSessions(all, unsaid).map((s) => s.id)).toEqual(["unsaid"]);
    expect(workspaceSessions(all, onMain).map((s) => s.id)).toEqual(["on-main"]);
    // A worktree's sessions share its branch, whatever each last recorded.
    const wt = (id: string, branch: string) => session(id, { cwd: "/repo/wt", worktreeName: "wt", branch });
    const worktree = { "/repo": [{ path: "/repo/wt", name: "wt", branch: "topic", isMain: false }] } as unknown as Parameters<typeof workspaceSessions>[3];
    expect(workspaceSessions([wt("w1", "topic"), wt("w2", "old-name")], wt("w1", "topic"), null, worktree).map((s) => s.id)).toEqual(["w1", "w2"]);
  });

  it("list a chat with the checkout it is linked to, and a chat with no link on its own, never every chat together", () => {
    const chats = "/home/me/Chats";
    const chat = (id: string, link: SessionEntry["link"]) => session(id, { projectPath: chats, cwd: chats, link });
    const linked = chat("hi", { path: "/repo/", branch: "main" });
    const other = chat("other", { path: "/elsewhere" });
    const unlinked = chat("loose", null);
    expect(workspaceKey(linked, chats)).toBe("/repo");
    expect(workspaceKey(unlinked, chats)).toBe("chat:loose");
    // The checkout is on main, as the workspace listing says; a chat linked with no branch is on "No branch", as in the sidebar.
    const workspaces = { "/repo": [{ path: "/repo", name: "repo", branch: "main", isMain: true }] } as unknown as Parameters<typeof workspaceSessions>[3];
    const all = [session("main"), linked, chat("again", { path: "/repo", branch: "main" }), chat("unsaid", { path: "/repo" }), other, unlinked, chat("loose2", null)];
    expect(workspaceSessions(all, linked, chats, workspaces).map((s) => s.id)).toEqual(["main", "hi", "again"]);
    expect(workspaceSessions(all, session("main"), chats, workspaces).map((s) => s.id)).toEqual(["main", "hi", "again"]);
    expect(workspaceSessions(all, all[3], chats, workspaces).map((s) => s.id)).toEqual(["unsaid"]);
    expect(workspaceSessions(all, unlinked, chats).map((s) => s.id)).toEqual(["loose"]);
    // Without the chats folder known, the chats share their folder as any sessions do, by the branch each names.
    expect(workspaceSessions(all, linked).map((s) => s.id)).toEqual(["hi", "again"]);
    expect(workspaceSessions(all, other).map((s) => s.id)).toEqual(["unsaid", "other", "loose", "loose2"]);
  });
});

describe("the order of a workspace's tabs", () => {
  const tabs = [item("agent:1", "2026-01-01"), item("terminal:s:1", "2026-01-02"), item("agent:2", "2026-01-03"), item("browser:p", "2026-01-04")];

  it("is the order they were opened in until the reader moves one", () => {
    const shuffled = [tabs[2], tabs[0], tabs[3], tabs[1]];
    expect(sortByLayout(shuffled, layout([])).map((tab) => tab.key)).toEqual(["agent:1", "terminal:s:1", "agent:2", "browser:p"]);
  });

  it("follows the saved order, with tabs opened since at the end and pinned tabs first", () => {
    expect(sortByLayout(tabs, layout(["browser:p", "agent:2"])).map((tab) => tab.key)).toEqual(["browser:p", "agent:2", "agent:1", "terminal:s:1"]);
    expect(sortByLayout(tabs, layout(["browser:p", "agent:2", "agent:1", "terminal:s:1"], ["agent:1", "agent:2"])).map((tab) => tab.key)).toEqual(["agent:2", "agent:1", "browser:p", "terminal:s:1"]);
  });

  it("moves a key to the place asked for, or to the nearest end", () => {
    expect(moveKey(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveKey(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveKey(["a", "b", "c"], "a", 99)).toEqual(["b", "c", "a"]);
    expect(moveKey(["a", "b", "c"], "missing", 1)).toEqual(["a", "b", "c"]);
  });

  it("keeps a tab this window has not listed yet where it was", () => {
    // `x` (another window's shell, a page not loaded yet) followed `a` and still does.
    expect(mergeOrder(["a", "x", "b"], ["b", "a"])).toEqual(["b", "a", "x"]);
    expect(mergeOrder(["x", "a", "b"], ["b", "a"])).toEqual(["x", "b", "a"]);
    expect(mergeOrder(["a", "x", "y", "b"], ["a", "b"])).toEqual(["a", "x", "y", "b"]);
    expect(mergeOrder([], ["a", "b"])).toEqual(["a", "b"]);
  });

  it("drops every trace of a tab that is closed for good, and nothing else", () => {
    const saved = { order: ["a", "gone", "hidden", "b"], pinned: ["gone", "a"], muted: ["gone", "hidden"], titles: { gone: "Old", b: "Mine" } };
    expect(settleLayout(saved, ["b", "a"], (key) => key === "gone")).toEqual({ order: ["b", "a", "hidden"], pinned: ["a"], muted: ["hidden"], titles: { b: "Mine" } });
  });
});

describe("a shell an agent was started in (#437)", () => {
  const typed = { id: "typed", harness: "codex", model: "", permissionMode: "terminal", status: "idle" as const, created: "", modified: "", pane: "a:shell" };
  const withTab = [session("a", { tabs: [typed] })];

  it("keeps its place, pin, mute and title as the tab it became", () => {
    const saved = { order: ["agent:a1", "terminal:a:shell", "browser:p"], pinned: ["terminal:a:shell"], muted: ["terminal:a:shell"], titles: { "terminal:a:shell": "dev server", "browser:p": "Preview" } };
    expect(followedLayout(saved, withTab)).toEqual({
      order: ["agent:a1", "agent:typed", "browser:p"],
      pinned: ["agent:typed"],
      muted: ["agent:typed"],
      titles: { "agent:typed": "dev server", "browser:p": "Preview" },
    });
  });

  it("is named once when the saved layout has already been told", () => {
    const saved = { order: ["agent:typed", "terminal:a:shell"], pinned: [], muted: [], titles: { "agent:typed": "mine", "terminal:a:shell": "older" } };
    expect(followedLayout(saved, withTab)).toEqual({ order: ["agent:typed"], pinned: [], muted: [], titles: { "agent:typed": "mine" } });
  });

  it("leaves a layout alone that says nothing of the shell, and every other shell", () => {
    const saved = layout(["agent:a1", "terminal:a:other"]);
    expect(followedLayout(saved, withTab)).toBe(saved);
    expect(followedLayout(saved, [session("a")])).toBe(saved);
  });
});


describe("workspace panes (PRO-263)", () => {
  const keys = ["agent:a", "agent:b", "terminal:c", "browser:d"];
  const base = () => layout(keys);
  const split = () => moveToPane(base(), keys, "agent:b", "right", "agent:a");

  it("reads legacy layouts as one pane and refuses to split a lone tab", () => {
    expect(panesOf(base(), keys, "agent:b")).toEqual([{ id: "left", tabs: keys, active: "agent:b" }]);
    const single = layout([keys[0]]);
    expect(moveToPane(single, [keys[0]], keys[0], "right")).toBe(single);
  });

  it("splits a tab to the right with an independent active tab on each side", () => {
    expect(panesOf(split(), keys)).toEqual([
      { id: "left", tabs: [keys[0], keys[2], keys[3]], active: keys[0] },
      { id: "right", tabs: [keys[1]], active: keys[1] },
    ]);
    expect(split().focusedPane).toBe("right");
    expect(selectPaneTab(split(), keys, keys[2]).panes?.map((pane) => pane.active)).toEqual([keys[2], keys[1]]);
  });

  it("moves an active tab, selects its neighbour, and collapses an emptied pane", () => {
    const moved = moveToPane(split(), keys, keys[0], "right");
    expect(panesOf(moved, keys).map((pane) => pane.active)).toEqual([keys[2], keys[0]]);
    const collapsed = moveToPane(split(), keys, keys[1], "left");
    expect(panesOf(collapsed, keys)).toEqual([{ id: "left", tabs: keys, active: keys[1] }]);
    expect(collapsed.focusedPane).toBe("left");
  });

  it("collapses either last-tab close, and can split again", () => {
    for (const keep of [[keys[1]], [keys[0], keys[2], keys[3]]]) {
      const closed = settleLayout(split(), keep, (key) => !keep.includes(key));
      expect(closed.panes).toHaveLength(1);
      expect(closed.panes![0].id).toBe("left");
      expect(closed.panes![0].tabs).toEqual(keep);
      expect(panesOf(closed, keep)).toHaveLength(1);
    }
    const closed = settleLayout(split(), [keys[0], keys[2]], (key) => key === keys[1] || key === keys[3]);
    expect(panesOf(moveToPane(closed, [keys[0], keys[2]], keys[2], "right"), [keys[0], keys[2]])).toHaveLength(2);
  });

  it("round-trips membership, active tabs, focus and the divider through saved state", () => {
    const saved = { ...split(), splitRatio: 0.62 };
    const read = layoutOf(JSON.parse(JSON.stringify({ workspaces: { repo: saved }, closed: [] })), "repo");
    expect(read).toEqual(saved);
    expect(paneRatio(read)).toBe(0.62);
    expect(panesOf(read, keys)).toEqual(panesOf(saved, keys));
  });

  it("puts new tabs in the focused pane and keeps unrelated row assignments", () => {
    const saved = split();
    expect(panesOf(saved, [...keys, "agent:new"])[1].tabs).toEqual([keys[1], "agent:new"]);
    const selected = selectPaneTab(saved, [keys[0], keys[2]], keys[2]);
    expect(selected.panes?.flatMap((pane) => pane.tabs).sort()).toEqual([...keys].sort());
    expect(panesOf(selected, keys)[1].tabs).toEqual([keys[1]]);
  });

  it("repairs duplicate and stale assignments in the projection without losing any visible tab", () => {
    const saved = { ...base(), panes: [
      { id: "left" as const, tabs: [keys[0], keys[0], "gone"], active: "gone" },
      { id: "right" as const, tabs: [keys[0], keys[1]], active: keys[0] },
    ] };
    const panes = panesOf(saved, keys);
    expect(panes.flatMap((pane) => pane.tabs).sort()).toEqual([...keys].sort());
    expect(panes.map((pane) => pane.active)).toEqual([keys[0], keys[1]]);
    expect(panesOf(saved, [keys[0]])).toHaveLength(1);
    expect(paneRatio({ ...base(), splitRatio: NaN })).toBe(0.5);
    expect(paneRatio({ ...base(), splitRatio: 5 })).toBe(0.8);
  });

  it("keeps a shell's pane and selection when an agent adopts it", () => {
    const saved = moveToPane(base(), keys, keys[2], "right");
    const followed = followedLayout(saved, [{ tabs: [{ id: "adopted", pane: "c" }] } as SessionEntry]);
    expect(followed.panes?.[1]).toEqual({ id: "right", tabs: ["agent:adopted"], active: "agent:adopted" });
    expect(panesOf(followed, [keys[0], keys[1], "agent:adopted", keys[3]])).toHaveLength(2);
  });
});

describe("more than two panes", () => {
  const keys = ["agent:a", "agent:b", "agent:c", "agent:d", "agent:e"];
  const base = (): TabLayout => layout(keys);
  const toNew = (from: TabLayout, key: string) => moveToPane(from, keys, key, newPaneId(panesOf(from, keys))!);
  const three = () => toNew(toNew(base(), "agent:b"), "agent:c");
  const round = (sizes: number[]) => sizes.map((size) => Number(size.toFixed(4)));

  it("opens up to four panes, each new one at the right, and no fifth", () => {
    expect(panesOf(three(), keys).map((pane) => [pane.id, pane.tabs])).toEqual([
      ["left", ["agent:a", "agent:d", "agent:e"]],
      ["right", ["agent:b"]],
      ["third", ["agent:c"]],
    ]);
    expect(three().focusedPane).toBe("third");
    const four = toNew(three(), "agent:d");
    expect(panesOf(four, keys)).toHaveLength(MAX_PANES);
    expect(newPaneId(panesOf(four, keys))).toBeNull();
    expect(moveToPane(four, keys, "agent:e", "fifth")).toBe(four);
  });

  it("closes an emptied middle pane and keeps the others in their order", () => {
    const closed = moveToPane(three(), keys, "agent:b", "left");
    expect(panesOf(closed, keys).map((pane) => [pane.id, pane.tabs])).toEqual([
      ["left", ["agent:a", "agent:b", "agent:d", "agent:e"]],
      ["third", ["agent:c"]],
    ]);
    // A new pane takes the first free name again, and still opens at the right.
    expect(panesOf(toNew(closed, "agent:d"), keys).map((pane) => pane.id)).toEqual(["left", "third", "right"]);
  });

  it("reads saved panes past the limit into the focused pane, losing no tab", () => {
    const saved = { ...base(), focusedPane: "left", panes: ["left", "right", "third", "fourth", "fifth"].map((id, at) => ({ id, tabs: [keys[at]], active: keys[at] })) };
    const panes = panesOf(saved, keys);
    expect(panes).toHaveLength(MAX_PANES);
    expect(panes[0].tabs).toEqual(["agent:a", "agent:e"]);
    expect(panes.flatMap((pane) => pane.tabs).sort()).toEqual([...keys].sort());
  });

  it("goes to the next pane in turn, and a lone pane splits off a new one", () => {
    const panes = panesOf(three(), keys);
    expect(nextPaneId(panes, "agent:a")).toBe("right");
    expect(nextPaneId(panes, "agent:c")).toBe("left");
    expect(nextPaneId(panesOf(base(), keys), "agent:a")).toBe("right");
  });

  it("sizes: two panes keep the divider, more keep their own by name, and anything unusable is equal", () => {
    const panes = (from: TabLayout) => panesOf(from, keys);
    expect(round(paneSizesOf({ ...base(), splitRatio: 0.62 }, [{ id: "left" }, { id: "right" }]))).toEqual([0.62, 0.38]);
    expect(round(paneSizesOf(three(), panes(three())))).toEqual([0.3333, 0.3333, 0.3333]);
    const sized = withPaneSizes(three(), panes(three()), [0.5, 0.3, 0.2]);
    expect(sized.paneSizes).toEqual({ left: 0.5, right: 0.3, third: 0.2 });
    expect(round(paneSizesOf(sized, panes(sized)))).toEqual([0.5, 0.3, 0.2]);
    expect(round(paneSizesOf(JSON.parse(JSON.stringify(sized)), panes(sized)))).toEqual([0.5, 0.3, 0.2]);
    // Read by name: panes in another order keep their own widths.
    expect(round(paneSizesOf(sized, [{ id: "third" }, { id: "left" }, { id: "right" }]))).toEqual([0.2, 0.5, 0.3]);
    // Sizes that name other panes, or are too small to show a pane, are not used.
    expect(round(paneSizesOf(sized, [{ id: "left" }, { id: "right" }, { id: "fourth" }]))).toEqual([0.3333, 0.3333, 0.3333]);
    expect(round(paneSizesOf(withPaneSizes(three(), panes(three()), [0.9, 0.05, 0.05]), panes(three())))).toEqual([0.3333, 0.3333, 0.3333]);
    // Two panes are saved as the divider, which every version reads.
    const twoPanes = toNew(base(), "agent:b");
    const two = withPaneSizes(twoPanes, panes(twoPanes), [0.7, 0.3]);
    expect(two.splitRatio).toBe(0.7);
    expect(two.paneSizes).toBeUndefined();
    expect(paneRatio(two)).toBe(0.7);
  });

  it("a pane that opens or closes resets the sizes, so no pane takes another's width", () => {
    const sized = withPaneSizes(three(), panesOf(three(), keys), [0.6, 0.2, 0.2]);
    // Closing the first pane by moving its tabs away, then opening a new one that takes its name.
    const moved = ["agent:a", "agent:d", "agent:e"].reduce((from, key) => moveToPane(from, keys, key, "right"), sized);
    expect(panesOf(moved, keys).map((pane) => pane.id)).toEqual(["right", "third"]);
    expect(moved.paneSizes).toBeUndefined();
    const reopened = toNew(moved, "agent:b");
    expect(round(paneSizesOf(reopened, panesOf(reopened, keys)))).toEqual([0.3333, 0.3333, 0.3333]);
    // Closing a pane's last tab does the same.
    const closed = settleLayout(sized, ["agent:a", "agent:b", "agent:d", "agent:e"], (key) => key === "agent:c");
    expect(closed.panes).toHaveLength(2);
    expect(closed.paneSizes).toBeUndefined();
    // Moving a tab between panes that stay open keeps them.
    expect(moveToPane(sized, keys, "agent:d", "third").paneSizes).toEqual(sized.paneSizes);
  });
});
