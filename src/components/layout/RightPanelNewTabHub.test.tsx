import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeLaunchUrl,
  RightPanelNewTabHub,
  RightPanelPluginsTab,
  RightPanelSideQuestionTab,
} from "./RightPanelNewTabHub";
import { skills as skillsApi } from "@/lib/api";
import { mcp as mcpApi } from "@/lib/mcpServers";
import { TooltipProvider } from "@/components/ui/tooltip";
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
      <TooltipProvider>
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
          pullRequests={[{ number: 1775, title: "Onyx parity" }]}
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
        />
      </TooltipProvider>,
    );

    const strip = screen.getByTestId("hub-action-strip");
    expect(strip.className).toContain("grid-cols-4");
    expect(strip.className).toContain("@[250px]:grid-cols-7");

    const changesBtn = screen.getByTestId("hub-open-changes");
    expect(changesBtn.textContent).toContain("Changes");
    expect(changesBtn.textContent).not.toContain("Review");
    expect(screen.getByTestId("hub-badge-changes").textContent).toBe("4");
    expect(screen.getByTestId("hub-dot-swarm")).toBeTruthy();
    expect(screen.getByTestId("hub-overflow-menu")).toBeTruthy();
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

  it("places secondary tools (Plugins, Checks, Artifacts, Ports, Computer, Refresh, Dock toggle) in More overflow menu and keeps them searchable", async () => {
    const onOpenCoreTab = vi.fn();
    const onOpenHubTab = vi.fn();
    const onRefresh = vi.fn();
    const onToggleLegacyBottomDock = vi.fn();

    render(
      <TooltipProvider>
        <RightPanelNewTabHub
          isGit
          changesCount={0}
          checksFailing
          activeSwarmId={null}
          hasArtifacts
          hasBrowser
          hasPorts
          portsCount={2}
          hasComputer
          hasTerminals
          showLegacyBottomDock
          onToggleLegacyBottomDock={onToggleLegacyBottomDock}
          onRefresh={onRefresh}
          openFiles={[]}
          onOpenCoreTab={onOpenCoreTab}
          onOpenHubTab={onOpenHubTab}
        />
      </TooltipProvider>,
    );

    // Open More overflow menu and verify every secondary entry is present.
    fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
    expect(await screen.findByTestId("hub-menu-plugins")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-branch")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-artifacts")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-ports")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-computer")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-refresh")).toBeTruthy();
    expect(screen.getByTestId("hub-toggle-legacy-dock").textContent).toContain("Hide bottom terminal dock");

    fireEvent.click(screen.getByTestId("hub-menu-plugins"));
    expect(onOpenHubTab).toHaveBeenCalledWith("plugins");

    // Searching "plugins" surfaces the secondary action directly as a result row.
    const input = screen.getByTestId("hub-search-input");
    fireEvent.change(input, { target: { value: "plugins" } });
    fireEvent.click(screen.getByTestId("hub-open-plugins"));
    expect(onOpenHubTab).toHaveBeenCalledTimes(2);
  });

  it("supports roving ArrowRight/ArrowLeft/Home/End keyboard navigation across enabled toolbar tiles", () => {
    render(
      <TooltipProvider>
        <RightPanelNewTabHub
          isGit
          changesCount={2}
          checksFailing={false}
          activeSwarmId={null}
          hasArtifacts
          hasBrowser
          hasPorts={false}
          portsCount={0}
          hasComputer={false}
          hasTerminals
          canOpenLocalShell={false}
          openFiles={[]}
          onOpenCoreTab={() => {}}
          onOpenHubTab={() => {}}
        />
      </TooltipProvider>,
    );

    const toolbar = screen.getByRole("toolbar", { name: "Panel quick actions" });
    const changes = screen.getByTestId("hub-open-changes");
    const files = screen.getByTestId("hub-open-files");
    const browser = screen.getByTestId("hub-open-browser");
    const more = screen.getByTestId("hub-overflow-menu");

    expect(changes.tabIndex).toBe(0);
    expect(files.tabIndex).toBe(-1);

    changes.focus();
    fireEvent.keyDown(toolbar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(files);
    expect(files.tabIndex).toBe(0);
    expect(changes.tabIndex).toBe(-1);

    // Disabled Terminal tile is skipped cleanly when pressing ArrowRight.
    fireEvent.keyDown(toolbar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(browser);

    // End jumps to More overflow trigger; Home jumps back to Changes.
    fireEvent.keyDown(toolbar, { key: "End" });
    expect(document.activeElement).toBe(more);
    expect(more.tabIndex).toBe(0);

    fireEvent.keyDown(toolbar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(changes);

    fireEvent.keyDown(toolbar, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(more);

    fireEvent.keyDown(toolbar, { key: "Home" });
    expect(document.activeElement).toBe(changes);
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
      <TooltipProvider>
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
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("hub-open-terminal"));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Terminal 1/i }));
    expect(onFocusBackgroundTask).toHaveBeenCalledWith("pane-1");
  });
});

describe("RightPanelPluginsTab", () => {
  it("lists installed skills/plugins and MCP servers with status pills, filters them, and opens Customizations", async () => {
    const listSkillsSpy = vi.spyOn(skillsApi, "list").mockResolvedValue([
      {
        name: "onyx-design-audit",
        description: "Verify semantic type scale and zero-shift hover geometry.",
        dirPath: "/skills/onyx-design-audit",
        skillFilePath: "/skills/onyx-design-audit/SKILL.md",
        source: "plugin",
        sourceLabel: "Plugin",
        roots: ["/skills"],
        agents: ["claude", "codex"],
        updatedAt: "2026-12-08T10:00:00Z",
        hasExecutables: false,
      },
      {
        name: "webkit-visual-proof",
        description: "Capture deterministic WebKit proof screenshots.",
        dirPath: "/repo/.agents/skills/webkit-visual-proof",
        skillFilePath: "/repo/.agents/skills/webkit-visual-proof/SKILL.md",
        source: "repo",
        sourceLabel: "Repo",
        roots: ["/repo/.agents/skills"],
        agents: ["claude"],
        updatedAt: "2026-12-08T10:00:00Z",
        hasExecutables: true,
      },
    ]);
    const listMcpSpy = vi.spyOn(mcpApi, "list").mockResolvedValue({
      servers: [
        {
          key: "local/github",
          name: "github",
          target: "https://api.githubcopilot.com/mcp/",
          auth: "bearer",
          headerNames: [],
          agents: { claudeCode: true, codex: true },
          sharedBy: null,
          off: false,
          shadowed: false,
          offer: null,
          clash: false,
          hasSecret: true,
          clientId: null,
        },
      ],
      callbackUrl: "",
      problems: [],
    });
    const onOpenCustomizations = vi.fn();

    render(<RightPanelPluginsTab projectPath="/repos/terminalx" onOpenCustomizations={onOpenCustomizations} />);

    const installed = await screen.findByTestId("hub-plugins-installed");
    await waitFor(() => expect(installed.textContent).toContain("onyx-design-audit"));
    expect(installed.textContent).toContain("Plugin");
    expect(installed.textContent).toContain("Installed");
    expect(installed.textContent).toContain("webkit-visual-proof");
    expect(installed.textContent).toContain("github");
    expect(installed.textContent).toContain("Active");

    // Available catalog excludes already-installed github MCP server.
    const available = screen.getByTestId("hub-plugins-available");
    expect(available.textContent).toContain("Linear");
    expect(screen.queryByTestId("hub-plugin-available-github")).toBeNull();

    // Filtering narrows results cleanly.
    const search = screen.getByTestId("hub-plugins-search");
    fireEvent.change(search, { target: { value: "webkit" } });
    expect(installed.textContent).toContain("webkit-visual-proof");
    expect(installed.textContent).not.toContain("onyx-design-audit");

    // 1-click open Customizations works from header button and item rows.
    fireEvent.click(screen.getByTestId("hub-plugins-open-customizations"));
    expect(onOpenCustomizations).toHaveBeenCalledTimes(1);

    listSkillsSpy.mockRestore();
    listMcpSpy.mockRestore();
  });
});
