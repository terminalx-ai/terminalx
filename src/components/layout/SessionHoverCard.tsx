import { useRef, useState, type ReactElement, type Ref } from "react";
import { Clock, Folder, GitBranch, Laptop, Sparkles } from "@/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { conversationTime } from "@/lib/messageActivity";
import { modelLabel } from "@/lib/models";
import { ThisComputer } from "@/lib/platform";
import { ago } from "@/lib/time";
import { isLocalKey } from "@/types/target";
import type { CloudSessionRow } from "@/lib/cloudSessions";
import type { SessionEntry } from "@/types/session";
import { besideSidebar } from "./RunRows";

/** One line of a session's hover card. */
export interface SessionCardFact {
  key: "project" | "runs" | "branch" | "agent" | "status";
  label: string;
  value: string;
}

const FACT_ICONS: Record<SessionCardFact["key"], typeof Folder> = {
  project: Folder,
  runs: Laptop,
  branch: GitBranch,
  agent: Sparkles,
  status: Clock,
};

/**
 * What a session's hover card says, from the data the session has: its project, where it runs, its branch, its
 * agent and model, and its status with its last activity. A line whose data is missing is left out, never guessed.
 */
export function sessionCardFacts(
  session: SessionEntry,
  { link, harnesses, status, unread, now = Date.now() }: {
    /** The project and branch the row is linked to, as the sidebar resolves them. */
    link: { name: string; branch: string | null } | null;
    harnesses: readonly { id: string; name: string }[];
    /** The row's status label (Working, Needs approval, …). */
    status: string;
    unread: boolean;
    now?: number;
  },
): SessionCardFact[] {
  const facts: SessionCardFact[] = [];
  if (link?.name) facts.push({ key: "project", label: "Project", value: link.name });
  // Only a session of this computer is known to run here; elsewhere the row does not say where.
  if (isLocalKey(session.id)) facts.push({ key: "runs", label: "Runs on", value: ThisComputer });
  const branch = link?.branch ?? session.branch ?? null;
  if (branch) facts.push({ key: "branch", label: "Branch", value: branch });
  const tab = session.tabs.find((entry) => entry.id === session.activeTab) ?? session.tabs[0];
  if (tab?.harness) {
    const agent = harnesses.find((harness) => harness.id === tab.harness)?.name ?? tab.harness;
    facts.push({ key: "agent", label: "Agent", value: tab.model ? `${agent} · ${modelLabel(tab.harness, tab.model)}` : agent });
  }
  const state = stateFact(status, unread, conversationTime(session), now);
  if (state) facts.push(state);
  return facts;
}

/** The status line: the row's label, unread, and how long ago its conversation last moved. */
function stateFact(status: string, unread: boolean, at: string, now: number): SessionCardFact | null {
  const when = at && Number.isFinite(Date.parse(at)) ? ago(Date.parse(at), now) : "";
  const state = [status, unread ? "Unread" : "", when].filter(Boolean).join(" · ");
  return state ? { key: "status", label: "Status", value: state } : null;
}

/**
 * A cloud session row's card lines, from what the row itself knows: the cloud workspace it runs in, its branch, the
 * agent in front (a cloud tab carries no model), and its status with its last activity. It has no local project
 * link, so it has no Project line; any other missing line is left out, never guessed.
 */
export function cloudSessionCardFacts(
  row: CloudSessionRow,
  { workspace, harnesses, frontTabId, status, unread, now = Date.now() }: {
    /** The name of the cloud workspace the session runs in. */
    workspace: string;
    harnesses: readonly { id: string; name: string }[];
    /** The agent tab in front of the row, when known. */
    frontTabId: string | null;
    status: string;
    unread: boolean;
    now?: number;
  },
): SessionCardFact[] {
  const facts: SessionCardFact[] = [];
  if (workspace) facts.push({ key: "runs", label: "Runs on", value: `Cloud workspace ${workspace}` });
  const branch = row.branch ?? row.rowStatus?.branch ?? null;
  if (branch) facts.push({ key: "branch", label: "Branch", value: branch });
  const tab = row.tabs.find((entry) => entry.tabId === frontTabId) ?? row.tabs[0];
  if (tab?.harness) facts.push({ key: "agent", label: "Agent", value: harnesses.find((harness) => harness.id === tab.harness)?.name ?? tab.harness });
  const state = stateFact(status, unread, conversationTime(row), now);
  if (state) facts.push(state);
  return facts;
}

/** The card's content: the full title, wrapped; a line per fact; any notes; how to act on the row. */
export function SessionCardBody({ title, facts, notes = [] }: { title: string; facts: SessionCardFact[]; notes?: string[] }) {
  return <>
    <div className="border-b border-hairline px-3 pt-2.5 pb-2">
      <span className="block min-w-0 break-words font-medium">{title}</span>
    </div>
    {(facts.length > 0 || notes.length > 0) && (
      <ul className="flex flex-col gap-1.5 px-3 py-2">
        {facts.map((fact) => {
          const Icon = FACT_ICONS[fact.key];
          return (
            <li key={fact.key} data-card-fact={fact.key} className="flex min-w-0 items-center gap-2 text-muted-foreground">
              <Icon aria-hidden className="size-3.5 shrink-0 text-faint" />
              <span className="shrink-0">{fact.label}</span>
              <span className="ml-auto min-w-0 truncate text-right text-foreground">{fact.value}</span>
            </li>
          );
        })}
        {notes.map((note) => <li key={note} className="break-words text-muted-foreground">{note}</li>)}
      </ul>
    )}
    <div className="flex h-8 items-center border-t border-hairline px-3 text-xs text-faint">Click to open · ⋮ for more actions</div>
  </>;
}

/** Rendered only while the card is open, so a row's render never reads its facts. */
function OpenCardBody({ title, facts, notes }: { title: string; facts: () => SessionCardFact[]; notes?: string[] }) {
  return <SessionCardBody title={title} facts={facts()} notes={notes} />;
}

/**
 * Hovering a session row: a card beside the sidebar with what the one-line row leaves out. Built as the folded
 * lead's card is: it opens after a short delay, sits outside the sidebar level with the row, and is opaque.
 * `facts` is read only when the card opens.
 */
export function SessionHoverCard({ title, facts, notes, children }: { title: string; facts: () => SessionCardFact[]; notes?: string[]; children: ReactElement }) {
  const trigger = useRef<HTMLElement>(null);
  const [offset, setOffset] = useState(() => besideSidebar(null));
  return (
    // It has nothing to press, so it goes once the pointer leaves the row. Held open for a pointer on its way to it, it
    // would stay over the row's own buttons, which lie on that way, and keep their tips from showing.
    <Tooltip delayDuration={450} disableHoverableContent onOpenChange={(open) => { if (open) setOffset(besideSidebar(trigger.current)); }}>
      <TooltipTrigger asChild ref={trigger as Ref<HTMLButtonElement>}>{children}</TooltipTrigger>
      <TooltipContent side="right" align="start" sideOffset={offset.side} alignOffset={offset.align} className="block w-[280px] p-0 text-xs" data-testid="session-hover">
        <OpenCardBody title={title} facts={facts} notes={notes} />
      </TooltipContent>
    </Tooltip>
  );
}
