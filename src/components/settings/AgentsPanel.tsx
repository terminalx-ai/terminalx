import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { secretStoreShort, secretStoreWord } from "@/lib/platform";
import { invoke } from "@tauri-apps/api/core";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, ExternalLink, Eye, EyeOff, KeyRound, RefreshCw, ServerCog, SquareTerminal, Terminal, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentMark } from "@/components/AgentMark";
import { AgentSetup } from "@/components/session/AgentSetup";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useSettingsLeaveGuard } from "./settingsLeaveGuard";
import { useAgentReadiness, type AgentReadiness } from "@/lib/agentReadiness";
import { compareAgentVersions } from "@/lib/agentVersion";
import { setupActive, useAgentSetupFlow, type AgentSetupFlow } from "@/lib/agentSetupFlow";
import {
  agentLogins, keepLine, KEY_PAGES, showAgentLoginNotice, tabsKeepingOlderLogin, takesApiKey, useAgentLogin,
  type AgentLoginStatus, type ShellKeyOffer,
} from "@/lib/agentLogins";
import { LOCAL_ACCOUNT, SAVED_KEY_ACCOUNT, takesAccounts } from "@/lib/agentAccounts";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { refreshHarnesses } from "@/lib/sessions";
import type { HarnessInfo } from "@/types/session";
import { addedAccounts, AgentAccountsSection, useAgentAccountsView } from "./AgentAccounts";
import { PairedMachineAuthBanner } from "./PairedMachineAuthBanner";
import { isRemoteAuthRelayCli } from "@/lib/remoteAuthRelay";
import { AgentConfigFileRow, AgentExecutableRow, shortPath } from "./AgentExecutable";
import { OpenCodeAgent } from "./OpenCodeAgent";
import { AntigravityAgent } from "./AntigravityAgent";
import { AcpRegistryButton, AddAcpAgentButton, CustomAgentDetails, isCustomAgent } from "./CustomAcpAgents";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { RegisteredSetting } from "./settingsRegistry";

const BADGES: Record<AgentReadiness["state"], string> = {
  missing: "Not installed",
  signed_out: "Sign in required",
  ready: "Signed in",
  unknown: "Login not checked",
};

/** A custom ACP agent has no sign-in TerminalX knows of: only whether its program is there. */
const CUSTOM_BADGES: Record<AgentReadiness["state"], string> = {
  missing: "Program not found",
  signed_out: "Sign in required",
  ready: "Program found",
  unknown: "Not checked",
};

/** The badge while a setup run is under way or has stopped (PRO-152). */
function runBadge(flow: AgentSetupFlow): string {
  if (flow.phase === "running") return flow.step === "install" ? "Installing…" : "Signing in…";
  if (flow.phase === "checking") return "Checking…";
  return "Setup did not finish";
}

const PLANS: Record<string, string> = {
  free: "Free", pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise", plus: "Plus", business: "Business", edu: "Edu", go: "Go", api: "API",
};

/** "Claude Max", "ChatGPT Pro": the subscription a ready login is on, as far as the CLI says. */
function subscriptionName(harness: string, readiness: AgentReadiness | null): string | null {
  if (readiness?.state !== "ready") return null;
  if (readiness.loginMethod === "API key") return "API key";
  const brand = harness === "claude" ? "Claude" : harness === "codex" ? "ChatGPT" : null;
  const plan = readiness.plan ? PLANS[readiness.plan] : null;
  if (!brand) return readiness.loginMethod ?? null;
  return plan ? `${brand} ${plan}` : `${brand} account`;
}

/** What the agent's own (subscription) login says, also while a saved key stands in for it. */
function ownLogin(readiness: AgentReadiness | null): AgentReadiness | null {
  return readiness?.ownLogin ? { ...readiness, ...readiness.ownLogin, ownLogin: null } : readiness;
}

/** What the subscription choice is called for each agent that has one. */
const SUBSCRIPTION: Record<string, { title: string; hint: string; again: string; short: string }> = {
  claude: { title: "Claude subscription", hint: "claude /login", again: "your Claude login", short: "your Claude subscription" },
  codex: { title: "ChatGPT", hint: "codex login", again: "your ChatGPT login", short: "ChatGPT" },
};

const KEY_LABEL: Record<string, string> = { claude: "Anthropic API key", codex: "OpenAI API key" };
const KEY_PLACEHOLDER: Record<string, string> = { claude: "sk-ant-…", codex: "sk-proj-…" };

function relative(at: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}


function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The agents TerminalX runs on this Mac, one tab each: install, sign-in, and which login new tabs use (PRO-306). */
export function AgentsPanel({ harnesses, checkRun, busy, onRecheck }: {
  harnesses: HarnessInfo[];
  checkRun: number;
  busy: boolean;
  onRecheck: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<Record<string, { value: AgentReadiness | null; checking: boolean; refresh: () => Promise<unknown> }>>({});
  const [logins, setLogins] = useState<Record<string, AgentLoginStatus | null>>({});
  const [scrollEdge, setScrollEdge] = useState({ left: false, right: false });
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const heard = useCallback((id: string, value: AgentReadiness | null, checking: boolean, refresh: () => Promise<unknown>) => {
    setReadiness((before) => before[id]?.value === value && before[id]?.checking === checking && before[id]?.refresh === refresh ? before : { ...before, [id]: { value, checking, refresh } });
  }, []);
  const loginHeard = useCallback((id: string, status: AgentLoginStatus | null) => setLogins((before) => before[id] === status ? before : { ...before, [id]: status }), []);
  const customOn = useExperimentalSettings()?.customAgents === true;
  const current = harnesses.find((harness) => harness.id === selected) ?? harnesses[0];

  const syncScrollEdge = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollEdge((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    syncScrollEdge();
    const frame = requestAnimationFrame(syncScrollEdge);
    const el = tabListRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(frame);
    }
    const observer = new ResizeObserver(syncScrollEdge);
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [syncScrollEdge, harnesses.length]);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const canLeft = el.scrollLeft > 0;
      const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      if ((event.deltaY > 0 && canRight) || (event.deltaY < 0 && canLeft)) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [harnesses.length]);

  const scrollTabsBy = useCallback((delta: number) => {
    const el = tabListRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: "smooth" });
  }, []);

  const selectHarness = useCallback((id: string) => {
    setSelected(id);
    requestAnimationFrame(() => {
      const btn = tabListRef.current?.querySelector<HTMLElement>(`[data-harness-tab="${CSS.escape(id)}"]`);
      btn?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "smooth" });
    });
  }, []);

  if (!current) return <p className="text-xs text-faint">Looking for agents…</p>;
  const hasOverflow = scrollEdge.left || scrollEdge.right;
  const maskStyle = scrollEdge.left && scrollEdge.right
    ? { maskImage: "linear-gradient(to right, transparent, black 20px, black calc(100% - 20px), transparent)", WebkitMaskImage: "linear-gradient(to right, transparent, black 20px, black calc(100% - 20px), transparent)" }
    : scrollEdge.right
      ? { maskImage: "linear-gradient(to right, black calc(100% - 24px), transparent)", WebkitMaskImage: "linear-gradient(to right, black calc(100% - 24px), transparent)" }
      : scrollEdge.left
        ? { maskImage: "linear-gradient(to right, transparent, black 20px)", WebkitMaskImage: "linear-gradient(to right, transparent, black 20px)" }
        : undefined;

  return <div>
    {harnesses.map((harness) => <Probe key={`${harness.id}:${checkRun}`} id={harness.id} onChange={heard} />)}
    <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
      <AcpRegistryButton onSelectBuiltIn={selectHarness} />
      {customOn && <AddAcpAgentButton onAdded={selectHarness} />}
      <Button size="xs" variant="ghost" className="text-xs" disabled={busy} onClick={onRecheck}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Re-check
      </Button>
    </div>
    <div className="mt-1 flex items-start gap-1 border-b border-hairline">
      {hasOverflow && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Scroll agents left"
          disabled={!scrollEdge.left}
          className="mt-1.5 shrink-0 text-muted-foreground disabled:opacity-30"
          onClick={() => scrollTabsBy(-240)}
        >
          <ChevronLeft className="size-3.5" />
        </Button>
      )}
      <div
        ref={tabListRef}
        role="tablist"
        aria-label="Agents"
        onScroll={syncScrollEdge}
        style={maskStyle}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-5 overflow-x-auto overflow-y-hidden scrollbar-thin",
          hasOverflow && "pb-1.5",
        )}
      >
        {harnesses.map((harness) => <AgentTabButton key={harness.id} harness={harness} selected={harness.id === current.id}
          readiness={readiness[harness.id]} login={logins[harness.id] ?? null} onSelect={() => selectHarness(harness.id)} />)}
      </div>
      {hasOverflow && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Scroll agents right"
          disabled={!scrollEdge.right}
          className="mt-1.5 shrink-0 text-muted-foreground disabled:opacity-30"
          onClick={() => scrollTabsBy(240)}
        >
          <ChevronRight className="size-3.5" />
        </Button>
      )}
    </div>
    <div role="tabpanel" aria-label={current.name} key={current.id}>
      <AgentTab harness={current} checkRun={checkRun} readiness={readiness[current.id]} onLogin={loginHeard} />
    </div>
  </div>;
}

/** One readiness probe per agent, shared by its tab and its badge. */
function Probe({ id, onChange }: { id: string; onChange: (id: string, value: AgentReadiness | null, checking: boolean, refresh: () => Promise<unknown>) => void }) {
  const { value, checking, refresh } = useAgentReadiness(id, true);
  useEffect(() => { onChange(id, value, checking, refresh); }, [id, value, checking, refresh, onChange]);
  return null;
}

function AgentTabButton({ harness, selected, readiness, login, onSelect }: {
  harness: HarnessInfo;
  selected: boolean;
  readiness?: { value: AgentReadiness | null; checking: boolean };
  login: AgentLoginStatus | null;
  onSelect: () => void;
}) {
  const flow = useAgentSetupFlow(harness.id);
  const run = setupActive(flow) ? flow : null;
  const usingKey = login?.mode === "api_key" && !!login.saved;
  const ready = !run && (usingKey ? login.verified?.ok !== false && !login.problem : readiness?.value?.state === "ready");
  const busy = readiness?.checking || run?.phase === "running" || run?.phase === "checking";
  const state = run ? runBadge(run) : busy ? "Checking…" : usingKey ? "Using an API key" : (isCustomAgent(harness.id) ? CUSTOM_BADGES : BADGES)[readiness?.value?.state ?? "unknown"];
  return <button type="button" role="tab" data-harness-tab={harness.id} aria-selected={selected} aria-label={`${harness.name}: ${state}`} title={state} onClick={onSelect}
    className={cn("flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
      selected ? "border-accent font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
    <AgentMark id={harness.id} className="size-3.5" decorative />
    {harness.name}
    {busy ? <ProcessingMark decorative className="size-3 text-faint" /> : ready ? <Check aria-hidden className="size-3 text-add" /> : <CircleAlert aria-hidden className="size-3 text-faint" />}
  </button>;
}

function AgentTab({ harness, checkRun, readiness, onLogin }: {
  harness: HarnessInfo;
  checkRun: number;
  readiness?: { value: AgentReadiness | null; checking: boolean; refresh: () => Promise<unknown> };
  onLogin: (id: string, status: AgentLoginStatus | null) => void;
}) {
  const value = readiness?.value ?? null;
  const checking = readiness?.checking ?? true;
  const recheck = () => { void refreshHarnesses().then(() => readiness?.refresh()).catch(() => readiness?.refresh()); };
  if (harness.id === "opencode") {
    return (
      <>
        <OpenCodeAgent harness={harness} readiness={value} checking={checking} recheck={recheck} />
        <PairedMachineAuthBanner harness="opencode" agentName={harness.name} onAuthenticated={recheck} />
      </>
    );
  }
  if (harness.id === "antigravity") {
    return (
      <>
        <AntigravityAgent harness={harness} readiness={value} checking={checking} recheck={recheck} />
        <PairedMachineAuthBanner harness="antigravity" agentName={harness.name} onAuthenticated={recheck} />
      </>
    );
  }
  if (takesApiKey(harness.id)) return <KeyedAgent harness={harness} checkRun={checkRun} readiness={value} checking={checking} refresh={readiness?.refresh} recheck={recheck} onLogin={onLogin} />;
  const custom = isCustomAgent(harness.id);
  return <div className="mt-4 flex flex-col gap-5">
    <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
      <StatusLine dot={value?.state === "ready" ? "ok" : checking ? "busy" : "off"} onRefresh={recheck} refreshing={checking}>
        {checking ? "Checking…" : custom ? CUSTOM_BADGES[value?.state ?? "unknown"] : BADGES[value?.state ?? "unknown"]}
      </StatusLine>
      {!custom && <Details rows={[
        ["Version", value?.version ?? null],
        ["Login", value?.state === "ready" ? (value.loginMethod ?? "Local login found") : null],
        ["Executable", harness.path ? <Mono>{shortPath(harness.path)}</Mono> : null],
      ]} />}
    </div>
    {/* A custom ACP agent (Settings → Experimental): its own program, arguments and variables, with Edit and Remove. */}
    {custom ? <CustomAgentDetails harness={harness} /> : <>
      {value?.state !== "ready" && <div><AgentSetup harness={harness} value={value} checking={checking} onRefresh={recheck} headless /></div>}
      {isRemoteAuthRelayCli(harness.id) && (
        <PairedMachineAuthBanner harness={harness.id} agentName={harness.name} onAuthenticated={recheck} />
      )}
      <AgentFiles harness={harness} onChanged={recheck} />
    </>}
  </div>;
}

/** What each agent's own settings file is called on its row (10.01, 10.02). */
const CONFIG_TITLES: Record<string, string> = { claude: "Claude settings file", codex: "Codex config", cursor: "Cursor settings file" };

/** The program an agent runs as and its own settings file (PRO-157). A change re-checks the agent. */
function AgentFiles({ harness, onChanged }: { harness: HarnessInfo; onChanged: () => void }) {
  return (
    <section aria-label="Agent Setup & Executable" data-testid="agent-files">
      <h3 className="mb-2 text-xs font-medium text-foreground">Agent Setup &amp; Executable</h3>
      <div className="overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
        <RegisteredSetting setting="agents.executable" instance={harness.id}>
          <div><AgentExecutableRow harness={harness.id} agentName={harness.name} onChanged={onChanged} inCard /></div>
        </RegisteredSetting>
        <RegisteredSetting setting="agents.settingsFile" instance={harness.id}>
          <div><AgentConfigFileRow harness={harness.id} title={CONFIG_TITLES[harness.id] ?? `${harness.name} settings file`} inCard last /></div>
        </RegisteredSetting>
      </div>
    </section>
  );
}

/** Claude Code and Codex: a subscription login or an API key kept in the Keychain. */
function KeyedAgent({ harness, checkRun, readiness, checking, refresh, recheck, onLogin }: {
  harness: HarnessInfo;
  checkRun: number;
  readiness: AgentReadiness | null;
  checking: boolean;
  refresh?: () => Promise<unknown>;
  recheck: () => void;
  onLogin: (id: string, status: AgentLoginStatus | null) => void;
}) {
  const login = useAgentLogin(harness.id);
  const status = login.status;
  const flow = useAgentSetupFlow(harness.id);
  const [choice, setChoice] = useState<"subscription" | "api_key" | null>(null);
  // #980: read again at every sign-in change, which can move the default account.
  const accounts = useAgentAccountsView(takesAccounts(harness.id) ? harness.id : null, status);
  useEffect(() => {
    if (checkRun === 0) return;
    void login.refresh();
    void accounts.reload();
  }, [checkRun]); // eslint-disable-line react-hooks/exhaustive-deps
  const [offer, setOffer] = useState<ShellKeyOffer | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | "import" | "mode" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { onLogin(harness.id, status); }, [harness.id, status, onLogin]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // The login shell is asked once the page knows there is no key saved here,
  // not again at every later status (it starts the person's shell).
  const saved = status?.saved;
  const askShell = !!status && !saved;
  useEffect(() => {
    if (!askShell) { setOffer(null); return; }
    let live = true;
    agentLogins.shellOffer(harness.id).then((found) => live && setOffer(found)).catch(() => live && setOffer(null));
    return () => { live = false; };
  }, [harness.id, askShell]);
  // An added account as the default (#980): neither This Mac's login nor the saved key is what new tabs use.
  const defaultAccount = accounts.view?.defaultAccount;
  const addedDefault = !!defaultAccount && defaultAccount !== LOCAL_ACCOUNT && defaultAccount !== SAVED_KEY_ACCOUNT && addedAccounts(accounts.view).some((account) => account.id === defaultAccount);
  const chosen = choice ?? (addedDefault ? null : status?.mode === "api_key" && saved ? "api_key" : "subscription");
  const usingKey = status?.mode === "api_key" && !!saved;
  const subscription = SUBSCRIPTION[harness.id];

  const act = async <T,>(what: NonNullable<typeof busy>, work: () => Promise<T>): Promise<T | null> => {
    setBusy(what);
    setError(null);
    try { return await work(); }
    catch (e) { setError(errorMessage(e)); return null; }
    finally { setBusy(null); }
  };
  const verify = async () => {
    const result = await act("verify", () => agentLogins.verify(harness.id));
    if (result) await login.refresh();
  };
  const saveKey = async (key: string) => {
    const next = await act("save", () => agentLogins.saveKey(harness.id, key));
    if (!next) return false;
    login.take(next);
    setChoice(null);
    const stale = await tabsKeepingOlderLogin(harness.id);
    showAgentLoginNotice({
      harness: harness.id, kind: "saved", stale,
      title: `API key saved to ${secretStoreShort}`,
      body: [`New ${harness.name} tabs use it.`, keepLine(stale.length)].filter(Boolean).join(" "),
    });
    // Readiness counts a key in use (PRO-306): every view that asks it hears the change.
    void refresh?.();
    void verify();
    return true;
  };
  const importKey = async () => {
    const next = await act("import", () => agentLogins.importShell(harness.id));
    if (!next) return;
    login.take(next);
    setChoice(null);
    const stale = await tabsKeepingOlderLogin(harness.id);
    showAgentLoginNotice({
      harness: harness.id, kind: "imported", stale,
      title: `Imported ${next.variable} from your shell environment`,
      body: [`${harness.name} uses it in new tabs. Switch back to ${subscription.short} any time.`, keepLine(stale.length)].filter(Boolean).join(" "),
    });
    void refresh?.();
    void verify();
  };
  const removeKey = async () => {
    const next = await act("remove", () => agentLogins.removeKey(harness.id));
    if (!next) return;
    login.take(next);
    setChoice(null);
    const after = await (refresh?.() as Promise<AgentReadiness | null> | undefined);
    const name = subscriptionName(harness.id, after ?? null);
    const signedIn = after?.state === "ready";
    const stale = await tabsKeepingOlderLogin(harness.id);
    showAgentLoginNotice({
      // Explain retained logins without offering to restart tabs after removal.
      harness: harness.id, kind: "removed", stale: [],
      title: signedIn ? `API key removed · ${harness.name} uses ${subscription.again} again` : `API key removed · ${harness.name} needs a sign-in`,
      body: [signedIn
        ? `Deleted from ${secretStoreShort}. New tabs sign in with ${[name, after?.account].filter(Boolean).length === 2 ? `${name} (${after?.account})` : name ?? subscription.again}.`
        : `Deleted from ${secretStoreShort}. Sign in to ${harness.name} below to start new tabs.`,
        keepLine(stale.length),
        stale.length ? "Usage in these tabs may still be billed to their current login." : "",
        "This does not revoke the key with your provider.",
      ].filter(Boolean).join(" "),
    });
  };
  const choose = async (mode: "subscription" | "api_key") => {
    if (mode === chosen) return;
    if (mode === "api_key" && !saved) { setChoice("api_key"); return; }
    setChoice(null);
    const next = await act("mode", () => agentLogins.setMode(harness.id, mode));
    if (next) { login.take(next); void refresh?.(); }
  };
  const dismissOffer = async () => {
    await act("import", () => agentLogins.dismissShell(harness.id));
    setOffer(null);
  };

  const keyField = <KeyField harness={harness} status={status} busy={busy} onSave={saveKey} onRemove={() => void removeKey()} />;
  const shellNote = saved?.fromShell ? <ShellNote>
    Found in your login shell{saved.fromShell.file ? <> (<span className="font-mono text-xs">{saved.fromShell.file}</span>)</> : null}. A copy is now in {secretStoreShort}, so it works without {saved.fromShell.file ? "that file" : "it"}.
  </ShellNote> : null;
  const offerNote = offer && !saved ? <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-faint">
    <ShellBadge />
    <span className="min-w-0">Found <span className="font-mono text-xs">{offer.variable}</span> in your login shell{offer.file ? <> (<span className="font-mono text-xs">{offer.file}</span>)</> : null}. Copy it to {secretStoreShort} so new tabs use it without that file?</span>
    <span className="flex gap-1.5">
      <Button size="xs" variant="outline" className="shrink-0 whitespace-nowrap text-xs" disabled={!!busy} onClick={() => void importKey()}>
        {busy === "import" ? <ProcessingMark size="icon" tone="current" decorative /> : null} Import to {secretStoreShort}
      </Button>
      <Button size="xs" variant="ghost" className="shrink-0 whitespace-nowrap text-xs" disabled={!!busy} onClick={() => void dismissOffer()}>Don&apos;t import</Button>
    </span>
  </div> : null;

  const own = ownLogin(readiness);
  const latest = useLatestVersion(harness.id, readiness?.version ?? null);
  const statusLine = usingKey ? <KeyStatus status={status!} verifying={busy === "verify"} now={now} />
    : flow && setupActive(flow) ? runBadge(flow) : checking ? "Checking…" : BADGES[own?.state ?? "unknown"];
  const dot = usingKey
    ? (status?.problem || status?.verified?.ok === false ? "bad" : status?.verified?.ok ? "ok" : "busy")
    : own?.state === "ready" ? "ok" : checking ? "busy" : "off";
  const loginRow = usingKey
    ? <>API key · {status!.variable} <span className="text-faint">· {secretStoreWord}{status?.baseUrl ? ` · ${hostOf(status.baseUrl)}` : ""}</span></>
    : own?.state === "ready" ? [subscriptionName(harness.id, own), own.account].filter(Boolean).join(" · ") || "Local login found"
    : own?.state === "signed_out" ? "None · sign in required" : null;
  const needsSetup = !usingKey && (own?.state === "missing" || own?.state === "signed_out" || own?.state === "unknown" || setupActive(flow));

  return <div className="mt-4 flex flex-col gap-5">
    <section aria-label="Sign-in">
      {harness.id === "codex"
        ? <CodexChoice harness={harness} status={status} readiness={own} chosen={chosen} usingKey={usingKey} onChoose={(mode) => void choose(mode)} busy={busy}
            keyArea={<>{keyField}{shellNote}</>} onBaseUrl={async (url) => { const next = await act("mode", () => agentLogins.setBaseUrl(harness.id, url)); if (next) { login.take(next); if (next.saved) void verify(); } return !!next; }} />
        : <>
          <h3 className="mb-2 text-xs font-medium text-foreground" id={`${harness.id}-sign-in`}>Sign-in</h3>
          <div role="radiogroup" aria-labelledby={`${harness.id}-sign-in`} className="grid grid-cols-2 gap-2.5">
            <ChoiceCard selected={chosen === "subscription"} icon={<SquareTerminal />} title={subscription.title} hint={subscription.hint} disabled={!!busy} onSelect={() => void choose("subscription")} />
            <ChoiceCard selected={chosen === "api_key"} icon={<KeyRound />} title="API key" hint={status?.variable ?? "ANTHROPIC_API_KEY"} disabled={!!busy} onSelect={() => void choose("api_key")} />
          </div>
          {chosen === "api_key" && <div className="mt-3 rounded-xl border border-hairline bg-veil-card/40 px-4 py-3.5">
            <div className="mb-1.5 flex items-center text-xs font-medium text-foreground">
              {KEY_LABEL[harness.id]}
              <GetKey harness={harness.id} label="Get a key" />
            </div>
            {keyField}
            {!saved?.fromShell && <p className="mt-1.5 text-xs text-faint">Kept in {secretStoreShort}. TerminalX passes it to {harness.name} when a tab starts, in place of {status?.variable ?? "ANTHROPIC_API_KEY"}.</p>}
            {shellNote}
          </div>}
        </>}
      {offerNote}
      {(error || login.error) && <p role="alert" className="mt-2 text-xs text-destructive">{error ?? login.error}</p>}
    </section>

    <div>
      <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
        <StatusLine dot={dot} onRefresh={() => { recheck(); if (usingKey) void verify(); }} refreshing={checking || busy === "verify"}>{statusLine}</StatusLine>
        <Details rows={[
          ["Version", readiness?.version ? <VersionLine version={readiness.version} latest={latest} /> : null],
          ...(harness.id === "codex" ? [] : [["Login", loginRow] as [string, ReactNode]]),
          ...(harness.id === "claude" && own?.organization ? [["Organization", own.organization] as [string, ReactNode]] : []),
          ...(harness.id === "codex" && status?.config ? [["Config", <Mono key="config">{status.config}</Mono>] as [string, ReactNode]] : []),
          ["Executable", harness.path ? <Mono>{shortPath(harness.path)}</Mono> : null],
        ]} />
      </div>
      {needsSetup && <div className="mt-3"><AgentSetup harness={harness} value={own} checking={checking} onRefresh={recheck} headless /></div>}
    </div>

    {takesAccounts(harness.id) && <AgentAccountsSection harness={harness.id} agentName={harness.name} accounts={accounts} localReadiness={own} login={status}
      onChanged={() => { void login.refresh(); void refresh?.(); }} />}
    {isRemoteAuthRelayCli(harness.id) && (
      <PairedMachineAuthBanner
        harness={harness.id}
        agentName={harness.name}
        onAuthenticated={() => {
          void login.refresh();
          void refresh?.();
          recheck();
        }}
      />
    )}
    <AgentFiles harness={harness} onChanged={recheck} />
  </div>;
}

/** The latest release of an agent's CLI, asked once the installed version is known (PRO-377). */
function useLatestVersion(harness: string, version: string | null): string | null {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    if (!version) return;
    let live = true;
    invoke<string | null>("agent_latest_version", { harness }).then((found) => live && setLatest(found ?? null)).catch(() => live && setLatest(null));
    return () => { live = false; };
  }, [harness, version]);
  return latest;
}

/** Show the version alone when release precedence is unknown. */
function VersionLine({ version, latest }: { version: string; latest: string | null }) {
  const comparison = latest === null ? null : compareAgentVersions(latest, version);
  const note = comparison === null ? null : comparison > 0 ? `${latest} available` : "up to date";
  return <>{version}{note && <span className="text-faint"> · {note}</span>}</>;
}

function KeyStatus({ status, verifying, now }: { status: AgentLoginStatus; verifying: boolean; now: number }) {
  if (status.problem) return <>Using an API key · {status.problem}</>;
  if (verifying) return <>Using an API key · checking…</>;
  if (!status.verified) return <>Using an API key · not checked yet</>;
  if (status.verified.ok) return <>Using an API key · verified {relative(status.verified.checkedAt, now)}</>;
  return <>Using an API key · not verified: {status.verified.reason ?? "the provider did not accept it"}</>;
}

function KeyField({ harness, status, busy, onSave, onRemove }: {
  harness: HarnessInfo;
  status: AgentLoginStatus | null;
  busy: string | null;
  onSave: (key: string) => Promise<boolean>;
  onRemove: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [shown, setShown] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const saved = status?.saved;
  useSettingsLeaveGuard(!saved && Boolean(draft.trim()));
  if (saved) {
    return <div className="flex gap-2">
      <div aria-label={`Saved ${KEY_LABEL[harness.id]}`} className="flex h-8 min-w-0 flex-1 items-center rounded-md border border-hairline bg-card px-2.5">
        <span className="truncate font-mono text-xs">{saved.masked}</span>
      </div>
      <span className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-muted px-3 text-xs text-add"><Check className="size-3.5" />Saved</span>
      <Button size="sm" variant="ghost" className="shrink-0 whitespace-nowrap text-muted-foreground" disabled={!!busy} onClick={() => setConfirmRemove(true)}>
        {busy === "remove" ? <ProcessingMark size="icon" tone="current" decorative /> : <Trash2 />} Remove
      </Button>
      <ConfirmDialog
        open={confirmRemove}
        title={`Remove ${KEY_LABEL[harness.id]}?`}
        action="Remove"
        destructive
        busy={busy === "remove"}
        onAction={() => {
          setConfirmRemove(false);
          onRemove();
        }}
        onCancel={() => setConfirmRemove(false)}
      >
        New {harness.name} tabs will stop using this saved API key.
      </ConfirmDialog>
    </div>;
  }
  const save = async () => {
    if (busy || !draft.trim()) return;
    if (await onSave(draft)) { setDraft(""); setShown(false); }
  };
  return <div className="flex gap-2">
    <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-hairline bg-card px-2.5 focus-within:ring-2 focus-within:ring-ring/40">
      <input aria-label={KEY_LABEL[harness.id]} type={shown ? "text" : "password"} value={draft} autoComplete="off" spellCheck={false}
        placeholder={KEY_PLACEHOLDER[harness.id]} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
        className="min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-faint" />
      <button type="button" aria-label={shown ? "Hide the key" : "Show the key"} onClick={() => setShown(!shown)} className="text-faint hover:text-foreground">
        {shown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </button>
    </div>
    <Button size="sm" variant="outline" className="shrink-0 whitespace-nowrap" disabled={!!busy || !draft.trim()} onClick={() => void save()}>
      {busy === "save" ? <ProcessingMark size="icon" tone="current" decorative /> : null} Save
    </Button>
  </div>;
}

function ChoiceCard({ selected, icon, title, hint, disabled, onSelect }: { selected: boolean; icon: ReactNode; title: string; hint: string; disabled: boolean; onSelect: () => void }) {
  return <button type="button" role="radio" aria-checked={selected} disabled={disabled} onClick={onSelect}
    className={cn("relative grid h-[86px] place-items-center rounded-xl border text-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-default",
      selected ? "border-accent/50 bg-accent/[0.06]" : "border-hairline bg-veil-card/40 hover:bg-veil-raised/60")}>
    {selected && <CircleCheck aria-hidden className="absolute right-2.5 top-2.5 size-[15px] text-accent" />}
    <div>
      <span className={cn("inline-flex [&_svg]:size-[18px]", selected ? "text-foreground" : "text-muted-foreground")}>{icon}</span>
      <div className="mt-1 text-xs font-medium text-foreground">{title}</div>
      <div className="text-xs text-faint">{hint}</div>
    </div>
  </button>;
}

/** Codex: ChatGPT, an API key, or an OpenAI-compatible endpoint of one's own, in one list. */
function CodexChoice({ harness, status, readiness, chosen, usingKey, onChoose, busy, keyArea, onBaseUrl }: {
  harness: HarnessInfo;
  status: AgentLoginStatus | null;
  readiness: AgentReadiness | null;
  /** `null`: an added account is the default (#980). */
  chosen: "subscription" | "api_key" | null;
  /** New tabs use the saved key: the only login a custom provider applies to. */
  usingKey: boolean;
  onChoose: (mode: "subscription" | "api_key") => void;
  busy: string | null;
  keyArea: ReactNode;
  onBaseUrl: (url: string | null) => Promise<boolean>;
}) {
  const [custom, setCustom] = useState(false);
  const [url, setUrl] = useState(status?.baseUrl ?? "");
  useEffect(() => { setUrl(status?.baseUrl ?? ""); }, [status?.baseUrl]);
  const plan = readiness?.plan ? PLANS[readiness.plan] : null;
  const account = readiness?.state === "ready" ? [readiness.account, plan].filter(Boolean).join(" · ") : readiness?.state === "signed_out" ? "Not signed in" : "";
  const verified = status?.mode === "api_key" && status.saved && status.verified?.ok;
  return <>
    <h3 className="mb-2 text-xs font-medium text-foreground">Sign-in</h3>
    <div role="radiogroup" aria-label={`${harness.name} sign-in`} className="overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
      <button type="button" role="radio" aria-checked={chosen === "subscription"} disabled={!!busy} onClick={() => onChoose("subscription")}
        className="flex h-11 w-full items-center gap-2.5 border-b border-hairline px-4 text-left text-xs transition-colors outline-none hover:bg-veil-raised/40 focus-visible:bg-veil-card">
        <Radio on={chosen === "subscription"} /><span className="font-medium text-foreground">ChatGPT</span>{account && <span className="truncate text-xs text-muted-foreground">{account}</span>}
      </button>
      <div className={cn("flex h-11 items-center gap-2.5 px-4 text-xs transition-colors hover:bg-veil-raised/40", "border-b border-hairline")}>
        <button type="button" role="radio" aria-checked={chosen === "api_key"} disabled={!!busy} onClick={() => onChoose("api_key")}
          className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch text-left outline-none focus-visible:bg-veil-card">
          <Radio on={chosen === "api_key"} /><span className="font-medium text-foreground">API key</span>
          <span className="font-mono text-xs text-faint">{status?.variable ?? "OPENAI_API_KEY"}</span>
          {verified && <Check aria-label="Verified" className="size-3.5 text-add" />}
        </button>
        <GetKey harness={harness.id} label="Get key" />
      </div>
      {chosen === "api_key" && <div className="border-b border-hairline bg-accent/[.03] px-4 pb-3.5 pt-2">
        <div className="ml-[26px] grid gap-1.5">
          {keyArea}
          {/* An imported key has its shell note above, which says this already (PRO-377). */}
          {!status?.saved?.fromShell && <p className="text-xs text-faint">Kept in {secretStoreShort}. TerminalX passes it to Codex when a tab starts, in place of {status?.variable ?? "OPENAI_API_KEY"}.</p>}
        </div>
      </div>}
      <button type="button" aria-expanded={custom} onClick={() => setCustom(!custom)}
        className="flex h-11 w-full items-center gap-2.5 px-4 text-left text-xs transition-colors outline-none hover:bg-veil-raised/40 focus-visible:bg-veil-card">
        <ServerCog aria-hidden className="size-3.5 text-muted-foreground" />
        <span className="shrink-0 font-medium text-foreground">Custom provider</span>
        <span className="min-w-0 truncate text-xs text-faint">{status?.baseUrl ? (usingKey ? status.baseUrl : `${status.baseUrl} · not in use with ChatGPT`) : "Any OpenAI-compatible endpoint, set with OPENAI_BASE_URL"}</span>
        <ChevronRight aria-hidden className={cn("ml-auto size-3.5 shrink-0 text-faint transition-transform", custom && "rotate-90")} />
      </button>
      {custom && <div className="border-t border-hairline px-4 pb-3.5 pt-2.5">
        <div className="ml-[26px] grid gap-1.5">
          <label className="text-xs font-medium text-foreground" htmlFor="codex-base-url">Base URL</label>
          <div className="flex gap-2">
            <input id="codex-base-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://llm.example.com/v1" spellCheck={false}
              className="h-8 min-w-0 flex-1 rounded-lg border border-hairline bg-well px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
            <Button size="sm" variant="outline" className="shrink-0 whitespace-nowrap" disabled={!!busy || chosen !== "api_key" || !url.trim() || url.trim() === status?.baseUrl} onClick={() => void onBaseUrl(url)}>Save</Button>
            {status?.baseUrl && <Button size="sm" variant="ghost" className="shrink-0 whitespace-nowrap text-muted-foreground" disabled={!!busy} onClick={() => void onBaseUrl(null)}>Use OpenAI</Button>}
          </div>
          {chosen === "api_key"
            ? <p className="text-xs text-faint">Codex sends the API key above to this address instead of OpenAI&apos;s, as it would with OPENAI_BASE_URL.</p>
            : <p role="note" className="text-xs text-warning">A custom provider is used only with an API key: ChatGPT always signs in at OpenAI. Choose API key above to set one.</p>}
        </div>
      </div>}
    </div>
  </>;
}

function Radio({ on }: { on: boolean }) {
  return <span aria-hidden className={cn("grid size-4 shrink-0 place-items-center rounded-full border", on ? "border-accent" : "border-hairline-strong")}>
    {on && <span className="size-2 rounded-full bg-accent" />}
  </span>;
}

function GetKey({ harness, label }: { harness: string; label: string }) {
  const url = KEY_PAGES[harness];
  if (!url) return null;
  return <button type="button" onClick={() => void openExternalWebUrl(url)} className="ml-auto flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-normal text-muted-foreground underline underline-offset-2 hover:text-foreground">
    {label}{label === "Get a key" && <ExternalLink aria-hidden className="size-[11px]" />}
  </button>;
}

function ShellBadge() {
  return <span className="inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-info/12 px-1.5 text-xs font-medium text-info">
    <Terminal aria-hidden className="size-[11px]" />From your shell
  </span>;
}

function ShellNote({ children }: { children: ReactNode }) {
  return <div className="mt-1.5 flex items-center gap-2 text-xs text-faint"><ShellBadge /><span className="min-w-0">{children}</span></div>;
}

function StatusLine({ dot, children, onRefresh, refreshing }: { dot: "ok" | "bad" | "busy" | "off"; children: ReactNode; onRefresh: () => void; refreshing: boolean }) {
  return <div className="flex items-center gap-2 px-4 py-3 text-xs">
    {dot === "busy"
      ? <ProcessingMark decorative className="-m-0.5 size-3" />
      : <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dot === "ok" ? "bg-add" : dot === "bad" ? "bg-warning" : "bg-faint")} />}
    <span role="status" className="min-w-0 text-foreground">{children}</span>
    <span className="ml-auto shrink-0">
      <Button size="xs" variant="ghost" className="text-xs" disabled={refreshing} onClick={onRefresh}>{refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh</Button>
    </span>
  </div>;
}

function Details({ rows }: { rows: [string, ReactNode][] }) {
  const shown = rows.filter(([, value]) => value !== null && value !== undefined && value !== "");
  if (!shown.length) return null;
  return <dl className="divide-y divide-hairline">
    {shown.map(([label, value]) => <div key={label} className="grid min-h-[38px] grid-cols-[150px_1fr] items-center px-4 py-2 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate text-foreground">{value}</dd>
    </div>)}
  </dl>;
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-xs">{children}</span>;
}
