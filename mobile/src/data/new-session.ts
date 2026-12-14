import type { AttachmentInput, NewSessionAccount, NewSessionAgent, NewSessionModel, NewSessionOptions, NewSessionRequest } from "./host-api";

/** Maximum combined `images` + `attachments` items accepted by `sessions.create` (PRO-629). */
export const MAX_NEW_SESSION_IMAGES = 8;
/** Maximum total decoded attachment bytes accepted by `sessions.create` (5 MiB, matching `session.send`). */
export const MAX_NEW_SESSION_IMAGE_BYTES = 5 * 1024 * 1024;
/** Image MIME types accepted by `sessions.create` `images`. */
export const ALLOWED_NEW_SESSION_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** Where a new session runs: a quick chat, or a project's new worktree or checkout. */
export type Where = { quick: true } | { projectId: string; useWorktree: boolean };

/** Git start target for a new worktree session (PRO-629). Mutually exclusive choices. */
export type StartTarget =
  | { kind: "default" }
  | { kind: "baseRef"; baseRef: string }
  | { kind: "branch"; checkoutBranch: string }
  | { kind: "pr"; checkoutPr: number };

/** What the phone's new-session form holds, as the Mac's new-session view does. */
export interface NewSessionChoices {
  where: Where | null;
  agent: string | null;
  model: string;
  effort: string | null;
  mode: string;
  /**
   * The account picked for the agent (#980), or null to start on the
   * project's default, then the agent's, as the Mac resolves it.
   */
  account?: string | null;
  /** Optional Git base ref for a new worktree (PRO-629). */
  baseRef?: string | null;
  /** Optional existing branch to check out (PRO-629). */
  checkoutBranch?: string | null;
  /** Optional open PR number to check out (PRO-629). */
  checkoutPr?: number | null;
  title: string;
  text: string;
  /** Initial image attachments sent with `sessions.create` (PRO-629). */
  images?: AttachmentInput[];
  /** Additional non-image attachments sent with `sessions.create`. */
  attachments?: AttachmentInput[];
}

/**
 * The form as it opens: the project last used on the Mac (or a quick chat when
 * there is none), the first installed agent and its default model, effort and
 * the mode the Mac offers (`defaultMode`): Ask every time, where a fresh
 * profile's new-session view starts, never Bypass unasked (PRO-162).
 */
export function initialChoices(options: NewSessionOptions): NewSessionChoices {
  const project = options.projects.find((candidate) => candidate.lastUsed) ?? options.projects[0];
  const where: Where = project ? { projectId: project.id, useWorktree: project.git } : { quick: true };
  const preferredAgent = options.defaultAgent
    ? options.agents.find((candidate) => candidate.available && candidate.id === options.defaultAgent) ?? null
    : null;
  const agent = preferredAgent ?? options.agents.find((candidate) => candidate.available) ?? null;
  const defaults = agentDefaults(agent);
  if (agent && options.defaultAgent === agent.id && options.defaultModel) {
    const model = agent.models.find((candidate) => candidate.id === options.defaultModel);
    if (model) {
      const effort = options.defaultEffort && model.efforts.includes(options.defaultEffort)
        ? options.defaultEffort
        : defaultEffort(model);
      return { where, ...defaults, model: model.id, effort, mode: options.defaultMode, title: "", text: "" };
    }
  }
  return { where, ...defaults, mode: options.defaultMode, title: "", text: "" };
}

/** An agent's own defaults: its default model, and that model's default effort. */
export function agentDefaults(agent: NewSessionAgent | null): Pick<NewSessionChoices, "agent" | "model" | "effort" | "account"> {
  const model = agent ? defaultModel(agent) : null;
  // Another agent's accounts are its own: a pick does not carry over.
  return { agent: agent?.id ?? null, model: model?.id ?? "", effort: model ? defaultEffort(model) : null, account: null };
}

function defaultModel(agent: NewSessionAgent): NewSessionModel | null {
  return agent.models.find((model) => model.isDefault) ?? agent.models[0] ?? null;
}

function defaultEffort(model: NewSessionModel): string | null {
  return model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : model.efforts[0] ?? null;
}

/** Choosing a model keeps the effort only when the new model offers it. */
export function chooseModel(choices: NewSessionChoices, agent: NewSessionAgent, modelId: string): NewSessionChoices {
  const model = agent.models.find((candidate) => candidate.id === modelId);
  if (!model) return choices;
  return { ...choices, model: model.id, effort: choices.effort && model.efforts.includes(choices.effort) ? choices.effort : defaultEffort(model) };
}

/** The agent's accounts to choose from: only when it has more than one on the Mac. */
export function accountsOf(agent: NewSessionAgent | null): NewSessionAccount[] | null {
  return agent?.accounts && agent.accounts.length > 1 ? agent.accounts : null;
}

/**
 * The account the session starts on, as the Mac resolves it: the one
 * picked, else the project's default, else the agent's, each only while
 * listed. `null` when the agent offers no choice.
 */
export function chosenAccount(choices: NewSessionChoices, agent: NewSessionAgent | null): NewSessionAccount | null {
  const accounts = accountsOf(agent);
  if (!accounts || !agent) return null;
  const projectId = choices.where && "projectId" in choices.where ? choices.where.projectId : null;
  const candidates = [choices.account, projectId ? agent.projectDefaults?.[projectId] : undefined, agent.defaultAccount, "local"];
  return candidates.map((id) => accounts.find((account) => account.id === id)).find(Boolean) ?? accounts[0];
}

/** Estimate decoded byte length of a base64 payload without decoding it. */
export function estimatedBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (!clean.length) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Validate `images` + `attachments` against `sessions.create`'s 8-item / 5 MiB limit (PRO-629). */
export function validateInitialImages(
  images: readonly AttachmentInput[] = [],
  attachments: readonly AttachmentInput[] = [],
): string | null {
  const totalCount = images.length + attachments.length;
  if (totalCount > MAX_NEW_SESSION_IMAGES) {
    return `You can attach at most ${MAX_NEW_SESSION_IMAGES} images or files to a new session.`;
  }
  for (const image of images) {
    if (!ALLOWED_NEW_SESSION_IMAGE_TYPES.has(image.mediaType.toLowerCase())) {
      return `Unsupported image format "${image.mediaType}". Use PNG, JPEG, GIF, or WebP.`;
    }
    if (!image.data.trim()) {
      return "An attached image is empty.";
    }
  }
  let totalBytes = 0;
  for (const item of [...images, ...attachments]) {
    totalBytes += estimatedBase64Bytes(item.data);
  }
  if (totalBytes > MAX_NEW_SESSION_IMAGE_BYTES) {
    return "Attached images exceed the 5 MB total limit.";
  }
  return null;
}

/** Set a mutually exclusive Git start target (`baseRef`, `checkoutBranch`, `checkoutPr`, or default). */
export function chooseStartTarget(choices: NewSessionChoices, target: StartTarget): NewSessionChoices {
  const { baseRef: _base, checkoutBranch: _branch, checkoutPr: _pr, ...rest } = choices;
  if (target.kind === "baseRef" && target.baseRef.trim()) {
    return { ...rest, baseRef: target.baseRef.trim() };
  }
  if (target.kind === "branch" && target.checkoutBranch.trim()) {
    return { ...rest, checkoutBranch: target.checkoutBranch.trim() };
  }
  if (target.kind === "pr" && Number.isInteger(target.checkoutPr) && target.checkoutPr > 0) {
    return { ...rest, checkoutPr: target.checkoutPr };
  }
  return rest;
}

/** Active Git start target currently selected in `choices`. */
export function selectedStartTarget(choices: NewSessionChoices): StartTarget {
  if (typeof choices.checkoutPr === "number" && Number.isInteger(choices.checkoutPr) && choices.checkoutPr > 0) {
    return { kind: "pr", checkoutPr: choices.checkoutPr };
  }
  if (choices.checkoutBranch?.trim()) {
    return { kind: "branch", checkoutBranch: choices.checkoutBranch.trim() };
  }
  if (choices.baseRef?.trim()) {
    return { kind: "baseRef", baseRef: choices.baseRef.trim() };
  }
  return { kind: "default" };
}

/** Why the form cannot be started yet, or null when it can. */
export function blocked(choices: NewSessionChoices, options: NewSessionOptions): string | null {
  if (!choices.where) return "Choose a project or a quick chat.";
  const hasBaseRef = !!choices.baseRef?.trim();
  const hasCheckoutBranch = !!choices.checkoutBranch?.trim();
  const hasCheckoutPr = choices.checkoutPr != null;
  const targetCount = Number(hasBaseRef) + Number(hasCheckoutBranch) + Number(hasCheckoutPr);
  if (targetCount > 1) {
    return "Choose only one of a base ref, an existing branch, or a pull request.";
  }
  if (hasCheckoutPr && (!Number.isInteger(choices.checkoutPr) || (choices.checkoutPr as number) <= 0)) {
    return "Choose a valid pull request number.";
  }
  if ("quick" in choices.where) {
    if (targetCount > 0) {
      return "Quick chats cannot check out a branch, base ref, or pull request.";
    }
  } else {
    const projectId = choices.where.projectId;
    const project = options.projects.find((candidate) => candidate.id === projectId);
    if (!project) return "That project is no longer on this computer.";
    if (choices.where.useWorktree && !project.git) return `${project.name} is not a Git repository, so it has no worktrees.`;
    if (targetCount > 0 && !project.git) return `${project.name} is not a Git repository, so it has no branches or pull requests.`;
  }
  const agent = options.agents.find((candidate) => candidate.id === choices.agent);
  if (!agent) return "Choose an agent.";
  if (!agent.available) return `${agent.name} is not installed on this computer.`;
  if (!choices.text.trim()) return "Write the first message.";
  const imageError = validateInitialImages(choices.images, choices.attachments);
  if (imageError) return imageError;
  return null;
}

/** What the Mac is asked to start. */
export function request(choices: NewSessionChoices, options?: NewSessionOptions): NewSessionRequest {
  if (!choices.where || !choices.agent) throw new Error("The new session is not complete.");
  // With several accounts the one shown is the one asked for; with one, nothing is named, as before accounts.
  const account = options ? chosenAccount(choices, options.agents.find((agent) => agent.id === choices.agent) ?? null) : null;
  const baseRef = choices.baseRef?.trim();
  const checkoutBranch = choices.checkoutBranch?.trim();
  const checkoutPr = typeof choices.checkoutPr === "number" && Number.isInteger(choices.checkoutPr) && choices.checkoutPr > 0
    ? choices.checkoutPr
    : undefined;
  return {
    ...(account ? { account: account.id } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(checkoutBranch ? { checkoutBranch } : {}),
    ...(checkoutPr !== undefined ? { checkoutPr } : {}),
    where: choices.where,
    agent: choices.agent,
    model: choices.model,
    effort: choices.effort,
    mode: choices.mode,
    title: choices.title,
    text: choices.text,
    ...(choices.attachments?.length ? { attachments: choices.attachments } : {}),
    ...(choices.images?.length ? { images: choices.images } : {}),
  };
}
