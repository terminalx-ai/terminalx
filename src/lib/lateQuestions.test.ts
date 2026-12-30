import { beforeEach, expect, it } from "vitest";
import { isLateQuestionPutAway, lateQuestionKey, putLateQuestionAway } from "./lateQuestions";

beforeEach(() => localStorage.clear());

it("remembers a question by its tab, and forgets the ones put away longest ago", () => {
  putLateQuestionAway(lateQuestionKey("t1", "0"));
  expect(isLateQuestionPutAway(lateQuestionKey("t1", "0"))).toBe(true);
  expect(isLateQuestionPutAway(lateQuestionKey("t2", "0"))).toBe(false);
  for (let i = 0; i < 200; i++) putLateQuestionAway(lateQuestionKey("t2", String(i)));
  expect(isLateQuestionPutAway(lateQuestionKey("t1", "0"))).toBe(false);
  expect(isLateQuestionPutAway(lateQuestionKey("t2", "0"))).toBe(true);
  expect(JSON.parse(localStorage.getItem("raccoon.lateQuestionsPutAway")!)).toHaveLength(200);
});

it("reads a record that is not a list as none, and can write over it", () => {
  localStorage.setItem("raccoon.lateQuestionsPutAway", "{broken");
  expect(isLateQuestionPutAway("t1:0")).toBe(false);
  putLateQuestionAway("t1:0");
  expect(isLateQuestionPutAway("t1:0")).toBe(true);
});
