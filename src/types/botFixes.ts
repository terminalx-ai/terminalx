/**
 * Recurring friction & suggested fixes logged by bots (`bots::fixes`).
 * A state a newer build wrote arrives as its own string and counts as open.
 */
export type BotFixState = "needs_you" | "suggested" | "in_review" | "applied" | "dismissed" | (string & {});

export interface BotFix {
  id: string;
  title: string;
  summary: string;
  project?: string | null;
  bots: string[];
  occurrences: number;
  minutesLost?: number | null;
  state: BotFixState;
  diffPreview?: string | null;
  filesChanged: string[];
  prUrl?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BotFixList {
  revision: number;
  fixes: BotFix[];
  /** Fixes saved by a newer TerminalX that this build cannot read. */
  unreadable: number;
}
