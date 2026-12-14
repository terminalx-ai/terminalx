export interface ReviewModelChoice {
  agent: string;
  model: string;
  effort?: string | null;
}

/** Normalize persisted review model setting into a valid choice or null ("Same as default"). */
export function normalizeReviewModel(raw: unknown): ReviewModelChoice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return normalizeModelChoice(record.agent, record.model, record.effort);
}

/** A stored empty string asks the agent to use its own default model. */
export function normalizeModelChoice(agent: unknown, model: unknown, effort: unknown) {
  if (typeof agent !== "string" || !agent.trim() || typeof model !== "string") return null;
  if (!model.trim() && model !== "") return null;
  return {
    agent: agent.trim().toLowerCase(),
    model: model.trim(),
    effort: typeof effort === "string" && effort.trim() ? effort.trim() : null,
  };
}
