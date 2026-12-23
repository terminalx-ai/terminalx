import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type Dispatch, type FormEvent, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { Building2, ExternalLink, FileText, History, Lock, Plus, RotateCw, Undo2, UserRound, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationName";
import { errorMessage, fs } from "@/lib/api";
import { updateBot } from "@/lib/bots";
import { botMemoryApi, byLabel, changeHeadline, changeSource, keepRoleDraft, placeLabel, placeName, placeNote, roleDraft, useBotRoleMemory } from "@/lib/botMemory";
import { cn } from "@/lib/cn";
import { restartRequired } from "@/lib/machines";
import { recentTime } from "@/lib/time";
import type { Bot } from "@/types/bots";
import type { BotChange, BotDiffLine, BotMemoryPlace, BotRoleMemory as RoleMemory, BotRoleVersion } from "@/types/botMemory";

/** The account's organisations by id, for naming the places a bot keeps notes in. */
function useOrgNames(): ReadonlyMap<string, string> {
  const { status } = useAccount();
  const organizations = status.state === "signed-in" ? status.organizations : undefined;
  return useMemo(() => new Map((organizations ?? []).map((org) => [org.id, organizationName(org)])), [organizations]);
}
import { BotAvatar } from "./BotAvatar";
import { reportsToLabel } from "./botLabels";

/**
 * Role and memory (PRO-470, design 23.06): who a bot is and what it has learned, every change to either kept in a log
 * outside the bot's reach, each with Undo. `bots` is the whole team, for "reports to", "leads" and who made a change.
 */
export function BotRoleMemory({ bot, bots, unreadable = 0 }: { bot: Bot; bots: Bot[]; unreadable?: number }) {
  const { view, error, loading, reload } = useBotRoleMemory(bot);
  const orgNames = useOrgNames();
  if (!view) {
    return (
      <div className="px-6 py-6" data-testid="bot-role-memory">
        {error ? <LoadError error={error} onRetry={() => void reload()} /> : (
          <p role="status" className="flex items-center gap-2 text-xs text-faint"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading {bot.name}'s role and memory…</p>
        )}
      </div>
    );
  }
  return (
    <RestartOffer>
    <div className="grid min-w-0 gap-x-8 gap-y-6 px-6 py-5 @5xl/editor-host:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]" data-testid="bot-role-memory" aria-busy={loading}>
      {error && <div className="@5xl/editor-host:col-span-2"><LoadError error={error} onRetry={() => void reload()} /></div>}
      {view.secrets.length > 0 && (
        <div className="@5xl/editor-host:col-span-2">
          <Problem testId="bot-memory-secrets">
            {view.secrets.length === 1 ? "This file looks" : "These files look"} like {view.secrets.length === 1 ? "it holds" : "they hold"} a secret (a key, a token or a password):{" "}
            <span className="break-all font-mono text-xs">{view.secrets.join(", ")}</span>. Memory never keeps secrets: take it out of the file, or forget the note, which also takes it out of the history.
          </Problem>
        </div>
      )}
      <RoleSection bot={bot} bots={bots} unreadable={unreadable} view={view} />
      <div className="flex min-w-0 flex-col gap-6">
        <MemorySection bot={bot} view={view} orgNames={orgNames} />
        <ChangesSection bot={bot} bots={bots} view={view} />
      </div>
    </div>
    </RestartOffer>
  );
}

function LoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <span className="min-w-0 flex-1">Couldn't read the role and memory: {error}</span>
      <Button variant="outline" size="sm" onClick={onRetry}><RotateCw /> Retry</Button>
    </div>
  );
}

/**
 * The one Restart runtime offer of the page: when the runtime running cannot verify this window (the owner's writes
 * need its proof), every write that failed for it waits on the same offer, shown where the latest of them failed.
 * Restarting tries each again, once a fresh runtime is attached; a write that succeeds meanwhile stops waiting.
 */
interface Waiting {
  error: string;
  /** The write whose section shows the offer. */
  shownBy: string;
  retries: Map<string, () => void>;
}

const RestartContext = createContext<[Waiting | null, Dispatch<SetStateAction<Waiting | null>>] | null>(null);

function RestartOffer({ children }: { children: ReactNode }) {
  const waiting = useState<Waiting | null>(null);
  return <RestartContext.Provider value={waiting}>{children}</RestartContext.Provider>;
}

function stopWaiting(waiting: Waiting | null, id: string): Waiting | null {
  if (!waiting?.retries.has(id)) return waiting;
  const retries = new Map(waiting.retries);
  retries.delete(id);
  const next = retries.keys().next();
  if (next.done) return null;
  return { ...waiting, retries, shownBy: waiting.shownBy === id ? next.value : waiting.shownBy };
}

/**
 * A write's failure, said as the rest of the Bots screens say it (`MachineHostError`), with the page's one Restart
 * runtime offer (`RestartOffer`). `again` is how the write is tried again after a restart: the section's own action,
 * which reads what is on screen then (the draft as it is now, not as it was at the first click) and shows it busy.
 * An unsaved role draft is kept meanwhile (`keepRoleDraft`).
 */
function useWrite() {
  const id = useId();
  const [failure, setFailure] = useState<string | null>(null);
  const local = useState<Waiting | null>(null);
  const [waiting, setWaiting] = useContext(RestartContext) ?? local;
  // A section that goes (a closed history panel, the page left) drops its retry: nobody waits for it any more, and
  // a Restore no one sees must not run over a role saved meanwhile. The offer moves to a section still shown.
  useEffect(() => () => setWaiting((now) => stopWaiting(now, id)), [id, setWaiting]);
  const run = (action: () => Promise<unknown>, after?: () => void, again?: () => void): Promise<void> => {
    const attempt = (): Promise<void> => action().then(
      () => {
        setFailure(null);
        setWaiting((now) => stopWaiting(now, id));
        after?.();
      },
      (cause) => {
        const error = errorMessage(cause);
        if (!restartRequired(error)) return setFailure(error);
        setFailure(null);
        setWaiting((now) => ({ error, shownBy: id, retries: new Map(now?.retries).set(id, again ?? (() => void attempt())) }));
      },
    );
    return attempt();
  };
  const fail = (cause: unknown) => setFailure(errorMessage(cause));
  const alert = (className?: string) => {
    // A failure of this section's own is said beside the page's offer, never in place of it.
    const own = failure && <MachineHostError error={failure} className={className} onRestarted={() => setFailure(null)} />;
    if (waiting?.shownBy !== id) return own || null;
    return (
      <>
      {own}
      <MachineHostError error={waiting.error} className={className}
        onRestarted={() => {
          const retries = [...waiting.retries.values()];
          setWaiting(null);
          for (const retry of retries) retry();
        }}
        onFailed={(message) => {
          setWaiting(null);
          setFailure(message);
        }} />
      </>
    );
  };
  return { run, fail, alert };
}

/** The latest render's `action`, for a retry made later to act on what is on screen then. */
function useLatest<T extends (...args: never[]) => unknown>(action: T): T {
  const latest = useRef(action);
  latest.current = action;
  return useRef(((...args: Parameters<T>) => latest.current(...args)) as T).current;
}

function SectionTitle({ id, title, note, children }: { id: string; title: string; note?: string; children?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h2 id={id} className="text-sm font-semibold text-foreground">{title}</h2>
      {note && <p className="text-xs text-faint">{note}</p>}
      {children && <div className="ml-auto flex items-center gap-2">{children}</div>}
    </div>
  );
}

function Problem({ children, testId }: { children: ReactNode; testId?: string }) {
  return <p className="rounded-md bg-warning/10 px-3 py-2 text-xs text-warning" data-testid={testId}>{children}</p>;
}

const fieldClass = "h-8 w-full min-w-0 rounded-md border border-hairline bg-background px-2.5 text-xs outline-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";

function kb(bytes: number) {
  return `${Math.ceil(bytes / 1024)} KB`;
}

/** A change's time: the clock today, the weekday this week, the date before. */
export function changeTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (now.getTime() - at.getTime() < 6 * 24 * 3600 * 1000) return at.toLocaleDateString(undefined, { weekday: "short" });
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function versionAge(iso: string) {
  const recent = recentTime(iso);
  return recent === "now" ? "just now" : recent ? `${recent} ago` : changeTime(iso);
}

// ---------------------------------------------------------------- role

function RoleSection({ bot, bots, unreadable, view }: { bot: Bot; bots: Bot[]; unreadable: number; view: RoleMemory }) {
  const role = view.role;
  const leads = bots.filter((other) => other.reportsTo === bot.id);
  const [panel, setPanel] = useState<"none" | "history" | "template">("none");
  const latest = role.versions[0];
  return (
    <section aria-labelledby="bot-role-heading" className="min-w-0">
      <div className="mb-3">
        <h2 id="bot-role-heading" className="text-sm font-semibold text-foreground">Role</h2>
        <p className="mt-0.5 text-xs text-faint">
          Who {bot.name} is and what it answers for. {bot.name} reads this at the start of every conversation and cannot change it without you seeing it.
        </p>
      </div>
      <dl className="mb-4 grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-xs">
        <dt className="text-muted-foreground">Job title</dt>
        <dd className="min-w-0"><JobTitle bot={bot} /></dd>
        <dt className="text-muted-foreground">Reports to</dt>
        <dd className="min-w-0"><ReportsTo bot={bot} bots={bots} unreadable={unreadable} /></dd>
        <dt className="text-muted-foreground">Leads</dt>
        <dd className="flex min-w-0 items-center gap-2" data-testid="bot-leads">
          {leads.length === 0 ? <span className="text-faint">No one reports to {bot.name}</span> : (
            <>
              <span className="flex -space-x-1">{leads.map((lead) => <BotAvatar key={lead.id} roleTemplateId={lead.roleTemplateId} size="xs" />)}</span>
              <span className="truncate text-muted-foreground">{leads.map((lead) => lead.name).join(", ")}</span>
            </>
          )}
        </dd>
      </dl>
      <RoleEditor bot={bot} view={view} />
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-faint" data-testid="bot-role-footer">
        <span className="inline-flex items-center gap-1.5">
          <History className="size-3.5" />
          {latest && latest.kind !== "template" ? `Changed ${versionAge(latest.at)} by ${byLabel(latest.by, bots)}` : "Unchanged since it was hired"}
        </span>
        <button type="button" className="text-accent hover:underline" aria-expanded={panel === "history"} onClick={() => setPanel(panel === "history" ? "none" : "history")} data-testid="bot-role-history-toggle">History</button>
        {role.templateTitle && (
          <span>
            Built from the {role.templateTitle} role ·{" "}
            <button type="button" className="text-accent hover:underline" aria-expanded={panel === "template"} onClick={() => setPanel(panel === "template" ? "none" : "template")} data-testid="bot-role-template-toggle">see what changed</button>
          </span>
        )}
      </div>
      {panel === "history" && <RoleHistory bot={bot} bots={bots} versions={role.versions} current={role.hash} />}
      {panel === "template" && <TemplateDiff bot={bot} current={role.hash} />}
    </section>
  );
}

function JobTitle({ bot }: { bot: Bot }) {
  const [draft, setDraft] = useState(bot.roleTitle);
  const write = useWrite();
  useEffect(() => setDraft(bot.roleTitle), [bot.roleTitle]);
  const save = () => {
    const title = draft.trim();
    if (!title || title === bot.roleTitle) {
      setDraft(bot.roleTitle);
      return;
    }
    void write.run(() => updateBot(bot.id, { roleTitle: title }));
  };
  return (
    <>
      <input aria-label="Job title" className={fieldClass} value={draft} spellCheck={false} maxLength={80} onChange={(event) => setDraft(event.target.value)} onBlur={save} onKeyDown={(event) => event.key === "Enter" && (event.target as HTMLInputElement).blur()} data-testid="bot-job-title" />
      {write.alert("mt-1 text-xs")}
    </>
  );
}

function ReportsTo({ bot, bots, unreadable }: { bot: Bot; bots: Bot[]; unreadable: number }) {
  const write = useWrite();
  const others = bots.filter((other) => other.id !== bot.id);
  // A lead that is not in the list (removed, or unreadable by this version) is kept and named plainly.
  const known = bot.reportsTo === "owner" || others.some((other) => other.id === bot.reportsTo);
  const options = [
    { value: "owner", label: "You" },
    ...others.map((other) => ({ value: other.id, label: `${other.name} · ${other.roleTitle}` })),
    ...(!known ? [{ value: bot.reportsTo, label: reportsToLabel(bot.reportsTo, bots, unreadable) }] : []),
  ];
  return (
    <>
      <OnyxSelect
        aria-label="Reports to"
        value={bot.reportsTo}
        onValueChange={(reportsTo) => { void write.run(() => updateBot(bot.id, { reportsTo })); }}
        options={options}
        className="h-8 rounded-md px-2.5 text-xs"
        data-testid="bot-reports-to"
      />
      {write.alert("mt-1 text-xs")}
    </>
  );
}

function RoleEditor({ bot, view }: { bot: Bot; view: RoleMemory }) {
  const role = view.role;
  // An edit left unsaved (the screen closed, or the bot missing from the list for a moment) comes back.
  const kept = roleDraft(bot.id);
  const [draft, setDraftText] = useState(kept?.text ?? role.text);
  const [base, setBase] = useState(kept ? { text: kept.base, hash: kept.baseHash } : { text: role.text, hash: role.hash });
  const [saving, setSaving] = useState(false);
  const write = useWrite();
  const dirty = draft !== base.text;
  const setDraft = (text: string, from = base) => {
    setDraftText(text);
    keepRoleDraft(bot.id, { text, base: from.text, baseHash: from.hash });
  };
  // The file changed (saved here, undone, or edited outside the app): follow it unless there is unsaved work.
  const outsideChange = role.hash !== base.hash;
  useEffect(() => {
    if (!outsideChange) return;
    if (!dirty || role.text === base.text) {
      setBase({ text: role.text, hash: role.hash });
      if (!dirty) setDraftText(role.text);
    }
  }, [role.hash, role.text, outsideChange, dirty, base.text]);
  const conflict = outsideChange && dirty && role.text !== base.text;
  const now = { text: role.text, hash: role.hash };

  // Tried again after a restart as it is then: the draft as edited meanwhile, shown saving.
  const save = useLatest(() => {
    setSaving(true);
    // The save names the role it started from: one changed since is not written over. The draft is kept until it is saved.
    const [text, from] = [draft, base.hash];
    void write.run(() => botMemoryApi.writeRole(bot.id, text, from), () => {
      keepRoleDraft(bot.id, null);
      setBase({ text, hash: from });
    }, save).finally(() => setSaving(false));
  });
  const state = saving ? "Saving…" : dirty ? "Unsaved changes" : "Saved";
  return (
    <div className="min-w-0" data-testid="bot-role-editor">
      <div className="mb-1.5 flex min-w-0 items-center gap-2 text-xs">
        <span className="shrink-0 font-medium text-foreground">Standing instructions</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-faint" title={role.path}>{role.path}</span>
        <Button variant="ghost" size="sm" onClick={() => fs.openPath(role.path).catch(write.fail)} data-testid="bot-role-open">
          <ExternalLink /> Open in editor
        </Button>
      </div>
      {role.problem && <Problem>ROLE.md: {role.problem}</Problem>}
      {role.cut > 0 && <Problem testId="bot-role-over-limit">ROLE.md is {kb(role.bytes)}. A conversation reads only its first {kb(role.limit)}, so the last {kb(role.cut)} is cut. Shorten it to {kb(role.limit)} to save it; the rest can go in a topic file under memory/.</Problem>}
      {!role.editable && !role.problem && <Problem testId="bot-role-read-only">ROLE.md is {kb(role.bytes)}, more than the {kb(role.shownLimit)} shown here, so it is shown in part, read-only. Shorten it in your editor; the rest can go in a topic file under memory/.</Problem>}
      {conflict && (
        <Problem testId="bot-role-conflict">
          ROLE.md changed while you were editing.{" "}
          <button type="button" className="underline" onClick={() => { setBase(now); setDraft(role.text, now); }} data-testid="bot-role-load-new">Load the new text</button>{" "}
          or <button type="button" className="underline" onClick={() => { setBase(now); setDraft(draft, now); }} data-testid="bot-role-keep-mine">keep yours</button> and save it over the new one.
        </Problem>
      )}
      <textarea
        aria-label="Standing instructions"
        value={draft}
        spellCheck={false}
        readOnly={!role.editable}
        onChange={(event) => setDraft(event.target.value)}
        className="mt-1 block h-[360px] w-full min-w-0 resize-y rounded-lg border border-hairline bg-background px-3 py-2.5 font-mono text-xs leading-relaxed outline-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
        data-testid="bot-role-text"
      />
      <div className="mt-2 flex items-center gap-2">
        <span role="status" className={cn("text-xs", dirty ? "text-warning" : "text-faint")} data-testid="bot-role-state">{state}</span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(base.text)} data-testid="bot-role-discard">Discard</Button>
          <Button variant="accent" size="sm" disabled={!dirty || saving || !role.editable || conflict} onClick={save} data-testid="bot-role-save">
            {saving && <ProcessingMark size="icon" tone="current" decorative />} Save
          </Button>
        </div>
      </div>
      {write.alert("mt-2 text-xs")}
    </div>
  );
}

function versionLabel(version: BotRoleVersion): string {
  switch (version.kind) {
    case "template":
      return "The role it was built from";
    case "role":
      return "Edited";
    case "restored":
      return "An earlier version put back";
    case "outside":
      return "Edited outside the app";
    case "undo":
      return "A change undone";
    default:
      return version.kind;
  }
}

function RoleHistory({ bot, bots, versions, current }: { bot: Bot; bots: Bot[]; versions: BotRoleVersion[]; current: string }) {
  const [open, setOpen] = useState<string | null>(null);
  // Texts are not in the view: each is read when it is shown.
  const [texts, setTexts] = useState<Record<string, string | null>>({});
  const write = useWrite();
  const restore = (version: BotRoleVersion): Promise<void> => write.run(() => botMemoryApi.restoreRole(bot.id, version.change), undefined, () => void restore(version));
  const toggle = (key: string, hash: string | null) => {
    if (open === key) return setOpen(null);
    setOpen(key);
    if (hash && !(hash in texts)) botMemoryApi.text(bot.id, hash).then((text) => setTexts((known) => ({ ...known, [hash]: text })), write.fail);
  };
  const firstCurrent = versions.findIndex((version) => version.hash === current);
  return (
    <div className="mt-3 rounded-lg border border-hairline" data-testid="bot-role-history">
      {write.alert("px-3 pt-2 text-xs")}
      <ul className="divide-y divide-hairline">
        {versions.map((version, index) => {
          const key = version.change ?? "template";
          const isCurrent = index === firstCurrent;
          const text = version.hash === null ? "(no file)" : version.hash in texts ? (texts[version.hash] ?? "(This version is no longer kept.)") : "Reading…";
          return (
            <li key={key} className="px-3 py-2 text-xs" data-testid="bot-role-version">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">
                  <span className="text-foreground">{versionLabel(version)}</span>
                  <span className="text-faint"> · {changeTime(version.at)} · {version.kind === "template" ? "at hire" : byLabel(version.by, bots)}</span>
                </span>
                {isCurrent && <span className="text-xs text-faint">Current</span>}
                <Button variant="ghost" size="xs" aria-expanded={open === key} onClick={() => toggle(key, version.hash)} data-testid="bot-role-version-show">{open === key ? "Hide" : "Show"}</Button>
                {!isCurrent && version.hash !== null && <Button variant="outline" size="xs" onClick={() => void restore(version)} data-testid="bot-role-restore">Restore</Button>}
              </div>
              {open === key && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-well px-3 py-2 font-mono text-xs text-muted-foreground" data-testid="bot-role-version-text">{text}</pre>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The role's changes from the template it was built from, read when opened and again when the role changes. */
function TemplateDiff({ bot, current }: { bot: Bot; current: string }) {
  const [lines, setLines] = useState<BotDiffLine[] | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    botMemoryApi.roleDiff(bot.id).then((next) => !gone && (setLines(next), setError(null)), (cause) => !gone && setError(errorMessage(cause)));
    return () => {
      gone = true;
    };
  }, [bot.id, current]);
  if (error) return <p role="alert" className="mt-3 text-xs text-destructive">Couldn't compare with the template: {error}</p>;
  if (lines === undefined) return <p role="status" className="mt-3 text-xs text-faint">Comparing with the role it was built from…</p>;
  if (!lines) return <p className="mt-3 text-xs text-faint">The role is too long to compare line by line.</p>;
  const changed = lines.filter((line) => line.kind !== "same").length;
  return (
    <div className="mt-3 rounded-lg border border-hairline" data-testid="bot-role-template-diff">
      <p className="border-b border-hairline px-3 py-1.5 text-xs text-faint">{changed === 0 ? "Unchanged from the role it was built from." : `${changed} line${changed === 1 ? "" : "s"} differ from the role it was built from.`}</p>
      <pre className="max-h-72 overflow-auto py-1.5 font-mono text-xs leading-relaxed">
        {lines.map((line, index) => (
          <div key={index} className={cn("px-3 whitespace-pre-wrap", line.kind === "added" && "bg-success/10 text-success", line.kind === "removed" && "bg-destructive/10 text-destructive", line.kind === "same" && "text-faint")}>
            {line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : "  "}{line.text}
          </div>
        ))}
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------- memory

function PlaceIcon({ place, className }: { place: string; className?: string }) {
  if (place === "bot") return <UserRound className={className} />;
  if (place === "personal") return <Lock className={className} />;
  return <Building2 className={className} />;
}

function MemorySection({ bot, view, orgNames }: { bot: Bot; view: RoleMemory; orgNames: ReadonlyMap<string, string> }) {
  const workingName = (key: string) => placeName(key, orgNames);
  const radios = useRef<(HTMLButtonElement | null)[]>([]);
  const memory = view.memory;
  const [selected, setSelected] = useState(memory.workingPlace);
  const place = memory.places.find((value) => value.key === selected) ?? memory.places[0];
  const [switching, setSwitching] = useState(false);
  const write = useWrite();
  const topics = memory.topics.filter((topic) => topic.place === place?.key);
  const notRead = memory.places.reduce((sum, value) => sum + value.notRead, 0);
  const overLimit = memory.places.filter((value) => value.read && value.overLimit);

  const turn = (on: boolean) => {
    setSwitching(true);
    void write.run(() => updateBot(bot.id, { memoryOff: !on }), undefined, () => turn(on)).finally(() => setSwitching(false));
  };

  return (
    <section aria-labelledby="bot-memory-heading" className="min-w-0" data-testid="bot-memory">
      <SectionTitle id="bot-memory-heading" title="Memory" note={`What ${bot.name} has learned`}>
        <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          Memory
          <Switch checked={!memory.off} disabled={switching} onCheckedChange={turn} aria-label={`${bot.name}'s memory`} data-testid="bot-memory-switch" />
        </label>
      </SectionTitle>
      {write.alert("mb-2 text-xs")}
      {memory.off ? (
        <Problem testId="bot-memory-off">Memory is off. Conversations with {bot.name} start with none of its notes, and {bot.name} cannot write any. You can still read and change them here.</Problem>
      ) : (
        <div className="mb-3 text-xs">
          <p className="text-foreground" data-testid="bot-memory-read">
            <span className="font-semibold">{memory.read}</span> of {memory.budget} lines read at the start of each conversation in {workingName(memory.workingPlace)}
          </p>
          <p className="text-faint">Older notes move to the archive, which {bot.name} searches when it needs them.</p>
        </div>
      )}
      {notRead > 0 && <Problem testId="bot-memory-not-read">{notRead} older line{notRead === 1 ? " is" : "s are"} past the {memory.budget}-line budget and not read at the start of a conversation. The next note added moves the oldest to the archive.</Problem>}
      {overLimit.map((value) => (
        <Problem key={value.key} testId="bot-memory-over-limit">{placeLabel(value.key, bot.name, orgNames)}: MEMORY.md is {kb(value.bytes)}, and only its last {kb(memory.readLimit)}, the newest notes, is read.</Problem>
      ))}

      <h3 className="mb-2 mt-4 text-2xs font-medium uppercase tracking-[.08em] text-faint">Where it is kept</h3>
      <div className="grid gap-2" role="radiogroup" aria-label="Where it is kept" onKeyDown={(event: KeyboardEvent) => {
        // The arrow keys move between the places, as in any radio group.
        const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
        if (!step || !place) return;
        event.preventDefault();
        const count = memory.places.length;
        const next = (memory.places.findIndex((value) => value.key === place.key) + step + count) % count;
        setSelected(memory.places[next].key);
        radios.current[next]?.focus();
      }}>
        {memory.places.map((value, index) => (
          <button
            key={value.key}
            ref={(element) => { radios.current[index] = element; }}
            type="button"
            role="radio"
            aria-checked={value.key === place?.key}
            tabIndex={value.key === place?.key ? 0 : -1}
            onClick={() => setSelected(value.key)}
            className={cn("flex min-w-0 items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40", value.key === place?.key ? "border-accent/50 bg-selected" : "border-hairline hover:bg-selected/50")}
            data-testid="bot-memory-place"
            data-place={value.key}
          >
            <PlaceIcon place={value.key} className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs text-foreground">{placeLabel(value.key, bot.name, orgNames)}</span>
              <span className="block truncate text-xs text-faint">{placeNote(value.key, value.read, bot.name)}</span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{value.lines.length} line{value.lines.length === 1 ? "" : "s"}</span>
          </button>
        ))}
      </div>

      {place && <PlaceNotes bot={bot} place={place} />}

      <h3 className="mb-2 mt-4 text-2xs font-medium uppercase tracking-[.08em] text-faint">Topics in {place ? (place.key === "bot" ? bot.name : workingName(place.key)) : ""}</h3>
      {topics.length === 0 ? <p className="text-xs text-faint">No topic files yet. Longer notes go in memory/ beside MEMORY.md.</p> : (
        <ul className="grid gap-1" data-testid="bot-memory-topics">
          {topics.map((topic) => (
            <li key={topic.path}>
              <button type="button" onClick={() => fs.openPath(topic.path).catch(write.fail)} className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-selected/50" title={topic.path}>
                <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">{topic.name}</span>
                <span className="shrink-0 text-faint">{topic.lines} line{topic.lines === 1 ? "" : "s"}{topic.modified ? ` · ${versionAge(topic.modified)}` : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const DATED = /^- (\d{4}-\d{2}-\d{2}) (.*)$/;

/** A line that is a note, dated or not: anything but a heading or a blank line (as `memory::is_note` has it). */
function isNote(line: string): boolean {
  const trimmed = line.trim();
  return trimmed !== "" && !trimmed.startsWith("#");
}

function PlaceNotes({ bot, place }: { bot: Bot; place: BotMemoryPlace }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const write = useWrite();
  const notes = useMemo(() => place.lines.map((line, index) => ({ line, index, dated: DATED.exec(line), note: isNote(line) })), [place.lines]);
  // Tried again after a restart shown busy, and an add with the text in the box then.
  const act = (action: () => Promise<unknown>, after?: () => void, again?: () => void) => {
    setBusy(true);
    void write.run(action, after, again ?? (() => act(action, after))).finally(() => setBusy(false));
  };
  const addNow = useLatest(() => {
    if (!text.trim()) return;
    act(() => botMemoryApi.add(bot.id, place.key, text), () => setText(""), addNow);
  });
  const add = (event: FormEvent) => {
    event.preventDefault();
    addNow();
  };
  return (
    <div className="mt-3 rounded-lg border border-hairline" data-testid="bot-memory-notes">
      <div className="flex min-w-0 items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono text-faint" title={place.path}>{place.path}</span>
        {/* A place's file is made with its first note: there is nothing to open before that. */}
        {place.bytes > 0 && <Button variant="ghost" size="xs" onClick={() => fs.openPath(place.path).catch(write.fail)}><ExternalLink /> Open</Button>}
      </div>
      {place.problem && <div className="px-3 pt-2"><Problem>MEMORY.md: {place.problem}</Problem></div>}
      {/* Notes an earlier version kept in a folder two organisations shared (PRO-512): this place reads none of them. */}
      {place.notice && <div className="px-3 pt-2"><Problem testId="bot-memory-place-notice">{place.notice}</Problem></div>}
      <ul className="max-h-64 overflow-y-auto py-1 scrollbar-thin">
        {notes.length === 0 && <li className="px-3 py-1.5 text-xs text-faint">Nothing kept here yet.</li>}
        {notes.map(({ line, index, dated, note }) => (
          // A conversation reads the newest lines: the older ones past the budget are dimmed.
          <li key={`${index}:${line}`} className={cn("group flex min-w-0 items-start gap-2 px-3 py-0.5 text-xs", place.read && index < place.lines.length - place.readLines && "opacity-60")} data-testid="bot-memory-line">
            {dated ? (
              <>
                <span className="shrink-0 font-mono text-xs text-faint">{dated[1]}</span>
                <span className="min-w-0 flex-1 break-words text-foreground">{dated[2]}</span>
              </>
            ) : (
              <span className={cn("min-w-0 flex-1 break-words", note ? "text-foreground" : "text-muted-foreground")}>{line || " "}</span>
            )}
            {/* Any note can be forgotten, dated or not; a heading or a blank line is not a note. */}
            {note && (
              <WithTooltip label="Forget this note">
                <Button variant="ghost" size="icon-xs" disabled={busy} aria-label={`Forget “${dated ? dated[2] : line.trim().replace(/^[-*] /, "")}”`} className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={() => act(() => botMemoryApi.forget(bot.id, place.key, line, index))} data-testid="bot-memory-forget">
                  <X />
                </Button>
              </WithTooltip>
            )}
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="flex items-center gap-2 border-t border-hairline px-3 py-2">
        <input aria-label="Add a note" placeholder="Add a note, one line" value={text} maxLength={400} spellCheck={false} onChange={(event) => setText(event.target.value)} className={fieldClass} data-testid="bot-memory-add-text" />
        <Button type="submit" variant="outline" size="sm" disabled={busy || !text.trim()} data-testid="bot-memory-add">
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Plus />} Add
        </Button>
      </form>
      {write.alert("px-3 pb-2 text-xs")}
    </div>
  );
}

// ---------------------------------------------------------------- changes

function ChangesSection({ bot, bots, view }: { bot: Bot; bots: Bot[]; view: RoleMemory }) {
  const [busy, setBusy] = useState<string | null>(null);
  const write = useWrite();
  const undo = (change: BotChange) => {
    setBusy(change.id);
    void write.run(() => botMemoryApi.undo(bot.id, change.id), undefined, () => undo(change)).finally(() => setBusy(null));
  };
  return (
    <section aria-labelledby="bot-changes-heading" className="min-w-0" data-testid="bot-changes">
      <h2 id="bot-changes-heading" className="mb-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">Changes kept outside {bot.name}’s reach</h2>
      {write.alert("mb-2 rounded-md bg-destructive/10 px-3 py-2 text-xs")}
      {view.unreadableChanges > 0 && <Problem>{view.unreadableChanges} recorded change{view.unreadableChanges === 1 ? "" : "s"} cannot be read by this version. They are kept.</Problem>}
      {view.changes.length === 0 ? (
        <p className="rounded-lg border border-dashed border-hairline-strong px-4 py-3 text-xs text-faint">No changes yet. Every note {bot.name} learns or forgets, and every change to its role, is listed here with Undo.</p>
      ) : (
        <ul className="divide-y divide-hairline rounded-lg border border-hairline">
          {view.changes.map((change) => (
            <li key={change.id} className="flex min-w-0 items-start gap-3 px-3 py-2 text-xs" data-testid="bot-change" data-kind={change.kind}>
              <span className="w-12 shrink-0 pt-px font-mono text-xs text-faint">{changeTime(change.at)}</span>
              <span className="min-w-0 flex-1">
                <span className={cn("block break-words", change.undoneBy ? "text-faint line-through" : "text-foreground")}>{changeHeadline(change)}</span>
                <span className="block truncate text-xs text-faint">{changeSource(change, bots)}</span>
              </span>
              {change.undoneBy ? (
                <span className="shrink-0 text-xs text-faint">Undone</span>
              ) : change.notUndoable ? (
                change.undoes ? null : <WithTooltip label={change.notUndoable}><span className="shrink-0 text-xs text-faint">Can't undo</span></WithTooltip>
              ) : (
                <Button variant="ghost" size="xs" disabled={busy !== null} onClick={() => undo(change)} data-testid="bot-change-undo">
                  {busy === change.id ? <ProcessingMark size="icon" tone="current" decorative /> : <Undo2 />} Undo
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {view.totalChanges > view.changes.length && <p className="mt-1 text-xs text-faint">Showing the newest {view.changes.length} of {view.totalChanges} changes.</p>}
    </section>
  );
}
