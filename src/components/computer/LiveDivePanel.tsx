import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  AppWindow,
  Check,
  Cpu,
  Eye,
  KeyRound,
  Mic,
  MicOff,
  Monitor,
  OctagonX,
  Play,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { api, errorMessage, type ComputerPermissionId, type ComputerPermissionStatus } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  DEFAULT_LIVE_DIVE_MODELS,
  DEFAULT_LOCAL_OLLAMA_URL,
  useLiveDive,
  type LiveDiveMode,
  type LiveDiveProvider,
  type LiveDiveScope,
  type LiveDiveState,
} from "@/lib/liveDive";
import { isMac } from "@/lib/platform";
import type { SettingsTab } from "@/components/settings/SettingsPage";

const STATE_BADGE: Record<
  LiveDiveState,
  { label: string; dot: string; badge: string; pulse?: boolean }
> = {
  idle: {
    label: "Idle",
    dot: "bg-faint",
    badge: "border-border bg-well text-muted-foreground",
  },
  listening: {
    label: "Listening",
    dot: "bg-info",
    badge: "border-info/30 bg-info/10 text-info",
    pulse: true,
  },
  watching: {
    label: "Watching",
    dot: "bg-add",
    badge: "border-add/30 bg-add/10 text-add",
  },
  driving: {
    label: "Driving",
    dot: "bg-accent",
    badge: "border-accent/40 bg-accent/15 text-foreground",
    pulse: true,
  },
  paused_takeover: {
    label: "Paused · Takeover",
    dot: "bg-warning",
    badge: "border-warning/35 bg-warning/15 text-warning",
  },
  awaiting_confirm: {
    label: "Awaiting Confirm",
    dot: "bg-destructive",
    badge: "border-destructive/35 bg-destructive/15 text-destructive",
    pulse: true,
  },
  error: {
    label: "Error",
    dot: "bg-destructive",
    badge: "border-destructive/35 bg-destructive/15 text-destructive",
  },
};

const MODE_OPTIONS: {
  value: LiveDiveMode;
  label: string;
  shortLabel: string;
  description: string;
}[] = [
  {
    value: "guide",
    label: 'Guide ("Show Me")',
    shortLabel: "Guide",
    description: "Highlights UI targets and explains each step on screen without sending clicks or typing.",
  },
  {
    value: "background",
    label: "Background (AX)",
    shortLabel: "Background",
    description: "Operates apps via accessibility actions in the background without stealing your cursor or focus.",
  },
  {
    value: "drive",
    label: "Drive",
    shortLabel: "Drive",
    description: "Autonomous pointer and keyboard control guarded by the Confirm Pill, mouse takeover, and killswitch.",
  },
  {
    value: "dryRun",
    label: "Dry-run",
    shortLabel: "Dry-run",
    description: "Previews planned coordinates and bounding boxes on the overlay without dispatching OS input.",
  },
];

const PROVIDER_OPTIONS: {
  id: LiveDiveProvider;
  label: string;
  subtitle: string;
  local?: boolean;
}[] = [
  {
    id: "geminiLive",
    label: "Gemini Live",
    subtitle: "Low-latency native audio + screen frames over Gemini Live WebSocket.",
  },
  {
    id: "openaiRealtime",
    label: "OpenAI Realtime",
    subtitle: "Voice and multimodal desktop grounding via OpenAI Realtime API.",
  },
  {
    id: "localOllama",
    label: "Local Ollama (Air-Gapped)",
    subtitle: "100% local loopback VLM — screen frames never leave this computer.",
    local: true,
  },
];

const PERMISSION_LABELS: Record<ComputerPermissionId, { label: string; detail: string }> = {
  accessibility: {
    label: "Accessibility",
    detail: "Required to inspect app accessibility trees and execute clicks, typing, and scrolling.",
  },
  screenshots: {
    label: "Screen Recording",
    detail: "Required to stream screen frames to Live Dive and draw overlay annotations.",
  },
};

export function formatPanicShortcut(shortcut: string): string {
  const normalized = (shortcut || "mod+shift+escape").trim();
  const parts = normalized.split("+").filter(Boolean);
  return parts
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "mod" || lower === "cmdorctrl" || lower === "super" || lower === "meta") {
        return isMac ? "Cmd" : "Ctrl";
      }
      if (lower === "shift") return "Shift";
      if (lower === "alt" || lower === "option") return isMac ? "Option" : "Alt";
      if (lower === "ctrl" || lower === "control") return "Ctrl";
      if (lower === "escape" || lower === "esc") return "Esc";
      return part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1);
    })
    .join("+");
}

export interface LiveDivePanelProps {
  onOpenSettings?: (tab?: SettingsTab) => void;
}

export function LiveDivePanel({ onOpenSettings }: LiveDivePanelProps = {}) {
  const {
    status,
    settings,
    loading,
    error,
    start,
    stop,
    sendText,
    setMic,
    updateSettings,
    openHudOnly,
    emergencyStop,
  } = useLiveDive();

  const [prompt, setPrompt] = useState("");
  const [modelDraft, setModelDraft] = useState(settings.model);
  const [endpointDraft, setEndpointDraft] = useState(settings.endpointUrl ?? DEFAULT_LOCAL_OLLAMA_URL);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [apiKeySavedNotice, setApiKeySavedNotice] = useState(false);

  const [permissions, setPermissions] = useState<ComputerPermissionStatus | null>(null);
  const [grantBusy, setGrantBusy] = useState<ComputerPermissionId | null>(null);
  const [pollingPermissions, setPollingPermissions] = useState(false);
  const [permissionError, setPermissionError] = useState<string | null>(null);

  useEffect(() => {
    setModelDraft(settings.model);
  }, [settings.model]);

  useEffect(() => {
    setEndpointDraft(settings.endpointUrl ?? DEFAULT_LOCAL_OLLAMA_URL);
  }, [settings.endpointUrl]);

  const refreshPermissions = useCallback(async () => {
    try {
      const next = await api.computerPermissionStatus();
      if (next && typeof next === "object" && Array.isArray(next.permissions)) {
        setPermissions(next);
        setPermissionError(null);
        return next;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshPermissions();
  }, [refreshPermissions]);

  useEffect(() => {
    if (!pollingPermissions) return;
    const started = Date.now();
    const timer = window.setInterval(async () => {
      const next = await refreshPermissions();
      const allGranted = next?.permissions.every((item) => item.status === "granted") ?? false;
      if (allGranted || Date.now() - started > 5 * 60_000) {
        setPollingPermissions(false);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pollingPermissions, refreshPermissions]);

  const handleGrantPermission = async (id: ComputerPermissionId) => {
    setGrantBusy(id);
    setPermissionError(null);
    try {
      await api.computerOpenPermission(id);
      setPollingPermissions(true);
    } catch (cause) {
      setPermissionError(errorMessage(cause));
    } finally {
      setGrantBusy(null);
    }
  };

  const activeMode = status.running ? status.mode : settings.defaultMode;
  const activeScope = status.running ? status.scope : settings.defaultScope;
  const activeModeMeta = MODE_OPTIONS.find((item) => item.value === activeMode) ?? MODE_OPTIONS[0];
  const stateMeta = STATE_BADGE[status.state] ?? STATE_BADGE.idle;
  const showEmergencyStop =
    status.running ||
    status.hudVisible ||
    status.state === "driving" ||
    status.state === "awaiting_confirm" ||
    status.state === "listening";

  const missingPermissions =
    permissions && permissions.platform === "macos" && !permissions.helperUnavailableReason
      ? permissions.permissions.filter((item) => item.status !== "granted")
      : [];

  const handleLaunchOrStop = async () => {
    if (status.running) {
      await stop("panel_stop");
      return;
    }
    await start({
      provider: settings.provider,
      model: modelDraft.trim() || settings.model,
      mode: settings.defaultMode,
      scope: settings.defaultScope,
      openHud: true,
    });
  };

  const handlePromptSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed) return;
    if (status.running) {
      const updated = await sendText(trimmed);
      if (updated) setPrompt("");
    } else {
      const updated = await start({
        provider: settings.provider,
        model: modelDraft.trim() || settings.model,
        mode: settings.defaultMode,
        scope: settings.defaultScope,
        initialPrompt: trimmed,
        openHud: true,
      });
      if (updated) setPrompt("");
    }
  };

  const handleSelectMode = async (mode: LiveDiveMode) => {
    await updateSettings({ defaultMode: mode });
  };

  const handleSelectScope = async (scope: LiveDiveScope) => {
    await updateSettings({ defaultScope: scope });
  };

  const handleSelectProvider = async (provider: LiveDiveProvider) => {
    const nextModel = DEFAULT_LIVE_DIVE_MODELS[provider];
    setModelDraft(nextModel);
    const patch =
      provider === "localOllama"
        ? {
            provider,
            model: nextModel,
            endpointUrl: settings.endpointUrl || DEFAULT_LOCAL_OLLAMA_URL,
          }
        : { provider, model: nextModel };
    await updateSettings(patch);
  };

  const handleCommitModel = async () => {
    const trimmed = modelDraft.trim();
    if (!trimmed || trimmed === settings.model) return;
    await updateSettings({ model: trimmed });
  };

  const handleCommitEndpoint = async () => {
    const trimmed = endpointDraft.trim();
    if (!trimmed || trimmed === (settings.endpointUrl ?? "")) return;
    await updateSettings({ endpointUrl: trimmed });
  };

  const handleSaveApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) return;
    const saved = await updateSettings({ apiKey: trimmed });
    if (saved) {
      setApiKeyDraft("");
      setApiKeySavedNotice(true);
      window.setTimeout(() => setApiKeySavedNotice(false), 2500);
    }
  };

  const panicDisplay = formatPanicShortcut(settings.panicShortcut);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-background" data-testid="live-dive-panel">
      {/* Header */}
      <header className="shrink-0 border-b border-hairline px-6 py-3" data-testid="live-dive-header">
        <div className="mx-auto flex min-h-9 w-full max-w-4xl flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
            <div className="flex items-center gap-2">
              <Radio className="size-4 shrink-0 text-accent" aria-hidden />
              <h1 className="shrink-0 text-sm font-semibold text-foreground">Live Dive</h1>
            </div>
            <span
              data-testid="live-dive-status-badge"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs font-medium",
                stateMeta.badge,
              )}
            >
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full", stateMeta.dot, stateMeta.pulse && "animate-pulse")}
              />
              {stateMeta.label}
            </span>
            {status.running && (
              <span className="text-xs text-muted-foreground tabular-nums" data-testid="live-dive-telemetry">
                {status.activeApp ? `${status.activeApp} · ` : ""}
                {status.frameCount} {status.frameCount === 1 ? "frame" : "frames"}
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void openHudOnly()}
              data-testid="live-dive-show-hud-btn"
            >
              <Eye />
              Show HUD Only
            </Button>

            {showEmergencyStop && (
              <Button
                size="sm"
                variant="danger"
                disabled={loading}
                onClick={() => void emergencyStop("panel_emergency_stop")}
                data-testid="live-dive-emergency-stop-btn"
              >
                <OctagonX />
                Emergency Stop
              </Button>
            )}

            <Button
              size="sm"
              variant={status.running ? "secondary" : "default"}
              disabled={loading}
              onClick={() => void handleLaunchOrStop()}
              data-testid="live-dive-toggle-btn"
            >
              {loading ? (
                <ProcessingMark size="icon" tone="current" decorative />
              ) : status.running ? (
                <Square />
              ) : (
                <Play />
              )}
              {status.running ? "Stop Live Dive" : "Launch Live Dive"}
            </Button>
          </div>
        </div>
      </header>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
          {/* Error Banner */}
          {(error || status.lastError) && (
            <div
              role="alert"
              data-testid="live-dive-error"
              className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1">{error ?? status.lastError}</div>
            </div>
          )}

          {/* macOS Permissions Banner */}
          {permissions?.platform === "macos" && permissions.helperUnavailableReason && (
            <div
              role="note"
              data-testid="live-dive-helper-missing"
              className="flex items-start gap-2.5 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-3 text-xs text-foreground"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0 flex-1 leading-relaxed">
                <span className="font-medium">Computer Use Helper unavailable:</span>{" "}
                <span className="text-muted-foreground">{permissions.helperUnavailableReason}</span>
              </div>
            </div>
          )}

          {missingPermissions.length > 0 && (
            <section
              aria-label="macOS Permissions"
              data-testid="live-dive-permissions-banner"
              className="rounded-xl border border-warning/35 bg-warning/10 p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
                  <div>
                    <h2 className="text-xs font-semibold text-foreground">
                      macOS permissions needed for Live Dive
                    </h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Grant Accessibility and Screen Recording to &ldquo;TerminalX Computer Use Helper&rdquo; so Live Dive can see and guide your desktop.
                    </p>
                  </div>
                </div>
                {onOpenSettings && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => onOpenSettings("general")}
                  >
                    Open Settings
                  </Button>
                )}
              </div>

              <div className="mt-3 flex flex-col gap-2">
                {missingPermissions.map((permission) => {
                  const meta = PERMISSION_LABELS[permission.id];
                  return (
                    <div
                      key={permission.id}
                      className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card/80 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-foreground">{meta.label}</div>
                        <div className="text-2xs text-muted-foreground">{meta.detail}</div>
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={grantBusy !== null}
                        onClick={() => void handleGrantPermission(permission.id)}
                        aria-label={`Grant ${meta.label}`}
                      >
                        {grantBusy === permission.id ? (
                          <ProcessingMark size="icon" tone="current" decorative />
                        ) : null}
                        Grant…
                      </Button>
                    </div>
                  );
                })}
              </div>

              {pollingPermissions && (
                <p className="mt-2.5 text-2xs text-muted-foreground">
                  Waiting for macOS System Settings… status updates automatically once granted.
                </p>
              )}
              {permissionError && (
                <p className="mt-2 text-2xs text-destructive">{permissionError}</p>
              )}
            </section>
          )}

          {/* Interactive Prompt & Voice Bar */}
          <section
            aria-label="Live Dive Prompt"
            className="rounded-xl border border-border bg-card p-4 shadow-hairline"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="size-4 text-accent" aria-hidden />
                <h2 className="text-xs font-semibold text-foreground">Prompt or talk to Live Dive</h2>
              </div>
              <span className="text-2xs text-faint">
                {status.running ? "Sends directly to active Live Dive session" : "Starts Live Dive & opens the capture-excluded HUD"}
              </span>
            </div>

            <form onSubmit={(event) => void handlePromptSubmit(event)} className="mt-3 flex items-center gap-2">
              <input
                type="text"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="Ask Live Dive to operate or guide you on screen..."
                aria-label="Live Dive prompt"
                data-testid="live-dive-prompt-input"
                className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-well px-3 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
              />
              <Button
                type="button"
                size="icon"
                variant={status.micActive ? "accent" : "outline"}
                aria-label={status.micActive ? "Mute microphone" : "Enable microphone"}
                aria-pressed={status.micActive}
                title={status.micActive ? "Microphone active — click to mute" : "Toggle live voice microphone"}
                disabled={loading}
                onClick={() => void setMic(!status.micActive)}
                data-testid="live-dive-mic-btn"
              >
                {status.micActive ? <Mic /> : <MicOff />}
              </Button>
              <Button
                type="submit"
                size="default"
                disabled={loading || !prompt.trim()}
                data-testid="live-dive-send-btn"
              >
                <Send />
                {status.running ? "Send" : "Run"}
              </Button>
            </form>

            {status.lastTranscript && (
              <div
                data-testid="live-dive-transcript"
                className="mt-3 rounded-lg border border-hairline bg-well px-3 py-2 text-xs text-muted-foreground"
              >
                <span className="font-medium text-foreground">Latest:</span> {status.lastTranscript}
              </div>
            )}
          </section>

          {/* Execution Mode Selector */}
          <section
            aria-label="Execution Mode"
            className="rounded-xl border border-border bg-card p-4 shadow-hairline"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xs font-semibold text-foreground">Execution mode</h2>
                <p className="mt-0.5 text-xs text-muted-foreground" data-testid="live-dive-mode-description">
                  {activeModeMeta.description}
                </p>
              </div>
              <Segmented<LiveDiveMode>
                aria-label="Execution mode"
                value={activeMode}
                disabled={loading}
                onChange={(next) => void handleSelectMode(next)}
                options={MODE_OPTIONS.map((item) => ({
                  value: item.value,
                  label: item.label,
                  title: item.description,
                }))}
              />
            </div>

            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {MODE_OPTIONS.map((item) => {
                const selected = activeMode === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => void handleSelectMode(item.value)}
                    disabled={loading}
                    data-testid={`live-dive-mode-card-${item.value}`}
                    className={cn(
                      "rounded-lg border p-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      selected
                        ? "border-accent/50 bg-selected text-foreground"
                        : "border-hairline bg-well/60 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    <div className="text-xs font-medium text-foreground">{item.label}</div>
                    <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">{item.description}</p>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Privacy Scope & Auto-Show HUD */}
          <section
            aria-label="Capture Privacy and Agent Integration"
            className="rounded-xl border border-border bg-card p-4 shadow-hairline"
          >
            <h2 className="text-xs font-semibold text-foreground">Capture privacy &amp; session HUD</h2>

            <div className="mt-3 flex flex-col divide-y divide-hairline">
              {/* Capture Scope */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground">Capture scope</div>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    Active Window limits screen capture to the focused window by default. Switch to Full Display only when coordinating across multiple apps.
                  </p>
                </div>
                <Segmented<LiveDiveScope>
                  aria-label="Capture privacy scope"
                  value={activeScope}
                  disabled={loading}
                  onChange={(next) => void handleSelectScope(next)}
                  options={[
                    {
                      value: "activeWindow",
                      label: (
                        <span className="inline-flex items-center gap-1.5">
                          <AppWindow className="size-3.5" aria-hidden />
                          Active Window (Default)
                        </span>
                      ),
                    },
                    {
                      value: "fullDisplay",
                      label: (
                        <span className="inline-flex items-center gap-1.5">
                          <Monitor className="size-3.5" aria-hidden />
                          Full Display
                        </span>
                      ),
                    },
                  ]}
                />
              </div>

              {/* Auto-show HUD toggle */}
              <div className="flex items-center justify-between gap-4 pt-3.5">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="live-dive-auto-show-hud"
                    className="text-xs font-medium text-foreground"
                  >
                    Auto-show Live Dive HUD when any session uses Computer Use
                  </label>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    When enabled, asking any Claude Code or Codex session &ldquo;test it on computer use&rdquo; automatically surfaces the capture-excluded Dive Bar HUD, overlay annotations, and Confirm Pill.
                  </p>
                </div>
                <Switch
                  id="live-dive-auto-show-hud"
                  aria-label="Auto-show Live Dive HUD when any session uses Computer Use"
                  checked={settings.autoShowHudOnAgentUse}
                  disabled={loading}
                  onCheckedChange={(checked) => void updateSettings({ autoShowHudOnAgentUse: checked })}
                  data-testid="live-dive-auto-hud-switch"
                />
              </div>
            </div>
          </section>

          {/* Provider & Safety Configuration */}
          <section
            aria-label="Provider Configuration"
            className="rounded-xl border border-border bg-card p-4 shadow-hairline"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="size-4 text-muted-foreground" aria-hidden />
                <h2 className="text-xs font-semibold text-foreground">Realtime provider &amp; safety</h2>
              </div>
              <span className="text-2xs text-faint">
                API keys are stored securely and never written to plaintext settings.json
              </span>
            </div>

            {/* Provider choices */}
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Live Dive provider">
              {PROVIDER_OPTIONS.map((provider) => {
                const selected = settings.provider === provider.id;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={loading}
                    onClick={() => void handleSelectProvider(provider.id)}
                    data-testid={`live-dive-provider-${provider.id}`}
                    className={cn(
                      "rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      selected
                        ? "border-accent/55 bg-selected text-foreground"
                        : "border-hairline bg-well/60 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">{provider.label}</span>
                      {provider.local && (
                        <span className="rounded-full bg-add/15 px-1.5 py-0.5 text-2xs font-medium text-add">
                          Offline
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                      {provider.subtitle}
                    </p>
                  </button>
                );
              })}
            </div>

            {/* Model + Endpoint + API Key fields */}
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="live-dive-model" className="text-xs font-medium text-foreground">
                  Model
                </label>
                <input
                  id="live-dive-model"
                  type="text"
                  value={modelDraft}
                  onChange={(event) => setModelDraft(event.target.value)}
                  onBlur={() => void handleCommitModel()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleCommitModel();
                    }
                  }}
                  placeholder={DEFAULT_LIVE_DIVE_MODELS[settings.provider]}
                  data-testid="live-dive-model-input"
                  className="h-8 rounded-lg border border-border bg-well px-2.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                />
              </div>

              {settings.provider === "localOllama" ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor="live-dive-endpoint" className="text-xs font-medium text-foreground">
                    Loopback Ollama URL
                  </label>
                  <input
                    id="live-dive-endpoint"
                    type="url"
                    value={endpointDraft}
                    onChange={(event) => setEndpointDraft(event.target.value)}
                    onBlur={() => void handleCommitEndpoint()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleCommitEndpoint();
                      }
                    }}
                    placeholder={DEFAULT_LOCAL_OLLAMA_URL}
                    data-testid="live-dive-endpoint-input"
                    className="h-8 rounded-lg border border-border bg-well px-2.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                  />
                  <span className="text-2xs text-faint">
                    Restricted to loopback hosts (127.0.0.1, localhost, [::1]) for air-gapped privacy.
                  </span>
                </div>
              ) : (
                <form onSubmit={(event) => void handleSaveApiKey(event)} className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="live-dive-api-key" className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
                      API Key
                    </label>
                    {settings.hasApiKey && (
                      <span
                        data-testid="live-dive-api-key-configured"
                        className="inline-flex items-center gap-1 rounded-full bg-add/15 px-2 py-0.5 text-2xs font-medium text-add"
                      >
                        <Check className="size-3" aria-hidden />
                        Configured
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="live-dive-api-key"
                      type="password"
                      autoComplete="off"
                      value={apiKeyDraft}
                      onChange={(event) => setApiKeyDraft(event.target.value)}
                      placeholder={settings.hasApiKey ? "Enter new key to replace…" : "Paste provider API key…"}
                      data-testid="live-dive-api-key-input"
                      className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-well px-2.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="secondary"
                      disabled={loading || !apiKeyDraft.trim()}
                      data-testid="live-dive-api-key-save"
                    >
                      Save
                    </Button>
                  </div>
                  {apiKeySavedNotice && (
                    <span className="text-2xs text-add">API key saved securely.</span>
                  )}
                </form>
              )}
            </div>

            {/* Panic Shortcut Strip */}
            <div
              data-testid="live-dive-panic-shortcut"
              className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-well px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2 text-muted-foreground">
                <OctagonX className="size-3.5 text-destructive" aria-hidden />
                <span>
                  <span className="font-medium text-foreground">Panic killswitch:</span> halt any desktop action instantly, or move the mouse physically to take over.
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <kbd className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  {panicDisplay}
                </kbd>
                <span className="text-2xs text-faint">or</span>
                <kbd className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  Esc×2
                </kbd>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
