import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, Goal, Payload, Question } from "./events";
import { buildTranscript, compactionStatus, ConversationView, conversationEvents, cutOffByRestart, isAppendOnlyContinuation, questionAnswers, questionsLabel, lateAnswer, replaceUsageEventInPlace, serializeTranscriptMarkdown, stepsForLiveTurn, toggleQuestionChoice, TranscriptReducer, withoutStatusBlock, type QuestionChoices, type Turn, type WorkItem } from "./transcript";
import { RECOVERY_PROMPT, recoveryFromEvents } from "./recovery";
import { EMPTY_HELD_QUEUE, heldQueueFrom, type HeldQueue } from "./heldQueue";

it("carries only checklist events through repeated follow-ups without rescanning old activity", () => {
  const turn = (seq: number): Turn => ({
    key: String(seq), seq, ts: "", prompt: { text: "Continue", seq, ts: "" }, agent: "codex",
    work: [], live: false, toolCount: 0, editedFiles: 0,
  });
  const first = turn(1);
  const plan: WorkItem = {
    kind: "tool", key: "plan",
    call: { name: "update_steps", callId: "steps", seq: 2, toolType: "plan", input: {} },
  };
  first.work = [{ kind: "text", text: "Progress", seq: 3, key: "text" }, plan];
  const read = vi.spyOn(first.work, "filter");
  const active = { ...turn(5), live: true };
  const steps = { items: [{ status: "in_progress" }] };
  const extract = vi.fn((events: WorkItem[]) => events.includes(plan) ? steps : null);
  const prior = [first, turn(4)];
  expect(stepsForLiveTurn([...prior, active], extract)).toBe(steps);
  expect(stepsForLiveTurn([...prior, { ...active }], extract)).toBe(steps);
  expect(read).toHaveBeenCalledOnce();
  expect(extract).toHaveBeenLastCalledWith([plan]);
  expect(stepsForLiveTurn([...prior, { ...active, agent: "other" }], extract)).toBeNull();
});

it("restores workingSince when live tool or model activity resumes after a previous turn completed", () => {
  const mk = (seq: number, payload: Payload, ts: string): AgentEvent => ({
    id: `ev-${seq}`,
    seq,
    sessionId: "s",
    tabId: "t",
    harness: "antigravity",
    ts,
    payload,
  });
  const reducer = new TranscriptReducer();
  reducer.push(mk(1, { type: "user_message", text: "First prompt", queued: false }, "2026-12-20T02:00:00Z"));
  reducer.push(mk(2, { type: "turn_completed", status: "ok", authFailed: false }, "2026-12-20T02:00:10Z"));
  expect(reducer.snapshot(false).workingSince).toBeUndefined();

  // Reactive post-settle wakeup or follow-up activity emits a tool call without a fresh prompt event.
  reducer.push(
    mk(
      3,
      { type: "tool_call_started", callId: "c1", name: "run_command", toolType: "command", input: { command: "ls" } },
      "2026-12-20T02:00:15Z",
    ),
  );
  const live = reducer.snapshot(true);
  expect(live.workingSince).toBe(Date.parse("2026-12-20T02:00:15Z"));
  expect(live.turns.at(-1)?.live).toBe(true);
});

describe("Codex goals", () => {
  const goal: Goal = { objective: "Reduce latency", status: "active", tokenBudget: 1000, tokensUsed: 0 };
  const event = (seq: number, payload: Payload, extra: Partial<AgentEvent> = {}): AgentEvent => ({
    id: `goal-${seq}`, seq, sessionId: "s", tabId: "t", harness: "codex", ts: "2026-11-07T10:48:53Z", payload, ...extra,
  });

  it("shows a goal before any turn, replaces accounting snapshots and restores them on replay", () => {
    const reducer = new TranscriptReducer();
    const events = [event(1, { type: "goal_updated", goal })];
    reducer.push(events[0]);
    const before = reducer.snapshot(true);
    expect(before.goal).toEqual(goal);
    expect(before.turns).toEqual([]);
    events.push(event(2, { type: "goal_updated", goal: { ...goal, tokensUsed: 700, status: "paused" } }));
    reducer.push(events[1]);
    expect(before.goal?.tokensUsed).toBe(0);
    expect(reducer.snapshot(false).goal).toEqual({ ...goal, tokensUsed: 700, status: "paused" });
    expect(buildTranscript(events, false)).toEqual(reducer.snapshot(false));
    // A new goal replaces old usage, including an explicitly absent budget.
    reducer.push(event(3, { type: "goal_updated", goal: { ...goal, objective: "Next task", tokenBudget: null } }));
    expect(reducer.snapshot(false).goal).toEqual({ ...goal, objective: "Next task", tokenBudget: null });
  });

  it("does not let context usage, errors, turn completion, or subagents change the goal", () => {
    const transcript = buildTranscript([
      event(1, { type: "goal_updated", goal }),
      event(2, { type: "usage_update", contextUsed: 95000, contextMax: 200000 }),
      event(3, { type: "error", message: "Retry needed", fatal: false }),
      event(4, { type: "turn_completed", status: "error", authFailed: false }),
      event(5, { type: "goal_updated", goal: { ...goal, status: "complete" } }, { subagent: { id: "child" } }),
      event(6, { type: "goal_cleared" }, { subagent: { id: "child" } }),
      event(7, { type: "goal_cleared" }, { harness: "claude" }),
    ], false);
    expect(transcript.goal).toEqual(goal);
    expect(transcript.contextUsed).toBe(95000);
  });

  it("clears only on reported clearance and isolates conversations", () => {
    const events = [event(1, { type: "goal_updated", goal }),
      event(2, { type: "conversation", id: "second", harness: "codex" }),
      event(3, { type: "goal_updated", goal: { ...goal, objective: "Another thread" } })];
    expect(new ConversationView(null, true).update(events).transcript(false).goal).toEqual(goal);
    expect(new ConversationView("second", true).update(events).transcript(false).goal?.objective).toBe("Another thread");
    events.push(event(4, { type: "goal_cleared" }));
    expect(new ConversationView("second", true).update(events).transcript(false).goal).toBeUndefined();
    expect(new ConversationView(null, true).update(events).transcript(false).goal).toEqual(goal);
    expect(buildTranscript([], false).goal).toBeUndefined();
  });
});

/**
 * The incremental transcript (#727) against the whole-log build it replaces:
 * the same events, fed one at a time, must give the same transcript at every
 * point, and what was handed out must never change afterwards.
 */

/** A deterministic generator, so a failure names the seed that found it. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const scope = { sessionId: "s", tabId: "t", conversationId: null, provider: "claude", threadId: "thread", subagentId: null };

/** A log of every kind of event the transcript reads, in orders an agent can produce and some it should not. */
function log(seed: number, length: number): AgentEvent[] {
  const next = random(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const events: AgentEvent[] = [];
  const calls: string[] = [];
  const agents: string[] = [];
  const asks: string[] = [];
  const messages: number[] = [];
  let generation = 0;
  const push = (payload: Payload, extra: Partial<AgentEvent> = {}) => {
    const seq = events.length + 1;
    events.push({ id: `e${seq}`, sessionId: "s", tabId: "t", harness: "claude", seq, ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(), payload, ...extra });
    return seq;
  };
  const kinds = [
    "prompt", "prompt", "queued", "text", "text", "reasoning", "tool", "tool", "done", "done", "edits", "end", "end",
    "taken", "absorbed", "occupied", "replaced", "changed",
    "subagent", "subagent_done", "subagent_call", "ask", "question", "decided", "compacted", "summary",
    "started", "lifecycle", "status", "restarted", "error", "retry", "limit", "usage", "request", "tasks", "command",
  ] as const;
  while (events.length < length) {
    switch (pick(kinds)) {
      case "prompt":
        messages.push(push({ type: "user_message", text: `ask ${events.length}`, queued: false, baseline: `tree${events.length}` }));
        break;
      case "queued":
        messages.push(push({ type: "user_message", text: `later ${events.length}`, queued: true }));
        break;
      case "text":
        push({ type: "assistant_text", text: pick(["Working on it.", "Done: see `a.ts`.", "  "]) });
        break;
      case "reasoning":
        push({ type: "reasoning", text: "thinking it over" });
        break;
      case "tool": {
        const id = `c${events.length}`;
        calls.push(id);
        push({ type: "tool_call_started", callId: id, name: pick(["Read", "Read", "Bash", "Edit", "Grep", "WebFetch"]), toolType: "other", input: { file_path: `/w/f${events.length}.ts` }, title: "t" });
        break;
      }
      case "subagent_call": {
        const id = `sc${events.length}`;
        calls.push(id);
        push({ type: "tool_call_started", callId: id, name: "Read", toolType: "read", input: {} }, { subagent: { id: "agent" } });
        break;
      }
      case "done":
        if (calls.length) push({ type: "tool_call_completed", callId: pick(calls), result: { text: "ok", isError: next() < 0.1 } });
        break;
      case "edits":
        push({ type: "file_edits", callId: calls.length && next() < 0.8 ? pick(calls) : undefined, edits: [{ path: `/w/f${events.length % 5}.ts`, kind: "edit" } as never] });
        break;
      case "end":
        push({ type: "turn_completed", status: pick(["ok", "ok", "error", "aborted"] as const), finalText: next() < 0.5 ? "All done." : undefined, authFailed: next() < 0.05, durationMs: 1200, usage: { contextUsed: events.length * 10, contextMax: 200_000 }, detail: "the last line" });
        break;
      case "taken":
        if (messages.length) push({ type: "turn_started", promptSeq: pick(messages) });
        break;
      case "absorbed":
        if (messages.length) push({ type: "prompt_absorbed", promptSeq: pick(messages) });
        break;
      // What became of a message on its way to the agent (#722), wherever it is drawn by then.
      case "occupied":
        if (messages.length) push({ type: "input_occupied", promptSeq: pick(messages), occupied: next() < 0.6 });
        break;
      case "replaced":
        if (messages.length) push({ type: "prompt_replaced", promptSeq: pick(messages) });
        break;
      case "changed":
        if (messages.length) push({ type: "prompt_changed", promptSeq: pick(messages), text: `received ${events.length}` });
        break;
      case "subagent": {
        const id = `agent${events.length}`;
        agents.push(id);
        push({ type: "subagent_started", agentId: id, label: "explore" });
        break;
      }
      case "subagent_done":
        if (agents.length) push({ type: "subagent_completed", agentId: pick(agents) });
        break;
      case "ask": {
        const id = `r${events.length}`;
        asks.push(id);
        push({ type: "permission_requested", requestId: id, toolUseId: id, toolName: "Bash", input: {}, options: [] });
        break;
      }
      case "question": {
        const id = `q${events.length}`;
        asks.push(id);
        push({ type: "questions_asked", requestId: id, toolUseId: id, questions: [] });
        break;
      }
      case "decided":
        if (asks.length) push({ type: "permission_decided", requestId: pick(asks), allowed: next() < 0.5, label: "Allow once", automatic: next() < 0.3 });
        break;
      case "compacted":
        push({ type: "context_compacted", preTokens: 1000, postTokens: 100 });
        break;
      case "summary":
        push(next() < 0.5
          ? { type: "compaction_summary", text: "What was kept." }
          : { type: "user_message", text: "This session is being continued from a previous conversation that ran out of context. Summary.", queued: false });
        break;
      case "started":
        push({ type: "context_compaction_started" });
        break;
      case "lifecycle": {
        const turnId = `turn${Math.floor(events.length / 10)}`;
        const evidence = pick([
          { type: "connection_opened" as const, generation: ++generation },
          { type: "item_started" as const, generation, turnId, itemId: "item" },
          { type: "item_completed" as const, generation, turnId, itemId: "item" },
          { type: "turn_ended" as const, generation, turnId, outcome: "interrupted" as const },
        ]);
        push({ type: "context_compaction_lifecycle", evidence: { ...evidence, scope }, persisted: next() < 0.85, confirmedStart: true });
        break;
      }
      case "status":
        push({ type: "status", text: pick(["Compacting…", "tool_pending:x:Bash", 'rate_limit:{"five_hour":{"utilization":0.5,"resetsAt":1}}', "codex_rate_limit:{\"primary\":{\"usedPercent\":12,\"resetsAt\":2,\"windowDurationMins\":300}}"]) });
        break;
      case "restarted":
        push({ type: "status", text: "The workspace runtime restarted while this turn ran." });
        break;
      case "error":
        push({ type: "error", message: "The agent stopped.", fatal: false, detail: "exit 1" });
        break;
      case "retry":
        push({ type: "api_retry", attempt: 1, maxRetries: 3, reason: "overloaded" });
        break;
      case "limit":
        push({ type: "rate_limited", status: pick(["allowed_warning", "rejected"]), message: "Usage limit reached." });
        break;
      case "usage":
        push({ type: "usage_update", contextUsed: events.length, model: "claude-opus-5-5" });
        break;
      case "request":
        push({ type: "model_request_started" });
        break;
      case "tasks":
        push({ type: "background_tasks_changed", tasks: [] });
        break;
      case "command":
        messages.push(push({ type: "user_message", text: "/model", queued: false }));
        push({ type: "turn_started", startedBy: "A scheduled task started this turn." });
        break;
    }
  }
  return events;
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

describe("TranscriptReducer", () => {
  it("joins acknowledged native prompts to their turns and carries later queued messages forward", () => {
    const reducer = new TranscriptReducer();
    const events: AgentEvent[] = [];
    const push = (payload: Payload) => {
      const seq = events.length + 1;
      const event: AgentEvent = { id: `e${seq}`, sessionId: "s", tabId: "t", harness: "codex", seq, ts: "2026-01-01T00:00:00Z", payload };
      events.push(event);
      reducer.push(event);
      expect(json(reducer.snapshot(true))).toEqual(json(buildTranscript(events, true)));
      return seq;
    };
    const first = push({ type: "user_message", text: "first", queued: true });
    push({ type: "prompt_absorbed", promptSeq: first });
    push({ type: "turn_started", promptSeq: first });
    push({ type: "assistant_text", text: "first answer" });
    const second = push({ type: "user_message", text: "second", queued: true });
    const third = push({ type: "user_message", text: "third", queued: true });
    push({ type: "turn_completed", status: "ok" });
    push({ type: "prompt_absorbed", promptSeq: second });
    push({ type: "turn_started", promptSeq: second });
    push({ type: "assistant_text", text: "second answer" });
    const turns = reducer.snapshot(true).turns;
    expect(turns.map((turn) => turn.prompt?.text)).toEqual(["first", "second"]);
    expect(turns.map((turn) => turn.work.filter((item) => item.kind === "text").map((item) => item.text))).toEqual([["first answer"], ["second answer"]]);
    expect(turns[0].work).not.toEqual(expect.arrayContaining([expect.objectContaining({ seq: second })]));
    expect(turns[1].work).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "queued", seq: third })]));
    push({ type: "turn_completed", status: "ok" });
    push({ type: "prompt_absorbed", promptSeq: third });
    push({ type: "turn_started", promptSeq: third });
    push({ type: "assistant_text", text: "third answer" });
    expect(reducer.snapshot(true).turns.map((turn) => turn.prompt?.text)).toEqual(["first", "second", "third"]);
    expect(reducer.snapshot(true).turns.map((turn) => turn.work.filter((item) => item.kind === "text").map((item) => item.text))).toEqual([["first answer"], ["second answer"], ["third answer"]]);
    expect(reducer.snapshot(true).turns.flatMap((turn) => turn.work).filter((item) => item.kind === "queued" || item.kind === "message")).toEqual([]);
  });

  it("gives, event by event, the transcript the whole log builds, live or not", () => {
    for (let seed = 1; seed <= 24; seed++) {
      const events = log(seed, 120);
      for (const known of [true, false]) {
        const reducer = new TranscriptReducer({ compactionContinuityKnown: known });
        events.forEach((event, index) => {
          reducer.push(event);
          const live = (seed + index) % 3 !== 0;
          // Through JSON: `undefined` fields and absent ones are the same to a reader.
          expect(json(reducer.snapshot(live)), `seed ${seed}, event ${index + 1}, live ${live}, known ${known}`)
            .toEqual(json(buildTranscript(events.slice(0, index + 1), live, { compactionContinuityKnown: known })));
        });
      }
    }
  }, 60_000);

  it("never changes a transcript it has handed out", () => {
    for (let seed = 100; seed <= 120; seed++) {
      const events = log(seed, 200);
      const reducer = new TranscriptReducer();
      const handedOut: { snapshot: unknown; copy: unknown }[] = [];
      for (const [index, event] of events.entries()) {
        reducer.push(event);
        const snapshot = reducer.snapshot(index % 2 === 0);
        handedOut.push({ snapshot, copy: json(snapshot) });
      }
      for (const { snapshot, copy } of handedOut) expect(json(snapshot), `seed ${seed}`).toEqual(copy);
    }
  }, 60_000);

  it("reuses every turn the new event did not change, and the whole transcript when nothing is new", () => {
    const reducer = new TranscriptReducer();
    for (const event of log(7, 400)) reducer.push(event);
    const before = reducer.snapshot(true);
    expect(reducer.snapshot(true)).toBe(before);
    const seq = 401;
    reducer.push({ id: `e${seq}`, sessionId: "s", tabId: "t", harness: "claude", seq, ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(), payload: { type: "user_message", text: "one more", queued: false } });
    const after = reducer.snapshot(true);
    expect(after.turns.at(-1)?.prompt?.text).toBe("one more");
    // The turn that was running is over for the new one, and its calls without a result were given up on.
    const changed = before.turns.length - 1;
    for (let index = 0; index < changed; index++) {
      const abandoning = before.turns[index].work.some((item) => item.kind === "tool" && !item.call.result && !item.call.abandoned);
      if (!abandoning) expect(after.turns[index], `turn ${index}`).toBe(before.turns[index]);
    }
  });

  it("preserves settled WorkItem, ToolCall, and tool_group references while keeping prior snapshots immutable on copy-on-write updates", () => {
    const reducer = new TranscriptReducer();
    let seq = 1;
    const push = (payload: Payload, ts = `2026-12-09T00:00:${String(seq).padStart(2, "0")}Z`) => {
      reducer.push({ id: `cow-${seq}`, sessionId: "s", tabId: "t", harness: "claude", seq: seq++, ts, payload });
    };

    push({ type: "user_message", text: "Audit workspace", queued: false });
    // Build a settled tool_group of 4 consecutive Read calls, followed by a standalone Edit call,
    // a subagent row, a shell row, and a compaction row.
    for (let i = 0; i < 4; i++) {
      push({ type: "tool_call_started", callId: `r-${i}`, name: "Read", toolType: "file_read", input: { file_path: `src/a${i}.ts` } });
      push({ type: "tool_call_completed", callId: `r-${i}`, result: { text: `ok ${i}`, isError: false } });
    }
    push({ type: "tool_call_started", callId: "edit-1", name: "Edit", toolType: "other", input: {} });
    const snapBeforeEditUpdate = reducer.snapshot(true);
    const editItemBefore = snapBeforeEditUpdate.turns[0].work[1];
    expect(editItemBefore.kind).toBe("tool");
    const editCallBefore = editItemBefore.kind === "tool" ? editItemBefore.call : undefined;
    expect(editCallBefore?.input).toEqual({});

    // In-place tool_call_started enrichment, file_edits, and tool_call_completed must copy-on-write.
    push({ type: "tool_call_started", callId: "edit-1", name: "Edit", toolType: "file_edit", input: { file_path: "src/app.ts" }, title: "Edit app.ts" });
    const snapAfterStartUpdate = reducer.snapshot(true);
    push({ type: "file_edits", callId: "edit-1", edits: [{ path: "src/app.ts", kind: "edit" } as never] });
    const snapAfterEdits = reducer.snapshot(true);
    push({ type: "tool_call_completed", callId: "edit-1", result: { text: "edited", isError: false } });
    const snapAfterEditDone = reducer.snapshot(true);

    // Every previously handed-out snapshot kept its original ToolCall untouched.
    expect(editCallBefore?.input).toEqual({});
    expect(editCallBefore?.edits).toBeUndefined();
    expect(editCallBefore?.result).toBeUndefined();
    const editAfterStart = snapAfterStartUpdate.turns[0].work[1];
    const editAfterEdits = snapAfterEdits.turns[0].work[1];
    const editAfterDone = snapAfterEditDone.turns[0].work[1];
    expect(editAfterStart.kind === "tool" && editAfterStart.call.edits).toBeUndefined();
    expect(editAfterEdits.kind === "tool" && editAfterEdits.call.result).toBeUndefined();
    expect(editAfterEdits.kind === "tool" && editAfterEdits.call.edits).toHaveLength(1);
    expect(editAfterDone.kind === "tool" && editAfterDone.call.result?.text).toBe("edited");

    // The earlier tool_group kept its exact object identity across all updates to edit-1.
    expect(snapAfterStartUpdate.turns[0].work[0]).toBe(snapBeforeEditUpdate.turns[0].work[0]);
    expect(snapAfterEdits.turns[0].work[0]).toBe(snapBeforeEditUpdate.turns[0].work[0]);
    expect(snapAfterEditDone.turns[0].work[0]).toBe(snapBeforeEditUpdate.turns[0].work[0]);

    // Subagent, shell, and compaction rows also copy-on-write on later updates without mutating earlier snapshots.
    push({ type: "subagent_started", agentId: "sub-1", label: "Explore" });
    push({ type: "user_message", text: "<bash-input>echo hi</bash-input>", queued: false });
    push({ type: "context_compacted", preTokens: 5000, postTokens: 1000 });
    const snapBeforeMetaUpdates = reducer.snapshot(true);
    const subBefore = snapBeforeMetaUpdates.turns[0].work.find((w) => w.kind === "subagent");
    const shellBefore = snapBeforeMetaUpdates.turns[0].work.find((w) => w.kind === "shell");
    const compactBefore = snapBeforeMetaUpdates.turns[0].work.find((w) => w.kind === "compaction");
    expect(subBefore?.kind === "subagent" && subBefore.done).toBe(false);
    expect(shellBefore?.kind === "shell" && shellBefore.done).toBe(false);
    expect(compactBefore?.kind === "compaction" && compactBefore.summary).toBeUndefined();

    push({ type: "subagent_started", agentId: "sub-1", label: "Explore codebase" });
    push({ type: "subagent_completed", agentId: "sub-1" });
    push({ type: "user_message", text: "<bash-stdout>hi</bash-stdout>", queued: false });
    push({ type: "compaction_summary", text: "Kept essential state." });
    // Add another tool call after those updates and check ref reuse on all settled rows.
    push({ type: "tool_call_started", callId: "bash-1", name: "Bash", toolType: "shell", input: { command: "ls" } });
    const snapAfterNewTool = reducer.snapshot(true);

    // Earlier snapshots were never mutated.
    expect(subBefore?.kind === "subagent" && subBefore.label).toBe("Explore");
    expect(subBefore?.kind === "subagent" && subBefore.done).toBe(false);
    expect(shellBefore?.kind === "shell" && shellBefore.done).toBe(false);
    expect(compactBefore?.kind === "compaction" && compactBefore.summary).toBeUndefined();

    // Settled tool_group and completed Edit WorkItem/ToolCall kept the exact same references.
    expect(snapAfterNewTool.turns[0].work[0]).toBe(snapBeforeEditUpdate.turns[0].work[0]);
    expect(snapAfterNewTool.turns[0].work[1]).toBe(editAfterDone);
  });

  it("clones only still-running tools when presenting a non-live turn as abandoned and reuses all completed refs", () => {
    const reducer = new TranscriptReducer();
    let seq = 1;
    const push = (payload: Payload) => {
      reducer.push({ id: `ab-${seq}`, sessionId: "s", tabId: "t", harness: "claude", seq: seq++, ts: `2026-12-09T01:00:${String(seq).padStart(2, "0")}Z`, payload });
    };

    push({ type: "user_message", text: "Check repo", queued: false });
    // Settled group of 4 completed Read calls.
    for (let i = 0; i < 4; i++) {
      push({ type: "tool_call_started", callId: `done-r-${i}`, name: "Read", toolType: "file_read", input: { file_path: `f${i}.ts` } });
      push({ type: "tool_call_completed", callId: `done-r-${i}`, result: { text: "ok", isError: false } });
    }
    // Completed standalone Bash call.
    push({ type: "tool_call_started", callId: "done-b", name: "Bash", toolType: "shell", input: { command: "pwd" } });
    push({ type: "tool_call_completed", callId: "done-b", result: { text: "/repo", isError: false } });
    // Group of 4 Grep calls where 3 are completed and the 4th is still running.
    for (let i = 0; i < 4; i++) {
      push({ type: "tool_call_started", callId: `grep-${i}`, name: "Grep", toolType: "search", input: { pattern: `p${i}` } });
      if (i < 3) push({ type: "tool_call_completed", callId: `grep-${i}`, result: { text: "match", isError: false } });
    }
    // Still-running standalone Edit call.
    push({ type: "tool_call_started", callId: "run-edit", name: "Edit", toolType: "file_edit", input: { file_path: "a.ts" } });

    const liveSnap = reducer.snapshot(true);
    const deadSnap = reducer.snapshot(false);

    const liveWork = liveSnap.turns[0].work;
    const deadWork = deadSnap.turns[0].work;
    expect(liveWork).toHaveLength(4);
    expect(deadWork).toHaveLength(4);

    // Settled tool_group (index 0) and completed standalone tool (index 1) share the exact same references.
    expect(deadWork[0]).toBe(liveWork[0]);
    expect(deadWork[1]).toBe(liveWork[1]);

    // Group containing a running call (index 2) clones only the running call and reuses the 3 completed calls.
    expect(deadWork[2]).not.toBe(liveWork[2]);
    expect(liveWork[2].kind).toBe("tool_group");
    expect(deadWork[2].kind).toBe("tool_group");
    if (liveWork[2].kind === "tool_group" && deadWork[2].kind === "tool_group") {
      expect(deadWork[2].calls[0]).toBe(liveWork[2].calls[0]);
      expect(deadWork[2].calls[1]).toBe(liveWork[2].calls[1]);
      expect(deadWork[2].calls[2]).toBe(liveWork[2].calls[2]);
      expect(deadWork[2].calls[3]).not.toBe(liveWork[2].calls[3]);
      expect(deadWork[2].calls[3].abandoned).toBe(true);
      expect(liveWork[2].calls[3].abandoned).toBeUndefined();
    }

    // Running standalone tool (index 3) is cloned as abandoned without mutating the live snapshot.
    expect(deadWork[3]).not.toBe(liveWork[3]);
    expect(deadWork[3].kind === "tool" && deadWork[3].call.abandoned).toBe(true);
    expect(liveWork[3].kind === "tool" && liveWork[3].call.abandoned).toBeUndefined();
  });

  it("handles copy-on-write tool updates cleanly after earlier queued items shift turn.work indices", () => {
    const reducer = new TranscriptReducer();
    let seq = 1;
    const push = (payload: Payload) => {
      const s = seq++;
      reducer.push({ id: `sh-${s}`, sessionId: "s", tabId: "t", harness: "claude", seq: s, ts: `2026-12-09T02:00:${String(s).padStart(2, "0")}Z`, payload });
      return s;
    };

    push({ type: "user_message", text: "Start", queued: false });
    const queuedSeq = push({ type: "user_message", text: "Follow-up", queued: true });
    push({ type: "tool_call_started", callId: "c-shifted", name: "Bash", toolType: "shell", input: { command: "sleep 1" } });
    const beforeAbsorb = reducer.snapshot(true);

    // Absorbing the queued message splices index 0 out of turn.work, shifting c-shifted from index 1 to index 0.
    push({ type: "prompt_absorbed", promptSeq: queuedSeq });
    push({ type: "tool_call_completed", callId: "c-shifted", result: { text: "done", isError: false } });
    const afterDone = reducer.snapshot(true);

    const beforeTool = beforeAbsorb.turns[0].work.find((w) => w.kind === "tool");
    const afterTool = afterDone.turns[0].work.find((w) => w.kind === "tool");
    expect(beforeTool?.kind === "tool" && beforeTool.call.result).toBeUndefined();
    expect(afterTool?.kind === "tool" && afterTool.call.result?.text).toBe("done");
  });
});

describe("ConversationView", () => {
  const marker = (seq: number, id?: string): AgentEvent => ({ id: `m${seq}`, sessionId: "s", tabId: "t", harness: "claude", seq, ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(), payload: { type: "conversation", id, harness: "claude" } });

  it("follows one conversation of a growing log, as a fresh build of it would", () => {
    const events = log(3, 120);
    events.splice(40, 0, marker(1000, "second"));
    events.splice(80, 0, marker(1001));
    for (const conversation of [null, "second"]) {
      const view = new ConversationView(conversation, true);
      const growing: AgentEvent[] = [];
      for (const event of events) {
        growing.push(event);
        view.update(growing);
        const own = conversationEvents(growing, conversation);
        expect(view.events()).toEqual(own);
        expect(json(view.transcript(true))).toEqual(json(buildTranscript(own, true, { conversationId: conversation, compactionContinuityKnown: true })));
      }
      expect([...view.conversationsWithMessages()].sort()).toEqual([null, "second"].filter((id) => conversationEvents(events, id).some((event) => event.payload.type === "user_message")).sort());
    }
  });

  it("keeps its events array until one is added, and reads a replaced log again", () => {
    const events = log(5, 50);
    const view = new ConversationView(null, true);
    const first = view.update(events).events();
    expect(view.update(events).events()).toBe(first);
    events.push({ ...events[0], id: "late", seq: 51, payload: { type: "assistant_text", text: "late" } });
    const grown = view.update(events).events();
    expect(grown).not.toBe(first);
    expect(grown).toHaveLength(51);
    // A history read merges into a new array: built again from it.
    const merged = events.slice(0, 20);
    expect(view.update(merged).events()).toHaveLength(20);
    expect(json(view.transcript(false))).toEqual(json(buildTranscript(merged, false, { compactionContinuityKnown: true })));
  });
});

describe("what a compaction's row says, on the desktop and the phone (#644)", () => {
  const row = (lifecycle?: { state: "item_started" | "completed" | "unknown" | "stopped"; stoppedBy?: "failed" | "interrupted" }, uncertain?: boolean) =>
    ({ kind: "compaction" as const, key: "k", seq: 1, uncertain, lifecycle: lifecycle && { turnId: "turn", itemId: "item", generation: 1, retrying: false, ...lifecycle } });
  it("says nothing while it runs, and what became of it otherwise", () => {
    expect(compactionStatus(row({ state: "item_started" }))).toBeNull();
    expect(compactionStatus(row({ state: "completed" }))).toBe("Context compacted");
    // An older log's compaction, with no lifecycle: it happened.
    expect(compactionStatus(row())).toBe("Context compacted");
    expect(compactionStatus(row({ state: "unknown" }))).toBe("Compaction status unknown");
    expect(compactionStatus(row({ state: "unknown" }, true))).toBe("Compaction status unknown: could not save status");
    expect(compactionStatus(row({ state: "stopped", stoppedBy: "interrupted" }))).toBe("Compaction stopped: turn interrupted");
    expect(compactionStatus(row({ state: "stopped", stoppedBy: "failed" }))).toBe("Compaction stopped: turn failed");
  });
});

it("keeps the runtime checkpoint identity when a queued prompt becomes a new turn", () => {
  const payloads: Payload[] = [
    { type: "user_message", text: "First", queued: false },
    { type: "user_message", text: "Next", queued: true },
    { type: "turn_checkpoint", seq: 1, base: "a", head: "b" },
    { type: "turn_completed", status: "ok", authFailed: false },
    { type: "turn_started", promptSeq: 2 },
    { type: "turn_checkpoint", seq: 5, base: "b", head: "c" },
    { type: "turn_completed", status: "ok", authFailed: false },
    { type: "turn_started", startedBy: "Scheduled task" },
    { type: "turn_checkpoint", seq: 8, base: "c", head: "d" },
    { type: "turn_completed", status: "ok", authFailed: false },
  ];
  const events: AgentEvent[] = payloads.map((payload, i) => ({ id: `cp${i}`, sessionId: "s", tabId: "t", harness: "claude", seq: i + 1, ts: "2026-11-07T00:00:00Z", payload }));
  const turns = buildTranscript(events, false).turns;
  expect(turns.map((turn) => turn.checkpointSeq)).toEqual([1, 5, 8]);
  expect(turns[1].prompt?.seq).toBe(2);
  expect(turns[2].prompt).toBeUndefined();
});

it("gives a checkpoint to the turn whose start it names, when that turn is known by its message", () => {
  // As native Codex writes a chat's first message: it waits, is taken, and only then the turn starts.
  const events = ([
    { type: "user_message", text: "Mend it", queued: true },
    { type: "prompt_absorbed", promptSeq: 1 },
    { type: "turn_started", promptSeq: 1 },
    { type: "assistant_text", text: "Done." },
    { type: "turn_completed", status: "ok", authFailed: false },
    { type: "turn_checkpoint", seq: 3, base: "a", head: "b" },
  ] as Payload[]).map((payload, i) => ({ id: `e${i}`, seq: i + 1, sessionId: "s", tabId: "t", harness: "codex", ts: `2026-12-20T02:00:0${i}Z`, payload }) as AgentEvent);
  const { turns } = buildTranscript(events, true);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ checkpointSeq: 3, prompt: { text: "Mend it", baseline: "a" }, completed: { status: "ok", head: "b" } });
});

it("attaches async post-turn turn_checkpoint arriving after turn_completed without opening an empty turn", () => {
  const payloads: Payload[] = [
    { type: "user_message", text: "Edit file", queued: false },
    { type: "turn_completed", status: "ok", authFailed: false },
    { type: "turn_checkpoint", seq: 1, base: "base-sha", head: "head-sha" },
  ];
  const events: AgentEvent[] = payloads.map((payload, i) => ({
    id: `async-cp-${i}`,
    sessionId: "s",
    tabId: "t",
    harness: "claude",
    seq: i + 1,
    ts: "2026-12-03T00:00:00Z",
    payload,
  }));
  const turns = buildTranscript(events, false).turns;
  expect(turns).toHaveLength(1);
  expect(turns[0].checkpointSeq).toBe(1);
  expect(turns[0].prompt?.baseline).toBe("base-sha");
  expect(turns[0].completed?.head).toBe("head-sha");
});

describe("attached files (PRO-290)", () => {
  const event = (seq: number, payload: Payload): AgentEvent => ({
    id: `files-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-13T14:31:00Z", messageTs: "2026-11-13T14:31:00Z", payload,
  });
  const notes = { path: "/Users/me/.terminalx/attachments/s/k3f9qa/notes.md", name: "notes.md", mediaType: "text/markdown", size: 12 };
  const shot = { path: "/Users/me/.terminalx/attachments/s/k3f9qa/shot.png", name: "shot.png", mediaType: "image/png" };

  it("carries a user_message's files onto the turn's prompt and onto a queued message", () => {
    const transcript = buildTranscript([
      event(1, { type: "user_message", text: "Read these", files: [notes, shot], queued: false }),
      event(2, { type: "user_message", text: "And this", files: [notes], queued: true }),
    ], true);
    expect(transcript.turns[0].prompt?.files).toEqual([notes, shot]);
    const queued = transcript.turns[0].work.find((item) => item.kind === "queued");
    expect(queued?.kind === "queued" && queued.files).toEqual([notes]);
  });

  it("keeps a message that is only files", () => {
    const transcript = buildTranscript([event(1, { type: "user_message", text: "", files: [notes], queued: false })], true);
    expect(transcript.turns[0].prompt?.files).toEqual([notes]);
  });

  it("leaves a message without files without a files field", () => {
    const transcript = buildTranscript([event(1, { type: "user_message", text: "Hi", queued: false })], true);
    expect(transcript.turns[0].prompt && "files" in transcript.turns[0].prompt).toBe(false);
  });
});

describe("an agent's question (#979)", () => {
  const event = (seq: number, payload: Payload): AgentEvent => ({ id: `q-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-15T09:00:00Z", payload });
  const questions: Question[] = [
    { question: "Which checks should run?", header: "Checks", multiSelect: true, freeText: false, options: [{ label: "Lint, format", description: "Both" }, { label: "Tests" }, { label: "Build" }] },
    { question: "Which branch?", multiSelect: false, freeText: true, options: [{ label: "main" }, { label: "next" }] },
    { question: "Anything else?", multiSelect: false, freeText: true, options: [] },
  ];

  it("waits as a pending ask with its questions until a decision arrives, from whichever device answered", () => {
    const asked = [
      event(1, { type: "user_message", text: "Ship it", queued: false }),
      event(2, { type: "questions_asked", requestId: "q1", toolUseId: "", questions }),
      event(3, { type: "permission_requested", requestId: "p1", toolUseId: "tool", toolName: "Bash", input: {}, options: [] }),
    ];
    const waiting = buildTranscript(asked, true);
    // A tab can hold a question and a permission request at once: each is its own ask.
    expect(waiting.pendingAsks.map((ask) => [ask.requestId, ask.kind])).toEqual([["q1", "questions"], ["p1", "permission"]]);
    expect(waiting.pendingAsks[0].questions).toEqual(questions);

    const reducer = new TranscriptReducer();
    for (const item of asked) reducer.push(item);
    reducer.push(event(4, { type: "permission_decided", requestId: "q1", allowed: true, label: "Answered", automatic: false }));
    expect(reducer.snapshot(true).pendingAsks.map((ask) => ask.requestId)).toEqual(["p1"]);
    // A replay of the question after its decision does not bring the card back.
    reducer.push(event(5, { type: "questions_asked", requestId: "q1", toolUseId: "", questions }));
    expect(reducer.snapshot(true).pendingAsks.map((ask) => ask.requestId)).toEqual(["p1"]);
  });

  it("reopens a request id reused by a restarted provider in a later turn or for a distinct request", () => {
    const reducer = new TranscriptReducer();
    reducer.push(event(1, { type: "user_message", text: "First turn", queued: false }));
    reducer.push(event(2, { type: "permission_requested", requestId: "acp:1", toolUseId: "t1", toolName: "Bash", input: { command: "git status" }, options: [] }));
    reducer.push(event(3, { type: "permission_decided", requestId: "acp:1", allowed: true, label: "Allowed", automatic: false }));
    expect(reducer.snapshot(true).pendingAsks).toEqual([]);
    // Stale duplicate at or below the decision seq stays ignored.
    reducer.push(event(2, { type: "permission_requested", requestId: "acp:1", toolUseId: "t1", toolName: "Bash", input: { command: "git status" }, options: [] }));
    expect(reducer.snapshot(true).pendingAsks).toEqual([]);
    // Distinct request reusing the same id at a higher seq opens immediately.
    reducer.push(event(4, { type: "permission_requested", requestId: "acp:1", toolUseId: "t2", toolName: "Bash", input: { command: "npm test" }, options: [] }));
    expect(reducer.snapshot(true).pendingAsks.map((ask) => [ask.requestId, ask.seq])).toEqual([["acp:1", 4]]);
    reducer.push(event(5, { type: "permission_decided", requestId: "acp:1", allowed: true, label: "Allowed", automatic: false }));
    reducer.push(event(6, { type: "turn_completed", status: "ok" }));
    reducer.push(event(7, { type: "user_message", text: "Second turn", queued: false }));
    // Even the exact same command reopens in a later turn when the provider restarts its counter.
    reducer.push(event(8, { type: "permission_requested", requestId: "acp:1", toolUseId: "t2", toolName: "Bash", input: { command: "npm test" }, options: [] }));
    expect(reducer.snapshot(true).pendingAsks.map((ask) => [ask.requestId, ask.seq])).toEqual([["acp:1", 8]]);
  });

  it("turns a card's choices into the one answer format every device sends", () => {
    let chosen: QuestionChoices = {};
    // Multi-select: in the order picked, and a label holding ", " is one choice (#703).
    chosen = toggleQuestionChoice(chosen, 0, 1, true);
    chosen = toggleQuestionChoice(chosen, 0, 0, true);
    chosen = toggleQuestionChoice(chosen, 0, 2, true);
    chosen = toggleQuestionChoice(chosen, 0, 2, true);
    expect(chosen[0]).toEqual([1, 0]);
    // Single-select: choosing one clears the other.
    chosen = toggleQuestionChoice(chosen, 1, 0, false);
    chosen = toggleQuestionChoice(chosen, 1, 1, false);
    expect(chosen[1]).toEqual([1]);
    expect(questionAnswers(questions, chosen, {})).toEqual({ "Which checks should run?": "Tests, Lint, format", "Which branch?": "next" });
    // Taking back the label with ", " in it takes back that choice alone.
    expect(questionAnswers(questions, toggleQuestionChoice(chosen, 0, 0, true), {})["Which checks should run?"]).toBe("Tests");
    // A typed answer wins over the chosen options; blank typing does not.
    expect(questionAnswers(questions, chosen, { 1: "  release/1.0 ", 2: "   " })).toEqual({ "Which checks should run?": "Tests, Lint, format", "Which branch?": "release/1.0" });
    // Nothing chosen and nothing typed is what Skip sends.
    expect(questionAnswers(questions, {}, {})).toEqual({});
    expect([questionsLabel(1), questionsLabel(3)]).toEqual(["Question", "3 questions"]);
  });
});

describe("a turn's settings (PRO-379)", () => {
  const event = (seq: number, payload: Payload): AgentEvent => ({ id: `s-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-07T10:00:00Z", payload });

  it("records the settings last changed before each turn ended, and says which ones changed at all", () => {
    const transcript = buildTranscript([
      event(1, { type: "turn_started" }),
      event(2, { type: "turn_completed", status: "ok", authFailed: false }),
      event(3, { type: "settings_changed", permissionMode: "plan" }),
      event(4, { type: "turn_started" }),
      event(5, { type: "settings_changed", effort: "high" }),
      event(6, { type: "turn_completed", status: "ok", authFailed: false }),
    ], false);
    expect(transcript.turns.map((turn) => turn.settings)).toEqual([undefined, { permissionMode: "plan", effort: "high" }]);
    expect(transcript.changedSettings).toEqual({ effort: true, permissionMode: true });
    expect(buildTranscript([event(1, { type: "turn_started" })], false).changedSettings).toBeUndefined();
  });
});

// PRO-378: a finished thought says how long it took; a tool call keeps when it started and ended.
describe("times the transcript keeps for its rows", () => {
  it("measures a thought from the event before it, and a call from its start to its result", () => {
    const base = { sessionId: "s", tabId: "t", harness: "claude" } as const;
    const turn = buildTranscript([
      { ...base, id: "1", seq: 1, ts: "2026-11-16T10:00:00Z", payload: { type: "user_message", text: "go", queued: false } },
      { ...base, id: "2", seq: 2, ts: "2026-11-16T10:00:09Z", payload: { type: "reasoning", text: "thinking" } },
      { ...base, id: "3", seq: 3, ts: "2026-11-16T10:00:10Z", payload: { type: "tool_call_started", callId: "c", name: "Bash", toolType: "shell", input: { command: "ls" } } },
      { ...base, id: "4", seq: 4, ts: "2026-11-16T10:00:11.5Z", payload: { type: "tool_call_completed", callId: "c", result: { text: "a", isError: false } } },
    ] as AgentEvent[], true).turns[0];
    const thought = turn.work.find((w) => w.kind === "reasoning");
    expect(thought && "durationMs" in thought ? thought.durationMs : null).toBe(9000);
    const call = turn.work.find((w) => w.kind === "tool");
    expect(call?.kind === "tool" ? [call.call.startedTs, call.call.endedTs] : null).toEqual(["2026-11-16T10:00:10Z", "2026-11-16T10:00:11.5Z"]);
  });
});

describe("a question the agent's CLI drew in its own terminal (PRO-460)", () => {
  const event = (seq: number, payload: Payload, extra: Partial<AgentEvent> = {}): AgentEvent => ({
    id: `prompt-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-20T10:00:00Z", payload, ...extra,
  });
  const offer = { id: "abc", title: "We recommend compacting earlier", options: [{ label: "Autocompact at ‹ 400k › tokens" }, { label: "Keep auto (1m tokens)" }], selected: 0 };

  it("is the last one told, until it is gone or the terminal holds another conversation", () => {
    expect(buildTranscript([event(1, { type: "terminal_prompt", prompt: offer })], false).terminalPrompt).toEqual(offer);
    expect(buildTranscript([event(1, { type: "terminal_prompt", prompt: offer }), event(2, { type: "terminal_prompt", prompt: null })], false).terminalPrompt).toBeUndefined();
    expect(buildTranscript([event(1, { type: "terminal_prompt", prompt: offer }), event(2, { type: "conversation", harness: "codex", resumed: false })], false).terminalPrompt).toBeUndefined();
    // A subagent has no terminal of its own.
    expect(buildTranscript([event(1, { type: "terminal_prompt", prompt: offer }, { subagent: { id: "child" } })], false).terminalPrompt).toBeUndefined();
  });

  it("does not end what follows a compaction", () => {
    const summary = event(3, { type: "user_message", text: "This session is being continued from a previous conversation that ran out of context. Summary.", queued: false });
    const compacted = event(1, { type: "context_compacted" });
    const asked = buildTranscript([compacted, event(2, { type: "terminal_prompt", prompt: offer }), summary], false);
    expect(asked.turns).toEqual(buildTranscript([compacted, summary], false).turns);
  });
});

describe("messageTime formatter cache (P-11)", () => {
  it("reuses cached Intl.DateTimeFormat instances across repeated calls", async () => {
    const { messageTime } = await import("./transcript");
    const spy = vi.spyOn(Intl, "DateTimeFormat");
    try {
      const first = messageTime("2026-11-27T12:34:00Z", "en-US", "UTC");
      const callsAfterFirst = spy.mock.calls.length;
      const second = messageTime("2026-11-27T15:45:00Z", "en-US", "UTC");
      expect(first?.iso).toBe("2026-11-27T12:34:00.000Z");
      expect(second?.iso).toBe("2026-11-27T15:45:00.000Z");
      expect(spy.mock.calls.length).toBe(callsAfterFirst);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("serializeTranscriptMarkdown (PRO-232)", () => {
  const ev = (seq: number, payload: Payload): AgentEvent => ({
    id: `t-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-28T10:00:00Z", payload,
  });

  const sample: AgentEvent[] = [
    ev(1, { type: "user_message", text: "Fix the failing build", queued: false }),
    ev(2, { type: "turn_started" }),
    ev(3, { type: "reasoning", text: "Check the compiler error first." }),
    ev(4, { type: "tool_call_started", callId: "c1", name: "Bash", toolType: "shell", input: { command: "pnpm build" } }),
    ev(5, { type: "tool_call_completed", callId: "c1", result: { text: "Build succeeded", isError: false } }),
    ev(6, { type: "assistant_text", text: "Fixed the import and verified `pnpm build` passes." }),
    ev(7, { type: "turn_completed", status: "ok", finalText: "Fixed the import and verified `pnpm build` passes." }),
  ];

  it("serialises concise markdown with prompts and answers only", () => {
    const result = serializeTranscriptMarkdown(sample, { mode: "concise", agent: "Claude Code" });
    expect(result.turnCount).toBe(1);
    expect(result.messageCount).toBe(2);
    expect(result.markdown).toBe(
      "## You\n\nFix the failing build\n\n## Claude Code\n\nFixed the import and verified `pnpm build` passes.",
    );
    expect(result.markdown).not.toContain("Tool: Bash");
    expect(result.markdown).not.toContain("Reasoning");
  });

  it("serialises full markdown including reasoning, tool calls, inputs, and outputs", () => {
    const result = serializeTranscriptMarkdown(sample, { mode: "full", agent: "Claude Code" });
    expect(result.turnCount).toBe(1);
    expect(result.markdown).toContain("## You\n\nFix the failing build");
    expect(result.markdown).toContain("> **Reasoning**\n> Check the compiler error first.");
    expect(result.markdown).toContain("### Tool: Bash (`pnpm build`)");
    expect(result.markdown).toContain("Build succeeded");
    expect(result.markdown).toContain("Fixed the import and verified `pnpm build` passes.");
  });

  it("returns empty markdown and zero counts for an empty chat", () => {
    expect(serializeTranscriptMarkdown([], { mode: "concise", agent: "Claude Code" })).toEqual({
      markdown: "",
      turnCount: 0,
      messageCount: 0,
    });
    expect(serializeTranscriptMarkdown([], { mode: "full", agent: "Codex" })).toEqual({
      markdown: "",
      turnCount: 0,
      messageCount: 0,
    });
  });
});

describe("a message's author", () => {
  const event = (seq: number, payload: Payload): AgentEvent => ({ id: `a-${seq}`, seq, sessionId: "s", tabId: "t", harness: "codex", ts: "2026-11-28T09:00:00Z", payload });

  it("is drawn when named, and a cloud member's message, which names them by id alone, is drawn as before", () => {
    const aisha = { userId: "u-aisha", displayName: "Aisha Khan" };
    const member = { userId: "u-member", displayName: "" };
    const named = buildTranscript([event(1, { type: "user_message", author: aisha, text: "from a guest", queued: false })], false);
    expect(named.turns[0].prompt?.author).toEqual(aisha);
    const unnamed = buildTranscript([
      event(1, { type: "user_message", author: member, text: "from the cloud", queued: false }),
      event(2, { type: "user_message", author: member, text: "and queued", queued: true }),
    ], false);
    expect(unnamed.turns[0].prompt).toMatchObject({ text: "from the cloud" });
    expect(unnamed.turns[0].prompt?.author).toBeUndefined();
    expect(unnamed.turns[0].work).toMatchObject([{ kind: "queued", text: "and queued", author: undefined }]);
  });
});

describe("tool_call_started deduplication across harnesses", () => {
  const makeEvent = (harness: "claude" | "codex" | "acp", seq: number, ts: string, payload: Payload): AgentEvent => ({
    id: `${harness}-${seq}`,
    seq,
    sessionId: "s",
    tabId: "t",
    harness,
    ts,
    payload,
  });

  it("updates repeated Claude streaming tool_call_started events in place into a single evolving step", () => {
    const events: AgentEvent[] = [
      makeEvent("claude", 1, "2026-12-05T10:00:00.000Z", { type: "user_message", text: "Audit repo", queued: false }),
      makeEvent("claude", 2, "2026-12-05T10:00:01.000Z", { type: "tool_call_started", callId: "t-search", name: "ToolSearch", toolType: "other", input: {} }),
      makeEvent("claude", 3, "2026-12-05T10:00:01.200Z", { type: "tool_call_started", callId: "t-search", name: "ToolSearch", toolType: "other", input: { query: "select:mcp__terminalx__manage_swarm" } }),
      makeEvent("claude", 4, "2026-12-05T10:00:01.500Z", { type: "tool_call_started", callId: "t-search", name: "ToolSearch", toolType: "other", input: { query: "select:mcp__terminalx__manage_swarm" } }),
      makeEvent("claude", 5, "2026-12-05T10:00:02.000Z", { type: "tool_call_completed", callId: "t-search", result: { text: "Loaded", isError: false } }),
      // Late empty start replay after completion must not clobber input or reopen spinner.
      makeEvent("claude", 6, "2026-12-05T10:00:02.100Z", { type: "tool_call_started", callId: "t-search", name: "ToolSearch", toolType: "other", input: {} }),
      makeEvent("claude", 7, "2026-12-05T10:00:03.000Z", { type: "tool_call_started", callId: "t-bash", name: "Bash", toolType: "shell", input: {} }),
      makeEvent("claude", 8, "2026-12-05T10:00:03.200Z", { type: "tool_call_started", callId: "t-bash", name: "Bash", toolType: "shell", input: { command: "git log -1 --oneline" } }),
      makeEvent("claude", 9, "2026-12-05T10:00:04.700Z", { type: "tool_call_completed", callId: "t-bash", result: { text: "abc1234 init", isError: false, exitCode: 0 } }),
    ];

    const reducer = new TranscriptReducer();
    const snapshots = events.map((ev) => {
      reducer.push(ev);
      return reducer.snapshot(true);
    });

    const final = snapshots.at(-1)!;
    expect(final).toEqual(buildTranscript(events, true));
    expect(final.turns).toHaveLength(1);
    expect(final.turns[0].toolCount).toBe(2);
    expect(final.turns[0].work).toHaveLength(2);
    const [first, second] = final.turns[0].work;
    expect(first.kind).toBe("tool");
    expect(second.kind).toBe("tool");
    if (first.kind === "tool" && second.kind === "tool") {
      expect(first.call.callId).toBe("t-search");
      expect(first.call.input).toEqual({ query: "select:mcp__terminalx__manage_swarm" });
      expect(first.call.startedTs).toBe("2026-12-05T10:00:01.000Z");
      expect(first.call.result?.text).toBe("Loaded");
      expect(second.call.callId).toBe("t-bash");
      expect(second.call.input).toEqual({ command: "git log -1 --oneline" });
      expect(second.call.startedTs).toBe("2026-12-05T10:00:03.000Z");
      expect(second.call.endedTs).toBe("2026-12-05T10:00:04.700Z");
      expect(second.call.result?.exitCode).toBe(0);
    }
    // Earlier snapshot remained immutable after later in-place updates.
    const afterEmptyStart = snapshots[1].turns[0].work[0];
    expect(afterEmptyStart.kind === "tool" && afterEmptyStart.call.input).toEqual({});
  });

  it("deduplicates Codex commandExecution/shell, apply_patch/file_edits, and reasoning cleanly", () => {
    const events: AgentEvent[] = [
      makeEvent("codex", 1, "2026-12-05T10:00:00.000Z", { type: "user_message", text: "Fix build", queued: false }),
      makeEvent("codex", 2, "2026-12-05T10:00:04.000Z", { type: "reasoning", text: "Inspecting compiler output first." }),
      makeEvent("codex", 3, "2026-12-05T10:00:05.000Z", { type: "tool_call_started", callId: "cmd-1", name: "commandExecution", toolType: "shell", input: { command: "pnpm build" } }),
      makeEvent("codex", 4, "2026-12-05T10:00:05.500Z", { type: "tool_call_started", callId: "cmd-1", name: "shell", toolType: "shell", input: { command: "pnpm build", cwd: "/repo" } }),
      makeEvent("codex", 5, "2026-12-05T10:00:07.000Z", { type: "tool_call_completed", callId: "cmd-1", result: { text: "ok", isError: false, exitCode: 0 } }),
      makeEvent("codex", 6, "2026-12-05T10:00:08.000Z", { type: "tool_call_started", callId: "patch-1", name: "apply_patch", toolType: "file_edit", input: { paths: ["/repo/src/app.ts"] } }),
      makeEvent("codex", 7, "2026-12-05T10:00:08.100Z", { type: "file_edits", callId: "patch-1", edits: [{ path: "/repo/src/app.ts", kind: "update", unified: "@@\n-a\n+b" }] }),
      makeEvent("codex", 8, "2026-12-05T10:00:08.200Z", { type: "tool_call_started", callId: "patch-1", name: "apply_patch", toolType: "file_edit", input: { paths: ["/repo/src/app.ts"] } }),
      makeEvent("codex", 9, "2026-12-05T10:00:09.000Z", { type: "tool_call_completed", callId: "patch-1", result: { text: "patched", isError: false } }),
      makeEvent("codex", 10, "2026-12-05T10:00:12.000Z", { type: "assistant_text", text: "Build is green." }),
      makeEvent("codex", 11, "2026-12-05T10:00:12.000Z", { type: "turn_completed", status: "ok", durationMs: 12_000, authFailed: false }),
    ];

    const transcript = buildTranscript(events, false);
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0].toolCount).toBe(2);
    expect(transcript.turns[0].work.map((w) => w.kind)).toEqual(["reasoning", "tool", "tool", "text"]);
    const patchItem = transcript.turns[0].work[2];
    expect(patchItem.kind).toBe("tool");
    if (patchItem.kind === "tool") {
      expect(patchItem.call.edits).toHaveLength(1);
      expect(patchItem.call.result?.text).toBe("patched");
    }
  });

  it("deduplicates ACP tool_call_started updates with null locations and duplicate subagent_started", () => {
    const events: AgentEvent[] = [
      makeEvent("acp", 1, "2026-12-05T10:00:00.000Z", { type: "user_message", text: "Check files", queued: false }),
      makeEvent("acp", 2, "2026-12-05T10:00:01.000Z", { type: "tool_call_started", callId: "acp-1", name: "read", toolType: "file_read", input: { locations: null } }),
      makeEvent("acp", 3, "2026-12-05T10:00:01.200Z", { type: "tool_call_started", callId: "acp-1", name: "read", toolType: "file_read", input: { file_path: "/repo/README.md" } }),
      makeEvent("acp", 4, "2026-12-05T10:00:02.000Z", { type: "tool_call_completed", callId: "acp-1", result: { text: "# Readme", isError: false } }),
      makeEvent("acp", 5, "2026-12-05T10:00:02.500Z", { type: "subagent_started", agentId: "sub-1", label: "Explore" }),
      makeEvent("acp", 6, "2026-12-05T10:00:02.600Z", { type: "subagent_started", agentId: "sub-1", label: "Explore src/" }),
      makeEvent("acp", 7, "2026-12-05T10:00:03.000Z", { type: "subagent_completed", agentId: "sub-1" }),
    ];

    const transcript = buildTranscript(events, false);
    expect(transcript.turns[0].toolCount).toBe(1);
    expect(transcript.turns[0].work).toHaveLength(2);
    const [tool, sub] = transcript.turns[0].work;
    expect(tool.kind === "tool" && tool.call.input).toEqual({ file_path: "/repo/README.md" });
    expect(sub).toMatchObject({ kind: "subagent", agentId: "sub-1", label: "Explore src/", done: true });
  });

  it("never overwrites a running or completed tool row when a provider reuses or omits callId", () => {
    const events: AgentEvent[] = [
      makeEvent("acp", 1, "2026-12-06T21:00:00.000Z", { type: "user_message", text: "Review PR 276", queued: false }),
      // First call with reused id "exec-1" is still running.
      makeEvent("acp", 2, "2026-12-06T21:00:01.000Z", {
        type: "tool_call_started",
        callId: "exec-1",
        name: "execute",
        toolType: "shell",
        input: { command: "cd /repo/review-latest-pr-dev && gh pr checks 276 --watch --interval 15" },
      }),
      // Distinct command colliding on the same callId must NOT mutate the running row's command.
      makeEvent("acp", 3, "2026-12-06T21:00:02.000Z", {
        type: "tool_call_started",
        callId: "exec-1",
        name: "execute",
        toolType: "shell",
        input: { command: "git checkout main && git log -n 5", description: "Check out main and git log" },
      }),
      makeEvent("acp", 4, "2026-12-06T21:00:03.000Z", {
        type: "tool_call_completed",
        callId: "exec-1",
        result: { text: "Switched to branch 'main'", isError: false, exitCode: 0 },
      }),
      // Two empty-callId calls must get distinct synthetic callIds and keys.
      makeEvent("acp", 5, "2026-12-06T21:00:04.000Z", {
        type: "tool_call_started",
        callId: "",
        name: "execute",
        toolType: "shell",
        input: { command: "dotnet build" },
      }),
      makeEvent("acp", 6, "2026-12-06T21:00:05.000Z", {
        type: "tool_call_completed",
        callId: "",
        result: { text: "Build succeeded", isError: false, exitCode: 0 },
      }),
      makeEvent("acp", 7, "2026-12-06T21:00:06.000Z", {
        type: "tool_call_started",
        callId: "",
        name: "execute",
        toolType: "shell",
        input: { command: "dotnet test" },
      }),
    ];

    const transcript = buildTranscript(events, true);
    expect(transcript.turns).toHaveLength(1);
    const tools = transcript.turns[0].work.filter((w): w is Extract<typeof w, { kind: "tool" }> => w.kind === "tool");
    expect(tools).toHaveLength(4);
    // All React keys and callIds are strictly unique.
    expect(new Set(tools.map((t) => t.key)).size).toBe(4);
    expect(new Set(tools.map((t) => t.call.callId)).size).toBe(4);
    // Original running PR-checks row kept its exact command intact.
    expect(tools[0].call.input).toEqual({ command: "cd /repo/review-latest-pr-dev && gh pr checks 276 --watch --interval 15" });
    expect(tools[0].call.result).toBeUndefined();
    // Second distinct command kept its own row and received the completion.
    expect(tools[1].call.input).toEqual({ command: "git checkout main && git log -n 5", description: "Check out main and git log" });
    expect(tools[1].call.result?.text).toBe("Switched to branch 'main'");
    // Empty-callId calls stayed distinct.
    expect(tools[2].call.input).toEqual({ command: "dotnet build" });
    expect(tools[2].call.result?.text).toBe("Build succeeded");
    expect(tools[3].call.input).toEqual({ command: "dotnet test" });
    expect(tools[3].call.result).toBeUndefined();
  });

  it("preserves description when a repeated tool_call_started omits it for the same command", () => {
    const events: AgentEvent[] = [
      makeEvent("claude", 1, "2026-12-06T21:00:00.000Z", { type: "user_message", text: "Check git", queued: false }),
      makeEvent("claude", 2, "2026-12-06T21:00:01.000Z", {
        type: "tool_call_started",
        callId: "b-desc",
        name: "Bash",
        toolType: "shell",
        input: { command: "git checkout main && git log -n 5", description: "Check out main and git log" },
      }),
      makeEvent("claude", 3, "2026-12-06T21:00:01.200Z", {
        type: "tool_call_started",
        callId: "b-desc",
        name: "Bash",
        toolType: "shell",
        input: { command: "git checkout main && git log -n 5" },
      }),
    ];

    const transcript = buildTranscript(events, true);
    const tool = transcript.turns[0].work[0];
    expect(tool.kind).toBe("tool");
    if (tool.kind === "tool") {
      expect(tool.call.input).toEqual({
        command: "git checkout main && git log -n 5",
        description: "Check out main and git log",
      });
    }
  });
});

it.each(["ok", "aborted"] as const)("keeps separate Codex replies on Send now and replay after %s", (status) => {
  const queue = { items: [{ id: "q", text: "Next", images: [] }], paused: false, sending: null, next: "q", error: null };
  const payloads: Payload[] = [
    { type: "user_message", text: "Start", queued: false },
    { type: "turn_started" },
    { type: "assistant_text", text: "Checking." },
    { type: "held_queue", queue },
    { type: "assistant_text", text: "Verified." },
    { type: "turn_completed", status, finalText: "Verified." },
    { type: "user_message", text: "Next", queued: false },
    { type: "held_queue", queue: { ...queue, items: [], next: null } },
    { type: "turn_started" },
  ];
  const events = payloads.map((payload, seq): AgentEvent => ({
    id: String(seq), seq: seq + 1, sessionId: "s", tabId: "t", harness: "codex", ts: "2026-12-01T10:00:00Z", payload,
  }));
  const reducer = new TranscriptReducer();
  for (const event of events) reducer.push(event);
  for (const { turns } of [reducer.snapshot(true), buildTranscript(events, false)]) {
    expect(turns[0].work).toMatchObject([{ kind: "text", text: "Checking." }, { kind: "text", text: "Verified." }]);
    expect(turns[1].prompt?.text).toBe("Next");
  }
});

describe("a stopped turn's final reply", () => {
  const ev = (seq: number, payload: Payload): AgentEvent => ({
    id: `stop-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-12-01T10:00:00Z", payload,
  });
  const texts = (turn: { work: { kind: string }[] }) => turn.work.flatMap((item) => (item.kind === "text" ? [(item as { text: string }).text] : []));

  it("reads as an answer, not as an error, when nothing streamed before the stop", () => {
    const transcript = buildTranscript([
      ev(1, { type: "user_message", text: "go", queued: false }),
      ev(2, { type: "turn_started" }),
      ev(3, { type: "turn_completed", status: "aborted", finalText: "Here is **what** I found so far.", authFailed: false }),
    ], false);
    const turn = transcript.turns.at(-1)!;
    expect(texts(turn)).toEqual(["Here is **what** I found so far."]);
    expect(turn.finalText).toBeUndefined();
  });

  it("adds a reply that differs from the last streamed text once", () => {
    const transcript = buildTranscript([
      ev(1, { type: "user_message", text: "go", queued: false }),
      ev(2, { type: "turn_started" }),
      ev(3, { type: "assistant_text", text: "Looking at the logs." }),
      ev(4, { type: "turn_completed", status: "aborted", finalText: "The build broke in step two.", authFailed: false }),
    ], false);
    const turn = transcript.turns.at(-1)!;
    expect(texts(turn)).toEqual(["Looking at the logs.", "The build broke in step two."]);
    expect(turn.finalText).toBeUndefined();
  });

  it("does not repeat a reply that already streamed", () => {
    const transcript = buildTranscript([
      ev(1, { type: "user_message", text: "go", queued: false }),
      ev(2, { type: "turn_started" }),
      ev(3, { type: "assistant_text", text: "Half way there." }),
      ev(4, { type: "turn_completed", status: "aborted", finalText: " Half way there. ", authFailed: false }),
    ], false);
    const turn = transcript.turns.at(-1)!;
    expect(texts(turn)).toEqual(["Half way there."]);
    expect(turn.finalText).toBeUndefined();
  });

  it("keeps a failed turn's last words as its error", () => {
    const transcript = buildTranscript([
      ev(1, { type: "user_message", text: "go", queued: false }),
      ev(2, { type: "turn_started" }),
      ev(3, { type: "turn_completed", status: "error", finalText: "API error: overloaded", authFailed: false }),
    ], false);
    const turn = transcript.turns.at(-1)!;
    expect(texts(turn)).toEqual([]);
    expect(turn.finalText).toBe("API error: overloaded");
  });
});

describe("a turn saved as failed when a stop signal ended its agent", () => {
  const event = (seq: number, payload: Payload): AgentEvent => ({ id: `k-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-11-30T09:00:00Z", payload });
  const FAILED = "The agent encountered an error. Review the conversation before continuing.";
  const ended = (detail: string) =>
    buildTranscript([
      event(1, { type: "user_message", text: "List the TODO comments in the parser", queued: false }),
      event(2, { type: "turn_started" }),
      event(3, { type: "error", message: FAILED, fatal: false }),
      event(4, { type: "turn_completed", status: "error", finalText: FAILED, detail, authFailed: false }),
    ], false).turns[0];

  it("reads as stopped, as the runtime now records it, with no error left in the turn", () => {
    for (const detail of ["provider exited (143)", "provider exited (130)", "provider exited (129)", "provider exited (143): Terminated"]) {
      const turn = ended(detail);
      expect(turn.completed?.status, detail).toBe("aborted");
      expect(turn.finalText, detail).toBeUndefined();
      expect(turn.detail, detail).toBeUndefined();
      expect(turn.work.filter((item) => item.kind === "error"), detail).toEqual([]);
    }
  });

  it("takes back only the error the exit wrote, whatever it says, and keeps the turn's own errors", () => {
    const LOST = "The connection was lost. The process outcome is unknown.";
    const turn = buildTranscript([
      event(1, { type: "user_message", text: "List the TODO comments in the parser", queued: false }),
      event(2, { type: "turn_started" }),
      event(3, { type: "error", message: FAILED, fatal: false }),
      event(4, { type: "assistant_text", text: "Reading the parser." }),
      event(5, { type: "error", message: LOST, fatal: false }),
      event(6, { type: "turn_completed", status: "error", finalText: FAILED, detail: "provider exited (143)", authFailed: false }),
    ], false).turns[0];
    expect(turn.completed?.status).toBe("aborted");
    expect(turn.work.filter((item) => item.kind === "error").map((item) => item.kind === "error" && item.text)).toEqual([FAILED]);
  });

  it("stays a failure for a crash or a kill", () => {
    for (const detail of ["provider exited (1)", "provider exited (137)", "provider exited (1430)"]) {
      const turn = ended(detail);
      expect(turn.completed?.status, detail).toBe("error");
      expect(turn.finalText, detail).toBe(FAILED);
    }
  });
});

describe("cutOffByRestart", () => {
  const notice = "The workspace runtime restarted and the agent process running this turn ended.";
  const turnOf = (...payloads: Payload[]) => buildTranscript(payloads.map((payload, index) => ({ id: `e${index}`, seq: index + 1, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-01-01T00:00:00Z", payload }) as AgentEvent), false).turns.at(-1);
  const asked = { type: "user_message", text: "go", queued: false } as Payload;

  it("is a turn whose last word is the restart notice", () => {
    expect(cutOffByRestart(turnOf(asked, { type: "assistant_text", text: "1" } as Payload, { type: "status", text: notice } as Payload))).toBe(true);
    // Something was said since, it ended by itself, another notice, nothing at all.
    expect(cutOffByRestart(turnOf(asked, { type: "status", text: notice } as Payload, { type: "assistant_text", text: "back" } as Payload))).toBe(false);
    expect(cutOffByRestart(turnOf(asked, { type: "status", text: notice } as Payload, { type: "turn_completed", status: "ok", authFailed: false } as Payload))).toBe(false);
    expect(cutOffByRestart(turnOf(asked, { type: "status", text: "Retrying" } as Payload))).toBe(false);
    expect(cutOffByRestart(undefined)).toBe(false);
  });
});

describe("withoutStatusBlock", () => {
  it("hides top-level terminalx-status blocks from replies while keeping prose and spacing intact", () => {
    const blocked = "Please don't merge yet.\n\n```terminalx-status\n{\"status\": \"blocked\", \"checks\": \"none\", \"summary\": \"Team resumed.\"}\n```";
    expect(withoutStatusBlock(blocked)).toBe("Please don't merge yet.");
    expect(withoutStatusBlock("```terminalx-status\n{\"status\": \"done\", \"checks\": \"passed\"}\n```")).toBe("");
    // Middle and trailing blocks collapse cleanly into a single paragraph break.
    const multi = "First part.\n\n```terminalx-status\n{\"status\":\"blocked\"}\n```\n\nSecond part.\n\n  ```TerminalX-Status  \n{\"status\":\"done\",\"summary\":\"Fixed ```code``` fence\"}\n  ```  ";
    expect(withoutStatusBlock(multi)).toBe("First part.\n\nSecond part.");
    // CRLF endings and status block before prose.
    expect(withoutStatusBlock("```terminalx-status\r\n{\"status\":\"blocked\"}\r\n```\r\n\r\nStill working.")).toBe("Still working.");
    // Indentation of surrounding prose or indented code is preserved.
    expect(withoutStatusBlock("    indented()\n\n```terminalx-status\n{\"status\":\"done\"}\n```")).toBe("    indented()");
    // CommonMark §4.5: a line starting with a triple-backtick inline code span is not an opening code fence.
    const inlineTriple = "```foo``` is an inline span.\n\n```terminalx-status\n{\"status\":\"blocked\"}\n```";
    expect(withoutStatusBlock(inlineTriple)).toBe("```foo``` is an inline span.");
  });

  it("leaves quoted examples, indented blocks, inline mentions, and unrelated fences alone", () => {
    const fourTick = "Example:\n\n````markdown\n```terminalx-status\n{\"status\": \"done\"}\n```\n````";
    expect(withoutStatusBlock(fourTick)).toBe(fourTick);
    const tilde = "~~~\n```terminalx-status\n{\"status\": \"done\"}\n```\n~~~";
    expect(withoutStatusBlock(tilde)).toBe(tilde);
    const threeTick = "For example:\n\n```text\n```terminalx-status\n{\"status\":\"done\"}\n```\n```";
    expect(withoutStatusBlock(threeTick)).toBe(threeTick);
    const indented = "    ```terminalx-status\n    {\"status\":\"done\"}\n    ```";
    expect(withoutStatusBlock(indented)).toBe(indented);
    const inline = "End your reply with a `terminalx-status` block.";
    expect(withoutStatusBlock(inline)).toBe(inline);
    const review = "Reviewed.\n\n```terminalx-review\n{\"verdict\":\"merge\"}\n```";
    expect(withoutStatusBlock(review)).toBe(review);
  });

  it("withholds a partial or unclosed trailing status fence while streaming without delaying normal code fences", () => {
    expect(withoutStatusBlock("Done.\n\n```", { streaming: true })).toBe("Done.");
    expect(withoutStatusBlock("Done.\n\n```t", { streaming: true })).toBe("Done.");
    expect(withoutStatusBlock("Done.\n\n```terminalx-stat", { streaming: true })).toBe("Done.");
    expect(withoutStatusBlock("Done.\n\n```terminalx-status\n{\"status\": \"blocked\"", { streaming: true })).toBe("Done.");
    // Non-matching code fence labels render immediately while streaming.
    expect(withoutStatusBlock("Done.\n\n```ts", { streaming: true })).toBe("Done.\n\n```ts");
    expect(withoutStatusBlock("Done.\n\n```\ncode", { streaming: true })).toBe("Done.\n\n```\ncode");
    // Outside streaming, a bare or partial fence is never treated as a status block.
    expect(withoutStatusBlock("Done.\n\n```t")).toBe("Done.\n\n```t");
    // An unclosed status block (for example from an aborted turn) is still hidden.
    expect(withoutStatusBlock("Halfway.\n\n```terminalx-status\n{\"status\": \"blocked\"")).toBe("Halfway.");
  });

  it("strips status blocks in TranscriptReducer for assistant_text and turn_completed finalText", () => {
    const ev = (seq: number, payload: Payload): AgentEvent => ({
      id: `st-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-12-25T16:46:00Z", payload,
    });
    const reply = "The team resumed.\n\n```terminalx-status\n{\"status\": \"blocked\", \"checks\": \"none\", \"summary\": \"Team resumed.\"}\n```";
    const statusOnly = "```terminalx-status\n{\"status\": \"done\", \"checks\": \"passed\"}\n```";
    const transcript = buildTranscript([
      ev(1, { type: "user_message", text: "Continue", queued: false }),
      ev(2, { type: "assistant_text", text: reply }),
      ev(3, { type: "assistant_text", text: statusOnly }),
      ev(4, { type: "turn_completed", status: "ok", finalText: reply, authFailed: false }),
    ], false);
    const turn = transcript.turns[0];
    expect(turn.work.filter((item) => item.kind === "text").map((item) => item.kind === "text" && item.text)).toEqual(["The team resumed."]);
    expect(turn.finalText).toBeUndefined();

    // A turn whose reply arrived only in turn_completed.finalText also hides the block.
    const fromFinal = buildTranscript([
      ev(1, { type: "user_message", text: "Check", queued: false }),
      ev(2, { type: "turn_completed", status: "ok", finalText: reply, authFailed: false }),
    ], false).turns[0];
    expect(fromFinal.work.filter((item) => item.kind === "text").map((item) => item.kind === "text" && item.text)).toEqual(["The team resumed."]);

    // A status-only turn_completed leaves no empty text item.
    const onlyBlock = buildTranscript([
      ev(1, { type: "user_message", text: "Report", queued: false }),
      ev(2, { type: "turn_completed", status: "ok", finalText: statusOnly, authFailed: false }),
    ], false).turns[0];
    expect(onlyBlock.work.filter((item) => item.kind === "text")).toEqual([]);
  });

  it("matches full line-by-line status stripping across long incremental streams, CRLF splits, partial fences, and prefix edits", () => {
    const referenceWithoutStatus = (text: string, streaming: boolean): string => {
      if (!text.includes("```")) return text;
      if (!streaming && !/terminalx-status/i.test(text)) return text;
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const lines = text.split("\n");
      const segments: string[][] = [];
      let current: string[] = [];
      let inOther: { char: string; len: number } | null = null;
      let inStatusLen = 0;
      let removed = false;
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (inStatusLen > 0) {
          const close = /^ {0,3}(`{3,})[ \t]*$/.exec(line);
          if (close && close[1].length >= inStatusLen) inStatusLen = 0;
          continue;
        }
        if (inOther) {
          current.push(line);
          const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
          if (close && close[1][0] === inOther.char && close[1].length >= inOther.len) inOther = null;
          continue;
        }
        const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
        if (open) {
          const marker = open[1];
          if (marker[0] === "`" && open[2].includes("`")) {
            current.push(line);
            continue;
          }
          const lower = open[2].trim().toLowerCase();
          if (marker[0] === "`") {
            if (lower === "terminalx-status") {
              inStatusLen = marker.length;
              removed = true;
              segments.push(current);
              current = [];
              continue;
            }
            if (streaming && i === lines.length - 1 && (lower === "" || "terminalx-status".startsWith(lower))) {
              removed = true;
              segments.push(current);
              current = [];
              break;
            }
          }
          inOther = { char: marker[0], len: marker.length };
        }
        current.push(line);
      }
      if (!removed) return text;
      segments.push(current);
      const cleaned: string[] = [];
      for (let i = 0; i < segments.length; i++) {
        let s = 0;
        let e = segments[i].length;
        if (i > 0) while (s < e && segments[i][s].trim() === "") s++;
        if (i < segments.length - 1) while (e > s && segments[i][e - 1].trim() === "") e--;
        if (e > s) cleaned.push(segments[i].slice(s, e).join(eol));
      }
      return cleaned.join(`${eol}${eol}`);
    };

    const body =
      ("Summary paragraph.\n\n```ts\nexport const n = 1;\n```\n\n").repeat(120) +
      "Quoted example:\n\n````md\n```terminalx-status\n{\"status\":\"done\"}\n```\n````\n\n" +
      "~~~txt\n```terminalx-status\n```\n~~~\n\n" +
      "Before status.\n\n  ```TerminalX-Status  \n{\"status\":\"blocked\"}\n  ```  \n\nAfter status.\n\n```terminalx-status\n{\"status\":\"done\"}\n```";

    // Stream past the 4 KB cache threshold in small chunks covering partial fence prefixes.
    for (let pos = 4000; pos <= body.length; pos += 7) {
      const slice = body.slice(0, pos);
      expect(withoutStatusBlock(slice, { streaming: true })).toBe(referenceWithoutStatus(slice, true));
    }
    // Verify identical text transitioning from streaming: true -> false (with trailing partial fence).
    const partial = `${"x".repeat(4500)}\n\n\`\`\`terminalx-st`;
    expect(withoutStatusBlock(partial, { streaming: true })).toBe(referenceWithoutStatus(partial, true));
    expect(withoutStatusBlock(partial, { streaming: false })).toBe(referenceWithoutStatus(partial, false));

    // Verify CRLF split across streaming deltas past cache threshold.
    const crlfDoc = `${"line\r\n".repeat(800)}\r\n\`\`\`terminalx-status\r\n{"status":"done"}\r\n\`\`\`\r\n\r\nTail.\r\n`;
    for (let pos = 4790; pos <= crlfDoc.length; pos += 1) {
      const slice = crlfDoc.slice(0, pos);
      expect(withoutStatusBlock(slice, { streaming: true })).toBe(referenceWithoutStatus(slice, true));
    }

    // Verify non-monotonic prefix edit invalidates the cache safely.
    const base = `${"alpha\n".repeat(800)}End.`;
    expect(withoutStatusBlock(base, { streaming: true })).toBe(base);
    const mutated = `\`\`\`terminalx-status\n{"status":"done"}\n\`\`\`\n\n${base}`;
    expect(withoutStatusBlock(mutated, { streaming: true })).toBe(referenceWithoutStatus(mutated, true));
  });
});

describe("a question the agent stopped waiting for", () => {
  const questions: Question[] = [{ question: "Ship it?", header: "Release", multiSelect: false, freeText: true, options: [{ label: "Yes" }, { label: "No" }] }];
  const event = (seq: number, payload: Payload): AgentEvent => ({ id: `e${seq}`, seq, sessionId: "s", tabId: "t", harness: "codex", ts: `2026-12-05T10:00:${String(seq).padStart(2, "0")}Z`, payload });
  const asked = (label = "Lapsed", asks = questions) => [
    event(1, { type: "user_message", text: "Release it", queued: false }),
    event(2, { type: "questions_asked", requestId: "q1", toolUseId: "", questions: asks }),
    event(3, { type: "permission_decided", requestId: "q1", allowed: false, label, automatic: true }),
  ];
  const late = (events: AgentEvent[]) => buildTranscript(events, true).lateQuestion;

  it("can still be answered, also after the turn ended, until somebody writes", () => {
    expect(buildTranscript(asked(), true).pendingAsks).toEqual([]);
    expect(late(asked())).toMatchObject({ requestId: "q1", kind: "questions", questions });
    const ended = [...asked(), event(4, { type: "turn_completed", status: "ok", authFailed: false })];
    expect(late(ended)).toMatchObject({ requestId: "q1" });
    expect(late([...ended, event(5, { type: "user_message", text: "Leave it for now", queued: false })])).toBeUndefined();
    expect(late([...asked(), event(4, { type: "user_message", text: "Leave it for now", queued: true })])).toBeUndefined();
  });

  it("gives way to the question the agent asks next", () => {
    const next = [...asked(), event(4, { type: "questions_asked", requestId: "q2", toolUseId: "", questions })];
    expect(late(next)).toBeUndefined();
    expect(late([...next, event(5, { type: "permission_decided", requestId: "q2", allowed: true, label: "Answered", automatic: false })])).toBeUndefined();
  });

  it("is never offered for a permission, a withdrawn question or one that asks for a secret", () => {
    expect(late(asked("Cancelled"))).toBeUndefined();
    expect(late(asked("Lapsed", [{ ...questions[0], secret: true }]))).toBeUndefined();
    expect(late([
      event(1, { type: "user_message", text: "Clean up", queued: false }),
      event(2, { type: "permission_requested", requestId: "p1", toolUseId: "", toolName: "Bash", input: { command: "rm -rf build" }, options: [] }),
      event(3, { type: "permission_decided", requestId: "p1", allowed: false, label: "Lapsed", automatic: true }),
    ])).toBeUndefined();
  });

  it("is answered in a message that names the question", () => {
    expect(lateAnswer({ "Ship it?": "Yes" })).toBe("My answer to your earlier question “Ship it?”: Yes");
    expect(lateAnswer({ "Ship it?": "Yes", "Which branch?": "main" })).toBe("My answers to your earlier questions:\n- “Ship it?”: Yes\n- “Which branch?”: main");
  });
});

describe("ConversationView lazy snapshots and append-only continuity", () => {
  const mk = (seq: number, payload: Payload): AgentEvent => ({
    id: `cv-${seq}`,
    seq,
    sessionId: "s",
    tabId: "t",
    harness: "claude",
    ts: `2026-12-08T10:00:${String(seq).padStart(2, "0")}Z`,
    payload,
  });

  it("defers copying events and conversation sets until read while preserving reference stability", () => {
    const view = new ConversationView(null, false, true);
    const events: AgentEvent[] = [mk(1, { type: "user_message", text: "First", queued: false })];
    view.update(events);
    const firstEvents = view.events();
    const firstTalked = view.conversationsWithMessages();
    expect(firstEvents).toHaveLength(1);
    expect(view.events()).toBe(firstEvents);
    expect(view.conversationsWithMessages()).toBe(firstTalked);

    // No-op update keeps the exact same array and set references.
    view.update(events);
    expect(view.events()).toBe(firstEvents);
    expect(view.conversationsWithMessages()).toBe(firstTalked);

    // Multiple appends before reading materialize one fresh array without mutating earlier snapshots.
    events.push(mk(2, { type: "assistant_text", text: "Answer" }));
    view.update(events);
    events.push(mk(3, { type: "turn_completed", status: "ok", authFailed: false }));
    view.update(events);
    const updatedEvents = view.events();
    expect(updatedEvents).toHaveLength(3);
    expect(updatedEvents).not.toBe(firstEvents);
    expect(firstEvents).toHaveLength(1);
    expect(view.events()).toBe(updatedEvents);
  });

  it("rebuilds cleanly when the leading event is replaced in place and tracks usage_update coalescing", () => {
    const view = new ConversationView(null, false, true);
    const first = mk(1, { type: "user_message", text: "Original", queued: false });
    const usage = mk(2, { type: "usage_update", contextUsed: 1000, contextMax: 200000 });
    const events: AgentEvent[] = [first, usage];
    view.update(events);
    expect(view.transcript(false).turns[0].prompt?.text).toBe("Original");

    // In-place usage coalescing stays append-only without rebuilding from scratch.
    const nextUsage = mk(3, { type: "usage_update", contextUsed: 2500, contextMax: 200000 });
    replaceUsageEventInPlace(events, 1, nextUsage);
    expect(isAppendOnlyContinuation(events, 2, first, usage, 0)).toEqual({ ok: true, usageReplacementVersion: 1 });
    view.update(events);
    expect(view.transcript(false).contextUsed).toBe(2500);

    // Replacing index 0 in place invalidates continuity and triggers a full replay.
    events[0] = mk(1, { type: "user_message", text: "Rewritten", queued: false });
    expect(isAppendOnlyContinuation(events, 2, first, nextUsage, 1).ok).toBe(false);
    view.update(events);
    expect(view.transcript(false).turns[0].prompt?.text).toBe("Rewritten");
  });

  it("maintains exact incremental recovery, heldQueue, changeRangeEvents, and lastUserTurnSeq across appends, prepends, resets, and multi-conversation logs", () => {
    const view = new ConversationView("conv-a", true, false, "conv-a");
    const held: HeldQueue = {
      items: [{ id: "h1", text: "Next prompt", images: [] }],
      paused: false,
      sending: "h1",
      next: null,
      error: null,
    };

    const log: AgentEvent[] = [
      mk(10, { type: "user_message", text: "Initial", queued: false, baseline: "b10" }),
      mk(11, { type: "recovery", kind: "timeout" }),
      mk(12, { type: "held_queue", queue: held }),
      mk(13, { type: "assistant_text", text: "Making progress" }),
    ];
    view.update(log);
    expect(view.recovery()).toBeNull();
    expect(view.recovery()).toBe(recoveryFromEvents(view.events()));
    expect(view.heldQueue()).toEqual(held);
    expect(view.heldQueue()).toEqual(heldQueueFrom(view.events()));
    expect(view.lastUserTurnSeq()).toBe(10);
    expect(view.changeRangeEvents().map((e) => e.seq)).toEqual([10]);
    expect(view.tailEvents().map((e) => e.seq)).toEqual([13]);

    // Appending non-boundary events keeps changeRangeEvents reference stable.
    const stableChangeEvents = view.changeRangeEvents();
    const versionBefore = view.eventVersion();
    log.push(mk(14, { type: "recovery", kind: "failed" }));
    log.push(mk(15, { type: "user_message", text: RECOVERY_PROMPT, queued: false }));
    view.update(log);
    expect(view.eventVersion()).toBe(versionBefore + 1);
    expect(view.changeRangeEvents()).toBe(stableChangeEvents);
    // RECOVERY_PROMPT clears recovery but does not advance lastUserTurnSeq.
    expect(view.recovery()).toBeNull();
    expect(view.recovery()).toBe(recoveryFromEvents(view.events()));
    expect(view.lastUserTurnSeq()).toBe(10);

    // Matching user_message clears claimed held item and turn_completed updates changeRangeEvents.
    log.push(mk(16, { type: "user_message", text: "Next prompt", queued: false, baseline: "b16" }));
    log.push(mk(17, { type: "turn_completed", status: "ok", head: "h17", authFailed: false }));
    view.update(log);
    expect(view.heldQueue().items).toEqual([]);
    expect(view.heldQueue()).toEqual(heldQueueFrom(view.events()));
    expect(view.changeRangeEvents().map((e) => e.seq)).toEqual([16, 17]);
    expect(view.lastUserTurnSeq()).toBe(16);

    // Events in another conversation do not alter conv-a's incremental state.
    log.push(mk(18, { type: "conversation", id: "conv-b" }));
    log.push(mk(19, { type: "recovery", kind: "signed_out" }));
    log.push(mk(20, { type: "user_message", text: "Other thread", queued: false, baseline: "b20" }));
    view.update(log);
    expect(view.recovery()).toBeNull();
    expect(view.lastUserTurnSeq()).toBe(16);
    expect(view.changeRangeEvents().map((e) => e.seq)).toEqual([16, 17]);

    // Pagination prepend (new array with older events before existing events) rebuilds cleanly.
    const prepended: AgentEvent[] = [
      mk(1, { type: "user_message", text: "Oldest", queued: false, baseline: "b1" }),
      mk(2, { type: "recovery", kind: "capacity" }),
      ...log,
    ];
    view.update(prepended);
    expect(view.recovery()).toBe(recoveryFromEvents(view.events()));
    expect(view.heldQueue()).toEqual(heldQueueFrom(view.events()));
    expect(view.changeRangeEvents().map((e) => e.seq)).toEqual([16, 17]);
    expect(view.lastUserTurnSeq()).toBe(16);

    // Full reset to an empty or shorter log clears all incremental state.
    view.update([]);
    expect(view.recovery()).toBeNull();
    expect(view.heldQueue()).toEqual(EMPTY_HELD_QUEUE);
    expect(view.changeRangeEvents()).toEqual([]);
    expect(view.lastUserTurnSeq()).toBeUndefined();
    expect(view.tailEvents()).toEqual([]);
  });
});
