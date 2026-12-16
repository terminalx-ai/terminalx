import { useEffect, useRef, useState } from "react";
import { thisComputer, yourComputer } from "@/lib/platform";
import { ChevronDown, Cloud, Smartphone, Users } from "@/icons";
import { api, errorMessage, type OrganizationSlugAvailability } from "@/lib/api";
import { refreshAccount, useAccount } from "@/lib/account";
import { isValidOrganizationSlug, suggestOrganizationSlug } from "@/lib/cloudWorkspaceLinks";
import { newSetup, type OrganizationSetupRecord } from "@/lib/organizationSetup";
import { FieldLabel, PrimaryButton, StepActions, StepError, StepPage } from "./FlowLayout";

const POINTS = [
  { icon: Cloud, title: "Agents that keep going", text: `Sessions run in cloud workspaces on compute you own, even while ${yourComputer} sleeps.` },
  { icon: Users, title: "Your team in the same sessions", text: "Watch an agent work, take over, or hand a session to a teammate." },
  { icon: Smartphone, title: "Steer from anywhere", text: `From ${thisComputer}, your phone, or the terminalx command line.` },
];

/** "Paresh Dudhat" → "PD"; an email's first letter when there is no name. */
export function initials(name: string | null | undefined, email = ""): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length) return (words[0]![0]! + (words.length > 1 ? words.at(-1)![0]! : "")).toUpperCase();
  return (email[0] ?? "?").toUpperCase();
}

/**
 * Step 1 (12.01): name the organization and create it. The request is kept
 * on a setup record before it is sent, so a retry after a lost answer (or
 * after quitting) replays the same create: one organization, never two.
 * The new organization is selected, since every later step acts on it.
 */
export function OrganizationStep({
  accountEmail,
  contextRevision,
  creation,
  onRecord,
  onCreated,
}: {
  accountEmail: string;
  contextRevision: string;
  /** A creation already asked for and not confirmed: resumed with its name, never asked for again. */
  creation: OrganizationSetupRecord | null;
  onRecord: (record: OrganizationSetupRecord) => void;
  onCreated: (organizationId: string) => void;
}) {
  const { status } = useAccount();
  const draftKey = `terminalx.organization-setup.v1.${accountEmail}.name`;
  const [name, setName] = useState(() => creation?.name ?? globalThis.localStorage?.getItem(draftKey) ?? "");
  const [customSlug, setCustomSlug] = useState("");
  const [availability, setAvailability] = useState<OrganizationSlugAvailability | null>(null);
  const [checkingSlug, setCheckingSlug] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const flight = useRef(false);
  const slugSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const trimmed = name.trim();
  const trimmedSlug = customSlug.trim();
  const suggestedSlug = trimmed.length >= 2 ? suggestOrganizationSlug(trimmed) : "";
  const slugInvalid = trimmedSlug.length > 0 && !isValidOrganizationSlug(trimmedSlug);

  useEffect(() => {
    if (!trimmedSlug || slugInvalid || !contextRevision || creation) {
      setAvailability(null);
      setCheckingSlug(false);
      return;
    }
    const seq = ++slugSeq.current;
    setCheckingSlug(true);
    let active = true;
    const timer = window.setTimeout(() => {
      void api.organizationSlugAvailability(trimmedSlug)
        .then((result) => {
          if (active && seq === slugSeq.current) {
            setAvailability(result);
            setCheckingSlug(false);
          }
        })
        .catch(() => {
          if (active && seq === slugSeq.current) {
            setAvailability(null);
            setCheckingSlug(false);
          }
        });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [trimmedSlug, slugInvalid, contextRevision, creation]);

  const slugUnavailable = slugInvalid || (trimmedSlug.length > 0 && availability !== null && !availability.available);

  const create = async () => {
    if (flight.current || trimmed.length < 2 || slugUnavailable || checkingSlug) return;
    flight.current = true;
    setBusy(true);
    setError(null);
    try {
      const next: OrganizationSetupRecord = creation ?? { ...newSetup(trimmed, crypto.randomUUID()), flow: { step: "organization", passed: [], finishedAt: null } };
      onRecord(next);
      const created = trimmedSlug && !creation
        ? await api.organizationCreate(next.name, next.requestId, trimmedSlug)
        : await api.organizationCreate(next.name, next.requestId);
      const selected = created.selected !== false;
      onRecord({ ...next, organizationId: created.id, step: selected ? "compute" : "select", flow: { step: "github", passed: ["organization"], finishedAt: null } });
      globalThis.localStorage?.removeItem(draftKey);
      // The flow selects it again if that failed here: it is never created a second time.
      await refreshAccount();
      if (mounted.current) onCreated(created.id);
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      flight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const you = status.identity;
  const shown = trimmed || "Your organization";
  return (
    <StepPage
      eyebrow="TerminalX cloud"
      title="Create your organization"
      description="An organization keeps your repositories, agent logins and a cloud computer in one place, so everyone's sessions start in the same environment."
      asideLabel="Preview · how your team appears"
      aside={
        <>
          <div className="rounded-xl border border-hairline bg-raised p-3" data-testid="cloud-setup-team-preview">
            <div className="flex h-8 items-center gap-2 px-1">
              <span className="grid size-5 place-items-center rounded-[5px] bg-accent text-2xs font-bold text-accent-foreground">{shown[0]!.toUpperCase()}</span>
              <span className="min-w-0 truncate font-medium">{shown}</span>
              <ChevronDown className="size-3.5 text-faint" aria-hidden />
            </div>
            {you && (
              <div className="mt-2 flex h-11 items-center gap-2.5">
                <span className="relative grid size-7 shrink-0 place-items-center rounded-full bg-accent/15 text-2xs font-semibold text-accent">
                  {initials(you.name, you.email)}
                  <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-raised bg-add" />
                </span>
                <div className="min-w-0 leading-[17px]">
                  <div className="truncate text-xs">{you.name || you.email}</div>
                  <div className="truncate text-xs text-muted-foreground">you · setting up {shown}</div>
                </div>
              </div>
            )}
          </div>
          <p className="mt-3 text-xs leading-[18px] text-muted-foreground">Teammates show up here after they accept an invite. You add them in the last step.</p>
        </>
      }
    >
      <FieldLabel htmlFor="cloud-setup-organization-name">Organization name</FieldLabel>
      <input
        id="cloud-setup-organization-name"
        autoFocus
        className="h-10 w-[420px] max-w-full rounded-md border border-hairline bg-card px-3 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-60"
        value={name}
        disabled={busy || Boolean(creation)}
        onChange={(event) => {
          setName(event.target.value);
          globalThis.localStorage?.setItem(draftKey, event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void create();
          }
        }}
      />
      {creation && <p className="mt-1.5 text-xs text-muted-foreground">Creating {creation.name} was asked for already. Creating again finishes that request; it never makes a second organization.</p>}

      <div className="mt-4">
        <FieldLabel htmlFor="cloud-setup-organization-id">Organization ID</FieldLabel>
        <input
          id="cloud-setup-organization-id"
          className="h-10 w-[420px] max-w-full rounded-md border border-hairline bg-card px-3 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-60"
          placeholder={suggestedSlug || "acme-team"}
          value={customSlug}
          maxLength={40}
          disabled={busy || Boolean(creation)}
          onChange={(event) => setCustomSlug(event.target.value)}
        />
        <p className="mt-1 text-2xs text-muted-foreground">
          Lowercase letters, numbers and dashes, 3 to 40 characters. Used in workspace links (<span className="font-mono">console.terminalx.ai/o/{trimmedSlug || suggestedSlug || "acme-team"}/w/&lt;number&gt;</span>).
        </p>
        {slugInvalid && <p role="status" className="mt-1 text-2xs text-destructive">Lowercase letters, numbers and dashes, 3 to 40 characters.</p>}
        {!slugInvalid && trimmedSlug && checkingSlug && <p role="status" className="mt-1 text-2xs text-muted-foreground">Checking availability…</p>}
        {!slugInvalid && trimmedSlug && !checkingSlug && availability?.available && <p role="status" className="mt-1 text-2xs text-add">Available</p>}
        {!slugInvalid && trimmedSlug && !checkingSlug && availability && !availability.available && <p role="status" className="mt-1 text-2xs text-destructive">This Organization ID is already taken.</p>}
      </div>

      <div className="mt-8 grid gap-4">
        {POINTS.map(({ icon: Icon, title, text }) => (
          <div key={title} className="flex items-start gap-3">
            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted">
              <Icon className="size-3.5 text-muted-foreground" />
            </span>
            <div>
              <div className="text-xs font-medium">{title}</div>
              <div className="text-xs text-muted-foreground">{text}</div>
            </div>
          </div>
        ))}
      </div>

      <StepActions note="Free to create. GitHub, compute and agent logins come next, and each can wait.">
        <PrimaryButton busy={busy} disabled={busy || trimmed.length < 2 || !contextRevision || slugUnavailable || checkingSlug} onClick={() => void create()}>
          Create organization
        </PrimaryButton>
      </StepActions>
      <StepError>{error}</StepError>
    </StepPage>
  );
}
