import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { beginComposerSend, cancelComposerSend, clearComposerSendError, composerSendScope, dismissComposerSendNotice, finishComposerSend, hasArrived, noteLocalComposerProgress, useComposerSend, withReturned } from "./composerSends";

afterEach(cleanup);

it("retains request ownership without subscribers, isolates scopes and ignores stale settlement", () => {
  const key = "store-owner";
  const first = beginComposerSend(key)!;
  expect(beginComposerSend(key)).toBeNull();
  const other = beginComposerSend("other-owner")!;
  const failure = new Error("disconnected");
  finishComposerSend(key, first, failure);
  const view = renderHook(() => useComposerSend(key));
  expect(view.result.current.error).toBe(failure);
  let second!: NonNullable<ReturnType<typeof beginComposerSend>>;
  act(() => { second = beginComposerSend(key)!; });
  expect(view.result.current.error).toBeNull();
  act(() => finishComposerSend(key, first, failure));
  expect(view.result.current.pending).toBe(second);
  act(() => finishComposerSend(key, second));
  finishComposerSend("other-owner", other);
  expect(view.result.current.pending).toBeNull();
});

it("keeps failure for remount and clears it on explicit recovery", () => {
  const request = beginComposerSend("recovery-owner")!;
  finishComposerSend("recovery-owner", request, new Error("disconnected"));
  const first = renderHook(() => useComposerSend("recovery-owner"));
  expect(first.result.current.error).toBeInstanceOf(Error);
  first.unmount();
  const second = renderHook(() => useComposerSend("recovery-owner"));
  expect(second.result.current.error).toBeInstanceOf(Error);
  act(() => clearComposerSendError("recovery-owner"));
  expect(second.result.current.error).toBeNull();
});

it("does not restore a generic send error when progress beats its rejection", () => {
  const backend = { kind: "local", key: "local-session", logSessionId: "local-session" };
  const key = composerSendScope(backend, "tab");
  const message = { text: "follow up", images: [], pressedAt: 1, afterSeq: 5 };
  const operation = beginComposerSend(key, message)!;
  noteLocalComposerProgress(backend.logSessionId, "tab", 6);
  finishComposerSend(key, operation, new Error("disconnected"));
  const view = renderHook(() => useComposerSend(key));
  expect(view.result.current.error).toBeNull();
  expect(view.result.current.pending).toBeNull();

  act(() => {
    const next = beginComposerSend(key, { ...message, afterSeq: 7 })!;
    noteLocalComposerProgress(backend.logSessionId, "tab", 6);
    finishComposerSend(key, next, new Error("new failure"));
  });
  expect(view.result.current.error).toEqual(new Error("new failure"));
  act(() => clearComposerSendError(key));
});

it("keeps the same mailbox owner through generations while fencing distinct destinations", () => {
  const backend = { kind: "cloud", key: "cloud:scope-org:scope-ws:scope-session", logSessionId: "scope-session", generation: "g1" };
  const key = composerSendScope(backend, "scope-tab");
  const operation = beginComposerSend(key)!;
  const reconnected = { ...backend, generation: "g2" };
  expect(composerSendScope(reconnected, "scope-tab")).toBe(key);
  expect(beginComposerSend(composerSendScope(reconnected, "scope-tab"))).toBeNull();
  const destinations = [
    { backend: { ...backend, kind: "local" }, tab: "scope-tab" },
    { backend: { ...backend, key: "cloud:other-org:scope-ws:scope-session" }, tab: "scope-tab" },
    { backend: { ...backend, key: "cloud:scope-org:other-ws:scope-session" }, tab: "scope-tab" },
    { backend: { ...backend, key: "cloud:scope-org:scope-ws:other-session" }, tab: "scope-tab" },
    { backend: { ...backend, logSessionId: "other-runtime-session" }, tab: "scope-tab" },
    { backend, tab: "other-tab" },
  ];
  for (const destination of destinations) {
    const distinct = composerSendScope(destination.backend, destination.tab);
    expect(distinct).not.toBe(key);
    const other = beginComposerSend(distinct)!;
    expect(other).not.toBeNull();
    finishComposerSend(distinct, other);
  }
  const failure = new Error("g1 refused");
  finishComposerSend(key, operation, failure);
  const view = renderHook(() => useComposerSend(composerSendScope(reconnected, "scope-tab")));
  expect(view.result.current.error).toBe(failure);
  act(() => clearComposerSendError(key));
});

it("keeps cloud send errors visible across live progress and does not supersede in-flight queued sends", () => {
  const cloud = { kind: "cloud", key: "cloud:org-1:ws-1:sess-1", logSessionId: "sess-1" };
  const cloudKey = composerSendScope(cloud, "tab-1");
  const cloudOp = beginComposerSend(cloudKey, null, 10)!;
  const cloudErr = new Error("Connect to this VM once");
  finishComposerSend(cloudKey, cloudOp, cloudErr);
  const view = renderHook(() => useComposerSend(cloudKey));
  expect(view.result.current.error).toBe(cloudErr);
  // Cloud/machine commandError reasons must NOT vanish on live progress.
  act(() => noteLocalComposerProgress("sess-1", "tab-1", 11));
  expect(view.result.current.error).toBe(cloudErr);
  act(() => dismissComposerSendNotice(cloudKey));
  expect(view.result.current.error).toBeNull();

  // In-flight local queued send (message: null) is NOT superseded while in-flight by progress of the current turn,
  // but once rejected, later progress after failedAfterSeq still retires it.
  const local = { kind: "local", key: "sess-q", logSessionId: "sess-q" };
  const localKey = composerSendScope(local, "tab-q");
  const localView = renderHook(() => useComposerSend(localKey));
  const inflightQueued = beginComposerSend(localKey, null, 11)!;
  act(() => noteLocalComposerProgress("sess-q", "tab-q", 12));
  const queuedErr = new Error("queue failed");
  act(() => finishComposerSend(localKey, inflightQueued, queuedErr));
  expect(localView.result.current.error).toBe(queuedErr);
  act(() => noteLocalComposerProgress("sess-q", "tab-q", 13));
  expect(localView.result.current.error).toBeNull();
});

it("clears both error and deliveredAfterCancel via dismissComposerSendNotice, and keeps refusals on keepRefusal", () => {
  const key = composerSendScope({ kind: "local", key: "s-refusal", logSessionId: "s-refusal" }, "t-refusal");
  const op = beginComposerSend(key, null, 1)!;
  const refusal = new Error("Native Codex can't clear its conversation, so /clear was not sent. Open a new Codex tab to start fresh.");
  finishComposerSend(key, op, refusal);
  clearComposerSendError(key, { keepRefusal: true });
  const view = renderHook(() => useComposerSend(key));
  expect(view.result.current.error).toBe(refusal);
  act(() => clearComposerSendError(key));
  expect(view.result.current.error).toBeNull();

  // Cancelled send that arrived after cancel (`deliveredAfterCancel`) is dismissed by dismissComposerSendNotice.
  const late = beginComposerSend(key, { text: "deploy", images: [], pressedAt: 1, afterSeq: 2 })!;
  act(() => cancelComposerSend(key, late, "t-refusal"));
  act(() => finishComposerSend(key, late));
  expect(view.result.current.deliveredAfterCancel).toBe("deploy");
  act(() => dismissComposerSendNotice(key));
  expect(view.result.current.deliveredAfterCancel).toBeUndefined();
});

it("knows a message again behind Autopilot's instructions, and no other one", () => {
  const brief = "---\n\nTerminalX carries this work on from here. More.\n\n`checks` is \"none\" when the project has nothing to run.";
  const events = (text: string) => [{ id: "e", seq: 5, payload: { type: "user_message", text } }] as unknown as Parameters<typeof hasArrived>[0];
  expect(hasArrived(events(`Fix the date\n\n${brief}`), { text: "Fix the date", afterSeq: 4 })).toBe(true);
  expect(hasArrived(events(`Fix the time\n\n${brief}`), { text: "Fix the date", afterSeq: 4 })).toBe(false);
  expect(hasArrived(events(`Fix the date\n\n${brief}`), { text: "Fix the date", afterSeq: 5 })).toBe(false);
});

it("brings back a short message whose words the newer draft only contains", () => {
  expect(withReturned("fix the tests in api", "fix the tests")).toBe("fix the tests\n\nfix the tests in api");
  expect(withReturned("please fix the tests", "fix the tests")).toBe("fix the tests\n\nplease fix the tests");
  // A message that is back already, whole, is not put back twice.
  for (const held of ["fix the tests", "fix the tests, and the docs", "fix the tests\n\nand the docs", "first\n\nfix the tests\n\nand the docs"]) {
    expect(withReturned(held, "fix the tests")).toBe(held);
  }
});
