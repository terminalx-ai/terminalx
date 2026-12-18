import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  AppWindow,
  Check,
  Command,
  Eye,
  Mic,
  MicOff,
  Monitor,
  OctagonX,
  Send,
  ShieldCheck,
  X,
} from "lucide-react";

export const COMPUTER_HUD_STATUS_EVENT = "computer_hud_status";

export type HudActivityState =
  | "idle"
  | "listening"
  | "watching"
  | "driving"
  | "paused_takeover"
  | "awaiting_confirm";

export type HudExecutionMode = "dryRun" | "guide" | "background" | "drive";

export type HudCaptureScope = "activeWindow" | "fullDisplay";

export interface PendingConfirmationPayload {
  confirmId: string;
  summary: string;
  riskReason: string;
  cropDataUrl?: string | null;
  actionLabel?: string | null;
  targetApp?: string | null;
}

export interface HudStatusPayload {
  state: HudActivityState;
  mode: HudExecutionMode;
  scope: HudCaptureScope;
  activeApp?: string | null;
  activeWindowTitle?: string | null;
  pendingConfirmation?: PendingConfirmationPayload | null;
  captureExcluded: boolean;
  micActive: boolean;
  statusMessage?: string | null;
  safeAreaTop?: number;
}

export const DEFAULT_HUD_STATUS: HudStatusPayload = {
  state: "idle",
  mode: "guide",
  scope: "activeWindow",
  activeApp: null,
  activeWindowTitle: null,
  pendingConfirmation: null,
  captureExcluded: true,
  micActive: false,
  statusMessage: null,
  safeAreaTop: 0,
};

const STATE_META: Record<HudActivityState, { label: string; dot: string; badge: string; pulse?: boolean }> = {
  idle: {
    label: "Idle",
    dot: "bg-zinc-400",
    badge: "border-zinc-700/80 bg-zinc-800/80 text-zinc-200",
  },
  listening: {
    label: "Listening",
    dot: "bg-sky-400",
    badge: "border-sky-400/40 bg-sky-500/15 text-sky-200",
    pulse: true,
  },
  watching: {
    label: "Watching",
    dot: "bg-emerald-400",
    badge: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200",
  },
  driving: {
    label: "Driving",
    dot: "bg-blue-400",
    badge: "border-blue-400/45 bg-blue-500/20 text-blue-100",
    pulse: true,
  },
  paused_takeover: {
    label: "Paused · Takeover",
    dot: "bg-amber-400",
    badge: "border-amber-400/50 bg-amber-500/20 text-amber-100",
  },
  awaiting_confirm: {
    label: "Awaiting Confirm",
    dot: "bg-rose-400",
    badge: "border-rose-400/55 bg-rose-500/20 text-rose-100",
    pulse: true,
  },
};

const MODE_OPTIONS: { value: HudExecutionMode; label: string; title: string }[] = [
  { value: "guide", label: "Guide", title: "Show Me annotations without dispatching OS input" },
  { value: "background", label: "Bg", title: "Background accessibility actions only (no focus stealing)" },
  { value: "drive", label: "Drive", title: "Autonomous control with killswitch and confirmation gates" },
  { value: "dryRun", label: "Dry", title: "Preview target geometry without dispatching input" },
];

export function isSafeCropDataUrl(url?: string | null): url is string {
  if (!url) return false;
  return (
    url.startsWith("data:image/png;base64,") ||
    url.startsWith("data:image/jpeg;base64,") ||
    url.startsWith("data:image/webp;base64,")
  );
}

function useReduceTransparency(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof document === "undefined") return false;
    return (
      document.documentElement.hasAttribute("data-reduce-transparency") ||
      (window as unknown as { __TERMINALX_REDUCE_TRANSPARENCY__?: boolean }).__TERMINALX_REDUCE_TRANSPARENCY__ === true
    );
  });

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setReduced(document.documentElement.hasAttribute("data-reduce-transparency"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-transparency"] });
    return () => observer.disconnect();
  }, []);

  return reduced;
}

export interface DiveBarHudProps {
  initialStatus?: HudStatusPayload;
}

export function DiveBarHud({ initialStatus }: DiveBarHudProps = {}) {
  const [status, setStatus] = useState<HudStatusPayload>(() => initialStatus ?? DEFAULT_HUD_STATUS);
  const [composerOpen, setComposerOpen] = useState(false);
  const [commandText, setCommandText] = useState("");
  const [resolvingConfirmId, setResolvingConfirmId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const lastEscTimestampRef = useRef<number>(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reduceTransparency = useReduceTransparency();

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus);
    }
  }, [initialStatus]);

  useEffect(() => {
    let active = true;
    const applyStatus = (incoming: HudStatusPayload | null | undefined) => {
      if (!active || !incoming) return;
      setStatus(incoming);
      setResolvingConfirmId(null);
      setErrorMessage(null);
    };

    const unlistenPromise = listen<HudStatusPayload>(COMPUTER_HUD_STATUS_EVENT, (event) => {
      applyStatus(event.payload);
    }).catch(() => () => {});

    if (!initialStatus) {
      void invoke<HudStatusPayload>("computer_hud_status")
        .then(applyStatus)
        .catch(() => {});
    }

    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [initialStatus]);

  const handleStop = useCallback(async (reason = "hud_stop_button") => {
    setErrorMessage(null);
    try {
      await invoke("computer_hud_stop", { reason });
      setStatus((prev) => ({
        ...prev,
        state: "idle",
        micActive: false,
        pendingConfirmation: null,
      }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  // Local double-Esc killswitch while the Dive Bar has keyboard focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const now = Date.now();
      if (now - lastEscTimestampRef.current <= 400) {
        lastEscTimestampRef.current = 0;
        void handleStop("hud_double_escape");
      } else {
        lastEscTimestampRef.current = now;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleStop]);

  const handleModeChange = async (mode: HudExecutionMode) => {
    setErrorMessage(null);
    try {
      const updated = await invoke<HudStatusPayload>("computer_hud_set_mode", { mode });
      if (updated) setStatus(updated);
      else setStatus((prev) => ({ ...prev, mode }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleScopeToggle = async () => {
    const nextScope: HudCaptureScope = status.scope === "activeWindow" ? "fullDisplay" : "activeWindow";
    setErrorMessage(null);
    try {
      const updated = await invoke<HudStatusPayload>("computer_hud_set_scope", { scope: nextScope });
      if (updated) setStatus(updated);
      else setStatus((prev) => ({ ...prev, scope: nextScope }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleVoiceToggle = async () => {
    const nextActive = !status.micActive;
    setErrorMessage(null);
    try {
      const updated = await invoke<HudStatusPayload>("computer_hud_toggle_voice", { active: nextActive });
      if (updated) setStatus(updated);
      else setStatus((prev) => ({ ...prev, micActive: nextActive }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleToggleComposer = async () => {
    const next = !composerOpen;
    setComposerOpen(next);
    try {
      await invoke("computer_hud_set_expanded", { expanded: next });
    } catch {
      // Ignore outside Tauri runtime.
    }
    if (next) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  const handleCommandSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = commandText.trim();
    if (!trimmed) return;
    setErrorMessage(null);
    try {
      await invoke("computer_hud_submit_command", { text: trimmed });
      setCommandText("");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleResolveConfirm = async (approved: boolean) => {
    const pending = status.pendingConfirmation;
    if (!pending || resolvingConfirmId === pending.confirmId) return;
    setResolvingConfirmId(pending.confirmId);
    setErrorMessage(null);
    try {
      await invoke("computer_hud_resolve_confirm", {
        confirmId: pending.confirmId,
        approved,
      });
      setStatus((prev) => ({
        ...prev,
        state: approved ? "driving" : "idle",
        pendingConfirmation: null,
      }));
    } catch (error) {
      setResolvingConfirmId(null);
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const meta = STATE_META[status.state] ?? STATE_META.idle;
  const pending = status.pendingConfirmation ?? null;
  const surfaceClass = reduceTransparency
    ? "bg-zinc-950 border-zinc-700"
    : "bg-zinc-950/88 border-white/14 backdrop-blur-xl";

  return (
    <div
      data-testid="dive-bar-hud"
      data-state={status.state}
      data-mode={status.mode}
      data-scope={status.scope}
      data-reduce-transparency={String(reduceTransparency)}
      className="flex h-full w-full flex-col items-center gap-2 p-1 text-zinc-100 select-none"
    >
      {/* Compact Dive Bar Pill */}
      <div
        data-tauri-drag-region
        className={`flex h-12 w-full max-w-[632px] items-center justify-between gap-2 rounded-full border px-2.5 shadow-[0_14px_38px_rgba(0,0,0,0.55)] ${surfaceClass}`}
      >
        {/* Left: Live State Badge + Active App */}
        <div className="flex min-w-0 items-center gap-1.5" data-tauri-drag-region>
          <span
            data-testid="hud-state-badge"
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold tracking-tight ${meta.badge}`}
          >
            <span
              className={`h-2 w-2 rounded-full ${meta.dot} ${meta.pulse ? "motion-safe:animate-pulse" : ""}`}
              aria-hidden="true"
            />
            {meta.label}
          </span>

          {status.activeApp ? (
            <span
              data-testid="hud-active-app"
              className="hidden max-w-[104px] truncate rounded-full bg-white/6 px-2 py-0.5 text-[11px] text-zinc-300 sm:inline-flex"
              title={status.activeWindowTitle ? `${status.activeApp} — ${status.activeWindowTitle}` : status.activeApp}
            >
              {status.activeApp}
            </span>
          ) : null}

          {status.captureExcluded ? (
            <span
              data-testid="hud-capture-excluded"
              className="inline-flex items-center text-emerald-400/90"
              title="Excluded from screen capture"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          ) : null}
        </div>

        {/* Center: Execution Mode Segmented Selector */}
        <div
          role="radiogroup"
          aria-label="Execution mode"
          className="no-drag flex items-center rounded-full border border-white/10 bg-white/5 p-0.5"
        >
          {MODE_OPTIONS.map((option) => {
            const active = status.mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                title={option.title}
                data-testid={`hud-mode-${option.value}`}
                onClick={() => void handleModeChange(option.value)}
                className={`rounded-full px-2 py-1 text-[11px] font-medium transition-colors ${
                  active
                    ? option.value === "drive"
                      ? "bg-blue-500 text-white shadow-sm"
                      : "bg-zinc-100 text-zinc-950 shadow-sm"
                    : "text-zinc-300 hover:bg-white/8 hover:text-white"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {/* Right: Scope Toggle, Mic, Command Input, Stop (Esc×2) */}
        <div className="no-drag flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="hud-scope-toggle"
            onClick={() => void handleScopeToggle()}
            title={
              status.scope === "activeWindow"
                ? "Capture scope: Active Window (click for Full Display)"
                : "Capture scope: Full Display (click for Active Window)"
            }
            aria-label={status.scope === "activeWindow" ? "Active Window" : "Full Display"}
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-medium transition-colors ${
              status.scope === "fullDisplay"
                ? "border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                : "border-white/10 bg-white/5 text-zinc-200 hover:bg-white/10"
            }`}
          >
            {status.scope === "activeWindow" ? (
              <>
                <AppWindow className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Window</span>
              </>
            ) : (
              <>
                <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Display</span>
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="hud-mic-toggle"
            aria-pressed={status.micActive}
            aria-label={status.micActive ? "Mute microphone" : "Enable microphone"}
            onClick={() => void handleVoiceToggle()}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
              status.micActive
                ? "border-sky-400/60 bg-sky-500/25 text-sky-200"
                : "border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10 hover:text-white"
            }`}
          >
            {status.micActive ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            data-testid="hud-composer-toggle"
            aria-expanded={composerOpen}
            aria-label="Toggle quick command input"
            onClick={() => void handleToggleComposer()}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
              composerOpen
                ? "border-white/30 bg-white/16 text-white"
                : "border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10 hover:text-white"
            }`}
          >
            <Command className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="hud-stop-button"
            onClick={() => void handleStop("hud_stop_button")}
            className="inline-flex items-center gap-1 rounded-full border border-rose-500/50 bg-rose-600/90 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm transition-colors hover:bg-rose-500"
            title="Emergency stop (double-tap Escape)"
          >
            <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Stop</span>
            <kbd className="rounded bg-black/25 px-1 py-0.5 font-mono text-[9.5px] leading-none text-rose-100">Esc×2</kbd>
          </button>
        </div>
      </div>

      {/* Optional Quick Text Command Input */}
      {composerOpen && !pending ? (
        <form
          data-testid="hud-command-form"
          onSubmit={(event) => void handleCommandSubmit(event)}
          className={`no-drag flex w-full max-w-[632px] items-center gap-2 rounded-2xl border px-3 py-1.5 shadow-xl ${surfaceClass}`}
        >
          <Eye className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            data-testid="hud-command-input"
            value={commandText}
            onChange={(event) => setCommandText(event.target.value)}
            placeholder="Tell Live Dive what to show or do..."
            className="min-w-0 flex-1 bg-transparent text-xs text-zinc-100 placeholder:text-zinc-400 focus:outline-none"
          />
          <button
            type="submit"
            data-testid="hud-command-submit"
            disabled={!commandText.trim()}
            className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 transition-opacity disabled:opacity-40"
          >
            <Send className="h-3 w-3" aria-hidden="true" />
            <span>Send</span>
          </button>
        </form>
      ) : null}

      {/* Non-Bypassable Confirm Pill Expansion */}
      {pending ? (
        <section
          role="alertdialog"
          aria-labelledby="hud-confirm-title"
          aria-describedby="hud-confirm-reason"
          data-testid="hud-confirm-pill"
          data-confirm-id={pending.confirmId}
          className={`no-drag flex w-full max-w-[632px] flex-col gap-2.5 rounded-2xl border border-rose-400/55 p-3.5 shadow-[0_18px_48px_rgba(0,0,0,0.65)] ${
            reduceTransparency ? "bg-zinc-950" : "bg-zinc-950/95 backdrop-blur-xl"
          }`}
        >
          <div className="flex items-start gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-rose-500/20 text-rose-300">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 id="hud-confirm-title" className="text-xs font-semibold text-zinc-50">
                  Confirm High-Risk Action
                </h2>
                {pending.targetApp ? (
                  <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    {pending.targetApp}
                  </span>
                ) : null}
                {pending.actionLabel ? (
                  <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-200">
                    {pending.actionLabel}
                  </span>
                ) : null}
              </div>
              <p data-testid="hud-confirm-summary" className="mt-1 text-xs font-medium text-zinc-100">
                {pending.summary}
              </p>
              <p id="hud-confirm-reason" data-testid="hud-confirm-reason" className="mt-0.5 text-[11px] text-rose-200/90">
                {pending.riskReason}
              </p>
            </div>

            {isSafeCropDataUrl(pending.cropDataUrl) ? (
              <img
                data-testid="hud-confirm-crop"
                src={pending.cropDataUrl}
                alt="Target preview"
                className="h-16 w-24 shrink-0 rounded-lg border border-white/15 object-cover"
              />
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-2.5">
            <span className="text-[10.5px] text-zinc-400">Requires direct click — cannot be approved by agents</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="hud-confirm-deny"
                disabled={resolvingConfirmId === pending.confirmId}
                onClick={() => void handleResolveConfirm(false)}
                className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/8 px-3 py-1 text-xs font-medium text-zinc-100 transition-colors hover:bg-white/15 disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Deny</span>
              </button>
              <button
                type="button"
                data-testid="hud-confirm-approve"
                disabled={resolvingConfirmId === pending.confirmId}
                onClick={() => void handleResolveConfirm(true)}
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500 px-3.5 py-1 text-xs font-semibold text-zinc-950 transition-colors hover:bg-emerald-400 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Approve Once</span>
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {errorMessage ? (
        <div
          role="status"
          data-testid="hud-error"
          className="w-full max-w-[632px] rounded-xl border border-rose-500/40 bg-rose-950/90 px-3 py-1 text-[11px] text-rose-200"
        >
          {errorMessage}
        </div>
      ) : null}
    </div>
  );
}
