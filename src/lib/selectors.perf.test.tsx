import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as paletteMod from "./commandPalette";
import { applyEvent, dropTabLog, useTabLogCommitted, useTabLogEvents, useTabLogProgressPast, useTabLogStream } from "./agentEvents";
import { getPaletteIndex, upsertSession, useSessionSelector } from "./sessions";
import { removeResourceOptimistically, useStatusSelector } from "./status";

afterEach(() => {
  cleanup();
  dropTabLog("sel-s", "sel-t");
});

describe("narrow selectors & lazy palette index (P-12)", () => {
  it("defers buildPaletteIndex until getPaletteIndex is called", () => {
    const spy = vi.spyOn(paletteMod, "buildPaletteIndex");
    try {
      upsertSession({
        id: "lazy-palette-session",
        title: "Lazy test",
        projectPath: "/repo",
        cwd: "/repo",
        created: "2026-11-27T00:00:00Z",
        modified: "2026-11-27T00:00:00Z",
        archived: false,
        pinned: false,
        worktreeRemoved: false,
        activeTab: "t1",
        tabs: [],
      });
      // Store mutation must NOT eagerly run buildPaletteIndex while the palette is closed.
      expect(spy).not.toHaveBeenCalled();

      const first = getPaletteIndex();
      expect(spy).toHaveBeenCalledTimes(1);
      // Subsequent read with unchanged store slices hits the cache.
      const second = getPaletteIndex();
      expect(second).toBe(first);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("useTabLogEvents ignores 60fps streaming delta frames and only updates on committed events", () => {
    let renders = 0;
    function Probe() {
      renders++;
      const { events, version } = useTabLogEvents("sel-s", "sel-t");
      return <div data-count={events.length} data-ver={version} />;
    }
    const { container } = render(<Probe />);
    expect(renders).toBe(1);

    // Emit streaming deltas: committed events snapshot stays identical -> zero re-renders.
    act(() => {
      applyEvent({
        id: "d1",
        sessionId: "sel-s",
        tabId: "sel-t",
        harness: "claude",
        seq: 1,
        ts: "2026-11-27T10:00:00Z",
        payload: { type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "hi" },
      });
    });
    expect(renders).toBe(1);

    // Emit a committed event: updates immediately.
    act(() => {
      applyEvent({
        id: "c1",
        sessionId: "sel-s",
        tabId: "sel-t",
        harness: "claude",
        seq: 2,
        ts: "2026-11-27T10:00:01Z",
        payload: { type: "user_message", text: "hello", queued: false },
      });
    });
    expect(renders).toBe(2);
    expect(container.firstElementChild?.getAttribute("data-count")).toBe("1");
  });

  it("isolates streaming deltas into useTabLogStream while keeping useTabLogCommitted and idle useTabLogProgressPast stable", () => {
    let committedRenders = 0;
    let streamRenders = 0;
    let progressRenders = 0;
    function Probe({ afterSeq }: { afterSeq: number | null }) {
      const committed = useTabLogCommitted("sel-s", "sel-t");
      const stream = useTabLogStream("sel-s", "sel-t");
      const past = useTabLogProgressPast("sel-s", "sel-t", afterSeq);
      return <div data-events={committed.events.length} data-stream={stream[0]?.text ?? ""} data-past={String(past)} />;
    }
    function CommittedOnly() {
      committedRenders++;
      const committed = useTabLogCommitted("sel-s", "sel-t");
      return <span data-testid="committed-len">{committed.events.length}</span>;
    }
    function StreamOnly() {
      streamRenders++;
      const stream = useTabLogStream("sel-s", "sel-t");
      return <span data-testid="stream-text">{stream[0]?.text ?? ""}</span>;
    }
    function ProgressOnly({ afterSeq }: { afterSeq: number | null }) {
      progressRenders++;
      const past = useTabLogProgressPast("sel-s", "sel-t", afterSeq);
      return <span data-testid="progress-past">{String(past)}</span>;
    }

    const { rerender, getByTestId } = render(
      <>
        <CommittedOnly />
        <StreamOnly />
        <ProgressOnly afterSeq={null} />
        <Probe afterSeq={1} />
      </>,
    );
    expect(committedRenders).toBe(1);
    expect(streamRenders).toBe(1);
    expect(progressRenders).toBe(1);

    // Leading-edge text delta flushes immediately: only stream subscriber re-renders.
    act(() => {
      applyEvent({
        id: "d-stream-1",
        sessionId: "sel-s",
        tabId: "sel-t",
        harness: "claude",
        seq: 1,
        ts: "2026-11-27T10:00:00Z",
        payload: { type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "hello" },
      });
    });
    expect(committedRenders).toBe(1);
    expect(streamRenders).toBe(2);
    expect(progressRenders).toBe(1);
    expect(getByTestId("stream-text").textContent).toBe("hello");

    // Arm progress tracking at seq 1, then advance via a streaming delta at seq 2.
    rerender(
      <>
        <CommittedOnly />
        <StreamOnly />
        <ProgressOnly afterSeq={1} />
        <Probe afterSeq={1} />
      </>,
    );
    const rendersBeforeProgress = progressRenders;
    expect(getByTestId("progress-past").textContent).toBe("false");

    // Emit an urgent committed progress event at seq 2: flips useTabLogProgressPast to true once.
    act(() => {
      applyEvent({
        id: "c-commit-2",
        sessionId: "sel-s",
        tabId: "sel-t",
        harness: "claude",
        seq: 2,
        ts: "2026-11-27T10:00:01Z",
        payload: { type: "turn_completed", status: "ok", authFailed: false },
      });
    });
    expect(getByTestId("progress-past").textContent).toBe("true");
    expect(progressRenders).toBe(rendersBeforeProgress + 1);
    expect(getByTestId("committed-len").textContent).toBe("1");

    // Further progress past seq 1 keeps useTabLogProgressPast at true with zero additional renders.
    act(() => {
      applyEvent({
        id: "c-commit-3",
        sessionId: "sel-s",
        tabId: "sel-t",
        harness: "claude",
        seq: 3,
        ts: "2026-11-27T10:00:02Z",
        payload: { type: "turn_completed", status: "ok", authFailed: false },
      });
    });
    expect(getByTestId("progress-past").textContent).toBe("true");
    expect(progressRenders).toBe(rendersBeforeProgress + 1);
  });

  it("useStatusSelector & useSessionSelector avoid re-renders on unrelated slice mutations", () => {
    let statusRenders = 0;
    function StatusProbe() {
      statusRenders++;
      const visible = useStatusSelector((s) => s.settings.visible);
      return <span>{String(visible)}</span>;
    }
    let sessionRenders = 0;
    function SessionProbe() {
      sessionRenders++;
      const selected = useSessionSelector((s) => s.selectedSessionId);
      return <span>{selected ?? "none"}</span>;
    }
    render(<><StatusProbe /><SessionProbe /></>);
    expect(statusRenders).toBe(1);
    expect(sessionRenders).toBe(1);

    act(() => {
      removeResourceOptimistically("nonexistent-pane");
    });
    expect(statusRenders).toBe(1);

    act(() => {
      upsertSession({
        id: "unrelated-bg-session",
        title: "Background",
        projectPath: "/repo",
        cwd: "/repo",
        created: "2026-11-27T00:00:00Z",
        modified: "2026-11-27T00:00:00Z",
        archived: false,
        pinned: false,
        worktreeRemoved: false,
        activeTab: "t1",
        tabs: [],
      });
    });
    expect(sessionRenders).toBe(1);
  });
});
