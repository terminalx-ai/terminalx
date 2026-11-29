import type { RepositoryPromptKey, RepositoryPrompts } from "@/types/repositorySettings";
import type { Project } from "@/types/session";

export interface RepositoryPromptSpec {
  key: RepositoryPromptKey;
  title: string;
  description: string;
  placeholder: string;
  basePrompt: string;
}

/**
 * The six repository-level prompts (PRO-181, design 11.06):
 * General instructions (sent at agent launch) plus five Git action prompts.
 */
export const REPOSITORY_PROMPT_SPECS: readonly RepositoryPromptSpec[] = [
  {
    key: "general",
    title: "General instructions",
    description: "Appended to the system prompt of every new Claude Code and Codex tab in this project.",
    placeholder: "e.g. Always run pnpm test after edits and follow existing module boundaries.",
    basePrompt: "(Appended directly to the agent's launch instructions for every new tab in this repository.)",
  },
  {
    key: "review",
    title: "Review",
    description: "Guides code review and addressing pull request review feedback.",
    placeholder: "e.g. Check for missing migrations, security boundaries, and test coverage.",
    basePrompt: "Read the pull request's requested changes, address them and run the relevant checks locally.",
  },
  {
    key: "createPr",
    title: "Create pull request",
    description: "Guides how pull request titles and descriptions are drafted.",
    placeholder: "e.g. Include a summary, test plan, and link the Linear ticket ID.",
    basePrompt: "Draft a clear pull request title and description summarizing the changes and verification.",
  },
  {
    key: "fixChecks",
    title: "Fix failing checks",
    description: "Guides agents when diagnosing and fixing failing CI checks.",
    placeholder: "e.g. Reproduce with pnpm vitest run before editing; never disable tests.",
    basePrompt: "Inspect the pull request's failing checks, fix their causes and run the relevant checks locally.",
  },
  {
    key: "resolveConflicts",
    title: "Resolve conflicts",
    description: "Guides agents when reconciling a branch or resolving merge conflicts.",
    placeholder: "e.g. Preserve both sides' migrations and re-run schema checks after merging.",
    basePrompt: "Reconcile this branch with its upstream and base, and resolve any conflicts while preserving both sides' work. Do not force push.",
  },
  {
    key: "branchNames",
    title: "Branch names",
    description: "Conventions for naming and renaming branches in this repository.",
    placeholder: "e.g. Use lowercase kebab-case starting with the Linear ticket id (pro-123-short-slug).",
    basePrompt: "Choose a concise, descriptive branch name that matches the repository's naming convention.",
  },
];

export function promptSpec(key: RepositoryPromptKey): RepositoryPromptSpec {
  return REPOSITORY_PROMPT_SPECS.find((spec) => spec.key === key) ?? REPOSITORY_PROMPT_SPECS[0];
}

export function getProjectActionPrompt(project: Pick<Project, "repositorySettings"> | null | undefined, key: RepositoryPromptKey): string {
  return project?.repositorySettings?.prompts?.[key]?.trim() ?? "";
}

export function hasCustomPrompt(prompts: RepositoryPrompts | undefined, key: RepositoryPromptKey): boolean {
  return Boolean(prompts?.[key]?.trim());
}

export function combineInstructions(...parts: (string | null | undefined)[]): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
}

export interface ComposedPromptLayer {
  label: string;
  text: string;
}

export interface FinalPromptPreview {
  layers: ComposedPromptLayer[];
  finalText: string;
}

/**
 * Build the preview of what the agent receives for a given prompt key, combining
 * built-in instructions, personal preferences (when applicable), and the project prompt.
 */
export function composeFinalPrompt(
  key: RepositoryPromptKey,
  options: {
    projectName?: string;
    projectPrompt?: string | null;
    personalPrompt?: string | null;
  },
): FinalPromptPreview {
  const spec = promptSpec(key);
  const layers: ComposedPromptLayer[] = [];
  const projectText = options.projectPrompt?.trim() ?? "";
  const personalText = options.personalPrompt?.trim() ?? "";

  if (key === "general") {
    if (personalText) layers.push({ label: "Personal", text: personalText });
    if (projectText) layers.push({ label: options.projectName ? `Project · ${options.projectName}` : "Project", text: projectText });
    return {
      layers,
      finalText: layers.length
        ? layers.map((layer) => layer.text).join("\n\n")
        : "No repository general instructions set. New tabs will launch with default system instructions only.",
    };
  }

  layers.push({ label: "Built-in", text: spec.basePrompt });
  if (personalText) layers.push({ label: "Personal", text: personalText });
  if (projectText) layers.push({ label: options.projectName ? `Project · ${options.projectName}` : "Project", text: projectText });

  const extras = [personalText, projectText].filter(Boolean).join("\n\n");
  const finalText = extras ? `${spec.basePrompt}\n\nRepository instructions:\n${extras}` : spec.basePrompt;
  return { layers, finalText };
}
