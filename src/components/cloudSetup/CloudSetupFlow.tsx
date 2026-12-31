import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Blank, Notice } from "@/components/ui/page";
import { api, errorMessage } from "@/lib/api";
import { refreshAccount, useAccount } from "@/lib/account";
import { defaultOrgId } from "@/lib/cloudCatalog";
import { FLOW_LABELS, FLOW_STEPS, flowOf, moveFlow, type CloudSetupTarget, type FlowStep } from "@/lib/cloudSetupFlow";
import { hasEscapeOverlay, useHotkey } from "@/lib/hotkeys";
import { loadSetups, newSetup, saveSetup, setupFor, type OrganizationSetupRecord } from "@/lib/organizationSetup";
import { cn } from "@/lib/cn";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { isMac } from "@/lib/platform";
import { WindowControls } from "@/components/layout/WindowControls";
import { LeaveGuardContext, type LeaveGuard } from "./FlowLayout";
import { OrganizationStep } from "./OrganizationStep";
import { GithubStep } from "./GithubStep";
import { ComputeStep } from "./ComputeStep";
import { LoginsStep } from "./LoginsStep";
import { EnvironmentStep } from "./EnvironmentStep";
import { InviteStep } from "./InviteStep";
import type { StepProps } from "./stepProps";

/** Fields, and controls that take Enter themselves, keep it: the step's main button does not. */
const OWNS_ENTER = "input, textarea, select, button, a, [contenteditable=''], [contenteditable='true'], [role='listbox'], [role='menu']";

/**
 * The full-window cloud setup (PRO-370, Superdesign 12.01–12.07): create an
 * organization, then connect GitHub, compute and agent logins, build the
 * environment and invite the team. Progress is kept on the organization's
 * setup record as the person goes, so "Finish later" (or Esc) returns to
 * Settings and the organization's row there resumes at the same step.
 *
 * Every step after the first acts on the organization being set up, which
 * the service keeps as the person's selected organization: it is selected
 * before those steps are shown, and they are never shown for another.
 */
export function CloudSetupFlow({ target, onExit, onDone }: { target: CloudSetupTarget; onExit: () => void; onDone: () => void }) {
  const { status } = useAccount();
  const email = status.identity?.email ?? "";
  const revision = status.context?.revision ?? "";
  const memberships = status.organizations ?? [];
  const [records, setRecords] = useState<OrganizationSetupRecord[]>(() => (email ? loadSetups(email) : []));
  const [organizationId, setOrganizationId] = useState<string | null>(target.kind === "resume" ? target.organizationId : null);
  const persist = useCallback(
    (next: OrganizationSetupRecord) => {
      if (!email) return;
      saveSetup(email, next);
      setRecords(loadSetups(email));
    },
    [email],
  );
  // A creation asked for and not yet answered is resumed, never asked for twice.
  const creation = records.find((record) => !record.organizationId) ?? null;
  const organization = organizationId ? memberships.find((org) => org.id === organizationId) : undefined;
  const record = organizationId ? setupFor(records, organizationId) : creation;

  // An organization resumed without a record of this flow (set up from an older version, or on another Mac) gets one.
  useEffect(() => {
    if (!organization || record || !email) return;
    persist({ ...newSetup(organization.name, crypto.randomUUID()), organizationId: organization.id, step: "compute", flow: { step: "github", passed: ["organization"], finishedAt: null } });
  }, [organization, record, email, persist]);

  const step: FlowStep = organization && record ? (flowOf(record)?.step ?? "github") : "organization";
  const passed = new Set<FlowStep>(organization ? [...(flowOf(record)?.passed ?? []), "organization"] : []);

  // The steps after the first act on the selected organization: select this one first.
  const active = defaultOrgId(status);
  const [selecting, setSelecting] = useState<{ error: string | null } | null>(null);
  const selectFlight = useRef(false);
  const select = useCallback(async () => {
    if (!organization || selectFlight.current) return;
    selectFlight.current = true;
    setSelecting({ error: null });
    try {
      await api.organizationSelect(organization.id, revision);
      await refreshAccount();
      setSelecting(null);
    } catch (failure) {
      setSelecting({ error: errorMessage(failure) });
    } finally {
      selectFlight.current = false;
    }
  }, [organization, revision]);
  const needsSelection = Boolean(organization && step !== "organization" && active !== organization.id);
  useEffect(() => {
    if (needsSelection && !selecting) void select();
  }, [needsSelection, selecting, select]);

  // A step that holds the person back (the Environment step's unbuilt changes) is asked before any way out.
  const guard = useRef<LeaveGuard | null>(null);
  const registerGuard = useCallback((next: LeaveGuard | null) => {
    guard.current = next;
  }, []);
  const leave = useCallback((action: () => void) => {
    if (guard.current && !guard.current(action)) return;
    action();
  }, []);

  const go = (next: FlowStep, later?: boolean) => {
    if (!record || !organization || next === step) return;
    leave(() => persist(moveFlow(record, next, later)));
  };
  // The first press of a step's button moves on; a step says itself when it was left undone.
  const goNext = (options?: { later: boolean }) => {
    const next = FLOW_STEPS[FLOW_STEPS.indexOf(step) + 1];
    if (next) go(next, options?.later === true);
  };
  const finishLater = () => leave(onExit);

  useHotkey("escape", () => {
    if (hasEscapeOverlay()) return false;
    finishLater();
  });

  // Enter presses the step's main button, unless a field or another control has the focus.
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const handle = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      const from = event.target instanceof Element ? event.target : null;
      if (from?.closest(OWNS_ENTER) || hasEscapeOverlay()) return;
      const primary = node.querySelector<HTMLButtonElement>("[data-cloud-setup-primary]");
      if (!primary || primary.disabled) return;
      event.preventDefault();
      primary.click();
    };
    node.addEventListener("keydown", handle);
    return () => node.removeEventListener("keydown", handle);
  }, []);

  const created = (id: string) => {
    if (email) setRecords(loadSetups(email));
    setOrganizationId(id);
  };

  const gone = organizationId !== null && status.state === "signed-in" && !organization;
  const props: StepProps | null =
    organization && record ? { organization, record, onRecord: persist, accountEmail: email, contextRevision: revision, onContinue: goNext } : null;
  const stepIndex = Math.max(0, FLOW_STEPS.indexOf(step));
  const later = new Set<FlowStep>(flowOf(record)?.later ?? []);
  const doneCount = FLOW_STEPS.filter((name) => passed.has(name) && !later.has(name)).length;

  return (
    <LeaveGuardContext.Provider value={registerGuard}>
      <main ref={root} className="relative flex h-full min-w-0 flex-1 flex-col bg-background" aria-label="Cloud setup" data-testid="cloud-setup-flow" data-step={step}>
        <header
          data-tauri-drag-region="deep"
          className="flex h-(--titlebar-h) shrink-0 items-center gap-2 pr-2"
          style={{ paddingLeft: unscaledTitlebarInset(isMac ? 78 : 14) }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-foreground font-mono text-code font-bold text-background" aria-hidden>
              {">_"}
            </span>
            <span className="shrink-0 text-body font-medium text-foreground">Cloud setup</span>
            {organization && (
              <>
                <span aria-hidden className="text-support text-faint">
                  /
                </span>
                <span className="min-w-0 truncate text-support text-muted-foreground">{organization.name}</span>
              </>
            )}
          </div>
          <Button variant="ghost" size="sm" className="ml-auto h-7 px-2.5 text-support text-muted-foreground hover:text-foreground" onClick={finishLater}>
            Finish later
          </Button>
          <WindowControls />
        </header>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-2.5 md:hidden">
            <span className="text-body font-medium text-foreground">
              Step {stepIndex + 1} of {FLOW_STEPS.length} · {FLOW_LABELS[step]}
            </span>
            <span className="text-support text-muted-foreground tabular-nums">{doneCount} done</span>
          </div>

          <aside className="hidden h-full min-h-0 w-[224px] shrink-0 flex-col border-r border-hairline md:flex lg:w-[248px]">
            <p className="shrink-0 px-5 pt-6 pb-2 text-support text-muted-foreground tabular-nums">{doneCount} of {FLOW_STEPS.length} done</p>
            <nav aria-label="Setup steps" className="min-h-0 flex-1 overflow-y-auto px-3 scrollbar-thin">
              <ol className="grid gap-0.5">
                {FLOW_STEPS.map((name, index) => {
                  const current = name === step;
                  const skipped = later.has(name) && !current;
                  const done = passed.has(name) && !current && !skipped;
                  const reachable = Boolean(props) && name !== "organization";
                  return (
                    <li key={name}>
                      <button
                        type="button"
                        disabled={!reachable || current}
                        aria-current={current ? "step" : undefined}
                        // Picked from the list, a step that never said it was finished is left for later, not done.
                        onClick={() => go(name, index > stepIndex && !passed.has(step) ? true : undefined)}
                        className={cn(
                          "flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                          current ? "bg-(--control) font-medium text-foreground" : reachable ? "text-muted-foreground hover:bg-(--control) hover:text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <span className="grid size-5 shrink-0 place-items-center text-support tabular-nums text-faint">
                          {done ? <Check className="size-3.5 text-success" aria-label="done" /> : index + 1}
                        </span>
                        <span className="min-w-0 truncate">{FLOW_LABELS[name]}</span>
                        {skipped && <span className="ml-auto text-support font-normal text-faint">Later</span>}
                      </button>
                    </li>
                  );
                })}
              </ol>
            </nav>
            <p className="shrink-0 px-5 py-4 text-support text-faint">Saved as you go. You can leave and come back to this step.</p>
          </aside>

          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-8 md:px-10 md:py-10 lg:px-12 lg:py-12">
            {status.state !== "signed-in" ? (
              <Blank title="Sign in to set up cloud VMs" data-testid="cloud-setup-signed-out" action={<Button variant="secondary" onClick={onExit}>Back to Settings</Button>}>
                An organization, its machines and its people belong to your TerminalX account.
              </Blank>
            ) : gone ? (
              <Blank title="You are no longer in this organization" action={<Button variant="secondary" onClick={onExit}>Back to Settings</Button>}>
                Its setup can only go on for its members. Ask one of its owners to invite you again.
              </Blank>
            ) : step === "organization" || !props ? (
              <OrganizationStep accountEmail={email} contextRevision={revision} creation={creation} onRecord={persist} onCreated={created} />
            ) : needsSelection ? (
              selecting?.error ? (
                <div className="mx-auto w-full max-w-2xl">
                  <Notice tone="failed" action={<Button variant="secondary" size="sm" onClick={() => void select()}>Try again</Button>}>
                    {`${props.organization.name} could not be selected: ${selecting.error}`}
                  </Notice>
                </div>
              ) : (
                <p role="status" className="mx-auto flex w-full max-w-2xl items-center gap-2 text-body text-muted-foreground">
                  <ProcessingMark tone="current" decorative className="size-4" /> Opening {props.organization.name}…
                </p>
              )
            ) : step === "github" ? (
              <GithubStep key={`${organizationId}:${revision}`} {...props} />
            ) : step === "compute" ? (
              <ComputeStep key={`${organizationId}:${revision}`} {...props} />
            ) : step === "logins" ? (
              <LoginsStep key={`${organizationId}:${revision}`} {...props} />
            ) : step === "environment" ? (
              <EnvironmentStep key={`${organizationId}:${revision}`} {...props} />
            ) : (
              <InviteStep key={`${organizationId}:${revision}`} {...props} onDone={onDone} onGo={go} />
            )}
          </div>
        </div>
      </main>
    </LeaveGuardContext.Provider>
  );
}
