import { describe, expect, it } from "vitest";
import cases from "./progressCases.json";
import type { AgentEvent, Payload } from "./events";
import { agentsWorking, runSteps, speaksForTeam, teamSteps } from "./groupProgress";
import { offersContinue, openSteps, progressInput, progressOf, progressText, testRunOf, type ProgressInput } from "./progress";
import { conversationSteps } from "./steps";
import { buildTranscript, type ToolCall } from "./transcript";

/** A conversation written as what happened, one minute apart, from 14:00. */
function talk(...payloads: (Payload | [Payload, Partial<AgentEvent>])[]) {
  const events = payloads.map((entry, i) => {
    const [payload, extra] = Array.isArray(entry) ? entry : [entry, {}];
    const ts = new Date(Date.UTC(2026, 0, 5, 14, i)).toISOString();
    return { id: `e${i}`, seq: i + 1, ts, messageTs: ts, sessionId: "s", tabId: "t", harness: "claude", payload, ...extra } as AgentEvent;
  });
  return buildTranscript(events, true);
}
const says = (text: string) => ({ type: "user_message", text, queued: false }) as Payload;
const ended = (status = "ok") => ({ type: "turn_completed", status }) as Payload;
let ids = 0;
const ran = (name: string, input: unknown, result: object = {}, toolType = "plan"): Payload[] => {
  const callId = `c${++ids}`;
  return [
    { type: "tool_call_started", callId, name, toolType, input } as Payload,
    { type: "tool_call_completed", callId, result: { text: "", isError: false, ...result } } as Payload,
  ];
};
const create = (id: number, subject: string) => ran("TaskCreate", { subject, description: "" }, { text: `Task #${id} created successfully: ${subject}` });
const update = (id: number, status: string) => ran("TaskUpdate", { taskId: String(id), status }, { text: `Updated task #${id} status` });
const shell = (command: string, result: object = {}) => ran("Bash", { command }, result, "shell");
const edit = (path: string): Payload[] => {
  const [start, end] = ran("Edit", { file_path: path }, {}, "file_edit") as [Payload & { callId: string }, Payload];
  return [start, { type: "file_edits", callId: start.callId, edits: [{ path, kind: "update", oldText: "a", newText: "b" }] } as Payload, end];
};
const steps = (...items: [string, string][]) => ran("mcp__terminalx__update_steps", { steps: items.map(([title, status]) => ({ title, status })) });
const titles = (list: ReturnType<typeof conversationSteps>) => list?.items.map((step) => `${step.title}: ${step.status}`);

describe("the standing line, shared by desktop and phone", () => {
  it.each(cases)("$name", ({ input, expected }) => {
    const progress = progressOf({ ...input, now: Date.parse(input.now) } as unknown as ProgressInput, "en-GB", "UTC");
    expect(progress && progressText(progress)).toBe(expected);
  });

  it("offers the steps that are not done to whoever goes on with them", () => {
    const progress = progressOf({ phase: "ended", now: 0, steps: { items: [{ title: "A", status: "done" }, { title: "B", status: "in_progress" }, { title: "C", status: "skipped" }, { title: "D", status: "pending" }] } });
    expect(openSteps(progress).map((step) => step.title)).toEqual(["B", "D"]);
    expect(openSteps(null)).toEqual([]);
  });
});

describe("when Continue is offered", () => {
  const offered = (transcript: ReturnType<typeof talk>, more: Partial<ProgressInput> = {}) =>
    offersContinue(progressOf({ ...progressInput(transcript, { working: false, now: 0 })!, ...more }), transcript);
  const open = steps(["Test", "done"], ["Mend", "pending"]);

  it("is offered where an agent ended its turn with its own steps open", () => {
    expect(offered(talk(says("Mend it"), ...open, ended()))).toBe(true);
  });

  it("is not offered where nothing is left, or nobody said what is", () => {
    expect(offered(talk(says("Mend it"), ...steps(["Test", "done"], ["Mend", "skipped"]), ended()))).toBe(false);
    // What the agent only says in its reply is not on record as a step.
    expect(offered(talk(says("Mend it"), ...edit("a.ts"), { type: "assistant_text", text: "Next I will run the tests." } as Payload, ended()), { focus: "Tests" })).toBe(false);
  });

  it("is not offered for a turn that was stopped or failed, which have their own notice", () => {
    expect(offered(talk(says("Mend it"), ...open, ended("aborted")))).toBe(false);
    expect(offered(talk(says("Mend it"), ...open, ended("error")))).toBe(false);
  });

  it("goes once the person wrote something else", () => {
    expect(offered(talk(says("Mend it"), ...open, ended(), says("Leave that. What is this file?"), ended()))).toBe(false);
  });

  it("is not offered for a team or a run, which go on without the chat", () => {
    expect(offered(talk(says("Mend it"), ...open, ended()), { scope: "Run" })).toBe(false);
  });

  it("is not offered while a question is open or a task of the agent still runs", () => {
    const ended1 = talk(says("Mend it"), ...open, ended());
    const progress = progressOf(progressInput(ended1, { working: false, now: 0 })!);
    const task = { id: "t1" } as (typeof ended1.tasks)[number];
    expect(offersContinue(progress, { ...ended1, tasks: [task] })).toBe(false);
    expect(offersContinue(progress, { ...ended1, lateQuestion: { requestId: "r" } as typeof ended1.lateQuestion })).toBe(false);
  });
});

describe("an agent's steps over a whole conversation", () => {
  it("joins a task made in one turn with its update two finished turns later", () => {
    const { turns } = talk(says("Mend it"), ...create(1, "Test"), ...create(2, "Mend"), ended(), says("Go on"), ...update(1, "completed"), ended(), says("And?"), ...update(2, "in_progress"), ended());
    expect(titles(conversationSteps(turns))).toEqual(["Test: done", "Mend: in_progress"]);
    expect(conversationSteps(turns)?.earlier).toBe(false);
  });

  it("keeps open steps when the person writes again, and says that they are from before", () => {
    const { turns } = talk(says("Mend it"), ...steps(["Test", "done"], ["Mend", "pending"]), ended(), says("How is it going?"), ended());
    expect(titles(conversationSteps(turns))).toEqual(["Test: done", "Mend: pending"]);
    expect(conversationSteps(turns)?.earlier).toBe(true);
  });

  it("lets a finished list go with the next message, and starts the next tasks on their own", () => {
    const first = [says("Mend it"), ...create(1, "Test"), ...update(1, "completed"), ended()];
    expect(titles(conversationSteps(talk(...first).turns))).toEqual(["Test: done"]);
    expect(conversationSteps(talk(...first, says("Thanks")).turns)).toBeNull();
    expect(titles(conversationSteps(talk(...first, says("Now the guide"), ...create(2, "Guide")).turns))).toEqual(["Guide: pending"]);
  });

  it("counts nothing when it knows that it has not seen the whole list", () => {
    expect(conversationSteps(talk(says("Go on"), ...create(4, "Guide"), ...update(3, "completed")).turns)).toBeNull();
  });

  it("does not take the same list sent again for a change", () => {
    const list: [string, string][] = [["Test", "done"], ["Mend", "in_progress"]];
    const once = conversationSteps(talk(says("Mend it"), ...steps(...list)).turns);
    const twice = conversationSteps(talk(says("Mend it"), ...steps(...list), ...steps(...list)).turns);
    expect(once?.changedAt).toBeTruthy();
    expect(twice?.changedAt).toBe(once?.changedAt);
  });

  it("does not take what the app notes after the end of a turn for a later turn", () => {
    const work = [says("Mend it"), ...steps(["Test", "done"], ["Mend", "pending"]), ended()];
    expect(conversationSteps(talk(...work, { type: "status", text: "Session closed." } as Payload).turns)?.earlier).toBe(false);
    expect(conversationSteps(talk(...work, { type: "assistant_text", text: "One more thing." } as Payload).turns)?.earlier).toBe(true);
  });

  it("does not give one agent's list to the agent that took over", () => {
    const { turns } = talk(says("Mend it"), ...steps(["Mend", "pending"]), ended(), [says("Go on"), { harness: "codex" }]);
    expect(conversationSteps(turns)).toBeNull();
  });
});

describe("what a conversation says of its progress", () => {
  const line = (transcript: ReturnType<typeof talk>, working = false) => {
    const input = progressInput(transcript, { working, now: Date.UTC(2026, 0, 5, 14, 12) });
    const progress = input && progressOf(input, "en-GB", "UTC");
    return progress && progressText(progress);
  };

  it("says that tests passed, and that files were edited since", () => {
    const work = [says("Mend it"), ...edit("a.ts"), ...shell("cd app && pnpm vitest run a.test.ts")];
    expect(line(talk(...work, ended()))).toBe("Ended · Tests passed at 14:05");
    expect(line(talk(...work, ...edit("b.ts"), ended()))).toBe("Ended · Tests passed at 14:05, before the last edit");
    expect(line(talk(...work, ended(), says("And b"), ...edit("b.ts"), ended()))).toBe("Ended · Tests passed at 14:05, before the last edit");
  });

  it("counts a file edited twice once, while the turn runs", () => {
    expect(line(talk(says("Mend it"), ...edit("a.ts"), ...edit("a.ts")), true)).toBe("Working · 1 file edited");
  });

  it("tells a stopped, a failed and an ended turn apart", () => {
    const plan = steps(["Mend", "pending"]);
    expect(line(talk(says("Mend it"), ...plan, ended("aborted")))).toMatch(/^Stopped · /);
    expect(line(talk(says("Mend it"), ...plan, ended("error")))).toMatch(/^Failed · /);
    expect(line(talk(says("Mend it"), ...plan, ended()))).toMatch(/^Ended · /);
  });

  it("says nothing for a talk without steps, edits or tests", () => {
    expect(line(talk(says("What is this?"), { type: "assistant_text", text: "I finished 3 of 7 steps and all tests pass." } as Payload, ended()))).toBeNull();
    expect(line(talk())).toBeNull();
  });
});

describe("which commands count as tests, and what their exit proves", () => {
  const outcome = (command: string, result: object = {}) =>
    testRunOf({ callId: "c", name: "Bash", toolType: "shell", input: { command }, seq: 1, result: { text: "", isError: false, ...result } } as ToolCall);

  it.each([
    ["pnpm vitest run a.test.ts", {}, "passed"],
    ["CI=1 npx vitest run", { exitCode: 0 }, "passed"],
    ["pnpm --dir mobile test src/a.test.ts", {}, "passed"],
    ["cd src-tauri && cargo nextest run --lib 2>&1", {}, "passed"],
    ["cd app && pytest -k 'a | b'", { isError: true }, "failed"],
    ["go test ./...", { exitCode: 1 }, "failed"],
    ["pytest && git push", { isError: true }, "ran"],
    ["pnpm build && pytest", { isError: true }, "ran"],
    ["cargo test | tail -5", {}, "ran"],
    ["cargo test; echo done", {}, "ran"],
    ["cargo test || true", {}, "ran"],
    ["git commit -m 'Run pytest in CI'", {}, null],
    ["grep -rn vitest package.json", {}, null],
    ["cargo test --no-run", {}, null],
    ["cat test.log", {}, null],
  ])("%s, %o: %s", (command, result, expected) => expect(outcome(command, result)).toBe(expected));

  it("does not judge a run that is still going or was sent to the background", () => {
    const call = { callId: "c", name: "Bash", toolType: "shell", seq: 1 };
    expect(testRunOf({ ...call, input: { command: "pytest" } })).toBeNull();
    expect(testRunOf({ ...call, input: { command: "pytest", run_in_background: true }, result: { text: "", isError: false } })).toBeNull();
  });
});

describe("a team and a run as a whole", () => {
  const workers = [{ name: "coordinator", state: "waiting", tabId: "t0" }, { name: "ui", state: "working", tabId: "t1" }, { name: "docs", state: "done", tabId: "t2" }];

  it("reads the overview the main agent published, corrected by agents that ended since", () => {
    const team = { workers, tasks: [{ title: "Old plan", status: "pending" }], overview: { updatedAt: "2026-01-05T14:00:00Z", overview: { tasks: [
      { title: "Screens", owners: ["@ui"], state: "active" }, { title: "Guide", owners: ["docs"], state: "active" }, { title: "Colours", owners: [], state: "needs_you" },
    ] } } };
    expect(teamSteps(team)).toEqual({ changedAt: "2026-01-05T14:00:00Z", steps: [
      { title: "Screens", status: "in_progress", by: "@ui" }, { title: "Guide", status: "done", by: "@docs" }, { title: "Colours", status: "needs_you" },
    ] });
  });

  it("falls back to the team's own plan, whose age is not on record", () => {
    const { steps, changedAt } = teamSteps({ workers, tasks: [{ title: "Screens", status: "inProgress", owner: "ui" }, { title: "Later", status: "pending" }, { title: "Extra", status: "skipped" }] });
    expect(steps.map((step) => step.status)).toEqual(["in_progress", "pending", "skipped"]);
    expect(changedAt).toBeUndefined();
  });

  it("shows the whole team in the main agent's chat only", () => {
    expect([speaksForTeam({ workers }, "t0"), speaksForTeam({ workers }, "t1"), speaksForTeam({ workers }, "elsewhere")]).toEqual([true, false, true]);
    expect(agentsWorking({ workers }, "t0")).toBe(1);
  });

  it("does not count a piece as done whose merge was refused", () => {
    expect(runSteps([
      { title: "A", state: "done" }, { title: "B", state: "done", merge: { state: "conflict" } }, { title: "C", state: "verifying" },
      { title: "D", state: "blocked", toLead: { for: "review" } }, { title: "E", state: "queued" }, { title: "F", state: "stopped" }, { title: "G", state: "skipped" },
    ]).map((step) => step.status)).toEqual(["done", "needs_you", "in_progress", "in_progress", "pending", "stopped", "skipped"]);
  });
});
