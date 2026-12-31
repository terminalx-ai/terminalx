import { openBotItem } from "@/lib/botItems";
import { attentionTab, isCloudDashboardSession, openCloudSession } from "@/lib/cloudDashboard";
import type { DeskThing } from "@/lib/desk";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { showRunView } from "@/lib/orchestration";
import { openAttentionSession } from "@/lib/sessionNavigation";
import { openBot, openTarget, selectSession } from "@/lib/sessions";

/** Opens what waits where all of it can be read and answered: the tab that asks, the run's plan, the bot's item. */
export function openThing(thing: DeskThing) {
  if (thing.source === "chat") return openAttentionSession(thing.session);
  if (thing.source === "run") { selectSession(thing.lead.id); showRunView(thing.lead.id, true); return; }
  if (thing.source === "bot") {
    if (thing.entry.kind === "item") return openBotItem(thing.bot.id, thing.entry.item.number, openBot);
    return openTarget({ sessionId: thing.entry.sessionId, tabId: thing.entry.tabId });
  }
  const { session, ticket } = thing.view;
  if (session) return isCloudDashboardSession(session) ? openCloudSession(session.key, attentionTab(session)?.tabId) : openAttentionSession(session);
  const url = ticket.pr?.url ?? ticket.issue?.url;
  if (url) void openExternalWebUrl(url);
}

/** The session that is open when this thing is being looked at; null for one that opens no session. */
export function sessionOf(thing: DeskThing): string | null {
  if (thing.source === "chat") return thing.session.id;
  if (thing.source === "run") return thing.lead.id;
  if (thing.source === "ticket") return thing.view.session?.id ?? null;
  return thing.entry.kind === "item" ? null : thing.entry.sessionId;
}

const ANSWER_FIELD = "[data-question-other] input, [data-question-other] textarea";
/** A chat on another computer may take a moment to come; after that the person has gone on to something else. */
const LOOK_FOR_MS = 4_000;

/** Opens the chat with the cursor in the field for an answer of one's own. */
export function openToSaySomethingElse(thing: DeskThing) {
  openThing(thing);
  // A bot's item has a box of its own. A field found beside it would be the one of another chat's question.
  if (thing.source !== "chat") return;
  const until = Date.now() + LOOK_FOR_MS;
  const look = () => {
    const field = document.querySelector<HTMLElement>(ANSWER_FIELD);
    // Whoever types somewhere by then is left alone.
    if (field) { if (!document.activeElement?.matches("input, textarea") || !(document.activeElement as HTMLInputElement).value) field.focus(); }
    else if (Date.now() < until) window.setTimeout(look, 60);
  };
  look();
}
