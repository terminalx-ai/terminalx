import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Fold } from "@/components/ui/Fold";
import { Facts, StateWord, type Tone } from "@/components/ui/page";
import { InlineError } from "@/components/ui/SurfaceState";
import { errorMessage } from "@/lib/api";
import { localVmRequest, type LinuxInstallerView, type LinuxInstallRecord } from "@/lib/localVm";
import { computerKey, type ComputerTarget } from "@/types/computer";

export function LinuxRuntimeInstaller({ target, enabled, onEnrolled }: { target: Extract<ComputerTarget, { kind: "linuxContainer" }>; enabled: boolean; onEnrolled?: () => Promise<void> }) {
  const [view, setView] = useState<LinuxInstallerView | null>(null);
  const [record, setRecord] = useState<LinuxInstallRecord | null>(null);
  const [profile, setProfile] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  function check(result: LinuxInstallRecord) {
    if (computerKey(result.intent.binding.target) !== computerKey(target) || !result.requestKey || !result.inputDigest || !result.intent.binding.environmentId || !result.intent.binding.generation) throw new Error("Installation receipt belongs to another target or lacks its retained identity.");
  }
  async function run(action: "inspect" | "prepare" | "deliver" | "reconcile" | "activate" | "recoverActivation" | "cancelActivation" | "enroll") {
    if (busy) return;
    setBusy(true); setConfirmed(false); setError(null);
    try {
      if (action === "inspect") {
        const next = await localVmRequest("computer.linuxInstaller", { target });
        if (computerKey(next.target) !== computerKey(target)) throw new Error("Installer inventory belongs to another container.");
        next.operations.forEach(check);
        setView(next); setProfile(next.profiles[0]?.id ?? "");
        setRecord(next.operations.find((item) => item.requestKey === record?.requestKey) ?? next.operations[0] ?? null);
      } else {
        let next: LinuxInstallRecord;
        if (action === "prepare") {
          key.current ??= crypto.randomUUID();
          next = await localVmRequest("computer.prepareLinuxRuntime", { target, profileId: record?.intent.profileId ?? profile, idempotencyKey: record?.requestKey ?? key.current, confirm: true });
        } else {
          if (!record) throw new Error("Inspect the original installation before continuing.");
          const methods = { deliver: "computer.deliverLinuxRuntime", reconcile: "computer.reconcileLinuxRuntime",
            activate: "computer.activateLinuxRuntime", recoverActivation: "computer.reconcileLinuxActivation",
            cancelActivation: "computer.cancelLinuxActivation", enroll: "computer.enrollInstalledLinuxRuntime" } as const;
          next = await localVmRequest(methods[action], { target, idempotencyKey: record.requestKey, inputDigest: record.inputDigest, confirm: true });
        }
        check(next);
        if (record && (next.requestKey !== record.requestKey || next.inputDigest !== record.inputDigest || next.intent.binding.environmentId !== record.intent.binding.environmentId || next.intent.binding.generation !== record.intent.binding.generation || next.intent.runtimeSha256 !== record.intent.runtimeSha256 || JSON.stringify(next.intent.binding.account) !== JSON.stringify(record.intent.binding.account))) throw new Error("Original installation identity changed; inspect again.");
        if (record?.activation && next.activation?.id !== record.activation.id) throw new Error("Original activation identity changed; retain the reservation and inspect again.");
        if (next.enrollment) {
          const env = next.enrollment.environment;
          if (env.id !== next.intent.binding.environmentId || env.generation !== next.intent.binding.generation || env.transport?.kind !== "linuxContainer" || env.transport.id !== target.id || env.transport.runtime !== target.runtime || env.transport.runtimeSha256 !== next.intent.runtimeSha256) throw new Error("Serving enrollment returned a different environment, generation or artifact.");
        }
        setRecord(next);
        setView((current) => current ? { ...current, operations: [...current.operations.filter((item) => item.requestKey !== next.requestKey), next] } : current);
        if (next.enrollment) await onEnrolled?.();
      }
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  const supported = enabled && view?.available === true;
  const originalProfile = record && view?.profiles.some((item) => item.id === record.intent.profileId);
  const activationSupported = supported && view?.activation?.available === true && originalProfile && !!record?.intent.binding.account;
  const action = record?.status === "staging" ? "prepare" : record?.status === "prepared" ? "deliver" : record?.status === "outcomeUnknown" ? "reconcile" : null;
  const account = record?.intent.binding.account;
  const installed = record?.status === "installed";
  const activation = record?.activation;
  const state: { tone: Tone; word: string; text: string } | null = !record ? null
    : record.enrollment ? { tone: "done", word: "Running", text: "The tools and the account are verified. Next, sign in to Codex inside the container, then check it is ready for tasks." }
    : activation?.status === "stopped" ? { tone: "failed", word: "Stopped", text: "The tools stopped after they were started. The record is kept; they are not started again by themselves." }
    : activation?.status === "outcomeUnknown" ? { tone: "attention", word: "Not known", text: "It is not known whether the tools started. Check the original start; nothing is started twice." }
    : activation ? { tone: "working", word: "Started", text: "The tools started. Verify them to go on." }
    : installed ? { tone: "done", word: "Installed", text: "Still to do, each on its own: start the tools, sign in to Codex, and check it is ready for tasks." }
    : record.status === "outcomeUnknown" ? { tone: "attention", word: "Not known", text: "It is not known whether the installation finished. Check the original one; don’t install again." }
    : record.status === "staging" ? { tone: "working", word: "Preparing", text: record.detail ?? "Not all of it is ready yet." }
    : { tone: "neutral", word: "Prepared", text: record.detail ?? "Ready to install. Look over the account below first." };
  const consent = (text: string, off: boolean) => <Checkbox checked={confirmed} disabled={busy || off} onChange={setConfirmed} label={text} className="shrink items-start [&>span:first-child]:mt-0.5">{text}</Checkbox>;
  return <section aria-label="Linux tools" className="space-y-3">
    {state ? <div role="status" className="space-y-1">
      <StateWord tone={state.tone}>{state.word}</StateWord>
      <p className="text-muted-foreground">{state.text}</p>
    </div> : null}
    {view ? <>
      {!view.available ? <p role="status" className="text-muted-foreground">{view.reason} It can’t be installed until a verified build for this container is available.</p> : null}
      {view.operations.length > 1 ? <label className="block space-y-1 text-muted-foreground"><span>Installation</span><select className="tx-field h-8 w-full rounded-[10px] bg-background px-2.5 text-body text-foreground outline-none" value={record?.requestKey ?? ""} disabled={busy} onChange={(event) => { setRecord(view.operations.find((item) => item.requestKey === event.target.value) ?? null); setConfirmed(false); }}>{view.operations.map((item) => <option key={item.requestKey} value={item.requestKey}>{item.intent.binding.environmentId} / {item.intent.binding.generation} · {item.status}</option>)}</select></label> : null}
      {record ? <>
        <Facts className="text-body" facts={[{ label: "Account", value: account ? `${account.name} · UID ${account.uid} · GID ${account.gid} · ${account.home}` : "None. An older preparation without an account can’t be installed." }]} />
        <Fold label="Details">
          <Facts className="pt-1 text-code [&_dd]:break-all [&_dd]:font-mono" facts={[
            { label: "Environment", value: record.intent.binding.environmentId }, { label: "Generation", value: record.intent.binding.generation },
            { label: "Request", value: record.requestKey }, { label: "Build", value: record.intent.runtimeSha256 },
            activation && { label: "Start", value: `${activation.id} · ${activation.status}` },
          ]} />
        </Fold>
        {activation?.detail ? <p className="text-muted-foreground">{activation.detail}</p> : null}
      </> : view.profiles.length > 0 ? (
        <label className="block space-y-1 text-muted-foreground"><span>Build</span><select className="tx-field h-8 w-full rounded-[10px] bg-background px-2.5 text-body text-foreground outline-none" value={profile} disabled={busy || !supported} onChange={(event) => { setProfile(event.target.value); key.current = null; setConfirmed(false); }}>{view.profiles.map((item) => <option key={item.id} value={item.id}>{item.id} · {item.architecture}</option>)}</select></label>
      ) : null}
      {!record || action ? consent(action === "reconcile" ? "Only look at the original installation, and let go of it if it finished. Install nothing again."
        : action === "deliver" ? "Install this build in this one account. Starting it and signing in stay separate."
        : "Look at the container’s own account and prepare this build for it.", !supported) : null}
      {!record ? <Button size="sm" busy={busy && confirmed} disabled={busy || !supported || !confirmed || !profile} onClick={() => void run("prepare")}>Prepare Linux tools</Button>
        : action ? <Button size="sm" disabled={busy || !supported || !originalProfile || !account || !confirmed} onClick={() => void run(action)}>{action === "prepare" ? "Finish preparing" : action === "deliver" ? "Install Linux tools" : "Check the original installation"}</Button> : null}
    </> : null}
    {installed ? <div className="space-y-2" role="group" aria-label="Start the Linux tools">
      {!activationSupported ? <p role="status" className="text-muted-foreground">{view?.activation?.reason ?? "They can’t be started here yet."}</p> : null}
      {record.enrollment || activation?.status === "stopped" ? null : <>
        {consent("Go on with this installation, container and account only. You sign in yourself, inside the container.", !activationSupported)}
        <div className="flex flex-wrap gap-2">
          {!activation ? <Button size="sm" disabled={busy || !activationSupported || !originalProfile || !confirmed} onClick={() => void run("activate")}>Start Linux tools</Button> : <>
            {activation.status === "owned" ? <Button size="sm" disabled={busy || !activationSupported || !confirmed} onClick={() => void run("enroll")}>Verify and continue</Button> : null}
            <Button size="sm" variant={activation.status === "owned" ? "secondary" : "default"} disabled={busy || !activationSupported || !confirmed} onClick={() => void run("recoverActivation")}>Check the original start</Button>
            <Button size="sm" variant="ghost" disabled={busy || !activationSupported || !confirmed} onClick={() => void run("cancelActivation")}>Cancel the start</Button>
          </>}
        </div>
      </>}
    </div> : null}
    <div><Button size="sm" variant={view ? "ghost" : "secondary"} className={view ? "-ms-2.5" : undefined} disabled={busy} onClick={() => void run("inspect")}>{view ? "Check again" : "Check the installation"}</Button></div>
    {error ? <InlineError>{error}</InlineError> : null}
  </section>;
}
