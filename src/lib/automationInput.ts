import type { Automation, AutomationInput } from "@/types/automations";

/** A saved automation as it is sent to be saved again, for a change to one part of it. */
export function automationInput(automation: Automation): AutomationInput {
  return {
    name: automation.name,
    enabled: automation.enabled,
    projectPath: automation.projectPath,
    harness: automation.harness,
    model: automation.model,
    effort: automation.effort ?? null,
    mode: automation.mode,
    prompt: automation.prompt,
    workspace: automation.workspace,
    sessionId: automation.sessionId ?? null,
    reuseSession: automation.reuseSession,
    archiveOnComplete: automation.archiveOnComplete,
    keepLatestRunVisible: automation.keepLatestRunVisible,
    baseRef: automation.baseRef ?? null,
    schedule: automation.schedule,
    precheck: automation.precheck ?? null,
    missedRunGraceMinutes: automation.missedRunGraceMinutes,
    runTimeoutMinutes: automation.runTimeoutMinutes ?? null,
    issueTrigger: automation.issueTrigger ?? null,
    eventTrigger: automation.eventTrigger ?? null,
    pipeline: automation.pipeline,
    tickets: automation.tickets ?? null,
  };
}
