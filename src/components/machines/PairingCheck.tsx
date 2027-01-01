import type { ReactNode } from "react";
import { ThisComputer, thisComputer } from "@/lib/platform";
import { CheckCircle2 } from "@/icons";
import { Segmented } from "@/components/ui/controls";
import { Notice, Section, StateWord } from "@/components/ui/page";
import type { MachineRoute } from "@/types/machines";
import { FingerprintBox, PlatformIcon, machineSummary } from "./machineText";
import { failureCopy, type MachinePairing } from "./useMachinePairing";

const ROUTE_OPTIONS = [
  { value: "relayAndNearby" as const, label: "Relay and nearby" },
  { value: "thisNetwork" as const, label: "Only this network" },
];

/** Owner decision 4 (2026-11-15): nearby routes first; the relay once both are signed in to the same account. */
export function routeHint(route: MachineRoute, name: string): string {
  return route === "relayAndNearby"
    ? `Tries ${name} directly on this network or Tailscale first. TerminalX Relay is used once ${thisComputer} and ${name} are signed in to the same account. Every path is end-to-end encrypted.`
    : `Reaches ${name} only on this network or through Tailscale. The connection is end-to-end encrypted.`;
}

/** How this computer reaches the machine: folded, since the usual answer fits nearly everyone. */
export function RouteChoice({ pairing, name }: { pairing: MachinePairing; name: string }) {
  const { route, setRoute, step } = pairing;
  return (
    <Section fold title="Connection" note={ROUTE_OPTIONS.find((option) => option.value === route)!.label}>
      <Segmented aria-label={`How ${thisComputer} reaches it`} value={route} onChange={setRoute} options={ROUTE_OPTIONS} disabled={step.kind === "paired"} />
      <p className="mt-2 text-support text-muted-foreground">{routeHint(route, name)}</p>
    </Section>
  );
}

/** Which machine answered. */
export function MachineLine({ pairing }: { pairing: MachinePairing }) {
  const machine = pairing.inspected?.machine;
  if (!machine) return null;
  return (
    <div className="flex items-center gap-3" data-testid="machine-card">
      <PlatformIcon platform={machine.os.family} className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <div className="truncate text-body font-medium">{machine.name}</div>
        <div className="truncate text-support text-muted-foreground">{machineSummary(machine.os, machine.version)}</div>
      </div>
    </div>
  );
}

/**
 * The one step of every way to pair in which a person must look: the fingerprint here against the one on the other
 * computer, and the answer given there. Then what came of it.
 */
export function PairingCheck({ pairing, name, answer, failureDetail, pairedNote }: {
  pairing: MachinePairing;
  name: string;
  /** How the other computer is told yes: "choose Allow", "answer y". */
  answer: string;
  /** What to do after a failure, where the usual advice does not fit. */
  failureDetail?: ReactNode;
  pairedNote: string;
}) {
  const { step, inspected, routeError } = pairing;
  if (!inspected) return null;
  if (step.kind === "paired") {
    return (
      <div role="status" className="flex flex-col items-center gap-1 py-6 text-center">
        <CheckCircle2 className="mb-2 size-7 text-success" aria-hidden />
        <div className="text-base font-medium">Paired with {name}</div>
        <p className="max-w-[46ch] text-body text-muted-foreground">{pairedNote}</p>
        {routeError && <Notice tone="failed" className="mt-3 text-start">Paired, but the route was not saved: {routeError}</Notice>}
      </div>
    );
  }
  const failure = step.kind === "failed" ? failureCopy(step.reason, name) : null;
  return (
    <div className="flex flex-col gap-4">
      <MachineLine pairing={pairing} />
      {failure ? (
        <Notice tone="failed" title={failure.title}>{failureDetail ?? failure.detail}</Notice>
      ) : step.kind === "fault" ? (
        <Notice tone="failed" title="Pairing stopped"><span className="break-words">{step.message}</span></Notice>
      ) : (
        <>
          <FingerprintBox fingerprint={inspected.fingerprint} caption={`Does ${name} show these same characters?`} />
          <p className="text-body text-muted-foreground">If they match, {answer} on {name}. If they differ, cancel: another computer answered.</p>
          {step.kind === "waiting" && (
            <div role="status"><StateWord tone="working" live>Waiting for approval on {name}…</StateWord></div>
          )}
        </>
      )}
      {inspected.alreadyPaired && <p className="text-support text-muted-foreground">{ThisComputer} is already paired with {name}. Pairing again replaces its credential.</p>}
      <RouteChoice pairing={pairing} name={name} />
    </div>
  );
}
