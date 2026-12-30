/**
 * Bounded, self-scheduled bot check-ins: follow-up checks scheduled by a bot in
 * one of its chats for a fixed number of attempts.
 */

export type CheckinState = "pending" | "completed" | "cancelled";

export interface BotCheckin {
  id: string;
  botId: string;
  sessionId: string;
  tabId: string;
  title: string;
  /** Stateless instruction sent to the bot when the check-in fires; never shown verbatim in chat UI. */
  prompt: string;
  everySeconds: number;
  remaining: number;
  maxTimes: number;
  nextAt: string;
  silentOnChatApps: boolean;
  createdAt: string;
  state: CheckinState;
  lastRunAt?: string | null;
}
