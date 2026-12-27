import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TextHit, TextSearch } from "@/lib/api";

const { invoke, ask } = vi.hoisted(() => ({ invoke: vi.fn(), ask: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
// The replace confirmation is the app's own dialog (PRO-400): one request, answered true or false.
vi.mock("@/lib/confirm", () => ({ confirmInApp: ask }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children, Kbd: ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd> }));

const { ProjectSearch } = await import("./ProjectSearch");
const { openProjectSearch } = await import("@/lib/projectSearch");

const hit = (path: string, line: number, text: string, matches: [number, number][]): TextHit => ({ path, line, col: matches[0][0], text, matches });

/** What the backend would answer, with the replacement rendered when one is sent. */
function answer(replacement: string | null): TextSearch {
  const withPreview = (h: TextHit): TextHit => (replacement == null ? h : { ...h, replacements: h.matches.map(() => replacement) });
  return {
    hits: [hit("src/a.ts", 1, "foo();", [[0, 3]]), hit("src/a.ts", 2, "let foo = foo;", [[4, 7], [10, 13]]), hit("b.md", 3, "# foo", [[2, 5]])].map(withPreview),
    files: 2,
    capped: false,
  };
}

function openWith(chord: "f" | "h") {
  fireEvent.keyDown(window, { key: chord, code: `Key${chord.toUpperCase()}`, ctrlKey: true, shiftKey: true });
}

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
  ask.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "search_text") return answer((args.replacement as string | null) ?? null);
    if (command === "replace_text") return { files: 2, replacements: 4 };
    throw new Error(`Unexpected command: ${command}`);
  });
});
afterEach(cleanup);

describe("ProjectSearch", () => {
  it("searches on ⇧⌘F without a replace row", async () => {
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    const search = await screen.findByPlaceholderText("Search in project");
    fireEvent.change(search, { target: { value: "foo" } });
    await screen.findByText("src/a.ts");
    expect(screen.queryByLabelText("Replace with")).toBeNull();
    expect(screen.getByText(/4 matches in 2 files/)).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("search_text", expect.objectContaining({ root: "/repo", query: "foo", replacement: null }));
  });

  it("previews the replacement, honours exclusions, confirms, and reports", async () => {
    ask.mockResolvedValue(true);
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("h");
    const replace = await screen.findByLabelText("Replace with");
    fireEvent.change(screen.getByPlaceholderText("Search in project"), { target: { value: "foo" } });
    fireEvent.change(replace, { target: { value: "bar" } });
    await screen.findByText("src/a.ts");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("search_text", expect.objectContaining({ query: "foo", replacement: "bar" })));

    // Each of the four matches is shown struck out beside what it becomes.
    await waitFor(() => expect(screen.getAllByText("foo", { selector: "del" })).toHaveLength(4));
    expect(screen.getAllByText("bar", { selector: "ins" })).toHaveLength(4);
    // Not colour alone: struck through, and screen readers hear removed and added.
    const struck = screen.getAllByText("foo", { selector: "del" })[0];
    expect(struck.className).toContain("line-through");
    expect(struck.previousElementSibling?.textContent).toBe("removed: ");
    expect(screen.getAllByText("bar", { selector: "ins" })[0].previousElementSibling?.textContent).toBe("added: ");

    // Leave the second line of a.ts out: that file is now rewritten by line, b.md whole.
    fireEvent.click(screen.getByRole("checkbox", { name: "Include line 2" }));
    const go = screen.getByRole("button", { name: /^Replace 2$/ });
    fireEvent.click(go);
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(ask.mock.calls[0][0]).toMatchObject({ title: "Replace 2 matches in 2 files with “bar”?", action: "Replace" });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("replace_text", {
        root: "/repo",
        query: "foo",
        replacement: "bar",
        regex: false,
        caseSensitive: false,
        wholeWord: false,
        targets: [{ path: "src/a.ts", lines: [1] }, { path: "b.md" }],
        skip: [],
      }),
    );
    await screen.findByText("Replaced 4 matches in 2 files.");
  });

  it("does nothing when the confirmation is declined", async () => {
    ask.mockResolvedValue(false);
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("h");
    fireEvent.change(await screen.findByPlaceholderText("Search in project"), { target: { value: "foo" } });
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "bar" } });
    await screen.findByText("src/a.ts");
    fireEvent.click(await screen.findByRole("button", { name: /^Replace 4$/ }));
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(invoke.mock.calls.some(([c]) => c === "replace_text")).toBe(false);
  });

  it("unticks every line of a file from its header and replaces a single line without asking", async () => {
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("h");
    fireEvent.change(await screen.findByPlaceholderText("Search in project"), { target: { value: "foo" } });
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "bar" } });
    await screen.findByText("src/a.ts");
    fireEvent.click(screen.getByRole("checkbox", { name: "Include src/a.ts" }));
    expect(screen.getByRole("checkbox", { name: "Include line 1" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: /^Replace 1$/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Replace on line 3" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("replace_text", expect.objectContaining({ targets: [{ path: "b.md" }] })),
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it("sends Whole word to search and replace", async () => {
    ask.mockResolvedValue(true);
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("h");
    fireEvent.click(await screen.findByRole("button", { name: "Whole word" }));
    fireEvent.change(screen.getByPlaceholderText("Search in project"), { target: { value: "foo" } });
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "bar" } });
    await screen.findByText("src/a.ts");
    expect(invoke).toHaveBeenCalledWith("search_text", expect.objectContaining({ query: "foo", wholeWord: true }));
    fireEvent.click(await screen.findByRole("button", { name: /^Replace 4$/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("replace_text", expect.objectContaining({ query: "foo", wholeWord: true })));
  });

  it("names the toggles behind a search that finds nothing and turns exactly those off", async () => {
    invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command !== "search_text") throw new Error(`Unexpected command: ${command}`);
      return args.caseSensitive || args.wholeWord || args.regex ? { hits: [], files: 0, capped: false } : answer(null);
    });
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    fireEvent.click(await screen.findByRole("button", { name: "Match case" }));
    fireEvent.click(screen.getByRole("button", { name: "Whole word" }));
    fireEvent.change(screen.getByPlaceholderText("Search in project"), { target: { value: "archive_script" } });
    await screen.findByText("No matches for “archive_script”");
    expect(screen.getByText("0 matches")).toBeTruthy();
    // PRO-401: the same text is there once the toggles are off, so the message names what they hide.
    await waitFor(() => expect(screen.getByText(/^Match case and Whole word are on\./).textContent).toBe("Match case and Whole word are on. The code uses foo; try turning them off."));
    expect(screen.queryByRole("button", { name: /^Search for/ })).toBeNull();
    expect(screen.getByText("Match case and Whole word stay on for the next search")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off Match case and Whole word" }));
    await screen.findByText("src/a.ts");
    expect(invoke).toHaveBeenLastCalledWith("search_text", expect.objectContaining({ query: "archive_script", caseSensitive: false, wholeWord: false, regex: false }));
    expect(screen.getByRole("button", { name: "Match case" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("says the name the code uses when the query is written another way, and searches for it", async () => {
    invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command !== "search_text") throw new Error(`Unexpected command: ${command}`);
      if (args.query === "archiveScript") return { hits: [hit("src/scripts.ts", 4, "run(archiveScript);", [[4, 17]])], files: 1, capped: false };
      // Its words, with or without a separator, in any case: found inside a longer line.
      if (args.regex && args.query === "archive[_\\-. ]?script" && !args.caseSensitive && !args.wholeWord) return { hits: [hit("src/scripts.ts", 4, "run(archiveScript);", [[4, 17]])], files: 1, capped: false };
      return { hits: [], files: 0, capped: false };
    });
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    fireEvent.click(await screen.findByRole("button", { name: "Match case" }));
    fireEvent.change(screen.getByPlaceholderText("Search in project"), { target: { value: "archive_script" } });
    await screen.findByText("No matches for “archive_script”");
    await waitFor(() => expect(screen.getByText(/^Match case is on\./).textContent).toBe("Match case is on. The code uses archiveScript."));
    fireEvent.click(screen.getByRole("button", { name: "Search for archiveScript" }));
    await screen.findByText("src/scripts.ts");
    expect((screen.getByPlaceholderText("Search in project") as HTMLInputElement).value).toBe("archiveScript");
  });

  it("has no Replace control beside the search field, and the replace row closes itself", async () => {
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    await screen.findByPlaceholderText("Search in project");
    expect(screen.queryByLabelText("Show replace")).toBeNull();
    expect(screen.queryByLabelText("Hide replace")).toBeNull();
    openWith("h");
    expect(await screen.findByLabelText("Replace with")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Hide replace"));
    await waitFor(() => expect(screen.queryByLabelText("Replace with")).toBeNull());
  });

  it("offers no toggle hint when nothing is on", async () => {
    invoke.mockResolvedValue({ hits: [], files: 0, capped: false });
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    fireEvent.change(await screen.findByPlaceholderText("Search in project"), { target: { value: "nothing" } });
    await screen.findByText("No matches for “nothing”");
    expect(screen.queryByText(/ (is|are) on\.$/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Turn off/ })).toBeNull();
  });

  it("keeps the toggles for the next time the dialog opens", async () => {
    const first = render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    fireEvent.click(await screen.findByRole("button", { name: "Whole word" }));
    fireEvent.click(screen.getByRole("button", { name: "Regular expression" }));
    first.unmount();
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    openWith("f");
    expect((await screen.findByRole("button", { name: "Whole word" })).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Regular expression" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Match case" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("opens filled in and searching from openProjectSearch", async () => {
    expect(openProjectSearch("nobody")).toBe(false);
    render(<ProjectSearch sessionId="s1" root="/repo" />);
    expect(openProjectSearch("foo")).toBe(true);
    expect(((await screen.findByPlaceholderText("Search in project")) as HTMLInputElement).value).toBe("foo");
    await screen.findByText("src/a.ts");
    expect(invoke).toHaveBeenCalledWith("search_text", expect.objectContaining({ query: "foo" }));
  });
});
