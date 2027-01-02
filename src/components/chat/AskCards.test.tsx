import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AnsweredAskRow, PermissionCard, QuestionCard } from "./AskCards";
import { PlanCard, ReadOnlyPlanCard, planFilename } from "./PlanCard";
import { bindingText } from "@/lib/shortcuts";
import { setPrefs } from "@/lib/prefs";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { PendingAsk } from "@/lib/transcript";
import { ToolCallRow } from "./ToolCallRow";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
/** The card has been on screen long enough for Return to be meant for it. */
const cardHasBeenRead = () => { const now = performance.now(); vi.spyOn(performance, "now").mockReturnValue(now + 1000); };

it("opens a choice's link without selecting an answer and retains keyboard selection", () => {
  const answer = vi.fn();
  const { container } = render(<QuestionCard ask={{ kind: "questions", requestId: "q", toolUseId: "call", seq: 1, questions: [{ question: "Choose a source", multiSelect: false, freeText: false, options: [{ label: "Documentation", description: "Read https://example.com/docs" }] }] }} onAnswer={answer} />);
  fireEvent.click(screen.getByRole("link", { name: "https://example.com/docs" }));
  expect(openUrl).toHaveBeenCalledWith("https://example.com/docs");
  const choice = screen.getByRole("button", { name: "Documentation" });
  expect(choice.getAttribute("aria-pressed")).toBe("false");
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(choice);
  fireEvent.click(screen.getByRole("button", { name: /Answer/ }));
  expect(answer).toHaveBeenCalledWith({ "Choose a source": "Documentation" });
  expect(container.querySelector("button a")).toBeNull();
});

it("follows Settings → Autocorrect in the free-text answer, which goes to the agent like a prompt (#525)", () => {
  act(() => setPrefs({ autocorrect: false }));
  render(<QuestionCard ask={{ kind: "questions", requestId: "q", toolUseId: "call", seq: 1, questions: [{ question: "Which flag?", multiSelect: false, freeText: true, options: [{ label: "--force" }] }] }} onAnswer={vi.fn()} />);
  const answer = screen.getByPlaceholderText("Other (write your answer)");
  expect([answer.getAttribute("spellcheck"), answer.getAttribute("autocorrect"), answer.getAttribute("autocapitalize")]).toEqual(["false", "off", "off"]);

  act(() => setPrefs({ autocorrect: true }));
  expect(["spellcheck", "autocorrect", "autocapitalize"].filter((name) => answer.hasAttribute(name))).toEqual([]);
  act(() => setPrefs({ autocorrect: false }));
});

type Question = NonNullable<Parameters<typeof QuestionCard>[0]["ask"]["questions"]>[number];
const questionsAsk = (questions: Question[]) => ({ kind: "questions" as const, requestId: "q", toolUseId: "call", seq: 1, questions });
const pressed = (name: string) => screen.getAllByRole("button", { name }).map((b) => b.getAttribute("aria-pressed"));

it("marks a single choice whose label holds \", \" as selected, and answers with the whole label (#703)", () => {
  const answer = vi.fn();
  render(<QuestionCard ask={questionsAsk([{ question: "How should we ship?", multiSelect: false, freeText: true, options: [{ label: "Local first, publish later (Recommended)" }, { label: "Publish now" }] }])} onAnswer={answer} />);
  fireEvent.click(screen.getByRole("button", { name: "Local first, publish later (Recommended)" }));
  expect(pressed("Local first, publish later (Recommended)")).toEqual(["true"]);
  expect(pressed("Publish now")).toEqual(["false"]);

  fireEvent.click(screen.getByRole("button", { name: "Publish now" }));
  fireEvent.click(screen.getByRole("button", { name: "Local first, publish later (Recommended)" }));
  expect(pressed("Local first, publish later (Recommended)")).toEqual(["true"]);
  expect(pressed("Publish now")).toEqual(["false"]);
  fireEvent.click(screen.getByRole("button", { name: /Answer/ }));
  expect(answer).toHaveBeenCalledWith({ "How should we ship?": "Local first, publish later (Recommended)" });
});

it("ticks and unticks multi-select choices whose labels hold \", \" without disturbing the others (#703)", () => {
  const answer = vi.fn();
  render(<QuestionCard ask={questionsAsk([{ question: "Which steps?", multiSelect: true, freeText: false, options: [{ label: "Lint, then format" }, { label: "Test" }, { label: "Build, sign, notarise" }, { label: "Publish" }] }])} onAnswer={answer} />);
  for (const name of ["Lint, then format", "Build, sign, notarise", "Test", "Publish"]) fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getByRole("button", { name: "Build, sign, notarise" }));
  expect(["Lint, then format", "Test", "Build, sign, notarise", "Publish"].map((name) => pressed(name)[0])).toEqual(["true", "true", "false", "true"]);

  fireEvent.click(screen.getByRole("button", { name: "Lint, then format" }));
  fireEvent.click(screen.getByRole("button", { name: "Build, sign, notarise" }));
  expect(["Lint, then format", "Test", "Build, sign, notarise", "Publish"].map((name) => pressed(name)[0])).toEqual(["false", "true", "true", "true"]);
  fireEvent.click(screen.getByRole("button", { name: /Answer/ }));
  expect(answer).toHaveBeenCalledWith({ "Which steps?": "Test, Publish, Build, sign, notarise" });
});

it("chooses equal option labels, and questions with equal text, independently across tabs (#703, PRO-221)", () => {
  const answer = vi.fn();
  render(
    <QuestionCard
      ask={questionsAsk([
        { question: "Keep the cache?", header: "Cache A", multiSelect: true, freeText: false, options: [{ label: "Yes", description: "On this machine" }, { label: "Yes", description: "Everywhere" }, { label: "No" }] },
        { question: "Keep the cache?", header: "Cache B", multiSelect: false, freeText: false, options: [{ label: "Maybe" }, { label: "Later" }] },
        { question: "Keep the cache?", header: "Cache C", multiSelect: false, freeText: false, options: [{ label: "Maybe" }, { label: "Later" }] },
      ])}
      onAnswer={answer}
    />,
  );
  // Tab 1: two "Yes" options stay independent
  fireEvent.click(screen.getAllByRole("button", { name: "Yes" })[1]);
  expect(pressed("Yes")).toEqual(["false", "true"]);
  fireEvent.click(screen.getAllByRole("button", { name: "Yes" })[0]);
  expect(pressed("Yes")).toEqual(["true", "true"]);
  fireEvent.click(screen.getAllByRole("button", { name: "Yes" })[1]);
  expect(pressed("Yes")).toEqual(["true", "false"]);

  // Step 2: choose Later via stepper
  expect(screen.getByTestId("question-stepper").textContent).toBe("1/3");
  fireEvent.click(screen.getByTestId("question-next"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("2/3");
  fireEvent.click(screen.getByRole("button", { name: "Later" }));
  expect(pressed("Maybe")).toEqual(["false"]);
  expect(pressed("Later")).toEqual(["true"]);

  // Step 3: choose Maybe without disturbing Step 2
  fireEvent.click(screen.getByTestId("question-next"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("3/3");
  fireEvent.click(screen.getByRole("button", { name: "Maybe" }));
  expect(pressed("Maybe")).toEqual(["true"]);
  expect(pressed("Later")).toEqual(["false"]);

  // Returning to Step 2 preserves its selection
  fireEvent.click(screen.getByTestId("question-prev"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("2/3");
  expect(pressed("Later")).toEqual(["true"]);
});

// #775: in bypass mode a Claude card is Claude Code's own safety check asking. The card says so, and says the agent's description of the command is the agent's.
const safetyReason = "Claude Code's safety check wants approval for this command. Full access doesn't cover commands it can't verify.";
const bypassAsk: PendingAsk = {
  requestId: "r", toolUseId: "", seq: 1, kind: "permission", toolName: "Bash",
  input: { command: 'a=("${(@f)$(printf "x\\ny")}"); echo ${#a}', description: "Clear the composer and type the prompt" },
  description: "Clear the composer and type the prompt", reason: safetyReason,
  options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }],
};

it("offers the exact command's session allowance and sends its option id", () => {
  const answer = vi.fn();
  render(<PermissionCard ask={{ ...bypassAsk, reason: undefined, options: [
    { id: "allow", label: "Allow", kind: "allow_once" },
    { id: "terminalx:allow_session", label: "Allow for this session", kind: "allow_session" },
    { id: "deny", label: "Deny", kind: "deny" },
  ] }} onAnswer={answer} />);
  fireEvent.click(screen.getByRole("button", { name: "Allow for this session" }));
  expect(answer).toHaveBeenCalledWith("terminalx:allow_session");
});

it("says Claude's safety check asked in bypass mode, and labels the agent's description as the agent's (#775)", () => {
  const answer = vi.fn();
  render(<PermissionCard ask={bypassAsk} onAnswer={answer} />);
  expect(screen.getByTestId("permission-reason").textContent).toBe(safetyReason);
  expect(screen.getByTestId("permission-agent-note").textContent).toBe("Agent: Clear the composer and type the prompt");
  expect(screen.getByTestId("permission-reason").textContent).not.toContain("Clear the composer");
  // Still the reader's to answer: Allow is offered and goes to the agent.
  fireEvent.click(screen.getByRole("button", { name: /^Allow/ }));
  expect(answer).toHaveBeenCalledWith("allow");
});

it("gives a card in a mode that asks no safety-check explanation (#775)", () => {
  render(<PermissionCard ask={{ ...bypassAsk, reason: undefined }} onAnswer={vi.fn()} />);
  expect(screen.queryByTestId("permission-reason")).toBeNull();
  expect(screen.queryByText(/safety check/)).toBeNull();
  expect(screen.getByTestId("permission-agent-note").textContent).toBe("Agent: Clear the composer and type the prompt");
});

it("still says why a card is up when its details are not shown, and keeps a description the input does not hold unlabelled (#775)", () => {
  const { rerender } = render(<PermissionCard ask={bypassAsk} onAnswer={vi.fn()} showDetail={false} />);
  expect(screen.getByTestId("permission-reason").textContent).toBe(safetyReason);
  expect(screen.queryByTestId("permission-agent-note")).toBeNull();
  rerender(<PermissionCard ask={{ ...bypassAsk, input: { command: "ls" }, description: "Pattern: src/**", reason: undefined }} onAnswer={vi.fn()} />);
  expect(screen.getByText("Pattern: src/**")).toBeTruthy();
  expect(screen.queryByText(/^Agent:/)).toBeNull();
});

it("says on a tool row which of Claude's checks held the call (#775)", () => {
  const call = { callId: "c", name: "Bash", toolType: "shell", input: { command: "ls" }, seq: 1 };
  const { rerender } = render(<ToolCallRow call={{ ...call, result: { text: "2", isError: false, safetyCheck: "Approved past Claude's dangerous-removal check" } }} />);
  expect(screen.getByTestId("tool-safety-check").textContent).toBe("Approved past Claude's dangerous-removal check");
  rerender(<ToolCallRow call={{ ...call, result: { text: "2", isError: false } }} />);
  expect(screen.queryByTestId("tool-safety-check")).toBeNull();
});

const allowDeny = [{ id: "allow", label: "Allow", kind: "allow_once" as const }, { id: "deny", label: "Deny", kind: "deny" as const }];
const editAsk = (toolName: string, input: unknown): PendingAsk => ({ kind: "permission", requestId: "edit", toolUseId: "", seq: 1, toolName, title: `${toolName} *** Begin Patch`, cwd: "/w/demo", input, options: allowDeny });
const patchOf = (...body: string[]) => ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
const fileSections = () => screen.getAllByTestId("permission-diff-file");
const titleOf = () => screen.getByTestId("permission-title").textContent;
/** Opens every file folded to its header row (all but the first). */
const openAll = () => fileSections().forEach((s) => {
  const header = s.querySelector<HTMLButtonElement>("button[aria-expanded=false]");
  if (header && header.parentElement === s) fireEvent.click(header);
});
const rowsOf = (section: HTMLElement, kind?: string) => [...section.querySelectorAll<HTMLElement>(kind ? `[data-kind="${kind}"]` : "[data-kind]")];

it("shows an apply_patch approval as each file's name, its counts and the changed lines (PRO-156)", () => {
  const command = patchOf(
    "*** Update File: /w/demo/src/slug.js",
    "@@ export function slugify(input) {",
    "-  return input.toLowerCase().replace(/ /g, \"-\");",
    "+  return input",
    "+    .toLowerCase()",
    "+    .replace(/[^a-z0-9]+/g, \"-\");",
    " }",
    "*** Add File: test/slug.test.js",
    "+import { slugify } from \"../src/slug.js\";",
    "+test(\"dashes\", () => {});",
    "*** Delete File: src/legacy.js",
    "*** Update File: src/a.js",
    "*** Move to: src/b.js",
    "@@",
    "-old",
    "+new",
  );
  render(<PermissionCard ask={editAsk("apply_patch", { command })} onAnswer={vi.fn()} />);
  expect(titleOf()).toBe("Edit 4 files?");
  // One line: the label, what is asked and its counts, then the mode and project at its end.
  expect(screen.getByTestId("ask-header").textContent).toBe("ApprovalEdit 4 files?+6 −2");
  // The first file is open; the others are folded to their header, saying how much each holds.
  expect(screen.getAllByTestId("permission-diff-folded").map((f) => f.textContent)).toEqual(["Show 2 lines", "Show 2 lines"]);
  expect(rowsOf(fileSections()[1])).toEqual([]);
  openAll();
  expect(screen.queryByTestId("permission-diff-folded")).toBeNull();
  // The whole patch's counts by the heading, each file's on its own line.
  expect(screen.getAllByTestId("permission-diff-counts").map((c) => c.textContent)).toEqual(["+6 −2", "+3 −1", "+2", "+1 −1"]);
  expect(screen.getAllByTestId("permission-diff-path").map((p) => p.textContent)).toEqual(["src/slug.js", "test/slug.test.js", "src/legacy.js", "src/a.js → src/b.js"]);
  expect(fileSections().map((s) => s.textContent?.match(/new file|deleted|renamed/)?.[0] ?? null)).toEqual([null, "new file", "deleted", "renamed"]);

  const [update, added, deleted, renamed] = fileSections();
  expect(rowsOf(update).map((r) => [r.dataset.kind, r.textContent])).toEqual([
    ["hunk", "@@ export function slugify(input) {"],
    ["del", "−  return input.toLowerCase().replace(/ /g, \"-\");"],
    ["add", "+  return input"],
    ["add", "+    .toLowerCase()"],
    ["add", "+    .replace(/[^a-z0-9]+/g, \"-\");"],
    ["ctx", " }"],
  ]);
  // A new file is numbered from line 1; an edit's request does not say where its lines are, so it has no numbers.
  expect(rowsOf(added, "add").map((r) => r.textContent)).toEqual(["1+import { slugify } from \"../src/slug.js\";", "2+test(\"dashes\", () => {});"]);
  expect(update.querySelector("[data-testid=permission-diff-line-no]")).toBeNull();
  expect(rowsOf(deleted)).toEqual([]);
  expect(rowsOf(renamed).map((r) => r.textContent)).toEqual(["−old", "+new"]);
  // The diff replaces the patch's useless first line.
  expect(screen.queryByTestId("permission-detail")).toBeNull();
  expect(screen.queryByText(/\*\*\* Begin Patch/)).toBeNull();
});

it("names a single-file patch, with no total beside the heading (PRO-156)", () => {
  render(<PermissionCard ask={editAsk("apply_patch", { command: ["apply_patch", patchOf("*** Update File: README.md", "-hello", "+hello raccoon")] })} onAnswer={vi.fn()} />);
  expect(titleOf()).toBe("Edit a file?");
  expect(screen.getAllByTestId("permission-diff-counts").map((c) => c.textContent)).toEqual(["+1 −1"]);
  expect(rowsOf(fileSections()[0]).map((r) => r.textContent)).toEqual(["−hello", "+hello raccoon"]);
});

it("folds a long file behind \"Show all N lines\" and focuses Allow, last in the bar, for Return (PRO-156, PRO-382)", () => {
  const long = Array.from({ length: 40 }, (_, i) => `+line ${i + 1}`);
  const answer = vi.fn();
  render(<PermissionCard ask={editAsk("apply_patch", { command: patchOf("*** Add File: big.txt", ...long, "*** Update File: small.txt", "-a", "+b") })} onAnswer={answer} />);
  const [big, small] = fileSections();
  expect(rowsOf(big)).toHaveLength(12);
  expect(rowsOf(small)).toHaveLength(0);
  fireEvent.click(within(small).getByRole("button", { name: /small\.txt/ }));
  expect(rowsOf(small)).toHaveLength(2);
  const more = screen.getByRole("button", { name: "Show all 40 lines" });
  expect(more.getAttribute("aria-expanded")).toBe("false");

  // Focus lands on the card container rather than the affirmative Allow button (U-04),
  // so an unintended Return/Space never approves an uninspected change.
  const allow = screen.getByRole("button", { name: /^Allow/ });
  expect(document.activeElement).not.toBe(allow);
  expect((document.activeElement as HTMLElement | null)?.hasAttribute("data-ask-card")).toBe(true);
  // The diff scrolls on its own, and can be reached by keyboard on the way back from the buttons.
  const region = screen.getByRole("region", { name: "Proposed changes" });
  expect(region.className).toMatch(/max-h-/);
  expect(region.tabIndex).toBe(0);
  for (const control of [region, more]) expect(control.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.click(more);
  expect(rowsOf(big)).toHaveLength(40);
  expect(rowsOf(big).at(-1)?.textContent).toBe("40+line 40");
  expect(screen.getByRole("button", { name: "Show fewer lines" }).getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Show fewer lines" }));
  expect(rowsOf(big)).toHaveLength(12);
  // Expanding answered nothing; the buttons still do.
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(allow);
  expect(answer).toHaveBeenCalledWith("allow");
});

it("shows a file a few lines past the preview whole, with no fold (PRO-156)", () => {
  render(<PermissionCard ask={editAsk("apply_patch", { command: patchOf("*** Add File: x.txt", ...Array.from({ length: 15 }, (_, i) => `+${i}`)) })} onAnswer={vi.fn()} />);
  expect(rowsOf(fileSections()[0])).toHaveLength(15);
  expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
});

it("quotes a patch it cannot read whole instead of drawing part of it (PRO-156)", () => {
  const command = patchOf("*** Update File: a.ts", "-x", "not a patch line", "+y");
  render(<PermissionCard ask={editAsk("apply_patch", { command })} onAnswer={vi.fn()} />);
  expect(screen.queryByTestId("permission-diff")).toBeNull();
  expect(screen.getByTestId("permission-detail").textContent).toBe(command);
  expect(titleOf()).toBe("Edit files?");
});

it("shows Claude Code's Edit, MultiEdit and Write requests the same way (PRO-156)", () => {
  const { rerender } = render(<PermissionCard ask={editAsk("Edit", { file_path: "/w/demo/src/a.ts", old_string: "const a = 1;\nconst b = 2;", new_string: "const a = 1;\nconst b = 3;" })} onAnswer={vi.fn()} />);
  expect(titleOf()).toBe("Edit a file?");
  expect(screen.getByTestId("permission-diff-path").textContent).toBe("src/a.ts");
  expect(screen.getByTestId("permission-diff-counts").textContent).toBe("+1 −1");
  expect(rowsOf(fileSections()[0]).map((r) => r.textContent)).toEqual([" const a = 1;", "−const b = 2;", "+const b = 3;"]);
  // The path is in the diff's header; it is not quoted twice.
  expect(screen.queryByTestId("permission-detail")).toBeNull();

  rerender(<PermissionCard ask={{ ...editAsk("MultiEdit", { file_path: "/w/demo/src/a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d", replace_all: true }] }), requestId: "multi" }} onAnswer={vi.fn()} />);
  expect(screen.getByTestId("permission-diff-counts").textContent).toBe("+2 −2");
  expect(rowsOf(fileSections()[0]).map((r) => r.textContent)).toEqual(["Edit 1 of 2", "−a", "+b", "Edit 2 of 2 · every match", "−c", "+d"]);

  rerender(<PermissionCard ask={{ ...editAsk("Write", { file_path: "/w/demo/notes.md", content: "# Notes\n\nDone.\n" }), requestId: "write" }} onAnswer={vi.fn()} />);
  expect(titleOf()).toBe("Write a file?");
  expect(fileSections()[0].textContent).toContain("whole file");
  expect(screen.getByTestId("permission-diff-counts").textContent).toBe("+3");
  expect(rowsOf(fileSections()[0], "add").map((r) => r.textContent)).toEqual(["1+# Notes", "2+ ", "3+Done."]);
});

it("says an Edit applies at every match (PRO-156)", () => {
  render(<PermissionCard ask={editAsk("Edit", { file_path: "/w/demo/a.ts", old_string: "foo", new_string: "bar", replace_all: true })} onAnswer={vi.fn()} />);
  expect(screen.getByText("Replaces every match in the file")).toBeTruthy();
});

it("shows no diff to a reader the card's details are hidden from (PRO-156)", () => {
  render(<PermissionCard ask={editAsk("apply_patch", { command: patchOf("*** Update File: secret.env", "-A=1", "+A=2") })} onAnswer={vi.fn()} showDetail={false} />);
  expect(screen.queryByTestId("permission-diff")).toBeNull();
  expect(screen.queryByTestId("permission-detail")).toBeNull();
  expect(screen.queryByText(/A=2/)).toBeNull();
  expect(titleOf()).toBe("Edit files?");
});

const threeWay: PendingAsk = { ...bypassAsk, reason: undefined, cwd: "/repos/tx-review-lab/.raccoon/worktrees/make-slugify", options: [
  { id: "allow", label: "Allow", kind: "allow_once" },
  { id: "terminalx:allow_session", label: "Allow for this session", kind: "allow_session" },
  { id: "deny", label: "Deny", kind: "deny" },
] };
const barLabels = () => [...document.querySelectorAll<HTMLButtonElement>("[data-ask-actions] button")].map((b) => b.textContent);

it("ends the bar on the primary Allow, after Deny and the session allowance, and says the agent waits (PRO-382, PRO-221)", () => {
  render(<PermissionCard ask={threeWay} onAnswer={vi.fn()} takesKeys />);
  expect(barLabels()).toEqual(["Deny⌫", `Allow for this session${bindingText("mod+enter")}`, "Allow⏎"]);
  expect((document.activeElement as HTMLElement | null)?.hasAttribute("data-ask-card")).toBe(true);
  expect(screen.queryByText("The agent waits until you decide.")).toBeNull();
});

it("puts the permission mode and project at the header's end and no session directory under the diff (PRO-382)", () => {
  render(<PermissionCard ask={threeWay} onAnswer={vi.fn()} meta="Ask every time · tx-review-lab" />);
  expect(screen.getByTestId("ask-meta").textContent).toBe("Ask every time · tx-review-lab");
  expect(screen.getByTestId("permission-title").textContent).toBe("Run a command?");
  expect(screen.queryByText(/Session directory/)).toBeNull();
});

it("denies on Escape where the card's view has the keys, and only there (PRO-382)", () => {
  const answer = vi.fn();
  const { rerender } = render(<PermissionCard ask={threeWay} onAnswer={answer} />);
  fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  // No Esc hint where Escape does not answer.
  expect(barLabels()[0]).toBe("Deny");
  rerender(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys />);
  fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
  expect(answer).toHaveBeenCalledWith("deny");
  answer.mockClear();
  // Someone who may not answer: Escape answers nothing.
  rerender(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys blockedReason="Only approvers can answer" />);
  fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
});

/** A composer the person is typing in when a card arrives, outside the card. */
function typingInComposer() {
  const composer = document.createElement("textarea");
  composer.setAttribute("aria-label", "Message");
  document.body.appendChild(composer);
  composer.focus();
  return composer;
}

it("leaves focus in the composer when a permission request arrives while typing", () => {
  const composer = typingInComposer();
  render(<PermissionCard ask={threeWay} onAnswer={vi.fn()} takesKeys />);
  expect(document.activeElement).toBe(composer);
  composer.remove();
});

it("leaves focus in a terminal when a question arrives", () => {
  const terminal = document.createElement("div");
  terminal.className = "xterm";
  const input = document.createElement("textarea");
  terminal.appendChild(input);
  document.body.appendChild(terminal);
  input.focus();
  render(<QuestionCard ask={{ kind: "questions", requestId: "q", toolUseId: "call", seq: 1, questions: [{ question: "Which flag?", multiSelect: false, freeText: false, options: [{ label: "--force" }] }] }} onAnswer={vi.fn()} />);
  expect(document.activeElement).toBe(input);
  terminal.remove();
});

it("focuses the card container (never Allow) when nothing else is being interacted with (PRO-382, U-04)", () => {
  const { container } = render(<PermissionCard ask={threeWay} onAnswer={vi.fn()} takesKeys />);
  expect((document.activeElement as HTMLElement | null)?.hasAttribute("data-ask-card")).toBe(true);
  expect(document.activeElement).not.toBe(container.querySelector("button[data-primary]"));
});

it("leaves focus in browser, file tree, diff, conflict view, dialog, or menu when a permission card arrives (U-04)", () => {
  for (const setup of [
    () => { const el = document.createElement("div"); el.dataset.testid = "browser-surface"; el.tabIndex = 0; return el; },
    () => { const el = document.createElement("div"); el.setAttribute("role", "tree"); el.tabIndex = 0; return el; },
    () => { const el = document.createElement("div"); el.className = "diff-pane"; el.tabIndex = 0; return el; },
    () => { const el = document.createElement("div"); el.dataset.testid = "conflict-view"; el.tabIndex = 0; return el; },
    () => { const el = document.createElement("div"); el.setAttribute("role", "dialog"); el.tabIndex = 0; return el; },
    () => { const el = document.createElement("div"); el.setAttribute("role", "menu"); el.tabIndex = 0; return el; },
  ]) {
    const el = setup();
    document.body.appendChild(el);
    el.focus();
    const { unmount } = render(<PermissionCard ask={threeWay} onAnswer={vi.fn()} takesKeys />);
    expect(document.activeElement).toBe(el);
    unmount();
    el.remove();
  }
});

it("blocks editing and Enter-submitting QuestionCard while busy or blocked, and labels the free-text input (U-28)", () => {
  const answer = vi.fn();
  const ask = questionsAsk([{ question: "Which target?", multiSelect: false, freeText: true, options: [{ label: "Staging" }] }]);
  const { container, rerender } = render(<QuestionCard ask={ask} onAnswer={answer} blockedReason="View only" />);
  const input = screen.getByLabelText("Custom answer for: Which target?") as HTMLInputElement;
  const choice = screen.getByRole("button", { name: "Staging" }) as HTMLButtonElement;
  expect(input.disabled).toBe(true);
  expect(choice.disabled).toBe(true);
  fireEvent.click(choice);
  expect(choice.getAttribute("aria-pressed")).toBe("false");
  fireEvent.submit(container.querySelector("form")!);
  expect(answer).not.toHaveBeenCalled();

  rerender(<QuestionCard ask={ask} onAnswer={answer} busy />);
  expect(input.disabled).toBe(true);
  expect(choice.disabled).toBe(true);
  fireEvent.submit(container.querySelector("form")!);
  expect(answer).not.toHaveBeenCalled();
});

it("answers PermissionCard via Backspace, Cmd+Enter, and Enter, and renders the sub-agent badge (PRO-221)", () => {
  const answer = vi.fn();
  render(
    <PermissionCard
      ask={{ ...threeWay, agentId: "sub-42", agentType: "code-reviewer" }}
      onAnswer={answer}
      takesKeys
    />,
  );
  const badge = screen.getByTestId("permission-subagent-badge");
  expect(badge.textContent).toContain("Subagent");
  expect(badge.textContent).toContain("from code-reviewer");

  // Backspace denies
  fireEvent.keyDown(window, { key: "Backspace" });
  expect(answer).toHaveBeenCalledWith("deny");
  answer.mockClear();
  cardHasBeenRead();

  // Cmd/Ctrl+Enter picks the second option (Allow for this session)
  fireEvent.keyDown(window, { key: "Enter", metaKey: true });
  expect(answer).toHaveBeenCalledWith("terminalx:allow_session");
  answer.mockClear();

  // Enter on focused card container picks primary Allow
  const card = document.querySelector<HTMLElement>("[data-ask-card]")!;
  card.focus();
  fireEvent.keyDown(card, { key: "Enter" });
  expect(answer).toHaveBeenCalledWith("allow");
});

it("does not let the Return that answered one request answer the next one as it appears", () => {
  const answer = vi.fn();
  render(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys />);
  const card = document.querySelector<HTMLElement>("[data-ask-card]")!;
  expect(document.activeElement).toBe(card);
  // The same press still going, or a second one meant for the card before it.
  fireEvent.keyDown(card, { key: "Enter", repeat: true });
  fireEvent.keyDown(card, { key: "Enter" });
  fireEvent.keyDown(window, { key: "Enter", metaKey: true });
  expect(answer).not.toHaveBeenCalled();
  cardHasBeenRead();
  // A key held down never answers, however long the card has been there.
  fireEvent.keyDown(card, { key: "Enter", repeat: true });
  fireEvent.keyDown(window, { key: "Enter", metaKey: true, repeat: true });
  fireEvent.keyDown(window, { key: "Backspace", repeat: true });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.keyDown(card, { key: "Enter" });
  expect(answer).toHaveBeenCalledExactlyOnceWith("allow");
});

it("takes a held Escape for the card and denies nothing with it", () => {
  const answer = vi.fn();
  render(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys />);
  // Taken, so that it does not go on to stop the turn, which would deny the request all the same.
  expect(fireEvent.keyDown(document.activeElement ?? window, { key: "Escape", repeat: true })).toBe(false);
  expect(answer).not.toHaveBeenCalled();
});

it("starts the wait again when the card's view gets the keys, as a tab does that is opened later", () => {
  const answer = vi.fn();
  const { rerender } = render(<PermissionCard ask={threeWay} onAnswer={answer} />);
  cardHasBeenRead();
  rerender(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys />);
  const card = document.querySelector<HTMLElement>("[data-ask-card]")!;
  card.focus();
  fireEvent.keyDown(card, { key: "Enter" });
  expect(answer).not.toHaveBeenCalled();
});

it("does not approve a plan with a Return that is held or that comes as the plan appears", () => {
  const answer = vi.fn();
  render(<PlanCard ask={{ ...threeWay, toolName: "ExitPlanMode", input: { plan: "# Plan\n\n- Step" } }} onAnswer={answer} takesKeys />);
  const card = screen.getByTestId("plan-card");
  fireEvent.keyDown(card, { key: "Enter" });
  fireEvent.keyDown(window, { key: "Enter", metaKey: true, shiftKey: true });
  cardHasBeenRead();
  fireEvent.keyDown(card, { key: "Enter", repeat: true });
  fireEvent.keyDown(window, { key: "Enter", metaKey: true, shiftKey: true, repeat: true });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.keyDown(card, { key: "Enter" });
  expect(answer).toHaveBeenCalledExactlyOnceWith("allow");
});

it("does not run through the questions of a card while Return is held", () => {
  const answer = vi.fn();
  render(<QuestionCard ask={questionsAsk([
    { question: "First?", multiSelect: false, freeText: false, options: [{ label: "A" }] },
    { question: "Second?", multiSelect: false, freeText: false, options: [{ label: "B" }] },
  ])} onAnswer={answer} />);
  fireEvent.keyDown(window, { key: "1" });
  fireEvent.keyDown(window, { key: "Enter" });
  fireEvent.keyDown(window, { key: "Enter", repeat: true });
  expect(answer).not.toHaveBeenCalled();
  expect(screen.getByTestId("question-stepper").textContent).toContain("2/2");
});

it("renders collapsed answered and expired ask rows (PRO-221)", () => {
  const { rerender } = render(
    <AnsweredAskRow item={{ kind: "decision", label: "Allowed for this session", allowed: true, automatic: false, detail: "git status", key: "d1", seq: 1 }} />,
  );
  expect(screen.getByTestId("answered-ask").textContent).toContain("Allowed for this session");
  expect(screen.getByTestId("answered-ask").textContent).toContain("git status");

  rerender(
    <AnsweredAskRow item={{ kind: "decision", label: "Lapsed", allowed: false, automatic: true, detail: "rm -rf build", key: "d2", seq: 2, lapsed: true }} />,
  );
  expect(screen.getByTestId("answered-ask").textContent).toContain("Not answered in time");
});

it("navigates QuestionCard tabs with Left/Right, picks 1–9, focuses Other on 0, masks secrets, cancels on ⇧⌘⌫, and retries send failures (PRO-221)", async () => {
  let failOnce = true;
  const answer = vi.fn(async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("socket closed");
    }
  });
  const cancel = vi.fn();
  render(
    <QuestionCard
      ask={questionsAsk([
        { question: "Which runtime?", header: "Runtime", multiSelect: false, freeText: true, options: [{ label: "Node 24" }, { label: "Bun" }] },
        { question: "Enter your API token", header: "Secret", multiSelect: false, freeText: true, secret: true, options: [{ label: "Use env var" }] },
      ])}
      onAnswer={answer}
      onCancel={cancel}
      takesKeys
    />,
  );

  // Number key 2 selects Bun
  fireEvent.keyDown(window, { key: "2" });
  expect(pressed("Bun")).toEqual(["true"]);

  // Key 0 focuses the Other input
  fireEvent.keyDown(window, { key: "0" });
  const other = screen.getByLabelText("Custom answer for: Which runtime?") as HTMLInputElement;
  expect(document.activeElement).toBe(other);
  other.blur();

  // ArrowRight switches to second question (secret)
  fireEvent.keyDown(window, { key: "ArrowRight" });
  const secretInput = screen.getByLabelText("Custom answer for: Enter your API token") as HTMLInputElement;
  expect(secretInput.type).toBe("password");
  fireEvent.change(secretInput, { target: { value: "tok_secret_123" } });
  fireEvent.click(screen.getByTestId("secret-toggle"));
  expect(secretInput.type).toBe("text");

  // ArrowLeft switches back to first question
  secretInput.blur();
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(screen.getByText("Which runtime?")).toBeTruthy();

  // Step 1 shows Continue; clicking Continue advances to step 2 (Answer), then submitting fails once and retries cleanly
  expect(screen.getByTestId("question-primary-action").textContent).toContain("Continue");
  fireEvent.click(screen.getByTestId("question-primary-action"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("2/2");
  expect(screen.getByTestId("question-primary-action").textContent).toContain("Answer");
  fireEvent.click(screen.getByTestId("question-primary-action"));
  await waitFor(() => expect(screen.getByTestId("question-send-error")).toBeTruthy());
  expect(screen.getByTestId("question-send-error").textContent).toContain("Couldn't send your answers. Try again.");

  fireEvent.click(screen.getByTestId("question-retry"));
  await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
  expect(answer).toHaveBeenLastCalledWith({
    "Which runtime?": "Bun",
    "Enter your API token": "tok_secret_123",
  });
  await waitFor(() => expect(screen.queryByTestId("question-send-error")).toBeNull());

  // The X stops the turn, so it is named Stop like every other control that does.
  expect(screen.getByTestId("question-cancel-agent").getAttribute("aria-label")).toBe("Stop");
  // ⇧⌘⌫ stops the turn
  fireEvent.keyDown(window, { key: "Backspace", metaKey: true, shiftKey: true });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("renders PlanCard with markdown, Copy, mode-switch Approve, ⇧⌘↵ Approve, Hand off, and saves attachment (PRO-221)", async () => {
  const answer = vi.fn();
  const handOff = vi.fn();
  const savePlan = vi.fn(async (name: string) => name);
  const planAsk: PendingAsk = {
    requestId: "plan-1",
    toolUseId: "tu-plan",
    seq: 5,
    kind: "permission",
    toolName: "ExitPlanMode",
    input: { plan: "# Phone approvals\n\n- Add card\n- Add keyboard shortcuts" },
    options: [
      { id: "allow", label: "Allow", kind: "allow_once" },
      { id: "suggest:0", label: "Allow and switch to Accept edits", kind: "switch_mode" },
      { id: "deny", label: "Deny", kind: "deny" },
    ],
  };

  expect(planFilename("# Phone approvals\n\nDetails")).toBe("plan-phone-approvals.md");
  render(<PlanCard ask={planAsk} onAnswer={answer} onHandOff={handOff} onSavePlan={savePlan} takesKeys />);

  expect(screen.getByTestId("plan-card-body").textContent).toContain("Phone approvals");
  await waitFor(() => expect(savePlan).toHaveBeenCalledWith("plan-phone-approvals.md", "# Phone approvals\n\n- Add card\n- Add keyboard shortcuts"));
  expect(screen.getByTestId("plan-saved-label").textContent).toContain("Saved as plan-phone-approvals.md · @-mention it later");

  // Mode-switch button
  fireEvent.click(screen.getByTestId("plan-approve-switch"));
  expect(answer).toHaveBeenCalledWith("suggest:0");
  answer.mockClear();

  // Hand off to a new tab
  fireEvent.click(screen.getByTestId("plan-handoff"));
  expect(handOff).toHaveBeenCalledWith("# Phone approvals\n\n- Add card\n- Add keyboard shortcuts");

  // ⇧⌘↵ approves primary
  cardHasBeenRead();
  fireEvent.keyDown(window, { key: "Enter", metaKey: true, shiftKey: true });
  expect(answer).toHaveBeenCalledWith("allow");
});

it("renders empty-plan state with Ask again and Leave plan mode (PRO-221)", () => {
  const answer = vi.fn();
  const leave = vi.fn();
  const emptyAsk: PendingAsk = {
    requestId: "plan-empty",
    toolUseId: "tu-empty",
    seq: 6,
    kind: "permission",
    toolName: "ExitPlanMode",
    input: { plan: "   " },
    options: [
      { id: "allow", label: "Allow", kind: "allow_once" },
      { id: "deny", label: "Deny", kind: "deny" },
    ],
  };
  render(<PlanCard ask={emptyAsk} onAnswer={answer} onLeavePlanMode={leave} />);
  expect(screen.getByTestId("plan-card-empty").textContent).toContain("The plan came back empty");

  fireEvent.click(screen.getByRole("button", { name: /Ask again/ }));
  expect(answer).toHaveBeenCalledWith("deny", expect.stringContaining("empty"));

  fireEvent.click(screen.getByRole("button", { name: "Leave plan mode" }));
  expect(leave).toHaveBeenCalledTimes(1);
});

it("renders Codex update_plan as a read-only plan card through ToolCallRow (PRO-221)", () => {
  const { rerender } = render(
    <ToolCallRow
      call={{
        callId: "up-1",
        name: "update_plan",
        toolType: "plan",
        input: {
          explanation: "Shipping in two steps",
          plan: [
            { step: "Add plan card", status: "completed" },
            { step: "Wire keyboard shortcuts", status: "in_progress" },
            { step: "Add tests", status: "pending" },
          ],
        },
        seq: 10,
      }}
    />,
  );
  expect(screen.getByTestId("readonly-plan-card").textContent).toContain("Shipping in two steps");
  expect(screen.getByTestId("readonly-plan-progress").textContent).toBe("1 of 3 done");

  rerender(<ReadOnlyPlanCard input={{ plan: "## Direct markdown" }} label="Proposed plan" />);
  expect(screen.getByTestId("readonly-plan-card").textContent).toContain("Direct markdown");
});

// PRO-209: the cloud browser's one card per browser session.
it("asks once for a cloud browser session, and can open the Desktop tab", () => {
  const answer = vi.fn();
  const opened = vi.fn();
  window.addEventListener("terminalx:open-cloud-desktop", opened);
  render(<PermissionCard ask={{ requestId: "b", toolUseId: "", seq: 1, kind: "permission", toolName: "mcp__cloud_browser__open",
    input: { url: "http://localhost:5173/sign-in", plan: "Sign in as the fixture user and check the dashboard.", agent: "Claude Code" },
    options: [{ id: "allow", label: "Allow for this browser session", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }] }} onAnswer={answer} />);
  expect(screen.getByTestId("permission-title").textContent).toBe("Use the browser on the cloud desktop?");
  expect(screen.getByText("Cloud browser")).toBeTruthy();
  expect(screen.getByText("http://localhost:5173/sign-in")).toBeTruthy();
  expect(screen.getByTestId("cloud-browser-ask").textContent).toContain("One approval covers the whole session; a new session asks again.");
  expect(screen.getByTestId("cloud-browser-ask").textContent).toContain("Claude Code and its sub-agents in this tab");
  expect(screen.getByTestId("cloud-browser-ask").textContent).toContain("with any sites signed in there");
  expect(screen.getByTestId("cloud-browser-plan").textContent).toBe("Plan: Sign in as the fixture user and check the dashboard.");
  const labels = screen.getAllByRole("button").map((b) => (b.textContent ?? "").trim());
  expect(labels.map((label) => ["Deny", "Open Desktop tab", "Allow for this browser session"].find((name) => label.startsWith(name)))).toEqual(["Deny", "Open Desktop tab", "Allow for this browser session"]);
  fireEvent.click(screen.getByRole("button", { name: /Open Desktop tab/ }));
  expect(opened).toHaveBeenCalledTimes(1);
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Allow for this browser session/ }));
  expect(answer).toHaveBeenCalledWith("allow");
  window.removeEventListener("terminalx:open-cloud-desktop", opened);
});

it("renders calm 1/4 stepper, Multi-select pill, inline numbered Other row, Continue -> Answer progression, and collapse toggle", () => {
  const answer = vi.fn();
  const cancel = vi.fn();
  render(
    <QuestionCard
      ask={questionsAsk([
        {
          question: "Which tracks next?",
          header: "Tracks",
          multiSelect: true,
          freeText: true,
          options: [{ label: "Track A" }, { label: "Track B" }],
        },
        {
          question: "Verification mode?",
          header: "Verify",
          multiSelect: false,
          freeText: true,
          options: [{ label: "WebKit" }, { label: "Vitest" }],
        },
        {
          question: "Ship light theme too?",
          header: "Theme",
          multiSelect: false,
          freeText: false,
          options: [{ label: "Yes" }, { label: "No" }],
        },
        {
          question: "Final notes?",
          header: "Notes",
          multiSelect: false,
          freeText: true,
          options: [{ label: "None" }],
        },
      ])}
      onAnswer={answer}
      onCancel={cancel}
      takesKeys
    />,
  );

  // Step 1/4: Multi-select pill visible, Prev disabled, Next enabled, Continue button, Other numbered 3
  expect(screen.getByTestId("question-stepper").textContent).toBe("1/4");
  expect((screen.getByTestId("question-prev") as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByTestId("question-next") as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByTestId("question-multi-select").textContent).toBe("Multi-select");
  expect(screen.getByTestId("question-other-number").textContent).toBe("3");
  expect(screen.getByTestId("question-primary-action").textContent).toContain("Continue");

  // Pick Track A & Track B, plus press N+1 ("3") to focus inline Other row
  fireEvent.keyDown(window, { key: "1" });
  fireEvent.keyDown(window, { key: "2" });
  expect(pressed("Track A")).toEqual(["true"]);
  expect(pressed("Track B")).toEqual(["true"]);
  expect(screen.getByTestId("question-step-answered")).toBeTruthy();

  fireEvent.keyDown(window, { key: "3" });
  const other1 = screen.getByLabelText("Custom answer for: Which tracks next?") as HTMLInputElement;
  expect(document.activeElement).toBe(other1);
  other1.blur();

  // Collapse hides the body & ignores option/Enter keys; Expand restores selections
  const collapseBtn = screen.getByTestId("question-collapse");
  expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(collapseBtn);
  expect(collapseBtn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByTestId("question-body")).toBeNull();
  fireEvent.keyDown(window, { key: "Enter" });
  expect(screen.getByTestId("question-stepper").textContent).toBe("1/4");
  fireEvent.click(collapseBtn);
  expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
  expect(pressed("Track A")).toEqual(["true"]);

  // Enter advances 1/4 -> 2/4 without submitting
  fireEvent.keyDown(window, { key: "Enter" });
  expect(answer).not.toHaveBeenCalled();
  expect(screen.getByTestId("question-stepper").textContent).toBe("2/4");
  expect(screen.queryByTestId("question-multi-select")).toBeNull();
  expect(screen.getByTestId("question-header-chip").textContent).toBe("Verify");
  fireEvent.keyDown(window, { key: "1" });

  // Continue button advances 2/4 -> 3/4 -> 4/4
  fireEvent.click(screen.getByTestId("question-primary-action"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("3/4");
  fireEvent.keyDown(window, { key: "1" });
  fireEvent.click(screen.getByTestId("question-primary-action"));
  expect(screen.getByTestId("question-stepper").textContent).toBe("4/4");
  expect((screen.getByTestId("question-next") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByTestId("question-primary-action").textContent).toContain("Answer");

  const notesInput = screen.getByLabelText("Custom answer for: Final notes?") as HTMLInputElement;
  fireEvent.change(notesInput, { target: { value: "Looks great" } });
  fireEvent.click(screen.getByTestId("question-primary-action"));

  expect(answer).toHaveBeenCalledWith({
    "Which tracks next?": "Track A, Track B",
    "Verification mode?": "WebKit",
    "Ship light theme too?": "Yes",
    "Final notes?": "Looks great",
  });

  // Top-right X cancel button invokes onCancel
  fireEvent.click(screen.getByTestId("question-cancel-agent"));
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("does not submit or advance QuestionCard on Enter when typing in an external composer", () => {
  const answer = vi.fn();
  const composer = typingInComposer();
  render(
    <QuestionCard
      ask={questionsAsk([{ question: "Deploy now?", multiSelect: false, freeText: false, options: [{ label: "Yes" }] }])}
      onAnswer={answer}
      takesKeys
    />,
  );
  expect(document.activeElement).toBe(composer);
  fireEvent.keyDown(composer, { key: "Enter" });
  expect(answer).not.toHaveBeenCalled();
  composer.remove();
});

it("keeps Answer and Enter from sending an empty answer, so Skip is the only empty path", () => {
  const answer = vi.fn();
  render(<QuestionCard ask={questionsAsk([{ question: "Ship it?", multiSelect: false, freeText: false, options: [{ label: "Yes" }, { label: "No" }] }])} onAnswer={answer} />);
  const primary = screen.getByTestId("question-primary-action") as HTMLButtonElement;
  expect(primary.textContent).toContain("Answer");
  expect(primary.disabled).toBe(true);
  expect(primary.getAttribute("title")).toBe("Choose an option or Skip");

  fireEvent.keyDown(window, { key: "Enter" });
  fireEvent.click(primary);
  expect(answer).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Yes" }));
  expect(primary.disabled).toBe(false);
  fireEvent.keyDown(window, { key: "Enter" });
  expect(answer).toHaveBeenCalledWith({ "Ship it?": "Yes" });

});

it("still lets Skip send the empty answer set with nothing chosen", () => {
  const answer = vi.fn();
  render(<QuestionCard ask={questionsAsk([{ question: "Ship it?", multiSelect: false, freeText: false, options: [{ label: "Yes" }] }])} onAnswer={answer} />);
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(answer).toHaveBeenCalledWith({});
});

it("says what is allowed beside the command, and names a sub-agent only by a name", () => {
  const more = { networkApprovalContext: { host: "example.com" } };
  const { rerender } = render(<PermissionCard ask={{ ...threeWay, toolName: "Bash", input: { command: "curl example.com", ...more }, more, agentId: "01a2c71a-76db-76c0" }} showDetail={false} onAnswer={vi.fn()} />);
  expect(screen.getByTestId("permission-title").textContent).toBe("Run a command?");
  expect(screen.getByTestId("permission-more").textContent).toContain("example.com");
  expect(screen.getByTestId("permission-subagent-badge").textContent).toBe("Subagent");
  rerender(<PermissionCard ask={{ ...threeWay, toolName: "Bash", input: { command: "ls" } }} showDetail onAnswer={vi.fn()} />);
  expect(screen.queryByTestId("permission-more")).toBeNull();
  expect(screen.queryByTestId("permission-subagent-badge")).toBeNull();
});

// Chips in the chat keep their fill but draw no outline.
const outlineClasses = (el: Element) => [...el.classList].filter((c) => /^(border|ring)(-|$)/.test(c));
it("draws the approval mark, sub-agent badge and cloud browser tag without an outline", () => {
  const { unmount } = render(<PermissionCard ask={{ ...threeWay, agentId: "sub-42", agentType: "code-reviewer" }} onAnswer={vi.fn()} />);
  // Only a mark leads the question; the word is there for a screen reader.
  expect(document.querySelector(".tx-status-pill")).toBeNull();
  expect(within(screen.getByTestId("ask-header")).getByText("Approval").className).toContain("sr-only");
  const badge = screen.getByTestId("permission-subagent-badge");
  expect(outlineClasses(badge)).toEqual([]);
  expect(badge.className).toContain("bg-veil-strong");
  unmount();
  render(<PermissionCard ask={{ requestId: "b", toolUseId: "", seq: 1, kind: "permission", toolName: "mcp__cloud_browser__open",
    input: { url: "http://localhost:5173/", agent: "Claude Code" },
    options: [{ id: "allow", label: "Allow", kind: "allow_once" }] }} onAnswer={vi.fn()} />);
  const tag = screen.getAllByTestId("ask-meta").find((el) => el.textContent?.includes("Cloud browser"))!;
  expect(outlineClasses(tag)).toEqual([]);
  expect(tag.className).toContain("bg-veil-strong");
});

it("protects interactive Cloud Desktop VNC focus and Backspace from incoming PermissionCard (P0-6)", () => {
  const vnc = document.createElement("div");
  vnc.dataset.testid = "vnc-view";
  vnc.dataset.interactive = "true";
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  vnc.appendChild(canvas);
  document.body.appendChild(vnc);
  canvas.focus();

  const answer = vi.fn();
  render(<PermissionCard ask={threeWay} onAnswer={answer} takesKeys />);
  expect(document.activeElement).toBe(canvas);

  fireEvent.keyDown(canvas, { key: "Backspace" });
  expect(answer).not.toHaveBeenCalled();

  vnc.remove();
});

it("approves CloudBrowserCard on Enter, keeps Deny beside aside, opens Desktop side-by-side, and truncates long URLs (P0-6)", () => {
  const answer = vi.fn();
  const details: unknown[] = [];
  const onOpen = (e: Event) => details.push((e as CustomEvent).detail);
  window.addEventListener("terminalx:open-cloud-desktop", onOpen);

  const longUrl = `https://example.com/${"segment-".repeat(30)}login`;
  render(
    <PermissionCard
      ask={{
        requestId: "cb-1",
        toolUseId: "",
        seq: 1,
        kind: "permission",
        toolName: "mcp__cloud_browser__open",
        input: { url: longUrl, agent: "Claude Code" },
        options: [
          { id: "allow", label: "Allow for this browser session", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "deny" },
        ],
      }}
      aside={<button type="button">Stop session</button>}
      onAnswer={answer}
      takesKeys
    />,
  );

  // Both Stop session (aside) and Deny remain present in DOM (never dropped inside RecoveryBanner).
  expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Deny/ })).toBeTruthy();

  // Long URL code pill constrains width so narrow panes never overflow.
  const urlEl = screen.getByText(longUrl);
  expect(urlEl.className).toContain("min-w-0");
  expect(urlEl.className).toContain("max-w-full");

  // Open Desktop tab requests side-by-side layout to preserve card visibility.
  fireEvent.click(screen.getByRole("button", { name: /Open Desktop tab/ }));
  expect(details).toEqual([{ sideBySide: true }]);

  // Pressing Enter on focused card container approves primary option.
  cardHasBeenRead();
  const card = document.querySelector<HTMLElement>("[data-ask-card]")!;
  card.focus();
  fireEvent.keyDown(card, { key: "Enter" });
  expect(answer).toHaveBeenCalledWith("allow");

  window.removeEventListener("terminalx:open-cloud-desktop", onOpen);
});

it("displays an expired-decision warning on PermissionCard without disabling Allow or Deny, and clears once re-sent (S10)", () => {
  const answer = vi.fn();
  const { rerender } = render(
    <PermissionCard
      ask={threeWay}
      onAnswer={answer}
      expiredNote="Your answer didn't reach the workspace"
    />,
  );
  const note = screen.getByTestId("expired-decision-note");
  expect(note.textContent).toContain("Your answer didn't reach the workspace");
  const allow = screen.getByRole("button", { name: /^Allow\s*⏎$/ }) as HTMLButtonElement;
  const deny = screen.getByRole("button", { name: /^Deny/ }) as HTMLButtonElement;
  expect(allow.disabled).toBe(false);
  expect(deny.disabled).toBe(false);
  fireEvent.click(allow);
  expect(answer).toHaveBeenCalledWith("allow");

  rerender(<PermissionCard ask={threeWay} onAnswer={answer} expiredNote={null} />);
  expect(screen.queryByTestId("expired-decision-note")).toBeNull();
});

it("displays an expired-decision warning on QuestionCard without disabling options or Answer, and clears once re-sent (S10)", () => {
  const answer = vi.fn();
  const ask = questionsAsk([{ question: "Ship it?", multiSelect: false, freeText: false, options: [{ label: "Yes" }, { label: "No" }] }]);
  const { rerender } = render(
    <QuestionCard
      ask={ask}
      onAnswer={answer}
      expiredNote="Your answer didn't reach the workspace"
    />,
  );
  const note = screen.getByTestId("expired-decision-note");
  expect(note.textContent).toContain("Your answer didn't reach the workspace");
  const yes = screen.getByRole("button", { name: "Yes" }) as HTMLButtonElement;
  expect(yes.disabled).toBe(false);
  fireEvent.click(yes);
  const submit = screen.getByTestId("question-primary-action") as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  expect(answer).toHaveBeenCalledWith({ "Ship it?": "Yes" });

  rerender(<QuestionCard ask={ask} onAnswer={answer} expiredNote={null} />);
  expect(screen.queryByTestId("expired-decision-note")).toBeNull();
});

it("shows the access Codex asks for, under a question in plain words", () => {
  render(<PermissionCard ask={{ ...bypassAsk, toolName: "request_permissions", title: "Use the network\nWrite to /work/beside", description: undefined, reason: undefined, input: { cwd: "/work/notes", justification: "Write the report beside the project", permissions: {} } }} onAnswer={vi.fn()} />);
  expect(screen.getByTestId("permission-title").textContent).toBe("Give the agent more access?");
  expect(screen.getByTestId("permission-detail").textContent).toBe("Use the network\nWrite to /work/beside");
  expect(screen.getByTestId("permission-agent-note").textContent).toContain("Write the report beside the project");
});
