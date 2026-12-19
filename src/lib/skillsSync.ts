import { invoke } from "@/lib/api";
import type { SkillsLockStatus, SkillsSyncResult, SkillsSyncSubcommand } from "@/types/skills";

export const skillsSync = {
  /** Inspect `skills-lock.json` in `projectPath` against installed repo/personal skills. */
  status: (projectPath: string) =>
    invoke<SkillsLockStatus>("skills_lock_status", { projectPath }),
  /** Run opt-in `npx skills` sync in `projectPath`. */
  sync: (projectPath: string, subcommand?: SkillsSyncSubcommand) =>
    invoke<SkillsSyncResult>("skills_lock_sync", {
      projectPath,
      subcommand: subcommand ?? null,
    }),
};
