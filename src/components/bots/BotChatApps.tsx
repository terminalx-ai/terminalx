/**
 * Slack and Telegram as a bot's channels (PRO-481): what the Channels rows say, the dialog that connects a service
 * with the owner's own app or bot and links a chat with a one-time code, and "Also sends to" beside the send button
 * of the bot's home chat (design 23.04). The tokens are typed here and go to the window's own command, which checks
 * them with the service and keeps them with the bots' other logins; nothing here reads them back.
 */
import { thisComputer } from "@/lib/platform";
import { useState } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Hash, Send } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { CopySwap } from "@/components/ui/CopySwap";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { chatAppName, connectChatApp, disconnectChatApp, linkChatApp, refreshChatApps, setChatAppAlsoSends, setSlackOptions, unlinkChatApp, useChatApps } from "@/lib/botChatApps";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { relativeTime } from "@/lib/time";
import type { Bot } from "@/types/bots";
import type { BotChatAppsView, ChatAppMadeCode, ChatAppService, ChatAppServiceView } from "@/types/botChatApps";
import { copyText } from "@/lib/clipboard";

export const CHAT_APP_ICON = { slack: Hash, telegram: Send } as const;

/** What a service's row in Channels says: its state, whether it is on, and the line after it. */
export function chatAppRow(bot: Pick<Bot, "name">, service: ChatAppService, view: ChatAppServiceView | undefined): { state: string; on: boolean; detail: string } {
  if (!view || !view.connected) {
    return {
      state: "Not connected",
      on: false,
      detail: service === "slack" ? `Message ${bot.name} in Slack` : `Message ${bot.name} from your phone's chat app`,
    };
  }
  if (view.state === "failing") return { state: "Can't reach it", on: false, detail: view.why || `${chatAppName(service)} did not answer` };
  const places = view.links.map((link) => (link.direct ? "Direct chat" : link.name));
  const where = places.length ? places.join(", ") : "No chat linked yet";
  const how = service === "slack" ? "replies in the thread it was asked in" : "replies in the chat it was asked in";
  return { state: view.state === "connecting" ? "Connecting…" : "Connected", on: view.state !== "connecting", detail: places.length ? `${where} · ${how}` : `${view.account?.name ?? ""} · ${where}` };
}

const FIELD = "tx-field h-9 w-full min-w-0 rounded-[11px] bg-transparent px-3 font-mono text-code text-foreground outline-none placeholder:text-faint";

const STEPS: Record<ChatAppService, { title: string; steps: string[]; fields: { key: string; label: string; placeholder: string }[] }> = {
  telegram: {
    title: "Your own Telegram bot",
    steps: [
      "In Telegram, open @BotFather and send /newbot. Give it a name and a username ending in “bot”.",
      "BotFather answers with the bot's token. Paste it below.",
      "Then link a chat: open the bot and send it the code TerminalX shows you. In a group, add the bot and send /link@yourbot and the code.",
    ],
    fields: [{ key: "token", label: "Bot token", placeholder: "123456789:AAE…" }],
  },
  slack: {
    title: "Your own Slack app",
    steps: [
      "At api.slack.com/apps, create an app from scratch in your workspace.",
      "Socket Mode: turn it on, and make an app-level token with connections:write (it starts xapp-).",
      "OAuth & Permissions: add the bot scopes chat:write, im:history, app_mentions:read, users:read, users:read.email and channels:read.",
      "Event Subscriptions: subscribe the bot to message.im and app_mention. Interactivity: turn it on. App Home: let people send messages from the Messages tab.",
      "Install the app to the workspace, and paste its bot token (xoxb-) and app-level token below.",
    ],
    fields: [
      { key: "botToken", label: "Bot token", placeholder: "xoxb-…" },
      { key: "appToken", label: "App-level token", placeholder: "xapp-…" },
    ],
  },
};

const MESSAGE_STATE: Record<string, string> = { waiting: "Waiting", delivered: "Reached it", notAccepted: "Not accepted", failed: "Didn't reach it" };

/** Connect a service, link its chats with a code, see what came, and disconnect. */
export function ChatAppDialog({ bot, service, onClose }: { bot: Bot; service: ChatAppService; onClose: () => void }) {
  const view = useChatApps(bot.id);
  const shown = view?.services.find((entry) => entry.service === service);
  const name = chatAppName(service);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The code is shown only from the answer that made it: the view says only that one waits.
  const [made, setMade] = useState<ChatAppMadeCode | null>(null);
  const steps = STEPS[service];

  const act = async (what: string, run: () => Promise<BotChatAppsView | null | unknown>) => {
    setBusy(what);
    setError(null);
    try {
      const answer = await run();
      if (answer && typeof answer === "object" && "services" in answer) {
        const nextView = answer as BotChatAppsView;
        if (nextView.made?.service === service) setMade(nextView.made);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };
  const connect = () => act("connect", async () => {
    const tokens = Object.fromEntries(steps.fields.map((field) => [field.key, (values[field.key] ?? "").trim()]));
    const nextView = await connectChatApp(bot.id, service, tokens);
    setValues({});
    return nextView;
  });
  const ready = steps.fields.every((field) => (values[field.key] ?? "").trim().length > 0);

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent width="max-w-[30rem]" data-testid={`bot-chat-app-dialog-${service}`}>
        <DialogHeader><DialogTitle>{shown?.connected ? `${name} · ${shown.account?.name ?? ""}` : `Connect ${name}`}</DialogTitle>
        <DialogDescription>
          {`Messages from a chat you link reach ${bot.name}; its replies, reports and questions come back there. Messages from any other chat are refused and never reach it.`}
        </DialogDescription></DialogHeader>

        {!shown?.connected ? (
          <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (ready && !busy) void connect(); }}>
            <div className="text-body font-medium text-foreground">{steps.title}</div>
            <ol className="-mt-2 list-decimal space-y-1.5 ps-5 text-support text-muted-foreground marker:text-faint">
              {steps.steps.map((step) => <li key={step}>{step}</li>)}
            </ol>
            {steps.fields.map((field) => (
              <label key={field.key} className="flex flex-col gap-1.5 text-body font-medium text-foreground">
                {field.label}
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={values[field.key] ?? ""}
                  placeholder={field.placeholder}
                  onChange={(event) => setValues((old) => ({ ...old, [field.key]: event.target.value }))}
                  className={FIELD}
                  data-testid={`bot-chat-app-${service}-${field.key}`}
                />
              </label>
            ))}
            <p className="text-support text-muted-foreground">Kept on {thisComputer} with the bots' other logins, readable by you alone; never in the bot's settings or its sessions.</p>
            {error && <p role="alert" className="text-body text-destructive" data-testid="bot-chat-app-error">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={!ready || !!busy} data-testid="bot-chat-app-connect">
                {busy === "connect" && <ProcessingMark size="icon" tone="current" decorative />}
                {busy === "connect" ? "Checking…" : "Connect"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-5">
            {shown.state === "failing" && <p role="alert" className="text-body text-destructive">{shown.why || `${name} did not answer.`}</p>}
            <div>
              <div className="mb-1 text-body font-medium text-foreground">Linked chats</div>
              {shown.links.length === 0 ? (
                <p className="text-support text-muted-foreground">None yet. Make a code, then send it from the chat you want to link.</p>
              ) : (
                <ul data-testid="bot-chat-app-links">
                  {shown.links.map((link) => (
                    <li key={link.chat} className="flex min-h-8 items-center gap-2 border-t border-hairline py-1 text-body first:border-t-0">
                      <span className="min-w-0 flex-1 truncate">{link.direct ? "Direct chat" : link.name}</span>
                      <span className="max-w-[12rem] shrink-0 truncate text-support text-faint" title={`by ${link.by} · ${relativeTime(link.linked)}`}>{`by ${link.by} · ${relativeTime(link.linked)}`}</span>
                      <Button variant="ghost" size="xs" disabled={!!busy} onClick={() => void act(`unlink:${link.chat}`, () => unlinkChatApp(bot.id, service, link.chat))} aria-label={`Unlink ${link.direct ? "the direct chat" : link.name}`}>Unlink</Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {shown.code && made ? (
              <div className="tx-notice rounded-xl px-4 py-3" data-testid="bot-chat-app-code">
                <div className="text-support text-muted-foreground">
                  {service === "telegram" ? `Send this code to ${shown.account?.name ?? "the bot"} from the chat to link, or open the link on your phone.` : `Send this code to the app in a direct message, or mention it with the code in a channel it is in.`}
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <span className="font-mono text-lg tracking-[0.2em] text-foreground">{made.code}</span>
                  <WithTooltip label={copied ? "Copied" : "Copy the code"}>
                    <Button variant="ghost" size="icon-xs" aria-label="Copy the code" onClick={() => { void copyText(made.code); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }}>
                      <CopySwap copied={copied} />
                    </Button>
                  </WithTooltip>
                  {made.link && <Button variant="secondary" size="xs" onClick={() => void openExternalWebUrl(made.link!)}>Open in Telegram</Button>}
                  {made.expires && <span className="ml-auto text-support text-faint">Good for 10 minutes</span>}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => void act("link", () => linkChatApp(bot.id, service))} data-testid="bot-chat-app-link">
                  {busy === "link" && <ProcessingMark size="icon" tone="current" decorative />}{shown.code ? "Make a new code" : "Link a chat"}
                </Button>
                {shown.code && <span className="text-support text-faint">A code made earlier still waits; a new one replaces it.</span>}
              </div>
            )}
            {service === "slack" && view && <SlackPresenceSwitches bot={bot} view={view} />}
            <Activity view={view} service={service} />
            {error && <p role="alert" className="text-body text-destructive" data-testid="bot-chat-app-error">{error}</p>}
            <div className="flex items-center justify-between gap-2">
              <Button
                variant="ghost"
                className="-ms-3.5 text-destructive"
                disabled={!!busy}
                onClick={async () => {
                  const yes = await confirmInApp({
                    title: `Disconnect ${name}?`,
                    body: `Its stored token and linked chats for ${bot.name} will be removed. You will need to reconnect to use ${name} again.`,
                    action: "Disconnect",
                    destructive: true,
                  });
                  if (!yes) return;
                  await act("disconnect", () => disconnectChatApp(bot.id, service));
                }}
                data-testid="bot-chat-app-disconnect"
              >
                Disconnect
              </Button>
              <Button onClick={onClose}>Done</Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The newest messages from the service: who, where and what became of them, never what they said. */
function Activity({ view, service }: { view: BotChatAppsView | null; service: string }) {
  const rows = (view?.activity ?? []).filter((message) => message.service === service).slice(0, 5);
  if (rows.length === 0) return null;
  return (
    <div>
      <div className="mb-1 text-body font-medium text-foreground">Lately</div>
      <ul data-testid="bot-chat-app-activity">
        {rows.map((message, index) => (
          <li key={`${message.at}:${index}`} className="flex min-h-8 items-center gap-2 border-t border-hairline py-1 text-body first:border-t-0">
            <span className={cn("w-24 shrink-0", message.state === "delivered" ? "text-muted-foreground" : "text-faint")}>{MESSAGE_STATE[message.state] ?? message.state}</span>
            <span className="min-w-0 flex-1 truncate text-faint" title={message.why || undefined}>
              {`${message.by} · ${message.direct ? "Direct chat" : message.chat}${message.why ? ` · ${message.why}` : ""}`}
            </span>
            <span className="shrink-0 text-support text-faint tabular-nums">{relativeTime(message.at)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * "Also sends to" beside the send button of a bot's home chat (design 23.04): the linked direct chats its replies to
 * what you write here also go to. Shown only when one is linked.
 */
export function AlsoSendsTo({ botId }: { botId: string }) {
  const view = useChatApps(botId);
  const [busy, setBusy] = useState(false);
  if (!view) return null;
  const linked = view.services.filter((service) => service.connected && service.links.some((link) => link.direct));
  if (linked.length === 0) return null;
  const chosen = view.alsoSendsTo.filter((service) => linked.some((entry) => entry.service === service));
  const toggle = (service: string, on: boolean) => {
    const next = on ? [...chosen, service] : chosen.filter((known) => known !== service);
    setBusy(true);
    void setChatAppAlsoSends(botId, next).catch(() => void refreshChatApps(botId)).finally(() => setBusy(false));
  };
  const first = chosen[0];
  const Icon = first ? CHAT_APP_ICON[first as ChatAppService] ?? Send : Send;
  return (
    <DropdownMenu>
      <WithTooltip label="Where its replies to this chat also go">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className={cn("gap-1 text-body", chosen.length ? "text-muted-foreground" : "text-faint")} disabled={busy} data-testid="bot-also-sends-to">
            <span>Also sends to</span>
            <Icon />
            <span>{chosen.length ? chosen.map(chatAppName).join(", ") : "nowhere"}</span>
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Its replies here also go to your</DropdownMenuLabel>
        {linked.map((service) => (
          <DropdownMenuCheckboxItem key={service.service} checked={chosen.includes(service.service)} onCheckedChange={(on) => toggle(service.service, on === true)} data-testid={`bot-also-sends-to-${service.service}`}>
            {`${chatAppName(service.service)} direct chat`}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Two plain Slack switches for a bot: thread status (`assistant.threads.setStatus`) and
 * lifecycle reactions (`eyes` on pickup, `white_check_mark` on merge/resolve, removed on reopen).
 */
export function SlackPresenceSwitches({
  bot,
  view,
  compact = false,
}: {
  bot: Pick<Bot, "id" | "name">;
  view: BotChatAppsView;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = view.slackOptions ?? { showStatusInThread: false, reactOnLifecycle: false };

  const update = (patch: Partial<{ showStatusInThread: boolean; reactOnLifecycle: boolean }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const next = {
      showStatusInThread: patch.showStatusInThread ?? current.showStatusInThread,
      reactOnLifecycle: patch.reactOnLifecycle ?? current.reactOnLifecycle,
    };
    void setSlackOptions(bot.id, next)
      .catch((cause) => {
        setError(errorMessage(cause));
        void refreshChatApps(bot.id);
      })
      .finally(() => setBusy(false));
  };

  const statusLabel = `Show what ${bot.name} is doing in the thread`;
  const reactLabel = "React when it starts and when the change is merged";

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2", compact ? "ps-7 pe-2 pb-2" : "border-t border-hairline pt-3")}
      data-testid="bot-slack-presence-switches"
    >
      <label className="flex min-w-0 items-center justify-between gap-3 text-body text-muted-foreground">
        <span className="min-w-0 flex-1 leading-snug text-foreground">{statusLabel}</span>
        <Switch
          size="sm"
          checked={current.showStatusInThread}
          disabled={busy}
          aria-label={statusLabel}
          onCheckedChange={(checked) => update({ showStatusInThread: checked })}
          data-testid="bot-slack-status-switch"
        />
      </label>
      <label className="flex min-w-0 items-center justify-between gap-3 text-body text-muted-foreground">
        <span className="min-w-0 flex-1 leading-snug text-foreground">{reactLabel}</span>
        <Switch
          size="sm"
          checked={current.reactOnLifecycle}
          disabled={busy}
          aria-label={reactLabel}
          onCheckedChange={(checked) => update({ reactOnLifecycle: checked })}
          data-testid="bot-slack-react-switch"
        />
      </label>
      {error && (
        <p role="alert" className="text-body text-destructive" data-testid="bot-slack-options-error">
          {error}
        </p>
      )}
    </div>
  );
}
