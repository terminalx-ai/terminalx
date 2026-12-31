import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/types/events";
import {
  extractBackgroundTasksFromTranscript,
  extractOverviewArtifacts,
  extractOverviewBackgroundTasks,
  extractOverviewGoals,
  extractOverviewPullRequests,
  extractOverviewSubagents,
  extractOverviewUploads,
  getOverviewTranscript,
  humanizeLabel,
} from "./rightPanelOverview";
import { buildTranscript, replaceUsageEventInPlace, type Turn } from "./transcript";

describe("rightPanelOverview extractors", () => {
  it("ignores background task messages quoted in shell output", () => {
    const report = "Tool is running as a background task with task id: conv/task-1";
    const base = { sessionId: "s", tabId: "t", harness: "antigravity", ts: "2026-12-08T15:54:00Z" };
    for (const text of [`Command output:\n${report}`, `${report}\\nTask Description: pnpm dev`, report, `${report}\nTask Description: pnpm dev`]) {
      const events: AgentEvent[] = [
        { ...base, id: "1", seq: 1, payload: {
          type: "tool_call_started", callId: "read", name: "execute", toolType: "shell", input: { command: "cat log" },
        } },
        { ...base, id: "2", seq: 2, payload: {
          type: "tool_call_completed", callId: "read", result: { text, isError: false },
        } },
      ];
      expect(extractOverviewBackgroundTasks(events, [])).toEqual([]);
    }
  });

  it("humanizes filenames and slugs cleanly", () => {
    expect(humanizeLabel("media_1796741545827_e3513cbd.png")).toBe("Media 1796741545827 E3513cbd");
    expect(humanizeLabel("/tmp/artifacts/architecture_simplification_plan.md")).toBe("Architecture Simplification Plan");
  });

  it("extracts Pull Requests, Subagents, Background Tasks, Goals, Artifacts, and Uploads from session events", () => {
    const events: AgentEvent[] = [
      {
        id: "u1",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 1,
        ts: "2026-12-08T10:00:00Z",
        payload: {
          type: "user_message",
          text: "/goal Ship browser login import cleanly",
          queued: false,
          images: [{ url: "file:///tmp/media_1796741545827_e3513cbd.png", name: "media_1796741545827_e3513cbd.png" }],
          files: [{ path: "/tmp/spec.pdf", name: "spec.pdf", mediaType: "application/pdf", size: 120 }],
        },
      },
      {
        id: "c1",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 2,
        ts: "2026-12-08T10:00:05Z",
        payload: {
          type: "tool_call_started",
          callId: "steps-1",
          name: "update_steps",
          toolType: "other",
          input: {
            steps: [
              { title: "Build backend", status: "done" },
              { title: "Verify UI", status: "in_progress" },
            ],
          },
        },
      },
      {
        id: "c2",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 3,
        ts: "2026-12-08T10:00:10Z",
        payload: {
          type: "tool_call_started",
          callId: "sub-1",
          name: "invoke_subagent",
          toolType: "other",
          input: { Role: "Codebase Researcher", TypeName: "research", Prompt: "Inspect files" },
        },
      },
      {
        id: "c3",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 4,
        ts: "2026-12-08T10:00:12Z",
        payload: {
          type: "tool_call_started",
          callId: "bg-1",
          name: "run_command",
          toolType: "shell",
          input: { CommandLine: "pnpm dev", toolSummary: "Start Vite dev server on port 1420", IsDaemon: true },
        },
      },
      {
        id: "c4",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 5,
        ts: "2026-12-08T10:00:15Z",
        payload: {
          type: "tool_call_started",
          callId: "art-1",
          name: "write_file",
          toolType: "other",
          input: {
            Path: "/tmp/brain/architecture_simplification_plan.md",
            ArtifactMetadata: { Summary: "Plan", UserFacing: true, RequestFeedback: false },
          },
        },
      },
      {
        id: "a1",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 6,
        ts: "2026-12-08T10:00:20Z",
        payload: {
          type: "assistant_text",
          text: "Opened https://github.com/terminalx-ai/terminalx/pull/1854 and merged #1845 (https://github.com/terminalx-ai/terminalx/pull/1845).",
        },
      },
    ];

    const prs = extractOverviewPullRequests(events, [{ number: 419, title: "Auto-unlink GitHub", state: "open" }]);
    expect(prs.map((p) => p.number)).toEqual([419, 1854, 1845]);

    const subagents = extractOverviewSubagents(events, []);
    expect(subagents).toHaveLength(1);
    expect(subagents[0].name).toBe("Codebase Researcher");

    const tasks = extractOverviewBackgroundTasks(events, []);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].label).toBe("Start Vite dev server on port 1420");

    const goals = extractOverviewGoals(events);
    expect(goals.map((g) => g.title)).toEqual([
      "Ship browser login import cleanly",
      "Build backend",
      "Verify UI",
    ]);

    const artifacts = extractOverviewArtifacts(events, [
      {
        id: "a-local-1",
        sessionId: "s1",
        slug: "ui-audit-report",
        title: "UI Audit Report",
        kind: "markdown",
        contentType: "text/markdown",
        latestVersion: 1,
        versions: [],
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ]);
    expect(artifacts.map((a) => a.title)).toEqual(["UI Audit Report", "Architecture Simplification Plan"]);

    const uploads = extractOverviewUploads(events);
    expect(uploads.map((u) => u.label)).toEqual(["Media 1796741545827 E3513cbd", "Spec"]);
  });

  it("extracts Pull Requests created in tool_call_completed.result.text and turn_completed.finalText with title and draft state", () => {
    const events: AgentEvent[] = [
      {
        id: "e1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 1,
        ts: "2026-12-08T16:18:23Z",
        payload: {
          type: "tool_call_started",
          callId: "pr-create-1",
          name: "execute",
          toolType: "other",
          input: {
            command: 'gh pr create --draft --base main --head chore/dummy --title "chore: dummy PR (bump api version)"',
          },
        },
      },
      {
        id: "e2",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 2,
        ts: "2026-12-08T16:18:47Z",
        payload: {
          type: "tool_call_completed",
          callId: "pr-create-1",
          result: {
            text: "Command exited with code 0.\n\nCommand output:\nCreating draft pull request for chore/dummy into main\nhttps://github.com/dudhatparesh/terminalx-saas/pull/420\n",
            isError: false,
            exitCode: 0,
          },
        },
      },
      {
        id: "e3",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 3,
        ts: "2026-12-08T16:19:19Z",
        payload: {
          type: "turn_completed",
          status: "ok",
          authFailed: false,
          finalText: "Created draft PR #420 — URL: https://github.com/dudhatparesh/terminalx-saas/pull/420 and referenced https://github.com/terminalx-ai/terminalx/pull/1858.",
        },
      },
    ];

    const prs = extractOverviewPullRequests(events, []);
    expect(prs).toEqual([
      {
        number: 420,
        title: "chore: dummy PR (bump api version)",
        url: "https://github.com/dudhatparesh/terminalx-saas/pull/420",
        state: "draft",
        source: "created",
      },
      {
        number: 1858,
        title: "terminalx-ai/terminalx",
        url: "https://github.com/terminalx-ai/terminalx/pull/1858",
        state: undefined,
        source: "mentioned",
      },
    ]);
  });

  it("keeps PR metadata from pretty-printed view, list and status output", () => {
    const first = { url: "https://github.com/example/project/pull/41", title: "Update {config}", state: "MERGED", mergeCommit: { oid: "abc" } };
    const second = { url: "https://github.com/example/project/pull/42", title: "Review styles", state: "OPEN", isDraft: true };
    const rows = (text: string) => extractOverviewPullRequests([
      { payload: { type: "tool_call_completed", result: { text } } },
    ] as AgentEvent[], []);
    const merged = { number: 41, title: first.title, state: "merged" };
    const draft = { number: 42, title: second.title, state: "draft" };

    expect(rows(JSON.stringify(first, null, 2))).toMatchObject([merged]);
    expect(rows(JSON.stringify([first, second], null, 2))).toMatchObject([merged, draft]);
    expect(rows("Command output:\n" + JSON.stringify({ currentBranch: first, needsReview: [second] }, null, 2))).toMatchObject([merged, draft]);
    expect(rows(JSON.stringify(first) + "\n" + JSON.stringify(second))).toMatchObject([merged, draft]);
    expect(rows("log: " + JSON.stringify(second, null, 2) + "\nfinished")).toMatchObject([draft]);
    const reopened = { ...second, isDraft: false, author: { login: "example" } };
    expect(rows(JSON.stringify(second, null, 2) + "\n" + JSON.stringify(reopened))).toMatchObject([{ ...draft, state: "open" }]);
    expect(rows("https://github.com.example.org/example/project/pull/42")).toEqual([]);
  });

  it("recognizes nested merge results and Markdown merge summaries without mixing repositories", () => {
    const url = "https://github.com/terminalx-ai/terminalx/pull/1909";
    const other = "https://github.com/other/project/pull/1909";
    const transcript = (text: string) => [{ payload: { type: "assistant_text", text } }] as AgentEvent[];
    const output = `Command output:\n${JSON.stringify({ mergeCommit: { oid: "14788c6b0" }, state: "MERGED", url })}`;
    expect(extractOverviewPullRequests(transcript(output), [{ number: 1909, url: other }])).toMatchObject([
      { url: other, source: "linked" }, { url, state: "merged", source: "mentioned" },
    ]);
    expect(extractOverviewPullRequests(transcript(`Merged [PR #1909](${url}) into main.`), [])[0].state).toBe("merged");
    expect(extractOverviewPullRequests(transcript(url), [])[0].state).toBeUndefined();
    const status = JSON.stringify({ currentBranch: null, createdBy: [{ url, state: "OPEN", title: "Original" }] });
    expect(extractOverviewPullRequests(transcript(status), [])[0]).toMatchObject({
      title: "Original", state: "open", source: "mentioned",
    });
  });

  it("extracts scheduled cron watchers, normalized execute daemons, and marks killed tasks done", () => {
    const events: AgentEvent[] = [
      {
        id: "s1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 1,
        ts: "2026-12-08T15:53:56Z",
        payload: {
          type: "tool_call_started",
          callId: "sched-1",
          name: "Run schedule",
          toolType: "other",
          input: {
            CronExpression: "*/5 * * * *",
            IsDaemon: true,
            Prompt: "PR watcher tick: Check for newly created PRs in dudhatparesh/terminalx-saas.",
          },
        },
      },
      {
        id: "s2",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 2,
        ts: "2026-12-08T15:54:00Z",
        payload: {
          type: "tool_call_started",
          callId: "exec-1",
          name: "execute",
          toolType: "shell",
          input: {
            command: "pnpm dev",
            description: "Start Vite dev server on port 1420",
            isDaemon: true,
          },
        },
      },
      {
        id: "s3",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 3,
        ts: "2026-12-08T15:54:02Z",
        payload: {
          type: "tool_call_completed",
          callId: "exec-1",
          result: {
            text: "Tool is running as a background task with task id: conv/task-2098",
            isError: false,
          },
        },
      },
      {
        id: "s4",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 4,
        ts: "2026-12-08T15:54:10Z",
        payload: {
          type: "tool_call_started",
          callId: "exec-2",
          name: "execute",
          toolType: "shell",
          input: { command: "./raccoon", description: "Old dev app", isDaemon: true },
        },
      },
      {
        id: "s5",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 5,
        ts: "2026-12-08T15:54:11Z",
        payload: {
          type: "tool_call_completed",
          callId: "exec-2",
          result: { text: "Tool is running as a background task with task id: conv/task-old", isError: false },
        },
      },
      {
        id: "s6",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 6,
        ts: "2026-12-08T15:55:00Z",
        payload: {
          type: "tool_call_started",
          callId: "kill-1",
          name: "manage_task",
          toolType: "other",
          input: { Action: "kill", TaskId: "conv/task-old" },
        },
      },
    ];

    const tasks = extractOverviewBackgroundTasks(events, []);
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({
      label: "PR watcher tick (*/5 * * * *)",
      status: "running",
      kind: "schedule",
    });
    expect(tasks[1]).toMatchObject({
      label: "Start Vite dev server on port 1420",
      status: "running",
      kind: "shell",
    });
    expect(tasks[2]).toMatchObject({
      label: "Old dev app",
      status: "done",
      kind: "shell",
    });
  });

  it("extracts latest steps from consecutive Run update_steps calls grouped into a tool_group", () => {
    const events: AgentEvent[] = [
      {
        id: "u1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 1,
        ts: "2026-12-08T17:00:00Z",
        payload: { type: "user_message", text: "Fix overview reactivity", queued: false },
      },
      {
        id: "st1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 2,
        ts: "2026-12-08T17:00:01Z",
        payload: {
          type: "tool_call_started",
          callId: "steps-1",
          name: "Run update_steps",
          toolType: "other",
          input: {
            steps: [
              { title: "Inspect memos", status: "in_progress" },
              { title: "Run tests", status: "pending" },
            ],
          },
        },
      },
      {
        id: "st1-end",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 3,
        ts: "2026-12-08T17:00:02Z",
        payload: { type: "tool_call_completed", callId: "steps-1", result: { text: "ok", isError: false } },
      },
      {
        id: "st2",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 4,
        ts: "2026-12-08T17:00:03Z",
        payload: {
          type: "tool_call_started",
          callId: "steps-2",
          name: "Run update_steps",
          toolType: "other",
          input: {
            steps: [
              { title: "Inspect memos", status: "done" },
              { title: "Run tests", status: "in_progress" },
            ],
          },
        },
      },
      {
        id: "st2-end",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 5,
        ts: "2026-12-08T17:00:04Z",
        payload: { type: "tool_call_completed", callId: "steps-2", result: { text: "ok", isError: false } },
      },
      {
        id: "st3",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 6,
        ts: "2026-12-08T17:00:05Z",
        payload: {
          type: "tool_call_started",
          callId: "steps-3",
          name: "Run update_steps",
          toolType: "other",
          input: {
            steps: [
              { title: "Inspect memos", status: "done" },
              { title: "Run tests", status: "done" },
            ],
          },
        },
      },
      {
        id: "st3-end",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 7,
        ts: "2026-12-08T17:00:06Z",
        payload: { type: "tool_call_completed", callId: "steps-3", result: { text: "ok", isError: false } },
      },
    ];

    const goals = extractOverviewGoals(events);
    expect(goals.map((g) => ({ title: g.title, status: g.status }))).toEqual([
      { title: "Inspect memos", status: "done" },
      { title: "Run tests", status: "done" },
    ]);
  });

  it("marks daemons with non-zero exit codes as error (never running) and supersedes earlier failed retries", () => {
    const failedOnlyEvents: AgentEvent[] = [
      {
        id: "f1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 1,
        ts: "2026-12-08T16:00:00Z",
        payload: {
          type: "tool_call_started",
          callId: "daemon-exitcode",
          name: "execute",
          toolType: "shell",
          input: {
            command: "cargo run --bin terminalx-server",
            description: "Start terminalx-server API daemon",
            isDaemon: true,
          },
        },
      },
      {
        id: "f2",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 2,
        ts: "2026-12-08T16:00:02Z",
        payload: {
          type: "tool_call_completed",
          callId: "daemon-exitcode",
          result: {
            text: "Command exited with code 1.\nAddress already in use",
            isError: false,
            exitCode: 1,
          },
        },
      },
      {
        id: "f3",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 3,
        ts: "2026-12-08T16:00:03Z",
        payload: {
          type: "tool_call_started",
          callId: "daemon-text-only",
          name: "run_command",
          toolType: "shell",
          input: {
            CommandLine: "pnpm worker",
            toolSummary: "Start background worker",
            IsDaemon: true,
          },
        },
      },
      {
        id: "f4",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 4,
        ts: "2026-12-08T16:00:04Z",
        payload: {
          type: "tool_call_completed",
          callId: "daemon-text-only",
          result: {
            text: "Command exited with code 127.\ncommand not found",
            isError: false,
          },
        },
      },
    ];

    const failedOnly = extractOverviewBackgroundTasks(failedOnlyEvents, []);
    expect(failedOnly).toEqual([
      {
        id: "cmd:daemon-exitcode",
        label: "Start terminalx-server API daemon",
        status: "error",
        kind: "shell",
        command: "cargo run --bin terminalx-server",
        output: "Command exited with code 1.\nAddress already in use",
      },
      {
        id: "cmd:daemon-text-only",
        label: "Start background worker",
        status: "error",
        kind: "shell",
        command: "pnpm worker",
        output: "Command exited with code 127.\ncommand not found",
      },
    ]);
    expect(failedOnly.filter((t) => t.status === "running")).toHaveLength(0);

    // Now a later attempt of "Start terminalx-server API daemon" succeeds and runs in the background,
    // plus another unrelated daemon runs: should supersede the earlier failed attempt and count 2 running.
    const retriedEvents: AgentEvent[] = [
      ...failedOnlyEvents,
      {
        id: "r1",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 5,
        ts: "2026-12-08T16:00:10Z",
        payload: {
          type: "tool_call_started",
          callId: "daemon-retry-ok",
          name: "execute",
          toolType: "shell",
          input: {
            command: "PORT=4040 cargo run --bin terminalx-server",
            description: "Start terminalx-server API daemon",
            isDaemon: true,
          },
        },
      },
      {
        id: "r2",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 6,
        ts: "2026-12-08T16:00:12Z",
        payload: {
          type: "tool_call_completed",
          callId: "daemon-retry-ok",
          result: {
            text: "Tool is running as a background task with task id: conv/task-api-2",
            isError: false,
          },
        },
      },
      {
        id: "r3",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 7,
        ts: "2026-12-08T16:00:15Z",
        payload: {
          type: "tool_call_started",
          callId: "daemon-vite",
          name: "execute",
          toolType: "shell",
          input: {
            command: "pnpm dev",
            description: "Start Vite dev server",
            isDaemon: true,
          },
        },
      },
      {
        id: "r4",
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        seq: 8,
        ts: "2026-12-08T16:00:16Z",
        payload: {
          type: "tool_call_completed",
          callId: "daemon-vite",
          result: {
            text: "Tool is running as a background task with task id: conv/task-vite",
            isError: false,
          },
        },
      },
    ];

    const retried = extractOverviewBackgroundTasks(retriedEvents, []);
    expect(retried.filter((t) => t.label === "Start terminalx-server API daemon")).toEqual([
      {
        id: "conv/task-api-2",
        label: "Start terminalx-server API daemon",
        status: "running",
        kind: "shell",
        command: "PORT=4040 cargo run --bin terminalx-server",
      },
    ]);
    expect(retried.filter((t) => t.status === "running")).toHaveLength(2);
    expect(retried.find((t) => t.label === "Start background worker")?.status).toBe("error");

    // Even when transcript.tasks already includes the running task ID, earlier failed attempts are still superseded
    // and the task is enriched with its full command from the launch tool call.
    const transcriptWithLiveTask = {
      ...buildTranscript(retriedEvents, false),
      tasks: [{ id: "conv/task-api-2", kind: "shell", label: "Start terminalx-server API daemon" }],
    };
    const fromTranscript = extractBackgroundTasksFromTranscript(transcriptWithLiveTask, []);
    const enriched = fromTranscript.filter((t) => t.label === "Start terminalx-server API daemon");
    expect(enriched).toHaveLength(1);
    expect(enriched[0].command).toBe("PORT=4040 cargo run --bin terminalx-server");
    expect(fromTranscript.filter((t) => t.status === "running")).toHaveLength(2);
  });

  it("extracts command, outputFile, and polled output for Claude background Bash tasks and respects TaskStop", () => {
    const events: AgentEvent[] = [
      {
        id: "e1",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 1,
        ts: "2026-12-19T09:00:00Z",
        payload: { type: "user_message", text: "Start the web app", queued: false },
      },
      {
        id: "e2",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 2,
        ts: "2026-12-19T09:00:01Z",
        payload: {
          type: "tool_call_started",
          callId: "toolu_web",
          name: "Bash",
          toolType: "shell",
          input: {
            command: "npm run start",
            description: "Start web app",
            run_in_background: true,
          },
        },
      },
      {
        id: "e3",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 3,
        ts: "2026-12-19T09:00:02Z",
        payload: {
          type: "tool_call_completed",
          callId: "toolu_web",
          result: {
            text: "Command running in background with ID: bweb123. Output is being written to: /tmp/tasks/bweb123.output",
            isError: false,
            structured: { backgroundTaskId: "bweb123" },
          },
        },
      },
      {
        id: "e4",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 4,
        ts: "2026-12-19T09:00:05Z",
        payload: {
          type: "tool_call_started",
          callId: "toolu_out",
          name: "TaskOutput",
          toolType: "other",
          input: { task_id: "bweb123" },
        },
      },
      {
        id: "e5",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 5,
        ts: "2026-12-19T09:00:06Z",
        payload: {
          type: "tool_call_completed",
          callId: "toolu_out",
          result: {
            text: "Local: http://localhost:3000/",
            isError: false,
          },
        },
      },
    ];

    const tasks = extractOverviewBackgroundTasks(events, []);
    expect(tasks).toEqual([
      {
        id: "bweb123",
        label: "Start web app",
        status: "running",
        kind: "shell",
        command: "npm run start",
        outputFile: "/tmp/tasks/bweb123.output",
        output: "Local: http://localhost:3000/",
      },
    ]);

    // After a persisted background_task_cancelled event, the task is no longer running on reload.
    const withCancel: AgentEvent[] = [
      ...events,
      {
        id: "e6",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 6,
        ts: "2026-12-19T09:01:00Z",
        payload: {
          type: "background_task_cancelled",
          taskId: "bweb123",
          label: "Start web app",
          kind: "shell",
          command: "npm run start",
          output: "Local: http://localhost:3000/\nShutting down...",
          outputFile: "/tmp/tasks/bweb123.output",
        },
      },
    ];
    const afterCancel = extractOverviewBackgroundTasks(withCancel, []);
    expect(afterCancel).toHaveLength(1);
    expect(afterCancel[0].status).toBe("done");
    expect(afterCancel[0].output).toContain("Shutting down...");

    // A stale/late background_tasks_changed snapshot after cancellation must not resurrect the task.
    const withLateSnapshot: AgentEvent[] = [
      ...withCancel,
      {
        id: "e7",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 7,
        ts: "2026-12-19T09:01:02Z",
        payload: {
          type: "background_tasks_changed",
          tasks: [{ id: "bweb123", label: "Start web app", kind: "shell", command: "npm run start" }],
        },
      },
    ];
    const afterLate = extractOverviewBackgroundTasks(withLateSnapshot, []);
    expect(afterLate).toHaveLength(1);
    expect(afterLate[0].status).toBe("done");
  });
});

it("replays Claude task events into the same checklist as the live turn", () => {
  const payloads: AgentEvent["payload"][] = [
    { type: "user_message", text: "Investigate and test", queued: false },
    { type: "tool_call_started", callId: "a", name: "TaskCreate", toolType: "other", input: {} },
    { type: "tool_call_started", callId: "a", name: "TaskCreate", toolType: "other", input: { subject: "Inspect" } },
    { type: "tool_call_completed", callId: "a", result: { text: "", isError: false, structured: { task: { id: "42" } } } },
    { type: "tool_call_started", callId: "b", name: "TaskUpdate", toolType: "other", input: { taskId: "42", status: "completed" } },
    { type: "tool_call_completed", callId: "b", result: { text: "Updated task", isError: false } },
  ];
  const events = payloads.map((payload, seq) => ({
    id: String(seq), sessionId: "s", tabId: "t", harness: "claude", ts: "2026-12-08T10:00:00Z", seq, payload,
  }));
  expect(extractOverviewGoals(events)).toEqual([{ title: "Inspect", status: "done", id: "step:0:Inspect" }]);
});

describe("a long chat", () => {
  it("is read once: a new step looks at its own turn and not at the ones before it", () => {
    let reads = 0;
    const turn = (key: string, name: string, input: object, text: string, structured?: object) => ({
      key, seq: 1, ts: "", live: false, toolCount: 1, editedFiles: 0,
      work: [{ kind: "tool", key: `${key}-c`, call: { callId: `${key}-c`, name, toolType: "shell", input, seq: 1, result: { isError: false, structured, get text() { reads++; return text; } } } }],
    }) as unknown as Turn;
    const old = Array.from({ length: 200 }, (_, i) => turn(`t${i}`, "Bash", { command: "ls" }, "a.ts"));
    const server = turn("server", "Bash", { command: "npm run dev", run_in_background: true }, "Command running in background with ID: b1", { backgroundTaskId: "b1" });
    expect(extractBackgroundTasksFromTranscript({ turns: [...old, server] }, []).map((task) => [task.id, task.status])).toEqual([["b1", "running"]]);
    reads = 0;
    const stopped = turn("stop", "TaskStop", { task_id: "b1" }, "stopped");
    expect(extractBackgroundTasksFromTranscript({ turns: [...old, server, stopped] }, []).map((task) => task.status)).toEqual(["done"]);
    expect(reads).toBeLessThan(10);
  });

  it("does not rescan earlier events in pull requests, goals, uploads, subagents, artifacts, or background tasks when new events append", () => {
    let payloadReads = 0;
    const makeObservedEvent = (seq: number, payload: AgentEvent["payload"]): AgentEvent => {
      const ev = {
        id: `obs-${seq}`,
        sessionId: "s-inc",
        tabId: "t-inc",
        harness: "claude" as const,
        seq,
        ts: new Date(Date.UTC(2026, 11, 8, 10, 0, seq)).toISOString(),
      } as AgentEvent;
      Object.defineProperty(ev, "payload", {
        enumerable: true,
        get() {
          payloadReads++;
          return payload;
        },
      });
      return ev;
    };

    const events: AgentEvent[] = [];
    for (let t = 0; t < 40; t++) {
      const baseSeq = t * 4 + 1;
      events.push(
        makeObservedEvent(baseSeq, {
          type: "user_message",
          text: t === 0 ? "/goal Keep overview incremental" : `Turn ${t} checking https://github.com/acme/repo/pull/${100 + t}`,
          queued: false,
          ...(t % 10 === 0 ? { images: [{ url: `/tmp/shot-${t}.png`, name: `shot-${t}.png` }] } : {}),
        }),
        makeObservedEvent(baseSeq + 1, {
          type: "tool_call_started",
          callId: `call-${t}`,
          name: t % 10 === 0 ? "write_file" : t % 8 === 0 ? "invoke_subagent" : "Read",
          toolType: "other",
          input:
            t % 10 === 0
              ? { Path: `/repo/artifacts/note-${t}.md`, ArtifactMetadata: { Summary: "Note" } }
              : t % 8 === 0
                ? { Role: `Helper ${t}`, TypeName: "research", Prompt: "Check" }
                : { file_path: `/repo/src/file-${t}.ts` },
        }),
        makeObservedEvent(baseSeq + 2, {
          type: "tool_call_completed",
          callId: `call-${t}`,
          result: { text: `Done ${t}`, isError: false },
        }),
        makeObservedEvent(baseSeq + 3, {
          type: "turn_completed",
          status: "ok",
          finalText: `Finished turn ${t}`,
          authFailed: false,
        }),
      );
    }

    // Prime all six overview extractors on the initial 40 turns.
    extractOverviewPullRequests(events, []);
    extractOverviewSubagents(events, []);
    extractOverviewBackgroundTasks(events, []);
    extractOverviewGoals(events);
    extractOverviewArtifacts(events, []);
    extractOverviewUploads(events);

    // Reset read counter, then append 1 new event and re-run all six extractors.
    payloadReads = 0;
    events.push({
      id: "new-1",
      sessionId: "s-inc",
      tabId: "t-inc",
      harness: "claude",
      seq: 1000,
      ts: "2026-12-08T11:00:00Z",
      payload: { type: "assistant_text", text: "One more incremental step" },
    });

    extractOverviewPullRequests(events, []);
    extractOverviewSubagents(events, []);
    extractOverviewBackgroundTasks(events, []);
    extractOverviewGoals(events);
    extractOverviewArtifacts(events, []);
    extractOverviewUploads(events);

    // Earlier events must not be rescanned on append.
    expect(payloadReads).toBe(0);
  });

  it("preserves Turn object identity across appended events so turn-level WeakMap caches stay hot", () => {
    const events: AgentEvent[] = [];
    let seq = 0;
    const mk = (payload: AgentEvent["payload"]): AgentEvent => {
      seq += 1;
      return {
        id: `id-${seq}`,
        sessionId: "s-id",
        tabId: "t-id",
        harness: "claude",
        seq,
        ts: new Date(Date.UTC(2026, 11, 8, 12, 0, seq)).toISOString(),
        payload,
      };
    };

    let hits = 0;
    let checks = 0;
    let prevTurns: readonly Turn[] = [];
    for (let t = 0; t < 30; t++) {
      const batch: AgentEvent[] = [
        mk({ type: "user_message", text: `Turn ${t}`, queued: false }),
        mk({ type: "tool_call_started", callId: `c-${t}`, name: "Read", toolType: "file_read", input: { file_path: `f-${t}.ts` } }),
        mk({ type: "tool_call_completed", callId: `c-${t}`, result: { text: "ok", isError: false } }),
        mk({ type: "turn_completed", status: "ok", finalText: `Done ${t}`, authFailed: false }),
      ];
      for (const ev of batch) {
        events.push(ev);
        const transcript = getOverviewTranscript(events)!;
        for (let i = 0; i < Math.min(prevTurns.length, transcript.turns.length); i++) {
          checks++;
          if (prevTurns[i] === transcript.turns[i]) hits++;
        }
        prevTurns = transcript.turns;
      }
    }

    expect(checks).toBeGreaterThan(0);
    expect(hits / checks).toBeGreaterThan(0.95);
  });

  it("matches a fresh rebuild across incremental appends, usage_update coalescing, history rewind, mutations, and array swaps", () => {
    const linkedPrs = [
      { number: 420, title: "acme/repo", url: "https://github.com/acme/repo/pull/420" },
      { number: 99, title: "Linked branch", url: "https://github.com/acme/repo/pull/99", state: "open" as const },
    ];
    const localArtifacts = [
      {
        id: "loc-1",
        sessionId: "s-eq",
        slug: "session-plan",
        title: "Session Plan",
        kind: "markdown" as const,
        contentType: "text/markdown",
        latestVersion: 2,
        versions: [],
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ];

    const extractIncremental = (events: readonly AgentEvent[]) => {
      const tr = getOverviewTranscript(events);
      return {
        prs: extractOverviewPullRequests(events, linkedPrs),
        subagents: extractOverviewSubagents(events, [], tr),
        tasks: extractOverviewBackgroundTasks(events, [], tr),
        goals: extractOverviewGoals(events, tr),
        artifacts: extractOverviewArtifacts(events, localArtifacts, tr),
        uploads: extractOverviewUploads(events),
      };
    };

    const extractFresh = (events: readonly AgentEvent[]) => {
      const copy = events.slice();
      const tr = copy.length > 0 ? buildTranscript(copy, false) : undefined;
      return {
        prs: extractOverviewPullRequests(copy, linkedPrs),
        subagents: extractOverviewSubagents(copy, [], tr),
        tasks: extractOverviewBackgroundTasks(copy, [], tr),
        goals: extractOverviewGoals(copy, tr),
        artifacts: extractOverviewArtifacts(copy, localArtifacts, tr),
        uploads: extractOverviewUploads(copy),
      };
    };

    const mk = (seq: number, payload: AgentEvent["payload"]): AgentEvent => ({
      id: `eq-${seq}`,
      sessionId: "s-eq",
      tabId: "t-eq",
      harness: "claude",
      seq,
      ts: new Date(Date.UTC(2026, 11, 8, 13, 0, seq)).toISOString(),
      payload,
    });

    const script: AgentEvent[] = [
      mk(1, {
        type: "user_message",
        text: "/goal Stabilize overview pipeline",
        queued: false,
        images: [
          { url: "/tmp/a.png", name: "a.png" },
          { url: "/tmp/b.png", name: "b.png" },
        ],
        files: [{ path: "/tmp/doc.md", name: "doc.md", size: 10 }],
      }),
      mk(2, {
        type: "tool_call_started",
        callId: "pr-1",
        name: "Bash",
        toolType: "shell",
        input: { command: 'gh pr create --draft --title "Add incremental cache"' },
      }),
      mk(3, {
        type: "tool_call_completed",
        callId: "pr-1",
        result: { text: "https://github.com/acme/repo/pull/420", isError: false },
      }),
      mk(4, {
        type: "tool_call_started",
        callId: "sub-1",
        name: "invoke_subagent",
        toolType: "other",
        input: { Role: "Bench Runner", TypeName: "research", Prompt: "Verify" },
      }),
      mk(5, {
        type: "tool_call_started",
        callId: "bg-1",
        name: "Bash",
        toolType: "shell",
        input: { command: "pnpm dev", description: "Dev server", run_in_background: true },
      }),
      mk(6, {
        type: "tool_call_completed",
        callId: "bg-1",
        result: {
          text: "Command running in background with ID: bg-srv",
          isError: false,
          structured: { backgroundTaskId: "bg-srv" },
        },
      }),
      mk(7, {
        type: "tool_call_started",
        callId: "steps-1",
        name: "update_steps",
        toolType: "other",
        input: { steps: [{ title: "Step 1", status: "done" }, { title: "Step 2", status: "in_progress" }] },
      }),
      mk(8, {
        type: "tool_call_started",
        callId: "art-1",
        name: "write_file",
        toolType: "other",
        input: { Path: "/repo/artifacts/bench.md", ArtifactMetadata: { Summary: "Bench" } },
      }),
      mk(9, { type: "turn_completed", status: "ok", finalText: "Merged #99 (https://github.com/acme/repo/pull/99)", authFailed: false }),
      mk(10, {
        type: "user_message",
        text: "Re-uploading a.png and finishing steps",
        queued: false,
        images: [{ url: "/tmp/a.png", name: "a.png" }],
      }),
      mk(11, {
        type: "tool_call_started",
        callId: "stop-1",
        name: "TaskStop",
        toolType: "other",
        input: { task_id: "bg-srv" },
      }),
      mk(12, {
        type: "tool_call_started",
        callId: "steps-2",
        name: "update_steps",
        toolType: "other",
        input: { steps: [{ title: "Step 1", status: "done" }, { title: "Step 2", status: "done" }] },
      }),
      mk(13, { type: "usage_update", contextUsed: 12000, contextMax: 200000 }),
    ];

    const live: AgentEvent[] = [];
    for (const ev of script) {
      live.push(ev);
      expect(extractIncremental(live)).toEqual(extractFresh(live));
    }

    // In-place usage_update coalescing at the tail keeps exact equivalence.
    replaceUsageEventInPlace(live, live.length - 1, mk(14, { type: "usage_update", contextUsed: 18500, contextMax: 200000 }));
    expect(extractIncremental(live)).toEqual(extractFresh(live));

    // In-place history rewind (truncation) resets caches cleanly.
    live.length = 6;
    expect(extractIncremental(live)).toEqual(extractFresh(live));

    // Same-length tail replacement resets caches cleanly.
    live.pop();
    live.push(mk(99, { type: "assistant_text", text: "Mentioned https://github.com/acme/repo/pull/777" }));
    expect(extractIncremental(live)).toEqual(extractFresh(live));

    // Same-length head replacement resets caches cleanly.
    live[0] = mk(1, { type: "user_message", text: "/goal Rewritten goal", queued: false });
    expect(extractIncremental(live)).toEqual(extractFresh(live));

    // Clearing to empty resets cleanly.
    live.length = 0;
    expect(extractIncremental(live)).toEqual(extractFresh(live));
  });

  it("extracts PR states, inline titles, and boundaries accurately across large multi-PR blobs without dynamic regexes", () => {
    const pad80 = " ".repeat(80);
    const pad81 = " ".repeat(81);
    const blob = [
      "Summary of pull requests:",
      "Merged [PR #10](https://github.com/acme/repo/pull/10) and Closed #11 (https://github.com/acme/repo/pull/11).",
      `#12${pad80}merged https://github.com/acme/repo/pull/12`,
      `#13${pad81}merged https://github.com/acme/repo/pull/13`,
      "#14 closed and merged https://github.com/acme/repo/pull/14",
      "#15 — `Fast scanner` (https://github.com/acme/repo/pull/15)",
      "#16draft https://github.com/acme/repo/pull/16",
      "#17merged https://github.com/acme/repo/pull/17",
      "draft pr #18 https://github.com/acme/repo/pull/18",
      "draft pr 19 https://github.com/acme/repo/pull/19",
      "#200 is draft so #20 should stay open https://github.com/acme/repo/pull/20 https://github.com/acme/repo/pull/200",
      "#21 # other merged https://github.com/acme/repo/pull/21",
      "#22 - Leading zero URL\nhttps://github.com/acme/repo/pull/022",
      "#23: First title\n#23: Second title\nhttps://github.com/acme/repo/pull/23",
    ].join("\n");

    const events: AgentEvent[] = [
      {
        id: "e-multi",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 1,
        ts: "2026-12-08T10:00:00Z",
        payload: { type: "tool_call_completed", callId: "c1", result: { text: blob, isError: false } },
      },
    ];

    const prs = extractOverviewPullRequests(events, []);
    const byNum = new Map(prs.map((p) => [p.number, p]));

    expect(byNum.get(10)?.state).toBe("merged");
    expect(byNum.get(11)?.state).toBe("closed");
    expect(byNum.get(12)?.state).toBe("merged");
    expect(byNum.get(13)?.state).toBeUndefined();
    expect(byNum.get(14)?.state).toBe("merged");
    expect(byNum.get(15)?.title).toBe("Fast scanner");
    expect(byNum.get(16)?.state).toBeUndefined();
    expect(byNum.get(17)?.state).toBeUndefined();
    expect(byNum.get(18)?.state).toBe("draft");
    expect(byNum.get(19)?.state).toBe("draft");
    expect(byNum.get(20)?.state).toBeUndefined();
    expect(byNum.get(200)?.state).toBe("draft");
    expect(byNum.get(21)?.state).toBeUndefined();
    expect(byNum.get(22)?.title).toBe("Leading zero URL");
    expect(byNum.get(23)?.title).toBe("First title");

    // Verify 200 PR URLs in a large 50KB blob all extract cleanly with exact titles and states.
    const filler = "x".repeat(25_000);
    const lines = Array.from({ length: 200 }, (_, i) => {
      const n = 500 + i;
      const status = i % 3 === 0 ? `#${n} was merged` : i % 3 === 1 ? `#${n} was closed` : `draft pr #${n}`;
      return `#${n} — Title ${n}\n${status}\nhttps://github.com/acme/repo/pull/${n}`;
    }).join("\n");
    const bigEvents: AgentEvent[] = [
      {
        id: "e-big",
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        seq: 1,
        ts: "2026-12-08T10:00:00Z",
        payload: { type: "tool_call_completed", callId: "c-big", result: { text: `${filler}\n${lines}\n${filler}`, isError: false } },
      },
    ];
    const bigPrs = extractOverviewPullRequests(bigEvents, []);
    expect(bigPrs).toHaveLength(200);
    expect(bigPrs[0]).toMatchObject({ number: 500, title: "Title 500", state: "merged" });
    expect(bigPrs[1]).toMatchObject({ number: 501, title: "Title 501", state: "closed" });
    expect(bigPrs[2]).toMatchObject({ number: 502, title: "Title 502", state: "draft" });
  });
});
