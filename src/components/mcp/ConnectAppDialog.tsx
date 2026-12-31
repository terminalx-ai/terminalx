import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, RefreshCw } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { Notice, StateWord, Steps } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { externalMcp, type ExternalMcpStatusView } from "@/lib/externalMcp";
import { refreshExternalMcpStatus, setExternalMcpStatus, useExternalMcpStatus } from "@/lib/externalMcpStatus";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { hostFamily } from "@/lib/platform";
import {
  accessWords, chooseAccess, closeConnectDialog, expectSignIn, CLOUDFLARED_INSTALL_URL, cloudflaredInstallCommand, FIRST_REQUEST, isLocalApp, LOCAL_APPS, outsideAppInfo, outsideApps,
  useConnectDialog, WEB_APPS, webAppStep, type LocalAppId, type LocalAppView, type OutsideAppId, type OutsideAppInfo, type WebAppId,
} from "@/lib/outsideApps";
import { AccessChoice } from "./AccessChoice";

/** “Use TerminalX in another app”, from the command palette or Settings → MCP servers. */
export function ConnectAppHost() {
  const { open, app } = useConnectDialog();
  if (!open) return null;
  return <ConnectAppDialog start={app} />;
}

type Stage = { at: "choose" } | { at: "local"; view: LocalAppView } | { at: "web"; app: WebAppId; since: number };

function ConnectAppDialog({ start }: { start: OutsideAppId | null }) {
  const { access } = useConnectDialog();
  const status = useExternalMcpStatus();
  const [apps, setApps] = useState<LocalAppView[] | null>(null);
  const [chosen, setChosen] = useState<OutsideAppId | null>(start);
  const [stage, setStage] = useState<Stage>({ at: "choose" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(async () => {
    try {
      const next = await outsideApps.list();
      setApps(next);
      setChosen((now) => now ?? next.find((view) => view.installed && view.connection === "none")?.app ?? next.find((view) => view.installed)?.app ?? "chatgptWeb");
    } catch (e) {
      setApps([]);
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => { void read(); }, [read]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await work(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  const connect = () => run(async () => {
    if (!chosen) return;
    if (!isLocalApp(chosen)) { setStage({ at: "web", app: chosen, since: Math.floor(Date.now() / 1000) }); return; }
    const view = await outsideApps.connect(chosen, access);
    setStage({ at: "local", view });
    void read();
  });
  const disconnect = (app: LocalAppId) => run(async () => { await outsideApps.disconnect(app); setStage({ at: "choose" }); await read(); });

  // Return connects as soon as there is something to connect, so the whole way needs no mouse.
  const button = useRef<HTMLButtonElement>(null);
  const ready = apps !== null && stage.at === "choose";
  useEffect(() => { if (ready) button.current?.focus(); }, [ready]);

  const view = apps?.find((row) => row.app === chosen);
  const connected = view?.connection === "connected" || view?.connection === "outdated";
  return (
    <Dialog open onOpenChange={(open) => { if (!open) closeConnectDialog(); }}>
      <DialogContent width="max-w-[34rem]" layout="pinned" data-testid="connect-app" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{stage.at === "choose" ? "Use TerminalX in another app" : stage.at === "local" ? `${outsideAppInfo(stage.view.app).name} can use TerminalX` : `Connect ${outsideAppInfo(stage.app).name}`}</DialogTitle>
          <DialogDescription>{stage.at === "web"
            ? "Three steps, the first by itself."
            : stage.at === "local" ? `${accessWords(stage.view.access)}. You can change that here at any time.`
            : "Ask for something there, and it starts agents here, follows them and brings back what they say."}</DialogDescription>
        </DialogHeader>

        {stage.at === "choose" && <>
          <DialogScrollArea aria-label="App and access" className="flex flex-col gap-4 p-0.5">
            <AppCards chosen={chosen} onChoose={(id) => { setChosen(id); setError(null); }} state={(id) => <LocalState view={apps?.find((row) => row.app === id)} />} groups={[
              { label: "On this computer", apps: LOCAL_APPS.filter((app) => apps?.find((row) => row.app === app.id)?.installed) },
              { label: "On the web and your phone", apps: WEB_APPS },
            ]} />
            <AccessChoice access={access} onChange={chooseAccess} disabled={busy} />
            {error && <Notice tone="failed"><span className="break-words text-foreground">{error}</span></Notice>}
          </DialogScrollArea>
          <DialogFooter>
            {view && connected && <Button variant="ghost" disabled={busy} onClick={() => void disconnect(view.app)} className="me-auto">Disconnect</Button>}
            {/* A Return still held down from the command palette is not a press of this button. */}
            <Button ref={button} variant="accent" busy={busy} disabled={!chosen || apps === null} onKeyDown={(event) => { if (event.repeat) event.preventDefault(); }} onClick={() => void connect()}>{connected ? "Connect again" : "Connect"}</Button>
          </DialogFooter>
        </>}

        {stage.at === "local" && <>
          <p className="text-body text-foreground">{outsideAppInfo(stage.view.app).afterwards}</p>
          <TryThis />
          <DialogFooter><Button variant="accent" onClick={closeConnectDialog}>Done</Button></DialogFooter>
        </>}

        {stage.at === "web" && <WebSteps app={stage.app} since={stage.since} status={status} onBack={() => setStage({ at: "choose" })} />}
      </DialogContent>
    </Dialog>
  );
}

function LocalState({ view }: { view?: LocalAppView }) {
  if (view?.connection === "connected") return <StateWord tone="done">Connected</StateWord>;
  if (view?.connection === "outdated") return <StateWord tone="attention">Connect again</StateWord>;
  return null;
}

/** All apps in one choice, under two headings; the arrow keys go through all of them. */
function AppCards({ groups, chosen, onChoose, state }: { groups: { label: string; apps: readonly OutsideAppInfo[] }[]; chosen: OutsideAppId | null; onChoose: (id: OutsideAppId) => void; state: (id: OutsideAppId) => ReactNode }) {
  const cards = useRef(new Map<OutsideAppId, HTMLButtonElement>());
  const order = groups.flatMap((group) => group.apps.map((app) => app.id));
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = order[(order.indexOf(chosen ?? order[0]!) + step + order.length) % order.length]!;
    onChoose(next);
    cards.current.get(next)?.focus();
  };
  return (
    <div role="radiogroup" aria-label="App" className="flex flex-col gap-4" onKeyDown={move}>
      {groups.filter((group) => group.apps.length > 0).map((group) => (
        <div key={group.label} role="group" aria-label={group.label}>
          <p className="mb-2 text-support text-muted-foreground">{group.label}</p>
          <div className="grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2">
            {group.apps.map((app) => {
              const on = app.id === chosen;
              return (
                <button key={app.id} ref={(node) => { if (node) cards.current.set(app.id, node); else cards.current.delete(app.id); }} type="button" role="radio" aria-checked={on} tabIndex={on || (!chosen && app.id === order[0]) ? 0 : -1} onClick={() => onChoose(app.id)}
                  className={cn("tx-control flex h-11 min-w-0 items-center gap-2.5 rounded-[11px] px-3 text-start text-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/45", on && "ring-2 ring-accent")}>
                  <AgentMark id={app.mark} decorative className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{app.name}</span>
                  {state(app.id)}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function CopyLine({ text, what, mono = false }: { text: string; what: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="tx-notice flex items-start gap-2 rounded-xl py-2 ps-3.5 pe-2">
      <p className={cn("min-w-0 flex-1 py-1 text-body break-words text-foreground", mono && "font-mono break-all")}>{text}</p>
      <Button variant="ghost" size="icon-xs" aria-label={`Copy the ${what}`} onClick={() => void copyText(text).then(() => setCopied(true), console.error)}><CopySwap copied={copied} /></Button>
    </div>
  );
}

function TryThis() {
  return (
    <div className="mt-4">
      <p className="mb-1.5 text-support text-muted-foreground">Then ask it something, for example</p>
      <CopyLine text={FIRST_REQUEST} what="request" />
    </div>
  );
}

function WebSteps({ app, since, status, onBack }: { app: WebAppId; since: number; status: ExternalMcpStatusView | null; onBack: () => void }) {
  const [address, setAddress] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const asked = useRef(false);
  const missing = status !== null && !status.cloudflaredAvailable && !status.settings.publicUrl;

  const start = useCallback(async () => {
    setWorking(true);
    setError(null);
    try {
      const next = await externalMcp.goOnline();
      setExternalMcpStatus(next);
      setAddress(next.effectiveUrl ?? null);
    } catch (e) {
      setError(errorMessage(e));
      void refreshExternalMcpStatus();
    } finally {
      setWorking(false);
    }
  }, []);
  useEffect(() => {
    if (status === null || missing || asked.current) return;
    asked.current = true;
    void start();
  }, [status, missing, start]);

  const connected = status?.authorizedClients.find((client) => client.createdAt >= since) ?? null;
  const name = outsideAppInfo(app).name;
  const step = webAppStep(app, address ?? "");
  // Leaving these steps ends the wait: a sign-in that comes later starts with the least access.
  useEffect(() => () => expectSignIn(null), []);
  const go = async () => {
    setError(null);
    expectSignIn(app);
    try {
      if (step.copies) await copyText(step.copies.text);
      if (step.link) await (step.link.startsWith("https://") ? openExternalWebUrl(step.link) : openUrl(step.link));
      setOpened(true);
    } catch (e) {
      setError(step.copies ? `${name} could not be opened. The ${step.copies.what} is copied, so open it yourself and paste it there.` : errorMessage(e));
      setOpened(true);
    }
  };

  if (connected) return <>
    <p className="flex items-center gap-2 text-body text-foreground"><Check aria-hidden className="size-4 text-add" />{connected.clientName} is connected.</p>
    <TryThis />
    {status?.tunnelRunning && <p className="mt-3 text-support text-muted-foreground">The address lasts until you quit TerminalX. After that, connect the app again from here.</p>}
    <DialogFooter><Button variant="accent" onClick={closeConnectDialog}>Done</Button></DialogFooter>
  </>;

  const install = cloudflaredInstallCommand(hostFamily);
  return <>
    <Steps steps={[
      {
        id: "address", title: "Get an address", state: address ? "done" : error && !working ? "failed" : "now",
        note: address ? undefined : missing ? undefined : working ? "A new address takes a minute or two until it works everywhere." : undefined,
        content: missing ? (
          <div className="flex flex-col gap-2.5">
            <p className="text-support text-muted-foreground">{name} runs elsewhere, so it needs an https:// address to reach this computer. Cloudflare’s free tool makes one, without an account. It is not installed yet.</p>
            {install ? <CopyLine text={install} what="command" mono /> : <div><Button variant="outline" onClick={() => void openExternalWebUrl(CLOUDFLARED_INSTALL_URL).catch(console.error)}>How to install cloudflared</Button></div>}
            <div><Button variant="outline" onClick={() => void refreshExternalMcpStatus()}><RefreshCw aria-hidden />I have installed it</Button></div>
          </div>
        ) : error && !working ? (
          <div className="flex flex-col items-start gap-2.5"><p role="alert" className="text-body break-words text-destructive">{error}</p><Button variant="outline" onClick={() => void start()}>Try again</Button></div>
        ) : <StateWord tone="working" live>{status?.tunnelRunning ? "Waiting until it answers" : "Making it"}</StateWord>,
      },
      {
        id: "add", title: `Add it in ${name}`, state: !address ? "later" : opened ? "done" : "now",
        content: address ? (
          <div className="flex flex-col gap-2.5">
            <p className="text-support text-muted-foreground">{step.how}</p>
            {app === "other" && <CopyLine text={address} what="address" mono />}
            <div><Button variant="accent" onClick={() => void go()}>{step.button}</Button></div>
          </div>
        ) : undefined,
      },
      {
        id: "approve", title: "Let it in here", state: opened ? "now" : "later",
        content: (
          <div className="flex flex-col gap-2.5">
            {error && <p role="alert" className="text-body text-destructive">{error}</p>}
            <p className="text-support text-muted-foreground">{step.how} A page then shows a number, and TerminalX asks you for it.</p>
            {address && <CopyLine text={step.copies?.text ?? address} what={step.copies?.what ?? "address"} mono={step.copies?.what !== "message"} />}
            <StateWord tone="working" live>Waiting for the sign-in</StateWord>
          </div>
        ),
      },
    ]} />
    <DialogFooter><Button variant="ghost" onClick={onBack}>Back</Button></DialogFooter>
  </>;
}
