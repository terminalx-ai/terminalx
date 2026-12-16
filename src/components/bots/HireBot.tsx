import { ThisComputer } from "@/lib/platform";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { ArrowLeft, Check, Cpu, Laptop, MessageSquare, Search, Shield, Sparkles, Users, Waypoints } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { getBotsPage, showBotsTeam } from "@/lib/botsPage";
import { getSessionStore, openBot, useSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import type { BotAccess, BotRoleTemplate } from "@/types/bots";
import { BotAvatar } from "./BotAvatar";
import { accessLabel, botSlugPreview, roleDuties, wakeLabel, worksInLabel } from "./botLabels";
import { wakeIcon } from "./FirstBot";

/** The role list's groups (23.03). A role this build does not place goes under Other. */
const GROUPS: { label: string; roles: string[] }[] = [
  { label: "Lead", roles: ["cto", "chief-of-staff"] },
  { label: "Build", roles: ["ux-designer", "qa-engineer", "release-manager", "docs-writer"] },
  { label: "Guard", roles: ["security-auditor", "watcher"] },
];

const ACCESS_TIERS: { value: BotAccess; title: string; note: string }[] = [
  { value: "full", title: "Full access", note: "Edits, runs commands, and opens PRs without asking." },
  { value: "askOutward", title: "Asks before acting outside", note: "Works locally; asks before pushing, commenting, or messaging." },
  { value: "readReport", title: "Read & report", note: "Reads code and writes reports; never edits or runs external actions." },
];

const READ_REPORT_ROLES = new Set(["security-auditor", "watcher"]);

function recommendedAccessFor(role: Pick<BotRoleTemplate, "id" | "recommendedAccess">): BotAccess {
  return role.recommendedAccess ?? (READ_REPORT_ROLES.has(role.id) ? "readReport" : "full");
}

export function groupRoles(templates: BotRoleTemplate[]): { label: string; templates: BotRoleTemplate[] }[] {
  const placed = new Set(GROUPS.flatMap((group) => group.roles));
  const groups = GROUPS.map((group) => ({
    label: group.label,
    templates: group.roles
      .map((id) => templates.find((template) => template.id === id))
      .filter((template): template is BotRoleTemplate => !!template),
  }));
  groups.push({ label: "Other", templates: templates.filter((template) => !placed.has(template.id)) });
  return groups.filter((group) => group.templates.length > 0);
}

/**
 * Hire a bot (V2.1 compact Quick Hire flow): grouped role selector with recommended access hints,
 * role capabilities preview (without disabled fake toggles), name + live `@slug` preview,
 * working access tier selector pre-selected to `role.recommendedAccess ?? "full"`,
 * and direct navigation to the newly created bot's chat.
 */
export function HireBot({ initialRoleId }: { initialRoleId: string | null }) {
  const store = useBotStore();
  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(store.templates);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [roleId, setRoleId] = useState<string | null>(initialRoleId);

  useEffect(() => setRoleId(initialRoleId), [initialRoleId]);
  useEffect(() => {
    if (templates) return;
    let live = true;
    loadBotTemplates().then((list) => live && setTemplates(list), (cause) => live && setLoadError(errorMessage(cause)));
    return () => {
      live = false;
    };
  }, [templates]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    const list = templates ?? [];
    return words ? list.filter((template) => `${template.title} ${template.description}`.toLowerCase().includes(words)) : list;
  }, [templates, query]);
  const role = templates?.find((template) => template.id === roleId) ?? templates?.[0] ?? null;

  return (
    <div className="@container/hire-layout flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="bots-hire-page">
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline/70 px-6 py-3" data-testid="bots-header">
        <Button variant="ghost" size="sm" className="-ml-2 shrink-0 rounded-full text-muted-foreground" onClick={() => showBotsTeam(true)} data-testid="bots-hire-back">
          <ArrowLeft /> Bots
        </Button>
        <h1 className="text-base font-semibold tracking-tight text-foreground">New Bot</h1>
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Pick a role, name it, and choose its working access.</p>
        <label className="ml-auto flex h-8 w-60 min-w-0 items-center gap-2 rounded-full border border-hairline bg-well px-3 text-xs focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/20">
          <Search className="size-3.5 shrink-0 text-faint" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search roles" aria-label="Search roles" spellCheck={false} className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
        </label>
      </header>

      {loadError && <p role="alert" className="mx-6 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">Couldn't read the roles: {loadError}</p>}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @2xl/hire-layout:flex-row">
        <nav aria-label="Roles" className="max-h-[35%] w-full shrink-0 overflow-y-auto scrollbar-thin border-b border-hairline px-3 py-3 @2xl/hire-layout:max-h-none @2xl/hire-layout:w-[260px] @2xl/hire-layout:border-r @2xl/hire-layout:border-b-0" data-testid="bots-hire-roles">
          {!templates && !loadError && <p role="status" className="flex items-center gap-2 px-2 text-xs text-faint"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading the roles…</p>}
          {templates && shown.length === 0 && <p className="px-2 text-xs text-faint">No role matches.</p>}
          {groupRoles(shown).map((group) => (
            <div key={group.label} className="mb-3">
              <p className="px-2 pb-1 text-2xs font-medium uppercase tracking-[.08em] text-faint">{group.label}</p>
              <ul className="flex flex-col gap-0.5">
                {group.templates.map((template) => {
                  const picked = role?.id === template.id;
                  const recommended = recommendedAccessFor(template);
                  const restricted = recommended !== "full" ? recommended : null;
                  return (
                    <li key={template.id}>
                      <button
                        type="button"
                        onClick={() => setRoleId(template.id)}
                        aria-current={picked ? "true" : undefined}
                        className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40", picked ? "bg-selected" : "hover:bg-selected/50")}
                        data-testid="bots-hire-role"
                        data-role={template.id}
                      >
                        <BotAvatar roleTemplateId={template.id} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground">{template.title}</span>
                            {restricted && (
                              <span className="shrink-0 rounded-full border border-hairline bg-veil px-1.5 py-px text-2xs text-muted-foreground" data-testid="bots-hire-role-access">
                                {restricted === "readReport" ? "Read & report" : accessLabel(restricted)}
                              </span>
                            )}
                          </span>
                          <span className="block truncate text-xs text-faint">{template.description}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-thin">
          {role && (
            <div className="@container/hire flex min-w-0 flex-col gap-6 px-6 py-5">
              <div className="flex min-w-0 items-start gap-3.5">
                <BotAvatar roleTemplateId={role.id} size="lg" />
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-foreground">{role.title}</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">{role.description}</p>
                </div>
              </div>
              <div className="flex min-w-0 flex-col gap-6 @3xl/hire:flex-row">
                <RoleDetail role={role} />
                {/* Not keyed by the role: a name typed before picking another role is kept. */}
                <HireForm role={role} />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Heading({ children, note }: { children: ReactNode; note?: string }) {
  return (
    <h3 className="mb-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">
      {children}
      {note && <span className="ml-1 font-normal normal-case tracking-normal"> · {note}</span>}
    </h3>
  );
}

function RoleDetail({ role }: { role: BotRoleTemplate }) {
  const duties = roleDuties(role.role);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-5" data-testid="bots-hire-detail">
      <section>
        <Heading>What it does</Heading>
        {duties.length ? (
          <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-[1.55] text-muted-foreground marker:text-faint">
            {duties.map((duty) => <li key={duty}>{duty}</li>)}
          </ul>
        ) : (
          <p className="text-xs leading-[1.55] text-muted-foreground">{role.description}</p>
        )}
      </section>
      {role.duties.length > 0 && (
        <section>
          <Heading note="ready to switch on after hiring">Duties it comes with</Heading>
          <ul className="divide-y divide-hairline border-y border-hairline" data-testid="bots-hire-duties">
            {role.duties.map((duty) => {
              const Icon = wakeIcon(duty.wake);
              return (
                <li key={duty.id} className="flex min-w-0 items-center gap-2.5 py-2" title={duty.description}>
                  <Icon className="size-3.5 shrink-0 text-faint" />
                  <span className="min-w-0 truncate text-xs text-foreground">{duty.title}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-faint">{wakeLabel(duty.wake)}</span>
                  <span className="shrink-0 rounded-full border border-hairline bg-veil px-2 py-0.5 text-2xs text-faint">Starts off</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {role.skills.length > 0 && (
        <section>
          <Heading>Skills</Heading>
          <ul className="flex flex-wrap gap-1.5">
            {role.skills.map((skill) => (
              <li key={skill} className="inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-0.5 text-xs text-muted-foreground">
                <Sparkles className="size-3 text-faint" /> {skill}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <Heading>Where it reports</Heading>
        <ul className="flex flex-wrap gap-1.5">
          <li className="inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-0.5 text-xs text-muted-foreground">
            <MessageSquare className="size-3 text-faint" /> TerminalX · its Home chat
          </li>
        </ul>
      </section>
    </div>
  );
}

/** Compact functional Hire form: Name + live `@slug` preview, Working Access tier selector, and defaults summary. */
function HireForm({ role }: { role: BotRoleTemplate }) {
  const sessions = useSessionStore();
  const recommendedAccess: BotAccess = recommendedAccessFor(role);
  const [name, setName] = useState("");
  const [access, setAccess] = useState<BotAccess>(recommendedAccess);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Set while this form is on screen: a hire that finishes after the person went elsewhere does not take them back.
  const live = useRef(true);
  const trimmed = name.trim();
  const slug = trimmed ? botSlugPreview(trimmed) : botSlugPreview(role.title);

  useEffect(() => {
    live.current = true;
    input.current?.focus();
    return () => {
      live.current = false;
    };
  }, []);

  // Pre-select the role's recommended access level and clear role-specific errors when switching roles.
  useEffect(() => {
    setAccess(recommendedAccessFor(role));
    setError(null);
  }, [role.id, role.recommendedAccess]);

  const agent = sessions.harnesses.find((harness) => harness.id === "claude")?.name ?? "Claude Code";

  const hire = () => {
    if (!trimmed || busy) return;
    setBusy(true);
    createBot(role.id, trimmed, { access }).then(
      (created) => {
        if (live.current && getSessionStore().view === "bots" && getBotsPage().page === "hire") openBot(created.id);
        else if (live.current) setBusy(false);
      },
      (cause) => {
        if (!live.current) return;
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
  };

  return (
    <form
      className="flex w-full min-w-0 shrink-0 flex-col gap-4 rounded-2xl border border-hairline bg-card/60 p-5 @3xl/hire:w-[370px]"
      onSubmit={(event) => {
        event.preventDefault();
        hire();
      }}
      data-testid="bots-hire-form"
    >
      <label className="flex flex-col gap-1.5">
        <span className="flex items-baseline justify-between gap-2 text-xs text-foreground">
          <span>Name</span>
          <span className="font-mono text-2xs text-faint" data-testid="bots-hire-slug">
            @{slug}
          </span>
        </span>
        <input
          ref={input}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={`e.g. ${role.title}`}
          spellCheck={false}
          autoComplete="off"
          className="h-9 rounded-lg border border-hairline bg-input px-3 text-sm outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40"
          data-testid="bots-hire-name"
        />
      </label>

      <fieldset className="flex flex-col gap-1.5" data-testid="bots-hire-access">
        <legend className="mb-1 flex items-center gap-1.5 text-xs text-foreground">
          <Shield className="size-3.5 text-faint" /> Working access
        </legend>
        <div role="radiogroup" aria-label="Working access" className="flex flex-col gap-1.5">
          {ACCESS_TIERS.map((tier) => {
            const selected = access === tier.value;
            const isRecommended = recommendedAccess === tier.value;
            return (
              <button
                key={tier.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setAccess(tier.value)}
                className={cn(
                  "flex w-full min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  selected ? "border-accent/60 bg-selected" : "border-hairline bg-card/60 hover:border-hairline-strong hover:bg-card",
                )}
                data-testid={`bots-hire-access-${tier.value}`}
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                    selected ? "border-accent bg-accent text-accent-foreground" : "border-hairline-strong",
                  )}
                >
                  {selected && <Check className="size-2.5" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                    <span>{tier.title}</span>
                    {isRecommended && (
                      <span className="rounded-full border border-hairline bg-veil px-1.5 py-px text-2xs font-normal text-muted-foreground">
                        Recommended
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-2xs leading-4 text-faint">{tier.note}</span>
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {error && <MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} className="rounded-md bg-destructive/10 px-3 py-2" />}

      <div>
        <Button type="submit" variant="accent" size="sm" className="w-full rounded-full" disabled={!trimmed || busy} data-testid="bots-hire-submit">
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Check />} <span className="min-w-0 truncate">{trimmed ? `Hire ${trimmed}` : "Hire bot"}</span>
        </Button>
      </div>

      <div className="rounded-xl border border-hairline bg-well/60" data-testid="bots-hire-defaults">
        <p className="px-3 py-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">Starting defaults</p>
        <dl className="divide-y divide-hairline border-t border-hairline px-3">
          <Default icon={<Cpu />} label="Agent and model" value={`${agent} · its default model`} />
          <Default icon={<Laptop />} label="Runs on" value={ThisComputer} />
          <Default icon={<Shield />} label="Access" value={accessLabel(access)} />
          <Default icon={<Users />} label="Reports to" value="You" />
          <Default icon={<Waypoints />} label="Works in" value={worksInLabel(["personal"])} />
        </dl>
      </div>
    </form>
  );
}

function Default({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 py-2 text-xs">
      <span className="shrink-0 text-faint [&_svg]:size-3.5">{icon}</span>
      <dt className="w-32 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-foreground">{value}</dd>
    </div>
  );
}
