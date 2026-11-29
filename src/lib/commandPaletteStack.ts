import type { PaletteScope } from "./commandPalette";

/**
 * One view pushed onto the command palette's sub-view stack (PRO-197).
 * Each frame remembers the scope and query the user was on when they entered it
 * so popping on Backspace (with an empty query) or Esc restores context cleanly.
 */
export type PaletteSubview =
  | { kind: "move"; sessionIds: string[]; returnScope: PaletteScope; returnQuery: string }
  | { kind: "status"; sessionId: string; returnScope: PaletteScope; returnQuery: string }
  | { kind: "confirm-remove"; sessionId: string; returnScope: PaletteScope; returnQuery: string };

/** Push a sub-view onto the top of the stack. */
export function pushSubview(stack: readonly PaletteSubview[], view: PaletteSubview): PaletteSubview[] {
  return [...stack, view];
}

/** Pop one sub-view off the top of the stack. */
export function popSubview(stack: readonly PaletteSubview[]): { stack: PaletteSubview[]; popped: PaletteSubview | null } {
  if (!stack.length) return { stack: [], popped: null };
  return {
    stack: stack.slice(0, -1),
    popped: stack[stack.length - 1],
  };
}

/** The active sub-view at the top of the stack, or null when at the root tabs. */
export function currentSubview(stack: readonly PaletteSubview[]): PaletteSubview | null {
  return stack.length ? stack[stack.length - 1] : null;
}
