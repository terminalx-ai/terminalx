import { describe, expect, it } from "vitest";
import { automationChatPrompt, readAutomationSentence } from "./automationSentence";

const read = (text: string) => readAutomationSentence(text);

describe("reading when something should run", () => {
  it.each([
    ["Every weekday at 9, summarize yesterday's commits", { preset: "weekdays", hour: 9, minute: 0, weekdays: ["MO", "TU", "WE", "TH", "FR"] }],
    ["summarize yesterday's commits every morning", { preset: "daily", hour: 9, minute: 0 }],
    ["Summarize yesterday's commits every evening at 6:30", { preset: "daily", hour: 18, minute: 30 }],
    ["Summarize yesterday's commits daily at 5pm.", { preset: "daily", hour: 17, minute: 0 }],
    ["On Mondays and Thursdays at noon summarize yesterday's commits", { preset: "weekly", hour: 12, weekdays: ["MO", "TH"] }],
    ["Every Friday afternoon, summarize yesterday's commits", { preset: "weekly", hour: 14, weekdays: ["FR"] }],
    ["Every night at 2 summarize yesterday's commits", { preset: "daily", hour: 2, minute: 0 }],
    ["Every night at 12:30 summarize yesterday's commits", { preset: "daily", hour: 0, minute: 30 }],
    ["Every night at 11 summarize yesterday's commits", { preset: "daily", hour: 23, minute: 0 }],
    ["Nightly at 3 summarize yesterday's commits", { preset: "daily", hour: 3, minute: 0 }],
    ["Every Friday night at 10 summarize yesterday's commits", { preset: "weekly", hour: 22, weekdays: ["FR"] }],
    ["Weekly, summarize yesterday's commits", { preset: "weekly", hour: 9, weekdays: ["MO"] }],
    ["Every hour summarize yesterday's commits", { preset: "hourly", minute: 0 }],
    ["Every 15 minutes: summarize yesterday's commits", { kind: "cron", cron: "*/15 * * * *" }],
    ["Every 4 hours summarize yesterday's commits", { kind: "cron", cron: "0 */4 * * *" }],
  ])("takes %s", (text, schedule) => {
    const sentence = read(text);
    expect(sentence?.schedule).toMatchObject(schedule);
    expect(sentence?.task.replace(/\.$/, "")).toBe("Summarize yesterday's commits");
  });

  it("names it after the first words of the task", () => {
    expect(read("Every day look through the dependencies for anything that has a known advisory")?.name).toBe("Look through the dependencies for anything that");
  });

  it.each([
    "Review every pull request when it is opened",
    "Summarize yesterday's commits",
    "Every 7 hours check the build",
    "Every day at 25:00 check the build",
    "Every other day check the build",
    "Every Friday night at 1 check the build",
    "Every weekday night at 2 check the build",
    "Every evening at 12 check the build",
    "Every month check the licences",
    "Every weekday at 9 and every Sunday at 12 check the build",
    "Every day at 9 and at 17 check the build",
    "Every day",
    "",
  ])("leaves %j to an agent that asks, instead of guessing", (text) => {
    expect(read(text)).toBeNull();
  });
});

it("hands the chat what was written, word for word", () => {
  expect(automationChatPrompt("  Review new PRs ")).toContain("\n\nReview new PRs\n\n");
  expect(automationChatPrompt("")).not.toContain("This is what I want");
});
