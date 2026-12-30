import { useMemo } from "react";
import { ArrowRightLeft, CalendarClock, Github, Home, LogoLinear, LogoSlack, MessageSquare, Send } from "@/icons";
import { yieldsToRowActions } from "@/components/layout/RowActions";
import { botSessionSource, type BotSessionSource } from "@/lib/botChats";
import { useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import type { Bot } from "@/types/bots";
import type { SessionEntry } from "@/types/session";
import { botChatTitle } from "./BotChatRow";
import { BotMascotAvatar } from "./BotMascotAvatar";

const BOT_SOURCE_META: Record<BotSessionSource, { label: string; Icon: typeof Home }> = {
  home: { label: "Home", Icon: Home },
  slack: { label: "Slack", Icon: LogoSlack },
  telegram: { label: "Telegram", Icon: Send },
  github: { label: "GitHub", Icon: Github },
  linear: { label: "Linear", Icon: LogoLinear },
  duty: { label: "Duty", Icon: CalendarClock },
  handoff: { label: "Hand-off", Icon: ArrowRightLeft },
  chat: { label: "Chat", Icon: MessageSquare },
};

/**
 * Where a bot's chat came from, in words: "Slack · #ops", "Duty". Nothing for a chat a person started, which has
 * nothing to add, and for a home chat whose title still says what it is.
 */
export function botOriginLabel(session: SessionEntry, failed = false): string | null {
  const source = botSessionSource(session);
  if (source === "chat") return null;
  if (source === "home") return botChatTitle(session, true) === "Home chat" ? null : "Home chat";
  const { label } = BOT_SOURCE_META[source];
  if (failed) return `${label} · the run failed`;
  return session.botChannel?.label ? `${label} · ${session.botChannel.label}` : label;
}

/** The quiet mark at the end of a chat's row, in its bot's group: where the chat came from. */
export function BotOriginMark({ session, failed = false }: { session: SessionEntry; failed?: boolean }) {
  const source = botSessionSource(session);
  const { Icon } = BOT_SOURCE_META[source];
  return (
    <span aria-hidden title={botOriginLabel(session, failed) ?? undefined} data-testid="bot-session-source" data-source={source} className={cn("inline-flex shrink-0", failed ? "text-destructive" : "text-faint", yieldsToRowActions)}>
      <Icon className="size-3" />
    </span>
  );
}

export interface StartedByBot {
  bot: Bot;
  label: string;
}

/** The listed bot `session` works for: the one that started it, or the one whose chat it is. Null for any other session, and once the bot is gone. */
export function useStartedByBot(session: Pick<SessionEntry, "bot" | "botStarted">): StartedByBot | null {
  const { bots } = useBotStore();
  const chatOf = session.bot?.id;
  const id = chatOf ?? session.botStarted?.id;
  return useMemo(() => {
    const bot = id ? bots.find((entry) => entry.id === id) : undefined;
    return bot ? { bot, label: chatOf ? `Chat of ${bot.name}` : `Started by ${bot.name}` } : null;
  }, [bots, id, chatOf]);
}

/** A bot's face after the title of a session it started, where any session is listed. */
export function StartedByBotMark({ by }: { by: StartedByBot }) {
  return (
    <span aria-hidden title={by.label} data-testid="started-by-bot" data-bot={by.bot.id} className={cn("inline-flex shrink-0", yieldsToRowActions)}>
      <BotMascotAvatar botId={by.bot.id} roleTemplateId={by.bot.roleTemplateId} size="xs" className="size-3.5 rounded-sm" />
    </span>
  );
}
