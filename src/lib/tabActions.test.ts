import { createElement } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PeerTab } from "./sessionTabs";

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { invoke: backend.invoke, Channel: class {} };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
const notifications = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: notifications.send }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));

const { backend, FEATURE, tab: tabEntry } = await import("@/test/tabsBackend");
const { bootSessions, refreshSessions, selectSession, getSessionStore } = await import("./sessions");
const { bootBrowser, isPanelBrowserPage, refreshBrowserPages } = await import("./browser");
const { adoptPane, dropSessionTerminals, getTerminalState, openTerminal, setSelectedAgent } = await import("./terminal");
const { getTabState, isTabMuted, layoutOf, resetTabLayouts } = await import("./tabLayouts");
const { paneRow, closePeer, hasOwnTitle, peerAgent, peerKind, peerLabel, peerOrder, peerStateWords, workspaceRow } = await import("./sessionTabs");
const actions = await import("./tabActions");
const { setDraft } = await import("./drafts");
const { noteStatusChange } = await import("./notify");
const { WelcomeTabActions } = await import("@/components/start/WelcomeTabActions");
const { setPrefs } = await import("./prefs");
const { isMac } = await import("./shortcuts");
afterEach(() => { cleanup(); setPrefs({ shortcuts: {} }); });

const store = () => getSessionStore();
const sessionOf = (id: string) => store().sessions.find((session) => session.id === id)!;
const row = (id = "a") => workspaceRow(sessionOf(id));
const keys = (id = "a") => row(id).tabs.map((tab) => tab.key);
const pick = (key: string, id = "a") => row(id).tabs.find((tab) => tab.key === key)!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** What a close reached the backend for, as tab keys. */
const closedKeys = () => [
  ...backend.callsOf("remove_tab").map((args) => `agent:${args.tabId}`),
  ...backend.callsOf("pty_kill").map((args) => `terminal:${args.id}`),
  ...backend.callsOf("browser_close_page").map((args) => `browser:${args.pageId}`),
];
const harnessName = (id: string) => store().harnesses.find((harness) => harness.id === id)?.name;

let shell = "";
let otherShell = "";

beforeEach(async () => {
  backend.reset();
  await bootSessions();
  await refreshSessions();
  dropSessionTerminals(["a", "b", "other"]);
  await bootBrowser();
  await refreshBrowserPages();
  resetTabLayouts();
  await flush();
  shell = (await openTerminal("a", FEATURE)).id;
  otherShell = (await openTerminal("other", "/repo")).id;
  selectSession("a");
  setSelectedAgent("a", "a1");
  for (const id of ["a1", "a2", "a3", "b1", "o1"]) setDraft(id, "");
  backend.calls = [];
  notifications.send.mockClear();
});

describe("the row of a workspace's tabs", () => {
  it("lists the open session's tabs and its workspace's pages, in the order they were opened", () => {
    expect(keys()).toEqual(["agent:a1", "agent:a2", "agent:a3", "browser:page-feature", `terminal:${shell}`]);
    // Another session of the workspace is a row of its own in the sidebar, with its own tabs.
    expect(keys("b")).toEqual(["agent:b1", "browser:page-feature"]);
  });

  it("never lists a tab of another workspace, whatever is asked of it", () => {
    for (const key of ["agent:o1", `terminal:${otherShell}`, "browser:page-main"]) expect(keys()).not.toContain(key);
    expect(keys("other")).toEqual(["agent:o1", "browser:page-main", `terminal:${otherShell}`]);
    // Not by position, not by stepping round, and not by any bulk close.
    for (let position = 1; position <= 9; position++) actions.openTabAt(row(), position);
    expect(store().selectedSessionId).not.toBe("other");
    for (const action of ["others", "right", "left", "idle", "all"] as const) {
      const plan = actions.planBulkClose(action, row().tabs, pick("agent:a2"));
      expect([...plan.targets, ...plan.pinned].every((tab) => keys().includes(tab.key))).toBe(true);
    }
  });

  it("gives the sidebar each session's part of it, in the same order", () => {
    actions.moveTab(row(), pick("agent:a3"), 0);
    expect(keys()).toEqual(["agent:a3", "agent:a1", "agent:a2", "browser:page-feature", `terminal:${shell}`]);
    const layout = layoutOf(getTabState(), FEATURE);
    const pages = row().tabs.flatMap((tab) => (tab.kind === "browser" ? [tab.page] : []));
    expect(peerOrder(sessionOf("a"), getTerminalState().panes, pages, layout).map((tab) => tab.key)).toEqual(["agent:a3", "agent:a1", "agent:a2", "browser:page-feature", `terminal:${shell}`]);
  });

  it("names a tab by the reader's title, else its conversation, its agent, its shell or its page", async () => {
    const label = (key: string) => peerLabel(pick(key), row().layout, harnessName);
    expect(label("agent:a2")).toBe("Fix flaky test");
    expect(label(`terminal:${shell}`)).toBe("Terminal 1");
    expect(label("browser:page-feature")).toBe("Page page-feature");
    await actions.renamePeer(row(), pick("agent:a2"), "  Flaky checkout  ");
    await actions.renamePeer(row(), pick(`terminal:${shell}`), "dev server");
    await actions.renamePeer(row(), pick("browser:page-feature"), "Preview");
    expect([label("agent:a2"), label(`terminal:${shell}`), label("browser:page-feature")]).toEqual(["Flaky checkout", "dev server", "Preview"]);
    // An agent tab's title is its own as well, so everything else that lists tabs shows it.
    expect(backend.callsOf("rename_tab")).toEqual([{ sessionId: "a", tabId: "a2", title: "Flaky checkout" }]);
    await actions.renamePeer(row(), pick("agent:a2"), null);
    expect(backend.callsOf("rename_tab").at(-1)).toEqual({ sessionId: "a", tabId: "a2", title: null });
    expect(layoutOf(getTabState(), FEATURE).titles).toEqual({ [`terminal:${shell}`]: "dev server", "browser:page-feature": "Preview" });
  });

  it("says a tab's state in words", () => {
    expect(peerStateWords(pick("agent:a1"))).toBeNull();
    expect(peerStateWords(pick("agent:a2"))).toBe("working");
    expect(peerStateWords(pick("agent:a3"))).toBe("waiting for an answer");
    expect(peerStateWords(pick("agent:a3"), true)).toBe("needs attention");
    expect(peerStateWords(pick("agent:b1", "b"))).toBe("unread reply");
  });
});

describe("reordering", () => {
  it("saves the order the reader gave the row", () => {
    actions.moveTab(row(), pick("browser:page-feature"), 1);
    expect(keys()).toEqual(["agent:a1", "browser:page-feature", "agent:a2", "agent:a3", `terminal:${shell}`]);
    expect(backend.callsOf("set_tab_layout")).toEqual([{ workspace: FEATURE, layout: { order: keys(), pinned: [], muted: [], titles: {} } }]);
    expect(sessionOf("a").tabs.map((tab) => tab.id)).toEqual(["a1", "a2", "a3"]);
  });

  it("keeps what was set on another session's tabs, which share the workspace's saved layout", async () => {
    actions.setTabPinned(row("b"), pick("agent:b1", "b"), true);
    actions.setTabMuted(row("b"), pick("agent:b1", "b"), true);
    actions.setTabPinned(row(), pick("agent:a3"), true);
    actions.moveTab(row(), pick("agent:a2"), 1);
    await closePeer("a", pick("agent:a1"), row().tabs, null);
    expect(pick("agent:b1", "b").pinned).toBe(true);
    expect(isTabMuted(sessionOf("b"), "b1")).toBe(true);
    expect(layoutOf(getTabState(), FEATURE).pinned).toEqual(["agent:b1", "agent:a3"]);
  });

  it("moves left, right, to the start and to the end, and stops at the ends", () => {
    const tab = () => pick("agent:a2");
    expect(actions.canMoveTab(row(), pick("agent:a1"), "left")).toBe(false);
    actions.moveTabBy(row(), tab(), "left");
    expect(keys().slice(0, 2)).toEqual(["agent:a2", "agent:a1"]);
    actions.moveTabBy(row(), tab(), "end");
    expect(keys().at(-1)).toBe("agent:a2");
    expect(actions.canMoveTab(row(), tab(), "right")).toBe(false);
    actions.moveTabBy(row(), tab(), "start");
    expect(keys()[0]).toBe("agent:a2");
    actions.moveTabBy(row(), tab(), "right");
    expect(keys().slice(0, 2)).toEqual(["agent:a1", "agent:a2"]);
  });

  it("keeps pinned tabs together at the left", () => {
    actions.setTabPinned(row(), pick("agent:a3"), true);
    actions.setTabPinned(row(), pick("browser:page-feature"), true);
    expect(keys().slice(0, 2)).toEqual(["agent:a3", "browser:page-feature"]);
    expect(row().tabs.filter((tab) => tab.pinned).map((tab) => tab.key)).toEqual(["agent:a3", "browser:page-feature"]);
    // A tab that is not pinned cannot be put among them, nor a pinned one among the rest.
    actions.moveTab(row(), pick("agent:a1"), 0);
    expect(keys()[2]).toBe("agent:a1");
    actions.moveTab(row(), pick("agent:a3"), 5);
    expect(keys().slice(0, 2)).toEqual(["browser:page-feature", "agent:a3"]);
    // Unpinned, it is the first of the rest.
    actions.setTabPinned(row(), pick("agent:a3"), false);
    expect(keys().slice(0, 2)).toEqual(["browser:page-feature", "agent:a3"]);
    expect(pick("agent:a3").pinned).toBe(false);
  });

  it("opens a new tab directly after the one it was asked from, in that tab's session", async () => {
    const key = await actions.newTab(row(), { kind: "terminal" }, pick("agent:a1"));
    expect(keys().slice(0, 3)).toEqual(["agent:a1", key, "agent:a2"]);
    // From another session's row: the new one is that session's, and that session is opened.
    const agent = await actions.newTab(row("b"), { kind: "agent", harness: "codex", mode: "default" }, pick("agent:b1", "b"));
    expect(keys("b")[keys("b").indexOf("agent:b1") + 1]).toBe(agent);
    expect(pick(agent, "b").sessionId).toBe("b");
    expect(keys()).not.toContain(agent);
    expect(store().selectedSessionId).toBe("b");
    // A duplicate is a fresh conversation with the same provider and model.
    const copy = await actions.duplicateTab(row(), pick("agent:a2"));
    expect(keys()[keys().indexOf("agent:a2") + 1]).toBe(copy);
    expect(backend.callsOf("add_tab").at(-1)).toEqual({ sessionId: "a", tab: { harness: "codex", model: "opus", effort: null, permissionMode: "default" } });
  });
});

describe("the tab shortcuts", () => {
  it("open a tab by its place in the row, and never leave the session", () => {
    expect(actions.openTabAt(row(), 2)).toBe(true);
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a2" });
    // The fourth is the workspace's page: the other session's tab is not in the row.
    expect(actions.openTabAt(row(), 4)).toBe(true);
    expect(getTerminalState().selected.a).toEqual({ kind: "browser", id: "page-feature" });
    // There is no ninth tab.
    expect(actions.openTabAt(row(), 9)).toBe(false);
    expect(getTerminalState().selected.a).toEqual({ kind: "browser", id: "page-feature" });
    // The last one, wherever the row ends.
    actions.openTabAt(row(), row().tabs.length);
    expect(store().selectedSessionId).toBe("a");
    expect(getTerminalState().selected.a).toEqual({ kind: "terminal", id: shell });
  });

  it("step through the row in its order and wrap round", () => {
    actions.moveTab(row(), pick("agent:a3"), 0);
    actions.stepTab(row(), { kind: "agent", id: "a3" }, 1);
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a1" });
    actions.stepTab(row(), { kind: "agent", id: "a3" }, -1);
    expect(getTerminalState().selected.a).toEqual({ kind: "terminal", id: shell });
  });
});

describe("closing several tabs", () => {
  const plan = (action: Parameters<typeof actions.planBulkClose>[0], anchor: string) => {
    const made = actions.planBulkClose(action, row().tabs, pick(anchor));
    return { targets: made.targets.map((tab) => tab.key), pinned: made.pinned.map((tab) => tab.key) };
  };

  it("names exactly the tabs each action closes", () => {
    expect(plan("others", "agent:a2").targets).toEqual(["agent:a1", "agent:a3", "browser:page-feature", `terminal:${shell}`]);
    expect(plan("right", "agent:a3").targets).toEqual(["browser:page-feature", `terminal:${shell}`]);
    expect(plan("left", "agent:a3").targets).toEqual(["agent:a1", "agent:a2"]);
    expect(plan("all", "agent:a3").targets).toEqual(keys());
    // Idle: an agent with nothing running. A shell that is still open is not idle, a page is not either.
    expect(plan("idle", "agent:a3").targets).toEqual(["agent:a1"]);
  });

  it("counts an exited shell as idle", () => {
    backend.emit("pty_exit", { id: shell, code: 0 });
    expect(plan("idle", "agent:a1").targets).toEqual(["agent:a1", `terminal:${shell}`]);
  });

  it("leaves pinned tabs open and says which it left", () => {
    actions.setTabPinned(row(), pick("agent:a1"), true);
    actions.setTabPinned(row(), pick("agent:a2"), true);
    for (const action of ["others", "left", "all"] as const) {
      const made = plan(action, "agent:a3");
      expect(made.targets).not.toContain("agent:a1");
      expect(made.targets).not.toContain("agent:a2");
      expect(made.pinned).toEqual(["agent:a1", "agent:a2"]);
    }
    // Only a1 is idle, so only it is said to be left out.
    expect(plan("idle", "agent:a3")).toEqual({ targets: [], pinned: ["agent:a1"] });
    expect(plan("right", "agent:a3")).toEqual({ targets: ["browser:page-feature", `terminal:${shell}`], pinned: [] });
  });

  it("finds what a close would end or lose", () => {
    setDraft("a1", "half a thought");
    backend.busy.add(shell);
    const busy = actions.busyTabs(row().tabs, new Set([shell]));
    expect(busy.map((entry) => [entry.tab.key, entry.reasons])).toEqual([
      ["agent:a1", ["unsent draft"]],
      ["agent:a2", ["working"]],
      ["agent:a3", ["waiting for an answer"]],
      [`terminal:${shell}`, ["running a command"]],
    ]);
  });

  it("closes the stated tabs through the usual close, and nothing of another session or workspace", async () => {
    const targets = actions.planBulkClose("others", row().tabs, pick("agent:a2")).targets;
    await actions.closeTabs(row(), targets, { kind: "agent", id: "a1" });
    expect(closedKeys().sort()).toEqual(["agent:a1", "agent:a3", "browser:page-feature", `terminal:${shell}`].sort());
    expect(keys()).toEqual(["agent:a2"]);
    // The tab on screen was closed: the one that stays takes the view.
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a2" });
    // The other workspace is as it was.
    expect(keys("other")).toEqual(["agent:o1", "browser:page-main", `terminal:${otherShell}`]);
    // The other session keeps its tab, and closing tabs archives and deletes nothing.
    expect(sessionOf("b").tabs.map((tab) => tab.id)).toEqual(["b1"]);
    expect(backend.calls.some((call) => ["delete_session", "set_session_archived"].includes(call.command))).toBe(false);
  });

  it("closes every tab of the row for 'close all', and only those", async () => {
    await actions.closeTabs(row(), actions.planBulkClose("all", row().tabs, null).targets, { kind: "agent", id: "a1" });
    expect(keys()).toEqual([]);
    expect(store()).toMatchObject({ selectedSessionId: null, view: "welcome" });
    expect(closedKeys()).not.toContain("agent:o1");
    expect(closedKeys()).not.toContain(`terminal:${otherShell}`);
    expect(closedKeys()).not.toContain("browser:page-main");
    expect(store().sessions.map((session) => session.id).sort()).toEqual(["a", "b", "other"]);
  });
});

describe("closing one tab", () => {
  it("returns to welcome after closing the last tab of the selected workspace", async () => {
    for (const tab of [...row().tabs]) {
      await closePeer("a", tab, row().tabs, null);
    }
    expect(store()).toMatchObject({ selectedSessionId: null, view: "welcome" });
  });

  it("hands the view to its neighbour, and never to another session", async () => {
    selectSession("b");
    setSelectedAgent("b", "b1");
    await closePeer("b", pick("agent:b1", "b"), row("b").tabs, { kind: "agent", id: "b1" });
    // Its neighbour in the row is the workspace's browser page, shown in the session that is open.
    expect(getTerminalState().selected.b).toEqual({ kind: "browser", id: "page-feature" });
    expect(store().selectedSessionId).toBe("b");
    await closePeer("b", pick("browser:page-feature", "b"), row("b").tabs, { kind: "browser", id: "page-feature" });
    // That was the session's last tab: Welcome, not a tab of session a.
    expect(store()).toMatchObject({ selectedSessionId: null, view: "welcome" });
    expect(sessionOf("a").tabs).toHaveLength(3);
  });
});

describe("reopening a closed tab", () => {
  it("brings back the last one closed, where it stood, with what the reader set on it", async () => {
    actions.setTabPinned(row(), pick("agent:a3"), true);
    await actions.renamePeer(row(), pick("agent:a3"), "Pinned review");
    actions.setTabMuted(row(), pick("agent:a3"), true);
    expect(actions.canReopenTab(row(), getTabState())).toBe(false);

    await closePeer("a", pick("agent:a3"), row().tabs, { kind: "agent", id: "a1" });
    await flush();
    expect(keys()).not.toContain("agent:a3");
    // Closing it took its traces out of the layout.
    expect(layoutOf(getTabState(), FEATURE)).toMatchObject({ pinned: [], muted: [], titles: {} });
    expect(actions.canReopenTab(row(), getTabState())).toBe(true);

    expect(await actions.reopenClosedTab(row())).toBe(true);
    await flush();
    // The same tab, with its conversation: the backend put its entry back.
    expect(backend.callsOf("reopen_tab")).toEqual([{ sessionId: "a", tabId: "a3" }]);
    expect(pick("agent:a3").kind === "agent" && (pick("agent:a3") as Extract<PeerTab, { kind: "agent" }>).tab.providerSessionId).toBe("conversation-a3");
    expect(keys()[0]).toBe("agent:a3");
    expect(layoutOf(getTabState(), FEATURE)).toMatchObject({ pinned: ["agent:a3"], muted: ["agent:a3"], titles: { "agent:a3": "Pinned review" } });
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a3" });
    expect(actions.canReopenTab(row(), getTabState())).toBe(false);
    expect(await actions.reopenClosedTab(row())).toBe(false);
  });

  it("reopens a page at its address, in the right panel", async () => {
    actions.moveTab(row(), pick("browser:page-feature"), 1);
    await closePeer("a", pick("browser:page-feature"), row().tabs, { kind: "agent", id: "a1" });
    await flush();
    expect(keys()).not.toContain("browser:page-feature");
    expect(await actions.reopenClosedTab(row())).toBe(true);
    await flush();
    expect(backend.callsOf("browser_open_tab")).toEqual([{ workspace: FEATURE, url: "https://example.test/page-feature", profile: null }]);
    const reopened = backend.pages.at(-1)!;
    expect(reopened.url).toBe("https://example.test/page-feature");
    expect(isPanelBrowserPage(reopened.id)).toBe(true);
    // A page of the panel is no tab of the row.
    expect(keys()).toEqual(["agent:a1", "agent:a2", "agent:a3", `terminal:${shell}`]);
  });

  it("is offered in the session the tab was closed in, not in another", async () => {
    await closePeer("a", pick("agent:a1"), row().tabs, null);
    await flush();
    expect(actions.canReopenTab(row("a"), getTabState())).toBe(true);
    expect(actions.canReopenTab(row("b"), getTabState())).toBe(false);
    expect(actions.canReopenTab(row("other"), getTabState())).toBe(false);
  });
});

describe("a muted tab", () => {
  const change = () => noteStatusChange(sessionOf("a"), sessionOf("a").tabs.find((tab) => tab.id === "a2")!, "in_progress", "waiting");

  it("raises nothing, and an unmuted one does", async () => {
    change();
    await flush();
    expect(notifications.send).toHaveBeenCalledTimes(1);

    actions.setTabMuted(row(), pick("agent:a2"), true);
    expect(isTabMuted(sessionOf("a"), "a2")).toBe(true);
    expect(isTabMuted(sessionOf("a"), "a1")).toBe(false);
    change();
    await flush();
    expect(notifications.send).toHaveBeenCalledTimes(1);

    actions.setTabMuted(row(), pick("agent:a2"), false);
    change();
    await flush();
    expect(notifications.send).toHaveBeenCalledTimes(2);
  });
});

describe("a tab that follows what runs in its terminal (#437)", () => {
  const entry = (id: string) => backend.sessions.find((session) => session.id === "a")!.tabs.find((candidate) => candidate.id === id)!;

  it("keeps the place, the pin and the title of the shell an agent was started in", async () => {
    actions.setTabPinned(row(), pick(`terminal:${shell}`), true);
    await actions.renamePeer(row(), pick(`terminal:${shell}`), "dev server");
    await flush();
    expect(keys()[0]).toBe(`terminal:${shell}`);
    // Codex is typed into it: the session lists the shell as a tab of its own, in the shell's pane.
    backend.sessions.find((session) => session.id === "a")!.tabs.push(tabEntry("typed", 9, { harness: "codex", front: "by_hand", pane: shell, permissionMode: "terminal" }));
    await refreshSessions();
    expect(keys()[0]).toBe("agent:typed");
    expect(keys()).not.toContain(`terminal:${shell}`);
    const typed = pick("agent:typed");
    expect(typed.pinned).toBe(true);
    expect(peerLabel(typed, row().layout, harnessName)).toBe("dev server");
    expect(hasOwnTitle(typed, row().layout)).toBe(true);
    expect(peerKind(typed, harnessName)).toBe("Codex");
    // Muted as the shell, it is muted as the tab, before anything is saved again.
    backend.layouts = { [FEATURE]: { ...backend.layouts[FEATURE], muted: [`terminal:${shell}`] } };
    backend.emit("tab_state_changed", { workspaces: backend.layouts, closed: [] });
    expect(isTabMuted(sessionOf("a"), "typed")).toBe(true);
    // The next thing saved is said of the tab, and nothing is left of the shell.
    actions.moveTabBy(row(), pick("agent:a1"), "right");
    await flush();
    expect(backend.layouts[FEATURE].order[0]).toBe("agent:typed");
    expect(backend.layouts[FEATURE].pinned).toEqual(["agent:typed"]);
    expect(backend.layouts[FEATURE].titles).toEqual({ "agent:typed": "dev server" });
    expect(JSON.stringify(backend.layouts[FEATURE])).not.toContain("terminal:");
  });

  it("is a terminal while no agent is in it: named, drawn and closed as one", async () => {
    // Its agent was working when it left the terminal: the status it was last in says nothing now.
    Object.assign(entry("a2"), { front: "terminal", terminalTitle: "Terminal 4" });
    await refreshSessions();
    const was = pick("agent:a2");
    expect(peerLabel(was, row().layout, harnessName)).toBe("Terminal 4");
    expect(peerKind(was, harnessName)).toBe("Terminal");
    expect(peerAgent(was)).toBeNull();
    expect(peerStateWords(was)).toBeNull();
    expect(actions.canRestartAgent(was)).toBe(false);
    expect(actions.busyTabs([was])).toEqual([]);
    // Its shell is asked about like any other, by the pane it runs in.
    expect(actions.busyTabs([was], new Set(["tab:a2"])).map((busy) => busy.reasons)).toEqual([["running a command"]]);
    const idle = () => actions.planBulkClose("idle", row().tabs, null).targets.map((tab) => tab.key);
    expect(idle()).not.toContain("agent:a2");
    // Its shell has exited: nothing is left running in it.
    await adoptPane({ id: "tab:a2", sessionId: "a", title: "Agent", hidden: true, owned: true });
    backend.emit("pty_exit", { id: "tab:a2", code: 1 });
    expect(peerStateWords(pick("agent:a2"))).toBe("exited (1)");
    expect(idle()).toContain("agent:a2");
    expect(actions.busyTabs([pick("agent:a2")], new Set(["tab:a2"]))).toEqual([]);
    // An agent the app has no chat for is in front of it: the tab is drawn as that agent's, and is still a terminal.
    expect(peerKind({ ...pick("agent:a2"), paneAgent: "opencode" } as PeerTab, () => "OpenCode")).toBe("OpenCode, running in a terminal");
  });

  it("duplicates as what it is now, and only restarts an agent the app started", async () => {
    Object.assign(entry("a1"), { front: "terminal" });
    Object.assign(entry("a3"), { front: "by_hand", permissionMode: "terminal" });
    await refreshSessions();
    expect(actions.canRestartAgent(pick("agent:a1"))).toBe(false);
    expect(actions.canRestartAgent(pick("agent:a2"))).toBe(true);
    expect(actions.canRestartAgent(pick("agent:a3"))).toBe(false);
    const made = await actions.duplicateTab(row(), pick("agent:a1"));
    expect(made.startsWith("terminal:")).toBe(true);
    expect(backend.callsOf("add_tab")).toEqual([]);
    expect(keys()[keys().indexOf("agent:a1") + 1]).toBe(made);
    // An agent started by hand runs in a mode only its terminal knows: its duplicate is started in the reader's usual one.
    await actions.duplicateTab(row(), pick("agent:a3"));
    expect((backend.callsOf("add_tab").at(-1)!.tab as { permissionMode: string }).permissionMode).not.toBe("terminal");
  });

  it("goes by the reader's name whatever runs in it, until they take it back", async () => {
    await actions.renamePeer(row(), pick("agent:a2"), "Flaky test hunt");
    await refreshSessions();
    expect(entry("a2").titlePinned).toBe(true);
    Object.assign(entry("a2"), { front: "terminal", terminalTitle: "Terminal 4" });
    await refreshSessions();
    expect(peerLabel(pick("agent:a2"), row().layout, harnessName)).toBe("Flaky test hunt");
    await actions.renamePeer(row(), pick("agent:a2"), null);
    await refreshSessions();
    expect(entry("a2").titlePinned).toBe(false);
    expect(hasOwnTitle(pick("agent:a2"), row().layout)).toBe(false);
    expect(peerLabel(pick("agent:a2"), row().layout, harnessName)).toBe("Terminal 4");
  });
});


describe("reopening from welcome", () => {
  const press = () => fireEvent.keyDown(document.body, { key: "y", code: "KeyY", shiftKey: true, metaKey: isMac, ctrlKey: !isMac });

  it.each(["single", "bulk", "browser"])("reopens after %s close using remapped keys without opening a shell", async (mode) => {
    if (mode !== "browser") {
      // Agent-only checkout: backend agent timestamps and page timestamps use separate fixture clocks.
      backend.pages = backend.pages.filter((page) => page.workspacePath !== FEATURE);
      await refreshBrowserPages();
    }
    if (mode === "bulk") {
      await actions.closeTabs(row(), actions.planBulkClose("all", row().tabs, null).targets, { kind: "agent", id: "a1" });
    } else {
      const last = mode === "browser" ? "browser:page-feature" : "agent:a1";
      for (const tab of [...row().tabs].filter((tab) => tab.key !== last)) await closePeer("a", tab, row().tabs, null);
      await closePeer("a", pick(last), row().tabs, null);
    }
    await flush();
    expect(store()).toMatchObject({ view: "welcome", selectedSessionId: null, closedWorkspaceSessionId: "a" });
    const shells = backend.callsOf("pty_spawn").length;
    render(createElement(WelcomeTabActions));
    setPrefs({ shortcuts: { "session.reopenTab": [] } });
    act(press);
    await flush();
    expect(store().selectedSessionId).toBeNull();
    setPrefs({ shortcuts: { "session.reopenTab": ["mod+shift+y"] } });
    act(press);
    await waitFor(() => expect(store().selectedSessionId).not.toBeNull());
    if (mode === "browser") {
      // The page comes back in the right panel, not as a tab of the row.
      expect(isPanelBrowserPage(backend.pages.at(-1)!.id)).toBe(true);
      expect(row().tabs).toEqual([]);
    } else {
      expect(row().tabs.map((tab) => tab.kind)).toEqual(["agent"]);
    }
    expect(backend.callsOf("pty_spawn")).toHaveLength(shells);
    expect(store().closedWorkspaceSessionId).toBeNull();
  });

  it("forgets the closed workspace after explicit creation navigation", async () => {
    await actions.closeTabs(row(), row().tabs, { kind: "agent", id: "a1" });
    selectSession(null);
    render(createElement(WelcomeTabActions));
    setPrefs({ shortcuts: { "session.reopenTab": ["mod+shift+y"] } });
    act(press);
    await flush();
    expect(store()).toMatchObject({ view: "new", selectedSessionId: null, closedWorkspaceSessionId: null });
    expect(backend.callsOf("reopen_tab")).toHaveLength(0);
  });
});


describe("split pane actions", () => {
  it("keeps navigation and bulk-close plans within the focused pane", () => {
    actions.moveTabToPane(row(), pick("agent:a3"), "right", { kind: "agent", id: "a1" });
    expect(store().selectedSessionId).toBe("a");
    const focused = paneRow(row());
    expect(focused.tabs.map((tab) => tab.key)).toEqual(["agent:a3"]);
    expect(actions.planBulkClose("all", focused.tabs, pick("agent:a3")).targets.map((tab) => tab.key)).toEqual(["agent:a3"]);
    actions.stepTab(focused, { kind: "agent", id: "a3" }, 1);
    expect(store().selectedSessionId).toBe("a");
  });

  it("closes the last tab of a pane and selects a tab of the other pane", async () => {
    actions.moveTabToPane(row(), pick("agent:a3"), "right", { kind: "agent", id: "a1" });
    const focused = paneRow(row());
    await closePeer("a", focused.tabs[0], focused.tabs, { kind: "agent", id: "a3" });
    expect(store().selectedSessionId).toBe("a");
    expect(getTerminalState().selected.a.id).not.toBe("a3");
    expect(row().layout.panes).toHaveLength(1);
    expect(row().layout.panes?.[0].tabs).not.toContain("agent:a3");
    expect(closedKeys()).toEqual(["agent:a3"]);
  });

  it("bulk-closing a whole pane leaves the other pane open and selected", async () => {
    actions.moveTabToPane(row(), pick("agent:a3"), "right", { kind: "agent", id: "a1" });
    const focused = paneRow(row());
    await actions.closeTabs(focused, focused.tabs, { kind: "agent", id: "a3" });
    expect(store().selectedSessionId).toBe("a");
    expect(closedKeys()).toEqual(["agent:a3"]);
    expect(row().tabs.some((tab) => tab.key === "agent:a1")).toBe(true);
  });
});

describe("a cloud session's row (#1325)", () => {
  const KEY = "cloud:org-1:ws-1:s-1";
  const session = (): Parameters<typeof import("./sessionTabs").remoteRow>[0] => ({
    id: KEY, projectPath: "/workspace/api", cwd: "/workspace/api", title: "Fix login", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [tabEntry("t-1", 0), tabEntry("t-2", 2)],
  });
  /** A runtime terminal: a shell (no tab, no run) unless the fields say otherwise. */
  const terminal = (id: string, fields: Record<string, unknown> = {}) =>
    ({ id, ptyId: id, number: 1, title: `Terminal ${id}`, exited: false, exitCode: null, gone: null, tabId: null, run: null, createdAt: Date.UTC(2026, 9, 1, 10, 0, 1), ...fields }) as unknown as import("./cloudTerminals").CloudTerminal;
  const TERMINALS = [terminal("sh-1"), terminal("agent-pty", { tabId: "t-1" }), terminal("run-1", { run: { kind: "setup" } })];
  let remote: { open: Mock<(tab: PeerTab) => void>; close: Mock<(tab: PeerTab) => Promise<void>>; current: () => import("./sessionTabs").TabRow; terminalView: () => null };
  const cloudRow = (): import("./sessionTabs").TabRow => sessionTabsModule.remoteRow(session(), TERMINALS, getTabState(), remote);
  let sessionTabsModule: typeof import("./sessionTabs");
  beforeEach(async () => {
    sessionTabsModule = await import("./sessionTabs");
    remote = { open: vi.fn<(tab: PeerTab) => void>(), close: vi.fn<(tab: PeerTab) => Promise<void>>(async () => undefined), current: () => cloudRow(), terminalView: () => null };
  });

  it("lists the runtime's agent tabs and shells by when they were opened, never an agent's own terminal or a script's run", () => {
    expect(cloudRow().tabs.map((tab) => tab.key)).toEqual(["agent:t-1", "terminal:sh-1", "agent:t-2"]);
    expect(cloudRow().workspace).toBe(`remote:${KEY}`);
  });

  it("keeps a pin and an order on this computer, without dropping tabs this computer's stores do not hold", async () => {
    actions.setTabPinned(cloudRow(), cloudRow().tabs[2], true);
    actions.moveTab(cloudRow(), cloudRow().tabs.find((tab) => tab.key === "agent:t-1")!, 2);
    expect(cloudRow().tabs.map((tab) => [tab.key, tab.pinned])).toEqual([["agent:t-2", true], ["terminal:sh-1", false], ["agent:t-1", false]]);
    expect(layoutOf(getTabState(), `remote:${KEY}`).pinned).toEqual(["agent:t-2"]);
    await flush();
    expect(backend.callsOf("set_tab_layout").map((args) => args.workspace)).toEqual([`remote:${KEY}`, `remote:${KEY}`]);
  });

  it("opens a tab through the session and splits it into a pane of this viewer's own", () => {
    actions.openTabAt(cloudRow(), 2);
    expect(remote.open).toHaveBeenLastCalledWith(expect.objectContaining({ key: "terminal:sh-1" }));
    actions.moveTabToPane(cloudRow(), cloudRow().tabs[2], "right");
    expect(layoutOf(getTabState(), `remote:${KEY}`).panes?.map((pane) => [pane.id, pane.tabs])).toEqual([["left", ["agent:t-1", "terminal:sh-1"]], ["right", ["agent:t-2"]]]);
    expect(remote.open).toHaveBeenLastCalledWith(expect.objectContaining({ key: "agent:t-2" }));
    // Nothing of this computer's own sessions or terminals was touched.
    expect(closedKeys()).toEqual([]);
  });

  it("closes a tab on the runtime, hands the view to its neighbour first, and forgets it in the layout", async () => {
    actions.setTabPinned(cloudRow(), cloudRow().tabs[2], true);
    // Pinned, it leads the row: its neighbour is the next tab, t-1.
    await actions.closeRemoteTab(cloudRow(), cloudRow().tabs[0], { kind: "agent", id: "t-2" });
    expect(remote.open).toHaveBeenCalledWith(expect.objectContaining({ key: "agent:t-1" }));
    expect(remote.close).toHaveBeenCalledWith(expect.objectContaining({ key: "agent:t-2" }));
    expect(layoutOf(getTabState(), `remote:${KEY}`).pinned).toEqual([]);
    expect(closedKeys()).toEqual([]);
  });

  it("goes back to a tab the runtime would not close", async () => {
    remote.close.mockRejectedValueOnce(new Error("Agent tabs close once the workspace is connected."));
    await expect(actions.closeRemoteTab(cloudRow(), cloudRow().tabs[0], { kind: "agent", id: "t-1" })).rejects.toThrow("connected");
    expect(remote.open.mock.calls.map(([tab]) => tab.key)).toEqual(["terminal:sh-1", "agent:t-1"]);
  });
});
