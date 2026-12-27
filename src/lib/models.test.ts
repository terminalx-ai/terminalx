import { describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@/lib/api";
import { foldedModels, BYPASS_MODE, EFFORT_LABEL, PERMISSION_MODES, aliasRuns, modeIsUnguarded, modeLabel, modelForTab, modelGroups, modelLabel, modelNote, modelOptionText, offeredOn, onAgentSettingsRequest, pendingSettingsNote, pickerMode, prettyModelId, requestAgentSettings, runningModelName, upgradeHint } from "@/lib/models";

const model = (id: string, label: string, upgrade: string | null = null): ModelInfo => ({
  id,
  label,
  harness: "codex",
  efforts: [],
  defaultEffort: null,
  acceptsImages: true,
  isDefault: false,
  upgrade,
  description: null,
});

describe("prettyModelId", () => {
  it("reads an id the list no longer carries", () => {
    expect(prettyModelId("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(prettyModelId("gpt-5.6-codex")).toBe("GPT-5.6 Codex");
    expect(prettyModelId("gpt-5.6")).toBe("GPT-5.6");
    expect(prettyModelId("openai/gpt-5")).toBe("GPT-5");
  });

  it("reads a full Claude id as family and version, without its date stamp", () => {
    expect(prettyModelId("claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelId("claude-opus-5")).toBe("Opus 5");
    expect(prettyModelId("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
  });

  it("calls the empty id what the pickers call it", () => {
    expect(prettyModelId("")).toBe("Default");
  });
});

describe("modelLabel", () => {
  it("falls back to the id rather than going blank", () => {
    // Nothing has been loaded, so every id is unknown here.
    expect(modelLabel("codex", "gpt-5.6")).toBe("GPT-5.6");
    expect(modelLabel("opencode", "")).toBe("Default");
  });
});

describe("upgradeHint", () => {
  const all = [model("gpt-5.6-terra", "GPT-5.6 Terra"), model("gpt-5.4", "GPT-5.4", "gpt-5.6-terra")];

  it("names the replacement by its label", () => {
    expect(upgradeHint(all[1], all)).toBe("GPT-5.6 Terra");
  });

  it("says nothing about a current model", () => {
    expect(upgradeHint(all[0], all)).toBeNull();
  });

  it("still reads when the replacement is not on the list", () => {
    expect(upgradeHint(model("gpt-5.4", "GPT-5.4", "gpt-5.6-luna"), [])).toBe("GPT-5.6 Luna");
  });
});

describe("EFFORT_LABEL", () => {
  it("covers the efforts Codex now offers", () => {
    expect(EFFORT_LABEL.max).toBe("Max");
    expect(EFFORT_LABEL.ultra).toBe("Ultra");
  });
});

describe("a Claude alias and its pinned versions", () => {
  const claude = (id: string, label: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ ...model(id, label), harness: "claude", ...extra });
  const opus = claude("opus", "Opus", { alias: true, resolved: "claude-opus-5-5" });
  const unasked = claude("sonnet", "Sonnet", { alias: true, resolved: null });
  const pinned = claude("claude-opus-5", "Opus 5");
  const all = [opus, unasked, pinned];

  it("an alias says it follows the latest, and which version that is when the CLI said", () => {
    expect(modelNote(opus, all)).toBe("latest · Opus 5.5");
    expect(modelOptionText(opus, all)).toBe("Opus (latest · Opus 5.5)");
    // The CLI could not be asked: no version is made up.
    expect(modelNote(unasked, all)).toBe("latest");
    expect(modelOptionText(unasked, all)).toBe("Sonnet (latest)");
    expect(modelNote(pinned, all)).toBeNull();
    expect(modelOptionText(pinned, all)).toBe("Opus 5");
  });

  it("claims no version for a list drawn for another machine", () => {
    expect(modelNote(opus, all, false)).toBe("latest");
    expect(modelOptionText(opus, all, false)).toBe("Opus (latest)");
    expect(runningModelName(opus, null, false)).toBe("Opus");
  });

  it("the session's own report wins over what the CLI listed", () => {
    expect(runningModelName(opus)).toBe("Opus 5.5");
    expect(runningModelName(opus, "claude-opus-5")).toBe("Opus 5");
    // A cloud tab: nothing is claimed until its session reports.
    expect(runningModelName(opus, "claude-opus-5", false)).toBe("Opus 5");
    expect(runningModelName(unasked)).toBe("Sonnet");
  });

  it("ignores a report left over from another family", () => {
    // The reader just switched from Sonnet to Opus; the last message was Sonnet's.
    expect(aliasRuns(opus, "claude-sonnet-5-5")).toBe("claude-opus-5-5");
    expect(aliasRuns(pinned, "claude-opus-5-5")).toBeNull();
    expect(runningModelName(pinned, "claude-opus-5-5")).toBe("Opus 5");
  });

  it("offers only the aliases for another machine, whose CLI may not run a version pinned here", () => {
    const codex = model("gpt-5.6-sol", "GPT-5.6 Sol");
    expect(offeredOn([...all, codex], true).map((m) => m.id)).toEqual(["opus", "sonnet", "claude-opus-5", "gpt-5.6-sol"]);
    expect(offeredOn([pinned], false)).toEqual([]);
    // A different harness with no aliases is left as it is.
    expect(offeredOn([...all, codex], false).map((m) => m.id)).toEqual(["opus", "sonnet", "gpt-5.6-sol"]);
  });

  it("gives a pinned id the list does not carry its own entry, with its family's efforts", () => {
    const withEfforts = [{ ...opus, isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }, { ...unasked, efforts: ["low"] }, pinned];
    expect(modelForTab(withEfforts, "opus")?.id).toBe("opus");
    expect(modelForTab(withEfforts, "claude-opus-4-8")).toMatchObject({ id: "claude-opus-4-8", label: "Opus 4.8", alias: false, isDefault: false, efforts: ["low", "high"], defaultEffort: "high" });
    expect(modelForTab(withEfforts, "claude-sonnet-4-6")).toMatchObject({ label: "Sonnet 4.6", efforts: ["low"] });
    // No model at all reads as the default.
    expect(modelForTab(withEfforts, "")?.id).toBe("opus");
    expect(modelForTab([], "claude-opus-4-8")).toMatchObject({ label: "Opus 4.8", efforts: [] });
  });

  it("shows a model the list has never heard of as the one in use, not as the default (#404)", () => {
    const codex = [{ ...model("gpt-5.6-sol", "GPT-5.6 Sol"), isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }, model("gpt-5.6-terra", "GPT-5.6 Terra")];
    expect(modelForTab(codex, "gpt-9-nova")).toMatchObject({ id: "gpt-9-nova", label: "GPT-9 Nova", harness: "codex", isDefault: false, efforts: ["low", "high"] });
    // Before any list has loaded, too.
    expect(modelForTab([], "gpt-9-nova")).toMatchObject({ id: "gpt-9-nova", label: "GPT-9 Nova" });
    expect(modelForTab([], "")).toBeUndefined();
  });

  it("lists the aliases, then the versions that can be pinned", () => {
    expect(modelGroups(all).map((g) => [g.title, g.models.map((m) => m.id)])).toEqual([
      [null, ["opus", "sonnet"]],
      ["Pinned version", ["claude-opus-5"]],
    ]);
    // A harness with no aliases is one plain list.
    const codex = [model("gpt-5.6-sol", "GPT-5.6 Sol")];
    expect(modelGroups(codex)).toEqual([{ title: null, models: codex }]);
  });
});

describe("a permission mode reported by the agent (#417)", () => {
  it("names the picker's modes, under whichever spelling a tab carries", () => {
    expect(modeLabel("acceptEdits")).toBe("Accept edits");
    expect(modeLabel("manual")).toBe("Ask every time");
    // What Claude Code calls it, and what older tabs stored.
    expect(modeLabel("default")).toBe("Ask every time");
    expect(modeLabel("ask")).toBe("Ask every time");
    expect(modeLabel("")).toBe("Full access");
    expect(pickerMode("default")?.id).toBe("manual");
  });

  it("gives each mode one name and one hint, used everywhere a mode is shown", () => {
    expect(PERMISSION_MODES.map(({ id, label }) => [id, label])).toEqual([
      ["plan", "Plan"],
      ["manual", "Ask every time"],
      ["auto", "Auto"],
      ["acceptEdits", "Accept edits"],
      [BYPASS_MODE, "Full access"],
    ]);
    expect(pickerMode(BYPASS_MODE)?.hint).toBe("Runs every command and edit without asking. Best on a copy you can throw away.");
  });

  it("names a mode the picker does not offer as it was reported, never as Bypass", () => {
    expect(modeLabel("dontAsk")).toBe("dontAsk");
    expect(modeLabel("never, workspace-write")).toBe("never, workspace-write");
    expect(pickerMode("dontAsk")).toBeUndefined();
  });

  it("marks Bypass, and any Codex stance with no sandbox, as unguarded", () => {
    expect(modeIsUnguarded(BYPASS_MODE)).toBe(true);
    expect(modeIsUnguarded("")).toBe(true);
    expect(modeIsUnguarded("on-request, danger-full-access")).toBe(true);
    expect(modeIsUnguarded("never, workspace-write")).toBe(false);
    expect(modeIsUnguarded("dontAsk")).toBe(false);
  });

  it("says a mode asked for mid-turn applies after the turn", () => {
    expect(pendingSettingsNote({ requestedPermissionMode: "plan" }, [], true)).toBe("Switching to Plan after this turn");
    expect(pendingSettingsNote({ requestedPermissionMode: "plan" }, [], false)).toBe("Switching to Plan…");
    expect(pendingSettingsNote({ requestedModel: "gpt-6-astra", requestedEffort: "high", requestedPermissionMode: BYPASS_MODE }, [], true)).toBe(
      "Switching to GPT-6 Astra · High and Full access mode after this turn",
    );
    expect(pendingSettingsNote({ requestedEffort: "high", requestedPermissionMode: "auto" }, [], false)).toBe("Switching to High effort and Auto mode…");
    expect(pendingSettingsNote({}, [], true)).toBeNull();
  });
});

describe("the way from an empty model picker to Settings → Agents", () => {
  it("reaches whoever listens, and stops reaching one that has gone", () => {
    const open = vi.fn();
    const off = onAgentSettingsRequest(open);
    requestAgentSettings();
    expect(open).toHaveBeenCalledTimes(1);
    off();
    requestAgentSettings();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("which models a menu folds away", () => {
  const plain = (id: string, more: Partial<ModelInfo> = {}) => ({ id, label: id, harness: "codex", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: false, upgrade: null, description: null, alias: false, resolved: null, ...more }) as ModelInfo;
  const ids = (list: ModelInfo[]) => list.map((m) => m.id);

  it("shows the aliases, which follow the latest release, and folds the fixed versions", () => {
    const { main, rest } = foldedModels([plain("opus", { alias: true }), plain("sonnet", { alias: true }), plain("opus-5"), plain("opus-4")], "opus");
    expect([ids(main), ids(rest)]).toEqual([["opus", "sonnet"], ["opus-5", "opus-4"]]);
  });

  it("keeps the chosen model in view, wherever it belongs", () => {
    const { main, rest } = foldedModels([plain("opus", { alias: true }), plain("opus-5"), plain("opus-4"), plain("opus-3")], "opus-4");
    expect([ids(main), ids(rest)]).toEqual([["opus", "opus-4"], ["opus-5", "opus-3"]]);
  });

  it("shows the first five of an agent without aliases, and folds nothing to save one row", () => {
    const six = ["a", "b", "c", "d", "e", "f"].map((id) => plain(id));
    expect(foldedModels(six, null).rest).toEqual([]);
    expect(ids(foldedModels([...six, plain("g")], null).rest)).toEqual(["f", "g"]);
  });
});
