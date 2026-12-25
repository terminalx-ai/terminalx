import { cleanup, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { TabEntry } from "@/types/session";
import { continuationPrompt } from "@terminalx/portable/continuation";

const mocks = vi.hoisted(() => ({ events: {} as Record<string, AgentEvent[]>, invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke.mockImplementation(async (cmd: string, args?: { tabId?: string }) => (cmd === "load_tab_events" ? mocks.events[args?.tabId ?? ""] ?? [] : null)),
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent } from "@/lib/agentEvents";
import { EarlierConversation, handoffSource } from "./EarlierConversation";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

const SESSION = "session-1";
const tab = (id: string, harness: string): TabEntry => ({ id, harness, model: "", permissionMode: "default", status: "idle", created: "2026-12-01T10:00:00.000Z", modified: "2026-12-01T10:00:00.000Z" }) as TabEntry;
let seq = 0;
const event = (tabId: string, harness: string, payload: Payload): AgentEvent => ({ id: `e${++seq}`, seq, ts: "2026-12-01T10:00:00.000Z", sessionId: SESSION, tabId, harness, payload }) as AgentEvent;
const handoffFrom = (tabId: string, provider: string) => continuationPrompt({
  sessionId: SESSION, tabId, title: "Primes", provider, providerSessionId: null, cwd: "/work", sourceActive: false,
  transcriptPath: "/history.jsonl", fullUnavailableReason: null, lastPrompt: null, lastUpdate: null, partialCapture: null,
}, "full");
const turn = (tabId: string, harness: string, prompt: string, answer: string) => [
  event(tabId, harness, { type: "user_message", text: prompt, queued: false } as Payload),
  event(tabId, harness, { type: "turn_started" } as Payload),
  event(tabId, harness, { type: "assistant_text", text: answer } as Payload),
  event(tabId, harness, { type: "turn_completed", status: "ok" } as Payload),
];

describe("the conversation before a switch", () => {
  const claude = tab("claude-tab", "claude");
  const antigravity = tab("antigravity-tab", "antigravity");
  const unrelated = tab("other-tab", "codex");
  const current = tab("current-tab", "claude");
  const tabs = [claude, unrelated, antigravity, current];

  it("follows a handoff back to the tab it came from in this session only", () => {
    expect(handoffSource(handoffFrom("claude-tab", "claude"), SESSION, tabs, new Set(["antigravity-tab"]))?.id).toBe("claude-tab");
    expect(handoffSource("List three primes", SESSION, tabs, new Set())).toBeNull();
    // Its tab was closed since: the handoff says which chat it was, and which agent's.
    expect(handoffSource(handoffFrom("closed-tab", "codex"), SESSION, tabs, new Set())).toEqual({ id: "closed-tab", harness: "codex" });
    // Another session's conversation, or one already shown, is not drawn again here.
    expect(handoffSource(handoffFrom("claude-tab", "claude").replace(`"workspaceId": "${SESSION}"`, '"workspaceId": "elsewhere"'), SESSION, tabs, new Set())).toBeNull();
    expect(handoffSource(handoffFrom("claude-tab", "claude"), SESSION, tabs, new Set(["claude-tab"]))).toBeNull();
  });

  it("shows every earlier agent's turns, oldest first, read-only, with each switch as one line", async () => {
    mocks.events = {
      "claude-tab": [...turn("claude-tab", "claude", "List three primes below 20.", "2, 3, 5"), ...turn("claude-tab", "claude", "Add them up.", "Their sum is ten")],
      "antigravity-tab": turn("antigravity-tab", "antigravity", handoffFrom("claude-tab", "claude"), "Picked up: the sum is 10."),
      "other-tab": turn("other-tab", "codex", "Unrelated question", "Unrelated answer"),
    };
    render(<EarlierConversation sessionId={SESSION} logSessionId={SESSION} tabs={tabs} currentTabId="current-tab" firstPrompt={handoffFrom("antigravity-tab", "antigravity")} cwd="/work" />);
    const earlier = await screen.findByTestId("earlier-conversation");
    await waitFor(() => expect(earlier.textContent).toContain("Picked up: the sum is 10."));
    const text = earlier.textContent ?? "";
    const order = ["List three primes below 20.", "2, 3, 5", "Add them up.", "Their sum is ten", "Switched from Claude to Antigravity", "Picked up: the sum is 10."].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The handoff text itself is never shown, nor an unrelated tab of the session.
    expect(text).not.toContain("Continue work from the prior TerminalX conversation");
    expect(text).not.toContain("Unrelated");
    // Read-only: a conversation that is over can be copied from, not edited, retried or reset.
    expect(screen.queryAllByRole("button", { name: /Edit message|Retry|Undo|Reset|Send again/ })).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Copy answer" }).length).toBeGreaterThan(0);
  });

  it("reads a remote session's earlier chat through its own reader, and keeps the runtime's paths out of it", async () => {
    mocks.invoke.mockClear();
    const stop = vi.fn();
    const read = vi.fn((tabId: string) => {
      for (const saved of turn(tabId, "claude", "Where is the config?", "In config/app.toml")) {
        applyEvent({ ...saved, sessionId: "runtime-1", ...(saved.payload.type === "user_message" ? { payload: { ...saved.payload, images: [{ url: "/home/vm/shot.png", name: "shot.png" }] } } : {}) } as AgentEvent);
      }
      return stop;
    });
    const remote = [tab("vm-first", "claude"), tab("vm-now", "codex")];
    const handoff = handoffFrom("vm-first", "claude").replace(`"workspaceId": "${SESSION}"`, '"workspaceId": "runtime-1"');
    const { unmount } = render(<EarlierConversation sessionId="runtime-1" logSessionId="runtime-1" tabs={remote} currentTabId="vm-now" firstPrompt={handoff} cwd="/w" remote read={read} />);
    const earlier = await screen.findByTestId("earlier-conversation");
    await waitFor(() => expect(earlier.textContent).toContain("In config/app.toml"));
    expect(read).toHaveBeenCalledExactlyOnceWith("vm-first");
    // This computer has no log of it, and cannot load a picture by the runtime's path.
    expect(mocks.invoke).not.toHaveBeenCalledWith("load_tab_events", expect.anything());
    expect(earlier.querySelector("img[src*='/home/vm']")).toBeNull();
    unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("keeps the earlier chats in place, without a gap, when their tabs are closed", async () => {
    mocks.events = {
      "claude-tab": turn("claude-tab", "claude", "List three primes below 20.", "2, 3, 5"),
      "antigravity-tab": turn("antigravity-tab", "antigravity", handoffFrom("claude-tab", "claude"), "Picked up: the sum is 10."),
    };
    const chat = (open: TabEntry[]) => <EarlierConversation sessionId={SESSION} logSessionId={SESSION} tabs={open} currentTabId="current-tab" firstPrompt={handoffFrom("antigravity-tab", "antigravity")} cwd="/work" />;
    const { rerender } = render(chat(tabs));
    const answer = await screen.findByText("2, 3, 5");
    for (const open of [[claude, current], [current]]) {
      rerender(chat(open));
      // The very same turns: drawn again, the chat would lose the reader's place.
      expect(screen.getByText("2, 3, 5")).toBe(answer);
      expect(screen.getByTestId("earlier-conversation").textContent).toContain("Picked up: the sum is 10.");
    }
  });

  it("draws only the line naming the agent when the closed chat can no longer be read", async () => {
    mocks.events = {};
    mocks.invoke.mockImplementationOnce(async () => { throw new Error("tab not found"); });
    render(<EarlierConversation sessionId={SESSION} logSessionId={SESSION} tabs={[current]} currentTabId="current-tab" firstPrompt={handoffFrom("gone-tab", "claude")} waitingFor={{ agent: "codex" }} cwd="/work" />);
    expect((await screen.findByTestId("switch-waiting")).textContent).toContain("Switched from Claude to Codex");
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("load_tab_events_tail", expect.objectContaining({ tabId: "gone-tab" })));
    expect(screen.queryAllByRole("button", { name: "Copy answer" })).toHaveLength(0);
  });

  it("loads all older tail pages of a handed-off tab so multi-hop handoff chains stay intact", async () => {
    const hop1 = turn("hop-1", "claude", "Original question", "Original answer");
    const hop2Start = turn("hop-2", "antigravity", handoffFrom("hop-1", "claude"), "Middle answer 1");
    const hop2Tail = turn("hop-2", "antigravity", "Follow-up in hop-2", "Middle answer 2");
    mocks.invoke.mockImplementation(async (cmd: string, args?: { tabId?: string; before?: number }) => {
      if (cmd === "load_tab_events_tail") {
        if (args?.tabId === "hop-2") {
          if (args.before == null) {
            return { events: hop2Tail, hasMoreOlder: true, oldestSeq: hop2Tail[0].seq };
          }
          return { events: hop2Start, hasMoreOlder: false, oldestSeq: hop2Start[0].seq };
        }
        if (args?.tabId === "hop-1") {
          return { events: hop1, hasMoreOlder: false, oldestSeq: hop1[0].seq };
        }
      }
      return null;
    });
    const chainTabs = [tab("hop-1", "claude"), tab("hop-2", "antigravity"), current];
    render(
      <EarlierConversation
        sessionId={SESSION}
        logSessionId={SESSION}
        tabs={chainTabs}
        currentTabId="current-tab"
        firstPrompt={handoffFrom("hop-2", "antigravity")}
        cwd="/work"
      />,
    );
    const earlier = await screen.findByTestId("earlier-conversation");
    await waitFor(() => {
      expect(earlier.textContent).toContain("Original answer");
      expect(earlier.textContent).toContain("Middle answer 1");
      expect(earlier.textContent).toContain("Middle answer 2");
    });
  });

  it("draws nothing when the conversation did not come from a switch in this session", () => {
    const { container } = render(<EarlierConversation sessionId={SESSION} logSessionId={SESSION} tabs={tabs} currentTabId="current-tab" firstPrompt="List three primes" cwd="/work" />);
    expect(container.textContent).toBe("");
  });
});

describe("a new session waiting for its first message", () => {
  it("says what it was forked from, with nothing running, even though that chat is another session", () => {
    const forkedFromElsewhere = continuationPrompt({
      sessionId: "parent-session", tabId: "parent-tab", title: "Primes", provider: "claude", providerSessionId: null, cwd: "/work", sourceActive: false,
      transcriptPath: "/history.jsonl", fullUnavailableReason: null, lastPrompt: null, lastUpdate: null, partialCapture: null,
    }, "full");
    render(<EarlierConversation sessionId={SESSION} logSessionId={SESSION} tabs={[tab("only", "claude")]} currentTabId="only" firstPrompt={forkedFromElsewhere} cwd="/work" waitingFor={{ agent: "claude" }} />);
    expect(screen.getByTestId("switch-waiting").textContent).toContain("Forked from Primes");
    expect(screen.queryByText("Continue work from the prior TerminalX conversation")).toBeNull();
  });
});
