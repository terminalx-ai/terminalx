// Settings → Agents → Antigravity: `agy acp` setup, 4-method auth configuration,
// TOS-compliant website sign-in (`agy acp --login` -> antigravity.google/oauth-callback
// -> paste temporary code), secure 0600 API key entry for Gemini API / Vertex AI,
// live Gemini 4 Neon / account model discovery, and `agy usage` quota visibility.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  BookOpen,
  Check,
  CircleAlert,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LogOut,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { VersionLine } from "./AgentVersionLine";
import { AgentSetup } from "@/components/session/AgentSetup";
import { Button } from "@/components/ui/button";
import type { AgentReadiness } from "@/lib/agentReadiness";
import {
  antigravity,
  errorMessage,
  structuredChat,
  type AntigravityAllowance,
  type AntigravityAuthConfig,
  type AntigravityAuthMethod,
  type AntigravitySignInStatus,
  type AntigravityUsageSnapshot,
  type DiscoveredProviderModel,
} from "@/lib/api";
import { cn } from "@/lib/cn";
import { refreshModels } from "@/lib/models";
import { formatResetCountdown, useCountdownNow } from "@/lib/statusTime";
import { isAntigravityClaudeGptLimit } from "@/lib/antigravityUsage";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import type { HarnessInfo } from "@/types/session";
import { AgentExecutableRow, shortPath } from "./AgentExecutable";
import { RegisteredSetting } from "./settingsRegistry";
import { copyText } from "@/lib/clipboard";
import { openCloudAntigravitySignInDialog } from "@/components/cloud/CloudAntigravitySignInDialog";
import { useCloudCatalog } from "@/lib/cloudCatalog";

const DOCS_URL = "https://antigravity.google/docs/getting-started?tab=cli";
const PLANS_URL = "https://antigravity.google/docs/plans";
const AI_STUDIO_KEY_URL = "https://aistudio.google.com/apikey";

function parseAllowanceResetMs(allowance: AntigravityAllowance): number | null {
  if (allowance.resetsAtMs != null && Number.isFinite(allowance.resetsAtMs)) {
    return allowance.resetsAtMs;
  }
  const raw = allowance.resetAt?.trim();
  if (!raw) return null;
  if (/\d{4}-\d{2}-\d{2}|GMT|UTC/i.test(raw)) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function formatAllowanceReset(allowance: AntigravityAllowance, now: number): string | null {
  const resetsAtMs = parseAllowanceResetMs(allowance);
  if (resetsAtMs != null) {
    if (resetsAtMs <= now) return "Window expired — awaiting update";
    return `Resets in ${formatResetCountdown(resetsAtMs, now, "")}`;
  }
  const raw = allowance.resetAt?.trim();
  return raw ? raw : null;
}

function allowanceUrgencyBar(usedPercent: number): string {
  return usedPercent >= 80 ? "bg-destructive" : usedPercent >= 60 ? "bg-warning" : "bg-muted-foreground/55";
}

function allowanceUrgencyText(usedPercent: number): string {
  return usedPercent >= 80 ? "text-destructive" : usedPercent >= 60 ? "text-warning" : "text-muted-foreground";
}

const AUTH_METHODS: Array<{ id: AntigravityAuthMethod; label: string; description: string }> = [
  {
    id: "oauth-personal",
    label: "Google account",
    description: "Sign in on antigravity.google and paste the temporary verification code",
  },
  {
    id: "oauth-business",
    label: "Gemini Enterprise",
    description: "Sign in on antigravity.google with your GCP project & location",
  },
  {
    id: "gemini-api-key",
    label: "Gemini API key",
    description: "Enter a Gemini Developer API key (stored outside settings.json)",
  },
  {
    id: "agent-platform",
    label: "Agent Platform / Vertex AI",
    description: "Enter an API key or configure GCP project & location (ADC)",
  },
];

export function AntigravityAgent({
  harness,
  readiness,
  checking,
  recheck,
}: {
  harness: HarnessInfo;
  readiness: AgentReadiness | null;
  checking: boolean;
  recheck: () => void;
}) {
  const [authCfg, setAuthCfg] = useState<AntigravityAuthConfig | null>(null);
  const [gcpProject, setGcpProject] = useState("");
  const [gcpLocation, setGcpLocation] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [flow, setFlow] = useState<AntigravitySignInStatus | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  const [copiedLink, setCopiedLink] = useState(false);
  const [models, setModels] = useState<DiscoveredProviderModel[]>([]);
  const [usage, setUsage] = useState<AntigravityUsageSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signedOutLocally, setSignedOutLocally] = useState(false);

  const installed = readiness?.state !== "missing" && !!harness.path;
  const version = readiness?.version ?? null;
  const catalog = useCloudCatalog();
  const readyCloudWorkspace = Object.values(catalog.orgs)
    .flatMap((org) => org.workspaces)
    .find((item) => item.workspace.state === "ready" && item.workspace.authority === "manage")?.workspace ?? null;
  const signedIn = !signedOutLocally && (readiness?.state === "ready" || flow?.phase === "signed_in");

  useEffect(() => {
    if (readiness?.state !== "ready") setSignedOutLocally(false);
  }, [readiness?.state]);

  const loadState = useCallback(async () => {
    try {
      const [cfg, status] = await Promise.all([
        antigravity.authConfig("local"),
        antigravity.signInStatus(),
      ]);
      setAuthCfg(cfg);
      setGcpProject(cfg.gcpProject ?? "");
      setGcpLocation(cfg.gcpLocation ?? "");
      setFlow(status);
    } catch {
      /* ignore during initial probe */
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  // Poll active sign-in status while starting / waiting / verifying.
  useEffect(() => {
    if (!flow || !["starting", "waiting", "verifying"].includes(flow.phase)) return;
    const timer = setInterval(() => {
      void antigravity
        .signInStatus()
        .then((next) => {
          setFlow(next);
          if (next.phase === "signed_in") {
            void refreshModels();
            recheck();
          }
        })
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [flow, recheck]);

  const selectMethod = async (method: AntigravityAuthMethod) => {
    setBusy("auth");
    setError(null);
    try {
      const next = await antigravity.setAuthConfig({
        accountKey: "local",
        authMethod: method,
        gcpProject: gcpProject.trim() || undefined,
        gcpLocation: gcpLocation.trim() || undefined,
        hasApiKey: authCfg?.hasApiKey ?? false,
      });
      setAuthCfg(next);
      await refreshModels();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const saveApiKey = async () => {
    if (!apiKeyDraft.trim()) return;
    setBusy("saveKey");
    setError(null);
    try {
      const next = await antigravity.saveApiKey(apiKeyDraft, "local");
      setAuthCfg(next);
      setApiKeyDraft("");
      setShowKey(false);
      await refreshModels();
      recheck();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const removeApiKey = async () => {
    setBusy("removeKey");
    setError(null);
    try {
      const next = await antigravity.removeApiKey("local");
      setAuthCfg(next);
      await refreshModels();
      recheck();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const startSignIn = async () => {
    setBusy("signIn");
    setError(null);
    setSignedOutLocally(false);
    setPastedCode("");
    setCopiedLink(false);
    try {
      const next = await antigravity.signInStart("local");
      setFlow(next);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const submitCode = async () => {
    if (!flow?.flowId || !pastedCode.trim()) return;
    setBusy("complete");
    setError(null);
    try {
      const next = await antigravity.signInComplete(flow.flowId, pastedCode);
      setFlow(next);
      if (next.phase === "signed_in") {
        await refreshModels();
        recheck();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const cancelSignIn = async () => {
    setBusy("cancel");
    try {
      setFlow(await antigravity.signInCancel());
    } finally {
      setBusy(null);
    }
  };

  const signOut = async () => {
    setBusy("signOut");
    setError(null);
    try {
      setFlow(await antigravity.signOut("local"));
      setSignedOutLocally(true);
      setModels([]);
      await refreshModels();
      recheck();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const copyAuthLink = async () => {
    if (!flow?.authorizationUrl) return;
    try {
      await copyText(flow.authorizationUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      setError("Could not copy sign-in link to clipboard.");
    }
  };

  const discoverLiveModels = async () => {
    setBusy("models");
    setError(null);
    try {
      const discovered = await structuredChat.discoverModels("antigravity", "local", true);
      setModels(discovered);
      await refreshModels();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const refreshUsage = async () => {
    setBusy("usage");
    setError(null);
    try {
      setUsage(await antigravity.usage("local", true));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const activeMethod = authCfg?.authMethod ?? "oauth-personal";
  const usesWebsiteOAuth = activeMethod === "oauth-personal" || activeMethod === "oauth-business";
  const usesApiKey = activeMethod === "gemini-api-key" || activeMethod === "agent-platform";
  const needsGcp = activeMethod === "oauth-business" || activeMethod === "agent-platform";
  const flowActive = flow && ["starting", "waiting", "verifying"].includes(flow.phase);
  const showClaudeGptLimits = useExperimentalSettings()?.antigravityClaudeGptLimits === true;
  const visibleAllowances = usage
    ? usage.allowances.filter((a) => showClaudeGptLimits || !isAntigravityClaudeGptLimit(a))
    : [];
  const now = useCountdownNow(visibleAllowances.map(parseAllowanceResetMs));

  return (
    <div>
      <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
        {!installed && checking
          ? <ProcessingMark decorative className="-m-0.5 size-3" />
          : <span aria-hidden className={cn("size-2 shrink-0 rounded-full", installed ? "bg-add" : "bg-faint")} />}
        <span role="status" className="min-w-0">
          {checking && !readiness
            ? "Checking…"
            : installed
              ? `Installed${version ? ` · ${version}` : ""}`
              : "Not installed"}
        </span>
        <span className="ml-auto flex shrink-0 flex-wrap gap-1">
          {installed && (
            <Button
              size="xs"
              variant="ghost"
              className="text-xs"
              disabled={busy === "models"}
              onClick={() => void discoverLiveModels()}
            >
              {busy === "models" ? <ProcessingMark size="icon" tone="current" decorative /> : <Sparkles />} Refresh models
            </Button>
          )}
          {installed && (
            <Button
              size="xs"
              variant="ghost"
              className="text-xs"
              disabled={busy === "usage"}
              onClick={() => void refreshUsage()}
            >
              {busy === "usage" ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Usage
            </Button>
          )}
          <Button size="xs" variant="ghost" className="text-xs" onClick={() => void openExternalWebUrl(DOCS_URL)}>
            <BookOpen /> Docs
          </Button>
          <Button size="xs" variant="ghost" className="text-xs" disabled={checking} onClick={recheck}>
            {checking ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh
          </Button>
        </span>
      </div>

      <dl className="mt-2 rounded-lg border border-hairline">
        {([
          ["Protocol", "ACP v1/v2 stdio (`agy acp` · requires agy 1.5.1+)"],
          ["Executable", harness.path ? <span className="font-mono text-xs">{shortPath(harness.path)}</span> : null],
          ["Version", version ? <VersionLine harness="antigravity" version={version} /> : null],
        ] as [string, ReactNode][])
          .filter(([, v]) => v)
          .map(([label, val]) => (
            <div
              key={label}
              className="grid h-8 grid-cols-[150px_1fr] items-center border-b border-hairline px-3 text-xs last:border-0"
            >
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="truncate">{val}</dd>
            </div>
          ))}
      </dl>

      {!installed && !checking && (
        <div className="mt-3">
          <AgentSetup harness={harness} value={readiness} checking={checking} onRefresh={recheck} headless />
        </div>
      )}

      <div className="mt-4 rounded-lg border border-hairline p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium">Authentication</p>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              Honors Google Antigravity&apos;s official sign-in flow: complete login on{" "}
              <button
                type="button"
                className="underline hover:text-foreground"
                onClick={() => void openExternalWebUrl(PLANS_URL)}
              >
                antigravity.google
              </button>{" "}
              and paste the verification code shown on the completion page, or configure an API key below.
            </p>
            <p className="mt-1 text-2xs text-muted-foreground" data-testid="antigravity-local-scope-note">
              Signs in on this computer. Cloud workspaces sign in separately.
              {readyCloudWorkspace && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="underline hover:text-foreground"
                    onClick={() =>
                      openCloudAntigravitySignInDialog({
                        orgId: readyCloudWorkspace.orgId,
                        workspaceId: readyCloudWorkspace.id,
                        name: readyCloudWorkspace.name,
                      })
                    }
                  >
                    Sign in on {readyCloudWorkspace.name}
                  </button>
                </>
              )}
            </p>
          </div>
          {installed && usesWebsiteOAuth && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {flowActive ? (
                <Button size="xs" variant="outline" disabled={busy === "cancel"} onClick={() => void cancelSignIn()}>
                  <X /> Cancel
                </Button>
              ) : signedIn ? (
                <>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-add" data-testid="antigravity-signed-in-status">
                    <Check className="size-3" /> Signed in with Google account
                  </span>
                  <Button size="xs" variant="ghost" disabled={busy === "signIn"} onClick={() => void startSignIn()}>
                    {busy === "signIn" ? <ProcessingMark size="icon" tone="current" decorative /> : <ExternalLink />} Sign in again
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy === "signOut"}
                    onClick={() => void signOut()}
                  >
                    <LogOut /> Sign out
                  </Button>
                </>
              ) : (
                <Button size="xs" disabled={busy === "signIn"} onClick={() => void startSignIn()}>
                  {busy === "signIn" ? <ProcessingMark size="icon" tone="current" decorative /> : <ExternalLink />} Sign in on antigravity.google
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-1.5">
          {AUTH_METHODS.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => void selectMethod(m.id)}
              className={cn(
                "rounded-md border px-2.5 py-2 text-left text-xs transition-colors",
                activeMethod === m.id
                  ? "border-accent bg-accent/10 text-foreground"
                  : "border-hairline text-muted-foreground hover:text-foreground",
              )}
            >
              <div className="font-medium">{m.label}</div>
              <div className="mt-0.5 text-2xs text-muted-foreground">{m.description}</div>
            </button>
          ))}
        </div>

        {needsGcp && (
          <div className="mt-3 grid grid-cols-2 gap-2">
            <input
              aria-label="GCP project"
              placeholder="GCP project ID"
              value={gcpProject}
              onChange={(e) => setGcpProject(e.target.value)}
              onBlur={() => void selectMethod(activeMethod)}
              className="h-8 rounded-md border border-hairline bg-background px-2.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring/40"
            />
            <input
              aria-label="GCP location"
              placeholder="GCP location (e.g. us-central1)"
              value={gcpLocation}
              onChange={(e) => setGcpLocation(e.target.value)}
              onBlur={() => void selectMethod(activeMethod)}
              className="h-8 rounded-md border border-hairline bg-background px-2.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring/40"
            />
          </div>
        )}

        {usesApiKey && (
          <div className="mt-3 rounded-md border border-hairline bg-muted/30 p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium">
                <KeyRound className="size-3.5 text-muted-foreground" />
                {activeMethod === "gemini-api-key" ? "Gemini API key" : "Agent Platform / Vertex API key"}
              </span>
              <button
                type="button"
                className="text-2xs text-muted-foreground underline hover:text-foreground"
                onClick={() => void openExternalWebUrl(AI_STUDIO_KEY_URL)}
              >
                Get API key
              </button>
            </div>
            {authCfg?.hasApiKey && (
              <div className="mt-2 flex items-center justify-between gap-2 rounded border border-hairline bg-background px-2.5 py-1.5">
                <span className="font-mono text-2xs text-foreground">
                  Saved: {authCfg.apiKeyMasked ?? "••••••••"}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-destructive"
                  disabled={busy === "removeKey"}
                  onClick={() => void removeApiKey()}
                >
                  <Trash2 /> Remove
                </Button>
              </div>
            )}
            <div className="mt-2 flex items-center gap-1.5">
              <div className="relative flex-1">
                <input
                  aria-label="Antigravity API key"
                  type={showKey ? "text" : "password"}
                  placeholder={activeMethod === "gemini-api-key" ? "AIza…" : "Paste Google / Vertex API key…"}
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  className="h-7 w-full rounded border border-hairline bg-background pl-2 pr-7 font-mono text-xs outline-none focus:ring-2 focus:ring-ring/40"
                />
                <button
                  type="button"
                  aria-label={showKey ? "Hide API key" : "Show API key"}
                  onClick={() => setShowKey((s) => !s)}
                  className="absolute right-1.5 top-1.5 text-muted-foreground hover:text-foreground"
                >
                  {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
              <Button
                size="xs"
                disabled={!apiKeyDraft.trim() || busy === "saveKey"}
                onClick={() => void saveApiKey()}
              >
                {busy === "saveKey" ? <ProcessingMark size="icon" tone="current" decorative /> : null} Save key
              </Button>
            </div>
            <p className="mt-1.5 text-2xs text-muted-foreground">
              Stored with <span className="font-mono">0600</span> permissions outside <span className="font-mono">settings.json</span>; ambient shell <span className="font-mono">GEMINI_API_KEY</span> variables do not override this instance.
            </p>
          </div>
        )}

        {usesWebsiteOAuth && flow && flow.phase !== "idle" && (
          <div className="mt-3 rounded-md border border-hairline bg-muted/40 p-2.5 text-xs">
            {flow.phase === "starting" && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-3.5" /> Starting <span className="font-mono">agy acp --login</span>…
              </div>
            )}
            {flow.phase === "waiting" && (
              <div className="flex flex-col gap-2">
                <p className="text-2xs text-muted-foreground">
                  1. Open Google sign-in below and complete login on{" "}
                  <span className="font-mono">antigravity.google/oauth-callback</span>.<br />
                  2. Paste the temporary code (or the completion page&apos;s full URL) shown by Antigravity.
                </p>
                {flow.authorizationUrl && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void openExternalWebUrl(flow.authorizationUrl!)}
                    >
                      <ExternalLink /> Open antigravity.google sign-in
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => void copyAuthLink()}>
                      {copiedLink ? <Check /> : <Copy />} {copiedLink ? "Copied" : "Copy link"}
                    </Button>
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <input
                    aria-label="Antigravity verification code"
                    placeholder="Paste code from antigravity.google/oauth-callback…"
                    value={pastedCode}
                    onChange={(e) => setPastedCode(e.target.value)}
                    className="h-7 flex-1 rounded border border-hairline bg-background px-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring/40"
                  />
                  <Button
                    size="xs"
                    disabled={!pastedCode.trim() || busy === "complete"}
                    onClick={() => void submitCode()}
                  >
                    {busy === "complete" ? <ProcessingMark size="icon" tone="current" decorative /> : null} Verify
                  </Button>
                </div>
              </div>
            )}
            {flow.phase === "verifying" && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-3.5" /> Verifying Antigravity sign-in and loading models…
              </div>
            )}
            {flow.phase === "signed_in" && (
              <div className="flex items-center gap-1.5 text-add">
                <Check className="size-3.5" /> Signed in to Antigravity.
              </div>
            )}
            {flow.phase === "failed" && (
              <div className="flex items-center gap-1.5 text-destructive">
                <CircleAlert className="size-3.5" /> {flow.error ?? "Sign-in failed."}
              </div>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>

      {models.length > 0 && (
        <div className="mt-3 rounded-lg border border-hairline p-3 text-xs">
          <p className="font-medium">Discovered models ({models.length})</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {models.map((m) => (
              <span key={m.id} className="rounded border border-hairline bg-muted/40 px-2 py-0.5 text-2xs">
                {m.label}
                {m.efforts.length > 0 ? ` (${m.efforts.join("/")})` : ""}
              </span>
            ))}
          </div>
        </div>
      )}

      {usage && (
        <div className="mt-3 rounded-lg border border-hairline bg-surface-subtle p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium text-foreground">Antigravity usage</p>
            {installed && (
              <Button
                size="xs"
                variant="ghost"
                className="text-xs"
                disabled={busy === "usage"}
                onClick={() => void refreshUsage()}
              >
                {busy === "usage" ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh usage
              </Button>
            )}
          </div>
          {usage.error ? (
            <p className="mt-1.5 text-2xs text-destructive">{usage.error}</p>
          ) : visibleAllowances.length > 0 ? (
            <div className="mt-2.5 space-y-2.5">
              {visibleAllowances.map((a) => {
                const percent = Math.max(0, Math.min(100, Math.round(a.usedPercent)));
                const resetText = formatAllowanceReset(a, now);
                return (
                  <div key={a.id || a.label} className="space-y-1">
                    <div className="flex items-baseline justify-between gap-2 text-2xs">
                      <span className="min-w-0 truncate font-medium text-foreground">{a.label}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        <span className={cn("font-medium", allowanceUrgencyText(percent))}>{percent}% used</span>
                        {resetText ? <span> · {resetText}</span> : null}
                      </span>
                    </div>
                    <div
                      role="meter"
                      aria-label={`${a.label} usage`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-hairline-strong"
                    >
                      <div
                        className={cn("h-full rounded-full", allowanceUrgencyBar(percent))}
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <pre className="mt-1.5 whitespace-pre-wrap font-mono text-2xs text-muted-foreground">
              {usage.rawOutput || "No usage data reported."}
            </pre>
          )}
        </div>
      )}

      <div className="mt-2">
        <RegisteredSetting setting="agents.executable" instance="antigravity">
          <div>
            <AgentExecutableRow harness="antigravity" agentName="Antigravity" onChanged={recheck} />
          </div>
        </RegisteredSetting>
      </div>
    </div>
  );
}
