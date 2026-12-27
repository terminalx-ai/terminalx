import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

import {
  applyModelLoadoutSlot,
  assignNextEmptyLoadoutSlot,
  buildUnifiedModelChoices,
  BUILTIN_DUAL_MODEL_PRESETS,
  calculateByteReductionPercent,
  calculateDelegationRate,
  calculateSidekickSavings,
  clearModelLoadoutSlot,
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  estimateTokensFromChars,
  filterUnifiedModels,
  findLoadoutSlotFor,
  formatLoadoutSummary,
  formatSidekickSavingsSummary,
  getBuiltinDualModelPresets,
  getFavoriteModels,
  getModelLoadoutSlot,
  getModelLoadoutSlots,
  getSidekickSettings,
  getSidekickStats,
  isFavoriteModel,
  isValidSidekickDelegationEvent,
  MODEL_LOADOUTS_STORAGE_KEY,
  moveModelLoadoutSlot,
  onSidekickDelegationCompleted,
  parseLoadoutHotkey,
  planSidekickDelegation,
  reloadModelLoadoutsFromStorage,
  resetModelLoadoutsForTest,
  resolveEffectiveSidekickRules,
  runSidekickDelegation,
  setModelLoadoutSlot,
  setSidekickSettings,
  toggleFavoriteModel,
  toModelLoadoutSlot,
  updateEffectiveSidekickRules,
  useFavoriteModels,
  useModelLoadoutSlots,
  type DualModelLoadoutSettings,
  type SidekickDelegationCompletedEvent,
  type UnifiedModelChoice,
} from "./modelLoadouts";

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  tauriMocks.listen.mockReset();
  tauriMocks.listen.mockResolvedValue(() => {});
  resetModelLoadoutsForTest(true);
});

afterEach(() => {
  cleanup();
  resetModelLoadoutsForTest(true);
});

describe("modelLoadouts (PRO-611)", () => {
  it("assigns, reorders, clears, and persists 5 provider-agnostic loadout slots", () => {
    setModelLoadoutSlot(1, { provider: "claude", model: "claude-opus-5-5", effort: "high", label: "Opus 5.5" });
    setModelLoadoutSlot(2, { provider: "codex", model: "gpt-5.4", effort: "medium", label: "GPT-5.4" });
    const nextIdx = assignNextEmptyLoadoutSlot({ provider: "gemini", model: "gemini-2.5-pro", effort: null, label: "Gemini 2.5 Pro" });
    expect(nextIdx).toBe(3);

    expect(getModelLoadoutSlot(1)?.provider).toBe("claude");
    expect(getModelLoadoutSlot(2)?.provider).toBe("codex");
    expect(getModelLoadoutSlot(3)?.provider).toBe("gemini");
    expect(findLoadoutSlotFor("codex", "gpt-5.4", "medium")).toBe(2);
    expect(formatLoadoutSummary(getModelLoadoutSlot(1)!)).toContain("Claude");
    expect(formatLoadoutSummary(getModelLoadoutSlot(1)!)).toContain("Opus 5.5");

    // Reorder Slot 3 -> Slot 1.
    moveModelLoadoutSlot(3, 1);
    expect(getModelLoadoutSlot(1)?.provider).toBe("gemini");
    expect(getModelLoadoutSlot(2)?.provider).toBe("claude");
    expect(getModelLoadoutSlot(3)?.provider).toBe("codex");

    // Verify persistence across reload.
    resetModelLoadoutsForTest(false);
    reloadModelLoadoutsFromStorage(false);
    expect(getModelLoadoutSlots().slice(0, 3).map((s) => s?.model)).toEqual([
      "gemini-2.5-pro",
      "claude-opus-5-5",
      "gpt-5.4",
    ]);

    clearModelLoadoutSlot(2);
    expect(getModelLoadoutSlot(2)).toBeNull();
  });

  it("manages provider-agnostic model favorites and prioritizes them in unified search", () => {
    expect(toggleFavoriteModel({ provider: "opencode", model: "deepseek-r1", label: "DeepSeek R1" })).toBe(true);
    expect(toggleFavoriteModel({ provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5" })).toBe(true);
    expect(isFavoriteModel("opencode", "deepseek-r1")).toBe(true);
    expect(getFavoriteModels()).toHaveLength(2);

    const catalog: UnifiedModelChoice[] = [
      { provider: "codex", model: "gpt-5.4", label: "GPT-5.4" },
      { provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { provider: "opencode", model: "deepseek-r1", label: "DeepSeek R1" },
    ];

    // Favorites sort first.
    const sorted = filterUnifiedModels(catalog, "");
    expect(sorted.slice(0, 2).map((m) => m.model)).toEqual(["claude-sonnet-5-5", "deepseek-r1"]);
    expect(sorted[2].model).toBe("gpt-5.4");

    // Search matches provider name as well as model label.
    expect(filterUnifiedModels(catalog, "codex").map((m) => m.model)).toEqual(["gpt-5.4"]);

    // Toggle off removes favorite and persists.
    expect(toggleFavoriteModel({ provider: "opencode", model: "deepseek-r1" })).toBe(false);
    expect(isFavoriteModel("opencode", "deepseek-r1")).toBe(false);
  });

  it("parses 1..5 bare and chord hotkeys and applies loadouts through callbacks", () => {
    expect(parseLoadoutHotkey({ key: "3", code: "Digit3", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, "bare")).toBe(3);
    expect(parseLoadoutHotkey({ key: "3", code: "Digit3", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, "bare")).toBeNull();
    expect(parseLoadoutHotkey({ key: "™", code: "Digit2", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, "chord")).toBe(2);
    expect(parseLoadoutHotkey({ key: "5", code: "Digit5", altKey: false, ctrlKey: true, metaKey: true, shiftKey: false }, "chord")).toBe(5);
    expect(parseLoadoutHotkey({ key: "6", code: "Digit6", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, "chord")).toBeNull();

    setModelLoadoutSlot(4, { provider: "codex", model: "gpt-5.4", effort: "high", label: "GPT-5.4" });
    const onSelectProvider = vi.fn();
    const onSelectModel = vi.fn();
    const onSelectEffort = vi.fn();
    const applied = applyModelLoadoutSlot(4, { onSelectProvider, onSelectModel, onSelectEffort });
    expect(applied?.model).toBe("gpt-5.4");
    expect(onSelectProvider).toHaveBeenCalledWith("codex");
    expect(onSelectModel).toHaveBeenCalledWith("gpt-5.4");
    expect(onSelectEffort).toHaveBeenCalledWith("high");

    // Empty slot returns null and invokes nothing.
    expect(applyModelLoadoutSlot(5, { onSelectModel: vi.fn() })).toBeNull();
  });

  it("recovers from corrupt storage and updates React hooks reactively", () => {
    localStorage.setItem(MODEL_LOADOUTS_STORAGE_KEY, "corrupt{{{");
    reloadModelLoadoutsFromStorage(false);
    expect(getModelLoadoutSlots()).toEqual([null, null, null, null, null]);

    const { result: slotsHook } = renderHook(() => useModelLoadoutSlots());
    const { result: favsHook } = renderHook(() => useFavoriteModels());
    act(() => {
      setModelLoadoutSlot(1, { provider: "claude", model: "claude-opus-5-5", effort: "medium", label: "Opus 5.5" });
      toggleFavoriteModel({ provider: "claude", model: "claude-opus-5-5", label: "Opus 5.5" });
    });
    expect(slotsHook.current[0]?.model).toBe("claude-opus-5-5");
    expect(favsHook.current).toHaveLength(1);
  });

  it("aggregates cross-provider unified choices, filters by available harnesses, and keeps current provider first", () => {
    const rawModels = [
      { harness: "codex", id: "gpt-5.4", label: "GPT-5.4", efforts: ["medium", "high"], defaultEffort: "medium" },
      { harness: "claude", id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
      { harness: "CLAUDE", id: "claude-opus-5-5", label: "Opus 5.5 Duplicate", efforts: ["high"], defaultEffort: "high" },
      { harness: "opencode", id: "deepseek-r1", label: "DeepSeek R1", efforts: [], defaultEffort: null },
      { harness: "gemini", id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], defaultEffort: null },
    ];

    const choices = buildUnifiedModelChoices(rawModels, {
      availableHarnesses: ["claude", "codex", "opencode"],
      currentHarness: "claude",
      currentModel: "claude-sonnet-5-5",
      currentModelLabel: "Sonnet 5.5",
    });

    // Current harness models come first (with missing currentModel synthesized at the front),
    // duplicates are removed, and unavailable harnesses (gemini) are filtered out.
    expect(choices.map((c) => `${c.provider}:${c.model}`)).toEqual([
      "claude:claude-sonnet-5-5",
      "claude:claude-opus-5-5",
      "codex:gpt-5.4",
      "opencode:deepseek-r1",
    ]);
    expect(choices[0]?.label).toBe("Sonnet 5.5");

    // Current harness is always retained even if absent from availableHarnesses.
    const retained = buildUnifiedModelChoices(rawModels, {
      availableHarnesses: ["codex"],
      currentHarness: "gemini",
      currentModel: "gemini-2.5-pro",
    });
    expect(retained.map((c) => `${c.provider}:${c.model}`)).toEqual([
      "gemini:gemini-2.5-pro",
      "codex:gpt-5.4",
    ]);

    // Explicit empty allowlist (`[]`) means zero available harnesses: never leak unavailable models.
    expect(
      buildUnifiedModelChoices(rawModels, {
        availableHarnesses: [],
        currentHarness: "claude",
        currentModel: "claude-opus-5-5",
      }),
    ).toEqual([]);

    // Omitting `availableHarnesses` (`undefined`) leaves choices unfiltered.
    expect(
      buildUnifiedModelChoices(rawModels, {
        availableHarnesses: undefined,
        currentHarness: "claude",
      }).map((c) => `${c.provider}:${c.model}`),
    ).toEqual([
      "claude:claude-opus-5-5",
      "codex:gpt-5.4",
      "opencode:deepseek-r1",
      "gemini:gemini-2.5-pro",
    ]);
  });

  it("persists optional sidekick pairing metadata on loadout slots and converts built-in dual-model presets", () => {
    expect(DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS.enabled).toBe(false);
    expect(BUILTIN_DUAL_MODEL_PRESETS.map((p) => p.id)).toEqual([
      "frontier-fast",
      "frontier-local-ollama",
      "codex-fast",
      "frontier-openrouter-fast",
    ]);

    const presets = getBuiltinDualModelPresets();
    const ollamaPreset = presets.find((p) => p.id === "frontier-local-ollama")!;
    const slot = toModelLoadoutSlot(ollamaPreset);
    expect(slot.provider).toBe("claude");
    expect(slot.sidekick).toMatchObject({
      provider: "ollama",
      model: "qwen2.5-coder:14b",
      routeProvider: "ollama",
      baseUrl: "http://127.0.0.1:11434",
    });

    setModelLoadoutSlot(1, slot);
    expect(formatLoadoutSummary(getModelLoadoutSlot(1)!)).toContain("+ legwork (");
    expect(formatLoadoutSummary(getModelLoadoutSlot(1)!)).toContain("Ollama");

    // Verify persistence across storage reload.
    resetModelLoadoutsForTest(false);
    reloadModelLoadoutsFromStorage(false);
    const reloaded = getModelLoadoutSlot(1);
    expect(reloaded?.sidekick?.provider).toBe("ollama");
    expect(reloaded?.sidekick?.model).toBe("qwen2.5-coder:14b");
    expect(reloaded?.sidekick?.routeProvider).toBe("ollama");
  });

  it("wraps Lead + Sidekick Tauri IPC commands with exact command names and payloads", async () => {
    const sampleSettings: DualModelLoadoutSettings = {
      ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
      enabled: true,
      activeProfileId: "frontier-fast",
      rules: { ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS.rules },
      profiles: [],
    };
    tauriMocks.invoke.mockResolvedValueOnce(sampleSettings);
    expect(await getSidekickSettings()).toEqual(sampleSettings);
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("sidekick_get_settings");

    tauriMocks.invoke.mockResolvedValueOnce(sampleSettings);
    expect(await setSidekickSettings(sampleSettings)).toEqual(sampleSettings);
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("sidekick_set_settings", {
      settings: sampleSettings,
    });

    tauriMocks.invoke.mockResolvedValueOnce({ decision: { route: "sidekick" } });
    await planSidekickDelegation("repoSearch", "Find all settings tests", "/repo");
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("sidekick_plan_delegation", {
      taskKind: "repoSearch",
      prompt: "Find all settings tests",
      workspaceDir: "/repo",
    });

    tauriMocks.invoke.mockResolvedValueOnce({
      delegatedTurns: 3,
      leadTurns: 2,
      rawInputBytesOffloaded: 40000,
      compactSummaryBytesReturned: 2000,
      estimatedLeadTokensSaved: 9500,
      compressionRatio: 20,
    });
    const stats = await getSidekickStats();
    expect(stats.delegatedTurns).toBe(3);
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("sidekick_stats");
  });

  it("computes Lead + Sidekick token and compression savings accurately", () => {
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(400)).toBe(100);
    expect(estimateTokensFromChars(401)).toBe(101);

    const snapshot = calculateSidekickSavings({
      delegatedTurns: 3,
      leadTurns: 2,
      rawInputBytesOffloaded: 50_000,
      compactSummaryBytesReturned: 2_500,
    });
    expect(snapshot.estimatedLeadTokensSaved).toBe(11_875);
    expect(snapshot.compressionRatio).toBe(20);
    expect(calculateDelegationRate(snapshot)).toBeCloseTo(0.6);
    expect(calculateByteReductionPercent(snapshot)).toBeCloseTo(95.0);
    expect(formatSidekickSavingsSummary(snapshot)).toContain("3/5 delegated");
    expect(formatSidekickSavingsSummary(snapshot)).toContain("~11.9k lead tokens saved");
    expect(formatSidekickSavingsSummary(snapshot)).toContain("20.0x compression");

    const empty = calculateSidekickSavings({
      delegatedTurns: 0,
      leadTurns: 0,
      rawInputBytesOffloaded: 0,
      compactSummaryBytesReturned: 0,
    });
    expect(empty.compressionRatio).toBe(1);
    expect(calculateDelegationRate(empty)).toBe(0);
    expect(calculateByteReductionPercent(empty)).toBe(0);
  });

  it("resolves and updates effective rules on the active custom profile without mutating top-level rules", () => {
    const settings: DualModelLoadoutSettings = {
      enabled: true,
      activeProfileId: "custom-fast",
      rules: {
        ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS.rules,
        readOnlySidekick: true,
        delegateDiffSummaries: true,
      },
      profiles: [
        {
          id: "custom-fast",
          name: "Custom Fast",
          lead: { harness: "claude", model: "claude-opus-5-5" },
          sidekick: { harness: "claude", model: "claude-haiku-5-5" },
          rules: {
            ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS.rules,
            readOnlySidekick: false,
            delegateDiffSummaries: false,
          },
        },
      ],
    };

    expect(resolveEffectiveSidekickRules(settings).readOnlySidekick).toBe(false);
    expect(resolveEffectiveSidekickRules(settings).delegateDiffSummaries).toBe(false);

    const updated = updateEffectiveSidekickRules(settings, (rules) => ({
      ...rules,
      readOnlySidekick: true,
    }));
    expect(updated.profiles[0]?.rules.readOnlySidekick).toBe(true);
    expect(updated.rules.readOnlySidekick).toBe(true);
    expect(resolveEffectiveSidekickRules(updated).readOnlySidekick).toBe(true);

    // Built-in preset updates top-level rules directly.
    const builtinSettings: DualModelLoadoutSettings = {
      ...settings,
      activeProfileId: "frontier-fast",
    };
    const updatedBuiltin = updateEffectiveSidekickRules(builtinSettings, (rules) => ({
      ...rules,
      readOnlySidekick: false,
    }));
    expect(updatedBuiltin.rules.readOnlySidekick).toBe(false);
    expect(updatedBuiltin.profiles[0]?.rules.readOnlySidekick).toBe(false);
  });

  it("wraps sidekick_run_delegation and subscribes to sidekick_delegation_completed events", async () => {
    tauriMocks.invoke.mockResolvedValueOnce({ plan: { profileId: "frontier-fast" }, delegation: null });
    await runSidekickDelegation({
      sessionId: "sess-1",
      tabId: "tab-1",
      taskKind: "repoSearch",
      prompt: "Find auth middleware",
      workspaceDir: "/repo",
    });
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("sidekick_run_delegation", {
      sessionId: "sess-1",
      tabId: "tab-1",
      taskKind: "repoSearch",
      prompt: "Find auth middleware",
      workspaceDir: "/repo",
    });

    const captured: { handler: ((evt: { payload: unknown }) => void) | null } = {
      handler: null,
    };
    const unlisten = vi.fn();
    tauriMocks.listen.mockImplementationOnce(async (_name, cb) => {
      captured.handler = cb;
      return unlisten;
    });

    const received: SidekickDelegationCompletedEvent[] = [];
    const stop = onSidekickDelegationCompleted((ev) => received.push(ev));
    await Promise.resolve();

    const payload: SidekickDelegationCompletedEvent = {
      tabId: "tab-1",
      profileId: "frontier-fast",
      profileName: "Frontier Lead + Fast Sidekick",
      taskKind: "repoSearch",
      sidekickHarness: "claude",
      sidekickModel: "claude-haiku-5-5",
      sidekickRouteProvider: "native",
      turnNumber: 1,
      readOnlyEnforced: true,
      summaryHeadline: "searched repo (1 citation) → 120 B summary",
      compacted: {
        summary: "src/auth.rs:42: token check",
        truncated: true,
        rawBytes: 12_000,
        summaryBytes: 120,
        preservedCitations: 1,
        preservedErrorLines: 0,
        estimatedLeadTokensSaved: 2_970,
      },
      rawTokens: 3_000,
      summaryTokens: 30,
      durationMs: 850,
      findings: [{ location: "src/auth.rs:42", detail: "token check" }],
      stats: {
        delegatedTurns: 1,
        leadTurns: 0,
        rawInputBytesOffloaded: 12_000,
        compactSummaryBytesReturned: 120,
        estimatedLeadTokensSaved: 2_970,
        compressionRatio: 100,
      },
    };
    expect(isValidSidekickDelegationEvent(payload)).toBe(true);
    expect(isValidSidekickDelegationEvent({})).toBe(false);

    captured.handler?.({ payload });
    expect(received).toHaveLength(1);
    expect(received[0]?.tabId).toBe("tab-1");

    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
