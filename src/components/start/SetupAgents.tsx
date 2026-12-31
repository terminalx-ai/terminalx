import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ExternalLink, RefreshCw } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { SetupRun, setupStatus } from "@/components/session/AgentSetup";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { Row, Rows, StateWord } from "@/components/ui/page";
import type { AgentReadiness } from "@/lib/agentReadiness";
import { cancelAgentSetup, setupActive, startAgentSetup, useAgentSetupFlows } from "@/lib/agentSetupFlow";
import { antigravity, errorMessage, type AntigravitySignInStatus } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { refreshModels } from "@/lib/models";
import type { HarnessInfo } from "@/types/session";

type Readiness = Readonly<Record<string, AgentReadiness>>;
const UNDER_WAY = ["starting", "waiting", "verifying"];

/** Antigravity signs in with a code the person carries back from its page, so it has a small form of its own. */
function useAntigravitySignIn(onSignedIn: () => void) {
  const [flow, setFlow] = useState<AntigravitySignInStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opened = useRef<string | null>(null);
  const signedIn = useRef(onSignedIn);
  signedIn.current = onSignedIn;
  const take = useCallback((next: AntigravitySignInStatus) => {
    setFlow(next);
    // The address comes a moment after the start: the browser opens once, when it is there.
    if (next?.authorizationUrl && opened.current !== next.authorizationUrl) {
      opened.current = next.authorizationUrl;
      void openExternalWebUrl(next.authorizationUrl).catch(() => {});
    }
    if (next?.phase === "signed_in") {
      setError(null);
      void refreshModels();
      signedIn.current();
    } else if (next?.phase === "failed" && next.error) setError(next.error);
  }, []);
  const run = useCallback(async (call: () => Promise<AntigravitySignInStatus>) => {
    setBusy(true);
    setError(null);
    try {
      take(await call());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }, [take]);
  const active = !!flow && UNDER_WAY.includes(flow.phase);
  useEffect(() => {
    if (!active) return;
    let live = true;
    const timer = setInterval(() => {
      void antigravity.signInStatus().then((next) => { if (live) take(next); }, () => { /* The next look asks again. */ });
    }, 1000);
    return () => { live = false; clearInterval(timer); };
  }, [active, take]);
  return {
    flow, active, busy, error,
    start: () => { opened.current = null; void run(() => antigravity.signInStart("local")); },
    complete: (code: string) => { if (flow?.flowId) void run(() => antigravity.signInComplete(flow.flowId!, code)); },
    cancel: () => { opened.current = null; void run(() => antigravity.signInCancel()); },
  };
}

function AntigravityCode({ signIn }: { signIn: ReturnType<typeof useAntigravitySignIn> }) {
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const { flow, busy } = signIn;
  const send = () => { if (code.trim() && !busy) { signIn.complete(code.trim()); setCode(""); } };
  return (
    <div className="flex flex-col gap-2 text-body" data-testid="setup-agy-exchange">
      <p role="status" className="text-muted-foreground">
        {flow?.phase === "starting" ? "Opening the sign-in page…" : flow?.phase === "verifying" ? "Checking the code…" : "Sign in on the page that opened, then paste the code it gives you."}
      </p>
      {flow?.phase === "waiting" && flow.flowId && (
        <div className="flex items-center gap-2">
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") send(); }}
            aria-label="Sign-in code"
            placeholder="Code or address"
            data-testid="setup-agy-code"
            className="tx-field h-8 min-w-0 flex-1 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint"
          />
          <Button variant="secondary" disabled={busy || !code.trim()} data-testid="setup-agy-submit" onClick={send}>Finish sign-in</Button>
        </div>
      )}
      {flow?.authorizationUrl && (
        <div className="flex flex-wrap gap-1">
          <Button size="xs" variant="ghost" onClick={() => void openExternalWebUrl(flow.authorizationUrl!)}>Open the page again <ExternalLink /></Button>
          <Button size="xs" variant="ghost" onClick={() => void copyText(flow.authorizationUrl!).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); }, () => {})}>
            <CopySwap copied={copied} /> Copy its address
          </Button>
        </div>
      )}
    </div>
  );
}

/** A command to run by hand, for an agent the app cannot install itself. */
function InstallCommand({ harness }: { harness: HarnessInfo }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <code className="min-w-0 truncate font-mono text-code text-muted-foreground">{harness.installHint}</code>
      <Button size="icon-xs" variant="ghost" aria-label={`Copy install command for ${harness.name}`}
        onClick={() => void copyText(harness.installHint).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); }, () => {})}>
        <CopySwap copied={copied} />
      </Button>
    </div>
  );
}

/**
 * Step 1: the agents on this computer, the ones that can run first. Pressing one that is ready makes it the agent new
 * sessions start with; the others say what is missing and offer it. Agents that are not here wait behind one button.
 */
export function SetupAgents({ harnesses, readiness, checking, chosen, onChoose, onRecheck, onOpenSettings, children }: {
  harnesses: readonly HarnessInfo[];
  readiness: Readiness;
  checking: boolean;
  chosen: string | null;
  onChoose: (id: string) => void;
  onRecheck: () => void;
  onOpenSettings?: () => void;
  /** What closes the step, first in the row under the list. */
  children?: ReactNode;
}) {
  const flows = useAgentSetupFlows();
  const agy = useAntigravitySignIn(onRecheck);
  const [all, setAll] = useState(false);
  const score = (h: HarnessInfo) => (readiness[h.id]?.state === "ready" ? 0 : h.available ? 1 : h.installable ? 2 : 3);
  const ordered = [...harnesses].sort((a, b) => score(a) - score(b));
  const here = ordered.filter((h) => h.available || setupActive(flows[h.id]));
  // With nothing installed yet, the two the app can install itself are the offer.
  const first = here.length ? here : ordered.filter((h) => h.installable).slice(0, 2);
  const rest = ordered.filter((h) => !first.includes(h));
  const none = !here.length;
  // One agent stands out while none is ready: the rest of the actions stay quiet beside it.
  const lead = first.some((h) => readiness[h.id]?.state === "ready") ? null : first.find((h) => h.installable)?.id;

  return (
    <div className="@container/page flex flex-col gap-3">
      {harnesses.length === 0 ? (
        <p role="status" className="text-support text-muted-foreground">Looking for agents on this computer…</p>
      ) : (
        <Rows label="Agents">
          {[...first, ...(all ? rest : [])].map((harness) => {
            const info = readiness[harness.id];
            const flow = flows[harness.id] ?? null;
            const active = setupActive(flow);
            const running = active && flow.phase !== "failed";
            const ready = harness.available && info?.state === "ready";
            const isAgy = harness.id === "antigravity";
            const install = !harness.available || info?.state === "missing";
            const waiting = checking && harness.available && !info;
            const state = running ? <StateWord tone="working" live>{setupStatus(flow)}</StateWord>
              : isAgy && agy.active ? <StateWord tone="working" live>Signing in</StateWord>
              : ready ? <StateWord tone="done">Ready</StateWord>
              : waiting ? <StateWord tone="neutral">Checking…</StateWord>
              : info?.state === "signed_out" ? <StateWord tone="attention">Signed out</StateWord>
              : install ? <StateWord tone="neutral">Not installed</StateWord>
              : <StateWord tone="neutral">Installed</StateWord>;
            const action = running
              ? <Button size="sm" variant="ghost" aria-label={`Cancel ${harness.name} setup`} onClick={() => cancelAgentSetup(harness.id)}>Cancel</Button>
              : isAgy && agy.active
                ? <Button size="sm" variant="ghost" aria-label="Cancel Antigravity setup" disabled={agy.busy} onClick={agy.cancel}>Cancel</Button>
              : ready ? (chosen === harness.id ? <Check aria-label="New sessions start with it" className="size-4 text-foreground" /> : null)
              : waiting || active ? null
              : isAgy && harness.available
                ? <Button size="sm" variant="secondary" aria-label="Sign in to Antigravity" disabled={agy.busy} onClick={agy.start}>Sign in</Button>
              : harness.installable
                ? <Button size="sm" variant={lead === harness.id ? "default" : "secondary"} aria-label={install ? `Install ${harness.name} and sign in` : `Sign in to ${harness.name}`}
                    onClick={() => void startAgentSetup(harness.id, install ? "install" : "login", { chain: install })}>
                    {install ? "Install and sign in" : "Sign in"}
                  </Button>
              : harness.installUrl
                ? <Button size="sm" variant="ghost" aria-label={`How to install ${harness.name}`} onClick={() => void openExternalWebUrl(harness.installUrl)}>How to install <ExternalLink /></Button>
              : null;
            return (
              <Row
                key={harness.id}
                data-testid={`setup-agent-${harness.id}`}
                lead={<AgentMark id={harness.id} className="size-4" decorative brand />}
                title={harness.name}
                openLabel={`Start new sessions with ${harness.name}`}
                onOpen={ready ? () => onChoose(harness.id) : undefined}
                selected={ready && chosen === harness.id}
                state={state}
                actions={action}
                keepActions
              >
                {active ? <SetupRun harness={harness} flow={flow} card />
                  : isAgy && agy.active ? <AntigravityCode signIn={agy} />
                  : isAgy && agy.error ? <p role="alert" className="text-body text-destructive">{agy.error}</p>
                  : !harness.available && !harness.installable && harness.installHint ? <InstallCommand harness={harness} />
                  : null}
              </Row>
            );
          })}
        </Rows>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {children}
        {rest.length > 0 && !all && <Button variant="ghost" onClick={() => setAll(true)}>{none ? "Other agents" : "Add another agent"}</Button>}
        <Button variant="ghost" disabled={checking} aria-label="Look for agents again" onClick={onRecheck}><RefreshCw /> Look again</Button>
        {onOpenSettings && all && <Button variant="ghost" onClick={onOpenSettings}>Agent settings</Button>}
      </div>
    </div>
  );
}
