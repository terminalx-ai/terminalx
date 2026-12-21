import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  Search,
  Shield,
  ShieldAlert,
  Zap,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { Switch } from "@/components/ui/controls";
import type { ModelInfo } from "@/lib/api";
import { cn } from "@/lib/cn";
import { prettyModelId } from "@/lib/models";
import type { BotAccess } from "@/types/bots";

/** Agents the runtime currently supports for bots (role, memory & access enforcement). */
export const BOT_SUPPORTED_HARNESSES = new Set(["claude", "codex", "antigravity"]);

const DEFAULT_BOT_HARNESSES: readonly { id: string; name: string }[] = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
];

const EFFORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

const PERMISSION_OPTIONS: {
  value: BotAccess;
  label: string;
  note: string;
  badge?: string;
}[] = [
  {
    value: "full",
    label: "Full access",
    note: "Runs commands, edits files, and acts without asking.",
    badge: "Default",
  },
  {
    value: "askOutward",
    label: "Ask outward",
    note: "Works locally; asks before pushing, commenting, or messaging.",
  },
  {
    value: "readReport",
    label: "Read & report",
    note: "Reads code and writes reports only.",
  },
];

const FALLBACK_MODELS: Record<string, { id: string; label: string }[]> = {
  claude: [
    { id: "claude-opus-4-6", label: "Opus" },
    { id: "claude-sonnet-4-6", label: "Sonnet" },
    { id: "claude-haiku-4-5", label: "Haiku" },
  ],
  codex: [
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
  ],
  antigravity: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  ],
};

function shortModelLabel(id: string, displayName?: string): string {
  const raw = (displayName || prettyModelId(id) || id).trim();
  if (/opus/i.test(raw) && raw.length > 16) return "Opus";
  if (/sonnet/i.test(raw) && raw.length > 16) return "Sonnet";
  if (/haiku/i.test(raw) && raw.length > 16) return "Haiku";
  return raw;
}

function PermissionIcon({ value, className }: { value: BotAccess; className?: string }) {
  if (value === "full") return <ShieldAlert className={cn(className, "text-warning")} />;
  if (value === "readReport") return <Eye className={cn(className, "text-add")} />;
  return <Shield className={cn(className, "text-info")} />;
}

export interface BotAgentValue {
  useDefault: boolean;
  harness: string;
  model: string;
  effort: string;
  fastMode: boolean;
  access: BotAccess;
}

export function BotAgentPicker({
  value,
  harnesses,
  allModels,
  open,
  disabled = false,
  onOpenChange,
  onChange,
}: {
  value: BotAgentValue;
  harnesses: readonly { id: string; name: string }[];
  allModels: readonly ModelInfo[];
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (next: BotAgentValue) => void;
}) {
  const harnessChoices = useMemo(() => {
    const byId = new Map<string, { id: string; name: string }>();
    for (const h of harnesses) {
      const id = h.id.toLowerCase();
      if (BOT_SUPPORTED_HARNESSES.has(id) && !byId.has(id)) {
        byId.set(id, { id, name: h.name });
      }
    }
    return DEFAULT_BOT_HARNESSES.map((fallback) => byId.get(fallback.id) ?? fallback);
  }, [harnesses]);

  const [activeHarness, setActiveHarness] = useState<string>(
    value.harness || harnessChoices[0]?.id || "claude",
  );
  const [search, setSearch] = useState("");
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [bodyMaxHeight, setBodyMaxHeight] = useState<number>(240);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || typeof window === "undefined") return;
    const rect = triggerRef.current.getBoundingClientRect();
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16);
    setBodyMaxHeight(Math.max(150, Math.min(spaceBelow - 148, 250)));
  }, [open]);

  useEffect(() => {
    if (!harnessChoices.some((h) => h.id === activeHarness) && harnessChoices[0]) {
      setActiveHarness(harnessChoices[0].id);
    }
  }, [harnessChoices, activeHarness]);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setPermissionsOpen(false);
      return;
    }
    if (value.harness && harnessChoices.some((h) => h.id === value.harness)) {
      setActiveHarness(value.harness);
    }
    const id = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open, value.harness, harnessChoices]);

  const harnessNames = useMemo(
    () => new Map(harnessChoices.map((h) => [h.id, h.name])),
    [harnessChoices],
  );

  const visibleModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    const supportedStore = allModels.filter((m) =>
      BOT_SUPPORTED_HARNESSES.has(m.harness.toLowerCase()),
    );
    const buildForHarness = (harnessId: string) => {
      const storeList = supportedStore
        .filter((m) => m.harness === harnessId)
        .map((m) => ({
          harness: m.harness,
          id: m.id,
          label: shortModelLabel(m.id, m.label),
          fullName: m.label || prettyModelId(m.id),
        }));
      if (storeList.length > 0) return storeList;
      return (FALLBACK_MODELS[harnessId] ?? []).map((m) => ({
        harness: harnessId,
        id: m.id,
        label: m.label,
        fullName: m.label,
      }));
    };

    if (!q) {
      return buildForHarness(activeHarness);
    }

    const acrossAll = harnessChoices.flatMap((h) => buildForHarness(h.id));
    return acrossAll.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.fullName.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.harness.toLowerCase().includes(q) ||
        (harnessNames.get(item.harness) ?? "").toLowerCase().includes(q),
    );
  }, [allModels, activeHarness, search, harnessChoices, harnessNames]);

  const effectiveHarness = value.useDefault ? activeHarness : value.harness || activeHarness;
  const effectiveModel = value.useDefault ? "" : value.model;
  const fastSupported = supportsFastMode(effectiveHarness, effectiveModel || undefined);

  const summary = useMemo(() => {
    if (value.useDefault) return "Chat default";
    const hName =
      harnessNames.get(value.harness) ??
      (value.harness === "codex"
        ? "Codex"
        : value.harness === "antigravity"
          ? "Antigravity"
          : "Claude Code");
    const found = value.model ? allModels.find((m) => m.id === value.model) : undefined;
    const parts: string[] = [];
    if (value.model) {
      parts.push(shortModelLabel(value.model, found?.label));
    } else {
      parts.push(hName);
    }
    if (value.effort) {
      const effortLabel = EFFORT_OPTIONS.find((opt) => opt.value === value.effort)?.label;
      if (effortLabel) parts.push(effortLabel);
    }
    if (fastSupported && value.fastMode) {
      parts.push("Fast");
    }
    return parts.join(" · ");
  }, [value, harnessNames, allModels, fastSupported]);

  const activePermission =
    PERMISSION_OPTIONS.find((p) => p.value === value.access) ?? PERMISSION_OPTIONS[0]!;

  const activeHarnessName = harnessNames.get(activeHarness) ?? activeHarness;

  return (
    <div className="relative flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">Agent</span>
      <button
        ref={triggerRef}
        type="button"
        data-new-bot-trigger
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60",
          open ? "border-ring/70 ring-2 ring-ring/20" : "border-hairline-strong",
          value.useDefault ? "text-muted-foreground" : "text-foreground",
        )}
        data-testid="new-bot-agent-trigger"
      >
        {value.useDefault ? (
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
        ) : (
          <AgentMark
            id={value.harness || activeHarness}
            brand
            decorative
            className="size-4 shrink-0"
          />
        )}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {open ? (
          <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div
          data-new-bot-popover
          className="absolute right-0 top-[calc(100%+6px)] z-40 w-[min(470px,calc(100vw-2rem))] rounded-xl border border-hairline-strong bg-popover shadow-elevated"
          data-testid="new-bot-agent-menu"
        >
          {/* Chat default row */}
          <button
            type="button"
            onClick={() => {
              onChange({
                ...value,
                useDefault: true,
                harness: "",
                model: "",
                effort: "",
                fastMode: false,
              });
              onOpenChange(false);
            }}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-t-xl border-b border-hairline px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-surface-hover",
              value.useDefault ? "font-medium text-foreground" : "text-muted-foreground",
            )}
            data-testid="new-bot-agent-chat-default"
          >
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
            <span className="flex-1">Chat default</span>
            {value.useDefault && <Check className="size-4 text-foreground" />}
          </button>

          {/* Search models */}
          <div className="p-2.5 pb-2">
            <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
              <Search className="size-3.5 shrink-0 text-faint" />
              <input
                ref={searchRef}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search all agents & models..."
                aria-label="Search all agents and models"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                data-testid="new-bot-agent-search"
              />
            </label>
          </div>

          {/* 3-pane Agent rail + Models + Effort/Fast */}
          <div
            style={{ maxHeight: `${bodyMaxHeight}px` }}
            className="flex min-h-[150px] px-2.5 pb-2.5"
          >
            {/* Agent icon rail */}
            <div className="flex w-10 shrink-0 flex-col items-center gap-1.5 pr-2">
              {harnessChoices.map((harness) => {
                const active = harness.id === activeHarness && !search.trim();
                const picked = !value.useDefault && value.harness === harness.id;
                return (
                  <button
                    key={harness.id}
                    type="button"
                    title={harness.name}
                    aria-label={harness.name}
                    aria-pressed={active}
                    onClick={() => {
                      setSearch("");
                      setActiveHarness(harness.id);
                    }}
                    className={cn(
                      "relative grid size-8 place-items-center rounded-lg transition-colors",
                      active
                        ? "bg-selected text-foreground"
                        : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                    data-testid={`new-bot-agent-rail-${harness.id}`}
                  >
                    <AgentMark id={harness.id} brand decorative className="size-4" />
                    {picked && (
                      <span
                        aria-hidden
                        className="absolute right-1 top-1 size-1.5 rounded-full bg-accent"
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Model list */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto rounded-xl border border-hairline bg-card/50 p-1.5 scrollbar-thin">
              {!search.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    onChange({
                      ...value,
                      useDefault: false,
                      harness: activeHarness,
                      model: "",
                      fastMode: supportsFastMode(activeHarness, undefined) ? value.fastMode : false,
                    });
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                    !value.useDefault && value.harness === activeHarness && !value.model
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                  data-testid={`new-bot-model-default-${activeHarness}`}
                >
                  <span className="truncate">{activeHarnessName} default</span>
                  {!value.useDefault && value.harness === activeHarness && !value.model && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </button>
              )}

              {visibleModels.length === 0 ? (
                <p className="px-2.5 py-3 text-xs text-faint">No matching models</p>
              ) : (
                visibleModels.map((item) => {
                  const picked =
                    !value.useDefault && value.harness === item.harness && value.model === item.id;
                  return (
                    <button
                      key={`${item.harness}:${item.id}`}
                      type="button"
                      onClick={() => {
                        setActiveHarness(item.harness);
                        onChange({
                          ...value,
                          useDefault: false,
                          harness: item.harness,
                          model: item.id,
                          fastMode: supportsFastMode(item.harness, item.id) ? value.fastMode : false,
                        });
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                        picked
                          ? "bg-selected font-medium text-foreground"
                          : "text-foreground/90 hover:bg-surface-hover",
                      )}
                      data-testid={`new-bot-model-${item.id}`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {search.trim() && (
                          <AgentMark id={item.harness} brand decorative className="size-3.5 shrink-0" />
                        )}
                        <span className="truncate" title={item.fullName}>
                          {item.label}
                        </span>
                      </span>
                      {picked && <Check className="size-3.5 shrink-0 text-foreground" />}
                    </button>
                  );
                })
              )}
            </div>

            {/* Effort + Fast */}
            <div className="ml-2 flex min-h-0 w-36 shrink-0 flex-col overflow-y-auto rounded-xl border border-hairline bg-card/50 p-1.5 scrollbar-thin">
              <span className="px-2 pb-1 pt-0.5 text-2xs font-medium text-faint">Effort</span>
              <div className="flex flex-col gap-0.5">
                {EFFORT_OPTIONS.map((opt) => {
                  const picked = value.effort === opt.value;
                  return (
                    <button
                      key={opt.value || "default"}
                      type="button"
                      onClick={() => {
                        onChange({
                          ...value,
                          useDefault: opt.value ? false : value.useDefault,
                          harness: opt.value && !value.harness ? activeHarness : value.harness,
                          effort: opt.value,
                        });
                      }}
                      className={cn(
                        "flex items-center justify-between rounded-lg px-2 py-1 text-left text-xs transition-colors",
                        picked
                          ? "bg-selected font-medium text-foreground"
                          : "text-foreground/85 hover:bg-surface-hover",
                      )}
                      data-testid={`new-bot-effort-${opt.value || "default"}`}
                    >
                      <span>{opt.label}</span>
                      {picked && <Check className="size-3.5 text-foreground" />}
                    </button>
                  );
                })}
              </div>
              <div className="my-1.5 h-px bg-hairline" />
              <label
                title={
                  fastSupported
                    ? "Use faster responses when supported"
                    : "Fast mode is not supported by this model"
                }
                className={cn(
                  "flex items-center justify-between gap-2 px-2 py-1 text-xs",
                  fastSupported
                    ? "cursor-pointer text-muted-foreground"
                    : "cursor-not-allowed text-faint opacity-60",
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Zap className="size-3.5 text-faint" /> Fast
                </span>
                <Switch
                  size="sm"
                  checked={fastSupported && value.fastMode}
                  disabled={!fastSupported}
                  onCheckedChange={(on) =>
                    onChange({
                      ...value,
                      useDefault: on ? false : value.useDefault,
                      harness: on && !value.harness ? activeHarness : value.harness,
                      fastMode: on,
                    })
                  }
                  aria-label="Fast mode"
                  data-testid="new-bot-fast-switch"
                />
              </label>
            </div>
          </div>

          {/* Permissions footer with real dropdown menu */}
          <div className="relative flex items-center justify-between rounded-b-xl border-t border-hairline bg-card/40 px-3.5 py-2.5">
            <span className="text-xs text-muted-foreground">Permissions</span>
            <div className="relative">
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={permissionsOpen}
                onClick={() => setPermissionsOpen((cur) => !cur)}
                title={activePermission.note}
                className="inline-flex items-center gap-1.5 rounded-lg border border-hairline-strong bg-well px-2.5 py-1 text-xs text-foreground transition-colors hover:border-foreground/30"
                data-testid="new-bot-permissions-trigger"
              >
                {activePermission.badge && (
                  <span className="rounded bg-card px-1.5 py-px text-2xs text-muted-foreground">
                    {activePermission.badge}
                  </span>
                )}
                <PermissionIcon value={value.access} className="size-3.5" />
                <span
                  className={cn(
                    "font-medium",
                    value.access === "full" ? "text-warning" : "text-foreground",
                  )}
                >
                  {activePermission.label}
                </span>
                <ChevronDown className="size-3 text-muted-foreground" />
              </button>

              {permissionsOpen && (
                <div
                  role="listbox"
                  aria-label="Permissions"
                  className="absolute bottom-[calc(100%+6px)] right-0 z-50 w-72 rounded-xl border border-hairline-strong bg-popover p-1.5 shadow-elevated"
                  data-testid="new-bot-permissions-menu"
                >
                  {PERMISSION_OPTIONS.map((opt) => {
                    const picked = value.access === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={picked}
                        onClick={() => {
                          onChange({ ...value, access: opt.value });
                          setPermissionsOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                          picked ? "bg-selected" : "hover:bg-surface-hover",
                        )}
                        data-testid={`new-bot-permission-${opt.value}`}
                      >
                        <PermissionIcon value={opt.value} className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="text-xs font-medium text-foreground">{opt.label}</span>
                            {opt.badge && (
                              <span className="rounded bg-well px-1.5 py-px text-2xs text-muted-foreground">
                                {opt.badge}
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block text-2xs leading-snug text-muted-foreground">
                            {opt.note}
                          </span>
                        </span>
                        {picked && <Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
