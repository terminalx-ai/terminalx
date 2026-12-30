import "@testing-library/dom";
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const counters = vi.hoisted(() => ({
  avatarRenders: 0,
  tokenizeCalls: 0,
}));

vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));

vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);

vi.mock("@/lib/machineConnections", async (original) => ({
  ...(await original<typeof import("@/lib/machineConnections")>()),
  useMachineConnections: () => ({
    ready: true,
    connections: {},
    attachErrors: {},
    error: null,
    machines: [],
    states: {},
  }),
}));

vi.mock("@/components/orchestration/SwarmHiveGraph", async (original) => {
  const actual = await original<typeof import("@/components/orchestration/SwarmHiveGraph")>();
  return {
    ...actual,
    SwarmMascotAvatar: (props: Parameters<typeof actual.SwarmMascotAvatar>[0]) => {
      counters.avatarRenders += 1;
      return actual.SwarmMascotAvatar(props);
    },
  };
});

vi.mock("@/lib/swarmBoard", async (original) => {
  const actual = await original<typeof import("@/lib/swarmBoard")>();
  return {
    ...actual,
    tokenizeMessageContent: (text: string) => {
      counters.tokenizeCalls += 1;
      return actual.tokenizeMessageContent(text);
    },
  };
});

import type { SwarmBoardState, SwarmMessage } from "@/lib/swarmBoard";
import { resetSwarmBoards } from "@/lib/swarmBoardMemory";
import { computeVisibleMessageWindow, SwarmBoardView } from "./SwarmBoardView";

function buildLargeSwarmState(messageCount: number): SwarmBoardState {
  const workerNames = ["coordinator", "worker-api", "worker-ui", "worker-db", "worker-test", "verifier"];
  const workers = workerNames.map((name, i) => ({
    id: `w-${i}`,
    name,
    model: i === 0 ? "claude-opus-4-6" : "claude-sonnet-4-6",
    state: (i % 3 === 0 ? "working" : i % 3 === 1 ? "waiting" : "done") as "working" | "waiting" | "done",
    ownedSlice: `slice-${i}`,
    machineTarget: { kind: "local" as const, hostId: "local", label: "Local host" },
  }));
  const threads = [
    { id: "t-backend", title: "Backend Pipeline", status: "active" as const, createdAt: "2026-12-03T18:00:00Z" },
    { id: "t-frontend", title: "Frontend Polish", status: "active" as const, createdAt: "2026-12-03T18:05:00Z" },
  ];
  const baseMs = Date.UTC(2026, 11, 3, 18, 0, 0);
  const messages: SwarmMessage[] = Array.from({ length: messageCount }, (_, i) => {
    const seq = i + 1;
    const sender = workerNames[i % workerNames.length];
    const target = workerNames[(i + 1) % workerNames.length];
    const verbose = i % 3 === 0;
    const text =
      seq === 1
        ? `@all unique-kickoff-marker starting swarm run.`
        : verbose
          ? `@${target} Update on performance benchmark #${Math.max(1, seq - 3)} in @#perf:\n` +
            `Strict Ownership: module-${i % 20}.ts\n` +
            `Line 3: Verified pipeline throughput across slices.\n` +
            `Line 4: Checked latency regression against baseline (see #${Math.max(1, seq - 1)}).\n` +
            `Line 5: Added unit tests covering streaming updates.\n` +
            `Line 6: \`\`\`ts\nconst ok = true;\n\`\`\`\n` +
            `Line 7: Ready for @verifier review.`
          : `@${target} Checked slice ${i % 20} (re #${Math.max(1, seq - 1)}) — performance looks solid, handing off to @coordinator.`;
    return {
      seq,
      sender,
      text,
      createdAt: new Date(baseMs + seq * 1500).toISOString(),
      threadId: i % 2 === 0 ? "t-backend" : "t-frontend",
      ...(i % 10 === 0 ? { isDone: true, tags: ["milestone"] } : {}),
    };
  });
  return {
    swarmId: `swarm-perf-${messageCount}`,
    title: `Performance Swarm (${messageCount} messages)`,
    lastReadSeq: Math.max(0, messageCount - 20),
    workers,
    threads,
    messages,
  };
}

beforeEach(() => {
  counters.avatarRenders = 0;
  counters.tokenizeCalls = 0;
});

afterEach(() => {
  cleanup();
  resetSwarmBoards();
});

describe("SwarmBoardView performance and windowing regressions", () => {
  it("does not re-render settled message rows or re-tokenize content while typing in the composer at 1,500 messages", () => {
    const onSendMessage = vi.fn();
    const state = buildLargeSwarmState(1500);

    const { container } = render(
      <SwarmBoardView state={state} initialTab="board" onSendMessage={onSendMessage} />,
    );

    const mountedRows = container.querySelectorAll("article").length;
    expect(mountedRows).toBe(40);
    expect(counters.avatarRenders).toBe(40);
    expect(counters.tokenizeCalls).toBe(40);

    // Opening the composer and typing 20 keystrokes must not re-render any settled message row.
    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    const input = screen.getByTestId("swarm-composer-input");
    const draft = "@coordinator status!";
    for (let k = 1; k <= draft.length; k++) {
      fireEvent.change(input, { target: { value: draft.slice(0, k) } });
    }

    expect(counters.avatarRenders).toBe(40);
    expect(counters.tokenizeCalls).toBe(40);
    expect(container.querySelectorAll("article").length).toBe(40);

    fireEvent.click(screen.getByTestId("swarm-composer-send"));
    expect(onSendMessage).toHaveBeenCalledWith({
      text: "@coordinator status!",
      threadId: undefined,
      replyToSeq: undefined,
      mentions: ["coordinator"],
    });
  });

  it("keeps DOM node count bounded and avoids re-rendering settled rows across search, single-row expand, and message append", () => {
    const state = buildLargeSwarmState(1500);
    const { container, rerender } = render(
      <SwarmBoardView state={state} initialTab="board" onSendMessage={() => {}} />,
    );

    expect(container.querySelectorAll("article").length).toBe(40);
    expect(screen.getByTestId("swarm-message-1500")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();

    // Typing a broad search prefix keeps the exact same tail window mounted with zero row re-renders.
    const searchInput = screen.getByTestId("swarm-search-input");
    for (const prefix of ["p", "pe", "per", "perf"]) {
      fireEvent.change(searchInput, { target: { value: prefix } });
    }
    expect(container.querySelectorAll("article").length).toBe(40);
    expect(counters.avatarRenders).toBe(40);
    expect(counters.tokenizeCalls).toBe(40);

    // Searching for an old message outside the tail window still finds and renders it immediately.
    fireEvent.change(searchInput, { target: { value: "unique-kickoff-marker" } });
    expect(container.querySelectorAll("article").length).toBe(1);
    expect(screen.getByTestId("swarm-message-1")).toBeTruthy();

    // Clearing search restores the bounded tail window.
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(container.querySelectorAll("article").length).toBe(40);
    const rendersBeforeExpand = counters.avatarRenders;

    // Expanding one verbose row (seq 1498 -> index 1497, 1497 % 3 === 0) re-renders only that row.
    fireEvent.click(screen.getByTestId("swarm-message-details-toggle-1498"));
    expect(counters.avatarRenders).toBe(rendersBeforeExpand + 1);

    // Appending one new message renders only the incoming row while settled window rows stay cached.
    const rendersBeforeAppend = counters.avatarRenders;
    const appendedState: SwarmBoardState = {
      ...state,
      messages: [
        ...state.messages,
        {
          seq: 1501,
          sender: "verifier",
          text: "@coordinator [done] Final verification complete.",
          createdAt: "2026-12-03T19:00:00Z",
          threadId: "t-backend",
          isDone: true,
        },
      ],
    };
    rerender(<SwarmBoardView state={appendedState} initialTab="board" onSendMessage={() => {}} />);
    expect(screen.getByTestId("swarm-message-1501")).toBeTruthy();
    expect(container.querySelectorAll("article").length).toBe(40);
    expect(counters.avatarRenders).toBe(rendersBeforeAppend + 1);
  });

  it("reveals earlier messages via Show earlier fallback and virtualizes a measured scroll viewport", () => {
    // Pure window math checks across small, fallback, and scrolled measured viewports.
    const smallTops = Array.from({ length: 21 }, (_, i) => i * 84);
    expect(computeVisibleMessageWindow(smallTops, 0, 0, true)).toEqual({ start: 0, end: 20 });

    const largeTops = Array.from({ length: 1501 }, (_, i) => i * 84);
    expect(computeVisibleMessageWindow(largeTops, 0, 0, true)).toEqual({ start: 1460, end: 1500 });
    const topWindow = computeVisibleMessageWindow(largeTops, 0, 600, false);
    expect(topWindow.start).toBe(0);
    expect(topWindow.end).toBeLessThan(30);
    const tailWindow = computeVisibleMessageWindow(largeTops, 0, 600, true);
    expect(tailWindow.end).toBe(1500);
    expect(tailWindow.start).toBeGreaterThan(1470);

    // Non-measured jsdom fallback exposes "Show earlier messages" to step back to seq #1.
    const state = buildLargeSwarmState(120);
    const { container } = render(<SwarmBoardView state={state} initialTab="board" />);
    expect(container.querySelectorAll("article").length).toBe(40);
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();

    fireEvent.click(screen.getByTestId("swarm-feed-show-earlier"));
    expect(container.querySelectorAll("article").length).toBe(80);

    fireEvent.click(screen.getByTestId("swarm-feed-show-earlier"));
    expect(container.querySelectorAll("article").length).toBe(120);
    expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
    expect(screen.queryByTestId("swarm-feed-show-earlier")).toBeNull();

    // Measured viewport switches to spacer-backed scroll virtualization when scrolled to top.
    cleanup();
    const measuredState = buildLargeSwarmState(150);
    render(<SwarmBoardView state={measuredState} initialTab="board" />);
    const scroller = screen.getByTestId("swarm-feed");
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 150 * 84 });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);

    expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-150")).toBeNull();
    expect(screen.getByTestId("swarm-feed-bottom-spacer")).toBeTruthy();

    // Filtering while scrolled up with Follow enabled must re-pin scrollTop to the bottom instead of stranding over blank spacer.
    const search = screen.getByTestId("swarm-search-input");
    fireEvent.change(search, { target: { value: "perf" } });
    expect(screen.getByTestId("swarm-message-150")).toBeTruthy();
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);

    // Clear search, turn Follow off, and remount in a measured viewport (clientHeight=500 on mount):
    // top messages must render immediately at scrollTop=0 with no blank top spacer and no manual scroll.
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("swarm-filter-toggle"));
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByTestId("swarm-tab-overview"));
    const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    try {
      fireEvent.click(screen.getByTestId("swarm-tab-board"));
      expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
      expect(screen.queryByTestId("swarm-feed-top-spacer")).toBeNull();
    } finally {
      heightSpy.mockRestore();
      widthSpy.mockRestore();
    }
  });

  it("does not eagerly tokenize all messages on Overview/Members tabs and preserves edited reply draft across tab switches", () => {
    const state = buildLargeSwarmState(200);
    render(<SwarmBoardView state={state} initialTab="overview" onSendMessage={() => {}} />);
    // Overview computes latestMessageByWorker without tokenizing all 200 messages (only visible recent highlights).
    expect(counters.tokenizeCalls).toBeLessThan(20);

    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    expect(counters.tokenizeCalls).toBeLessThan(20);

    // Open Reply composer on Messages tab, replace the auto-prefilled @mention with @all, switch tabs and return.
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    fireEvent.click(screen.getByTestId("swarm-reply-btn-200"));
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(input.value.startsWith("@")).toBe(true);
    fireEvent.change(input, { target: { value: "@all custom edited draft" } });

    fireEvent.click(screen.getByTestId("swarm-tab-overview"));
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    const restoredInput = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(restoredInput.value).toBe("@all custom edited draft");
  });

  it("preserves reply prefill, Escape handling, and unsent draft across composer toggles", () => {
    const state = buildLargeSwarmState(10);
    const { rerender } = render(
      <SwarmBoardView state={state} initialTab="board" onSendMessage={() => {}} />,
    );

    // Reply while closed opens the composer with the prefilled handle and sequence reference.
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(input.value).toBe("@worker-api (re #2) ");

    // Clicking reply on a different sender while already open prepends the new mention prefix.
    fireEvent.click(screen.getByTestId("swarm-reply-btn-3"));
    expect(input.value).toContain("@worker-ui (re #3) ");

    // First Escape cancels the reply target while keeping the composer open; second Escape closes it.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("swarm-replying-banner")).toBeNull();
    expect(screen.getByTestId("swarm-composer-form")).toBeTruthy();

    fireEvent.change(input, { target: { value: "unsent draft text" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("swarm-composer-form")).toBeNull();

    // Reopening restores the unsent draft for the same swarm, and switching swarmId clears it.
    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    expect((screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement).value).toBe(
      "unsent draft text",
    );

    rerender(
      <SwarmBoardView
        state={{ ...state, swarmId: "swarm-perf-next" }}
        initialTab="board"
        onSendMessage={() => {}}
      />,
    );
    expect(screen.queryByTestId("swarm-composer-form")).toBeNull();
    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    expect((screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("applies reply prefill under React.StrictMode and stops auto-scrolling or blanking when Follow is turned off", () => {
    // 1. StrictMode double-invokes useState initializers and effects: Reply while closed must still prefill.
    const small = buildLargeSwarmState(10);
    render(
      <StrictMode>
        <SwarmBoardView state={small} initialTab="board" onSendMessage={() => {}} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(input.value).toBe("@worker-api (re #2) ");
    fireEvent.change(input, { target: { value: "@all strict edited" } });
    fireEvent.click(screen.getByTestId("swarm-tab-overview"));
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    expect((screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement).value).toBe("@all strict edited");

    // 2. Turning Follow off below 40 messages and crossing 40 messages keeps scrollTop=0 anchored on message #1 without blank spacer.
    cleanup();
    const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const gbrSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      top: 0,
      bottom: 96,
      left: 0,
      right: 600,
      width: 600,
      height: 96,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));
    try {
      const below40 = buildLargeSwarmState(35);
      const { rerender } = render(<SwarmBoardView state={below40} initialTab="board" />);
      const scroller = screen.getByTestId("swarm-feed");
      scroller.scrollTop = 0;

      // Turn Follow off while at <= 40 messages, then cross 40 messages to 60.
      fireEvent.click(screen.getByTestId("swarm-filter-toggle"));
      fireEvent.click(screen.getByRole("switch"));
      const above40 = buildLargeSwarmState(60);
      rerender(<SwarmBoardView state={above40} initialTab="board" />);

      expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
      expect(screen.queryByTestId("swarm-feed-top-spacer")).toBeNull();
      expect(scroller.scrollTop).toBe(0);

      // 3. Even if scrolled near the bottom with Follow off, new messages must NOT auto-scroll to scrollHeight.
      const fixedScrollTop = 120;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 600 });
      scroller.scrollTop = fixedScrollTop;
      fireEvent.scroll(scroller);

      const appended: SwarmBoardState = {
        ...above40,
        messages: [
          ...above40.messages,
          {
            seq: 61,
            sender: "verifier",
            text: "Incoming message while Follow is off",
            createdAt: "2026-12-03T19:30:00Z",
            threadId: "t-backend",
          },
        ],
      };
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 900 });
      rerender(<SwarmBoardView state={appended} initialTab="board" />);
      expect(scroller.scrollTop).toBe(fixedScrollTop);
    } finally {
      heightSpy.mockRestore();
      widthSpy.mockRestore();
      gbrSpy.mockRestore();
    }
  });
});
