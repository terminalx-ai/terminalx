import { useEffect, useRef, useState, type ReactNode } from "react";
import { ThisComputer } from "@/lib/platform";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { FoldBody } from "@/components/ui/Fold";
import { Notice, Section } from "@/components/ui/page";
import { minutesSeconds } from "@/components/pairing/pairingText";
import { api } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { MACHINE_CODE_PREFIX, MACHINE_CODE_TTL_MS } from "@/types/machines";
import { osLabel } from "./machineText";
import { PairingCheck } from "./PairingCheck";
import { failureCopy, type MachinePairing } from "./useMachinePairing";

export const INSTALL_COMMAND = "curl -fsSL https://terminalx.ai/install.sh | sh";
export const LOGIN_COMMAND = "terminalx-serve login";
export const PAIR_COMMAND = "terminalx-serve pair";
/** The transcript's shell prompt (21.06). The server's own user and host are not known here, so it names neither. */
export const SERVER_PROMPT = "you@server";

/** This Mac's name as other computers see it (Settings → Account), or null until it is read. */
function useThisMacName(): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.machineName())
      .then((found) => live && setName(found?.name ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return name;
}

/** A command to run on the server, mono, with a copy button. */
function CommandBox({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => void (timer.current != null && window.clearTimeout(timer.current)), []);
  const copy = async () => {
    try {
      await copyText(command);
    } catch {
      return;
    }
    setCopied(true);
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div data-command className="flex h-9 min-w-0 items-center gap-2 rounded-[10px] bg-(--control) pl-3 pr-1.5 font-mono text-code">
      <span className="text-faint" aria-hidden>$</span>
      <code className="-mr-1 min-w-0 flex-1 truncate" title={command}>{command}</code>
      <Button variant="ghost" size="icon-xs" aria-label={copied ? `${label} copied` : `Copy ${label}`} onClick={() => void copy()} >
        <CopySwap copied={copied} />
      </Button>
    </div>
  );
}

export function StepRow({ n, title, titleFor, children }: { n: number; title: string; titleFor?: string; children: ReactNode }) {
  const Title = titleFor ? "label" : "div";
  return (
    <li className="flex gap-3">
      <span className="mt-px grid size-5 shrink-0 place-items-center rounded-full bg-muted text-support tabular-nums text-muted-foreground" aria-hidden>{n}</span>
      <div className="grid min-w-0 flex-1 gap-1.5">
        <Title htmlFor={titleFor} className="text-body font-medium">{title}</Title>
        {children}
      </div>
    </li>
  );
}

/** A value the server prints that is not known here until a code is pasted. */
const Placeholder = ({ children }: { children: string }) => <span className="text-faint">{children}</span>;

/**
 * What `terminalx-serve pair` prints on the server. Before a code is pasted the
 * server's own values are placeholders; once a code is read they come from it.
 * The asking line names this Mac as the server will show it.
 */
function OnTheServer({ pairing, thisMac }: { pairing: MachinePairing; thisMac: string | null }) {
  const { inspected, code } = pairing;
  const machine = inspected?.machine ?? null;
  const ttl = minutesSeconds(MACHINE_CODE_TTL_MS / 1000);
  return (
    <section aria-label="On the server" data-terminal className="min-w-0 overflow-hidden rounded-xl bg-terminal">
      <div className="grid px-3 py-2.5 font-mono text-code leading-[1.4] text-foreground" data-testid="server-transcript">
        <div className="whitespace-pre"><span className="text-info">{SERVER_PROMPT}</span> ~ $ {PAIR_COMMAND}</div>
        <div className="truncate text-muted-foreground">
          TerminalX {machine ? machine.version : <Placeholder>{"<version>"}</Placeholder>} · {machine ? osLabel(machine.os) : <Placeholder>{"<OS> <arch>"}</Placeholder>}
        </div>
        <div className="truncate text-muted-foreground">
          <span className="whitespace-pre">{"Name        "}</span>
          {machine ? <span className="text-foreground">{machine.name}</span> : <Placeholder>{"<server name>"}</Placeholder>}
        </div>
        <div className="truncate text-muted-foreground">
          <span className="whitespace-pre">{"Machine ID  "}</span>
          {machine ? <span className="text-foreground">{machine.machineId}</span> : <Placeholder>{"<machine ID>"}</Placeholder>}
        </div>
        <div aria-hidden>&nbsp;</div>
        <div className="text-muted-foreground">Pairing code, valid for {ttl}, works once:</div>
        <div className="truncate text-accent">{inspected ? code.trim() : `${MACHINE_CODE_PREFIX}…`}</div>
        <div aria-hidden>&nbsp;</div>
        <div className="text-muted-foreground">Waiting for a computer to pair…</div>
        <div className="flex gap-[1ch]">
          <span className="text-add" aria-hidden>✓</span>
          <span className="min-w-0 break-words">
            {thisMac ?? ThisComputer} asks to operate this server. Fingerprint{" "}
            <span className="whitespace-nowrap">{inspected ? <span className="text-foreground">{inspected.fingerprint}</span> : <Placeholder>{"<fingerprint>"}</Placeholder>}.</span>
          </span>
        </div>
        <div className="whitespace-pre pl-[2ch]">
          Allow? [y/N] <span className="inline-block h-[14px] w-[7px] translate-y-[2px] bg-foreground" aria-hidden />
        </div>
      </div>
    </section>
  );
}

/** Screen 21.06: install TerminalX on a server, sign in (`terminalx-serve login`), make a code there with `terminalx-serve pair`, paste it, Continue. */
export function HeadlessServerTab({ pairing, onClose, onDone }: { pairing: MachinePairing; onClose: () => void; onDone: () => void }) {
  const { code, step, inspected, remaining, changeCode, ask } = pairing;
  const thisMac = useThisMacName();
  const name = inspected?.machine.name ?? "the server";
  const failure = step.kind === "failed" ? failureCopy(step.reason, name) : null;
  const codeLocked = step.kind === "waiting" || step.kind === "inspecting" || step.kind === "paired";
  const canContinue = step.kind === "ready" && remaining > 0;
  const canRetry = !!inspected && (failure?.retry || step.kind === "fault") && remaining > 0;
  // Asked: what is left to do is on the server's screen, so the steps before it give way to the fingerprint.
  const checking = step.kind === "waiting" || step.kind === "paired" || step.kind === "fault" || (step.kind === "failed" && !!failure?.retry);

  return (
    <>
      <div className="flex min-w-0 flex-col px-6 py-5" data-testid="headless-server">
        {(checking || step.kind === "failed") && (
          <PairingCheck pairing={pairing} name={name} answer="answer y" pairedNote="It is in Your machines in Settings → Updates and devices → Machines and SSH. Agents sign in there, on its page." />
        )}
        <FoldBody open={!checking} className="-mx-1 px-1">
          <div className={cn("flex flex-col gap-5 pb-1", step.kind === "failed" && "pt-5")}>
            <p className="text-body text-muted-foreground">A server runs TerminalX without a window. {ThisComputer} reaches it through the TerminalX relay, so it needs no open port.</p>
            <ol className="grid gap-5">
              <StepRow n={1} title="Install TerminalX on the server">
                <CommandBox command={INSTALL_COMMAND} label="install command" />
                <p className="text-support text-muted-foreground">Linux x64 and arm64, and macOS. Installs a user service that starts at boot.</p>
                <p className="text-support text-muted-foreground">Run as a non-root user so Claude Code can use Full access.</p>
              </StepRow>
              <StepRow n={2} title="Sign in and create a pairing code there">
                <CommandBox command={LOGIN_COMMAND} label="login command" />
                <CommandBox command={PAIR_COMMAND} label="pair command" />
                <p className="text-support text-muted-foreground">Skip the login only if you choose Direct/LAN or Tailscale hosting when it asks; that opens TCP port 6768.</p>
              </StepRow>
              <StepRow n={3} title="Paste the code here" titleFor="headless-code">
                <input
                  id="headless-code"
                  value={code}
                  readOnly={codeLocked}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="txm2.…"
                  aria-invalid={step.kind === "invalid" || (step.kind === "failed" && step.reason === "invalid-code") ? true : undefined}
                  onChange={(event) => void changeCode(event.target.value)}
                  className={cn("tx-field h-9 w-full min-w-0 rounded-[10px] bg-transparent px-3 font-mono text-code outline-none placeholder:text-faint", codeLocked && "text-muted-foreground")}
                />
                <CodeStatus pairing={pairing} name={name} />
              </StepRow>
            </ol>
          </div>
        </FoldBody>
        {step.kind !== "paired" && (
          <Section fold title="What the server shows" className="mt-4"><OnTheServer pairing={pairing} thisMac={thisMac} /></Section>
        )}
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-2 px-6 pb-5">
        {step.kind === "paired" ? (
          <Button variant="accent" onClick={onDone}>Done</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            {canRetry ? (
              <Button variant="accent" onClick={ask}>Try again</Button>
            ) : (
              <Button variant="accent" disabled={!canContinue} onClick={ask}>Continue</Button>
            )}
          </>
        )}
      </footer>
    </>
  );
}

/** Under the code: what was read from it, or why it could not be. */
function CodeStatus({ pairing, name }: { pairing: MachinePairing; name: string }) {
  const { step, inspected, remaining } = pairing;
  if (step.kind === "inspecting") {
    return <div className="flex items-center gap-2 text-support text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading the code…</div>;
  }
  if (step.kind === "invalid") {
    return (
      <Notice tone="failed" title="This is not a machine pairing code">
        {step.detail ?? `A machine’s code starts with ${MACHINE_CODE_PREFIX} Copy it again from what terminalx-serve pair printed.`}
      </Notice>
    );
  }
  if (step.kind !== "ready" || !inspected) return null;
  return (
    <>
      <p className="text-support text-muted-foreground tabular-nums" aria-live={remaining <= 0 ? "polite" : undefined}>
        From <span className="text-foreground">{inspected.machine.name}</span>. {remaining > 0 ? `The code expires in ${minutesSeconds(remaining)} and works once.` : "The code has expired. Create a new one there."}
        {inspected.alreadyPaired && ` ${ThisComputer} is already paired with ${name}. Pairing again replaces its credential.`}
      </p>
      <span className="sr-only" aria-live="polite">{remaining > 0 && remaining <= 60_000 ? "The code expires in less than a minute." : ""}</span>
    </>
  );
}
