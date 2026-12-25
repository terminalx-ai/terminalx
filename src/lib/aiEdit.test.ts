import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (..._args: unknown[]) => "Edited");
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { AI_EDITOR_MODELS, aiEditorModelInfo, draftAiEditor, localAiEditor, remoteAiEditor, resolveEnglishVariant } from "./aiEdit";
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

  it("executes remote cloud AI Editor strictly on the VM via RPC and never calls local Tauri invoke (C7 security invariant)", async () => {
    invokeMock.mockClear();
    const aiEditRpc = vi.fn(async () => ({ text: "Fixed on VM" }));
    const aiEditDraftRpc = vi.fn(async () => ({ text: "Draft fixed on VM" }));
    const aiEditCancelRpc = vi.fn(async () => ({ ok: true }));
    const fakeClient = {
      aiEdit: aiEditRpc,
      aiEditDraft: aiEditDraftRpc,
      aiEditCancel: aiEditCancelRpc,
    } as never;

    const claudeEditor = remoteAiEditor(fakeClient, "s-cloud", "t-cloud", "claude");
    await expect(claudeEditor.run({ kind: "fix" }, "teh bug", "req-r1")).resolves.toBe("Fixed on VM");
    expect(aiEditRpc).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "s-cloud",
      tabId: "t-cloud",
      requestId: "req-r1",
      text: "teh bug",
    }));
    claudeEditor.cancel("req-r1");
    expect(aiEditCancelRpc).toHaveBeenCalledWith("req-r1");

    const codexEditor = remoteAiEditor(fakeClient, "s-cloud", "t-codex", "codex");
    await expect(codexEditor.run({ kind: "fix" }, "teh draft", "req-r2")).resolves.toBe("Draft fixed on VM");
    expect(aiEditDraftRpc).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "s-cloud",
      requestId: "req-r2",
      text: "teh draft",
    }));

    // SECURITY INVARIANT: cloud draft text MUST NEVER be sent to local Tauri invoke.
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
