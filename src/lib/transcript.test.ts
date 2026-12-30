import { describe, expect, it } from "vitest";
import { askAgentNote, buildTranscript, groupWork } from "./transcript";
import type { AgentEvent, Payload } from "@/types/events";

let seq = 0;
function ev(payload: Payload, extra: Partial<AgentEvent> = {}): AgentEvent {
  seq++;
  return {
    id: `e${seq}`,
    sessionId: "s",
    tabId: "t",
    harness: "claude",
    seq,
    ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    payload,
    ...extra,
  };
}

function toolStart(callId: string, name: string, input: unknown = {}): AgentEvent {
  return ev({ type: "tool_call_started", callId, name, toolType: "other", input, title: name });
}

function toolDone(callId: string): AgentEvent {
  return ev({ type: "tool_call_completed", callId, result: { text: "ok", isError: false } });
}

describe("buildTranscript", () => {
  it("drops saved task IDs containing escaped transcript output but keeps real tasks", () => {
    const live = { id: "conv/task-2", label: "Background task", kind: "background" };
    const snapshot = ev({
      type: "background_tasks_changed",
      tasks: [
        { ...live, id: "conv/task-1\\nTask Description: pnpm dev\\nLog output: ..." },
        { ...live, id: "conv/task-3\\nLog output: ..." }, live,
      ],
    }, { harness: "antigravity" });
    expect(buildTranscript([snapshot], false).tasks).toEqual([live]);
  });

  it("repairs saved task snapshots using the result that first registered each ID", () => {
    const task = (id: string) => ({ id, label: "Background task", kind: "background" });
    const report = (id: string) => `Tool is running as a background task with task id: ${id}\nTask Description: pnpm dev`;
    const snapshot = (...ids: string[]) => ev({ type: "background_tasks_changed", tasks: ids.map(task) });
    const done = (callId: string, text: string) => ev({ type: "tool_call_completed", callId, result: { text, isError: false } });
    const events = [
      toolStart("read", "Read"), snapshot("old"), done("read", report("old")),
      toolStart("run", "execute", { command: "pnpm dev" }), snapshot("old", "live"), done("run", report("live")),
      toolStart("cat", "execute", { command: "cat log" }), snapshot("old", "live", "copy"), done("cat", report("copy")),
      snapshot("old", "live", "copy", "native"),
      toolStart("reread", "Read"), done("reread", report("native")),
    ];
    expect(buildTranscript(events, false).tasks).toEqual([{ ...task("live"), label: "pnpm dev" }, task("native")]);
  });

  it.each([true, false])("does not reopen an answered Codex request when its duplicate arrives late, allowed=%s (PRO-160)", allowed => {
    const prompt = ev({ type: "user_message", text: "Run pwd", queued: false }, { harness: "codex" });
    const request = ev({ type: "permission_requested", requestId: "codex-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [
      { id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" },
    ] }, { harness: "codex" });
    const events = [prompt, request, ev(request.payload, { harness: "codex" })];
    expect(buildTranscript(events, true).pendingAsks).toHaveLength(1);
    expect(buildTranscript(events, true).pendingAsks[0].seq).toBe(request.seq);
    const decision = ev({ type: "permission_decided", requestId: "codex-request", allowed, label: allowed ? "Allowed" : "Denied", automatic: false }, { harness: "codex" });
    events.push(decision);
    expect(buildTranscript(events, true).pendingAsks).toHaveLength(0);
    events.push(ev(request.payload, { harness: "codex" }));
    expect(buildTranscript(events, true).pendingAsks).toHaveLength(0);
    events.push(ev(decision.payload, { harness: "codex" }));
    expect(buildTranscript(events, true).turns[0].work.filter(item => item.kind === "decision")).toHaveLength(1);
    // Identical commands with distinct request ids are still independent approvals.
    if (request.payload.type !== "permission_requested") throw new Error("expected a permission request");
    events.push(ev({ ...request.payload, requestId: "another-request" }, { harness: "codex" }));
    expect(buildTranscript(events, true).pendingAsks.map(ask => ask.requestId)).toEqual(["another-request"]);
  });

  // #667: what the agent (or its launch) last said rides under the error, and only under a failure.
  it("keeps the agent's own last line under a failed turn and under a launch error", () => {
    const said = "account/read failed during TUI bootstrap: account/read failed: workspace routing discovery unauthorized (401) (code -32603)";
    const t = buildTranscript([
      ev({ type: "user_message", text: "fix the build", queued: false }),
      ev({ type: "error", message: "The agent encountered an error. Review the conversation before continuing.", fatal: false, detail: "TerminalX requires Codex's --no-daemon option" }),
      ev({ type: "turn_completed", status: "error", finalText: "The agent is signed out, or its sign-in expired. Sign in again, then retry.", authFailed: true, detail: said }),
      ev({ type: "user_message", text: "again", queued: false }),
      ev({ type: "turn_completed", status: "ok", authFailed: false, detail: "never shown for a turn that worked" }),
    ], false);
    expect(t.turns[0].detail).toBe(said);
    expect(t.turns[0].work).toContainEqual(expect.objectContaining({ kind: "error", detail: "TerminalX requires Codex's --no-daemon option" }));
    expect(t.turns[1].detail).toBeUndefined();
    expect(t.authFailed).toBe(true);
  });

  it("puts a picture a tool made in the turn itself, where folding the tools does not hide it", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Make a portrait", queued: false }),
      toolStart("gen", "image_gen"),
      ev({ type: "tool_call_completed", callId: "gen", result: { text: "/g/one.png", isError: false, images: [{ url: "/g/one.png", mediaType: "image/png" }] } }),
      toolStart("read", "Bash"),
      toolDone("read"),
      ev({ type: "assistant_text", text: "Here it is." }),
    ], true);
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["tool", "media", "tool", "text"]);
    expect(t.turns[0].work[1]).toMatchObject({ kind: "media", paths: ["/g/one.png"] });
  });

  it("ignores harness prompts without splitting the current turn or abandoning its tools (#388)", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Run the task", queued: false }),
      toolStart("running", "Bash"),
      ev({ type: "user_message", text: "<task-notification><task-id>internal</task-id></task-notification>", queued: false }),
      ev({ type: "user_message", text: "<system-reminder>Internal reminder</system-reminder>", queued: true }),
      ev({ type: "assistant_text", text: "Still working" }),
    ], true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].prompt?.text).toBe("Run the task");
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["tool", "text"]);
    const call = t.turns[0].work[0];
    expect(call.kind === "tool" && call.call.abandoned).toBeUndefined();
  });

  it("shows a refused request's limit in the conversation, and keeps a warning out of it", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Go on", queued: false }),
      ev({ type: "rate_limited", status: "allowed_warning", resetsAt: 1_791_745_200_000, window: "seven_day", message: "Nearly there" }),
      ev({ type: "rate_limited", status: "rejected", resetsAt: 1_791_745_200_000, window: "seven_day", message: "Your plan's usage limit is reached." }),
    ], false);
    expect(t.turns[0].work).toEqual([expect.objectContaining({ kind: "error", text: "Your plan's usage limit is reached." })]);
    expect(t.rateLimit).toEqual({ status: "rejected", resetsAt: 1_791_745_200_000, window: "seven_day" });
  });

  it("removes nested and unfinished harness blocks while preserving surrounding user text", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Before <system-reminder source=\"cli\">secret <system-reminder>nested</system-reminder> more</system-reminder> after", queued: false }),
      ev({ type: "user_message", text: "Continue <task-notification>unfinished internal payload", queued: false }),
    ], false);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["Before  after", "Continue"]);
  });

  it("preserves literal harness tags in code examples and unrelated XML", () => {
    for (const text of [
      "Describe `<system-reminder>example</system-reminder>`.",
      "```xml\n<task-notification>example</task-notification>\n```",
      "~~~xml\n<system-reminder>example</system-reminder>\n~~~",
      "    <system-reminder>indented example</system-reminder>",
      "<custom-element>user content</custom-element>",
    ]) {
      expect(buildTranscript([ev({ type: "user_message", text, queued: false })], false).turns[0].prompt?.text).toBe(text);
    }
  });

  it("retains image-only prompts after removing a harness block and cleans attributed prompts", () => {
    const images = [{ url: "data:image/png;base64,example" }];
    const t = buildTranscript([
      ev({ type: "user_message", text: "<system-reminder>secret</system-reminder>", images, queued: false }),
      ev({ type: "user_message", text: '[TerminalX Effective User v1] {"authority":"host","userId":"me"}\nRequest\n<task-notification>secret</task-notification>', queued: false }),
    ], false);
    expect(t.turns[0].prompt).toMatchObject({ text: "", images });
    expect(t.turns[1].prompt?.text).toBe("Request");
  });

  it("drops legacy startup guesses on reload while keeping actual progress and other notices", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "implement this", queued: false }),
      ev({ type: "status", text: "The agent was slow to start; check that your message arrived." }),
      ev({ type: "assistant_text", text: "Editing the files" }),
      ev({ type: "status", text: "Session closed." }),
    ], false);
    expect(t.turns[0].work.filter(w => w.kind === "status").map(w => w.text)).toEqual(["Session closed."]);
    expect(t.turns[0].work.some(w => w.kind === "text" && w.text === "Editing the files")).toBe(true);
  });

  it("opens a turn at each prompt and closes it at turn_completed", () => {
    const events = [
      ev({ type: "user_message", text: "hi", queued: false }),
      ev({ type: "assistant_text", text: "hello" }),
      ev({ type: "turn_completed", status: "ok", authFailed: false, durationMs: 1200, finalText: "hello" }),
      ev({ type: "user_message", text: "again", queued: false }),
    ];
    const t = buildTranscript(events, true);
    expect(t.turns).toHaveLength(2);
    expect(t.turns.map((turn) => turn.ts)).toEqual([events[0].ts, events[3].ts]);
    expect(t.turns[0].completed?.status).toBe("ok");
    expect(t.turns[0].work.filter((w) => w.kind === "text")).toHaveLength(1); // finalText not duplicated
    expect(t.turns[1].live).toBe(true);
  });

  it("joins results by call id and marks abandoned calls when not live", () => {
    const events = [ev({ type: "user_message", text: "go", queued: false }), toolStart("a", "Read"), toolDone("a"), toolStart("b", "Bash")];
    const live = buildTranscript(events, true);
    const dead = buildTranscript(events, false);
    const bLive = live.turns[0].work.find((w) => w.kind === "tool" && w.call.callId === "b");
    const bDead = dead.turns[0].work.find((w) => w.kind === "tool" && w.call.callId === "b");
    expect(bLive?.kind === "tool" && bLive.call.abandoned).toBeFalsy();
    expect(bDead?.kind === "tool" && bDead.call.abandoned).toBe(true);
  });

  it("groups long runs of the same tool, and keeps a row per step in a short one", () => {
    const read = (id: string, seq: number) => ({ kind: "tool" as const, call: { callId: id, name: "Read", toolType: "file_read" as const, input: { file_path: id }, seq }, key: id });
    const items = groupWork([read("1", 1), read("2", 2), read("3", 3), read("4", 4), { kind: "text", text: "x", key: "t", seq: 5 }, read("5", 6), read("6", 7), read("7", 8)]);
    expect(items.map((item) => item.kind)).toEqual(["tool_group", "text", "tool", "tool", "tool"]);
  });

  // #775: why a card is up is the app's to say, apart from the agent's words; a call an agent's safety check held keeps a row that says so.
  it("keeps why a card is up apart from the agent's description, and a call its safety check held on a row of its own", () => {
    const reason = "Claude Code's safety check wants approval for this command. Full access doesn't cover commands it can't verify.";
    const command = 'a=("${(@f)$(printf "x\\ny")}"); echo ${#a}';
    const asked = buildTranscript([
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "permission_requested", requestId: "r1", toolUseId: "", toolName: "Bash", input: { command, description: "Split printf output into lines" }, description: "Split printf output into lines", reason, options: [] }),
    ], true);
    expect(asked.pendingAsks[0]).toMatchObject({ reason, description: "Split printf output into lines" });
    expect(askAgentNote(asked.pendingAsks[0])).toBe("Split printf output into lines");
    expect(askAgentNote({ input: { cmd: "pwd", justification: "Inspect the checkout" } })).toBe("Inspect the checkout");
    expect(askAgentNote({ input: { command: "ls", description: "  " } })).toBeNull();

    const held = ev({ type: "tool_call_completed", callId: "b", result: { text: "2", isError: false, safetyCheck: "Approved past Claude's dangerous-removal check" } });
    const work = buildTranscript([ev({ type: "user_message", text: "go", queued: false }), toolStart("a", "Bash", { command: "ls" }), toolDone("a"), toolStart("b", "Bash", { command }), held, toolStart("c", "Bash", { command: "pwd" }), toolDone("c")], true).turns[0].work;
    expect(groupWork(work).map((item) => item.kind)).toEqual(["tool", "tool", "tool"]);
    const row = groupWork(work)[1];
    expect(row.kind === "tool" && row.call.result?.safetyCheck).toBe("Approved past Claude's dangerous-removal check");
  });

  it("tracks pending asks until decided and folds queued prompts into the open turn", () => {
    const events = [
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "permission_requested", requestId: "r1", toolUseId: "x", toolName: "Bash", input: {}, options: [] }),
      ev({ type: "user_message", text: "and this", queued: true }),
    ];
    let t = buildTranscript(events, true);
    expect(t.pendingAsks).toHaveLength(1);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].work.some((w) => w.kind === "queued")).toBe(true);
    events.push(ev({ type: "permission_decided", requestId: "r1", allowed: true, label: "Allowed", automatic: false }));
    t = buildTranscript(events, true);
    expect(t.pendingAsks).toHaveLength(0);
  });

  // #250: a prompt typed into the agent's own terminal never passes through
  // the composer, so its event has the text and nothing else — no baseline,
  // no cwd, no images, not even `queued`, which older logs omit.
  it("draws a prompt that carries none of the composer's fields", () => {
    const typed = { type: "user_message", text: "typed in the terminal" } as Payload;
    const t = buildTranscript(
      [
        ev({ type: "user_message", text: "from the composer", queued: false, baseline: "abc", cwd: "/w" }),
        ev({ type: "assistant_text", text: "first" }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
        ev(typed),
        ev({ type: "assistant_text", text: "second" }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ],
      false,
    );
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["from the composer", "typed in the terminal"]);
    expect(t.turns[1].work.map((w) => w.kind === "text" && w.text)).toEqual(["second"]);
  });

  it("starts a turn at a prompt typed while another was running, as it does for a composer's", () => {
    const t = buildTranscript(
      [
        ev({ type: "user_message", text: "go", queued: false }),
        toolStart("a", "Bash"),
        ev({ type: "user_message", text: "and also this", queued: false }),
        toolDone("a"),
        ev({ type: "assistant_text", text: "both done" }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ],
      false,
    );
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["go", "and also this"]);
    expect(t.turns[1].completed?.status).toBe("ok");
  });

  it("makes a queued message the prompt of the turn it starts when the event says so", () => {
    const queued = [ev({ type: "user_message", text: "then this", queued: true }), ev({ type: "user_message", text: "and after that", queued: true })];
    const events = [
      ev({ type: "user_message", text: "go", queued: false }),
      queued[0],
      queued[1],
      ev({ type: "assistant_text", text: "done" }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
    ];
    // Still waiting: notes in the turn they are queued behind.
    let t = buildTranscript(events, true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].work.filter((w) => w.kind === "queued")).toHaveLength(2);

    // The agent took the first as its next prompt. No second `user_message`
    // says so; a `turn_started` naming it does.
    events.push(ev({ type: "turn_started", promptSeq: queued[0].seq }), ev({ type: "assistant_text", text: "on it" }), ev({ type: "turn_completed", status: "ok", authFailed: false }));
    t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["go", "then this"]);
    // The other now waits behind the turn the first started (#551), where it can still be sent now.
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["text"]);
    expect(t.turns[1].work.map((w) => (w.kind === "queued" ? `queued: ${w.text}` : w.kind))).toEqual(["queued: and after that", "text"]);
    expect(t.turns[1].prompt?.seq).toBe(queued[0].seq);
    expect(t.turns[1].ts).toBe(events[5].ts);

    // And then the second: each is moved by its own event, not by position.
    events.push(ev({ type: "turn_started", promptSeq: queued[1].seq }), ev({ type: "assistant_text", text: "that too" }));
    t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["go", "then this", "and after that"]);
    expect(t.turns[0].work.some((w) => w.kind === "queued")).toBe(false);
  });

  it("leaves a queued message where it is without that event, and ignores one that names nothing", () => {
    const t = buildTranscript(
      [
        ev({ type: "user_message", text: "go", queued: false }),
        ev({ type: "user_message", text: "taken mid-turn", queued: true }),
        ev({ type: "assistant_text", text: "both" }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
        // An older log's `turn_started`, and one whose message is not there.
        ev({ type: "turn_started" }),
        ev({ type: "turn_started", promptSeq: 99_999 }),
        ev({ type: "assistant_text", text: "a stray reply" }),
      ],
      false,
    );
    expect(t.turns).toHaveLength(2);
    // A log from before `prompt_absorbed` (#551) does not say it was taken, so it is shown as it was sent.
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["queued", "text"]);
    expect(t.turns[1].prompt).toBeUndefined();
  });

  it("leaves an older log's note taken mid-turn in the turn that read it when a later one starts the next turn", () => {
    const [taken, held] = [ev({ type: "user_message", text: "taken mid-turn", queued: true }), ev({ type: "user_message", text: "held to the end", queued: true })];
    const t = buildTranscript(
      [
        ev({ type: "user_message", text: "go", queued: false }),
        taken,
        held,
        ev({ type: "assistant_text", text: "done" }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
        ev({ type: "turn_started", promptSeq: held.seq }),
        ev({ type: "assistant_text", text: "and that" }),
      ],
      true,
    );
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["go", "held to the end"]);
    expect(t.turns[0].work.map((w) => (w.kind === "queued" ? `queued: ${w.text}` : w.kind))).toEqual(["queued: taken mid-turn", "text"]);
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["text"]);
  });

  it("keeps a queued message in the last turn waiting once that turn is over: it may yet start the next", () => {
    const queued = ev({ type: "user_message", text: "then this", queued: true });
    const events = [ev({ type: "user_message", text: "go", queued: false }), queued, ev({ type: "assistant_text", text: "done" }), ev({ type: "turn_completed", status: "ok", authFailed: false })];
    for (const live of [true, false]) expect(buildTranscript(events, live).turns[0].work.map((w) => w.kind)).toEqual(["queued", "text"]);
    events.push(ev({ type: "turn_started", promptSeq: queued.seq }));
    expect(buildTranscript(events, true).turns.map((turn) => turn.prompt?.text)).toEqual(["go", "then this"]);
  });

  // #551: the message reached the agent, and then went from the chat when the turn ended.
  it("makes a queued message the agent took mid-turn the reader's message, where it was taken, through the end of the turn", () => {
    const queued = ev({ type: "user_message", text: "use the staging config", queued: true, author: { userId: "u1", displayName: "Sam" } });
    const events = [ev({ type: "user_message", text: "go", queued: false }), toolStart("a", "Bash"), toolDone("a"), queued, toolStart("b", "Read"), toolDone("b")];
    const kinds = (t: ReturnType<typeof buildTranscript>) => t.turns[0].work.map((w) => w.kind);
    expect(kinds(buildTranscript(events, true))).toEqual(["tool", "queued", "tool"]);

    // The CLI delivered it with the next tool result.
    events.push(ev({ type: "prompt_absorbed", promptSeq: queued.seq }), ev({ type: "assistant_text", text: "switching to staging" }));
    let t = buildTranscript(events, true);
    expect(kinds(t)).toEqual(["tool", "tool", "message", "text"]);
    expect(t.turns[0].work[2]).toMatchObject({ kind: "message", text: "use the staging config", seq: queued.seq, author: { userId: "u1", displayName: "Sam" } });

    events.push(toolStart("c", "Bash"), toolDone("c"), ev({ type: "assistant_text", text: "done" }), ev({ type: "turn_completed", status: "ok", authFailed: false }));
    for (const live of [true, false]) {
      t = buildTranscript(events, live);
      expect(t.turns).toHaveLength(1);
      expect(t.turns[0].completed?.status).toBe("ok");
      expect(kinds(t)).toEqual(["tool", "tool", "message", "text", "tool", "text"]);
    }
  });

  it("draws a message sent now as the prompt of the turn typed for it, and the rest as they are taken", () => {
    const [first, second] = [ev({ type: "user_message", text: "first held", queued: true }), ev({ type: "user_message", text: "second held", queued: true })];
    const events = [ev({ type: "user_message", text: "go", queued: false }), toolStart("a", "Bash"), first, second, ev({ type: "turn_completed", status: "aborted", authFailed: false })];
    // "Send now" on the second: the stopped turn, and then the turn typed for it.
    events.push(ev({ type: "turn_started", promptSeq: second.seq }));
    let t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["go", "second held"]);
    expect(t.turns[1].live).toBe(true);
    // Sent before the one sent now, and still held: it waits behind the turn
    // typed for that one, where it can be sent now in its turn.
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["tool"]);
    expect(t.turns[1].work.map((w) => (w.kind === "queued" ? `queued: ${w.text}` : w.kind))).toEqual(["queued: first held"]);

    events.push(toolStart("b", "Read"), toolDone("b"), ev({ type: "prompt_absorbed", promptSeq: first.seq }), ev({ type: "assistant_text", text: "both" }), ev({ type: "turn_completed", status: "ok", authFailed: false }));
    t = buildTranscript(events, false);
    expect(t.turns[1].work.map((w) => (w.kind === "message" ? `message: ${w.text}` : w.kind))).toEqual(["tool", "message: first held", "text"]);
  });

  it("takes what was queued after a message moved to where the agent took it along with it (#540, #551)", () => {
    const goal = ev({ type: "user_message", text: "a goal for the work", queued: false });
    const after = ev({ type: "user_message", text: "and then this", queued: true });
    const events = [goal, ev({ type: "turn_started", startedBy: "Scheduled check" }), toolStart("date", "Bash"), after, ev({ type: "turn_completed", status: "ok", authFailed: false }), ev({ type: "turn_started", promptSeq: goal.seq })];
    const t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual([undefined, "a goal for the work"]);
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["status", "tool"]);
    expect(t.turns[1].live).toBe(true);
    expect(t.turns[1].work.map((w) => (w.kind === "queued" ? `queued: ${w.text}` : w.kind))).toEqual(["queued: and then this"]);
  });

  it("opens a visible continuation before a queued prompt echo arrives (#627)", () => {
    const queued = ev({ type: "user_message", text: "Please summarize progress before continuing.", queued: true });
    const events = [
      ev({ type: "user_message", text: "start", queued: false }), queued,
      ev({ type: "turn_completed", status: "aborted", authFailed: false }),
      ev({ type: "model_request_started" }),
    ];
    let transcript = buildTranscript(events, true);
    expect(transcript.turns).toHaveLength(2);
    expect(transcript.turns[0].completed?.status).toBe("aborted");
    expect(transcript.turns[1].live).toBe(true);
    expect(transcript.turns[1].completed).toBeUndefined();
    events.push(ev({ type: "turn_started", promptSeq: queued.seq }));
    transcript = buildTranscript(events, true);
    expect(transcript.turns).toHaveLength(2);
    expect(transcript.turns[1].prompt?.seq).toBe(queued.seq);
    expect(transcript.turns.flatMap((turn) => turn.work).filter((item) => item.kind === "queued")).toHaveLength(0);
  });

  it("ignores a taken message it holds no queued note for", () => {
    const prompt = ev({ type: "user_message", text: "go", queued: false });
    const t = buildTranscript([prompt, ev({ type: "prompt_absorbed", promptSeq: prompt.seq }), ev({ type: "prompt_absorbed", promptSeq: 99_999 }), ev({ type: "assistant_text", text: "ok" })], true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].prompt?.text).toBe("go");
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["text"]);
  });

  it.each(["/model x", "/effort high"])("separates scheduled work from unfinished %s (#566)", (command) => {
    const started = ev({ type: "turn_started", startedBy: "Scheduled check" });
    const events = [ev({ type: "user_message", text: command, queued: false }), ev({ type: "status", text: "Setting changed" }), started, toolStart("scheduled", "Bash")];
    const active = buildTranscript(events, true);
    expect(active.turns).toHaveLength(2);
    expect(active.turns[0].live).toBe(false);
    expect(active.turns[1].prompt).toBeUndefined();
    expect(active.workingSince).toBe(Date.parse(started.ts));
    events.push(toolDone("scheduled"), ev({ type: "assistant_text", text: "Scheduled report" }), ev({ type: "turn_completed", status: "ok", authFailed: false, durationMs: 12000 }));
    const { turns } = buildTranscript(events, false);
    expect(turns[0].work.map((w) => w.kind)).toEqual(["status"]);
    expect(turns[0].completed).toBeUndefined();
    expect(turns[1].work.map((w) => w.kind)).toEqual(["status", "tool", "text"]);
    expect(turns[1].completed?.durationMs).toBe(12000);
  });

  it("moves waiting prompts off a bare command and preserves their take order (#566)", () => {
    const first = ev({ type: "user_message", text: "first", queued: true });
    const second = ev({ type: "user_message", text: "second", queued: true });
    const events = [ev({ type: "user_message", text: "/model x", queued: false }), first, second, ev({ type: "turn_started", startedBy: "Scheduled check", initiatingPrompt: "Check the job" })];
    let t = buildTranscript(events, true);
    expect(t.turns[0].work).toEqual([]);
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["queued", "queued", "status"]);
    expect(t.turns[1].work[2]).toMatchObject({ initiatingPrompt: "Check the job" });
    events.push(ev({ type: "turn_completed", status: "ok", authFailed: false }), ev({ type: "turn_started", promptSeq: first.seq }));
    t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["/model x", undefined, "first"]);
    expect(t.turns[2].work).toMatchObject([{ kind: "queued", text: "second" }]);
  });

  it("does not treat a multiline reader prompt as a bare command (#566)", () => {
    const { turns } = buildTranscript([ev({ type: "user_message", text: "/review\n", queued: false }), ev({ type: "turn_started", startedBy: "A background task reported in" })], true);
    expect(turns).toHaveLength(1);
  });

  it("keeps a slash command with a pending model request in its running turn (#566)", () => {
    const { turns } = buildTranscript([ev({ type: "user_message", text: "/review", queued: false }), ev({ type: "model_request_started" }), ev({ type: "turn_started", startedBy: "A background task reported in" })], true);
    expect(turns).toHaveLength(1);
    expect(turns[0].prompt?.text).toBe("/review");
  });

  it("keeps a notification within genuinely running slash-command work (#566)", () => {
    const events = [ev({ type: "user_message", text: "/review", queued: false }), toolStart("review", "Read"), ev({ type: "turn_started", startedBy: "A background task reported in" }), toolDone("review")];
    const { turns } = buildTranscript(events, true);
    expect(turns).toHaveLength(1);
    expect(turns[0].toolCount).toBe(1);
    expect(turns[0].work[0]).toMatchObject({ kind: "tool", call: { abandoned: false, result: expect.anything() } });
  });

  // #540: a `/loop` check started by the agent, and a goal sent while it ran.
  // The terminal showed the check's report, then the goal, then the answer.
  it("draws a turn the agent started itself with no prompt, and a message queued behind it below its work", () => {
    const goal = ev({ type: "user_message", text: "a goal for the work", queued: true });
    const started = ev({ type: "turn_started", startedBy: "Scheduled check" });
    const events = [
      ev({ type: "user_message", text: "start", queued: false }),
      ev({ type: "assistant_text", text: "first" }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      started,
      toolStart("date", "Bash"),
      goal,
    ];
    let t = buildTranscript(events, true);
    expect(t.turns).toHaveLength(2);
    expect(t.turns[1].prompt).toBeUndefined();
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["status", "tool", "queued"]);
    expect(t.turns[1].work[0]).toMatchObject({ kind: "status", text: "Scheduled check" });
    expect(t.turns[1].live).toBe(true);
    expect(t.workingSince).toBe(Date.parse(started.ts));

    events.push(
      ev({ type: "assistant_text", text: "No decision is needed from you right now." }),
      ev({ type: "turn_completed", status: "ok", authFailed: false, durationMs: 12_000 }),
      ev({ type: "turn_started", promptSeq: goal.seq }),
      ev({ type: "assistant_text", text: "Checking the evaluator" }),
    );
    t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["start", undefined, "a goal for the work"]);
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["status", "tool", "text"]);
    expect(t.turns[1].completed?.durationMs).toBe(12_000);
    expect(t.turns[2].work.map((w) => w.kind === "text" && w.text)).toEqual(["Checking the evaluator"]);
  });

  it("keeps a message queued behind a turn it has not seen start out of that turn's prompt", () => {
    // The CLI's hook said it was working before its first record landed.
    const goal = ev({ type: "user_message", text: "a goal for the work", queued: true });
    const events = [
      ev({ type: "user_message", text: "start", queued: false }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      goal,
      ev({ type: "turn_started", startedBy: "Scheduled check" }),
      toolStart("date", "Bash"),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ev({ type: "turn_started", promptSeq: goal.seq }),
      ev({ type: "assistant_text", text: "on it" }),
    ];
    const t = buildTranscript(events, true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["start", undefined, "a goal for the work"]);
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["status", "tool"]);
  });

  it("moves a message drawn as a prompt to where the agent took it, below the work it did first", () => {
    // Sent as the agent began a turn of its own, before the app knew of it.
    const goal = ev({ type: "user_message", text: "a goal for the work", queued: false });
    const events = [
      goal,
      ev({ type: "turn_started", startedBy: "Scheduled check" }),
      toolStart("date", "Bash"),
      toolDone("date"),
      ev({ type: "assistant_text", text: "report" }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ev({ type: "turn_started", promptSeq: goal.seq }),
      ev({ type: "assistant_text", text: "answer" }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
    ];
    let t = buildTranscript(events, false);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual([undefined, "a goal for the work"]);
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["status", "tool", "text"]);
    expect(t.turns[0].completed?.status).toBe("ok");
    expect(t.turns[1].prompt?.seq).toBe(goal.seq);
    expect(t.turns[1].work.map((w) => w.kind === "text" && w.text)).toEqual(["answer"]);

    // Taken mid-turn, the work before it stays where it was, apart from it.
    t = buildTranscript([goal, toolStart("ls", "Bash"), ev({ type: "turn_started", promptSeq: goal.seq }), ev({ type: "assistant_text", text: "answer" })], true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual([undefined, "a goal for the work"]);
    expect(t.turns[0].work.map((w) => w.kind)).toEqual(["tool"]);
    expect(t.turns[1].work.map((w) => w.kind)).toEqual(["text"]);
  });

  it("drops a turn that only ever held the message it moves", () => {
    const goal = ev({ type: "user_message", text: "then this", queued: true });
    const t = buildTranscript(
      [
        goal,
        ev({ type: "user_message", text: "typed in the terminal", queued: false }),
        ev({ type: "turn_completed", status: "ok", authFailed: false }),
        ev({ type: "turn_started", promptSeq: goal.seq }),
      ],
      false,
    );
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["typed in the terminal", "then this"]);
  });

  it("reads context occupancy off the latest reading", () => {
    const events = [
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "usage_update", contextUsed: 1000, contextMax: 200000 }),
      ev({ type: "turn_completed", status: "ok", authFailed: false, usage: { contextUsed: 5000, contextMax: 200000 } }),
    ];
    const t = buildTranscript(events, false);
    expect(t.contextUsed).toBe(5000);
    expect(t.contextMax).toBe(200000);
  });

  it("replays a context window change after a completed turn", () => {
    const usage = { contextUsed: 44_455, contextMax: 1_000_000 };
    const t = buildTranscript([
      ev({ type: "turn_completed", status: "ok", authFailed: false, usage }),
      ev({ type: "context_window_changed", contextMax: 200_000 }),
    ], false);
    expect(t.contextUsed).toBe(44_455);
    expect(t.contextMax).toBe(200_000);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].usage).toEqual(usage);
  });

  it("keeps the model the agent last said it ran", () => {
    const events = [
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "usage_update", contextUsed: 1000, model: "claude-opus-5" }),
      ev({ type: "usage_update", contextUsed: 2000 }),
      ev({ type: "usage_update", contextUsed: 3000, model: "claude-opus-5-5" }),
    ];
    expect(buildTranscript(events, true).model).toBe("claude-opus-5-5");
    expect(buildTranscript(events.slice(0, 1), true).model).toBeUndefined();
  });

  // PRO-84: a runtime that restarted three times left the same notice three times in one turn.
  it("leaves every other repeated notice alone, as in a local session", () => {
    const events = [ev({ type: "user_message", text: "go", queued: false }), ev({ type: "status", text: "Retrying" }), ev({ type: "status", text: "Retrying" })];
    expect(buildTranscript(events, false).turns[0].work.map((item) => item.kind)).toEqual(["status", "status"]);
  });

  it("shows the restart notice repeated back to back once, and again after something else happened", () => {
    const notice = "The workspace runtime restarted and the agent process running this turn ended.";
    const events = [
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "status", text: notice }),
      ev({ type: "status", text: notice }),
      ev({ type: "status", text: notice }),
      ev({ type: "assistant_text", text: "back" }),
      ev({ type: "status", text: notice }),
    ];
    const work = buildTranscript(events, false).turns[0].work;
    expect(work.map((item) => item.kind)).toEqual(["status", "text", "status"]);
  });

  // Older apps wrote this line each time a stop was asked for again, hundreds of times into one log.
  const closed = "Session closed. Untracked or remote commands may still be running; verify their outcome before continuing.";
  const closings = (events: AgentEvent[]) => buildTranscript(events, false).turns.map((turn) => turn.work.filter((item) => item.kind === "status").length);

  it("shows a session's closing written again and again once, whether a turn was open or had ended", () => {
    const again = () => Array.from({ length: 300 }, () => ev({ type: "status", text: closed }));
    expect(closings([ev({ type: "user_message", text: "go", queued: false }), ...again()])).toEqual([1]);
    const ended = closings([ev({ type: "user_message", text: "go", queued: false }), ev({ type: "assistant_text", text: "done" }), ev({ type: "turn_completed", status: "ok", authFailed: false }), ...again()]);
    expect(ended.reduce((sum, count) => sum + count, 0)).toBe(1);
  });

  it("shows a second closing after something else happened", () => {
    expect(closings([
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "status", text: closed }),
      ev({ type: "status", text: closed }),
      ev({ type: "user_message", text: "go on", queued: false }),
      ev({ type: "status", text: closed }),
    ])).toEqual([1, 1]);
  });

  // How Claude Code 2.1.300 opens the summary it writes when it compacts (#524).
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n   Open an issue for the banner.";

  it("draws a compaction's summary under the compaction line, never as a prompt (#524)", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Open an issue for the banner", queued: false }),
      ev({ type: "assistant_text", text: "Opened #523." }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      // Compacted while idle: nothing was running.
      ev({ type: "context_compacted", preTokens: 219942, postTokens: 13790 }),
      ev({ type: "compaction_summary", text: summary }),
      ev({ type: "user_message", text: "How is it going?", queued: false }),
    ], true);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["Open an issue for the banner", undefined, "How is it going?"]);
    expect(t.turns[1].work).toEqual([{ kind: "compaction", preTokens: 219942, postTokens: 13790, summary, key: expect.any(String), seq: expect.any(Number) }]);
    expect(t.contextUsed).toBe(13790);
  });

  it("keeps a summary in the turn it was compacted in, and a summary with no compaction before it still draws one line", () => {
    const midTurn = buildTranscript([
      ev({ type: "user_message", text: "Run the suite", queued: false }),
      toolStart("c1", "Bash"),
      toolDone("c1"),
      ev({ type: "context_compacted", preTokens: 967378, postTokens: 23550 }),
      ev({ type: "compaction_summary", text: summary }),
      ev({ type: "assistant_text", text: "The suite passes." }),
    ], true);
    expect(midTurn.turns).toHaveLength(1);
    expect(midTurn.turns[0].work.map((item) => item.kind === "compaction" ? `compaction:${item.summary === summary}` : item.kind)).toEqual(["tool", "compaction:true", "text"]);

    // A second compaction's summary is its own, not the first one's.
    const twice = buildTranscript([
      ev({ type: "context_compacted", preTokens: 2 }),
      ev({ type: "compaction_summary", text: "first" }),
      ev({ type: "context_compacted", preTokens: 3 }),
      ev({ type: "compaction_summary", text: "second" }),
      ev({ type: "compaction_summary", text: "no compaction of its own" }),
    ], false);
    const lines = twice.turns.flatMap((turn) => turn.work).map((item) => item.kind === "compaction" && [item.preTokens, item.summary]);
    expect(lines).toEqual([[2, "first"], [3, "second"], [undefined, "no compaction of its own"]]);
  });

  it("folds a summary an older log holds as a prompt under the compaction it follows", () => {
    const t = buildTranscript([
      ev({ type: "user_message", text: "Open an issue for the banner", queued: false }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ev({ type: "context_compacted", preTokens: 219942, postTokens: 13790 }),
      ev({ type: "user_message", text: summary, queued: false, cwd: "/repo" }),
      ev({ type: "recovery", kind: "timeout" }),
    ], false);
    expect(t.turns.map((turn) => turn.prompt?.text)).toEqual(["Open an issue for the banner", undefined]);
    expect(t.turns[1].work).toEqual([expect.objectContaining({ kind: "compaction", summary })]);

    // A recovery that was standing is cleared as the summary is taken for a prompt, between the two.
    const cleared = buildTranscript([
      ev({ type: "recovery", kind: "failed" }),
      ev({ type: "context_compacted", preTokens: 219942, postTokens: 13790 }),
      ev({ type: "recovery", kind: null }),
      ev({ type: "user_message", text: summary, queued: false }),
    ], false);
    expect(cleared.turns.map((turn) => turn.prompt?.text)).toEqual([undefined]);
    expect(cleared.turns[0].work).toEqual([expect.objectContaining({ kind: "compaction", summary })]);
  });

  it("leaves a prompt with a named sender alone even straight after a compaction", () => {
    const author = { userId: "alice", displayName: "Alice" };
    const t = buildTranscript([
      ev({ type: "context_compacted", preTokens: 1 }),
      ev({ type: "user_message", text: summary, queued: false, author }),
    ], false);
    expect(t.turns.map((turn) => turn.prompt)).toEqual([undefined, expect.objectContaining({ author, text: summary })]);
  });

  it("leaves the same words alone where the reader sent them: pasted into a prompt, or queued", () => {
    const pasted = buildTranscript([ev({ type: "user_message", text: summary, queued: false })], false);
    expect(pasted.turns[0].prompt?.text).toBe(summary);
    const later = buildTranscript([
      ev({ type: "context_compacted", preTokens: 1 }),
      ev({ type: "assistant_text", text: "Picked up where it left off." }),
      ev({ type: "user_message", text: summary, queued: false }),
    ], false);
    expect(later.turns.map((turn) => turn.prompt?.text)).toEqual([undefined, summary]);
    const queued = buildTranscript([
      ev({ type: "user_message", text: "go", queued: false }),
      ev({ type: "context_compacted", preTokens: 1 }),
      ev({ type: "user_message", text: summary, queued: true }),
    ], true);
    expect(queued.turns[0].work.map((item) => item.kind)).toEqual(["compaction", "queued"]);
  });
});

// Source-derived lifecycle integration controls; no provider execution/fixtures.
type WithoutScope<T> = T extends unknown ? Omit<T, "scope"> : never;
type LifecycleObservation = WithoutScope<import("@/types/events").CompactionEvidence>;
describe("scoped compaction projection (#644)", () => {
  const scope = { sessionId: "s", tabId: "t", conversationId: null, provider: "claude", threadId: "thread", subagentId: null };
  const lifecycle = (observation: LifecycleObservation, extra: object = {}) =>
    ev({ type: "context_compaction_lifecycle", evidence: { ...observation, scope }, persisted: true, confirmedStart: true, ...extra });
  const opened = () => lifecycle({ type: "connection_opened", generation: 1 });
  const started = () => lifecycle({ type: "item_started", generation: 1, turnId: "turn", itemId: "item" });
  const completed = () => lifecycle({ type: "item_completed", generation: 1, turnId: "turn", itemId: "item" });
  const rows = (events: AgentEvent[], known = true) => buildTranscript(events, false, { compactionContinuityKnown: known });
  const operations = (t: ReturnType<typeof rows>) => t.turns.flatMap(turn => turn.work).filter(w => w.kind === "compaction");

  it("shows confirmed work independently of turn busy, then retains one completion during continuation", () => {
    const events = [opened(), started()];
    expect(rows(events).compacting).toBe(true);
    const done = rows([...events, completed(), ev({ type: "assistant_text", text: "Continuing" })]);
    expect(done.compacting).toBe(false);
    expect(operations(done)).toHaveLength(1);
    expect(operations(done)[0].lifecycle?.state).toBe("completed");
    expect(done.turns.every(t => !t.prompt)).toBe(true);
  });

  it("does not animate an unqualified start or an unresolved replay after continuity loss", () => {
    const start = started();
    expect(rows([opened(), { ...start, payload: { ...start.payload, confirmedStart: false } as Payload }]).compacting).toBe(false);
    const replay = rows([opened(), start], false);
    expect(replay.compacting).toBe(false);
    expect(operations(replay)[0].lifecycle?.state).toBe("unknown");
    expect(rows([ev({ type: "context_compaction_started" })]).compacting).toBe(false);
  });

  it("distinguishes retry, owning-turn interruption and append uncertainty", () => {
    const events = [opened(), started()];
    const retry = lifecycle({ type: "turn_error", generation: 1, turnId: "turn", willRetry: true });
    expect(rows([...events, retry]).compacting).toBe(true);
    const interrupted = lifecycle({ type: "turn_ended", generation: 1, turnId: "turn", outcome: "interrupted" });
    const stopped = rows([...events, retry, interrupted]);
    expect(operations(stopped)[0].lifecycle).toMatchObject({ state: "stopped", stoppedBy: "interrupted" });
    const lost = lifecycle({ type: "continuity_lost", generation: 1, reason: "disconnected" }, { persisted: false });
    expect(operations(rows([...events, lost]))[0]).toMatchObject({ uncertain: true, lifecycle: { state: "unknown" } });
  });

  it("replays the observed nonretrying error then failed terminal as stopped compaction", () => {
    const events = [opened(), started(),
      lifecycle({ type: "turn_error", generation: 1, turnId: "turn", willRetry: false }),
      lifecycle({ type: "turn_ended", generation: 1, turnId: "turn", outcome: "failed" }),
    ];
    const replay = rows(events);
    expect(replay.compacting).toBe(false);
    expect(operations(replay)).toHaveLength(1);
    expect(operations(replay)[0].lifecycle).toMatchObject({ state: "stopped", stoppedBy: "failed" });
    expect(replay.turns).toHaveLength(1);
    expect(replay.turns[0].prompt).toBeUndefined();
  });

  it("deduplicates completion without start and rejects stale starts and other scopes", () => {
    const completion = completed();
    const done = rows([opened(), completion, completion, started()]);
    expect(done.compacting).toBe(false);
    expect(operations(done)).toHaveLength(1);
    expect(rows([opened(), started()], true).turns).toHaveLength(1);
    expect(buildTranscript([opened(), started()], true, { conversationId: "other" }).compacting).toBe(false);
    const subagentEvents = [opened(), started()].map(e => ({ ...e, subagent: { id: "child" } }));
    expect(rows(subagentEvents).compacting).toBe(false);
  });

  it("keeps a completed summary as system information without a prompt (#524/#566)", () => {
    const t = rows([opened(), completed(), ev({ type: "compaction_summary", text: "Kept context" })]);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].prompt).toBeUndefined();
    expect(operations(t)[0].summary).toBe("Kept context");
  });
});

// #722: a queued message typed into an input box that held the previous prompt, as Claude Code put it back there.
describe("a message on its way to the agent", () => {
  const FIRST = "…so I want you to understand this scenario and create a proper issue with expected behavior";
  const QUEUED = "and same is happening when I am clicking any of the old sessions related that toolquant.";
  const SPLICED = `…so I want you to ${QUEUED}`;
  const said = (t: ReturnType<typeof buildTranscript>) =>
    t.turns.flatMap((turn) => [
      ...(turn.prompt ? [turn.prompt.text] : []),
      ...turn.work.flatMap((item) => (item.kind === "message" || item.kind === "queued" ? [item.text] : [])),
    ]);

  it("shows the prompt the agent received once, the dropped one as replaced, and no queued message left", () => {
    const first = ev({ type: "user_message", text: FIRST, queued: false });
    const queued = ev({ type: "user_message", text: QUEUED, queued: true });
    const t = buildTranscript([
      first,
      queued,
      ev({ type: "prompt_replaced", promptSeq: first.seq }),
      ev({ type: "prompt_changed", promptSeq: queued.seq, text: SPLICED }),
      ev({ type: "turn_started", promptSeq: queued.seq }),
      ev({ type: "assistant_text", text: "Filed it." }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
    ], false);
    expect(said(t)).toEqual([FIRST, SPLICED]);
    expect(t.turns[0].prompt).toMatchObject({ text: FIRST, replaced: true, seq: first.seq });
    expect(t.turns[0].prompt?.sent).toBeUndefined();
    expect(t.turns[1].prompt).toMatchObject({ text: SPLICED, sent: QUEUED, seq: queued.seq });
    expect(t.turns[1].prompt?.replaced).toBeUndefined();
    expect(t.turns.some((turn) => turn.work.some((item) => item.kind === "queued"))).toBe(false);
  });

  it("shows a prompt that took the place of a dropped one as its own message, and the dropped one as never answered", () => {
    const first = ev({ type: "user_message", text: "deploy to staging", queued: false });
    const t = buildTranscript([
      first,
      ev({ type: "prompt_replaced", promptSeq: first.seq }),
      // Typed into the terminal instead: the transcript's record is its only message.
      ev({ type: "user_message", text: "deploy to production", queued: false }),
      ev({ type: "assistant_text", text: "Deploying to production." }),
    ], true);
    expect(said(t)).toEqual(["deploy to staging", "deploy to production"]);
    expect(t.turns[0].prompt?.replaced).toBe(true);
    expect(t.turns[0].work).toEqual([]);
    expect(t.turns[1].prompt?.replaced).toBeUndefined();
  });

  it("clears a queued message the agent took inside a longer prompt mid-turn, showing what it received", () => {
    const queued = ev({ type: "user_message", text: "also check the tests", queued: true });
    const t = buildTranscript([
      ev({ type: "user_message", text: "fix the build", queued: false }),
      queued,
      ev({ type: "prompt_changed", promptSeq: queued.seq, text: "half typed also check the tests" }),
      ev({ type: "prompt_absorbed", promptSeq: queued.seq }),
      ev({ type: "assistant_text", text: "Checking." }),
    ], true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].work.filter((item) => item.kind === "queued")).toEqual([]);
    expect(t.turns[0].work).toContainEqual(expect.objectContaining({ kind: "message", text: "half typed also check the tests", sent: "also check the tests", seq: queued.seq }));
  });

  it("says a message is waiting on the agent's input box until it goes in, wherever it is drawn", () => {
    const prompt = ev({ type: "user_message", text: "run it", queued: false });
    const queued = ev({ type: "user_message", text: "and then lint", queued: true });
    const waiting = [prompt, queued, ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: true }), ev({ type: "input_occupied", promptSeq: queued.seq, occupied: true })];
    let t = buildTranscript(waiting, true);
    expect(t.turns[0].prompt?.inputOccupied).toBe(true);
    expect(t.turns[0].work).toContainEqual(expect.objectContaining({ kind: "queued", seq: queued.seq, inputOccupied: true }));
    t = buildTranscript([...waiting, ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: false }), ev({ type: "input_occupied", promptSeq: queued.seq, occupied: false })], true);
    expect(t.turns[0].prompt?.inputOccupied).toBeUndefined();
    expect(t.turns[0].work).toContainEqual(expect.objectContaining({ kind: "queued", seq: queued.seq, inputOccupied: undefined }));
  });

  it("says when what is in the way is a question the agent drew in place of its box (PRO-462)", () => {
    const prompt = ev({ type: "user_message", text: "hello", queued: false });
    const asked = [prompt, ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: true, choice: true })];
    let t = buildTranscript(asked, true);
    expect(t.turns[0].prompt).toMatchObject({ inputOccupied: true, inputChoice: true });
    // Answered, with text left in the box: the message waits on that instead.
    t = buildTranscript([...asked, ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: true })], true);
    expect(t.turns[0].prompt?.inputOccupied).toBe(true);
    expect(t.turns[0].prompt?.inputChoice).toBeUndefined();
    t = buildTranscript([...asked, ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: false })], true);
    expect(t.turns[0].prompt?.inputOccupied).toBeUndefined();
    expect(t.turns[0].prompt?.inputChoice).toBeUndefined();
  });
});

// #722, review 1: a message stopped while it waited on the input box, and messages the agent received as one prompt.
describe("a message that never went, or went with others", () => {
  it("marks a message withdrawn while it waited on the input box, wherever it is drawn", () => {
    const prompt = ev({ type: "user_message", text: "run it", queued: false });
    const queued = ev({ type: "user_message", text: "and lint", queued: true });
    const t = buildTranscript([
      prompt,
      queued,
      ev({ type: "input_occupied", promptSeq: prompt.seq, occupied: true }),
      ev({ type: "input_occupied", promptSeq: queued.seq, occupied: true }),
      ev({ type: "prompt_withdrawn", promptSeq: prompt.seq }),
      ev({ type: "input_occupied", promptSeq: queued.seq, occupied: false }),
      ev({ type: "prompt_withdrawn", promptSeq: queued.seq }),
      ev({ type: "turn_completed", status: "aborted", authFailed: false }),
    ], true);
    expect(t.turns[0].prompt).toMatchObject({ text: "run it", withdrawn: true });
    expect(t.turns[0].prompt?.inputOccupied).toBeUndefined();
    expect(t.turns[0].work).toContainEqual(expect.objectContaining({ kind: "queued", seq: queued.seq, withdrawn: true }));
  });

  it("folds a message the agent received inside another's prompt into that one, keeping what was sent", () => {
    const first = ev({ type: "user_message", text: "fix the build", queued: false });
    const lint = ev({ type: "user_message", text: "also lint", queued: true });
    const tests = ev({ type: "user_message", text: "and run the tests", queued: true });
    const t = buildTranscript([
      first,
      lint,
      tests,
      ev({ type: "assistant_text", text: "Fixed." }),
      ev({ type: "turn_completed", status: "ok", authFailed: false }),
      ev({ type: "prompt_changed", promptSeq: lint.seq, text: "half typed also lint and run the tests" }),
      ev({ type: "turn_started", promptSeq: lint.seq }),
      ev({ type: "prompt_joined", promptSeq: tests.seq, intoSeq: lint.seq }),
      ev({ type: "assistant_text", text: "Linted and tested." }),
    ], true);
    expect(t.turns).toHaveLength(2);
    expect(t.turns[1].prompt).toMatchObject({ text: "half typed also lint and run the tests", sent: "also lint\n\nand run the tests", seq: lint.seq });
    const drawn = t.turns.flatMap((turn) => turn.work.filter((item) => item.kind === "queued" || item.kind === "message"));
    expect(drawn).toEqual([]);
  });

  it("shows a message held and delivered again as itself once", () => {
    const first = ev({ type: "user_message", text: "run the tests", queued: true });
    const again = ev({ type: "user_message", text: "run the tests", queued: false });
    const t = buildTranscript([first, again, ev({ type: "prompt_joined", promptSeq: first.seq, intoSeq: again.seq })], true);
    const prompts = t.turns.map((turn) => turn.prompt).filter(Boolean);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ seq: again.seq, text: "run the tests" });
    expect(prompts[0]?.sent).toBeUndefined();
    expect(t.turns.flatMap((turn) => turn.work.filter((item) => item.kind === "queued" || item.kind === "message"))).toEqual([]);
  });

  it("drops a turn that only ever held the folded message", () => {
    const first = ev({ type: "user_message", text: "also lint", queued: false });
    const second = ev({ type: "user_message", text: "and run the tests", queued: false });
    const t = buildTranscript([
      first,
      second,
      ev({ type: "prompt_changed", promptSeq: first.seq, text: "also lint and run the tests" }),
      ev({ type: "prompt_joined", promptSeq: second.seq, intoSeq: first.seq }),
    ], true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].prompt).toMatchObject({ seq: first.seq, sent: "also lint\n\nand run the tests" });
  });

  it("drops an empty aborted turn when its withdrawn prompt is joined into a resumed held-queue send", () => {
    const first = ev({ type: "user_message", text: "review the PRs", queued: false });
    const resumed = ev({ type: "user_message", text: "review the PRs", queued: false });
    const t = buildTranscript([
      first,
      ev({ type: "turn_completed", status: "aborted", authFailed: false, durationMs: 26_000 }),
      ev({ type: "prompt_withdrawn", promptSeq: first.seq }),
      resumed,
      ev({ type: "prompt_joined", promptSeq: first.seq, intoSeq: resumed.seq }),
    ], true);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0].prompt).toMatchObject({ seq: resumed.seq, text: "review the PRs" });
    expect(t.turns[0].completed).toBeUndefined();
  });
});

it("preserves completed usage and the turn's model across later model changes and replay", () => {
  const usage = { inputTokens: 100, outputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 20, costUsd: 0.04, model: "claude-sonnet-4-6" };
  const events = [
    ev({ type: "user_message", text: "work", queued: false }),
    ev({ type: "usage_update", contextUsed: 90000, contextMax: 100000, model: usage.model }),
    ev({ type: "context_compacted", preTokens: 90000, postTokens: 12000 }),
    ev({ type: "turn_completed", status: "ok", authFailed: false, durationMs: 2000, usage }),
    ev({ type: "usage_update", model: "claude-opus-4-6" }),
  ];
  const transcript = buildTranscript(events, false);
  expect(transcript.contextUsed).toBe(12000);
  expect(transcript.turns[0].usage).toEqual(usage);
  expect(transcript.turns[0].model).toBe(usage.model);
  expect(transcript.turns[0].agent).toBe(events[0].harness);
  const replay = buildTranscript(events.filter((event) => event.payload.type !== "usage_update"), false);
  expect(replay.turns[0].usage).toEqual(usage);
  expect(replay.turns[0].model).toBe(usage.model);
  expect(replay.model).toBe(usage.model);
});

it("does not duplicate streaming tool triplets or falsely trigger Bash tool_group inflation", () => {
  const events: AgentEvent[] = [
    ev({ type: "user_message", text: "Run audit", queued: false }),
    // Two distinct Bash calls, each emitting 3 tool_call_started updates (empty -> args -> final) before completion.
    ev({ type: "tool_call_started", callId: "b1", name: "Bash", toolType: "shell", input: {} }),
    ev({ type: "tool_call_started", callId: "b1", name: "Bash", toolType: "shell", input: { command: "git status" } }),
    ev({ type: "tool_call_started", callId: "b1", name: "Bash", toolType: "shell", input: { command: "git status" } }),
    ev({ type: "tool_call_completed", callId: "b1", result: { text: "clean", isError: false, exitCode: 0 } }),
    ev({ type: "tool_call_started", callId: "b2", name: "Bash", toolType: "shell", input: {} }),
    ev({ type: "tool_call_started", callId: "b2", name: "Bash", toolType: "shell", input: { command: "ls -la" } }),
    ev({ type: "tool_call_started", callId: "b2", name: "Bash", toolType: "shell", input: { command: "ls -la" } }),
    ev({ type: "tool_call_completed", callId: "b2", result: { text: "src", isError: false, exitCode: 0 } }),
    // Subagent Agent tool call emitting 3 starts before result.
    ev({ type: "tool_call_started", callId: "ag1", name: "Agent", toolType: "subagent_spawn", input: {} }),
    ev({ type: "tool_call_started", callId: "ag1", name: "Agent", toolType: "subagent_spawn", input: { subagent_type: "general-purpose", description: "Frontend sweep" } }),
    ev({ type: "tool_call_started", callId: "ag1", name: "Agent", toolType: "subagent_spawn", input: { subagent_type: "general-purpose", description: "Frontend sweep" } }),
    ev({ type: "tool_call_completed", callId: "ag1", result: { text: "done", isError: false } }),
  ];

  const t = buildTranscript(events, true);
  expect(t.turns).toHaveLength(1);
  // 2 Bash + 1 Agent = 3 tools (never 9, and never inflated into a 6-command tool_group).
  expect(t.turns[0].toolCount).toBe(3);
  expect(t.turns[0].work.map((w) => w.kind)).toEqual(["tool", "tool", "tool"]);
  expect(t.turns[0].work.every((w) => w.kind === "tool" && Boolean(w.call.result))).toBe(true);
});
