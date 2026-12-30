import { useRef, useState, type ReactElement, type Ref } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { conversationTime } from "@/lib/messageActivity";
import { modelLabel } from "@/lib/models";
import { ago } from "@/lib/time";
import type { CloudSessionRow } from "@/lib/cloudSessions";
import type { SessionEntry } from "@/types/session";
import { besideSidebar } from "./RunRows";

/** One line of a session's hover card. */
export interface SessionCardFact {
  key: "project" | "runs" | "branch" | "agent" | "status";
  label: string;
  value: string;
}

/**
 * What a session's hover card says, from the data the session has: its project, its branch, its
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
  if (workspace) facts.push({ key: "runs", label: "Runs on", value: `Cloud VM ${workspace}` });
  const branch = row.branch ?? row.rowStatus?.branch ?? null;
  if (branch) facts.push({ key: "branch", label: "Branch", value: branch });
  const tab = row.tabs.find((entry) => entry.tabId === frontTabId) ?? row.tabs[0];
  if (tab?.harness) facts.push({ key: "agent", label: "Agent", value: harnesses.find((harness) => harness.id === tab.harness)?.name ?? tab.harness });
  const state = stateFact(status, unread, conversationTime(row), now);
  if (state) facts.push(state);
  return facts;
}

/** The card's content: the full title, wrapped, and how it stands; then a line per fact, and any notes. */
export function SessionCardBody({ title, facts, notes = [] }: { title: string; facts: SessionCardFact[]; notes?: string[] }) {
  const status = facts.find((fact) => fact.key === "status");
  const rest = facts.filter((fact) => fact !== status);
  return (
    <div className="flex flex-col gap-2.5 p-3">
      <div>
        <span className="block min-w-0 break-words text-sm font-medium">{title}</span>
        {status && <span data-card-fact="status" className="mt-0.5 block text-muted-foreground">{status.value}</span>}
      </div>
      {rest.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          {rest.map((fact) => (
            <div key={fact.key} data-card-fact={fact.key} className="contents">
              <dt className="text-faint">{fact.label}</dt>
              <dd className="min-w-0 truncate text-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {notes.map((note, index) => <p key={index} className="break-words text-muted-foreground">{note}</p>)}
    </div>
  );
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
