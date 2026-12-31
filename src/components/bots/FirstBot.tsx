import { thisComputer } from "@/lib/platform";
import { useEffect, useRef, useState, type ComponentType } from "react";
import { Bell, Bot as BotIcon, CalendarClock, CircleDot, GitPullRequest, MessageSquare, Plus } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Facts, Notice, Page, PageHeader, Row, Rows, Section } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { getBotsPage, openNewBotModal } from "@/lib/botsPage";
import { getSessionStore, openBot } from "@/lib/sessions";
import type { BotDutyWake, BotRoleTemplate } from "@/types/bots";
import { BotAvatar } from "./BotAvatar";
import { accessLabel } from "./botLabels";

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

/** 23.11: no bots yet. What a bot is, three roles to start with in one press, and how a bot differs from a session. */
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
    <Page width="list" data-testid="bots-first">
      <div data-testid="bots-header">
        <PageHeader
          title="Hire your first bot"
          lead="A bot is an agent with a standing job. It keeps a role, a memory and a list of work, wakes on a schedule or an event, and comes to you only when it needs a decision."
          actions={<Button variant="accent" onClick={() => openNewBotModal()} data-testid="bots-all-roles"><Plus /> New bot</Button>}
        />
      </div>
      {error && <Notice tone="failed">{error}</Notice>}
      <Section title="Start with one of these" note="Hired in one press, under its role's name. You can change everything later." data-testid="bots-first-roles">
        {!templates && !error && (
          <p className="flex items-center gap-2 text-support text-faint" role="status"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading the roles…</p>
        )}
        <Rows label="Roles to start with">
          {offered.map((template) => {
            const restricted = template.recommendedAccess && template.recommendedAccess !== "full" ? accessLabel(template.recommendedAccess) : null;
            return (
              <Row
                key={template.id}
                data-testid="bots-role-card"
                data-role={template.id}
                lead={<BotAvatar roleTemplateId={template.id} size="md" />}
                title={template.title}
                note={<span title={template.description}>{template.description}</span>}
                meta={restricted}
                keepActions
                actions={
                  <Button variant="secondary" size="sm" busy={hiring === template.id} disabled={!!hiring && hiring !== template.id} onClick={() => hire(template)} aria-label={`Hire ${template.title}`} data-testid="bots-role-hire">Hire</Button>
                }
              />
            );
          })}
        </Rows>
      </Section>
      <Section fold title="How a bot differs from a session" data-testid="bots-difference">
        <Facts
          facts={[
            { label: "A session", value: "Does one task you gave it, then stops. It remembers nothing next time." },
            { label: "An automation", value: "Runs one prompt on a schedule. It does not follow up or hold a list of work." },
            { label: "A bot", value: "Holds a job. It keeps its own work list, remembers what you taught it, starts sessions and runs, and reports to you or to a lead bot." },
          ]}
        />
      </Section>
      <p className="text-support text-muted-foreground" data-testid="bots-first-points">
        A bot runs on {thisComputer} with the agent logins you already have. Pause stops one bot, or all of them at once.
      </p>
    </Page>
  );
}
