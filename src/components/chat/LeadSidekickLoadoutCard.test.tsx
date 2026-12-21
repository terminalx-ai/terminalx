import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabEntry } from "@/types/session";
import { mouseClick } from "@/test/press";
import {
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  DEFAULT_SIDEKICK_ROUTING_RULES,
  type DualModelLoadoutSettings,
  type SidekickDelegationCompletedEvent,
  type SidekickSavingsSnapshot,
} from "@/lib/modelLoadouts";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  eventHandlers: new Map<string, (event: { payload: unknown }) => void>(),
  dragDropListener: vi.fn(),
  openDialog: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: mocks.dragDropListener }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openDialog }));
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: ({ disabled }: { disabled?: boolean }) => (
    <button data-testid="composer-mic-button" aria-label="Dictate" disabled={disabled} />
  ),
  useDictationInto: () => ({
    dictating: false,
    state: { phase: "idle" },
    available: true,
    toggle: vi.fn(),
    stop: vi.fn(),
    prepareSend: vi.fn(() => vi.fn()),
  }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({
  keycaps: () => [],
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));

const listedModels = vi.hoisted(() => ({
  models: [
    {
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      harness: "claude",
      efforts: ["low", "medium", "high"],
      defaultEffort: "high",
      acceptsImages: true,
      isDefault: true,
      upgrade: null,
      description: "Flagship reasoning model",
    },
  ] as import("@/lib/api").ModelInfo[],
}));

vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: { low: "Low", medium: "Medium", high: "High" },
  PERMISSION_MODES: [
    { id: "auto", label: "Auto", hint: "" },
    { id: "manual", label: "Ask every time", hint: "" },
  ],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => listedModels.models,
  useModelsLoaded: () => true,
}));

import { LeadSidekickLoadoutCard } from "./LeadSidekickLoadoutCard";
import { SidekickDelegationStrip } from "./SidekickDelegationStrip";
import { Composer } from "./Composer";

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeSettings(overrides: Partial<DualModelLoadoutSettings> = {}): DualModelLoadoutSettings {
  return {
    ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
    ...overrides,
    rules: {
      ...DEFAULT_SIDEKICK_ROUTING_RULES,
      ...(overrides.rules ?? {}),
    },
    profiles: overrides.profiles ?? [],
  };
}

function makeStats(overrides: Partial<SidekickSavingsSnapshot> = {}): SidekickSavingsSnapshot {
  return {
    delegatedTurns: 0,
    leadTurns: 0,
    rawInputBytesOffloaded: 0,
    compactSummaryBytesReturned: 0,
    estimatedLeadTokensSaved: 0,
    compressionRatio: 1,
    ...overrides,
  };
}

const sampleTab: TabEntry = {
  id: "tab-sidekick-1",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  permissionMode: "auto",
  status: "idle",
  created: "2026-12-21T10:00:00Z",
  modified: "2026-12-21T10:00:00Z",
};

let storedSettings: DualModelLoadoutSettings;
let storedStats: SidekickSavingsSnapshot;

beforeEach(() => {
  storedSettings = makeSettings();
  storedStats = makeStats();
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.eventHandlers.clear();
  mocks.listen.mockImplementation(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    mocks.eventHandlers.set(eventName, handler);
    return () => {
      if (mocks.eventHandlers.get(eventName) === handler) {
        mocks.eventHandlers.delete(eventName);
      }
    };
  });
  mocks.dragDropListener.mockResolvedValue(vi.fn());
  mocks.openDialog.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "sidekick_get_settings") return storedSettings;
    if (command === "sidekick_set_settings") {
      storedSettings = args?.settings as DualModelLoadoutSettings;
      return storedSettings;
    }
    if (command === "sidekick_stats") return storedStats;
    return [];
  });
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LeadSidekickLoadoutCard", () => {
  it("switches presets cleanly from Single Model -> Frontier + Fast Cloud -> Frontier + Local Ollama and persists via IPC", async () => {
    const onSettingsChange = vi.fn();
    render(<LeadSidekickLoadoutCard onSettingsChange={onSettingsChange} />);

    // Starts in Single Model mode.
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_get_settings");
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_stats");
    });
    expect(screen.getByTestId("loadout-preset-single").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("loadout-sidekick-disabled")).toBeTruthy();
    expect(screen.queryByTestId("sidekick-delegation-controls")).toBeNull();
    expect(screen.getByTestId("sidekick-savings-pill").textContent).toBe("Single context");

    // Switch to Frontier + Fast Cloud.
    fireEvent.click(screen.getByTestId("loadout-preset-fast-cloud"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          enabled: true,
          activeProfileId: "frontier-fast",
        }),
      });
    });
    expect(screen.getByTestId("loadout-preset-fast-cloud").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("loadout-sidekick-summary")).toBeTruthy();
    expect(screen.getByTestId("loadout-sidekick-tier-badge").textContent).toBe("Fast Cloud · BYO");
    expect(screen.getByTestId("loadout-sidekick-cost-hint").textContent).toBe("Fast Cloud · Low latency");
    expect(screen.getByTestId("sidekick-savings-pill").textContent).toContain("lead tokens saved");

    // Switch to Frontier + Local Ollama.
    fireEvent.click(screen.getByTestId("loadout-preset-local-ollama"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          enabled: true,
          activeProfileId: "frontier-local-ollama",
        }),
      });
    });
    expect(screen.getByTestId("loadout-preset-local-ollama").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("loadout-sidekick-tier-badge").textContent).toBe("Local · Offline");
    expect(screen.getByTestId("loadout-sidekick-cost-hint").textContent).toBe("Local GPU · $0 inference");
    expect(screen.getByTestId("loadout-sidekick-model-name").textContent).toContain("Local Ollama");

    // Switch back to Single Model.
    fireEvent.click(screen.getByTestId("loadout-preset-single"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          enabled: false,
          activeProfileId: null,
        }),
      });
    });
    expect(screen.getByTestId("loadout-sidekick-disabled")).toBeTruthy();
    expect(onSettingsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false, activeProfileId: null }),
    );
  });

  it("toggles delegation rule chips and updates estimated savings", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "frontier-fast",
    });

    render(<LeadSidekickLoadoutCard />);
    await waitFor(() => {
      expect(screen.getByTestId("sidekick-delegation-controls")).toBeTruthy();
    });

    const repoChip = screen.getByTestId("sidekick-rule-repo-search");
    const logChip = screen.getByTestId("sidekick-rule-log-parsing");
    const testChip = screen.getByTestId("sidekick-rule-test-loops");
    const diffChip = screen.getByTestId("sidekick-rule-diff-summaries");

    expect(repoChip.getAttribute("aria-pressed")).toBe("true");
    expect(logChip.getAttribute("aria-pressed")).toBe("true");
    expect(testChip.getAttribute("aria-pressed")).toBe("true");
    expect(diffChip.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("sidekick-savings-pill").textContent).toBe("~76% lead tokens saved");

    // Toggle Diff Summaries off -> persists delegateDiffSummaries: false.
    fireEvent.click(diffChip);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          rules: expect.objectContaining({
            delegateRepoSearch: true,
            delegateLogParsing: true,
            delegateTestLoops: true,
            delegateDiffSummaries: false,
          }),
        }),
      });
    });
    expect(diffChip.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("sidekick-savings-pill").textContent).toBe("~63% lead tokens saved");

    // Toggle Repo Search off too.
    fireEvent.click(repoChip);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          rules: expect.objectContaining({
            delegateRepoSearch: false,
            delegateDiffSummaries: false,
          }),
        }),
      });
    });
    expect(repoChip.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("sidekick-savings-pill").textContent).toBe("~48% lead tokens saved");
  });

  it("persists Read-Only Sidekick safety lock state and preserves it across preset switches", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "frontier-fast",
      rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES, readOnlySidekick: true },
    });

    render(<LeadSidekickLoadoutCard />);
    await waitFor(() => {
      expect(screen.getByTestId("sidekick-readonly-lock")).toBeTruthy();
    });

    const lockBtn = screen.getByTestId("sidekick-readonly-lock");
    expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
    expect(lockBtn.textContent).toContain("Read-Only Sidekick");
    expect(screen.getByTestId("sidekick-readonly-note").textContent).toContain("Safety lock on");

    // Unlock read-only mode.
    fireEvent.click(lockBtn);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          rules: expect.objectContaining({ readOnlySidekick: false }),
        }),
      });
    });
    expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
    expect(lockBtn.textContent).toContain("Sidekick Can Run Tests");
    expect(screen.getByTestId("sidekick-readonly-note").textContent).toContain("Sandboxed execution enabled");

    // Switch to Local Ollama -> unlocked state stays persisted.
    fireEvent.click(screen.getByTestId("loadout-preset-local-ollama"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          enabled: true,
          activeProfileId: "frontier-local-ollama",
          rules: expect.objectContaining({ readOnlySidekick: false }),
        }),
      });
    });

    // Re-lock read-only mode.
    fireEvent.click(lockBtn);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          rules: expect.objectContaining({ readOnlySidekick: true }),
        }),
      });
    });
    expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("displays live lead token savings telemetry from sidekick_stats", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "frontier-fast",
    });
    storedStats = makeStats({
      delegatedTurns: 4,
      leadTurns: 2,
      rawInputBytesOffloaded: 61_200,
      compactSummaryBytesReturned: 4_400,
      estimatedLeadTokensSaved: 14_200,
      compressionRatio: 13.9,
    });

    render(<LeadSidekickLoadoutCard />);

    await waitFor(() => {
      expect(screen.getByTestId("sidekick-savings-pill").textContent).toBe("~14.2k lead tokens saved");
    });
    const footer = screen.getByTestId("sidekick-stats-summary");
    expect(footer.textContent).toContain("4/6 delegated");
    expect(footer.textContent).toContain("~14.2k lead tokens saved");
    expect(footer.textContent).toContain("13.9x compression");
    expect(footer.textContent).toContain("92.8% reduced");
  });

  it("reverts state and surfaces an inline alert if saving settings fails", async () => {
    storedSettings = makeSettings({ enabled: false, activeProfileId: null });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "sidekick_get_settings") return storedSettings;
      if (command === "sidekick_stats") return storedStats;
      if (command === "sidekick_set_settings") {
        throw new Error("Settings write rejected");
      }
      return [];
    });

    render(<LeadSidekickLoadoutCard />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("sidekick_get_settings"));

    fireEvent.click(screen.getByTestId("loadout-preset-fast-cloud"));

    const alert = await screen.findByTestId("sidekick-settings-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Settings write rejected");
    expect(screen.getByTestId("loadout-preset-single").getAttribute("aria-checked")).toBe("true");
  });

  it("reads and updates the active custom profile's routing and Read-Only safety rules instead of top-level settings.rules (P1 #20)", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "custom-team-pair",
      rules: {
        ...DEFAULT_SIDEKICK_ROUTING_RULES,
        readOnlySidekick: true,
        delegateDiffSummaries: true,
      },
      profiles: [
        {
          id: "custom-team-pair",
          name: "Custom Team Pair",
          lead: { harness: "claude", model: "claude-opus-5-5", effort: "high", routeProvider: "native" },
          sidekick: { harness: "claude", model: "claude-haiku-5-5", effort: "low", routeProvider: "native" },
          rules: {
            ...DEFAULT_SIDEKICK_ROUTING_RULES,
            readOnlySidekick: false,
            delegateDiffSummaries: false,
          },
        },
      ],
    });

    render(<LeadSidekickLoadoutCard />);

    // Must display the active custom profile's effective rules (NOT top-level settings.rules).
    const lockBtn = await screen.findByTestId("sidekick-readonly-lock");
    await waitFor(() => {
      expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
    });
    expect(lockBtn.textContent).toContain("Sidekick Can Run Tests");
    expect(screen.getByTestId("sidekick-rule-diff-summaries").getAttribute("aria-pressed")).toBe("false");

    // Toggle Read-Only Sidekick -> must mutate custom profile's rules while keeping top-level rules intact.
    fireEvent.click(lockBtn);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          activeProfileId: "custom-team-pair",
          rules: expect.objectContaining({
            readOnlySidekick: true,
            delegateDiffSummaries: true,
          }),
          profiles: [
            expect.objectContaining({
              id: "custom-team-pair",
              rules: expect.objectContaining({
                readOnlySidekick: true,
                delegateDiffSummaries: false,
              }),
            }),
          ],
        }),
      });
    });
    expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
    expect(lockBtn.textContent).toContain("Read-Only Sidekick");

    // Toggle Diff Summaries chip -> updates custom profile's delegateDiffSummaries.
    fireEvent.click(screen.getByTestId("sidekick-rule-diff-summaries"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("sidekick_set_settings", {
        settings: expect.objectContaining({
          profiles: [
            expect.objectContaining({
              id: "custom-team-pair",
              rules: expect.objectContaining({
                readOnlySidekick: true,
                delegateDiffSummaries: true,
              }),
            }),
          ],
        }),
      });
    });
    expect(screen.getByTestId("sidekick-rule-diff-summaries").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("SidekickDelegationStrip", () => {
  const sampleFindings = [
    {
      location: "src/policy/sessionScope.ts:34-61",
      detail: "Fallback triggers when policyHash is empty",
    },
    {
      location: "src/runtime/mcpRouter.ts:104-129",
      detail: "3 callers read policyCache without tenantEpoch",
    },
  ];

  it("renders collapsed by default with token savings and expands/collapses on click to show file:line findings", () => {
    const onOpenLocation = vi.fn();
    render(
      <SidekickDelegationStrip
        sidekickLabel="Haiku 5.5"
        summary="searched 18 files → 1.1 KB summary"
        estimatedLeadTokensSaved={14_200}
        rawTokens={15_300}
        summaryTokens={1_100}
        durationMs={1400}
        readOnlyEnforced
        findings={sampleFindings}
        onOpenLocation={onOpenLocation}
      />,
    );

    const toggle = screen.getByTestId("sidekick-delegation-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("sidekick-delegation-badge").textContent).toContain("Sidekick · Haiku 5.5");
    expect(screen.getByTestId("sidekick-delegation-summary").textContent).toBe(
      "searched 18 files → 1.1 KB summary",
    );
    expect(screen.getByTestId("sidekick-delegation-savings").textContent).toContain(
      "~14.2k lead tokens saved",
    );
    expect(screen.getByTestId("sidekick-delegation-readonly").textContent).toContain("Read-Only");
    expect(screen.getByTestId("sidekick-delegation-duration").textContent).toBe("1.4s");
    expect(screen.queryByTestId("sidekick-delegation-body")).toBeNull();

    // Expand strip.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const body = screen.getByTestId("sidekick-delegation-body");
    expect(within(body).getByTestId("sidekick-delegation-compression").textContent).toContain(
      "15.3k raw tokens → 1.1k summary (92.8% reduced)",
    );
    expect(within(body).getByTestId("sidekick-finding-0").textContent).toContain(
      "src/policy/sessionScope.ts:34-61",
    );
    expect(within(body).getByTestId("sidekick-finding-1").textContent).toContain(
      "src/runtime/mcpRouter.ts:104-129",
    );
    expect(body.textContent).toContain("0 edits attempted");

    // Clicking a location invokes callback.
    fireEvent.click(within(body).getByRole("button", { name: "src/policy/sessionScope.ts:34-61" }));
    expect(onOpenLocation).toHaveBeenCalledWith("src/policy/sessionScope.ts:34-61");

    // Collapse strip again.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("sidekick-delegation-body")).toBeNull();
  });
});

describe("Composer Lead + Sidekick opt-in wiring", () => {
  it("keeps default single-model toolbar unchanged and opens LeadSidekickLoadoutCard from the model picker", async () => {
    storedSettings = makeSettings({ enabled: false, activeProfileId: null });

    render(
      <Composer
        tab={sampleTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
      />,
    );

    // Default single-model toolbar has no Sidekick pill.
    expect(screen.queryByTestId("composer-sidekick-trigger")).toBeNull();

    // Open model picker dropdown -> select Lead + Sidekick item.
    mouseClick(screen.getByTestId("model-picker"));
    const sidekickItem = await screen.findByTestId("composer-sidekick-loadout-item");
    expect(sidekickItem.textContent).toContain("Lead + Sidekick");
    expect(sidekickItem.textContent).toContain("Off");
    fireEvent.click(sidekickItem);

    // Floating Lead + Sidekick popover opens with LeadSidekickLoadoutCard.
    const card = await screen.findByTestId("lead-sidekick-loadout-card");
    expect(within(card).getByTestId("loadout-lead-model-name").textContent).toBe("Opus 5.5");

    // Enable Frontier + Local Ollama inside the popover -> compact toolbar badge persists.
    fireEvent.click(within(card).getByTestId("loadout-preset-local-ollama"));
    await waitFor(() => {
      expect(screen.getByTestId("composer-sidekick-trigger").textContent).toContain("+ Local Ollama");
    });
    expect(screen.getByTestId("composer-sidekick-lock-icon")).toBeTruthy();

    // Close popover -> active badge remains visible in toolbar.
    fireEvent.click(within(card).getByTestId("loadout-card-close"));
    await waitFor(() => {
      expect(screen.queryByTestId("lead-sidekick-loadout-card")).toBeNull();
    });
    expect(screen.getByTestId("composer-sidekick-trigger").textContent).toContain("+ Local Ollama");
  });

  it("shows the active Lead + Sidekick pairing badge automatically when dual-model loadout is already enabled", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "frontier-fast",
      rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES, readOnlySidekick: true },
    });

    render(
      <Composer
        tab={sampleTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
      />,
    );

    const trigger = await screen.findByTestId("composer-sidekick-trigger");
    expect(trigger.textContent).toContain("+ Haiku 5.5");
    expect(screen.getByTestId("composer-sidekick-lock-icon")).toBeTruthy();

    // Clicking the badge opens the LeadSidekickLoadoutCard popover.
    fireEvent.click(trigger);
    expect(await screen.findByTestId("lead-sidekick-loadout-card")).toBeTruthy();
  });

  it("renders SidekickDelegationStrip in Composer on live sidekick_delegation_completed events and reflects custom-profile lock state (P1 #19 & #20)", async () => {
    storedSettings = makeSettings({
      enabled: true,
      activeProfileId: "custom-unlocked",
      rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES, readOnlySidekick: true },
      profiles: [
        {
          id: "custom-unlocked",
          name: "Custom Unlocked",
          lead: { harness: "claude", model: "claude-opus-5-5", effort: "high", routeProvider: "native" },
          sidekick: { harness: "claude", model: "claude-haiku-5-5", effort: "low", routeProvider: "native" },
          rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES, readOnlySidekick: false },
        },
      ],
    });

    render(
      <Composer
        tab={sampleTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
      />,
    );

    const trigger = await screen.findByTestId("composer-sidekick-trigger");
    expect(trigger.textContent).toContain("+ Haiku 5.5");
    // Custom profile has readOnlySidekick: false, so lock icon MUST NOT show even though top-level rules.readOnlySidekick is true.
    expect(screen.queryByTestId("composer-sidekick-lock-icon")).toBeNull();

    await waitFor(() => {
      expect(mocks.eventHandlers.has("sidekick_delegation_completed")).toBe(true);
    });

    // Event for another tab is ignored.
    const otherTabEvent: SidekickDelegationCompletedEvent = {
      tabId: "tab-other",
      profileId: "custom-unlocked",
      profileName: "Custom Unlocked",
      taskKind: "repoSearch",
      sidekickHarness: "claude",
      sidekickModel: "claude-haiku-5-5",
      sidekickRouteProvider: "native",
      turnNumber: 1,
      readOnlyEnforced: false,
      summaryHeadline: "searched repo → 200 B summary",
      compacted: {
        summary: "src/other.ts:10: unrelated",
        truncated: false,
        rawBytes: 200,
        summaryBytes: 200,
        preservedCitations: 1,
        preservedErrorLines: 0,
        estimatedLeadTokensSaved: 0,
      },
      rawTokens: 50,
      summaryTokens: 50,
      durationMs: 300,
      findings: [{ location: "src/other.ts:10", detail: "unrelated" }],
      stats: makeStats(),
    };
    act(() => {
      mocks.eventHandlers.get("sidekick_delegation_completed")?.({ payload: otherTabEvent });
    });
    expect(screen.queryByTestId("sidekick-delegation-strip")).toBeNull();

    // Event for this tab renders SidekickDelegationStrip cleanly.
    const matchingEvent: SidekickDelegationCompletedEvent = {
      ...otherTabEvent,
      tabId: sampleTab.id,
      readOnlyEnforced: true,
      summaryHeadline: "searched repo (1 citation) → 1.1 KB summary",
      compacted: {
        summary: "src/auth.rs:42: token check verified",
        truncated: true,
        rawBytes: 48_000,
        summaryBytes: 1_126,
        preservedCitations: 1,
        preservedErrorLines: 0,
        estimatedLeadTokensSaved: 11_718,
      },
      rawTokens: 12_000,
      summaryTokens: 282,
      durationMs: 1250,
      findings: [{ location: "src/auth.rs:42", detail: "token check verified" }],
    };
    act(() => {
      mocks.eventHandlers.get("sidekick_delegation_completed")?.({ payload: matchingEvent });
    });

    const strip = await screen.findByTestId("sidekick-delegation-strip");
    expect(within(strip).getByTestId("sidekick-delegation-badge").textContent).toContain("Sidekick · Haiku 5.5");
    expect(within(strip).getByTestId("sidekick-delegation-summary").textContent).toBe(
      "searched repo (1 citation) → 1.1 KB summary",
    );
    expect(within(strip).getByTestId("sidekick-delegation-savings").textContent).toContain("~11.7k lead tokens saved");

    // Expand to verify citations and distilled brief render.
    fireEvent.click(within(strip).getByTestId("sidekick-delegation-toggle"));
    expect(within(strip).getByTestId("sidekick-finding-0").textContent).toContain("src/auth.rs:42");
    expect(within(strip).getByTestId("sidekick-delegation-text").textContent).toContain("token check verified");

    // Dismiss removes the strip.
    fireEvent.click(within(strip).getByTestId("sidekick-delegation-dismiss"));
    expect(screen.queryByTestId("sidekick-delegation-strip")).toBeNull();
  });
});
