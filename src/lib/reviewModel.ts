export interface ReviewModelChoice {
  agent: string;
  model: string;
  effort?: string | null;
}

/** Normalize persisted review model setting into a valid choice or null ("Same as default"). */
export function normalizeReviewModel(raw: unknown): ReviewModelChoice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const chosenAgent = typeof record.agent === "string" ? record.agent.trim().toLowerCase() : null;
  if (!chosenAgent || typeof record.model !== "string") return null;
  const model = record.model.trim();
  if (!model && record.model !== "") return null;
  const effort = typeof record.effort === "string" && record.effort.trim() ? record.effort.trim() : null;
  return { agent: chosenAgent, model, effort };
}
