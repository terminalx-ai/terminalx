import type { WorkItem } from "@terminalx/portable/transcript";
import { extractTurnFocus as focusOf, extractTurnSteps as stepsOf, type TurnFocusState, type TurnStepsState } from "@terminalx/portable/steps";
export { isFocusToolName, isStepListToolName } from "@terminalx/portable/transcript";
export {
  extractStepsFromToolCall,
  summarizeTurnSteps,
  type RunningStepItem,
  type RunningStepStatus,
  type TurnFocusState,
  type TurnStepsState,
  type TurnStepsSummary,
} from "@terminalx/portable/steps";

/** The phone's list keys some rows by their call, so both names of a row are in `allKeys`. */
const byCallToo = <T extends { allKeys: Set<string>; callIds: Set<string> }>(state: T | null): T | null =>
  state && { ...state, allKeys: new Set([...state.allKeys, ...state.callIds]) };

export const extractTurnSteps = (work: readonly WorkItem[]): TurnStepsState | null => byCallToo(stepsOf(work));
export const extractTurnFocus = (work: readonly WorkItem[]): TurnFocusState | null => byCallToo(focusOf(work));
