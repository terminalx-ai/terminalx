import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOnce, onAnswered, REMEMBERED_FOR_MS, resetAnsweredForTests, wasAnswered, type AnswerResult } from "./answered";
import { HostApi } from "./host-api";

const request = { sessionId: "s", tabId: "t", requestId: "1" };
beforeEach(() => { vi.useFakeTimers(); resetAnsweredForTests(); });
afterEach(() => vi.useRealTimers());

describe("one answer for one request, wherever on the phone it is given", () => {
  it("sends nothing the second time, from another computer connection or with another choice", async () => {
    const calls: unknown[] = [];
    let finish!: () => void;
    const connection = { onEvent: () => () => undefined, request: (method: string, params: unknown) => { calls.push([method, params]); return new Promise((resolve) => { finish = () => resolve({ ok: true, value: { status: "answered" } }); }); } };
    const [desk, notice] = [new HostApi(connection as never), new HostApi(connection as never)];
    const first = desk.respondPermission("s", "t", "1", "allow");
    expect(await notice.respondPermission("s", "t", "1", "deny")).toEqual({ answered: false, message: "Your answer is already on its way." });
    finish();
    expect(await first).toEqual({ answered: true });
    expect(await notice.respondPermission("s", "t", "1", "deny")).toEqual({ answered: false, message: "You already answered this." });
    expect(calls).toHaveLength(1);
  });

  it("tells every place of an answer that arrived, and of none that did not", async () => {
    const heard = vi.fn();
    const stop = onAnswered(heard);
    await answerOnce(request, async () => ({ answered: false, message: "Refused" }));
    await answerOnce(request, async () => { throw new Error("gone"); }).catch(() => undefined);
    expect(heard).not.toHaveBeenCalled();
    const sent: AnswerResult = await answerOnce(request, async () => ({ answered: true }));
    expect([sent, heard.mock.calls]).toEqual([{ answered: true }, [[request]]]);
    stop();
  });

  it("does not take another session's request, or a later one with the same number, for the answered one", async () => {
    await answerOnce(request, async () => ({ answered: true }));
    expect([wasAnswered(request), wasAnswered({ ...request, sessionId: "other" })]).toEqual([true, false]);
    vi.advanceTimersByTime(REMEMBERED_FOR_MS);
    expect(await answerOnce(request, async () => ({ answered: true }))).toEqual({ answered: true });
  });
});

it("keeps answers local to a computer and lets the same tab ask again in a later turn", async () => {
  const { answeredInLog, noteAnswered } = await import("./answered");
  const first = { ...request, hostId: "one" };
  noteAnswered(first, 7);
  expect(wasAnswered({ ...first, hostId: "two" })).toBe(false);
  expect(answeredInLog(first, 7)).toBe(true);
  expect(answeredInLog(first, 19)).toBe(false);
  expect(await answerOnce(first, async () => ({ answered: true }))).toEqual({ answered: true });
});

it("lets answerOnce send a reused requestId when the transcript seq advanced after a restart", async () => {
  const calls: number[] = [];
  const first = { ...request, hostId: "one", seq: 7 };
  expect(await answerOnce(first, async () => { calls.push(1); return { answered: true }; })).toEqual({ answered: true });
  expect(await answerOnce({ ...first, seq: 7 }, async () => { calls.push(2); return { answered: true }; })).toEqual({ answered: false, message: "You already answered this." });
  expect(await answerOnce({ ...first, seq: 12 }, async () => { calls.push(3); return { answered: true }; })).toEqual({ answered: true });
  expect(calls).toEqual([1, 3]);
});
