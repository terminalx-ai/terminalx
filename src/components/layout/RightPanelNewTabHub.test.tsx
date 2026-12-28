import { cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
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

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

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
          pullRequests={[{ number: 1775, title: "Sidebar polish" }]}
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

    const list = screen.getByTestId("hub-action-list");
    expect(list.className).toContain("flex-col");

    const changesBtn = screen.getByTestId("hub-open-changes");
    expect(changesBtn.textContent).toContain("Changes");
    expect(changesBtn.textContent).not.toContain("Review");
    expect(screen.getByTestId("hub-badge-changes").textContent).toBe("4");
    expect(screen.getByTestId("hub-dot-swarm")).toBeTruthy();
    expect(screen.getByTestId("hub-open-plugins").textContent).toContain("Plugins");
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

    // Plugins sits in the primary list; secondary entries live in the More overflow menu.
    expect(screen.getByTestId("hub-open-plugins")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
    expect(await screen.findByTestId("hub-menu-branch")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-artifacts")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-ports")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-computer")).toBeTruthy();
    expect(screen.getByTestId("hub-menu-refresh")).toBeTruthy();
    expect(screen.getByTestId("hub-toggle-legacy-dock").textContent).toContain("Hide bottom terminal dock");

    fireEvent.click(screen.getByTestId("hub-menu-artifacts"));
    expect(onOpenCoreTab).toHaveBeenCalledWith("artifacts");

    // Searching "plugins" surfaces Plugins directly as a result row.
    const input = screen.getByTestId("hub-search-input");
    fireEvent.change(input, { target: { value: "plugins" } });
    fireEvent.click(screen.getByTestId("hub-open-plugins"));
    expect(onOpenHubTab).toHaveBeenCalledWith("plugins");
  });

  it("renders all Overview sections (Pull Requests, Subagents, Background Tasks, Goals, Artifacts, Uploads) with collapsible headers and click routing", () => {
    const onOpenCoreTab = vi.fn();
    const onOpenArtifact = vi.fn();
    const onOpenUpload = vi.fn();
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
          canOpenLocalShell
          openFiles={[]}
          pullRequests={[
            { number: 419, title: "Auto-unlink GitHub", state: "open" },
            { number: 1810, title: "Polish live SSH", state: "merged" },
            { number: 967, source: "mentioned" },
          ]}
          subagents={[{ id: "s1", name: "Codebase Researcher", state: "working" }]}
          backgroundTasks={[{ id: "t1", label: "Start Vite dev server", status: "running" }]}
          goals={[
            { id: "g1", title: "Implement overview sections", status: "in_progress" },
            { id: "g2", title: "Run tests", status: "done" },
          ]}
          artifacts={[{ id: "a1", title: "Architecture Simplification Plan", kind: "markdown", slug: "plan" }]}
          uploads={[{ id: "u1", label: "Media 1796741545827 E3513cbd", rawName: "media_1796741545827_e3513cbd.png", kind: "image" }]}
          onOpenCoreTab={onOpenCoreTab}
          onOpenHubTab={() => {}}
          onOpenArtifact={onOpenArtifact}
          onOpenUpload={onOpenUpload}
        />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("hub-section-prs").textContent).toContain("#419");
    const merged = screen.getByRole("button", { name: /#1810.*merged/i });
    expect(merged.querySelector("svg")?.classList.contains("text-merged")).toBe(true);
    const mention = screen.getByRole("button", { name: /#967.*Mentioned/ });
    expect(mention.getAttribute("data-pr-state")).toBe("unknown");
    expect(mention.querySelector("svg")?.classList.contains("text-add")).toBe(false);
    expect(screen.getByTestId("hub-section-subagents").textContent).toContain("Codebase Researcher");
    expect(screen.getByTestId("hub-section-tasks").textContent).toContain("Start Vite dev server");
    expect(screen.getByTestId("hub-section-goals").textContent).toContain("Implement overview sections");
    expect(screen.getByTestId("hub-section-artifacts").textContent).toContain("Architecture Simplification Plan");
    expect(screen.getByTestId("hub-section-uploads").textContent).toContain("Media 1796741545827 E3513cbd");

    fireEvent.click(screen.getByText("Architecture Simplification Plan"));
    expect(onOpenArtifact).toHaveBeenCalledWith(expect.objectContaining({ slug: "plan" }));

    fireEvent.click(screen.getByText("Media 1796741545827 E3513cbd"));
    expect(onOpenUpload).toHaveBeenCalledWith(expect.objectContaining({ rawName: "media_1796741545827_e3513cbd.png" }));

    // Collapsing Goals hides its rows; clicking again expands.
    const goalsHeader = screen.getByRole("button", { name: /Goals/i });
    fireEvent.click(goalsHeader);
    expect(screen.queryByText("Implement overview sections")).toBeNull();
    fireEvent.click(goalsHeader);
    expect(screen.getByText("Implement overview sections")).toBeTruthy();

    // Zero native <select> or unstyled native checkboxes in the Overview hub.
    expect(document.querySelector("select")).toBeNull();
  });

  it("truncates long subagent roles, modified filenames, and open file paths cleanly for narrow 300px panels", () => {
    render(
      <TooltipProvider>
        <RightPanelNewTabHub
          isGit
          changesCount={1}
          checksFailing={false}
          activeSwarmId={null}
          hasArtifacts={false}
          hasBrowser={false}
          hasPorts={false}
          portsCount={0}
          hasComputer={false}
          hasTerminals={false}
          openFiles={[
            {
              id: "f1",
              name: "very-long-open-file-name-for-narrow-panel.tsx",
              rel: "src/components/layout/very-long-open-file-name-for-narrow-panel.tsx",
            },
          ]}
          modifiedFiles={[
            {
              path: "src/components/changes/very-long-modified-component-filename.tsx",
              status: "modified",
              additions: 10,
              deletions: 2,
            },
          ]}
          subagents={[
            {
              id: "sub-1",
              name: "right-panel-engineer",
              role: "Frontend & Workbench Narrow-Width Verification Engineer",
              state: "working",
            },
          ]}
          onOpenCoreTab={() => {}}
          onOpenHubTab={() => {}}
        />
      </TooltipProvider>,
    );

    const roleEl = screen.getByText("Frontend & Workbench Narrow-Width Verification Engineer");
    expect(roleEl.className).toContain("max-w-[45%]");
    expect(roleEl.className).toContain("truncate");

    const modName = screen.getByText("very-long-modified-component-filename.tsx");
    expect(modName.className).toContain("min-w-0");
    expect(modName.className).not.toContain("shrink-0");

    const openName = screen.getByText("very-long-open-file-name-for-narrow-panel.tsx");
    expect(openName.className).toContain("min-w-0");
  });

  it("renders distinct icons for draft, merged, closed, and open PRs and routes PR clicks via URL or onOpenPullRequest", () => {
    const onOpenCoreTab = vi.fn();
    const onOpenUrl = vi.fn();
    const onOpenPullRequest = vi.fn();
    const prs = [
      {
        number: 420,
        title: "chore: dummy PR (bump api version)",
        url: "https://github.com/dudhatparesh/terminalx-saas/pull/420",
        state: "draft" as const,
      },
      {
        number: 421,
        title: "Merged PR",
        url: "https://github.com/dudhatparesh/terminalx-saas/pull/421",
        state: "merged" as const,
      },
      {
        number: 422,
        title: "Closed PR",
        state: "closed" as const,
      },
      {
        number: 423,
        title: "Open PR",
        state: "open" as const,
      },
    ];

    const { rerender } = render(
      <TooltipProvider>
        <RightPanelNewTabHub
          isGit
          changesCount={0}
          checksFailing={false}
          activeSwarmId={null}
          hasArtifacts={false}
          hasBrowser
          hasPorts={false}
          portsCount={0}
          hasComputer={false}
          hasTerminals={false}
          openFiles={[]}
          pullRequests={prs}
          onOpenCoreTab={onOpenCoreTab}
          onOpenHubTab={() => {}}
          onOpenUrl={onOpenUrl}
        />
      </TooltipProvider>,
    );

    const draftBtn = screen.getByRole("button", { name: /#420/ });
    const mergedBtn = screen.getByRole("button", { name: /#421/ });
    const closedBtn = screen.getByRole("button", { name: /#422/ });
    const openBtn = screen.getByRole("button", { name: /#423/ });

    expect(draftBtn.getAttribute("data-pr-state")).toBe("draft");
    expect(draftBtn.querySelector("svg")?.getAttribute("class")).toContain("text-muted-foreground");
    expect(draftBtn.querySelector("svg")?.getAttribute("class")).not.toContain("text-add");

    expect(mergedBtn.getAttribute("data-pr-state")).toBe("merged");
    expect(mergedBtn.querySelector("svg")?.getAttribute("class")).toContain("text-merge");

    expect(closedBtn.getAttribute("data-pr-state")).toBe("closed");
    expect(closedBtn.querySelector("svg")?.getAttribute("class")).toContain("text-destructive");

    expect(openBtn.getAttribute("data-pr-state")).toBe("open");
    expect(openBtn.querySelector("svg")?.getAttribute("class")).toContain("text-add");

    // Clicking a PR with a URL routes via onOpenUrl instead of opening an empty local branch tab.
    fireEvent.click(draftBtn);
    expect(onOpenUrl).toHaveBeenCalledWith("https://github.com/dudhatparesh/terminalx-saas/pull/420");
    expect(onOpenCoreTab).not.toHaveBeenCalled();

    // Clicking a PR without a URL falls back cleanly to opening the branch tab.
    fireEvent.click(closedBtn);
    expect(onOpenCoreTab).toHaveBeenCalledWith("branch");

    // When onOpenPullRequest is supplied, it receives the PR summary directly.
    rerender(
      <TooltipProvider>
        <RightPanelNewTabHub
          isGit
          changesCount={0}
          checksFailing={false}
          activeSwarmId={null}
          hasArtifacts={false}
          hasBrowser
          hasPorts={false}
          portsCount={0}
          hasComputer={false}
          hasTerminals={false}
          openFiles={[]}
          pullRequests={prs}
          onOpenCoreTab={onOpenCoreTab}
          onOpenHubTab={() => {}}
          onOpenUrl={onOpenUrl}
          onOpenPullRequest={onOpenPullRequest}
        />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /#420/ }));
    expect(onOpenPullRequest).toHaveBeenCalledWith(expect.objectContaining({ number: 420, state: "draft" }));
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

    // Submit a question. Notices in the corner keep clear of the box and its Ask button.
    const input = screen.getByTestId("side-question-input");
    expect(input.closest("[data-toast-avoid]")?.contains(screen.getByTestId("side-question-submit"))).toBe(true);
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

  it("recomputes turns live when events are mutated in place and version increments", async () => {
    const liveEvents: AgentEvent[] = [];
    const { rerender } = render(
      <RightPanelSideQuestionTab sessionId="s-live" cwd="/repo" events={liveEvents} version={0} />,
    );
    expect((await screen.findByTestId("side-question-snapshot-toggle")).textContent).toContain("0 turns");

    liveEvents.push({
      id: "live-1",
      sessionId: "s-live",
      tabId: "tab-1",
      harness: "antigravity",
      seq: 1,
      ts: "2026-12-08T17:00:00Z",
      payload: { type: "user_message", text: "Live mutated prompt", queued: false },
    });
    rerender(<RightPanelSideQuestionTab sessionId="s-live" cwd="/repo" events={liveEvents} version={1} />);
    fireEvent.click(screen.getByTestId("side-question-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("side-question-snapshot-toggle").textContent).toContain("1 turn");
    });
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

  it("invokes onKillBackgroundTask without focusing the task when clicking Kill", () => {
    const onFocusBackgroundTask = vi.fn();
    const onKillBackgroundTask = vi.fn();
    const task = {
      id: "bweb1",
      label: "Start web app",
      command: "npm run start",
      status: "running" as const,
      kind: "shell" as const,
    };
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
          backgroundTasks={[task]}
          onOpenCoreTab={() => {}}
          onOpenHubTab={() => {}}
          onFocusBackgroundTask={onFocusBackgroundTask}
          onKillBackgroundTask={onKillBackgroundTask}
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("hub-task-kill-bweb1"));
    expect(onKillBackgroundTask).toHaveBeenCalledWith(task);
    expect(onFocusBackgroundTask).not.toHaveBeenCalled();
  });
});

describe("RightPanelPluginsTab", () => {
  it("lists installed skills/plugins and MCP servers with status pills, filters them, and opens Customizations", async () => {
    const listSkillsSpy = vi.spyOn(skillsApi, "list").mockResolvedValue([
      {
        name: "design-audit",
        description: "Verify semantic type scale and zero-shift hover geometry.",
        dirPath: "/skills/design-audit",
        skillFilePath: "/skills/design-audit/SKILL.md",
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
    await waitFor(() => expect(installed.textContent).toContain("design-audit"));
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
    expect(installed.textContent).not.toContain("design-audit");

    // 1-click open Customizations works from header button and item rows.
    fireEvent.click(screen.getByTestId("hub-plugins-open-customizations"));
    expect(onOpenCustomizations).toHaveBeenCalledTimes(1);

    listSkillsSpy.mockRestore();
    listMcpSpy.mockRestore();
  });
});
