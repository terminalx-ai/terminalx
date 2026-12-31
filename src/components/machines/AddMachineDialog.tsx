import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SquareTerminal } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { Notice } from "@/components/ui/page";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { minutesSeconds } from "@/components/pairing/pairingText";
import { cn } from "@/lib/cn";
import { MACHINE_CODE_PREFIX, type PairedMachine } from "@/types/machines";
import { AccountTab } from "./AccountTab";
import { HeadlessServerTab } from "./HeadlessServerTab";
const OpenSshHostDialog = lazy(() => import("./OpenSshHostDialog").then((m) => ({ default: m.OpenSshHostDialog })));
import { PairingCheck, routeHint } from "./PairingCheck";
import { failureCopy, useMachinePairing, type MachinePairing } from "./useMachinePairing";

export { failureCopy, routeHint };

/** Screens 21.03 (On your account), 21.04 (Pairing code) and 21.06 (Headless server). */
export function AddMachineDialog({ open, onOpenChange, onPaired }: { open: boolean; onOpenChange: (open: boolean) => void; onPaired?: (machine: PairedMachine) => void }) {
  const [sshOpen, setSshOpen] = useState(false);
  useEffect(() => {
    if (!open) setSshOpen(false);
  }, [open]);
  if (!open) return null;
  if (sshOpen) {
    return (
      <Suspense fallback={null}>
        <OpenSshHostDialog
          open
          onOpenChange={(next) => {
            if (!next) setSshOpen(false);
          }}
        />
      </Suspense>
    );
  }
  return <AddMachine onClose={() => onOpenChange(false)} onPaired={onPaired} onOpenSshHost={() => setSshOpen(true)} />;
}

type AddTab = "account" | "pairingCode" | "headless";
const TABS: { value: AddTab; label: string }[] = [
  { value: "account", label: "On your account" },
  { value: "pairingCode", label: "Pairing code" },
  { value: "headless", label: "Headless server" },
];

function AddMachine({ onClose, onPaired, onOpenSshHost }: { onClose: () => void; onPaired?: (machine: PairedMachine) => void; onOpenSshHost: () => void }) {
  const [tab, setTab] = useState<AddTab>("account");
  // Each tab keeps its own code; leaving a tab cancels a pairing it is waiting on.
  const byAccount = useMachinePairing({ askOnRead: true, onPaired });
  const byCode = useMachinePairing({ askOnRead: true, onPaired });
  const headless = useMachinePairing({ askOnRead: false, onPaired });
  const tabRefs = useRef<Record<AddTab, HTMLButtonElement | null>>({ account: null, pairingCode: null, headless: null });
  const pairingOf = (which: AddTab) => (which === "account" ? byAccount : which === "pairingCode" ? byCode : headless);

  const choose = (next: AddTab) => {
    if (next === tab) return;
    pairingOf(tab).cancel();
    setTab(next);
  };
  const onTabKey = (event: React.KeyboardEvent) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const at = TABS.findIndex((t) => t.value === tab);
    const next = TABS[(at + (event.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length].value;
    choose(next);
    tabRefs.current[next]?.focus();
  };

  const close = () => {
    byAccount.cancel();
    byCode.cancel();
    headless.cancel();
    onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent width="max-w-[560px]" className="p-0" data-testid="add-machine">
        <header className="px-6 pt-6">
          <DialogTitle className="pr-7 text-base font-semibold tracking-tight">Add a machine</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-muted-foreground">Work on another computer that runs TerminalX.</DialogDescription>
        </header>
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 pt-4">
          <div role="tablist" aria-label="How to add the machine" className="-ms-2.5 flex max-w-full flex-wrap items-center gap-0.5" onKeyDown={onTabKey}>
            {TABS.map((t) => (
              <button
                key={t.value}
                ref={(el) => {
                  tabRefs.current[t.value] = el;
                }}
                type="button"
                role="tab"
                id={`add-machine-tab-${t.value}`}
                aria-selected={tab === t.value}
                aria-controls={`add-machine-panel-${t.value}`}
                tabIndex={tab === t.value ? 0 : -1}
                onClick={() => choose(t.value)}
                className={cn(
                  "flex h-7 items-center whitespace-nowrap rounded-[9px] px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                  tab === t.value ? "bg-(--control) text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0"
            onClick={() => {
              byAccount.cancel();
              byCode.cancel();
              headless.cancel();
              onOpenSshHost();
            }}
          >
            <SquareTerminal /> Open SSH host
          </Button>
        </div>
        <div role="tabpanel" id={`add-machine-panel-${tab}`}>
          {tab === "account" ? (
            <AccountTab pairing={byAccount} onClose={close} onDone={onClose} onUseCode={() => choose("pairingCode")} />
          ) : tab === "pairingCode" ? (
            <PairingCodeTab pairing={byCode} onClose={close} onDone={onClose} />
          ) : (
            <HeadlessServerTab pairing={headless} onClose={close} onDone={onClose} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Screen 21.04: paste a code, then compare the fingerprint and wait for Allow. */
function PairingCodeTab({ pairing, onClose, onDone }: { pairing: MachinePairing; onClose: () => void; onDone: () => void }) {
  const { code, step, inspected, remaining, changeCode, ask } = pairing;
  const name = inspected?.machine.name ?? "the machine";
  const failure = step.kind === "failed" ? failureCopy(step.reason, name) : null;
  // A code that was refused for good is spent: paste a new one. One that may work again stays.
  const codeLocked = step.kind === "waiting" || step.kind === "inspecting" || step.kind === "paired";
  // Read and not refused for good, the code has done its part and gives way to the check.
  const codeDone = !!inspected && !(failure && !failure.retry);
  // The field grows to show the whole code: a pasted one wraps past the three rows it starts with.
  const codeField = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const field = codeField.current;
      if (!field) return;
      field.style.height = "auto";
      if (field.scrollHeight > 0) field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [code]);

  return (
    <>
      <div className="flex flex-col px-6 py-5">
        {inspected && <PairingCheck pairing={pairing} name={name} answer="choose Allow" pairedNote="It is in Your machines in Settings → Updates and devices → Machines and SSH, and in the sidebar." />}
        <FoldBody open={!codeDone} className="-mx-1 px-1">
          <div className={cn("flex flex-col gap-2 pb-1", inspected && "pt-5")}>
            <label htmlFor="machine-code" className="text-sm font-medium">Pairing code</label>
            <p className="text-xs text-muted-foreground">On the other computer, open Settings → Updates and devices → Machines and SSH and choose Create pairing code.</p>
            <textarea
              ref={codeField}
              id="machine-code"
              value={code}
              readOnly={codeLocked}
              spellCheck={false}
              autoComplete="off"
              rows={3}
              placeholder="txm2.…"
              aria-invalid={step.kind === "invalid" || (step.kind === "failed" && step.reason === "invalid-code") ? true : undefined}
              onChange={(event) => void changeCode(event.target.value)}
              className={cn(
                "tx-field w-full resize-none overflow-hidden break-all rounded-[10px] bg-transparent px-3 py-2 font-mono text-xs leading-[19px] outline-none placeholder:text-faint",
                codeLocked && "text-muted-foreground",
              )}
            />
            {step.kind === "invalid" && (
              <Notice tone="failed" title="This is not a machine pairing code">
                {step.detail ?? `A machine’s code starts with ${MACHINE_CODE_PREFIX} Copy it again from Settings → Updates and devices → Machines and SSH on the other computer.`}
              </Notice>
            )}
            {step.kind === "inspecting" && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading the code…</div>
            )}
          </div>
        </FoldBody>
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-6 pb-5">
        <span
          className="mr-auto text-xs text-muted-foreground tabular-nums"
          aria-live={step.kind === "paired" || (inspected && remaining <= 0) ? "polite" : undefined}
        >
          {step.kind === "paired"
            ? "The code was used and works no more."
            : inspected && remaining > 0
              ? `The code expires in ${minutesSeconds(remaining)} and works once.`
              : inspected
                ? "The code has expired."
                : "A code works once and lasts five minutes."}
        </span>
        <span className="sr-only" aria-live="polite">
          {inspected && step.kind !== "paired" && remaining > 0 && remaining <= 60_000
            ? "The code expires in less than a minute."
            : ""}
        </span>
        {step.kind === "paired" ? (
          <Button variant="accent" onClick={onDone}>Done</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            {inspected && (failure?.retry || step.kind === "fault") && remaining > 0 && (
              <Button variant="accent" onClick={ask}>Try again</Button>
            )}
          </>
        )}
      </footer>
    </>
  );
}
