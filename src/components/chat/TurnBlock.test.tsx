import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`, invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));
const { copyText } = vi.hoisted(() => ({ copyText: vi.fn(async () => {}) }));
vi.mock("@/lib/clipboard", () => ({ copyText }));

import { QueuedCard, SendingMessage, TurnBlock, countConsecutiveInvalidRequestFailures, effectiveTurnDurationMs, hasMarkdownTable, isDuplicateSwitchTurn, splitMarkdownTables, summarizeActivityGroup } from "./TurnBlock";
import { SearchDisclosures } from "./disclosures";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Turn } from "@/lib/transcript";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { setPrefs } from "@/lib/prefs";
import { continuationPrompt, withUserMessage } from "@terminalx/portable/continuation";

/** A tool row's running mark (the turn header's own pinwheel is not one), or a spinner left anywhere. */
const RUNNING_MARK = 'svg.animate-spin, [data-testid="tool-running"]';

afterEach(() => { cleanup(); setPrefs({ secondOpinionButton: false, turnChanges: true }); });

const turn = (images: { url: string; name?: string }[]): Turn =>
  ({ key: "t1", prompt: { text: "what is this?", images, ts: "2026-10-03T00:00:00Z", seq: 1 }, work: [], live: false }) as unknown as Turn;

it("offers a second opinion only for a finished turn with an available action", () => {
  const value = { ...turn([]), completed: { status: "ok", ts: "" } };
  const review = vi.fn();
  const { rerender } = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onSecondOpinion={review} />);
  const button = () => screen.queryByRole("button", { name: "Second opinion" });
  expect(button()).toBeNull();
  act(() => setPrefs({ secondOpinionButton: true }));
  fireEvent.click(screen.getByRole("button", { name: "Second opinion" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(value);
  act(() => setPrefs({ secondOpinionButton: false }));
  expect(button()).toBeNull();
  act(() => setPrefs({ secondOpinionButton: true }));
  rerender(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
  expect(button()).toBeNull();
  rerender(<TurnBlock turn={{ ...value, live: true, completed: undefined }} sessionId="s" stream={[]} working onSecondOpinion={review} />);
  expect(button()).toBeNull();
});

it("shows verified sender attribution on prompts and queued inputs", () => {
  const value = turn([]);
  value.prompt!.author = { userId: "alice", displayName: "Alice" };
  value.work = [{ kind: "queued", key: "q2", seq: 2, text: "Follow up", author: { userId: "bob", displayName: "Bob" } }];
  render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
  expect(screen.getByText("Alice").getAttribute("data-user-id")).toBe("alice");
  expect(screen.getByText("Bob:").getAttribute("data-user-id")).toBe("bob");
});

it("activates bare links in prompts and queued messages without changing their text", async () => {
  setPrefs({ linkBrowser: "system", foldToolCalls: false });
  const value = turn([]);
  value.prompt!.text = "See https://example.com/prompt.";
  value.work = [{ kind: "queued", key: "q2", seq: 2, text: "Then https://example.com/queued" }];
  render(<TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} />);
  const link = screen.getByRole("link", { name: "https://example.com/prompt" });
  fireEvent.click(link);
  expect(openUrl).toHaveBeenCalledWith("https://example.com/prompt");
  expect(screen.getByRole("link", { name: "https://example.com/queued" })).toBeDefined();
  expect(screen.getByText(/See/).textContent).toBe("See https://example.com/prompt.");
});

it("keeps link activation separate from expanding reasoning and tool output", () => {
  setPrefs({ linkBrowser: "system", foldToolCalls: false });
  const value = turn([]);
  value.work = [
    { kind: "reasoning", key: "r2", seq: 2, text: "Inspect https://example.com/thinking\nMore reasoning" },
    { kind: "tool", key: "t3", call: { callId: "fetch", name: "WebFetch", toolType: "web", input: { url: "https://example.com/fetch" }, seq: 3, result: { text: "See https://example.com/output", isError: false } } },
  ];
  const { container } = render(<TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} />);
  fireEvent.click(screen.getByRole("link", { name: "https://example.com/thinking" }));
  expect(screen.queryByText(/More reasoning/)).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "https://example.com/fetch" }));
  expect(screen.queryByRole("link", { name: "https://example.com/output" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Expand reasoning" }));
  expect(screen.getByText(/More reasoning/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: /^Expand page/ }));
  expect(screen.getByRole("link", { name: "https://example.com/output" })).toBeDefined();
  expect(container.querySelector("button a")).toBeNull();
});

it("links a Codex file citation in a failed turn's final text (#776)", async () => {
  const value = turn([]);
  value.finalText = 'Wrote the workbook before the error.\n\n:codex-file-citation{path="/repo/out/report.xlsx" artifact_kind="workbook" purpose="output"}';
  value.completed = { status: "error", ts: "2026-10-03T00:00:01Z" };
  render(<TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} />);
  const link = screen.getByRole("link", { name: "report.xlsx" });
  expect(link.getAttribute("title")).toBe("/repo/out/report.xlsx");
  expect(link.dataset.fileChip).toBe("true");
  expect(link.parentElement?.parentElement?.textContent).toBe("Wrote the workbook before the error.\n\nreport.xlsx");
  fireEvent.click(link);
  expect(invoke).toHaveBeenCalledWith("inspect_local_path", { base: "/repo", path: "/repo/out/report.xlsx" });
});

describe("a prompt's images", () => {
  it("show as thumbnails for a tab that runs on this computer", () => {
    const { container } = render(<TurnBlock turn={turn([{ url: "/Users/me/.terminalx/attachments/s/shot.png", name: "shot.png" }])} sessionId="s" cwd="/repo" stream={[]} working={false} />);
    expect(container.querySelector("img")?.getAttribute("src")).toContain("asset://localhost/");
    expect(screen.queryByTestId("prompt-image-name")).toBeNull();
  });

  it("show by name for a cloud tab, whose file is on the workspace and not here", () => {
    const { container } = render(
      <TurnBlock turn={turn([{ url: "/home/terminalx/.terminalx/attachments/s/shot.png", name: "shot.png" }, { url: "/home/terminalx/.terminalx/attachments/s/1.png" }])} sessionId="s" stream={[]} working={false} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getAllByTestId("prompt-image-name").map((chip) => chip.textContent)).toEqual(["shot.png", "Image"]);
  });
});

describe("a message queued behind the running turn", () => {
  it("offers Send now where the backend can interrupt for it, and nowhere else", () => {
    const queued: Turn = { ...turn([]), live: true, work: [{ kind: "queued", text: "also run this on localhost again", key: "q9", seq: 9 }] };
    const sendNow = vi.fn();
    render(<TooltipProvider><TurnBlock turn={queued} sessionId="s" stream={[]} working onSendQueuedNow={sendNow} /></TooltipProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(sendNow).toHaveBeenCalledWith(9);
    cleanup();
    render(<TurnBlock turn={queued} sessionId="s" stream={[]} working />);
    expect(screen.getByTestId("queued-message").textContent).toContain("also run this on localhost again");
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });

  it("is the reader's message once the agent has taken it, with nothing left to send now", () => {
    const taken: Turn = { ...turn([]), live: true, work: [{ kind: "message", text: "use the staging config", key: "m9", seq: 9, author: { userId: "sam", displayName: "Sam" } }] };
    render(<TooltipProvider><TurnBlock turn={taken} sessionId="s" stream={[]} working onSendQueuedNow={vi.fn()} /></TooltipProvider>);
    expect(screen.getAllByTestId("reader-message").map((bubble) => bubble.textContent)).toEqual([expect.stringContaining("what is this?"), "Sent mid-turnSamuse the staging config"]);
    // PRO-380: taken mid-turn, it says so above the bubble, in the agent's words when the chat knows the agent.
    cleanup();
    render(<TooltipProvider><TurnBlock turn={taken} sessionId="s" stream={[]} working agent={{ id: "codex", name: "Codex" }} /></TooltipProvider>);
    expect(screen.getByTestId("steered-note").textContent).toBe("Sent mid-turn · Codex reads it at its next tool call");
    expect(screen.queryByTestId("queued-message")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });

  it("says a live steered message is waiting for the running tool to finish, then shifts to past tense once replied", () => {
    const runningTool = {
      kind: "tool" as const,
      key: "c1",
      call: { callId: "c1", name: "Bash", toolType: "shell" as const, input: { command: "cargo test" }, seq: 2 },
    };
    const steered = { kind: "message" as const, text: "How is it going?", key: "m9", seq: 9 };
    const waitingTurn: Turn = { ...turn([]), live: true, toolCount: 1, work: [runningTool, steered] };
    render(<TooltipProvider><TurnBlock turn={waitingTurn} sessionId="s" stream={[]} working agent={{ id: "claude", name: "Claude" }} /></TooltipProvider>);
    expect(screen.getByTestId("steered-note").textContent).toBe("Sent mid-turn · Claude reads it after the current tool finishes");

    // Between tools (tool finished, no reply yet): present tense at its next step.
    cleanup();
    const betweenTools: Turn = {
      ...turn([]),
      live: true,
      toolCount: 1,
      work: [
        { ...runningTool, call: { ...runningTool.call, result: { text: "ok", isError: false } } },
        steered,
      ],
    };
    render(<TooltipProvider><TurnBlock turn={betweenTools} sessionId="s" stream={[]} working agent={{ id: "claude", name: "Claude" }} /></TooltipProvider>);
    expect(screen.getByTestId("steered-note").textContent).toBe("Sent mid-turn · Claude reads it at its next step");

    // Once assistant text follows the steered message, it shifts to past tense.
    cleanup();
    const replied: Turn = {
      ...betweenTools,
      work: [...betweenTools.work, { kind: "text", key: "a10", seq: 10, text: "Almost done, tests are passing." }],
    };
    render(<TooltipProvider><TurnBlock turn={replied} sessionId="s" stream={[]} working agent={{ id: "claude", name: "Claude" }} /></TooltipProvider>);
    expect(screen.getByTestId("steered-note").textContent).toBe("Sent mid-turn · Claude read it while it worked");

    // A withdrawn steered message shows its withdrawn notice without claiming it was read mid-turn.
    cleanup();
    const withdrawn: Turn = {
      ...betweenTools,
      work: [{ ...steered, withdrawn: true }],
    };
    render(<TooltipProvider><TurnBlock turn={withdrawn} sessionId="s" stream={[]} working agent={{ id: "claude", name: "Claude" }} /></TooltipProvider>);
    expect(screen.queryByTestId("steered-note")).toBeNull();
  });
});

// #551: folded away with the tool calls, the message looked as if it was never sent.
describe("a finished turn with tool calls folded", () => {
  const finished = (): Turn =>
    ({
      ...turn([]),
      completed: { status: "ok", ts: "2026-10-03T00:01:00Z" },
      toolCount: 2,
      work: [
        { kind: "tool", key: "ca", call: { callId: "a", name: "Bash", toolType: "shell", input: { command: "make build" }, seq: 2, result: { text: "built", isError: false } } },
        { kind: "queued", key: "q3", seq: 3, text: "held for the next turn" },
        { kind: "tool", key: "cb", call: { callId: "b", name: "Read", toolType: "read", input: { file_path: "staging.toml" }, seq: 4, result: { text: "ok", isError: false } } },
        { kind: "message", key: "m5", seq: 5, text: "use the staging config" },
        { kind: "text", key: "a6", seq: 6, text: "Switched to staging." },
      ],
    }) as unknown as Turn;

  it("keeps the reader's words, waiting or taken, in view and in order with the answer", () => {
    for (const foldToolCalls of [true, false]) {
      setPrefs({ foldToolCalls });
      const { container } = render(<TurnBlock turn={finished()} sessionId="s" stream={[]} working={false} />);
      expect(screen.getByText("use the staging config")).toBeDefined();
      expect(screen.getByTestId("queued-message").textContent).toContain("held for the next turn");
      const text = container.textContent ?? "";
      expect(text.indexOf("held for the next turn")).toBeLessThan(text.indexOf("use the staging config"));
      expect(text.indexOf("use the staging config")).toBeLessThan(text.indexOf("Switched to staging."));
      // Folded, the tool calls are behind the summary line and the reader's words are not.
      expect(screen.queryByText("build") === null).toBe(foldToolCalls);
      cleanup();
    }
  });
});

// #775: a finished turn folds the row that says Claude's safety check held a call; its summary line still says so.
describe("a finished turn with a call an agent's safety check held", () => {
  const held = (notes: string[]): Turn =>
    ({
      ...turn([]),
      completed: { status: "ok", ts: "2026-10-03T00:00:00Z" },
      toolCount: notes.length + 1,
      work: [
        { kind: "tool", key: "ca", call: { callId: "a", name: "Read", toolType: "read", input: { file_path: "a.txt" }, seq: 2, result: { text: "ok", isError: false } } },
        ...notes.map((safetyCheck, i) => ({ kind: "tool", key: `cb${i}`, call: { callId: `b${i}`, name: "Bash", toolType: "shell", input: { command: "echo" }, seq: 3 + i, result: { text: "2", isError: false, safetyCheck } } })),
        { kind: "text", key: "a9", seq: 9, text: "Counted." },
      ],
    }) as unknown as Turn;

  it("says on its summary line which check held the call, or how many were held", () => {
    setPrefs({ foldToolCalls: true });
    render(<TurnBlock turn={held(["Approved past Claude's dangerous-removal check"])} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByRole("button", { expanded: false, name: /tool calls?/ }).textContent).toBe("2 tool calls · Approved past Claude's dangerous-removal check");
    cleanup();
    render(<TurnBlock turn={held(["Approved past Claude's dangerous-removal check", "Stopped at Claude's safety check"])} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByRole("button", { expanded: false, name: /tool calls?/ }).textContent).toBe("3 tool calls · 2 held by a safety check");
    cleanup();
    render(<TurnBlock turn={held([])} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByRole("button", { expanded: false, name: /tool calls?/ }).textContent).toBe("1 tool call");
  });
});

describe("a compaction", () => {
  const summary = "This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n1. Primary Request and Intent:\n   Open an issue for the banner.";
  // Compacted while idle: the line is all the turn holds.
  const compacted = (extra: object = {}): Turn =>
    ({ key: "t2", seq: 2, ts: "2026-10-09T09:57:48Z", work: [{ kind: "compaction", preTokens: 219942, postTokens: 13790, key: "k2", seq: 2, ...extra }], toolCount: 0, editedFiles: 0, live: false }) as Turn;

  it("folds its summary under the line, collapsed, and never as a message anybody sent (#524)", () => {
    setPrefs({ foldToolCalls: true });
    const { container } = render(<TurnBlock turn={compacted({ summary })} sessionId="s" stream={[]} working={false} />);
    const line = screen.getByRole("button", { name: /Chat compacted · 220K → 14K tokens/ });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(line.textContent).toContain("Show summary");
    expect(screen.queryByTestId("compaction-summary")).toBeNull();
    expect(container.querySelector(".shadow-card")).toBeNull();

    fireEvent.click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("compaction-summary").textContent).toBe(summary);
    expect(line.textContent).toContain("Hide summary");
    fireEvent.click(line);
    expect(screen.queryByTestId("compaction-summary")).toBeNull();
  });

  it("is a plain line when there is no summary to show", () => {
    render(<TurnBlock turn={compacted()} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText(/Chat compacted · 220K → 14K tokens/)).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("preserves reported zero and small counts and leaves missing counts absent", () => {
    const view = render(<TurnBlock turn={compacted({ preTokens: 17, postTokens: 0 })} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("Chat compacted · 17 → 0 tokens")).toBeDefined();
    view.rerender(<TurnBlock turn={compacted({ preTokens: undefined, postTokens: undefined })} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("Chat compacted")).toBeDefined();
  });

  it("renders stopped and uncertain work without claiming successful compaction", () => {
    const lifecycle = { turnId: "turn", itemId: "item", generation: 1, retrying: false, state: "stopped", stoppedBy: "interrupted" };
    const view = render(<TurnBlock turn={compacted({ preTokens: undefined, postTokens: undefined, lifecycle })} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("Compaction stopped: turn interrupted")).toBeDefined();
    view.rerender(<TurnBlock turn={compacted({ preTokens: undefined, postTokens: undefined, lifecycle: { ...lifecycle, state: "unknown" }, uncertain: true })} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("Compaction status unknown: could not save status")).toBeDefined();
    expect(screen.queryByText(/Chat compacted/)).toBeNull();
  });
});

it("shows the per-turn file-change summary bar by default, expands files on click, and respects turning it off", () => {
  setPrefs({ foldToolCalls: false, turnChanges: true });
  const value = turn([]);
  const edit = (path: string) => ({ kind: "tool", key: path, call: { callId: path, name: "Edit", toolType: "file_edit", input: { file_path: path }, edits: [{ path, kind: "update", oldText: "a", newText: "b\nc" }], result: { text: "" } } });
  value.work = ["/repo/a.css", "/repo/b.html", "/repo/c.ts", "/repo/d.ts"].map(edit) as Turn["work"];
  value.completed = { status: "ok", ts: "2026-10-03T00:00:01Z" };
  const { rerender } = render(<TooltipProvider><TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} /></TooltipProvider>);
  // Default (turnChanges: true): compact summary bar with Review button and no auto-expanded inline DiffBlock.
  const row = screen.getByTestId("turn-changes");
  expect(row.textContent).toContain("4 files changed");
  expect(row.textContent).toContain("+8");
  expect(row.textContent).toContain("−4");
  expect(screen.getByTestId("turn-changes-review")).toBeDefined();
  expect(screen.queryByTestId("diff-block")).toBeNull();

  // Clicking the summary bar expands all changed files inside the card.
  fireEvent.click(screen.getByTestId("turn-changes-toggle"));
  expect(screen.getByTestId("turn-changes-list").textContent).toContain("d.ts");

  // Disabling turnChanges hides the summary bar.
  act(() => setPrefs({ turnChanges: false }));
  rerender(<TooltipProvider><TurnBlock turn={{ ...value }} sessionId="s" cwd="/repo" stream={[]} working={false} /></TooltipProvider>);
  expect(screen.queryByTestId("turn-changes")).toBeNull();
});

it("counts only files inside the session workspace in the file-change bar", () => {
  setPrefs({ foldToolCalls: false, turnChanges: true });
  const value = turn([]);
  const edit = (path: string) => ({ kind: "tool", key: path, call: { callId: path, name: "Edit", toolType: "file_edit", input: { file_path: path }, edits: [{ path, kind: "update", oldText: "a", newText: "b" }], result: { text: "" } } });
  value.work = ["/repo/a.ts", "/elsewhere/notes.md", "/repo-other/b.ts"].map(edit) as Turn["work"];
  value.completed = { status: "ok", ts: "2026-10-03T00:00:01Z" };
  render(<TooltipProvider><TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} /></TooltipProvider>);
  expect(screen.getByTestId("turn-changes").textContent).toContain("1 file changed");
});

// #722: what became of a message on its way to the agent.
describe("a message on its way to the agent", () => {
  it("marks a dropped prompt as never answered and offers to send it again", () => {
    const value = turn([]);
    value.prompt!.replaced = true;
    const onSendAgain = vi.fn();
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onSendAgain={onSendAgain} />);
    expect(screen.getByTestId("prompt-replaced").textContent).toContain("Not answered");
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    expect(onSendAgain).toHaveBeenCalledWith(1);
    cleanup();
    // Where it cannot be sent again (a cloud tab, a viewer), it still says so.
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("prompt-replaced")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  });

  it("shows what the agent received once, with what was sent behind it", () => {
    const value = turn([]);
    value.prompt!.text = "so I want you to and same is happening";
    value.prompt!.sent = "and same is happening";
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.getAllByTestId("reader-message")).toHaveLength(1);
    const changed = screen.getByTestId("prompt-changed");
    expect(changed.textContent).toContain("Changed on the way");
    expect(changed.querySelector("div")?.textContent).toBe("and same is happening");
    expect(screen.queryByTestId("prompt-replaced")).toBeNull();
  });

  it("says why a queued message has not gone in, and offers no Send now meanwhile", () => {
    const value = turn([]);
    value.work = [{ kind: "queued", key: "q2", seq: 2, text: "and then lint", inputOccupied: true }];
    render(<TooltipProvider><TurnBlock turn={value} sessionId="s" stream={[]} working onSendQueuedNow={vi.fn()} /></TooltipProvider>);
    expect(screen.getByTestId("queued-message").textContent).toContain("and then lint");
    expect(screen.getByTestId("input-occupied").textContent).toContain("input box already has text in it");
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });

  it("says the agent is asking a question in its terminal, not that its box has text (PRO-462)", () => {
    const value = turn([]);
    value.prompt!.inputOccupied = true;
    value.prompt!.inputChoice = true;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    const note = screen.getByTestId("input-occupied").textContent;
    expect(note).toContain("asking a question in its terminal");
    expect(note).not.toContain("already has text");
  });
});

describe("a message stopped before it was typed (#722)", () => {
  it("says it was never sent and offers it again, as a prompt or a queued message", () => {
    const value = turn([]);
    value.prompt!.withdrawn = true;
    value.work = [{ kind: "queued", key: "q2", seq: 2, text: "and lint", withdrawn: true }];
    const onSendAgain = vi.fn();
    render(<TooltipProvider><TurnBlock turn={value} sessionId="s" stream={[]} working onSendQueuedNow={vi.fn()} onSendAgain={onSendAgain} /></TooltipProvider>);
    const notes = screen.getAllByTestId("prompt-withdrawn");
    expect(notes).toHaveLength(2);
    expect(notes[0].textContent).toContain("Not sent");
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    const again = screen.getAllByRole("button", { name: "Send again" });
    fireEvent.click(again[0]);
    fireEvent.click(again[1]);
    expect(onSendAgain.mock.calls).toEqual([[1], [2]]);
  });

  it("renders delivery notes outside the prompt scrollbox and notes when a withdrawn prompt is in Queued Messages", () => {
    const value = turn([]);
    value.prompt!.withdrawn = true;
    const onSendAgain = vi.fn();
    render(
      <TooltipProvider>
        <TurnBlock
          turn={value}
          sessionId="s"
          stream={[]}
          working={false}
          onSendAgain={onSendAgain}
          heldReplacedSeqs={new Set([1])}
        />
      </TooltipProvider>,
    );
    const note = screen.getByTestId("prompt-withdrawn");
    expect(note.textContent).toContain("Not sent yet: moved to Queued messages below.");
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(note.closest('[data-chat-scrollbox="prompt"]')).toBeNull();
  });
});

describe("a settled turn's header and footer", () => {
  const worked = (status: "ok" | "aborted" | "failed", tools = true): Turn =>
    ({
      ...turn([]),
      completed: { status, ts: "2026-10-03T00:01:00Z", durationMs: 14_000 },
      toolCount: tools ? 2 : 0,
      work: [
        ...(tools ? [{ kind: "tool", key: "ca", call: { callId: "a", name: "Bash", toolType: "shell", input: { command: "make build" }, seq: 2, result: { text: "built", isError: false } } }] : []),
        { kind: "text", key: "a6", seq: 6, text: "Built it.", messageTs: "2026-10-03T00:01:00Z" },
      ],
    }) as unknown as Turn;

  it("renders a calm collapsible Worked for <duration> row above the reply with trailing chevron and avoids duplicate Worked text in the footer", () => {
    setPrefs({ foldToolCalls: true, secondOpinionButton: true });
    const { container } = render(<TurnBlock turn={{ ...worked("ok"), usage: { inputTokens: 66, cacheReadTokens: 720, cacheWriteTokens: 214, outputTokens: 574 } }} sessionId="s" stream={[]} working={false} onSecondOpinion={vi.fn()} />);
    const header = screen.getByTestId("turn-fold");
    expect(header.textContent).toBe("Worked for 14s1 command");
    expect(header.lastElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    const fullText = container.textContent ?? "";
    expect(fullText.indexOf("Worked for 14s")).toBeLessThan(fullText.indexOf("Built it."));

    // Clicking expands the turn's tool/thinking steps above the final reply.
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("turn-fold-body").textContent).toContain("build");
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");

    const footer = screen.getByTestId("turn-footer");
    // Footer keeps timestamp/Turn details chip without repeating Worked or 14s when the top header is shown.
    expect(footer.textContent).not.toContain("Worked");
    expect(footer.textContent).not.toContain("14s ·");
    expect(footer.textContent).toMatch(/^Oct 3(, 2026)?, \d{1,2}:\d{2}/);
    expect(within(footer).getByRole("button", { name: /^Turn details: Oct 3(, 2026)?, \d{1,2}:\d{2}/ })).toBeDefined();
    // What the turn cost is in its details, not beside every answer.
    expect(footer.textContent).not.toContain("cache hit");
    expect(footer.textContent).not.toContain("tok/s");
    expect(screen.getByRole("button", { name: "Copy answer" }).className).not.toContain("opacity-0");
    expect(screen.getByRole("button", { name: "Second opinion" }).querySelector("svg")).not.toBeNull();
  });

  it("summarizes a reasoning-only folded turn as Thought for Xs", () => {
    setPrefs({ foldToolCalls: true });
    const thoughtTurn: Turn = {
      ...turn([]),
      completed: { status: "ok", ts: "2026-10-03T00:01:00Z", durationMs: 9_000 },
      toolCount: 0,
      editedFiles: 0,
      work: [
        { kind: "reasoning", key: "r1", seq: 2, text: "Check edge cases first.", durationMs: 9_000 },
        { kind: "text", key: "a2", seq: 3, text: "All clear." },
      ],
    } as unknown as Turn;
    render(<TurnBlock turn={thoughtTurn} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").textContent).toBe("Thought for 9s");
  });

  it("says the day in the footer of a turn from before today, as the messages above it do", () => {
    const footerOf = (at: Date) => {
      const ts = at.toISOString();
      const value = { ...turn([]), completed: { status: "ok", ts }, work: [{ kind: "text", key: "w1", text: "Done.", messageTs: ts }] } as unknown as Turn;
      const drawn = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
      const text = screen.getByTestId("turn-footer").textContent;
      drawn.unmount();
      return text;
    };
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    expect(footerOf(yesterday)).toMatch(/^Yesterday, \d{1,2}:\d{2}/);
    expect(footerOf(new Date())).toMatch(/^\d{1,2}:\d{2}/);
  });

  it.each([["aborted", "Stopped after 14s"], ["failed", "Failed after 14s"]] as const)("says once, in the head, that a turn %s, and leaves the time in the footer", (status, words) => {
    setPrefs({ foldToolCalls: true });
    const { container } = render(<TurnBlock turn={worked(status)} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").textContent).toContain(words);
    expect(container.textContent!.split(words)).toHaveLength(2);
    const footer = screen.getByTestId("turn-footer");
    expect(within(footer).getByRole("button", { name: /^Turn details: Oct 3(, 2026)?, \d{1,2}:\d{2}/ })).toBeDefined();
    expect(footer.querySelector("[data-status-pinwheel]")).toBeNull();
  });

  it("still says in the footer that a turn stopped when its head only says how long it thought", () => {
    setPrefs({ foldToolCalls: true });
    const value = { ...turn([]), completed: { status: "aborted", ts: "2026-10-03T00:01:00Z", durationMs: 9_000 }, toolCount: 0, editedFiles: 0, work: [
      { kind: "reasoning", key: "r1", seq: 2, text: "Check edge cases first.", durationMs: 9_000 },
      { kind: "text", key: "a2", seq: 3, text: "Half of it." },
    ] } as unknown as Turn;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").textContent).toBe("Thought for 9s");
    expect(screen.getByTestId("turn-footer").textContent).toContain("Stopped after 9s");
  });

  it("says a /clear that ran cleared the conversation, not how long it worked (#1498)", () => {
    const value = { ...turn([]), completed: { status: "ok", ts: "2026-11-23T11:57:00Z", durationMs: 307 } } as unknown as Turn;
    value.prompt!.text = "/clear";
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    const footer = screen.getByTestId("turn-footer").textContent ?? "";
    expect(footer).toMatch(/^Conversation cleared · [A-Z][a-z]{2} \d{1,2}(, \d{4})?, \d{1,2}:\d{2}/);
    expect(footer).not.toMatch(/Stopped|Worked|0s/);
  });

  it("shows the collapsible Worked for <duration> row above a completed reply with duration metadata and keeps footer duration when folding is off", () => {
    setPrefs({ foldToolCalls: true });
    const { container } = render(<TurnBlock turn={worked("ok", false)} sessionId="s" stream={[]} working={false} />);
    const header = screen.getByTestId("turn-fold");
    expect(header.textContent).toBe("Worked for 14s");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    const text = container.textContent ?? "";
    expect(text.indexOf("Worked for 14s")).toBeLessThan(text.indexOf("Built it."));
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("turn-fold-body")).toBeDefined();
    expect(screen.getByTestId("turn-footer").textContent).not.toContain("Worked");
    cleanup();

    // When foldToolCalls is off (Verbose mode), no top Worked header is rendered and duration stays in the footer.
    setPrefs({ foldToolCalls: false });
    render(<TurnBlock turn={worked("ok", false)} sessionId="s" stream={[]} working={false} />);
    expect(screen.queryByTestId("turn-fold")).toBeNull();
    expect(screen.getByTestId("turn-footer").textContent).toContain("14s · ");
  });

  it("derives Worked for <duration> from start and completion timestamps when durationMs is omitted", () => {
    setPrefs({ foldToolCalls: true });
    const persistedTurn: Turn = {
      key: "t-persisted",
      seq: 1,
      ts: "2026-10-03T15:30:00Z",
      prompt: { text: "Fix all six issues", images: [], ts: "2026-10-03T15:30:00Z", seq: 1 },
      completed: { status: "ok", ts: "2026-10-03T15:58:00Z" },
      toolCount: 0,
      editedFiles: 0,
      work: [{ kind: "text", key: "a1", seq: 2, text: "Pushed the combined fixes.", messageTs: "2026-10-03T15:58:00Z" }],
      live: false,
    } as unknown as Turn;

    expect(effectiveTurnDurationMs(persistedTurn)).toBe(28 * 60_000);
    const { container } = render(<TurnBlock turn={persistedTurn} sessionId="s" stream={[]} working={false} />);
    const header = screen.getByTestId("turn-fold");
    expect(header.textContent).toBe("Worked for 28m");
    const text = container.textContent ?? "";
    expect(text.indexOf("Worked for 28m")).toBeLessThan(text.indexOf("Pushed the combined fixes."));
    expect(screen.getByTestId("turn-footer").textContent).not.toContain("Worked");

    // Ignores sub-second (<1s) and implausible (>=24h) timestamp spans.
    expect(
      effectiveTurnDurationMs({
        ...persistedTurn,
        completed: { status: "ok", ts: "2026-10-03T15:30:00.500Z" },
      } as unknown as Turn),
    ).toBeNull();
    expect(
      effectiveTurnDurationMs({
        ...persistedTurn,
        completed: { status: "ok", ts: "2026-10-05T15:30:00Z" },
      } as unknown as Turn),
    ).toBeNull();
  });

  it("times a failed or stopped turn without a duration to its last activity, not to when its end was noticed", () => {
    const failed = (work: unknown[], status = "error") =>
      ({
        key: "t-failed",
        seq: 1,
        ts: "2026-10-06T17:24:00Z",
        prompt: { text: "Summarize the project", images: [], ts: "2026-10-06T17:24:00Z", seq: 1 },
        // Noticed the next day, when the runtime restarted.
        completed: { status, ts: "2026-10-07T13:25:00Z" },
        toolCount: 0,
        editedFiles: 0,
        work,
        live: false,
      }) as unknown as Turn;

    // Nothing was ever done: no duration at all, so no "Failed after 20h 0m".
    expect(effectiveTurnDurationMs(failed([]))).toBeNull();
    render(<TurnBlock turn={failed([])} sessionId="s" stream={[]} working={false} />);
    expect(document.body.textContent).not.toContain("20h");

    // Work stamped 3 minutes in: the turn ran 3 minutes.
    const worked = [
      { kind: "tool", key: "w1", call: { id: "c1", name: "Read", input: {}, startedTs: "2026-10-06T17:25:00Z", endedTs: "2026-10-06T17:26:00Z" } },
      { kind: "text", key: "w2", seq: 3, text: "Reading the files.", messageTs: "2026-10-06T17:27:00Z" },
    ];
    expect(effectiveTurnDurationMs(failed(worked))).toBe(3 * 60_000);
    expect(effectiveTurnDurationMs(failed(worked, "aborted"))).toBe(3 * 60_000);
    // A turn that ended well still runs to its end stamp.
    expect(effectiveTurnDurationMs(failed(worked, "ok"))).toBe(20 * 3_600_000 + 60_000);
  });

  it("says the time in the reader's bubble, also in one sent while the agent worked, and nowhere twice", () => {
    const value = turn([]);
    value.prompt!.messageTs = "2026-10-03T00:00:00Z";
    value.work = [{ kind: "message", key: "m2", seq: 2, text: "One more thing", messageTs: "2026-10-03T00:04:00Z" }];
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onEditPrompt={() => {}} />);
    const times = screen.getAllByTestId("reader-message").map((message) => [...message.querySelectorAll(".prompt-bubble time")].map((time) => time.getAttribute("dateTime")));
    expect(times).toEqual([["2026-10-03T00:00:00.000Z"], ["2026-10-03T00:04:00.000Z"]]);
    expect(document.querySelectorAll("time")).toHaveLength(2);
  });

  describe("the time of what the agent says", () => {
    const text = (key: string, at: string) => ({ kind: "text", key, seq: Number(key.slice(1)), text: `Said ${key}.`, messageTs: `2026-10-03T${at}Z` });
    const working = (work: unknown[]) => ({ ...turn([]), live: true, work }) as unknown as Turn;
    const shown = () => [...screen.getByTestId("turn-reply-content").querySelectorAll('[data-testid="message-time"]')].map((time) => time.getAttribute("dateTime")!.slice(11, 19));

    it("stands under each message while the turn runs", () => {
      render(<TurnBlock turn={working([text("a2", "00:01:00"), text("a3", "00:05:00")])} sessionId="s" stream={[]} working />);
      expect(shown()).toEqual(["00:01:00", "00:05:00"]);
    });

    it("is said once for messages of the same minute, and again after the reader's own message", () => {
      const reader = { kind: "message", key: "m4", seq: 4, text: "Go on", messageTs: "" };
      render(<TurnBlock turn={working([text("a2", "00:01:05"), text("a3", "00:01:50"), reader, text("a5", "00:01:55")])} sessionId="s" stream={[]} working />);
      expect(shown()).toEqual(["00:01:50", "00:01:55"]);
    });

    it("is the footer's for the answer of a turn that ended well, and the message's own when the turn was stopped", () => {
      const ended = (status: string) => ({ ...working([text("a2", "00:01:00"), text("a3", "00:05:00")]), live: false, completed: { status, ts: "2026-10-03T00:09:00Z", seq: 9 } }) as unknown as Turn;
      const { rerender } = render(<TurnBlock turn={ended("ok")} sessionId="s" stream={[]} working={false} />);
      expect(shown()).toEqual(["00:01:00"]);
      expect(screen.getByTestId("turn-footer").textContent).toMatch(/\d{1,2}:\d{2}/);
      rerender(<TurnBlock turn={ended("aborted")} sessionId="s" stream={[]} working={false} />);
      expect(shown()).toEqual(["00:01:00", "00:05:00"]);
    });

    it("is said once when the turn was stopped in the minute of its last words", () => {
      const stopped = (at: string) => ({ ...working([text("a2", "00:01:00"), text("a3", "00:05:10")]), live: false, completed: { status: "aborted", ts: at, seq: 9 } }) as unknown as Turn;
      const { rerender } = render(<TurnBlock turn={stopped("2026-10-03T00:05:40Z")} sessionId="s" stream={[]} working={false} />);
      expect(shown()).toEqual(["00:01:00"]);
      expect(screen.getByTestId("turn-footer").textContent).toMatch(/\d{1,2}:\d{2}/);
      rerender(<TurnBlock turn={stopped("2026-10-03T00:06:00Z")} sessionId="s" stream={[]} working={false} />);
      expect(shown()).toEqual(["00:01:00", "00:05:10"]);
    });
  });
});

// PRO-378: opened, a fold reads in the order the agent wrote it; a failed turn says why once, with Retry.
describe("a turn's order and its failure", () => {
  const ordered = (): Turn =>
    ({
      ...turn([]),
      completed: { status: "ok", ts: "2026-10-03T00:01:00Z" },
      toolCount: 2,
      work: [
        { kind: "text", key: "a2", seq: 2, text: "I'll read the card list first." },
        { kind: "tool", key: "ca", call: { callId: "a", name: "Read", toolType: "file_read", input: { file_path: "cards.ts" }, seq: 3, result: { text: "     1→one\n     2→two", isError: false } } },
        { kind: "reasoning", key: "r4", seq: 4, text: "Key them by id.", durationMs: 9000 },
        { kind: "tool", key: "cb", call: { callId: "b", name: "Bash", toolType: "shell", input: { command: "bun test" }, seq: 5, result: { text: "14 pass", isError: false } } },
        { kind: "text", key: "a6", seq: 6, text: "Done, all pass." },
      ],
    }) as unknown as Turn;

  it("keeps normal agent messages outside the opened fold while listing steps in order inside it", () => {
    setPrefs({ foldToolCalls: true });
    const { container } = render(<TurnBlock turn={ordered()} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("I'll read the card list first.")).toBeDefined();
    expect(screen.getByText("Done, all pass.")).toBeDefined();
    fireEvent.click(screen.getByTestId("turn-fold"));
    const body = screen.getByTestId("turn-fold-body");
    const groupToggle = within(body).getByTestId("activity-group-toggle");
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(groupToggle);
    const inside = body.textContent ?? "";
    expect(inside).not.toContain("I'll read the card list first.");
    expect(inside).not.toContain("Done, all pass.");
    expect(inside.indexOf("Read")).toBeLessThan(inside.indexOf("Thought for 9s"));
    expect(inside.indexOf("Thought for 9s")).toBeLessThan(inside.indexOf("Ran"));
    expect(inside).toContain("tests");
    const all = container.textContent ?? "";
    expect(all.indexOf("I'll read the card list first.")).toBeLessThan(all.indexOf("tests"));
    expect(all.indexOf("tests")).toBeLessThan(all.indexOf("Done, all pass."));
  });

  it("keeps normal agent progress messages outside the Working container when expanded mid-turn", () => {
    setPrefs({ foldToolCalls: true });
    const liveWithProgress: Turn = {
      ...turn([]),
      live: true,
      toolCount: 2,
      work: [
        { kind: "tool", key: "c1", call: { callId: "c1", name: "Bash", toolType: "shell", input: { command: "pnpm lint" }, seq: 2, result: { text: "ok", isError: false, exitCode: 0 } } },
        { kind: "text", key: "t1", seq: 3, text: "Implemented fixes for all 10 findings. Running tests now." },
        { kind: "tool", key: "c2", call: { callId: "c2", name: "Bash", toolType: "shell", input: { command: "cargo test", description: "integrated Rust test suite" }, seq: 4 } },
      ],
    } as unknown as Turn;

    const { container } = render(
      <TurnBlock turn={liveWithProgress} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now() - 8_000} />,
    );

    // Collapsed: normal progress message renders outside below Working.
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Implemented fixes for all 10 findings. Running tests now.")).toBeDefined();

    // Expanded: only tools appear inside turn-fold-body; the normal message stays outside below it.
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    const body = screen.getByTestId("turn-fold-body");
    expect(body.textContent).not.toContain("Implemented fixes for all 10 findings.");
    const groupToggle = within(body).getByTestId("activity-group-toggle");
    fireEvent.click(groupToggle);
    expect(body.textContent).toContain("integrated Rust test suite");
    expect(screen.getByText("Implemented fixes for all 10 findings. Running tests now.")).toBeDefined();
    const all = container.textContent ?? "";
    expect(all.indexOf("integrated Rust test suite")).toBeLessThan(all.indexOf("Implemented fixes for all 10 findings."));
  });

  it("puts the way to sign in on a signed-out turn's card, before Retry", () => {
    const SIGNED_OUT = "The agent is signed out, or its sign-in expired. Sign in again, then retry.";
    const signedOut = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "error", ts: "2026-10-03T00:01:00Z", durationMs: 1400 }, finalText: SIGNED_OUT, detail: "Not logged in · Please run /login", work: [] } as unknown as Turn;
    const onSignIn = vi.fn();
    const { rerender } = render(<TurnBlock turn={signedOut} sessionId="s" stream={[]} working={false} onRetry={vi.fn()} signIn={{ label: "Sign in again", onSignIn }} />);
    const card = screen.getByTestId("turn-failure");
    const buttons = within(card).getAllByRole("button").map((button) => button.textContent?.trim());
    expect(buttons[0]).toBe("Sign in again");
    expect(buttons).toContain("Retry");
    fireEvent.click(within(card).getByRole("button", { name: "Sign in again" }));
    expect(onSignIn).toHaveBeenCalledTimes(1);

    // Someone who may not sign the organization's login in again is told who can, with no button that cannot work.
    rerender(<TurnBlock turn={signedOut} sessionId="s" stream={[]} working={false} onRetry={vi.fn()} signIn={{ label: "Sign in again", note: "Ask an owner or admin to sign Claude in again, then retry." }} />);
    expect(within(screen.getByTestId("turn-failure")).queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(screen.getByTestId("turn-failure").textContent).toContain("Ask an owner or admin to sign Claude in again, then retry.");

    // Any other failure is left as it was.
    const overloaded = { ...signedOut, finalText: "Anthropic error: overloaded (529)", detail: undefined } as unknown as Turn;
    rerender(<TurnBlock turn={overloaded} sessionId="s" stream={[]} working={false} onRetry={vi.fn()} signIn={{ label: "Sign in again", onSignIn }} />);
    expect(within(screen.getByTestId("turn-failure")).queryByRole("button", { name: "Sign in again" })).toBeNull();
  });

  it("shows one error card with its time, Retry and Retry in a new chat", () => {
    const onRetry = vi.fn();
    const onRetryInNewChat = vi.fn();
    const value = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "error", ts: "2026-10-03T00:01:00Z", durationMs: 9000 }, finalText: "Anthropic error: overloaded (529)", work: [{ kind: "error", key: "e8", seq: 8, text: "Anthropic error: overloaded (529)" }] } as unknown as Turn;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onRetry={onRetry} onRetryInNewChat={onRetryInNewChat} />);
    expect(screen.getAllByText("Anthropic error: overloaded (529)")).toHaveLength(1);
    const card = screen.getByTestId("turn-failure");
    expect(card.querySelector("time")?.getAttribute("dateTime")).toBe("2026-10-03T00:01:00.000Z");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry in a new chat" }));
    expect(onRetryInNewChat).toHaveBeenCalledWith(value);
  });

  it("shows Retry in a new chat off, with why, where the session cannot open one (#1289)", () => {
    const value = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "error", ts: "2026-10-03T00:01:00Z" }, finalText: "overloaded", work: [{ kind: "error", key: "e8", seq: 8, text: "overloaded" }] } as unknown as Turn;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onRetry={vi.fn()} retryInNewChatUnavailable="not from here" />);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
    const off = screen.getByRole("button", { name: /^Retry in a new chat/ }) as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(screen.getByTestId("retry-in-new-chat-unavailable").getAttribute("title")).toBe("not from here");
  });

  it("shows a stopped turn's final reply as an answer, not as an error card", () => {
    const value = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "aborted", ts: "2026-10-03T00:01:00Z", durationMs: 4000 }, work: [{ kind: "text", key: "f9", seq: 9, text: "Found **two** causes so far." }] } as unknown as Turn;
    const { container } = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.queryByTestId("turn-failure")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.textContent).toContain("Found two causes so far.");
    expect(container.textContent).not.toContain("**two**");
    expect(screen.getByTestId("turn-footer").textContent).toContain("Stopped after 4s");
  });

  it("does not turn a stopped turn's leftover words into an error card", () => {
    const value = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "aborted", ts: "2026-10-03T00:01:00Z" }, finalText: "Partial **answer**", work: [] } as unknown as Turn;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.queryByTestId("turn-failure")).toBeNull();
    cleanup();
    render(<TurnBlock turn={{ ...value, completed: { ...value.completed!, status: "error" } }} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-failure").getAttribute("role")).toBe("alert");
  });

  it("keeps an earlier error that said something else as its own row", () => {
    const value = { ...turn([]), toolCount: 0, editedFiles: 0, completed: { seq: 9, status: "error", ts: "2026-10-03T00:01:00Z" }, finalText: "Gave up", work: [{ kind: "error", key: "e8", seq: 8, text: "Hook failed" }] } as unknown as Turn;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByText("Hook failed")).toBeDefined();
    expect(screen.getByTestId("turn-failure").textContent).toContain("Gave up");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("renders a calm shimmering Working line with live elapsed timer and no spinner when a turn has just started", () => {
    render(<TurnBlock turn={{ ...turn([]), live: true } as Turn} sessionId="s" stream={[]} working workingSince={Date.now() - 18_000} />);
    const line = screen.getByTestId("working-line");
    expect(line.textContent).toBe("Working 18s");
    expect(line.querySelector(".text-shimmer")?.textContent).toBe("Working");
    expect(line.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
  });

  it("folds active and completed live tool spam under one calm collapsible Working row in Default mode", () => {
    setPrefs({ foldToolCalls: true });
    const liveTurn: Turn = {
      ...turn([]),
      live: true,
      toolCount: 3,
      work: [
        { kind: "text", key: "intro", seq: 2, text: "Inspecting the workspace first." },
        {
          kind: "tool",
          key: "ts",
          call: {
            callId: "ts-1",
            name: "ToolSearch",
            toolType: "other",
            seq: 3,
            input: { query: "select:mcp__terminalx__manage_swarm,mcp__terminalx__post_message" },
            result: { text: "ok", isError: false },
          },
        },
        {
          kind: "tool",
          key: "sh",
          call: {
            callId: "sh-1",
            name: "Bash",
            toolType: "shell",
            seq: 4,
            input: { command: "cd /Users/developer/code/project && ls -la" },
          },
        },
        {
          kind: "tool",
          key: "sw",
          call: {
            callId: "sw-1",
            name: "mcp__terminalx__manage_swarm",
            toolType: "other",
            seq: 5,
            input: { action: "add", name: "worker-1" },
          },
        },
      ],
    } as unknown as Turn;

    render(
      <TurnBlock
        turn={liveTurn}
        sessionId="s"
        stream={[]}
        working
        workingSince={Date.now() - 13_000}
        streamingTool={{
          kind: "tool_use",
          ref: { messageId: "m1", index: 0 },
          text: "",
          toolName: "ToolSearch",
          partialJson: '{"query":"select:mcp__terminalx__manage_swarm"}',
          done: false,
        }}
      />,
    );

    // Intro prose stays visible above the single collapsible live step row; raw tool spam is folded away.
    expect(screen.getByText("Inspecting the workspace first.")).toBeDefined();
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toBe("Working 13s");
    expect(fold.querySelectorAll("svg.animate-spin")).toHaveLength(0);
    expect(fold.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
    expect(screen.queryByTestId("working-line")).toBeNull();
    // The fold button is no live region, so a screen reader still gets a status while the turn runs.
    const live = screen.getByRole("status");
    expect(live.getAttribute("data-testid")).toBe("working-live-status");
    expect(live.textContent).toBe("Working");
    expect(screen.queryByTestId("tool-search-card")).toBeNull();
    expect(screen.queryByTestId("swarm-manage-tool-card")).toBeNull();
    expect(screen.queryByTestId("streaming-tool")).toBeNull();

    // Expanding Level 1 reveals collapsed Level 2 activity group; clicking Level 2 reveals humanized Level 3 tool rows cleanly.
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    const body = screen.getByTestId("turn-fold-body");
    const groupToggle = within(body).getByTestId("activity-group-toggle");
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(body).queryByTestId("activity-group-body")).toBeNull();
    fireEvent.click(groupToggle);
    expect(groupToggle.getAttribute("aria-expanded")).toBe("true");
    expect(body.textContent).toContain("Loaded team tools");
    expect(body.textContent).toContain("list directory");
    expect(body.textContent).not.toContain("/Users/developer/code/project");
    expect(body.textContent).not.toContain("ls -la");
    expect(body.textContent).toContain("Starting an agent");
    expect(body.textContent).toContain("Loading team tools");
  });
});

const openMenu = (element: HTMLElement) => fireEvent.pointerDown(element, { button: 0, ctrlKey: false, pointerType: "mouse" });

it("resets only a completed successful turn using its completion sequence, from the turn's menu", () => {
  const onReset = vi.fn();
  const value = turn([]);
  value.completed = { seq: 19, status: "ok", ts: "2026-11-07T00:00:00Z" };
  const view = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onReset={onReset} />);
  expect(screen.queryByRole("button", { name: "Reset to here" })).toBeNull();
  openMenu(screen.getByRole("button", { name: "Turn actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Reset chat to here…/ }));
  expect(onReset).toHaveBeenCalledWith(19);
  view.rerender(<TurnBlock turn={{ ...value, completed: { ...value.completed, status: "aborted" } }} sessionId="s" stream={[]} working={false} onReset={onReset} />);
  expect(screen.queryByRole("button", { name: "Turn actions" })).toBeNull();
});

describe("the turn's menu (PRO-379)", () => {
  const answered = (): Turn => ({
    ...turn([]),
    completed: { seq: 9, status: "ok", ts: "2026-11-07T00:00:00Z" },
    work: [{ kind: "text", key: "a5", seq: 5, text: "**Done.**", messageTs: "2026-11-07T00:00:00Z" }],
  }) as unknown as Turn;

  it.each([false, true])("forks, copies, saves and asks the other agent with the footer button set to %s", (secondOpinionButton) => {
    setPrefs({ secondOpinionButton });
    const onFork = vi.fn();
    const onSaveSnippet = vi.fn();
    const onSecondOpinion = vi.fn();
    render(<TurnBlock turn={answered()} sessionId="s" stream={[]} working={false} onFork={onFork} onSaveSnippet={onSaveSnippet} onSecondOpinion={onSecondOpinion} secondOpinionAgent="Codex" />);
    const pick = (name: RegExp) => { openMenu(screen.getByRole("button", { name: "Turn actions" })); fireEvent.click(screen.getByRole("menuitem", { name })); };
    pick(/^Fork to new tab/);
    expect(onFork).toHaveBeenLastCalledWith(9, "tab");
    pick(/^Fork to new session/);
    expect(onFork).toHaveBeenLastCalledWith(9, "session");
    pick(/^Save the prompt as a snippet/);
    expect(onSaveSnippet).toHaveBeenCalledWith("what is this?");
    openMenu(screen.getByRole("button", { name: "Turn actions" }));
    expect(screen.getByRole("menuitem", { name: /^Second opinion from Codex/ }).textContent).toContain("Opens a Codex tab with this turn's diff");
    fireEvent.click(screen.getByRole("menuitem", { name: /^Copy answer as Markdown/ }));
    expect(copyText).toHaveBeenCalledWith("**Done.**");
    pick(/^Second opinion from Codex/);
    expect(onSecondOpinion).toHaveBeenCalledOnce();
  });

  it("shows what a session cannot take here off, with why, where it would be (#1289)", () => {
    setPrefs({ secondOpinionButton: true });
    render(<TurnBlock turn={answered()} sessionId="s" stream={[]} working={false} forkUnavailable="no fork here" resetUnavailable="no reset here" secondOpinionUnavailable="no second opinion here" />);
    openMenu(screen.getByRole("button", { name: "Turn actions" }));
    for (const [name, reason] of [[/^Fork/, "no fork here"], [/^Reset chat to here/, "no reset here"], [/^Second opinion/, "no second opinion here"]] as const) {
      const item = screen.getByRole("menuitem", { name });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(item.textContent).toContain(reason);
    }
    // No footer button for an action that cannot be taken: only the menu says why.
    expect(screen.queryByRole("button", { name: /^Second opinion/ })).toBeNull();
  });

  it("a given handler wins over a reason", () => {
    const onFork = vi.fn();
    render(<TurnBlock turn={answered()} sessionId="s" stream={[]} working={false} onFork={onFork} forkUnavailable="no fork here" />);
    openMenu(screen.getByRole("button", { name: "Turn actions" }));
    expect(screen.getByRole("menuitem", { name: /^Fork to new tab/ }).getAttribute("aria-disabled")).toBeNull();
    expect(screen.queryByText("no fork here")).toBeNull();
  });

  it("offers nothing for a turn that did not finish well but its second opinion", () => {
    render(<TurnBlock turn={{ ...answered(), completed: { status: "aborted", ts: "2026-11-07T00:00:00Z" } } as Turn} sessionId="s" stream={[]} working={false} onFork={vi.fn()} onReset={vi.fn()} />);
    openMenu(screen.getByRole("button", { name: "Turn actions" }));
    expect(screen.queryByRole("menuitem", { name: /Fork|Reset/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Copy answer as Markdown/ })).toBeDefined();
  });

  it("opens inline edit inside the user bubble preserving images and files and submits on Save & Send", async () => {
    const onEditMessage = vi.fn(async () => true);
    const images = [{ url: "/tmp/shot.png", name: "shot.png" }];
    const files = [{ name: "spec.md", path: "/repo/spec.md", size: 42 }];
    const withAttachments = {
      ...answered(),
      prompt: { seq: 1, text: "Original question", images, files },
    } as unknown as Turn;
    render(
      <TurnBlock
        turn={withAttachments}
        turnIndex={0}
        sessionId="s"
        stream={[]}
        working={false}
        onEditMessage={onEditMessage}
      />,
    );

    fireEvent.click(screen.getByTestId("prompt-edit-resend"));
    const bubble = screen.getByTestId("inline-edit-bubble");
    expect(bubble.textContent).toContain("shot.png");
    expect(bubble.textContent).toContain("spec.md");

    const textarea = screen.getByTestId("inline-edit-textarea") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Original question");
    fireEvent.change(textarea, { target: { value: "Edited question" } });
    fireEvent.click(screen.getByTestId("inline-edit-save"));

    await waitFor(() => expect(onEditMessage).toHaveBeenCalledOnce());
    expect(onEditMessage).toHaveBeenCalledWith({
      seq: 1,
      turnIndex: 0,
      text: "Edited question",
      images,
      files,
    });
    await waitFor(() => expect(screen.queryByTestId("inline-edit-bubble")).toBeNull());
  });
});

it("tracks read aloud by session, tab and turn across switches and late events", () => {
  const utterances: SpeechSynthesisUtterance[] = [];
  class Utterance {
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public text: string) {}
  }
  const cancel = vi.fn();
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("speechSynthesis", { cancel, speak: (utterance: SpeechSynthesisUtterance) => utterances.push(utterance) });
  try {
    const value = { ...turn([]), work: [{ kind: "text", key: "answer", seq: 5, text: "Done" }] } as Turn;
    const view = render(<TooltipProvider>
      <div data-testid="first"><TurnBlock turn={value} sessionId="s1" tabId="t1" stream={[]} working={false} /></div>
      <div data-testid="second"><TurnBlock turn={value} sessionId="s1" tabId="t2" stream={[]} working={false} /></div>
      <div data-testid="third"><TurnBlock turn={value} sessionId="s2" tabId="t1" stream={[]} working={false} /></div>
    </TooltipProvider>);
    const button = (id: string, name: string) => within(screen.getByTestId(id)).getByRole("button", { name });
    fireEvent.click(button("first", "Read aloud"));
    expect(button("first", "Stop reading aloud")).toBeDefined();
    expect(button("second", "Read aloud")).toBeDefined();
    expect(button("third", "Read aloud")).toBeDefined();
    fireEvent.click(button("second", "Read aloud"));
    act(() => utterances[0].onend?.(new Event("end") as SpeechSynthesisEvent));
    expect(button("first", "Read aloud")).toBeDefined();
    expect(button("second", "Stop reading aloud")).toBeDefined();
    fireEvent.click(button("second", "Stop reading aloud"));
    fireEvent.click(button("second", "Read aloud"));
    act(() => utterances[1].onerror?.(new Event("error") as SpeechSynthesisErrorEvent));
    expect(button("second", "Stop reading aloud")).toBeDefined();
    fireEvent.click(button("third", "Read aloud"));
    expect(button("second", "Read aloud")).toBeDefined();
    expect(button("third", "Stop reading aloud")).toBeDefined();
    act(() => utterances[3].onend?.(new Event("end") as SpeechSynthesisEvent));
    expect(button("third", "Read aloud")).toBeDefined();
    expect(cancel).toHaveBeenCalledTimes(5);
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("a pasted Markdown table in a message", () => {
  it("is told apart from text that only has pipes in it", () => {
    expect(hasMarkdownTable("| PR | State |\n|---|---|\n| #829 | merged |")).toBe(true);
    expect(hasMarkdownTable("Before\nName | Size\n:--- | ---:\nx | 1")).toBe(true);
    expect(hasMarkdownTable("use a || b here\nand then go")).toBe(false);
    expect(hasMarkdownTable("x | y\n- a list item")).toBe(false);
    expect(hasMarkdownTable("plain text")).toBe(false);
    expect(hasMarkdownTable("|a|b|\n|-|-|")).toBe(true);
    expect(hasMarkdownTable("| one |\n| --- |\n| x |")).toBe(true);
    expect(hasMarkdownTable("a heading\n---")).toBe(false);
  });

  it("keeps the lines around a table as they were typed", () => {
    const parts = splitMarkdownTables("Check these:\n*not* a list\n| A | B |\n|---|---|\n| 1 | 2 |\nThanks");
    expect(parts).toEqual([
      { table: false, text: "Check these:\n*not* a list" },
      { table: true, text: "| A | B |\n|---|---|\n| 1 | 2 |" },
      { table: false, text: "Thanks" },
    ]);
  });
});

describe("message lifecycle states", () => {
  it("renders SendingMessage with immediate Working timer status (no Sending label) and optional Cancel action", () => {
    const onCancel = vi.fn();
    render(<SendingMessage message={{ text: "Give me a summary", images: [] }} onCancel={onCancel} />);
    const root = screen.getByTestId("sending-message");
    expect(root.textContent).toContain("Give me a summary");
    expect(root.textContent).not.toContain("Sending");
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Working 0s");
    expect(status.querySelector(".text-shimmer")?.textContent).toBe("Working");
    const cancelBtn = screen.getByTestId("sending-cancel");
    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("renders QueuedCard with both Send now and Cancel controls", () => {
    const onSendNow = vi.fn();
    const onCancel = vi.fn();
    render(<QueuedCard label="Queued" text="Follow-up prompt" onSendNow={onSendNow} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSendNow).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("queued-cancel"));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe("copying or saving a /swarm prompt", () => {
  const swarmTurn = (text: string): Turn =>
    ({ key: "t-sw", prompt: { text, ts: "2026-10-03T00:00:00Z", seq: 1 }, work: [], live: false }) as unknown as Turn;

  it("keeps the typed command whole: flags, quotes and new lines", () => {
    const typed = '/swarm Ship the "Aurora" timeline --workers 3 --model claude-sonnet-4-6\n--title "Timeline polish"';
    const onSaveSnippet = vi.fn();
    copyText.mockClear();
    render(<TurnBlock turn={swarmTurn(typed)} sessionId="s" stream={[]} working={false} onSaveSnippet={onSaveSnippet} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(copyText).toHaveBeenCalledWith(typed);
    fireEvent.click(screen.getByRole("button", { name: "Save as snippet" }));
    expect(onSaveSnippet).toHaveBeenCalledWith(typed);
  });
});

describe("hierarchical collapsible chat timeline across Claude and Codex", () => {
  it("renders collapsed Worked for 1m header expanding into collapsible Explored, edited file group and collapsible Thought for 7s block", () => {
    setPrefs({ foldToolCalls: true });
    const hierarchicalTurn: Turn = {
      key: "t-hier",
      seq: 1,
      ts: "2026-12-05T10:00:00Z",
      prompt: { text: "Wire BTC and ETH spot market making", images: [], ts: "2026-12-05T10:00:00Z", seq: 1 },
      completed: { status: "ok", ts: "2026-12-05T10:01:00Z", durationMs: 60_000 },
      toolCount: 4,
      editedFiles: 1,
      live: false,
      work: [
        {
          kind: "tool",
          key: "cr1",
          call: {
            callId: "r1",
            name: "Read",
            toolType: "file_read",
            seq: 2,
            input: { file_path: "/repo/src/spot.ts" },
            result: { text: "1→export const spot = true;", isError: false },
          },
        },
        { kind: "reasoning", key: "th1", seq: 3, text: "Check spot config before editing.", durationMs: 28_000 },
        {
          kind: "tool",
          key: "ce1",
          call: {
            callId: "e1",
            name: "Edit",
            toolType: "file_edit",
            seq: 4,
            input: { file_path: "/repo/src/spot.ts" },
            edits: [{ path: "/repo/src/spot.ts", kind: "update", oldText: "false", newText: "true" }],
            result: { text: "ok", isError: false },
          },
        },
        { kind: "reasoning", key: "th2", seq: 5, text: "Both markets are integrated and ready.", durationMs: 7_000 },
        { kind: "text", key: "ans", seq: 6, text: "Progress update — BTC and ETH spot are live." },
      ],
    } as unknown as Turn;

    render(<TurnBlock turn={hierarchicalTurn} sessionId="s" cwd="/repo" stream={[]} working={false} />);

    // Collapsed by default above the final reply.
    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toBe("Worked for 1m1 file edited");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("turn-fold-body")).toBeNull();
    expect(screen.getByText("Progress update — BTC and ETH spot are live.")).toBeDefined();

    // Expanding Level 1 shows nested Level 2 Explored, edited file group (collapsed by default) + trailing collapsible Thought for 7s.
    fireEvent.click(fold);
    const body = screen.getByTestId("turn-fold-body");
    const groupToggle = within(body).getByTestId("activity-group-toggle");
    expect(groupToggle.textContent).toBe("Explored, edited file");
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(body).queryByTestId("activity-group-body")).toBeNull();

    // Expanding Level 2 reveals its Level 3 children; collapsing hides them again while keeping Thought for 7s visible.
    fireEvent.click(groupToggle);
    expect(groupToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(body).getByTestId("activity-group-body").textContent).toContain("src/spot.ts");
    expect(within(body).getByTestId("activity-group-body").textContent).toContain("Thought for 28s");

    fireEvent.click(groupToggle);
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(body).queryByTestId("activity-group-body")).toBeNull();

    // Thought for 7s is collapsed by default; clicking expands its muted prose.
    const thoughtBtn = within(body).getByRole("button", { name: "Expand reasoning" });
    expect(thoughtBtn.textContent).toBe("Thought for 7s");
    expect(within(body).queryByTestId("reasoning-body")).toBeNull();
    fireEvent.click(thoughtBtn);
    expect(within(body).getByTestId("reasoning-body").textContent).toBe("Both markets are integrated and ready.");
  });

  it("folds non-live uncompleted turns and deduplicates streamingTool with matching callId", () => {
    setPrefs({ foldToolCalls: true });
    // Previous turn interrupted by a follow-up prompt (non-live, no completed, no assistant_text).
    const interruptedTurn: Turn = {
      ...turn([]),
      live: false,
      toolCount: 2,
      work: [
        { kind: "tool", key: "cb1", call: { callId: "b1", name: "Bash", toolType: "shell", seq: 2, input: { command: "git status" }, result: { text: "ok", isError: false } } },
        { kind: "tool", key: "cb2", call: { callId: "b2", name: "Bash", toolType: "shell", seq: 3, input: { command: "pnpm test" }, result: { text: "ok", isError: false } } },
      ],
    } as unknown as Turn;
    const { unmount } = render(<TurnBlock turn={interruptedTurn} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("tool-row")).toBeNull();
    unmount();

    // Live turn where streamingTool shares the same toolId as an already-started call renders once.
    const liveTurn: Turn = {
      ...turn([]),
      live: true,
      toolCount: 1,
      work: [
        { kind: "tool", key: "cb1", call: { callId: "same-id", name: "Bash", toolType: "shell", seq: 2, input: { command: "git log -1" } } },
      ],
    } as unknown as Turn;
    render(
      <TurnBlock
        turn={liveTurn}
        sessionId="s"
        stream={[]}
        working
        workingSince={Date.now() - 5_000}
        streamingTool={{
          kind: "tool_use",
          ref: { messageId: "m1", index: 0 },
          text: "",
          toolId: "same-id",
          toolName: "Bash",
          partialJson: '{"command":"git log -1"}',
          done: false,
        }}
      />,
    );
    fireEvent.click(screen.getByTestId("turn-fold"));
    expect(screen.getAllByTestId("tool-row")).toHaveLength(1);
    expect(screen.queryByTestId("streaming-tool")).toBeNull();
  });

  it("summarizes Codex commandExecution/apply_patch, swarm coordination, and multi-file edits cleanly", () => {
    expect(
      summarizeActivityGroup([
        { kind: "tool", key: "e1", call: { callId: "e1", name: "apply_patch", toolType: "file_edit", seq: 1, input: { paths: ["/repo/a.ts", "/repo/b.ts"] } } },
      ]),
    ).toBe("Edited 2 files");
    expect(
      summarizeActivityGroup([
        { kind: "tool", key: "s1", call: { callId: "s1", name: "commandExecution", toolType: "shell", seq: 1, input: { command: "cargo test" } } },
        { kind: "tool", key: "s2", call: { callId: "s2", name: "shell", toolType: "shell", seq: 2, input: { command: "pnpm build" } } },
      ]),
    ).toBe("Ran commands");
    expect(
      summarizeActivityGroup([
        { kind: "tool", key: "sw1", call: { callId: "sw1", name: "read_board", toolType: "other", seq: 1, input: {} } },
        { kind: "tool", key: "sw2", call: { callId: "sw2", name: "mcp__terminalx__manage_swarm", toolType: "other", seq: 2, input: { action: "add", name: "worker-1" } } },
        { kind: "tool", key: "sw3", call: { callId: "sw3", name: "post_message", toolType: "other", seq: 3, input: { text: "go" } } },
      ]),
    ).toBe("Coordinated the team");

    // Full Codex turn renders collapsed by default and expands cleanly with reasoning + shell + patch.
    setPrefs({ foldToolCalls: true });
    const codexTurn: Turn = {
      key: "t-codex",
      seq: 1,
      ts: "2026-12-05T10:00:00Z",
      agent: "codex",
      prompt: { text: "Fix build", images: [], ts: "2026-12-05T10:00:00Z", seq: 1 },
      completed: { status: "ok", ts: "2026-12-05T10:00:18Z", durationMs: 18_000 },
      toolCount: 2,
      editedFiles: 1,
      live: false,
      work: [
        { kind: "tool", key: "c1", call: { callId: "c1", name: "commandExecution", toolType: "shell", seq: 2, input: { command: "pnpm build" }, result: { text: "ok", isError: false, exitCode: 0 } } },
        { kind: "tool", key: "c2", call: { callId: "c2", name: "apply_patch", toolType: "file_edit", seq: 3, input: { paths: ["/repo/src/main.ts"] }, edits: [{ path: "/repo/src/main.ts", kind: "update", unified: "@@\n-a\n+b" }], result: { text: "patched", isError: false } } },
        { kind: "reasoning", key: "r1", seq: 4, text: "Verified patch compiles cleanly.", durationMs: 5_000 },
        { kind: "text", key: "a1", seq: 5, text: "Fixed the Codex build." },
      ],
    } as unknown as Turn;
    render(<TurnBlock turn={codexTurn} sessionId="s" cwd="/repo" stream={[]} working={false} />);
    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toBe("Worked for 18s1 file edited, 1 command");
    fireEvent.click(fold);
    const body = screen.getByTestId("turn-fold-body");
    expect(within(body).getByTestId("activity-group-toggle").textContent).toBe("Edited file, ran command");
    expect(body.textContent).toContain("Thought for 5s");
  });

  it("keeps live streaming thinking collapsed in Default mode and expanded in Verbose mode", () => {
    const streamThinking = [
      { kind: "thinking" as const, ref: { messageId: "m1", index: 0 }, text: "Scanning workspace files", partialJson: "", done: false },
    ];
    const liveTurn: Turn = { ...turn([]), live: true } as Turn;

    setPrefs({ foldToolCalls: true });
    const { unmount } = render(<TurnBlock turn={liveTurn} sessionId="s" stream={streamThinking} working workingSince={Date.now() - 3_000} />);
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toContain("Thinking");
    expect(screen.queryByText("Scanning workspace files")).toBeNull();
    fireEvent.click(fold);
    const streamingRow = screen.getByTestId("streaming-thinking");
    const thinkingBtn = within(streamingRow).getByRole("button");
    expect(thinkingBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Scanning workspace files")).toBeNull();
    fireEvent.click(thinkingBtn);
    expect(screen.getByText("Scanning workspace files")).toBeDefined();
    unmount();

    setPrefs({ foldToolCalls: false });
    render(<TurnBlock turn={liveTurn} sessionId="s" stream={streamThinking} working workingSince={Date.now() - 3_000} />);
    expect(screen.getByText("Scanning workspace files")).toBeDefined();
  });

  it("follows the unified 5-stage collapsible status header across running, streaming, and completed turns without duplicate spinners", () => {
    const firstCmd = {
      callId: "pull-1",
      name: "Bash",
      toolType: "shell" as const,
      seq: 2,
      input: { command: "git pull", description: "git pull" },
    };
    const firstCmdFailed = {
      ...firstCmd,
      result: { text: "Exit code 1\nYou are not currently on a branch.", isError: true, exitCode: 1 },
    };
    const secondCmd = {
      callId: "status-2",
      name: "Bash",
      toolType: "shell" as const,
      seq: 3,
      input: { command: "git status", description: "git status check" },
    };
    const secondCmdDone = {
      ...secondCmd,
      result: { text: "HEAD detached at ddbf49618", isError: false, exitCode: 0 },
    };
    const baseTurn: Turn = {
      ...turn([]),
      prompt: { text: "!git pull", images: [], ts: "2026-10-03T00:00:00Z", seq: 1 },
      live: true,
      toolCount: 0,
      work: [],
    } as unknown as Turn;

    // Default mode (foldToolCalls: true): walk through all 5 stages on one mounted turn.
    setPrefs({ foldToolCalls: true });

    // Stage 1: Just started (no tool/command yet) -> single calm shimmering "Working 0s", no spinner.
    const view = render(<TurnBlock turn={baseTurn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now()} />);
    expect(screen.getByTestId("working-line").textContent).toBe("Working 0s");
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);

    // Stage 2: Command actively running (collapsed by default) -> stable "Working" header, no duplicate Working row or header spinner.
    const stage2Turn: Turn = {
      ...baseTurn,
      toolCount: 1,
      work: [{ kind: "tool", key: "c-pull", call: firstCmd }],
    } as unknown as Turn;
    view.rerender(<TurnBlock turn={stage2Turn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now()} />);
    const foldBtn = screen.getByTestId("turn-fold");
    expect(foldBtn.getAttribute("aria-expanded")).toBe("false");
    expect(foldBtn.textContent).toBe("Working");
    expect(screen.queryByTestId("working-line")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Working");
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);

    // Stage 3: Expanded while running -> "Working 8s ⌄" with indented child rows without leading spinners.
    const stage3Turn: Turn = {
      ...baseTurn,
      toolCount: 2,
      work: [
        { kind: "tool", key: "c-pull", call: firstCmdFailed },
        { kind: "tool", key: "c-status", call: secondCmd },
      ],
    } as unknown as Turn;
    view.rerender(<TurnBlock turn={stage3Turn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now() - 8_000} />);
    fireEvent.click(foldBtn);
    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
    expect(foldBtn.textContent).toMatch(/^Working [89]s$/);
    expect(foldBtn.querySelectorAll("svg.animate-spin")).toHaveLength(0);
    expect(foldBtn.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
    const body = screen.getByTestId("turn-fold-body");
    const liveGroupToggle = within(body).getByTestId("activity-group-toggle");
    expect(liveGroupToggle.textContent).toBe("Ran commands");
    expect(liveGroupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(body).queryByTestId("tool-row")).toBeNull();
    fireEvent.click(liveGroupToggle);
    const rows = within(body).getAllByTestId("tool-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Ran");
    expect(rows[0].textContent).toContain("fetch repository updates");
    expect(rows[0].textContent).toContain("· Exited with code 1");
    expect(rows[1].textContent).toContain("Running");
    expect(rows[1].textContent).toContain("git status check");
    expect(rows[1].getAttribute("aria-busy")).toBe("true");
    expect(view.container.querySelectorAll("svg.animate-spin")).toHaveLength(0);
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(1);

    // Intermediate gap: commands finish while the model is still preparing the first reply token (no streamText yet).
    const stage4Turn: Turn = {
      ...baseTurn,
      toolCount: 2,
      work: [
        { kind: "tool", key: "c-pull", call: firstCmdFailed },
        { kind: "tool", key: "c-status", call: secondCmdDone },
      ],
    } as unknown as Turn;
    view.rerender(<TurnBlock turn={stage4Turn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now() - 9_000} />);
    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
    expect(foldBtn.textContent).toMatch(/^Working (?:9|10)s$/);
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);

    // Stage 4: Assistant text begins streaming after the gap -> auto-collapse preserves the turn label and timer.
    const streamReply = [
      { kind: "text" as const, ref: { messageId: "m1", index: 0 }, text: "git pull exited with code 1 because the worktree is detached.", partialJson: "", done: false },
    ];
    view.rerender(<TurnBlock turn={stage4Turn} sessionId="s" cwd="/repo" stream={streamReply} working workingSince={Date.now() - 10_000} />);
    // The reader opened it, so only the reader closes it.
    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(foldBtn);
    expect(foldBtn.getAttribute("aria-expanded")).toBe("false");
    expect(foldBtn.textContent).toMatch(/^Working 1[01]s$/);
    expect(screen.queryByTestId("turn-fold-body")).toBeNull();
    expect(screen.queryByTestId("working-line")).toBeNull();
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);

    // Stage 5: Turn completed (with failed command!) -> collapses into "Worked for 11s >" above the final reply.
    const stage5Turn: Turn = {
      ...stage4Turn,
      live: false,
      completed: { status: "ok", ts: "2026-10-03T00:00:11Z", durationMs: 11_000 },
      work: [
        ...stage4Turn.work,
        { kind: "text", key: "a-final", seq: 4, text: "git pull exited with code 1 because the worktree is in a detached HEAD state." },
      ],
    } as unknown as Turn;
    view.rerender(<TurnBlock turn={stage5Turn} sessionId="s" cwd="/repo" stream={[]} working={false} />);
    const doneFold = screen.getByTestId("turn-fold");
    expect(doneFold.getAttribute("aria-expanded")).toBe("false");
    expect(doneFold.textContent).toBe("Worked for 11s2 commands");
    expect(screen.queryByTestId("tool-row")).toBeNull();
    expect(screen.getByText(/detached HEAD state/)).toBeDefined();

    // Expanding "Worked for 11s >" reveals the collapsed "Ran commands >" group; clicking it opens the child command rows and leaf card.
    fireEvent.click(doneFold);
    const doneBody = screen.getByTestId("turn-fold-body");
    const doneGroup = within(doneBody).getByTestId("activity-group-toggle");
    expect(doneGroup.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(doneGroup);
    const doneRows = within(doneBody).getAllByTestId("tool-row");
    expect(doneRows).toHaveLength(2);
    expect(doneRows[0].textContent).toContain("· Exited with code 1");
    fireEvent.click(doneRows[0]);
    expect(screen.getByTestId("shell-leaf-card").textContent).toContain("git pull");
    view.unmount();

    // Verbose mode (foldToolCalls: false): the active command suppresses the Working line until it completes.
    setPrefs({ foldToolCalls: false });
    const verbose = render(<TurnBlock turn={stage2Turn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now() - 12_000} />);
    expect(verbose.container.querySelector('[data-testid="tool-row"][aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByTestId("working-line")).toBeNull();
    expect(verbose.container.querySelectorAll("svg.animate-spin")).toHaveLength(0);
    expect(verbose.container.querySelectorAll(RUNNING_MARK)).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toBe("Working");

    verbose.rerender(<TurnBlock turn={stage4Turn} sessionId="s" cwd="/repo" stream={[]} working workingSince={Date.now() - 12_000} />);
    expect(verbose.container.querySelector('[data-testid="tool-row"][aria-busy="true"]')).toBeNull();
    expect(screen.getByTestId("working-line")).toBeDefined();
    expect(screen.getByTestId("working-line").textContent).toBe("Working 12s");
    expect(verbose.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
    verbose.unmount();
  });

  it("hides stale streaming thinking after assistant text or when paused on recovery, and tracks per-block start time instead of stale workingSince", () => {
    setPrefs({ foldToolCalls: true });
    const now = Date.now();
    const staleTurnStart = now - 11 * 60_000 - 8_000; // 11m 8s ago
    const workWithTools: Turn["work"] = [
      { kind: "tool", key: "c1", call: { callId: "c1", name: "execute", toolType: "shell", seq: 2, input: { command: "dotnet build" }, result: { text: "ok", isError: false, exitCode: 0 } } },
    ];
    const recentThinking = [
      { kind: "thinking" as const, ref: { messageId: "structured", index: 0 }, text: "Checking build logs", partialJson: "", done: false, startedAt: now - 4_000 },
    ];

    // 1. Mid-turn thinking uses its own startedAt (~4s), NOT stale turn-start workingSince (11m 8s).
    const activeTurn: Turn = { ...turn([]), live: true, toolCount: 1, work: workWithTools } as unknown as Turn;
    const view = render(
      <TurnBlock
        turn={activeTurn}
        sessionId="s"
        cwd="/repo"
        stream={recentThinking}
        working
        progressing
        workingSince={staleTurnStart}
      />,
    );
    fireEvent.click(screen.getByTestId("turn-fold"));
    const thinkingRow = screen.getByTestId("streaming-thinking");
    expect(thinkingRow.textContent).toMatch(/Thinking for [45]s/);
    expect(thinkingRow.textContent).not.toContain("11m");

    // 2. Once assistant text streams or renders below, active Thinking row disappears immediately.
    const withStreamingText = [
      ...recentThinking,
      { kind: "text" as const, ref: { messageId: "structured", index: 0 }, text: "Fallback sandbox build succeeded with 0 warnings.", partialJson: "", done: false },
    ];
    view.rerender(
      <TurnBlock
        turn={activeTurn}
        sessionId="s"
        cwd="/repo"
        stream={withStreamingText}
        working
        progressing
        workingSince={staleTurnStart}
      />,
    );
    expect(screen.queryByTestId("streaming-thinking")).toBeNull();
    expect(view.container.textContent).toContain("Fallback sandbox build succeeded");

    // 3. With committed trailing assistant text AND progressing={false} (e.g. Needs attention recovery card),
    //    no Thinking timer or ghost spinner renders.
    const pausedTurnWithAnswer: Turn = {
      ...turn([]),
      live: true,
      toolCount: 2,
      work: [
        { kind: "tool", key: "c-pr", call: { callId: "c-pr", name: "execute", toolType: "shell", seq: 2, input: { command: "gh pr checks 276 --watch --interval 15" } } },
        ...workWithTools,
        { kind: "text", key: "a1", seq: 5, text: "Still waiting for GitHub Backend CI." },
      ],
    } as unknown as Turn;
    view.rerender(
      <TurnBlock
        turn={pausedTurnWithAnswer}
        sessionId="s"
        cwd="/repo"
        stream={recentThinking}
        working={false}
        progressing={false}
        workingSince={staleTurnStart}
      />,
    );
    expect(screen.queryByTestId("streaming-thinking")).toBeNull();
    expect(view.container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
    expect(screen.getByTestId("turn-fold").textContent).not.toContain("Thinking");
    expect(screen.getByTestId("turn-fold").textContent).not.toContain("11m");
    view.unmount();
  });

  it("orders completed steps chronologically ahead of an earlier still-running step in both Default and Verbose modes", () => {
    const outOfOrderTurn: Turn = {
      ...turn([]),
      live: true,
      toolCount: 4,
      work: [
        { kind: "tool", key: "c-pr", call: { callId: "c-pr", name: "execute", toolType: "shell", seq: 2, input: { command: "cd /repo && gh pr checks 276 --watch --interval 15" } } },
        { kind: "tool", key: "c-file", call: { callId: "c-file", name: "Read", toolType: "file_read", seq: 3, input: { file_path: "/repo/.github/workflows/backend-ci.yml" }, result: { text: "name: CI", isError: false } } },
        { kind: "tool", key: "c-d1", call: { callId: "c-d1", name: "execute", toolType: "shell", seq: 4, input: { command: "dotnet build" }, result: { text: "ok", isError: false, exitCode: 0 } } },
        { kind: "tool", key: "c-d2", call: { callId: "c-d2", name: "execute", toolType: "shell", seq: 5, input: { command: "dotnet test" }, result: { text: "ok", isError: false, exitCode: 0 } } },
      ],
    } as unknown as Turn;

    setPrefs({ foldToolCalls: true });
    const folded = render(<TurnBlock turn={outOfOrderTurn} sessionId="s" cwd="/repo" stream={[]} working progressing workingSince={Date.now() - 5_000} />);
    fireEvent.click(screen.getByTestId("turn-fold"));
    const foldedBody = screen.getByTestId("turn-fold-body");
    fireEvent.click(within(foldedBody).getByTestId("activity-group-toggle"));
    const foldedRows = within(foldedBody).getAllByTestId("tool-row");
    expect(foldedRows).toHaveLength(4);
    expect(foldedRows[0].textContent).toContain("backend-ci.yml");
    expect(foldedRows[1].textContent).toContain("dotnet");
    expect(foldedRows[2].textContent).toContain("dotnet");
    expect(foldedRows[3].textContent).toContain("Running");
    expect(foldedRows[3].textContent).toContain("check pull request #276");
    folded.unmount();

    setPrefs({ foldToolCalls: false });
    const verbose = render(<TurnBlock turn={outOfOrderTurn} sessionId="s" cwd="/repo" stream={[]} working progressing workingSince={Date.now() - 5_000} />);
    const verboseRows = screen.getAllByTestId("tool-row");
    expect(verboseRows).toHaveLength(4);
    expect(verboseRows[0].textContent).toContain("backend-ci.yml");
    expect(verboseRows[3].textContent).toContain("check pull request #276");
    verbose.unmount();
  });

  it("nests Codex command strings under the elapsed turn and reveals each command and result independently", () => {
    setPrefs({ foldToolCalls: true });
    const commands = [
      "/bin/zsh -lc 'gh pr checks 1908 --watch'",
      '/bin/zsh -lc "gh pr merge 1908 --merge"',
      "/bin/zsh -lc 'git status --short'",
    ];
    const value: Turn = {
      ...turn([]), live: false, toolCount: 3,
      completed: { status: "ok", ts: "2026-10-03T00:05:00Z", durationMs: 300_000 },
      work: commands.map((input, index) => ({
        kind: "tool", key: `cmd-${index}`,
        call: {
          name: "commandExecution", toolType: "other", callId: `c-${index}`, seq: index + 1, input,
          result: { text: index === 0 ? "Check failed" : "ok", isError: !index, exitCode: index === 0 ? 1 : 0 },
        },
      })),
    };
    render(<TurnBlock turn={value} sessionId="session" cwd="/repo" stream={[]} working={false} />);
    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toBe("Worked for 5m3 commands");
    fireEvent.click(fold);
    const body = screen.getByTestId("turn-fold-body");
    expect(body.classList.contains("pl-4")).toBe(true);
    const group = within(body).getByRole("button", { name: "Ran commands" });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(within(body).queryByTestId("activity-group-body")).toBeNull();
    fireEvent.click(group);
    const children = within(body).getByTestId("activity-group-body");
    expect(children.classList.contains("pl-4")).toBe(true);
    const rows = within(children).getAllByTestId("tool-row");
    expect(rows[0].textContent).toContain("check pull request #1908 CI status");
    expect(rows[0].textContent).toContain("Exited with code 1");
    expect(rows[1].textContent).toContain("merge pull request #1908");
    expect(rows[2].textContent).toContain("check git status");
    expect(children.textContent).not.toContain("/bin/zsh");
    fireEvent.click(rows[0]);
    expect(within(children).getByTestId("shell-leaf-command").textContent).toContain(commands[0]);
    expect(within(children).getByTestId("shell-leaf-output").textContent).toContain("Check failed");
    fireEvent.click(group);
    expect(within(body).queryByTestId("tool-row")).toBeNull();
    expect(fold.textContent).toBe("Worked for 5m3 commands");
  });

  it("keeps the live fold header elapsed timer monotonic from Working through Thinking into active tool steps", () => {
    setPrefs({ foldToolCalls: true });
    const now = Date.now();
    const turnStartedAt = now - 7_000;
    const baseTurn: Turn = { ...turn([]), live: true, toolCount: 0, work: [] } as unknown as Turn;

    // 1. Before any thinking/tool token: Working 7s
    const view = render(
      <TurnBlock
        turn={baseTurn}
        sessionId="s"
        cwd="/repo"
        stream={[]}
        working
        progressing
        workingSince={turnStartedAt}
      />,
    );
    expect(screen.getByTestId("working-line").textContent).toBe("Working 7s");

    // 2. First thinking token arrives with a newer startedAt (~1s ago): fold header prefers workingSince (7s/8s, NOT 1s).
    const thinkingStream = [
      {
        kind: "thinking" as const,
        ref: { messageId: "m1", index: 0 },
        text: "Planning the edits...",
        partialJson: "",
        done: false,
        startedAt: now - 1_000,
      },
    ];
    view.rerender(
      <TurnBlock
        turn={baseTurn}
        sessionId="s"
        cwd="/repo"
        stream={thinkingStream}
        working
        progressing
        workingSince={turnStartedAt}
      />,
    );
    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toMatch(/^Thinking for [78]s$/);
    expect(fold.textContent).not.toContain("for 1s");

    // 3. Tool begins at 14s: fold header continues monotonically at 14s.
    const toolTurn: Turn = {
      ...baseTurn,
      toolCount: 1,
      work: [
        {
          kind: "tool",
          key: "c1",
          call: { callId: "c1", name: "Bash", toolType: "shell", seq: 2, input: { command: "pnpm test", description: "run tests" } },
        },
      ],
    } as unknown as Turn;
    view.rerender(
      <TurnBlock
        turn={toolTurn}
        sessionId="s"
        cwd="/repo"
        stream={[]}
        working
        progressing
        workingSince={now - 14_000}
      />,
    );
    expect(screen.getByTestId("turn-fold").textContent).toMatch(/^Working 1[45]s$/);

    // 4. Fallback when workingSince is absent: uses streamThinking[0].startedAt cleanly.
    view.rerender(
      <TurnBlock
        turn={baseTurn}
        sessionId="s"
        cwd="/repo"
        stream={[{ ...thinkingStream[0], startedAt: now - 3_000 }]}
        working
        progressing
      />,
    );
    expect(screen.getByTestId("turn-fold").textContent).toMatch(/^Thinking for [34]s$/);
    view.unmount();
  });

  it("labels prompt-less background watcher folds clearly instead of bare N tool calls", () => {
    setPrefs({ foldToolCalls: true });
    const makeBgTools = (count: number): Turn["work"] =>
      Array.from({ length: count }, (_, i) => ({
        kind: "tool" as const,
        key: `bg-${i}`,
        call: {
          callId: `bg-${i}`,
          name: "Bash",
          toolType: "shell",
          seq: i + 1,
          input: { command: `poll-status ${i + 1}`, description: `Poll check ${i + 1}` },
          result: { text: "pending", isError: false, exitCode: 0 },
        },
      }));

    // 1. Prompt-less turn with 11 background tool calls and no assistant answer -> "Background activity · 11 tool calls".
    const watcherTurn: Turn = {
      key: "bg-watcher",
      seq: 10,
      ts: "2026-12-08T10:00:00Z",
      live: false,
      toolCount: 11,
      editedFiles: 0,
      work: makeBgTools(11),
    };
    const view = render(<TurnBlock turn={watcherTurn} sessionId="s" stream={[]} working={false} />);
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toBe("Background activity · 11 tool calls");
    fireEvent.click(fold);
    const watcherBody = screen.getByTestId("turn-fold-body");
    fireEvent.click(within(watcherBody).getByTestId("activity-group-toggle"));
    expect(within(watcherBody).getAllByTestId("tool-row")).toHaveLength(11);
    view.unmount();

    // 2. Single tool call uses singular wording and includes duration when completed with durationMs.
    const timedBgTurn: Turn = {
      key: "bg-timed",
      seq: 20,
      ts: "2026-12-08T10:01:00Z",
      live: false,
      toolCount: 1,
      editedFiles: 0,
      completed: { status: "ok", ts: "2026-12-08T10:01:12Z", durationMs: 12_000 },
      work: makeBgTools(1),
    };
    const timedView = render(<TurnBlock turn={timedBgTurn} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").textContent).toBe("Background activity · 1 tool call · 12s");
    timedView.unmount();

    // 3. Prompt-less turn that DOES have an assistant answer keeps the standard Worked summary.
    const answeredNoPrompt: Turn = {
      key: "bg-answered",
      seq: 30,
      ts: "2026-12-08T10:02:00Z",
      live: false,
      toolCount: 2,
      editedFiles: 0,
      completed: { status: "ok", ts: "2026-12-08T10:02:12Z", durationMs: 12_000 },
      work: [
        ...makeBgTools(2),
        { kind: "text", key: "bg-ans", seq: 33, text: "CI checks passed." },
      ],
    };
    render(<TurnBlock turn={answeredNoPrompt} sessionId="s" stream={[]} working={false} />);
    expect(screen.getByTestId("turn-fold").textContent).toBe("Worked for 12s2 commands");
  });

  it("keeps turn-fold hover-only without a resting background card, indents the finished checklist, and renders queued follow-ups below streaming text", () => {
    const liveTurnWithQueued: Turn = {
      key: "live-queued-order",
      seq: 50,
      ts: "2026-12-08T10:00:00Z",
      live: true,
      toolCount: 1,
      editedFiles: 0,
      prompt: { text: "Review all PRs", seq: 50, ts: "2026-12-08T10:00:00Z" },
      work: [
        {
          kind: "tool",
          key: "t1",
          call: {
            callId: "c1",
            name: "execute",
            toolType: "shell",
            input: { command: "gh pr list", description: "list open PRs" },
            seq: 51,
            result: { text: "[]", isError: false, exitCode: 0 },
          },
        },
        {
          kind: "queued",
          key: "q1",
          seq: 52,
          text: "how is it going?",
          ts: "2026-12-08T10:05:00Z",
        },
      ],
    };

    const view = render(
      <TurnBlock
        turn={liveTurnWithQueued}
        sessionId="s"
        stream={[{ ref: { messageId: "m1", index: 0 }, kind: "text", text: "Fetched the 5 open PRs.", partialJson: "", done: false }]}
        working
        workingSince={Date.now() - 5000}
      />,
    );

    const fold = screen.getByTestId("turn-fold");
    expect(fold.className).toContain("-mx-2");
    expect(fold.className).toContain("hover:bg-surface-hover");
    expect(fold.className).not.toContain("bg-surface-subtle");

    fireEvent.click(fold);
    expect(fold.className).not.toContain("bg-surface-subtle");

    // Queued follow-up must appear AFTER the streaming reply in DOM order, never above it.
    const streamEl = screen.getByText("Fetched the 5 open PRs.");
    const queuedEl = screen.getByText("how is it going?");
    expect(Boolean(streamEl.compareDocumentPosition(queuedEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    view.unmount();

    // A finished checklist can be expanded separately from the turn.
    const completedStepsTurn: Turn = {
      key: "done-steps-flush",
      seq: 60,
      ts: "2026-12-08T10:00:00Z",
      live: false,
      toolCount: 2,
      editedFiles: 0,
      prompt: { text: "Audit repo", seq: 60, ts: "2026-12-08T10:00:00Z" },
      completed: { status: "ok", ts: "2026-12-08T10:00:48Z", durationMs: 48_000 },
      work: [
        {
          kind: "tool",
          key: "s1",
          call: {
            callId: "step-1",
            name: "Run update_steps",
            toolType: "other",
            input: { steps: [{ title: "Inspect package.json", status: "done" }] },
            seq: 61,
            result: { text: "", isError: false },
          },
        },
        {
          kind: "tool",
          key: "cmd-1",
          call: {
            callId: "exec-1",
            name: "execute",
            toolType: "shell",
            input: { command: "ls", description: "list workspace apps" },
            seq: 62,
            result: { text: "apps", isError: false, exitCode: 0 },
          },
        },
        { kind: "text", key: "ans-1", seq: 63, text: "All done." },
      ],
    };

    render(<TurnBlock turn={completedStepsTurn} sessionId="s" stream={[]} working={false} />);
    const doneFold = screen.getByTestId("turn-fold");
    fireEvent.click(doneFold);
    expect(doneFold.className).not.toContain("bg-surface-subtle");
    const foldBody = screen.getByTestId("turn-fold-body");
    expect(foldBody.className).toContain("pl-4");
    expect(within(foldBody).queryByTestId("running-steps-box")).toBeNull();
    fireEvent.click(within(foldBody).getByRole("button", { name: "The one planned step is done" }));
    expect(within(foldBody).getByTestId("running-steps-box")).toBeTruthy();
  });
});

describe("the status pinwheel in a turn", () => {
  const pinwheelIn = (el: Element) => el.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel") ?? null;

  it("starts the Thinking and Working rows with their labels", () => {
    setPrefs({ foldToolCalls: true });
    const now = Date.now();
    const baseTurn = { ...turn([]), live: true, toolCount: 0, work: [] } as unknown as Turn;
    const thinking = [{ kind: "thinking" as const, ref: { messageId: "m1", index: 0 }, text: "Planning", partialJson: "", done: false, startedAt: now - 3_000 }];
    const view = render(<TurnBlock turn={baseTurn} sessionId="s" cwd="/repo" stream={thinking} working progressing workingSince={now - 3_000} />);
    expect(pinwheelIn(screen.getByTestId("turn-fold"))).toBe("thinking");
    expect(screen.getByTestId("turn-fold").textContent).toMatch(/^Thinking for [34]s$/);
    const toolTurn = {
      ...baseTurn,
      toolCount: 1,
      work: [{ kind: "tool", key: "c1", call: { callId: "c1", name: "Bash", toolType: "shell", seq: 2, input: { command: "pnpm test", description: "run tests" } } }],
    } as unknown as Turn;
    view.rerender(<TurnBlock turn={toolTurn} sessionId="s" cwd="/repo" stream={[]} working progressing workingSince={now - 14_000} />);
    const fold = screen.getByTestId("turn-fold");
    expect(pinwheelIn(fold)).toBe("working");
    expect(fold.querySelector("[data-status-pinwheel]")?.getAttribute("aria-hidden")).toBe("true");
    expect(fold.querySelector(":scope > span")?.textContent).toBe("Working");
    fireEvent.click(fold);
    expect(fold.querySelector(":scope > span")?.textContent).toBe("Working");
  });

  it("shows Processing while image reads run, then goes back to working", () => {
    setPrefs({ foldToolCalls: true });
    const now = Date.now();
    const read = (id: string, path: string, done = false) => ({ kind: "tool", key: id, call: { callId: id, name: "Read", toolType: "read", seq: 2, input: { file_path: path }, ...(done ? { result: { text: "", isError: false } } : {}) } });
    const imagesTurn = { ...turn([]), live: true, toolCount: 2, work: [read("r1", "/shots/a.png"), read("r2", "/shots/b.png")] } as unknown as Turn;
    const view = render(<TurnBlock turn={imagesTurn} sessionId="s" cwd="/repo" stream={[]} working progressing workingSince={now - 4_000} />);
    expect(pinwheelIn(screen.getByTestId("turn-fold"))).toBe("processing");
    expect(screen.getByTestId("turn-fold").textContent).toContain("Processing 2 images…");
    const codeTurn = { ...imagesTurn, work: [read("r1", "/shots/a.png", true), read("r3", "/src/app.ts")] } as unknown as Turn;
    view.rerender(<TurnBlock turn={codeTurn} sessionId="s" cwd="/repo" stream={[]} working progressing workingSince={now - 4_000} />);
    expect(pinwheelIn(screen.getByTestId("turn-fold"))).toBe("working");
    expect(screen.getByTestId("turn-fold").textContent).not.toContain("Processing");
  });

  it("marks a subagent as waiting while it runs and done once it returns, keeping its name", () => {
    setPrefs({ foldToolCalls: false });
    const withSubagent = (done: boolean) => ({ ...turn([]), toolCount: 0, editedFiles: 0, completed: { status: "ok", ts: "2026-10-03T00:01:00Z" }, work: [{ kind: "subagent", key: "sa1", seq: 2, label: "Review the docs", done }] }) as unknown as Turn;
    const { container, rerender } = render(<TurnBlock turn={withSubagent(false)} sessionId="s" stream={[]} working={false} />);
    expect(container.textContent).toContain("Review the docs");
    expect(screen.getByText("Subagent running").classList.contains("sr-only")).toBe(true);
    expect(container.querySelector('[data-status-pinwheel="subagent"]')).not.toBeNull();
    rerender(<TurnBlock turn={withSubagent(true)} sessionId="s" stream={[]} working={false} />);
    expect(container.textContent).toContain("Review the docs");
    expect(screen.getByText("Subagent done").classList.contains("sr-only")).toBe(true);
    expect(container.querySelector('[data-status-pinwheel="done"]')).not.toBeNull();
    expect(container.querySelector('[data-status-pinwheel="subagent"]')).toBeNull();
  });

  it("shows a stopped or failed turn's footer with the pinwheel, and a finished one with its check", () => {
    const settled = (status: string) => ({ ...turn([]), toolCount: 0, editedFiles: 0, completed: { status, ts: "2026-10-03T00:01:00Z", durationMs: 14_000 }, work: [{ kind: "text", key: "a", seq: 2, text: "Done." }] }) as unknown as Turn;
    render(<TurnBlock turn={settled("aborted")} sessionId="s" stream={[]} working={false} />);
    expect(pinwheelIn(screen.getByTestId("turn-footer"))).toBe("stopped");
    cleanup();
    render(<TurnBlock turn={settled("failed")} sessionId="s" stream={[]} working={false} />);
    expect(pinwheelIn(screen.getByTestId("turn-footer"))).toBe("failed");
    cleanup();
    render(<TurnBlock turn={settled("ok")} sessionId="s" stream={[]} working={false} />);
    expect(pinwheelIn(screen.getByTestId("turn-footer"))).toBeNull();
  });

  it("reveals a collapsed Level 2 activity group while chat find highlights a tool call inside it", () => {
    setPrefs({ foldToolCalls: true });
    const value: Turn = {
      ...turn([]),
      key: "find-turn",
      live: false,
      toolCount: 2,
      completed: { status: "ok", ts: "2026-10-03T00:01:00Z", durationMs: 12_000 },
      work: [
        { kind: "tool", key: "c1", call: { callId: "cmd-1", name: "Bash", toolType: "shell", seq: 2, input: { command: "git status" }, result: { text: "clean", isError: false } } },
        { kind: "tool", key: "c2", call: { callId: "cmd-2", name: "Bash", toolType: "shell", seq: 3, input: { command: "pnpm test" }, result: { text: "needle-match", isError: false } } },
      ],
    } as unknown as Turn;
    const { rerender } = render(
      <SearchDisclosures value={new Set()}>
        <TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} />
      </SearchDisclosures>,
    );
    fireEvent.click(screen.getByTestId("turn-fold"));
    expect(screen.getByTestId("activity-group-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("activity-group-body")).toBeNull();

    rerender(
      <SearchDisclosures value={new Set(["find-turn/fold", "find-turn/call:cmd-2"])}>
        <TurnBlock turn={value} sessionId="s" cwd="/repo" stream={[]} working={false} />
      </SearchDisclosures>,
    );
    expect(screen.getByTestId("activity-group-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("activity-group-body").textContent).toContain("needle-match");
  });
});

describe("a provider-switch handoff prompt", () => {
  const handoff = continuationPrompt({
    sessionId: "s", tabId: "source", title: "Fix the login redirect", cwd: "/repos/sample", provider: "claude",
    providerSessionId: "original", sourceActive: false, transcriptPath: null, fullUnavailableReason: null,
    lastPrompt: "continue", lastUpdate: "The form needs one more field.", partialCapture: "Assistant: The settings page saves twice.",
  }, "focused");

  it("shows the switch as one inline marker, never the handoff text or a message bubble", () => {
    const value = { ...turn([]), agent: "antigravity", completed: { status: "ok", ts: "2026-10-03T00:01:00Z" } } as unknown as Turn;
    value.prompt!.text = handoff;
    const { container } = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onEditPrompt={vi.fn()} onSaveSnippet={vi.fn()} />);
    const marker = screen.getByTestId("provider-switch-marker");
    expect(marker.textContent).toContain("Switched from Claude to Antigravity");
    // What the agent was handed stays with the agent: none of it is in the chat.
    expect(container.textContent).not.toContain("Continue work from the prior");
    expect(container.textContent).not.toContain("The settings page saves twice.");
    expect(container.querySelector("details")).toBeNull();
    // It is not the reader's message: no bubble and nothing to copy, edit or resend.
    expect(screen.queryByTestId("continuation-user-bubble")).toBeNull();
    expect(container.querySelector(".prompt-bubble")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Copy prompt|Edit & resend|Edit message|Save as snippet)$/ })).toBeNull();
  });

  it("says the conversation continued, not switched, when the new chat uses the same agent", () => {
    const value = { ...turn([]), agent: "claude", completed: { status: "ok", ts: "2026-10-03T00:01:00Z" } } as unknown as Turn;
    value.prompt!.text = handoff;
    render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} />);
    const marker = screen.getByTestId("provider-switch-marker");
    expect(marker.textContent).not.toContain("Switched");
    const line = within(marker).getByTestId("forked-from");
    expect(line.textContent).toBe("Forked from Fix the login redirect");
    expect(line.querySelector('[data-icon="fork"]')).toBeTruthy();
  });

  it("shows the reader's message the switch waited for as their own bubble, after the switch line", () => {
    const value = { ...turn([]), agent: "antigravity", completed: { status: "ok", ts: "2026-10-03T00:01:00Z" } } as unknown as Turn;
    value.prompt!.text = withUserMessage(handoff, "Now add a test for the redirect.");
    const { container } = render(<TurnBlock turn={value} sessionId="s" stream={[]} working={false} onEditPrompt={vi.fn()} />);
    const marker = screen.getByTestId("provider-switch-marker");
    expect(marker.textContent).toContain("Switched from Claude to Antigravity");
    const text = container.textContent ?? "";
    expect(text).toContain("Now add a test for the redirect.");
    expect(text.indexOf("Switched from Claude")).toBeLessThan(text.indexOf("Now add a test for the redirect."));
    expect(text).not.toContain("Continue work from the prior");
    expect(text).not.toContain("answer the user's message");
    expect(container.querySelectorAll(".prompt-bubble").length + screen.queryAllByText("Now add a test for the redirect.").length).toBeGreaterThan(0);
  });

  it("keeps ordinary prompts as plain bubbles", () => {
    render(<TurnBlock turn={turn([])} sessionId="s" stream={[]} working={false} />);
    expect(screen.queryByTestId("provider-switch-marker")).toBeNull();
  });
});

describe("signed-out failure card when local sign-in is blocked", () => {
  it("disables Sign in again and shows why instead of silently doing nothing", () => {
    const value = {
      ...turn([]),
      completed: { status: "error", ts: "2026-10-03T00:00:05Z" },
      work: [{ kind: "error", key: "e1", seq: 2, text: "Not logged in · Please run /login" }],
    } as unknown as Turn;
    const onSignIn = vi.fn();
    render(
      <TurnBlock
        turn={value}
        sessionId="s"
        stream={[]}
        working={false}
        signIn={{
          label: "Sign in again",
          onSignIn,
          disabledReason: "This session’s worktree was removed.",
        }}
      />,
    );
    const btn = screen.getByTestId("turn-failure-sign-in") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByTestId("turn-failure-sign-in-unavailable").getAttribute("title")).toBe("This session’s worktree was removed.");
    expect(screen.getByTestId("turn-failure-sign-in-note").textContent).toBe("This session’s worktree was removed.");
    fireEvent.click(btn);
    expect(onSignIn).not.toHaveBeenCalled();
  });
});

describe("HTTP 400 invalid_request smart failure card", () => {
  const makeFailedTurn = (key: string, seq: number, text: string, detail?: string): Turn =>
    ({
      key,
      seq,
      ts: "2026-12-21T00:00:00Z",
      prompt: { text: `prompt ${seq}`, images: [], ts: "2026-12-21T00:00:00Z", seq },
      completed: { seq: seq + 1, status: "error", ts: "2026-12-21T00:00:05Z", durationMs: 2000 },
      finalText: text,
      detail,
      work: [{ kind: "error", key: `e-${seq}`, seq: seq + 1, text, detail }],
      toolCount: 0,
      editedFiles: 0,
      live: false,
    }) as unknown as Turn;

  const makeOkTurn = (key: string, seq: number): Turn =>
    ({
      key,
      seq,
      ts: "2026-12-21T00:00:00Z",
      prompt: { text: `ok ${seq}`, images: [], ts: "2026-12-21T00:00:00Z", seq },
      completed: { seq: seq + 1, status: "ok", ts: "2026-12-21T00:00:02Z", durationMs: 1000 },
      work: [{ kind: "text", key: `a-${seq}`, seq: seq + 1, text: "Done." }],
      toolCount: 0,
      editedFiles: 0,
      live: false,
    }) as unknown as Turn;

  it("counts consecutive trailing HTTP 400 invalid_request failures cleanly", () => {
    const ok = makeOkTurn("t1", 1);
    const bad1 = makeFailedTurn("t2", 3, "INVALID_ARGUMENT (code 400): Request contains an invalid argument.");
    const bad2 = makeFailedTurn("t3", 5, "invalid_request_error: oversized parallel tool calls");
    const ctx = makeFailedTurn("t4", 7, "Prompt is too long");
    const other = makeFailedTurn("t5", 9, "Anthropic error: overloaded (529)");

    expect(countConsecutiveInvalidRequestFailures([])).toBe(0);
    expect(countConsecutiveInvalidRequestFailures([ok])).toBe(0);
    expect(countConsecutiveInvalidRequestFailures([ok, bad1])).toBe(1);
    expect(countConsecutiveInvalidRequestFailures([ok, bad1, bad2])).toBe(2);
    expect(countConsecutiveInvalidRequestFailures([bad1, ok, bad2])).toBe(1);
    expect(countConsecutiveInvalidRequestFailures([bad1, bad2, ctx])).toBe(0);
    expect(countConsecutiveInvalidRequestFailures([bad1, bad2, other])).toBe(0);
    expect(countConsecutiveInvalidRequestFailures([ok, bad1, bad2, ok], 2)).toBe(2);

    const compactedBad = {
      ...makeFailedTurn("t6", 11, "INVALID_ARGUMENT (code 400): Request contains an invalid argument."),
      work: [
        { kind: "compaction", key: "cmp-1", seq: 11, tokens: 12000 },
        { kind: "error", key: "e-11", seq: 12, text: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." },
      ],
    } as unknown as Turn;
    expect(countConsecutiveInvalidRequestFailures([bad1, compactedBad])).toBe(1);
  });

  it("warns about payload rejection and surfaces Compact now + Continue in a new chat ahead of Retry", () => {
    const failed = makeFailedTurn(
      "t-400",
      1,
      "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    );
    const onCompact = vi.fn();
    const onRetryInNewChat = vi.fn();
    const onRetry = vi.fn();
    render(
      <TurnBlock
        turn={failed}
        sessionId="s"
        stream={[]}
        working={false}
        onCompact={onCompact}
        onRetryInNewChat={onRetryInNewChat}
        onRetry={onRetry}
      />,
    );

    const card = screen.getByTestId("turn-failure");
    expect(card.getAttribute("data-invalid-request")).toBe("true");
    expect(card.getAttribute("data-repeated-invalid-request")).toBeNull();
    expect(card.textContent).toContain("The provider rejected this request payload (HTTP 400).");
    expect(screen.getByTestId("invalid-request-explanation").textContent).toContain("long conversation history");
    expect(screen.getByTestId("agent-said").textContent).toContain("INVALID_ARGUMENT (code 400)");
    expect(screen.queryByTestId("invalid-request-repeat-notice")).toBeNull();

    const buttons = within(card).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["Compact now", "Continue in a new chat", "Retry"]);

    fireEvent.click(within(card).getByRole("button", { name: "Compact now" }));
    expect(onCompact).toHaveBeenCalledOnce();
    fireEvent.click(within(card).getByRole("button", { name: "Continue in a new chat" }));
    expect(onRetryInNewChat).toHaveBeenCalledWith(failed);
    fireEvent.click(within(card).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(1);
  });

  it("elevates Continue in a new chat as the recommended primary action after 2+ consecutive HTTP 400 failures", () => {
    const failed = makeFailedTurn(
      "t-400-repeat",
      5,
      "Error 400: Request contains an invalid argument.",
    );
    const onCompact = vi.fn();
    const onRetryInNewChat = vi.fn();
    const onRetry = vi.fn();
    render(
      <TurnBlock
        turn={failed}
        sessionId="s"
        stream={[]}
        working={false}
        consecutiveInvalidRequestCount={2}
        onCompact={onCompact}
        onRetryInNewChat={onRetryInNewChat}
        onRetry={onRetry}
      />,
    );

    const card = screen.getByTestId("turn-failure");
    expect(card.getAttribute("data-invalid-request")).toBe("true");
    expect(card.getAttribute("data-repeated-invalid-request")).toBe("true");
    expect(screen.getByTestId("invalid-request-repeat-notice").textContent).toContain("2 consecutive turns failed with HTTP 400");

    const recommended = screen.getByTestId("invalid-request-continue-recommended");
    expect(recommended.getAttribute("data-recommended")).toBe("true");
    expect(recommended.textContent).toContain("Continue in a new chat");
    expect(recommended.textContent).toContain("Recommended");

    const buttons = within(card).getAllByRole("button");
    expect(buttons[0]).toBe(recommended);
    expect(buttons[1].textContent?.trim()).toBe("Compact now");
    expect(buttons[2].textContent?.trim()).toBe("Retry");

    fireEvent.click(recommended);
    expect(onRetryInNewChat).toHaveBeenCalledWith(failed);
    fireEvent.click(buttons[1]);
    expect(onCompact).toHaveBeenCalledOnce();
    fireEvent.click(buttons[2]);
    expect(onRetry).toHaveBeenCalledWith(5);
  });

  it("prefers dedicated onContinueInNewChat handoff callback over onRetryInNewChat on HTTP 400", () => {
    const failed = makeFailedTurn(
      "t-400-handoff",
      7,
      "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    );
    const onContinueInNewChat = vi.fn();
    const onRetryInNewChat = vi.fn();
    render(
      <TurnBlock
        turn={failed}
        sessionId="s"
        stream={[]}
        working={false}
        consecutiveInvalidRequestCount={2}
        onContinueInNewChat={onContinueInNewChat}
        onRetryInNewChat={onRetryInNewChat}
      />,
    );

    fireEvent.click(screen.getByTestId("invalid-request-continue-recommended"));
    expect(onContinueInNewChat).toHaveBeenCalledOnce();
    expect(onRetryInNewChat).not.toHaveBeenCalled();
  });
});

describe("mid-turn inline re-auth recovery and usage-limit auto-resume chip on FailureCard", () => {
  const makeAuthTurn = (key: string, seq: number, text: string, detail?: string): Turn =>
    ({
      key,
      seq,
      ts: "2026-12-22T00:00:00Z",
      prompt: { text: "Keep editing the patch", images: [], ts: "2026-12-22T00:00:00Z", seq },
      completed: { seq: seq + 1, status: "error", ts: "2026-12-22T00:00:05Z", durationMs: 1200 },
      finalText: text,
      detail,
      work: [{ kind: "error", key: `e-${seq}`, seq: seq + 1, text, detail }],
      toolCount: 0,
      editedFiles: 0,
    }) as unknown as Turn;

  it.each([
    ["HTTP 401 Unauthorized: session token revoked", "401"],
    ["authentication_failed: refresh rejected", "authentication_failed"],
    ["token_expired while streaming response", "token_expired"],
    ["signed_out: please authenticate again", "signed_out"],
  ])("surfaces 1-click inline Sign in & retry locally for %s without losing chat context", (errorText, expectedReason) => {
    const failed = makeAuthTurn("t-auth-local", 11, errorText);
    const onSignInAndRetry = vi.fn();
    render(
      <TurnBlock
        turn={failed}
        sessionId="s-local"
        tabId="tab-local"
        stream={[]}
        working={false}
        onRetry={vi.fn()}
        signIn={{ onSignInAndRetry }}
      />,
    );
    const card = screen.getByTestId("turn-failure");
    expect(card.getAttribute("data-mid-turn-auth")).toBe(expectedReason);
    const btn = screen.getByTestId("turn-failure-sign-in");
    expect(btn.textContent?.trim()).toBe("Sign in & retry");
    fireEvent.click(btn);
    expect(onSignInAndRetry).toHaveBeenCalledOnce();
    // Chat prompt remains intact on the turn block.
    expect(screen.getByText("Keep editing the patch")).toBeTruthy();
  });

  it("invokes pluggable remote auth-relay hook on remote mid-turn 401 and auto-retries on authentication", async () => {
    const failed = makeAuthTurn("t-auth-remote", 15, "API Error: status 401 Unauthorized", "token_expired");
    const onRetry = vi.fn();
    const onRemoteAuthRelay = vi.fn(async () => ({ status: "authenticated" as const }));
    render(
      <TurnBlock
        turn={failed}
        sessionId="s-remote"
        tabId="tab-remote"
        agent={{ id: "codex", name: "Codex" }}
        stream={[]}
        working={false}
        onRetry={onRetry}
        signIn={{
          remote: true,
          machineId: "machine-gpu-1",
          harness: "codex",
          onRemoteAuthRelay,
        }}
      />,
    );

    const btn = screen.getByTestId("turn-failure-sign-in");
    expect(btn.textContent?.trim()).toBe("Sign in & retry");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(onRemoteAuthRelay).toHaveBeenCalledWith({
        sessionId: "s-remote",
        tabId: "tab-remote",
        harness: "codex",
        machineId: "machine-gpu-1",
        reason: "token_expired",
        errorText: "API Error: status 401 Unauthorized",
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      });
      expect(onRetry).toHaveBeenCalledWith(15);
    });
    expect(screen.getByTestId("turn-failure-remote-auth-status").textContent).toContain("Remote sign-in verified");
  });

  it("renders live auto-resume countdown chip with Snooze, Cancel, and Switch account controls on FailureCard", () => {
    const now = Date.now();
    const failed = makeAuthTurn("t-usage-limit", 21, "Your plan's usage limit is reached.");
    const onSnooze = vi.fn();
    const onCancel = vi.fn();
    const onSwitchAccount = vi.fn();

    render(
      <TurnBlock
        turn={failed}
        sessionId="s-limit"
        tabId="tab-limit"
        stream={[]}
        working={false}
        autoResume={{
          entry: {
            sessionId: "s-limit",
            tabId: "tab-limit",
            dispatchId: "ar-turn-1",
            status: "armed",
            resetsAtMs: now + 8 * 60_000,
            resumeAtMs: now + 8 * 60_000,
            armedAtMs: now,
            updatedAtMs: now,
            window: "five_hour",
            capped: false,
            attemptsUsed: 0,
            maxAttempts: 3,
            snoozeCount: 0,
            isSwarmWorker: false,
          },
          onSnooze,
          onCancel,
          onSwitchAccount,
        }}
      />,
    );

    const chip = screen.getByTestId("turn-failure-auto-resume");
    expect(chip.textContent).toMatch(/Goes on at \d{1,2}:\d{2}/);
    fireEvent.click(screen.getByTestId("turn-auto-resume-snooze"));
    expect(onSnooze).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("turn-auto-resume-cancel"));
    expect(onCancel).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("turn-auto-resume-switch-account"));
    expect(onSwitchAccount).toHaveBeenCalledOnce();
  });
});

describe("a turn stamped by a computer whose clock runs ahead", () => {
  it("counts up from when it was first seen instead of standing at 0s", () => {
    vi.useFakeTimers();
    try {
      render(<TurnBlock turn={{ ...turn([]), live: true } as Turn} sessionId="s" stream={[]} working workingSince={Date.now() + 60_000} />);
      expect(screen.getByTestId("working-line").textContent).toBe("Working 0s");
      act(() => void vi.advanceTimersByTime(5_000));
      expect(screen.getByTestId("working-line").textContent).toBe("Working 5s");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cross-agent switch markers, remote Antigravity sign-in errors, and back-to-agent action (A5, A6, A11)", () => {
  it("detects and suppresses duplicate ProviderSwitchMarker on consecutive Retry turns (A6)", () => {
    const handoffText = withUserMessage(
      continuationPrompt({
        sessionId: "s-1",
        tabId: "tab-1",
        title: "Fix bug",
        cwd: "/repo",
        provider: "claude",
        providerSessionId: "orig",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: "hi",
        lastUpdate: "done",
        partialCapture: "User: hi",
      }, "focused"),
      "continue please",
    );
    const t1 = { ...turn([]), key: "t1", prompt: { text: handoffText, seq: 1 }, agent: "antigravity" } as unknown as Turn;
    const t2 = { ...turn([]), key: "t2", prompt: { text: handoffText, seq: 2 }, agent: "antigravity" } as unknown as Turn;

    expect(isDuplicateSwitchTurn([t1, t2], 0)).toBe(false);
    expect(isDuplicateSwitchTurn([t1, t2], 1)).toBe(true);

    const { rerender } = render(
      <TurnBlock turn={t1} sessionId="cloud:org-1:ws-1:s-1" stream={[]} working={false} agent={{ id: "antigravity", name: "Antigravity" }} />,
    );
    expect(screen.getByTestId("provider-switch-marker").textContent).toContain("Switched from Claude to Antigravity");

    rerender(
      <TurnBlock
        turn={t2}
        sessionId="cloud:org-1:ws-1:s-1"
        stream={[]}
        working={false}
        agent={{ id: "antigravity", name: "Antigravity" }}
        suppressSwitchMarker
      />,
    );
    expect(screen.queryByTestId("provider-switch-marker")).toBeNull();
    expect(screen.getByText("continue please")).toBeDefined();
  });

  it.each(["cloud:org-1:ws-1:s-1", "machine:m-1:p-1:s-1"])("shows friendly message and folded Details disclosure on remote Antigravity headless auth failure in %s (A5)", (sessionId) => {
    const failedTurn = {
      ...turn([]),
      key: "t-auth",
      completed: { status: "error", ts: "2026-10-03T00:00:01Z" },
      finalText: "No browser is available to complete login. Run `agy acp --login` in an interactive terminal.",
    } as unknown as Turn;

    render(
      <TurnBlock
        turn={failedTurn}
        sessionId={sessionId}
        stream={[]}
        working={false}
        agent={{ id: "antigravity", name: "Antigravity" }}
        signIn={{ harness: "antigravity", onSignInAndRetry: vi.fn() }}
      />,
    );

    const card = screen.getByTestId("turn-failure");
    expect(card.textContent).toContain("Antigravity isn't signed in on this workspace");
    const details = screen.getByTestId("turn-failure-details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("agy acp --login");
    expect(screen.getByTestId("turn-failure-sign-in")).toBeDefined();
  });

  it("shows friendly A5 message, folded Details, and invokes onSignInAndRetry for a raw cloud sessionId when remote=true", () => {
    const onSignInAndRetry = vi.fn();
    const failedTurn = {
      ...turn([]),
      key: "t-auth-raw-id",
      completed: { status: "error", ts: "2026-10-03T00:00:01Z" },
      finalText: "No browser is available to complete login. Run `agy acp --login` in an interactive terminal.",
    } as unknown as Turn;

    render(
      <TurnBlock
        turn={failedTurn}
        sessionId="s1"
        remote
        stream={[]}
        working={false}
        agent={{ id: "antigravity", name: "Antigravity" }}
        signIn={{ harness: "antigravity", onSignInAndRetry }}
      />,
    );

    const card = screen.getByTestId("turn-failure");
    expect(card.textContent).toContain("Antigravity isn't signed in on this workspace");
    const details = screen.getByTestId("turn-failure-details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("agy acp --login");
    const signInBtn = screen.getByTestId("turn-failure-sign-in");
    expect(signInBtn.textContent).toBe("Sign in & retry");
    fireEvent.click(signInBtn);
    expect(onSignInAndRetry).toHaveBeenCalledTimes(1);
  });

  it("renders Back to <Original Agent> button on failure card after a failed switch (A11)", () => {
    const onBack = vi.fn();
    const failedTurn = {
      ...turn([]),
      key: "t-fail",
      completed: { status: "error", ts: "2026-10-03T00:00:01Z" },
      finalText: "Agent failed to start",
    } as unknown as Turn;

    render(
      <TurnBlock
        turn={failedTurn}
        sessionId="cloud:org-1:ws-1:s-1"
        stream={[]}
        working={false}
        agent={{ id: "antigravity", name: "Antigravity" }}
        backToOriginalAgent={{ label: "Claude Code", onBack }}
      />,
    );

    const backBtn = screen.getByTestId("turn-failure-back-to-agent");
    expect(backBtn.textContent).toContain("Back to Claude Code");
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("terminalx-status hiding in chat", () => {
  it("hides terminalx-status blocks in settled and streaming replies while keeping prose visible", () => {
    const settled: Turn = {
      ...turn([]),
      work: [
        {
          kind: "text",
          key: "a-status",
          seq: 2,
          text: "Releasing 0.2.82 is fine.\n\n```terminalx-status\n{\"status\": \"blocked\", \"checks\": \"none\", \"summary\": \"Team resumed.\"}\n```",
        },
      ],
    };
    const { container, rerender } = render(
      <TurnBlock turn={settled} sessionId="s-status" stream={[]} working={false} />,
    );
    expect(container.textContent).toContain("Releasing 0.2.82 is fine.");
    expect(container.textContent).not.toContain("terminalx-status");
    expect(container.textContent).not.toContain('"status": "blocked"');

    // While streaming an incomplete status block, hide the trailing fence and JSON without flickering.
    const liveTurn = { ...turn([]), live: true } as Turn;
    rerender(
      <TurnBlock
        turn={liveTurn}
        sessionId="s-status"
        stream={[{
          kind: "text",
          ref: { messageId: "m-1", index: 0 },
          text: "Team is still working.\n\n```terminalx-status\n{\"status\": \"blocked\"",
          partialJson: "",
          done: false,
        }]}
        working
        progressing
      />,
    );
    expect(container.textContent).toContain("Team is still working.");
    expect(container.textContent).not.toContain("terminalx-status");
    expect(container.textContent).not.toContain("blocked");
  });
});
