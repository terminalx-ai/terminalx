import { cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiEditorBackend } from "@/lib/aiEdit";
import { ComposerAiEditor } from "./ComposerAiEditor";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

function setup(answer: () => Promise<string>, draft = "fix teh prompt") {
  const backend: AiEditorBackend = { run: vi.fn(answer), cancel: vi.fn() };
  const onApply = vi.fn();
  const onApplyAndSend = vi.fn();
  const onOpenChange = vi.fn();
  const element = (text: string, open = true) => (
    <ComposerAiEditor draft={text} backend={backend} disabled={false} reason={null} open={open} onOpenChange={onOpenChange} onApply={onApply} onApplyAndSend={onApplyAndSend} canSend />
  );
  const view = render(element(draft));
  return { backend, onApply, onApplyAndSend, view, element };
}

afterEach(cleanup);

describe("ComposerAiEditor", () => {
  it("shows a word diff, and applies only when asked", async () => {
    const { backend, onApply } = setup(async () => "Fix the prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(backend.run).toHaveBeenCalledWith({ kind: "fix" }, "fix teh prompt", expect.any(String));
    const diff = await screen.findByTestId("ai-editor-diff");
    expect([...diff.querySelectorAll("del")].map((part) => part.textContent)).toEqual(["fix", "teh"]);
    expect([...diff.querySelectorAll("ins")].map((part) => part.textContent)).toEqual(["Fix", "the"]);
    expect(screen.getByText(/2 suggestions/)).toBeTruthy();
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("ai-editor-apply"));
    expect(onApply).toHaveBeenCalledWith("Fix the prompt");
  });

  it("hands the result to Apply & send", async () => {
    const { onApplyAndSend } = setup(async () => "Fix the prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    fireEvent.click(await screen.findByTestId("ai-editor-apply-send"));
    expect(onApplyAndSend).toHaveBeenCalledWith("Fix the prompt");
  });

  it("never applies over a draft edited since it asked", async () => {
    const { view, element } = setup(async () => "Fix the prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    await screen.findByTestId("ai-editor-apply");
    view.rerender(element("fix teh prompt, and more"));
    expect(screen.queryByTestId("ai-editor-apply")).toBeNull();
    expect(screen.getByText(/The draft changed/)).toBeTruthy();
  });

  it("says when there is nothing to change", async () => {
    setup(async () => "fix teh prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(await screen.findByText("Looks good. Nothing to change.")).toBeTruthy();
    expect(screen.queryByTestId("ai-editor-apply")).toBeNull();
  });

  it("shows a failure and can run again", async () => {
    setup(() => Promise.reject("Claude Code is signed out. Sign in, then try again."));
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(await screen.findByText(/signed out/)).toBeTruthy();
    expect(screen.getByTestId("ai-editor-run")).toBeTruthy();
  });

  it("cancels the run when it is closed, and ignores a late answer", async () => {
    let answer: (text: string) => void = () => undefined;
    const { backend, view, element, onApply } = setup(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    view.rerender(element("fix teh prompt", false));
    await waitFor(() => expect(backend.cancel).toHaveBeenCalledTimes(1));
    answer("Late");
    await Promise.resolve();
    expect(screen.queryByText("Late")).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("uses OnyxSelect without native select in Translate mode and passes the chosen language", async () => {
    const { backend, view } = setup(async () => "Corrige el prompt");
    fireEvent.click(screen.getByRole("radio", { name: "Translate" }));
    expect(view.container.querySelector("select")).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Into" }));
    fireEvent.click(screen.getByRole("option", { name: "Spanish" }));
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(backend.run).toHaveBeenCalledWith({ kind: "translate", language: "Spanish" }, "fix teh prompt", expect.any(String));
    expect(await screen.findByText("Corrige el prompt")).toBeTruthy();
  });

  it("never auto-checks on open, focuses Check my text initially, and shows model and provider", async () => {
    const { backend } = setup(async () => "Fix the prompt");
    expect(backend.run).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("ai-editor-run"));
    });
    expect(screen.getByTestId("ai-editor-panel").textContent).toContain("Claude Haiku");
  });

  it("supports per-change accept/reject, Accept all, and screen-reader added/removed labels", async () => {
    const { onApply } = setup(async () => "Fix the prompt", "fix teh prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    const diff = await screen.findByTestId("ai-editor-diff");
    // Screen readers hear added/removed, not colour-only
    expect(diff.textContent).toContain("removed");
    expect(diff.textContent).toContain("added");

    // Reject the first change ("fix" -> "Fix"), keep the second ("teh" -> "the")
    fireEvent.click(screen.getByTestId("ai-editor-reject-0"));
    fireEvent.click(screen.getByTestId("ai-editor-apply"));
    expect(onApply).toHaveBeenCalledWith("fix the prompt");

    // Accept all restores full edit
    fireEvent.click(screen.getByTestId("ai-editor-accept-all"));
    fireEvent.click(screen.getByTestId("ai-editor-apply"));
    expect(onApply).toHaveBeenLastCalledWith("Fix the prompt");
  });

  it("edits only the active selection when selection is provided", async () => {
    const backend: AiEditorBackend = { run: vi.fn(async () => "the prompt"), cancel: vi.fn(), modelLabel: "Claude Haiku", providerName: "Anthropic (via Claude Code)" };
    const onApply = vi.fn();
    render(
      <ComposerAiEditor
        draft="please fix teh prompt now"
        selection={{ start: 11, end: 21, text: "teh prompt" }}
        backend={backend}
        disabled={false}
        reason={null}
        open
        onOpenChange={vi.fn()}
        onApply={onApply}
        onApplyAndSend={vi.fn()}
        canSend
      />,
    );
    expect(screen.getByTestId("ai-editor-panel").textContent).toContain("Selected text");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(backend.run).toHaveBeenCalledWith({ kind: "fix" }, "teh prompt", expect.any(String));
    fireEvent.click(await screen.findByTestId("ai-editor-apply"));
    expect(onApply).toHaveBeenCalledWith("please fix the prompt now", { start: 11, end: 21, replacement: "the prompt" });
  });

  it("applies the accepted changes with Enter", async () => {
    const { onApply } = setup(async () => "Fix the prompt");
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    await screen.findByTestId("ai-editor-apply");
    fireEvent.keyDown(screen.getByTestId("ai-editor-panel"), { key: "Enter" });
    expect(onApply).toHaveBeenCalledWith("Fix the prompt");
  });

  it("shows the status mark while checking, never a spinner", async () => {
    setup(() => new Promise<string>(() => undefined));
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    const status = await screen.findByText(/Checking with/);
    const row = status.closest("[role='status']")!;
    expect(row.querySelector("svg")).toBeTruthy();
    expect(row.querySelector(".animate-spin, [class*='animate-spin']")).toBeNull();
  });

  it("shows a Retry button when checking fails", async () => {
    setup(() => Promise.reject("Sign in to Claude Code to use the AI Editor."));
    fireEvent.click(screen.getByTestId("ai-editor-run"));
    expect(await screen.findByText(/Sign in to Claude Code/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
