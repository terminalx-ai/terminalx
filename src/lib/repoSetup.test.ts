import { describe, expect, it } from "vitest";
import type { RepoSetupReport } from "@/types/repoSetup";
import {
  buildOpenPullRequestPrompt,
  classifyDiffLine,
  defaultOpenStepId,
  formatSetupLead,
  isCodeCheckDetail,
} from "./repoSetup";

function makeReport(overrides: Partial<RepoSetupReport> = {}): RepoSetupReport {
  return {
    projectName: "webapp",
    projectPath: "/repos/webapp",
    defaultBranch: "main",
    lead: "Agents can run and test this project. One check still needs a key.",
    github: {
      connected: true,
      repo: "acme/webapp",
      ghInstalled: true,
      ghAuthenticated: true,
      summary: "acme/webapp",
    },
    workSource: {
      connected: true,
      sources: ["Linear", "GitHub Issues"],
      summary: "Linear · GitHub Issues",
    },
    checks: [
      { id: "start", kind: "startApp", label: "Start the app", detail: "pnpm dev", status: "Works", tone: "done", ready: true },
      { id: "tests", kind: "runTests", label: "Run the tests", detail: "pnpm vitest run", status: "148 passed", tone: "done", ready: true, passedCount: 148 },
      { id: "sign-in", kind: "signIn", label: "Sign in", detail: "demo account", status: "Works", tone: "done", ready: true },
      {
        id: "secret:STRIPE_SECRET_KEY",
        kind: "secret",
        label: "Stripe",
        detail: "STRIPE_SECRET_KEY",
        status: "Needs a test key",
        note: "You can add this later",
        envKey: "STRIPE_SECRET_KEY",
        tone: "attention",
        ready: false,
      },
    ],
    missingSecretsCount: 1,
    steps: [
      { id: "github", title: "Connect GitHub", summary: "acme/webapp", state: "done" },
      { id: "work-source", title: "Choose where work comes from", summary: "Linear · GitHub Issues", state: "done" },
      { id: "verify", title: "Check that it runs", summary: "1 check needs a key", state: "now" },
      { id: "first-task", title: "Start a first task", summary: "Ready when you are", state: "later" },
    ],
    agentsMdSection: "## How to run and verify\n\n- Start the app: `pnpm dev`\n- Run the tests: `pnpm vitest run`\n",
    agentsMdDiff: "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1,2 +1,6 @@\n # Webapp\n+## How to run and verify\n+- Start the app: `pnpm dev`\n",
    agentsMdExists: true,
    verifyJson: '{\n  "startCommand": "pnpm dev",\n  "testCommand": "pnpm vitest run"\n}\n',
    verifyJsonDiff: "--- /dev/null\n+++ b/.terminalx/verify.json\n",
    setupPrompt: "Set up webapp at /repos/webapp.",
    statusCommand: "terminalx setup status --project /repos/webapp --md",
    ...overrides,
  };
}

describe("repo setup helpers", () => {
  it("picks the current step from the report, falling back to verify", () => {
    expect(defaultOpenStepId(makeReport())).toBe("verify");
    expect(defaultOpenStepId(makeReport({
      steps: [
        { id: "github", title: "Connect GitHub", summary: "Not connected", state: "now" },
        { id: "work-source", title: "Choose where work comes from", summary: "", state: "later" },
        { id: "verify", title: "Check that it runs", summary: "", state: "later" },
        { id: "first-task", title: "Start a first task", summary: "", state: "later" },
      ],
    }))).toBe("github");
  });

  it("writes a plain-word lead sentence matching the live check state", () => {
    expect(formatSetupLead(makeReport())).toBe(
      "Agents can run and test this project. One check still needs a key.",
    );
    expect(formatSetupLead(makeReport({ missingSecretsCount: 2 }))).toBe(
      "Agents can run and test this project. 2 checks still need keys.",
    );
    expect(formatSetupLead(makeReport({ missingSecretsCount: 0 }))).toBe(
      "Agents can run and test this project. Everything is ready for a first task.",
    );
  });

  it("renders commands and env keys in monospace, and human labels like demo account in body text", () => {
    expect(isCodeCheckDetail({ id: "start", kind: "startApp", label: "Start the app", detail: "pnpm dev", status: "Works", tone: "done", ready: true })).toBe(true);
    expect(isCodeCheckDetail({ id: "tests", kind: "runTests", label: "Run the tests", detail: "pnpm vitest run", status: "148 passed", tone: "done", ready: true })).toBe(true);
    expect(isCodeCheckDetail({ id: "sign-in", kind: "signIn", label: "Sign in", detail: "demo account", status: "Works", tone: "done", ready: true })).toBe(false);
  });

  it("classifies unified diff lines into add, remove, header, or context", () => {
    expect(classifyDiffLine("+++ b/AGENTS.md")).toBe("header");
    expect(classifyDiffLine("--- a/AGENTS.md")).toBe("header");
    expect(classifyDiffLine("@@ -1,2 +1,6 @@")).toBe("hunk");
    expect(classifyDiffLine("+## How to run and verify")).toBe("add");
    expect(classifyDiffLine("-old command")).toBe("remove");
    expect(classifyDiffLine(" # Webapp")).toBe("context");
  });

  it("builds a pull-request prompt containing the proposed AGENTS.md section", () => {
    const prompt = buildOpenPullRequestPrompt(makeReport());
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("## How to run and verify");
    expect(prompt).toContain("pull request");
  });
});
