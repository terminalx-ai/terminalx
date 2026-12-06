import type { ComponentType } from "react";
import type { ChatLinkContext } from "@/lib/chatLinks";
import type { SidechainTranscript } from "@/lib/api";
import type { ToolCall } from "@/lib/transcript";

export interface ToolCardProps {
  call: ToolCall;
  cwd?: string;
  sessionId?: string;
  tabId?: string;
  defaultOpen?: boolean;
  linkContext?: ChatLinkContext;
  /** Number of TodoWrite updates in this turn (used for TodoCard footer). */
  todoUpdateCount?: number;
  /** Number of TerminalX `update_progress` calls collapsed into one card in this turn (PRO-229). */
  progressUpdateCount?: number;
  /** Optional injected transcript loader for tests. */
  loadSubagentTranscript?: (sessionId: string, tabId: string, callId: string, promptHint?: string) => Promise<SidechainTranscript>;
  /** True when the enclosing turn is paused (e.g. recovery/waiting) so unresolved rows stop spinning. */
  paused?: boolean;
}

export type ToolCardRenderer = ComponentType<ToolCardProps>;
