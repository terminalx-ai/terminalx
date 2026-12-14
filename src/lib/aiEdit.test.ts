import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (..._args: unknown[]) => "Edited");
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { AI_EDITOR_MODELS, aiEditorModelInfo, draftAiEditor, localAiEditor, resolveEnglishVariant } from "./aiEdit";
import { setPrefs } from "./prefs";

describe("aiEdit", () => {
  it("exposes verified writing models with Claude Haiku as default", () => {
    expect(AI_EDITOR_MODELS[0].id).toBe("claude:haiku");
    expect(aiEditorModelInfo("claude:haiku").providerName).toContain("Claude Code");
    expect(aiEditorModelInfo("claude:sonnet").label).toContain("Sonnet");
  });

  it("resolves English variant following system locale by default", () => {
    expect(resolveEnglishVariant("en-US", "en-GB")).toBe("en-US");
    expect(resolveEnglishVariant("en-GB", "en-US")).toBe("en-GB");
    expect(resolveEnglishVariant("system", "en-GB")).toBe("en-GB");
    expect(resolveEnglishVariant("system", "en-Latn-GB")).toBe("en-GB");
    expect(resolveEnglishVariant("system", "en-AU")).toBe("en-GB");
    expect(resolveEnglishVariant("system", "en-IN")).toBe("en-GB");
    expect(resolveEnglishVariant("system", "en-US")).toBe("en-US");
    expect(resolveEnglishVariant("system", "fr-FR")).toBe("en-US");
  });

  it("passes selected writing model and resolved English variant to Tauri commands", async () => {
    invokeMock.mockClear();
    setPrefs({ aiEditorModel: "claude:sonnet", englishVariant: "en-GB" });
    const local = localAiEditor("s1", "t1");
    await local.run({ kind: "fix" }, "color", "req-1");
    expect(invokeMock).toHaveBeenCalledWith("ai_edit", expect.objectContaining({
      sessionId: "s1",
      tabId: "t1",
      requestId: "req-1",
      model: "claude:sonnet",
      englishVariant: "en-GB",
    }));

    invokeMock.mockClear();
    const draft = draftAiEditor("/repo");
    await draft.run({ kind: "fix" }, "color", "req-2");
    expect(invokeMock).toHaveBeenCalledWith("ai_edit_draft", expect.objectContaining({
      cwd: "/repo",
      requestId: "req-2",
      model: "claude:sonnet",
      englishVariant: "en-GB",
    }));
  });
});
