import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type OrganizationSlugAvailability } from "@/lib/api";
import { refreshAccount } from "@/lib/account";
import { isValidOrganizationSlug, suggestOrganizationSlug } from "@/lib/cloudWorkspaceLinks";
import { newSetup, type OrganizationSetupRecord } from "@/lib/organizationSetup";
import { cn } from "@/lib/cn";
import { FieldLabel, FIELD_CLASS, PrimaryButton, StepActions, StepError, StepFold, StepPage } from "./FlowLayout";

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

  const address = trimmedSlug || suggestedSlug;
  return (
    <StepPage
      title="What is your organization called?"
      description="It holds the machines, repositories and agent logins your team shares. A company, a team or your own name all work."
    >
      <FieldLabel htmlFor="cloud-setup-organization-name">Organization name</FieldLabel>
      <input
        id="cloud-setup-organization-name"
        autoFocus
        className={`${FIELD_CLASS} w-full`}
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
      {creation && <p className="mt-1.5 text-support text-muted-foreground">{creation.name} was already asked for. Pressing the button again finishes that request; it never makes a second one.</p>}

      <div className="mt-6">
        <StepFold title="Web address" answer={address ? `console.terminalx.ai/o/${address}` : "made from the name"}>
          <FieldLabel htmlFor="cloud-setup-organization-id">Organization ID</FieldLabel>
          <input
            id="cloud-setup-organization-id"
            className={`${FIELD_CLASS} w-full font-mono`}
            placeholder={suggestedSlug || "acme-team"}
            value={customSlug}
            maxLength={40}
            disabled={busy || Boolean(creation)}
            aria-invalid={slugUnavailable}
            aria-describedby="cloud-setup-organization-id-help"
            onChange={(event) => setCustomSlug(event.target.value)}
          />
          <p id="cloud-setup-organization-id-help" role="status" className={cn("mt-1.5 text-body", slugUnavailable ? "text-destructive" : "text-muted-foreground")}>
            {slugInvalid ? "Use 3 to 40 lowercase letters, numbers and dashes."
              : trimmedSlug && checkingSlug ? "Checking whether it is free…"
              : trimmedSlug && availability?.available ? "Available"
              : trimmedSlug && availability ? "This ID is taken. Choose another."
              : "Part of the links to your VMs. 3 to 40 lowercase letters, numbers and dashes."}
          </p>
        </StepFold>
      </div>

      <StepActions note="Creating it is free. Each step after this can wait.">
        <PrimaryButton busy={busy} disabled={busy || trimmed.length < 2 || !contextRevision || slugUnavailable || checkingSlug} onClick={() => void create()}>
          Create organization
        </PrimaryButton>
      </StepActions>
      <StepError>{error}</StepError>
    </StepPage>
  );
}
