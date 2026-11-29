/**
 * State-aware composer placeholder text (PRO-208, screen 03.15).
 * Pure helper so every state is directly testable and consistent across views.
 */
export interface ComposerPlaceholderState {
  busy: boolean;
  followUps?: "now" | "hold";
  disabled?: boolean;
  disabledPlaceholder?: string | null;
  waking?: boolean;
  heldReason?: string | null;
  planOpen?: boolean;
  editingHeldIndex?: number | null;
}

export const IDLE_PLACEHOLDER = "Ask, build, or describe the next step";
export const WORKING_STEER_PLACEHOLDER = "Send a follow-up — it waits until the agent pauses";
export const WORKING_HOLD_PLACEHOLDER = "Hold a follow-up until the turn ends";
export const PLAN_OPEN_PLACEHOLDER = "Give feedback on the plan, or approve it above";
export const VIEW_ONLY_PLACEHOLDER = "Only the person driving this tab can send";
export const WAKING_PLACEHOLDER = "The cloud workspace is waking up; sending opens when it's ready";

export function editingHeldPlaceholder(index: number): string {
  return `Editing held message ${index} · esc cancels`;
}

export function composerPlaceholder(state: ComposerPlaceholderState): string {
  if (state.editingHeldIndex != null && state.editingHeldIndex > 0) {
    return editingHeldPlaceholder(state.editingHeldIndex);
  }
  if (state.disabled) {
    return state.disabledPlaceholder?.trim() || VIEW_ONLY_PLACEHOLDER;
  }
  if (state.waking) {
    return WAKING_PLACEHOLDER;
  }
  if (state.heldReason) {
    return state.heldReason;
  }
  if (state.planOpen) {
    return PLAN_OPEN_PLACEHOLDER;
  }
  if (state.busy) {
    return state.followUps === "hold" ? WORKING_HOLD_PLACEHOLDER : WORKING_STEER_PLACEHOLDER;
  }
  return IDLE_PLACEHOLDER;
}
