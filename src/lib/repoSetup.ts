import type { RepoSetupCheck, RepoSetupReport } from "@/types/repoSetup";

/** Pick the active step to open first: the report's current step, or `verify` when none is marked. */
export function defaultOpenStepId(report: RepoSetupReport): string {
  const current = report.steps.find((step) => step.state === "now" || step.state === "failed");
  return current?.id ?? "verify";
}

/** Build the plain-word lead sentence for the page header from live check counts. */
export function formatSetupLead(report: RepoSetupReport): string {
  const hasStart = report.checks.some((check) => check.kind === "startApp" && check.ready);
  const hasTests = report.checks.some((check) => check.kind === "runTests" && check.ready);
  if (!hasStart && !hasTests) {
    return report.lead || "TerminalX could not find run or test commands yet. Add them to AGENTS.md so agents can verify changes.";
  }
  if (report.missingSecretsCount === 1) {
    return "Agents can run and test this project. One check still needs a key.";
  }
  if (report.missingSecretsCount > 1) {
    return `Agents can run and test this project. ${report.missingSecretsCount} checks still need keys.`;
  }
  return "Agents can run and test this project. Everything is ready for a first task.";
}

/** Commands and environment variable keys use monospace; human phrases like "demo account" use body text. */
export function isCodeCheckDetail(check: RepoSetupCheck): boolean {
  return check.kind === "startApp" || check.kind === "runTests" || check.kind === "secret";
}

export type DiffLineKind = "header" | "hunk" | "add" | "remove" | "context";

/** Classify a line from a unified diff for semantic token colouring. */
export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "header";
  if (line.startsWith("@@ ")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "remove";
  return "context";
}

/** Prompt handed to a new session when the user clicks "Open pull request". */
export function buildOpenPullRequestPrompt(report: RepoSetupReport): string {
  const lines = [
    `Set up ${report.projectName} so agents can run and verify changes reliably, then open a pull request.`,
    "",
    "1. Add or update the following section in `AGENTS.md`:",
    "",
    "```markdown",
    report.agentsMdSection.trim(),
    "```",
    "",
    "2. Run the discovered start and test checks to verify they pass.",
    "3. Commit the change on a new branch and open a pull request with a short summary of what was verified.",
  ];
  return lines.join("\n");
}
