import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { resetNewSessionFileCache, useNewSessionPicker } = await import("./useNewSessionPicker");

function PickerHarness({ cwd, harness = "claude" }: { cwd: string | null; harness?: string | null }) {
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useNewSessionPicker({ cwd, harness, draft, caret, onChange: setDraft, field: ref, onCaret: setCaret });
  return (
    <div data-composer-box>
      {picker.menu}
      <button type="button" onClick={picker.startSlash}>Slash</button>
      <button type="button" onClick={picker.startMention}>Mention</button>
      <textarea
        ref={ref}
        aria-label="Prompt"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          setCaret(e.target.selectionStart);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          picker.onKeyDown(e);
        }}
      />
    </div>
  );
}

beforeEach(() => {
  resetNewSessionFileCache();
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "list_snippets") return [];
    if (cmd === "list_slash_commands") {
      return [
        { name: "review", description: "Review local changes", source: "project" },
        { name: "compact", description: "Compact conversation", source: "builtin" },
      ];
    }
    if (cmd === "search_files") {
      const q = String(args?.query ?? "");
      const all = [
        { path: "src/components/chat/Composer.tsx", name: "Composer.tsx", score: 10 },
        { path: "src/lib/shortcuts.ts", name: "shortcuts.ts", score: 5 },
      ];
      return all.filter((item) => item.path.toLowerCase().includes(q.toLowerCase()));
    }
    return [];
  });
});

afterEach(cleanup);

describe("useNewSessionPicker (PRO-208)", () => {
  it("completes / slash commands and @ file paths using PickerMenu and caches per repo", async () => {
    const view = render(<PickerHarness cwd="/repo-alpha" />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    // Slash command completion
    fireEvent.change(box, { target: { value: "/rev", selectionStart: 4 } });
    const cmdOption = await screen.findByRole("option", { name: /\/review/ });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("/review "));
    expect(cmdOption).toBeTruthy();

    // File mention completion
    fireEvent.change(box, { target: { value: "Check @comp" } });
    box.setSelectionRange(11, 11);
    fireEvent.select(box);
    const fileOption = await screen.findByRole("option", { name: "src/components/chat/Composer.tsx" });
    expect(fileOption).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("Check @src/components/chat/Composer.tsx "));

    const callsBefore = invoke.mock.calls.filter(([c]) => c === "search_files").length;
    expect(callsBefore).toBe(1);

    // Repeating the same query against the same repo root hits the per-repo cache.
    fireEvent.change(box, { target: { value: "@comp" } });
    box.setSelectionRange(5, 5);
    fireEvent.select(box);
    expect(await screen.findByRole("option", { name: "src/components/chat/Composer.tsx" })).toBeTruthy();
    const callsAfterSameRepo = invoke.mock.calls.filter(([c]) => c === "search_files").length;
    expect(callsAfterSameRepo).toBe(1);

    // Switching to another repo root queries fresh for that repo.
    view.rerender(<PickerHarness cwd="/repo-beta" />);
    fireEvent.change(box, { target: { value: "@comp" } });
    box.setSelectionRange(5, 5);
    fireEvent.select(box);
    await waitFor(() => {
      expect(invoke.mock.calls.filter(([c, a]) => c === "search_files" && (a as { cwd?: string })?.cwd === "/repo-beta")).toHaveLength(1);
    });
  });

  it("opens slash commands at index 0 via startSlash on empty and non-empty drafts", async () => {
    render(<PickerHarness cwd="/repo-alpha" />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.click(screen.getByRole("button", { name: "Slash" }));
    expect(box.value).toBe("/");
    expect(await screen.findByRole("option", { name: /\/review/ })).toBeTruthy();

    fireEvent.change(box, { target: { value: "fix tests", selectionStart: 9 } });
    fireEvent.click(screen.getByRole("button", { name: "Slash" }));
    expect(box.value).toBe("/fix tests");
    expect(await screen.findByRole("option", { name: /\/review/ })).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("/review fix tests"));
  });
});
