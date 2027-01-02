import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answeredTo, giveAnswer, REMEMBERED_MS, requestKey, resetRequestAnswers } from "./requestAnswers";

const key = requestKey("s", "t", "acp:1");
const allow = { id: "allow_once", label: "Allow" };
beforeEach(() => { vi.useFakeTimers(); resetRequestAnswers(); });
afterEach(() => { vi.useRealTimers(); });

it("sends one answer to a request, and takes a new request under the same number once the first is long settled", async () => {
  const deliver = vi.fn(async () => "sent" as const);
  await giveAnswer(key, allow, deliver);
  expect(await giveAnswer(key, allow, deliver)).toBe("already_answered");
  vi.advanceTimersByTime(REMEMBERED_MS);
  expect(answeredTo(key)).toBeNull();
  await giveAnswer(key, allow, deliver);
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("does not forget by itself that nobody knows whether an answer arrived", async () => {
  await giveAnswer(key, allow, async () => { throw new Error("This machine cannot say whether it arrived"); }).catch(() => {});
  vi.advanceTimersByTime(REMEMBERED_MS * 10);
  expect(answeredTo(key)).toEqual({ state: "unknown" });
});

it("lets a newer event seq supersede a settled or uncertain answer under a reused request id", async () => {
  const deliver = vi.fn(async () => "sent" as const);
  await giveAnswer(key, allow, deliver, false, 10);
  expect(await giveAnswer(key, allow, deliver, false, 10)).toBe("already_answered");
  expect(answeredTo(key, 10)).toEqual({ state: "sent", choice: "allow_once", label: "Allow" });
  expect(answeredTo(key, 11)).toBeNull();
  expect(await giveAnswer(key, allow, deliver, false, 11)).toBe("sent");
  expect(deliver).toHaveBeenCalledTimes(2);

  // Even an uncertain ("unknown") outcome is superseded when the provider reuses the id at a higher seq.
  await giveAnswer(key, allow, async () => { throw new Error("This machine cannot say whether it arrived"); }, false, 12).catch(() => {});
  expect(answeredTo(key, 12)).toEqual({ state: "unknown" });
  expect(await giveAnswer(key, allow, deliver, false, 12)).toBe("already_answered");
  expect(answeredTo(key, 13)).toBeNull();
  expect(await giveAnswer(key, allow, deliver, false, 13)).toBe("sent");
  expect(deliver).toHaveBeenCalledTimes(3);
});
