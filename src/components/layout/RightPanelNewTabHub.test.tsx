import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeLaunchUrl,
  RightPanelNewTabHub,
  RightPanelSideQuestionTab,
} from "./RightPanelNewTabHub";
import { resetSideQuestionsForTest } from "@/lib/sideQuestions";
import { getDraft, setDraft } from "@/lib/drafts";
import type { AgentEvent } from "@/types/events";

afterEach(() => {
  cleanup();
  resetSideQuestionsForTest();
});

describe("normalizeLaunchUrl", () => {
  it("normalizes http, https, localhost, domain, and artifact:// URLs", () => {
    expect(normalizeLaunchUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(normalizeLaunchUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeLaunchUrl("docs.terminalx.ai")).toBe("https://docs.terminalx.ai");
    expect(normalizeLaunchUrl("artifact://session-1/report.html")).toBe("artifact://session-1/report.html");
    expect(normalizeLaunchUrl("search words with space")).toBeNull();
  });
});

describe("RightPanelNewTabHub", () => {
  it("shows Changes (not duplicate Review) and routes artifact:// URLs and contextual clicks", () => {
    const onOpenCoreTab = vi.fn();
    const onOpenHubTab = vi.fn();
    const onOpenUrl = vi.fn();
    const onOpenModifiedFile = vi.fn();
    const onOpenSubagent = vi.fn();

    render(
      <RightPanelNewTabHub
        isGit
        changesCount={4}
        checksFailing={false}
        activeSwarmId="swarm-1"
        hasArtifacts
        hasBrowser
        hasPorts={false}
        portsCount={0}
        hasComputer={false}
        hasTerminals
        openFiles={[]}
        modifiedFiles={[{ path: "src/components/layout/RightPanel.tsx", status: "modified", additions: 12, deletions: 3 }]}
        pullRequests={[{ number: 1775, title: "AntiMatter parity" }]}
        subagents={[
          {
            id: "w-1",
            name: "verifier",
            role: "QA",
            model: "gemini",
            state: "working",
            ownedSlice: "WebKit QA",
            machineTarget: { kind: "local" as const, hostId: "local" },
          },
        ]}
        onOpenCoreTab={onOpenCoreTab}
        onOpenHubTab={onOpenHubTab}
        onOpenUrl={onOpenUrl}
        onOpenModifiedFile={onOpenModifiedFile}
        onOpenSubagent={onOpenSubagent}
      />,
    );

    const changesBtn = screen.getByTestId("hub-open-changes");
    expect(changesBtn.textContent).toContain("Changes");
    expect(changesBtn.textContent).not.toContain("Review");
    fireEvent.click(changesBtn);
    expect(onOpenCoreTab).toHaveBeenCalledWith("changes");

    fireEvent.click(screen.getByText("RightPanel.tsx"));
    expect(onOpenModifiedFile).toHaveBeenCalledWith("src/components/layout/RightPanel.tsx");

    fireEvent.click(screen.getByText("#1775"));
    expect(onOpenCoreTab).toHaveBeenCalledWith("branch");

    fireEvent.click(screen.getByText("verifier"));
    expect(onOpenSubagent).toHaveBeenCalledWith(expect.objectContaining({ name: "verifier" }));

    // Typing an artifact:// URL shows launch action and routes on Enter.
    const input = screen.getByTestId("hub-search-input");
    fireEvent.change(input, { target: { value: "artifact://s1/preview.html" } });
    fireEvent.submit(input.closest("form")!);
    expect(onOpenUrl).toHaveBeenCalledWith("artifact://s1/preview.html");
  });
});

describe("RightPanelSideQuestionTab", () => {
  const sampleEvents: AgentEvent[] = [
    {
      id: "e1",
      sessionId: "s-sq",
      tabId: "tab-1",
      harness: "claude",
      seq: 1,
      ts: "2026-12-05T10:00:00Z",
      payload: { type: "user_message", text: "Fix the narrow panel overflow bug.", queued: false },
    },
    {
      id: "e2",
      sessionId: "s-sq",
      tabId: "tab-1",
      harness: "claude",
      seq: 2,
      ts: "2026-12-05T10:00:05Z",
      payload: { type: "assistant_text", text: "Added container queries and pinned the + launcher." },
    },
  ];

  it("captures session snapshot, asks via sideQuestions responder, and inserts answer into composer draft", async () => {
    setDraft("tab-1", "Existing draft");
    const responder = vi.fn(async ({ question }: { question: string }) => `Grounded answer for: ${question}`);

    render(
      <RightPanelSideQuestionTab
        sessionId="s-sq"
        cwd="C:\\Users\\Dev\\terminalx"
        events={sampleEvents}
        mentionTabId="tab-1"
        onAsk={responder}
      />,
    );

    // Snapshot toggle shows inherited turn count and reveals preview.
    const snapToggle = await screen.findByTestId("side-question-snapshot-toggle");
    expect(snapToggle.textContent).toContain("1 turn");
    fireEvent.click(snapToggle);
    expect(screen.getByTestId("side-question-snapshot-preview").textContent).toContain("Fix the narrow panel overflow bug.");

    // Submit a question.
    const input = screen.getByTestId("side-question-input");
    fireEvent.change(input, { target: { value: "What changed?" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("side-question-msg-assistant").textContent).toContain("Grounded answer for: What changed?");
    });
    expect(responder).toHaveBeenCalledTimes(1);

    // Insert into chat appends cleanly to the tab's draft.
    const insertBtn = screen.getByRole("button", { name: "Insert into chat" });
    fireEvent.click(insertBtn);
    expect(getDraft("tab-1")).toBe("Existing draft\n\nGrounded answer for: What changed?");

    // Clear resets thread.
    fireEvent.click(screen.getByTestId("side-question-clear"));
    expect(screen.getByTestId("side-question-empty")).toBeTruthy();
  });
});

describe("RightPanelNewTabHub Terminal & Background Task launch (#1829)", () => {
  it("invokes onOpenTerminal and onFocusBackgroundTask when local shell is enabled", () => {
    const onOpenTerminal = vi.fn();
    const onFocusBackgroundTask = vi.fn();
    render(
      <RightPanelNewTabHub
        isGit
        changesCount={0}
        checksFailing={false}
        activeSwarmId={null}
        hasArtifacts={false}
        hasBrowser={false}
        hasPorts={false}
        portsCount={0}
        hasComputer={false}
        hasTerminals
        canOpenLocalShell
        openFiles={[]}
        backgroundTasks={[{ id: "pane-1", label: "Terminal 1", status: "running" }]}
        onOpenCoreTab={() => {}}
        onOpenHubTab={() => {}}
        onOpenTerminal={onOpenTerminal}
        onFocusBackgroundTask={onFocusBackgroundTask}
      />,
    );

    fireEvent.click(screen.getByTestId("hub-open-terminal"));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Terminal 1/i }));
    expect(onFocusBackgroundTask).toHaveBeenCalledWith("pane-1");
  });
});
