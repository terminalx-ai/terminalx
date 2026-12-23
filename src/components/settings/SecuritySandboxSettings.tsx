import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Ban,
  Check,
  Cpu,
  GitBranch,
  Lock,
  Plus,
  Server,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { OnyxSelect, type OnyxSelectOption } from "@/components/ui/select";
import { cn } from "@/lib/cn";
import { useSessionStore } from "@/lib/sessions";
import { useSettingsFile } from "@/lib/settingsFile";
import {
  ALLOWLIST_ENFORCE_UNSUPPORTED_NOTE,
  ALLOWLIST_WARN_ADVISORY_NOTE,
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
  allSecurityProfiles,
  basePresetIdForProfile,
  builtinProfileById,
  defaultSecurityProfilesSettings,
  formatSandboxBackendHeadline,
  isBuiltinPresetId,
  normalizeSecurityProfilesSettings,
  osSandbox,
  prepareScopedProfileMutation,
  resetScopedProfileToPresetDefaults,
  resolveActiveSecurityProfileForWorkspace,
  resolveSecurityProfileById,
  type BuiltinPresetId,
  type NetworkMode,
  type OsSandboxStatus,
  type SandboxEnforcement,
  type SecurityProfile,
  type SecurityProfileCommandPreview,
  type SecurityProfileValidationResult,
  type SecurityProfilesSettings,
} from "@/lib/osSandbox";
import { SettingsHeaderActions } from "./settingsHeaderActions";
import { RegisteredSetting } from "./settingsRegistry";

const GLOBAL_SCOPE = "__global__";

interface PresetCardMeta {
  id: BuiltinPresetId;
  title: string;
  description: string;
  footerLeft: string;
  footerRight: string;
  icon: LucideIcon;
  tone: "neutral" | "accent" | "warning";
}

const PRESET_CARDS: readonly PresetCardMeta[] = [
  {
    id: PRESET_WORKSPACE_STRICT,
    title: "Workspace Strict",
    description:
      "Write access locked to current repo and temp dir. All outbound network blocked.",
    footerLeft: "FS: Repo only",
    footerRight: "Net: Offline",
    icon: Lock,
    tone: "neutral",
  },
  {
    id: PRESET_WORKSPACE_NETWORK,
    title: "Workspace + Network",
    description:
      "Confines writes to the workspace, temp, and tool cache directories while allowing system reads and outbound network.",
    footerLeft: "FS: Scoped",
    footerRight: "Net: Allowed",
    icon: ShieldCheck,
    tone: "accent",
  },
  {
    id: PRESET_UNRESTRICTED,
    title: "Unrestricted",
    description:
      "Direct host execution without OS sandbox confinement. Preserves default local process permissions.",
    footerLeft: "FS: Host user",
    footerRight: "Net: Full",
    icon: ShieldOff,
    tone: "warning",
  },
];

const ENFORCEMENT_OPTIONS: { value: SandboxEnforcement; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "warn", label: "Warn" },
  { value: "enforce", label: "Enforce" },
];

const NETWORK_MODE_OPTIONS: { value: NetworkMode; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
  { value: "allowlist", label: "Allowlist" },
];

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

function runtimeDescription(status: OsSandboxStatus): string {
  if (!status.available) {
    return (
      status.diagnostics[0] ??
      `Local OS sandbox enforcement is unavailable on ${status.platform}.`
    );
  }
  if (status.backend === "seatbelt") {
    const binary = status.binaryPath || "/usr/bin/sandbox-exec";
    return `Using native ${binary} profile compiler · Linux hosts automatically use bwrap + seccomp.`;
  }
  if (status.backend === "bwrap") {
    const ver = status.version ? ` (${status.version})` : "";
    const seccomp = status.supportsSeccomp ? " + seccomp-BPF filter" : "";
    return `Using Bubblewrap${ver}${seccomp} for isolated local process execution.`;
  }
  return status.diagnostics[0] ?? "No OS sandbox backend detected on this host.";
}

interface ChipListEditorProps {
  items: string[];
  addLabel: string;
  inputAriaLabel: string;
  placeholder: string;
  tone: "ok" | "danger" | "neutral";
  disabled?: boolean;
  lockedItems?: readonly string[];
  onAdd: (value: string) => void;
  onRemove: (value: string) => void;
}

function ChipListEditor({
  items,
  addLabel,
  inputAriaLabel,
  placeholder,
  tone,
  disabled,
  lockedItems = [],
  onAdd,
  onRemove,
}: ChipListEditorProps) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);

  const commit = () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setAdding(false);
      return;
    }
    onAdd(trimmed);
    setDraft("");
    setAdding(false);
  };

  const chipToneClass =
    tone === "ok"
      ? "border-add/25 bg-add/10 text-foreground"
      : tone === "danger"
        ? "border-destructive/25 bg-destructive/10 text-destructive"
        : "border-hairline bg-veil-raised text-secondary-foreground";

  return (
    <div className="flex flex-1 flex-wrap items-center gap-1.5">
      {lockedItems.map((locked) => (
        <span
          key={`locked:${locked}`}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-2xs",
            chipToneClass,
          )}
        >
          <span>{locked}</span>
        </span>
      ))}
      {items.map((item) => (
        <span
          key={item}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-2xs",
            chipToneClass,
          )}
        >
          {tone === "danger" && <Ban aria-hidden className="size-3 shrink-0" />}
          <span>{item}</span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove ${item}`}
            onClick={() => onRemove(item)}
            className="inline-flex size-3.5 items-center justify-center rounded-sm opacity-65 outline-none transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-30"
          >
            <X aria-hidden className="size-3" />
          </button>
        </span>
      ))}
      {adding ? (
        <div className="inline-flex items-center gap-1">
          <input
            ref={inputRef}
            type="text"
            aria-label={inputAriaLabel}
            placeholder={placeholder}
            value={draft}
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDraft("");
                setAdding(false);
              }
            }}
            className="h-7 w-44 rounded-lg border border-hairline-strong bg-well px-2 font-mono text-2xs text-foreground placeholder:text-placeholder outline-none focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20"
          />
          <Button size="xs" variant="outline" disabled={disabled || !draft.trim()} onClick={commit}>
            Add
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Cancel adding entry"
            onClick={() => {
              setDraft("");
              setAdding(false);
            }}
          >
            <X aria-hidden />
          </Button>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => setAdding(true)}
          className="inline-flex items-center gap-1 rounded-lg border border-dashed border-hairline-strong px-2 py-1 text-2xs text-muted-foreground outline-none transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40"
        >
          <Plus aria-hidden className="size-3" />
          <span>{addLabel}</span>
        </button>
      )}
    </div>
  );
}

/** Settings → Security & Sandbox (local OS sandbox engine + declarative SecurityProfile editor). */
export function SecuritySandboxSettings() {
  const { revision } = useSettingsFile();
  const { projects } = useSessionStore();
  const repositories = useMemo(
    () => projects.filter((project) => !project.archived),
    [projects],
  );

  const [status, setStatus] = useState<OsSandboxStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [preview, setPreview] = useState<SecurityProfileCommandPreview | null>(null);

  const [settings, setSettings] = useState<SecurityProfilesSettings>(() =>
    defaultSecurityProfilesSettings(),
  );
  const [catalogProfiles, setCatalogProfiles] = useState<SecurityProfile[]>([]);
  const [selectedScope, setSelectedScope] = useState<string>(GLOBAL_SCOPE);
  const [validation, setValidation] = useState<SecurityProfileValidationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setStatusLoading(true);
    try {
      const [statusRes, profilesRes, settingsRes] = await Promise.allSettled([
        osSandbox.status(),
        osSandbox.listProfiles(),
        osSandbox.getSettings(),
      ]);
      if (statusRes.status === "fulfilled") {
        setStatus(statusRes.value);
      }
      if (profilesRes.status === "fulfilled" && Array.isArray(profilesRes.value)) {
        setCatalogProfiles(profilesRes.value);
      }
      if (settingsRes.status === "fulfilled" && settingsRes.value) {
        setSettings(normalizeSecurityProfilesSettings(settingsRes.value));
      }
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, revision]);

  const allProfiles = useMemo(
    () => allSecurityProfiles(settings, catalogProfiles),
    [settings, catalogProfiles],
  );

  const scopedProjectPath = selectedScope === GLOBAL_SCOPE ? null : selectedScope;
  const projectHasOverride =
    scopedProjectPath !== null &&
    Object.prototype.hasOwnProperty.call(settings.projectProfiles, scopedProjectPath);

  const activeProfile = useMemo(() => {
    if (scopedProjectPath) {
      return resolveActiveSecurityProfileForWorkspace(
        settings,
        scopedProjectPath,
        catalogProfiles,
      );
    }
    return (
      resolveSecurityProfileById(settings, settings.defaultProfile, catalogProfiles) ??
      builtinProfileById(PRESET_UNRESTRICTED)!
    );
  }, [settings, scopedProjectPath, catalogProfiles]);

  const effectiveEnforcement: SandboxEnforcement =
    settings.enforcementOverride ?? activeProfile.enforcement;

  const activeBasePreset = basePresetIdForProfile(activeProfile.id);
  const isCustomOverride = !activeProfile.builtin;

  // Validate active profile reactively whenever it changes.
  useEffect(() => {
    let live = true;
    osSandbox
      .validateProfile(activeProfile)
      .then((result) => {
        if (live) setValidation(result);
      })
      .catch(() => {
        // Ignore validation IPC failure in non-Tauri preview environments.
      });
    return () => {
      live = false;
    };
  }, [activeProfile]);

  const persistSettings = useCallback(
    async (next: SecurityProfilesSettings, successNotice?: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const saved = await osSandbox.saveSettings(next);
        setSettings(saved);
        if (successNotice) setNotice(successNotice);
      } catch (err: unknown) {
        setError(formatError(err));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const assignProfileToScope = useCallback(
    (baseSettings: SecurityProfilesSettings, profileId: string): SecurityProfilesSettings => {
      if (scopedProjectPath) {
        return {
          ...baseSettings,
          projectProfiles: {
            ...baseSettings.projectProfiles,
            [scopedProjectPath]: profileId,
          },
        };
      }
      return {
        ...baseSettings,
        defaultProfile: profileId,
      };
    },
    [scopedProjectPath],
  );

  const handleSelectPreset = async (presetId: BuiltinPresetId) => {
    const preset = builtinProfileById(presetId);
    if (!preset) return;
    if (scopedProjectPath) {
      const next = assignProfileToScope(settings, presetId);
      await persistSettings(next);
      return;
    }
    // Clear an enforcement override that would contradict switching to/from Unrestricted
    // only on the global scope, leaving project-scoped edits untouched.
    const nextOverride =
      presetId === PRESET_UNRESTRICTED
        ? null
        : settings.enforcementOverride === "off"
          ? null
          : settings.enforcementOverride ?? null;
    const next = assignProfileToScope(
      { ...settings, enforcementOverride: nextOverride },
      presetId,
    );
    await persistSettings(next);
  };

  const handleEnforcementChange = async (mode: SandboxEnforcement) => {
    const next: SecurityProfilesSettings = {
      ...settings,
      enforcementOverride: mode,
    };
    await persistSettings(next);
  };

  const handleSelectCustomProfile = async (value: string) => {
    if (scopedProjectPath && value === "__inherit__") {
      const nextProjects = { ...settings.projectProfiles };
      delete nextProjects[scopedProjectPath];
      await persistSettings(
        { ...settings, projectProfiles: nextProjects },
        "Project now inherits the global security profile.",
      );
      return;
    }
    const next = assignProfileToScope(settings, value);
    await persistSettings(next);
  };

  const updateActivePolicy = async (
    mutate: (draft: SecurityProfile) => SecurityProfile,
  ) => {
    const { nextSettings, mutatedProfile } = prepareScopedProfileMutation(
      settings,
      scopedProjectPath,
      activeProfile,
      mutate,
    );

    // Live pre-save validation through Rust `validate_security_profile`.
    try {
      const check = await osSandbox.validateProfile(mutatedProfile);
      setValidation(check);
      if (!check.valid) {
        setError(check.errors.join(" "));
        return;
      }
    } catch {
      // If validation RPC is unavailable in a mocked environment, continue to save.
    }

    await persistSettings(nextSettings);
  };

  const handleResetToPresetDefaults = async () => {
    const next = resetScopedProfileToPresetDefaults(
      settings,
      scopedProjectPath,
      activeProfile,
    );
    await persistSettings(
      next,
      scopedProjectPath ? "Restored project preset defaults." : "Restored preset defaults.",
    );
  };

  const handleVerifyRuntime = async () => {
    setVerifying(true);
    setError(null);
    setNotice(null);
    try {
      const freshStatus = await osSandbox.status();
      setStatus(freshStatus);
      const workspaceDir = scopedProjectPath ?? repositories[0]?.path ?? "/tmp";
      try {
        const previewRes = await osSandbox.previewCommand({
          profileId: activeProfile.id,
          workspaceDir,
          program: "git",
          args: ["status"],
          customProfile: activeProfile,
        });
        setPreview(previewRes);
      } catch (previewErr: unknown) {
        setPreview(null);
        setError(formatError(previewErr));
      }
    } catch (err: unknown) {
      setError(formatError(err));
    } finally {
      setVerifying(false);
    }
  };

  const scopeOptions = useMemo<OnyxSelectOption[]>(() => {
    const options: OnyxSelectOption[] = [
      {
        value: GLOBAL_SCOPE,
        label: "All workspaces (Global default)",
      },
    ];
    for (const repo of repositories) {
      const hasOverride = Object.prototype.hasOwnProperty.call(
        settings.projectProfiles,
        repo.path,
      );
      options.push({
        value: repo.path,
        label: repo.name,
        note: hasOverride ? "Override" : undefined,
        title: repo.path,
      });
    }
    return options;
  }, [repositories, settings.projectProfiles]);

  const customSelectableProfiles = useMemo(
    () => allProfiles.filter((p) => !isBuiltinPresetId(p.id) && !basePresetIdForProfile(p.id)),
    [allProfiles],
  );

  const profileSelectOptions = useMemo<OnyxSelectOption[]>(() => {
    const opts: OnyxSelectOption[] = [];
    if (scopedProjectPath) {
      opts.push({
        value: "__inherit__",
        label: "Inherit global default",
        note: projectHasOverride ? undefined : "Active",
      });
    }
    for (const profile of allProfiles) {
      opts.push({
        value: profile.id,
        label: profile.name,
        note: profile.builtin ? "Built-in" : "Custom",
      });
    }
    return opts;
  }, [allProfiles, scopedProjectPath, projectHasOverride]);

  const addUnique = (list: string[], value: string) =>
    list.includes(value) ? list : [...list, value];

  const removeItem = (list: string[], value: string) =>
    list.filter((entry) => entry !== value);

  const mcpAllowlistEnabled = activeProfile.allowedMcpServers !== null && activeProfile.allowedMcpServers !== undefined;
  const mcpAllowedServers = activeProfile.allowedMcpServers ?? [];

  return (
    <div className="flex flex-col gap-5 @container/sandbox" data-testid="security-sandbox-settings">
      <SettingsHeaderActions>
        <RegisteredSetting setting="securitySandbox.enforcement">
          <div className="flex items-center">
            <Segmented
              aria-label="Enforcement mode"
              value={effectiveEnforcement}
              disabled={busy}
              options={ENFORCEMENT_OPTIONS}
              onChange={(value) => void handleEnforcementChange(value)}
            />
          </div>
        </RegisteredSetting>
      </SettingsHeaderActions>

      {/* Top Runtime Status Strip */}
      <RegisteredSetting setting="securitySandbox.runtime">
        <section
          aria-label="OS sandbox runtime status"
          data-testid="sandbox-runtime-status"
          className="rounded-card border border-hairline bg-card px-4 py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline",
                  status?.available
                    ? "bg-add/15 text-add"
                    : "bg-warning/15 text-warning",
                )}
              >
                {status?.available ? (
                  <Cpu aria-hidden className="size-4" />
                ) : (
                  <AlertTriangle aria-hidden className="size-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {statusLoading && !status
                      ? "Checking host OS sandbox…"
                      : status
                        ? formatSandboxBackendHeadline(status)
                        : "OS Sandbox · Status unavailable"}
                  </span>
                  {status && (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
                        status.available
                          ? "border-pill-success-border bg-pill-success-bg text-pill-success-fg"
                          : "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 rounded-full",
                          status.available ? "bg-add" : "bg-warning",
                        )}
                      />
                      {status.available ? "Active Kernel Hook" : "Unavailable"}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">
                  {status
                    ? runtimeDescription(status)
                    : "Inspects macOS Seatbelt or Linux Bubblewrap availability for local agent execution."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={verifying || statusLoading}
              onClick={() => void handleVerifyRuntime()}
              className="shrink-0"
            >
              {verifying ? (
                <ProcessingMark size={14} tone="current" decorative />
              ) : (
                <Activity aria-hidden className="size-3.5" />
              )}
              <span>{verifying ? "Verifying…" : "Verify Runtime"}</span>
            </Button>
          </div>

          {preview && (
            <div
              data-testid="sandbox-runtime-preview"
              className="mt-3 rounded-lg border border-hairline bg-well px-3 py-2 text-2xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  Dry-run command preview ({preview.sandboxApplied ? `wrapped with ${preview.backend}` : "unsandboxed"})
                </span>
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  className="text-faint hover:text-foreground"
                >
                  Dismiss
                </button>
              </div>
              <p className="mt-1 truncate font-mono text-muted-foreground" title={`${preview.program} ${preview.args.join(" ")}`}>
                {preview.program} {preview.args.join(" ")}
              </p>
              {preview.blockedReason && (
                <p className="mt-1 text-destructive">Blocked: {preview.blockedReason}</p>
              )}
              {preview.warnings.length > 0 && (
                <div className="mt-1 flex flex-col gap-0.5 text-warning">
                  {preview.warnings.map((warnMsg) => (
                    <p key={warnMsg}>Warning: {warnMsg}</p>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      </RegisteredSetting>

      {error && (
        <div
          role="alert"
          data-testid="sandbox-error-banner"
          className="rounded-lg border border-pill-error-border bg-pill-error-bg px-3.5 py-2.5 text-xs text-pill-error-fg"
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="rounded-lg border border-hairline bg-veil-raised px-3.5 py-2 text-xs text-muted-foreground"
        >
          {notice}
        </div>
      )}

      {/* Scope & Custom Profile Picker (OnyxSelect, zero native <select>) */}
      {(repositories.length > 0 || customSelectableProfiles.length > 0) && (
        <section
          aria-label="Security profile scope"
          className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-hairline bg-card px-4 py-2.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
            <span className="shrink-0 text-xs font-medium text-foreground">Scope</span>
            <OnyxSelect
              aria-label="Security profile scope"
              value={selectedScope}
              onValueChange={setSelectedScope}
              options={scopeOptions}
              disabled={busy}
              className="w-full min-w-[16.5rem] sm:w-auto"
            />
          </div>
          {(scopedProjectPath || customSelectableProfiles.length > 0) && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-xs text-muted-foreground">Profile</span>
              <OnyxSelect
                aria-label="Assigned security profile"
                value={
                  scopedProjectPath && !projectHasOverride
                    ? "__inherit__"
                    : activeProfile.id
                }
                onValueChange={(val) => void handleSelectCustomProfile(val)}
                options={profileSelectOptions}
                disabled={busy}
                className="w-52"
              />
            </div>
          )}
        </section>
      )}

      {/* 3 Selectable Built-In Security Profile Preset Cards */}
      <RegisteredSetting setting="securitySandbox.profile">
        <section aria-label="Security Profile" className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-2xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
              Security Profile
            </h3>
            <span className="text-2xs text-faint">
              Applies to new agent turns &amp; subagent shells
            </span>
          </div>

          <div
            role="radiogroup"
            aria-label="Security profile preset"
            className="grid grid-cols-1 gap-3 @[36rem]/sandbox:grid-cols-3"
          >
            {PRESET_CARDS.map((card) => {
              const Icon = card.icon;
              const selected = activeBasePreset === card.id;
              const customized = selected && isCustomOverride;
              return (
                <button
                  key={card.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy}
                  data-testid={`sandbox-preset-${card.id}`}
                  onClick={() => void handleSelectPreset(card.id)}
                  className={cn(
                    "flex flex-col justify-between rounded-card border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
                    selected
                      ? "border-accent/70 bg-selected ring-1 ring-inset ring-accent/25"
                      : "border-hairline bg-card hover:bg-surface-hover",
                  )}
                >
                  <div>
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Icon
                          aria-hidden
                          className={cn(
                            "size-3.5 shrink-0",
                            selected && card.tone === "accent"
                              ? "text-accent"
                              : card.tone === "warning"
                                ? "text-warning"
                                : selected
                                  ? "text-accent"
                                  : "text-muted-foreground",
                          )}
                        />
                        <span
                          className={cn(
                            "text-xs leading-snug text-foreground",
                            selected ? "font-semibold" : "font-medium",
                          )}
                        >
                          {card.title}
                        </span>
                      </div>
                      <span
                        aria-hidden
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                          selected
                            ? "border-accent bg-accent text-accent-foreground"
                            : "border-hairline-strong bg-transparent",
                        )}
                      >
                        {selected && <Check className="size-2.5" />}
                      </span>
                    </div>
                    <p
                      className={cn(
                        "mt-2 text-2xs leading-relaxed",
                        selected ? "text-secondary-foreground" : "text-muted-foreground",
                      )}
                    >
                      {card.description}
                    </p>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-hairline pt-2.5 font-mono text-3xs">
                    <span
                      className={cn(
                        "flex flex-wrap items-center gap-x-1.5 gap-y-0.5",
                        card.tone === "warning" && !selected
                          ? "text-warning"
                          : selected
                            ? "text-accent"
                            : "text-faint",
                      )}
                    >
                      <span className="whitespace-nowrap">{card.footerLeft}</span>
                      <span aria-hidden>·</span>
                      <span className="whitespace-nowrap">{card.footerRight}</span>
                    </span>
                    {customized ? (
                      <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-sans text-3xs font-medium text-accent">
                        Custom
                      </span>
                    ) : card.id === PRESET_UNRESTRICTED &&
                      settings.defaultProfile === PRESET_UNRESTRICTED &&
                      selected ? (
                      <span className="shrink-0 rounded bg-veil-strong px-1.5 py-0.5 font-sans text-3xs font-medium text-muted-foreground">
                        Default
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </RegisteredSetting>

      {/* Live Validation Feedback */}
      {validation && (!validation.valid || validation.warnings.length > 0) && (
        <div
          data-testid="sandbox-validation-feedback"
          className="flex flex-col gap-1.5"
        >
          {validation.errors.map((errMsg) => (
            <div
              key={errMsg}
              role="alert"
              className="rounded-lg border border-pill-error-border bg-pill-error-bg px-3.5 py-2 text-xs text-pill-error-fg"
            >
              {errMsg}
            </div>
          ))}
          {validation.warnings.map((warnMsg) => (
            <div
              key={warnMsg}
              role="status"
              className="rounded-lg border border-pill-waiting-border bg-pill-waiting-bg px-3.5 py-2 text-xs text-pill-waiting-fg"
            >
              {warnMsg}
            </div>
          ))}
        </div>
      )}

      {/* Declarative Policy Rules Editor */}
      <RegisteredSetting setting="securitySandbox.policy">
        <section
          aria-label="Declarative Policy Rules"
          className="overflow-hidden rounded-card border border-hairline bg-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-veil-card px-4 py-2.5">
            <div className="flex items-center gap-2">
              <SlidersHorizontal aria-hidden className="size-3.5 text-muted-foreground" />
              <h3 className="text-xs font-medium text-foreground">
                Declarative Policy Rules
              </h3>
            </div>
            <button
              type="button"
              disabled={
                busy ||
                (scopedProjectPath
                  ? !projectHasOverride || !isCustomOverride
                  : !isCustomOverride && settings.enforcementOverride === null)
              }
              onClick={() => void handleResetToPresetDefaults()}
              className="text-2xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Reset to preset defaults
            </button>
          </div>

          <div className="divide-y divide-hairline">
            {/* Row 1: Writable Paths */}
            <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="shrink-0 sm:w-48">
                <div className="text-xs font-medium text-foreground">Writable Paths</div>
                <div className="mt-0.5 text-2xs text-faint">
                  Directories processes may mutate
                </div>
              </div>
              <ChipListEditor
                items={activeProfile.writablePaths}
                lockedItems={
                  activeProfile.confineWritesToWorkspace ? ["./workspace", "/tmp"] : []
                }
                addLabel="Add path"
                inputAriaLabel="Add writable path"
                placeholder="~/.cache/cargo"
                tone="ok"
                disabled={busy}
                onAdd={(value) =>
                  void updateActivePolicy((draft) => ({
                    ...draft,
                    confineWritesToWorkspace: true,
                    writablePaths: addUnique(draft.writablePaths, value),
                  }))
                }
                onRemove={(value) =>
                  void updateActivePolicy((draft) => ({
                    ...draft,
                    writablePaths: removeItem(draft.writablePaths, value),
                  }))
                }
              />
            </div>

            {/* Row 2: Denied Sensitive Paths */}
            <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="shrink-0 sm:w-48">
                <div className="text-xs font-medium text-foreground">
                  Denied Sensitive Paths
                </div>
                <div className="mt-0.5 text-2xs text-faint">
                  Hard-blocked for read &amp; write
                </div>
              </div>
              <ChipListEditor
                items={activeProfile.deniedReadPaths}
                addLabel="Deny path"
                inputAriaLabel="Add denied sensitive path"
                placeholder="~/.ssh"
                tone="danger"
                disabled={busy}
                onAdd={(value) =>
                  void updateActivePolicy((draft) => ({
                    ...draft,
                    deniedReadPaths: addUnique(draft.deniedReadPaths, value),
                  }))
                }
                onRemove={(value) =>
                  void updateActivePolicy((draft) => ({
                    ...draft,
                    deniedReadPaths: removeItem(draft.deniedReadPaths, value),
                  }))
                }
              />
            </div>

            {/* Row 3: Network Egress Policy */}
            <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="shrink-0 sm:w-48">
                <div className="text-xs font-medium text-foreground">
                  Network Egress Policy
                </div>
                <div className="mt-0.5 text-2xs text-faint">
                  Allowed registries &amp; blocked hosts
                </div>
              </div>
              <div className="flex flex-1 flex-col gap-2.5">
                <div>
                  <Segmented
                    aria-label="Network mode"
                    value={activeProfile.networkMode}
                    disabled={busy}
                    options={NETWORK_MODE_OPTIONS}
                    onChange={(mode) =>
                      void updateActivePolicy((draft) => ({
                        ...draft,
                        networkMode: mode,
                      }))
                    }
                  />
                </div>

                {activeProfile.networkMode === "deny" ? (
                  <p className="text-2xs text-muted-foreground">
                    All outbound network connections are blocked at the OS kernel layer.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {activeProfile.networkMode === "allowlist" && effectiveEnforcement === "enforce" && (
                      <p
                        role="alert"
                        data-testid="sandbox-allowlist-diagnostic"
                        className="rounded-lg border border-pill-error-border bg-pill-error-bg px-2.5 py-1.5 text-2xs text-pill-error-fg"
                      >
                        {ALLOWLIST_ENFORCE_UNSUPPORTED_NOTE}
                      </p>
                    )}
                    {activeProfile.networkMode === "allowlist" && effectiveEnforcement === "warn" && (
                      <p
                        role="status"
                        data-testid="sandbox-allowlist-diagnostic"
                        className="rounded-lg border border-pill-waiting-border bg-pill-waiting-bg px-2.5 py-1.5 text-2xs text-pill-waiting-fg"
                      >
                        {ALLOWLIST_WARN_ADVISORY_NOTE}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-10 shrink-0 text-3xs font-semibold uppercase tracking-wider text-faint">
                        Allow
                      </span>
                      <ChipListEditor
                        items={activeProfile.allowedDomains}
                        addLabel="Allow domain"
                        inputAriaLabel="Add allowed domain"
                        placeholder="registry.npmjs.org"
                        tone="neutral"
                        disabled={busy}
                        onAdd={(value) =>
                          void updateActivePolicy((draft) => ({
                            ...draft,
                            allowedDomains: addUnique(draft.allowedDomains, value),
                          }))
                        }
                        onRemove={(value) =>
                          void updateActivePolicy((draft) => ({
                            ...draft,
                            allowedDomains: removeItem(draft.allowedDomains, value),
                          }))
                        }
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-10 shrink-0 text-3xs font-semibold uppercase tracking-wider text-faint">
                        Deny
                      </span>
                      <ChipListEditor
                        items={activeProfile.deniedDomains}
                        addLabel="Deny domain"
                        inputAriaLabel="Add denied domain"
                        placeholder="*.internal.local"
                        tone="danger"
                        disabled={busy}
                        onAdd={(value) =>
                          void updateActivePolicy((draft) => ({
                            ...draft,
                            deniedDomains: addUnique(draft.deniedDomains, value),
                          }))
                        }
                        onRemove={(value) =>
                          void updateActivePolicy((draft) => ({
                            ...draft,
                            deniedDomains: removeItem(draft.deniedDomains, value),
                          }))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Row 4: Guard Toggles */}
            <div className="flex flex-col gap-3 px-4 py-3">
              <div className="grid grid-cols-1 gap-4 @[34rem]/sandbox:grid-cols-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <GitBranch aria-hidden className="size-3.5 text-muted-foreground" />
                      <span>Git Push Guard</span>
                    </div>
                    <p className="mt-0.5 text-2xs text-faint">
                      Block git push and remote mutations before spawning
                    </p>
                  </div>
                  <Switch
                    aria-label="Git Push Guard"
                    checked={activeProfile.blockGitPush}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      void updateActivePolicy((draft) => ({
                        ...draft,
                        blockGitPush: checked,
                      }))
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Server aria-hidden className="size-3.5 text-muted-foreground" />
                      <span>MCP Server Allowlist</span>
                    </div>
                    <p className="mt-0.5 text-2xs text-faint">
                      Restrict agent tool calls to explicitly permitted MCP servers
                    </p>
                  </div>
                  <Switch
                    aria-label="MCP Server Allowlist"
                    checked={mcpAllowlistEnabled}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      void updateActivePolicy((draft) => ({
                        ...draft,
                        allowedMcpServers: checked ? (draft.allowedMcpServers ?? []) : null,
                      }))
                    }
                  />
                </div>
              </div>

              {mcpAllowlistEnabled && (
                <div className="flex flex-col gap-2 border-t border-hairline pt-2.5 sm:flex-row sm:items-center">
                  <span className="shrink-0 text-3xs font-semibold uppercase tracking-wider text-faint">
                    Allowed MCP servers
                  </span>
                  <ChipListEditor
                    items={mcpAllowedServers}
                    addLabel="Allow server"
                    inputAriaLabel="Add allowed MCP server"
                    placeholder="github"
                    tone="neutral"
                    disabled={busy}
                    onAdd={(value) =>
                      void updateActivePolicy((draft) => ({
                        ...draft,
                        allowedMcpServers: addUnique(draft.allowedMcpServers ?? [], value),
                      }))
                    }
                    onRemove={(value) =>
                      void updateActivePolicy((draft) => ({
                        ...draft,
                        allowedMcpServers: removeItem(draft.allowedMcpServers ?? [], value),
                      }))
                    }
                  />
                </div>
              )}
            </div>
          </div>
        </section>
      </RegisteredSetting>
    </div>
  );
}
