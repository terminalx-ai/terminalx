import { thisComputer } from "@/lib/platform";
import { useEffect, useRef, useState, type ComponentType } from "react";
import { Bell, Bot as BotIcon, CalendarClock, CircleDot, GitPullRequest, Laptop, LayoutGrid, MessageSquare, Plus, ShieldOff, SquareTerminal } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { getBotsPage, showHireBot } from "@/lib/botsPage";
import { getSessionStore, openBot } from "@/lib/sessions";
import type { BotDutyWake, BotRoleTemplate } from "@/types/bots";
import { BotAvatar } from "./BotAvatar";
import { accessLabel } from "./botLabels";
import { BotsHeader } from "./BotsHeader";

/** The three roles the first-bot page offers (23.11), lead first. */
export const FIRST_ROLES = ["cto", "watcher", "security-auditor"];

export function wakeIcon(wake: BotDutyWake): ComponentType<{ className?: string }> {
  switch (wake.kind) {
    case "schedule":
      return CalendarClock;
    case "github":
      return GitPullRequest;
    case "linear":
      return CircleDot;
    case "bot":
      return BotIcon;
    case "message":
      return MessageSquare;
    default:
      // A kind a newer app wrote.
      return Bell;
  }
}

/** 23.11: no bots yet. Three role cards with one-click Hire, what a bot is, and how it differs from a session. */
export function FirstBot() {
  const store = useBotStore();
  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(store.templates);
  const [error, setError] = useState<string | null>(null);
  const [hiring, setHiring] = useState<string | null>(null);
  // Set while this page is on screen. It goes as soon as the first bot arrives, before the hire's answer is handled.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (templates) return;
    let active = true;
    loadBotTemplates().then((list) => active && setTemplates(list), (cause) => active && setError(errorMessage(cause)));
    return () => {
      active = false;
    };
  }, [templates]);

  const offered = templates
    ? FIRST_ROLES.map((id) => templates.find((template) => template.id === id)).filter((template): template is BotRoleTemplate => !!template)
    : [];

  // One click: the role's own title is its first name (rename any time), then open the new bot's chat directly.
  const hire = (template: BotRoleTemplate) => {
    setHiring(template.id);
    createBot(template.id, template.title).then(
      (created) => {
        if (getBotsPage().page === "team" && getSessionStore().view === "bots") openBot(created.id);
        else if (live.current) setHiring(null);
      },
      (cause) => {
        if (!live.current) return;
        setError(errorMessage(cause));
        setHiring(null);
      },
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="bots-first">
      <BotsHeader title="Bots" note="No bots yet">
        <Button variant="outline" size="sm" className="rounded-full px-3" onClick={() => showHireBot()} data-testid="bots-all-roles">
          <LayoutGrid /> {templates ? `All ${templates.length} roles` : "All roles"}
        </Button>
      </BotsHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8">
          <div>
            <h2 className="text-xl font-semibold text-foreground">Hire your first bot</h2>
            <p className="mt-1.5 max-w-[720px] text-sm leading-[1.6] text-muted-foreground">
              A bot is an agent with a standing job. It keeps a role, a memory, scheduled or event-driven duties, and a list of work — and comes to you only when it needs a decision.
            </p>
          </div>

          {error && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}

          <div className="grid grid-cols-1 gap-4 @3xl/editor-host:grid-cols-3" data-testid="bots-first-roles">
            {!templates && !error && (
              <p className="flex items-center gap-2 text-xs text-faint" role="status"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading the roles…</p>
            )}
            {offered.map((template, index) => (
              <RoleCard key={template.id} template={template} lead={index === 0} hiring={hiring === template.id} disabled={!!hiring} onHire={() => hire(template)} />
            ))}
          </div>

          <ul className="grid grid-cols-1 gap-4 @3xl/editor-host:grid-cols-3" data-testid="bots-first-points">
            <Point icon={Laptop} title={`Runs on ${thisComputer}, with no account`}>
              Uses the Claude Code and Codex logins you already have.
            </Point>
            <Point icon={ShieldOff} title="Safe access, with a brake">
              Each role starts with its recommended access level. Pause stops one bot or all of them at once.
            </Point>
            <Point icon={Bell} title="Asks you when it needs you">
              A question comes to you with its answers. One choice and the bot goes on.
            </Point>
          </ul>

          <section aria-labelledby="bots-difference">
            <h2 id="bots-difference" className="mb-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">What is different about a bot</h2>
            <div className="divide-y divide-hairline rounded-2xl border border-hairline bg-card/65 px-5" data-testid="bots-difference">
              <Difference icon={SquareTerminal} name="A session">Does one task you gave it, then stops. Remembers nothing next time.</Difference>
              <Difference icon={CalendarClock} name="An automation">Runs one prompt on a schedule. Does not follow up or hold a list of work.</Difference>
              <Difference icon={BotIcon} name="A bot" strong>
                Holds a job. Keeps its own work list, remembers what you taught it, starts sessions and runs, and reports to you or to a lead bot.
              </Difference>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function RoleCard({ template, lead, hiring, disabled, onHire }: { template: BotRoleTemplate; lead: boolean; hiring: boolean; disabled: boolean; onHire: () => void }) {
  const restrictedAccess = template.recommendedAccess && template.recommendedAccess !== "full" ? template.recommendedAccess : null;
  return (
    <article className="flex min-w-0 flex-col rounded-2xl border border-hairline bg-card/70 p-5 transition-colors hover:border-hairline-strong hover:bg-card" aria-label={template.title} data-testid="bots-role-card" data-role={template.id}>
      <div className="flex min-w-0 items-start gap-3">
        <BotAvatar roleTemplateId={template.id} size="md" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium text-foreground">{template.title}</h3>
          <p className="truncate text-xs text-faint">
            {restrictedAccess ? accessLabel(restrictedAccess) : `named ${template.title} · rename any time`}
          </p>
        </div>
        {lead && <span className="shrink-0 text-2xs text-accent">start here</span>}
      </div>
      <p className="mt-3 text-xs leading-[1.55] text-muted-foreground">{template.description}</p>
      {template.duties.length > 0 && (
        <>
          <p className="mt-3 text-2xs font-medium uppercase tracking-[.08em] text-faint">Comes with</p>
          <ul className="mt-1.5 flex flex-col gap-1.5">
            {template.duties.slice(0, 3).map((duty) => {
              const Icon = wakeIcon(duty.wake);
              return (
                <li key={duty.id} className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <Icon className="size-3.5 shrink-0 text-faint" />
                  <span className="truncate">{duty.title}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <div className="mt-auto pt-4">
        <Button variant={lead ? "accent" : "outline"} size="sm" className="w-full rounded-full" disabled={disabled} onClick={onHire} data-testid="bots-role-hire">
          {hiring ? <ProcessingMark size="icon" tone="current" decorative /> : <Plus />} Hire {template.title}
        </Button>
      </div>
    </article>
  );
}

function Point({ icon: Icon, title, children }: { icon: ComponentType<{ className?: string }>; title: string; children: string }) {
  return (
    <li className="flex min-w-0 gap-2.5">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-xs leading-[1.5] text-faint">{children}</p>
      </div>
    </li>
  );
}

function Difference({ icon: Icon, name, strong = false, children }: { icon: ComponentType<{ className?: string }>; name: string; strong?: boolean; children: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 py-2.5 @2xl/editor-host:flex-row @2xl/editor-host:items-center @2xl/editor-host:gap-4">
      <span className={strongClass(strong, "flex w-36 shrink-0 items-center gap-2 text-xs")}>
        <Icon className={strong ? "size-3.5 text-accent" : "size-3.5 text-faint"} />
        {name}
      </span>
      <span className={strongClass(strong, "min-w-0 text-xs")}>{children}</span>
    </div>
  );
}

function strongClass(strong: boolean, base: string) {
  return `${base} ${strong ? "text-foreground" : "text-muted-foreground"}`;
}
