import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp, Eye, Hand, Search, Shield, Zap } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { Switch } from "@/components/ui/controls";
import type { ModelInfo } from "@/lib/api";
import { cn } from "@/lib/cn";
import { EFFORT_LABEL, prettyModelId } from "@/lib/models";
import type { BotAccess } from "@/types/bots";

/** Agents the runtime supports for bots (role, memory & access enforcement). */
export const BOT_SUPPORTED_HARNESSES = new Set(["claude", "codex", "antigravity"]);

const DEFAULT_HARNESS_LIST = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
];

const FALLBACK_MODELS: Record<string, { id: string; label: string; efforts?: string[] }[]> = {
  claude: [
    { id: "claude-opus-4-6", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude-sonnet-4-6", label: "Sonnet", efforts: ["low", "medium", "high"] },
    { id: "claude-haiku-4-5", label: "Haiku" },
  ],
  codex: [
    { id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", efforts: ["low", "medium", "high"] },
  ],
  antigravity: [
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: ["low", "medium", "high"] },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", efforts: ["low", "medium", "high"] },
  ],
};

const EFFORT_OPTIONS: readonly { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

export const BOT_PERMISSION_OPTIONS: readonly { value: BotAccess; label: string; note: string }[] = [
  { value: "askOutward", label: "Ask outward", note: "Works locally; asks before pushing or messaging." },
  { value: "readReport", label: "Read & report", note: "Reads code and writes reports only." },
  { value: "full", label: "Full access", note: "Runs commands, edits files, and acts without asking." },
];

function PermissionIcon({ access, className = "size-3.5 shrink-0" }: { access: BotAccess; className?: string }) {
  if (access === "full") return <Shield className={cn(className, "text-warning")} />;
  if (access === "askOutward") return <Hand className={cn(className, "text-muted-foreground")} />;
  return <Eye className={cn(className, "text-muted-foreground")} />;
}

function shortModelLabel(id: string, displayName?: string): string {
  const raw = (displayName || prettyModelId(id) || id).trim();
  if (/opus/i.test(raw) && raw.length > 18) return "Opus";
  if (/sonnet/i.test(raw) && raw.length > 18) return "Sonnet";
  if (/haiku/i.test(raw) && raw.length > 18) return "Haiku";
  return raw;
}

export interface BotAgentChoice {
  id: string;
  name: string;
}

export function BotAgentPicker({
  open,
  onOpenChange,
  harnesses,
  allModels,
  useDefaultAgent,
  selectedHarness,
  selectedModel,
  effort,
  fastMode,
  access,
  disabled = false,
  onSelectChatDefault,
  onSelectModel,
  onEffortChange,
  onFastModeChange,
  onAccessChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  harnesses: readonly BotAgentChoice[];
  allModels: readonly ModelInfo[];
  useDefaultAgent: boolean;
  selectedHarness: string;
  selectedModel: string;
  effort: string;
  fastMode: boolean;
  access: BotAccess;
  disabled?: boolean;
  onSelectChatDefault: () => void;
  onSelectModel: (harness: string, modelId: string) => void;
  onEffortChange: (effort: string) => void;
  onFastModeChange: (fast: boolean) => void;
  onAccessChange: (access: BotAccess) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const permTriggerRef = useRef<HTMLButtonElement>(null);
  const [activeHarness, setActiveHarness] = useState<string>(selectedHarness || "claude");
  const [search, setSearch] = useState("");
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const [permPos, setPermPos] = useState<{ left: number; bottom: number } | null>(null);

  const harnessChoices = useMemo(() => {
    const byId = new Map<string, BotAgentChoice>();
    for (const h of harnesses) {
      const key = h.id.toLowerCase();
      if (BOT_SUPPORTED_HARNESSES.has(key)) byId.set(key, { id: key, name: h.name });
    }
    for (const fallback of DEFAULT_HARNESS_LIST) {
      if (!byId.has(fallback.id)) byId.set(fallback.id, fallback);
    }
    return DEFAULT_HARNESS_LIST.map((f) => byId.get(f.id) ?? f);
  }, [harnesses]);

  useEffect(() => {
    if (selectedHarness && BOT_SUPPORTED_HARNESSES.has(selectedHarness.toLowerCase())) {
      setActiveHarness(selectedHarness.toLowerCase());
    }
  }, [selectedHarness]);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setPermissionsOpen(false);
      return;
    }
    const id = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const pad = 12;
      const width = Math.min(470, vw - pad * 2);
      const preferredLeft = rect.right - width;
      const left = Math.max(pad, Math.min(preferredLeft, vw - width - pad));
      // Prefer opening right below the trigger; if the viewport is tight, nudge up just enough
      // so the full 3-pane Effort/Fast card and Permissions footer stay completely on-screen.
      const desiredHeight = 356;
      const belowTop = rect.bottom + 6;
      const maxTopForFit = Math.max(pad, vh - desiredHeight - pad);
      const top = belowTop + desiredHeight <= vh - pad ? belowTop : Math.max(pad, Math.min(belowTop, maxTopForFit));
      const maxHeight = Math.max(260, vh - top - pad);
      setPos({ top, left, width, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !permissionsOpen) {
      setPermPos(null);
      return;
    }
    const update = () => {
      const rect = permTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const pad = 12;
      const menuWidth = 256;
      const left = Math.max(pad, Math.min(rect.left, vw - menuWidth - pad));
      const bottom = Math.max(pad, vh - rect.top + 6);
      setPermPos({ left, bottom });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, permissionsOpen, pos]);

  const allSupportedModels = useMemo(() => {
    const items: { harness: string; harnessName: string; id: string; label: string; fullName: string; efforts?: string[] }[] = [];
    const seen = new Set<string>();
    const nameOf = (h: string) => harnessChoices.find((c) => c.id === h)?.name ?? h;

    for (const m of allModels) {
      const h = m.harness.toLowerCase();
      if (!BOT_SUPPORTED_HARNESSES.has(h)) continue;
      const key = `${h}:${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        harness: h,
        harnessName: nameOf(h),
        id: m.id,
        label: shortModelLabel(m.id, m.label),
        fullName: m.label || prettyModelId(m.id),
        efforts: m.efforts,
      });
    }

    // Ensure every supported harness always has selectable fallback models even before live model fetch completes.
    for (const h of harnessChoices) {
      if (items.some((item) => item.harness === h.id)) continue;
      for (const fb of FALLBACK_MODELS[h.id] ?? []) {
        items.push({
          harness: h.id,
          harnessName: h.name,
          id: fb.id,
          label: fb.label,
          fullName: fb.label,
          efforts: fb.efforts,
        });
      }
    }
    return items;
  }, [allModels, harnessChoices]);

  const query = search.trim().toLowerCase();
  const visibleModels = useMemo(() => {
    if (!query) {
      return allSupportedModels.filter((item) => item.harness === activeHarness);
    }
    return allSupportedModels.filter(
      (item) =>
        item.label.toLowerCase().includes(query) ||
        item.fullName.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query) ||
        item.harness.toLowerCase().includes(query) ||
        item.harnessName.toLowerCase().includes(query),
    );
  }, [allSupportedModels, activeHarness, query]);

  const effectiveHarness = useDefaultAgent ? activeHarness : (selectedHarness || activeHarness);
  const fastAvailable = supportsFastMode(effectiveHarness, selectedModel || null);
  const activePermission = BOT_PERMISSION_OPTIONS.find((p) => p.value === access) ?? BOT_PERMISSION_OPTIONS[2]!;
  const defaultPermission = BOT_PERMISSION_OPTIONS.find((p) => p.value === "full")!;

  const triggerSummary = useMemo(() => {
    if (useDefaultAgent || !selectedModel) return "Chat default";
    const found = allSupportedModels.find((m) => m.id === selectedModel);
    const parts = [shortModelLabel(selectedModel, found?.fullName)];
    if (effort) parts.push(EFFORT_LABEL[effort] ?? effort);
    if (fastMode && fastAvailable) parts.push("Fast");
    return parts.join(" · ");
  }, [useDefaultAgent, selectedModel, allSupportedModels, effort, fastMode, fastAvailable]);

  const permissionsMenu =
    open && permissionsOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            role="listbox"
            aria-label="Bot permissions"
            data-new-bot-popover="permissions"
            data-testid="new-bot-permissions-menu"
            style={
              permPos
                ? { left: permPos.left, bottom: permPos.bottom }
                : { left: 0, bottom: 0, visibility: "hidden" }
            }
            className="pointer-events-auto fixed z-(--z-tooltip) w-64 overflow-hidden rounded-xl border border-hairline-strong bg-popover p-1 shadow-elevated"
          >
            {/* Default choice row at top */}
            <button
              type="button"
              role="option"
              aria-selected={access === "full"}
              title={defaultPermission.note}
              onClick={() => {
                onAccessChange("full");
                setPermissionsOpen(false);
              }}
              data-testid="new-bot-permission-default"
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                access === "full" ? "bg-selected/60 font-medium text-warning" : "text-warning hover:bg-surface-hover",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  access === "full" ? "bg-foreground" : "bg-transparent",
                )}
              />
              <Shield className="size-3.5 shrink-0 text-warning" />
              <span className="min-w-0 flex-1 truncate">{defaultPermission.label}</span>
              <span className="shrink-0 rounded border border-hairline bg-well px-1.5 py-px text-2xs font-normal text-muted-foreground">
                Default
              </span>
            </button>

            <div className="my-1 h-px bg-hairline" />

            {/* Explicit permission options */}
            <div className="flex flex-col gap-0.5">
              {BOT_PERMISSION_OPTIONS.map((option) => {
                const selected = option.value === access;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    title={option.note}
                    onClick={() => {
                      onAccessChange(option.value);
                      setPermissionsOpen(false);
                    }}
                    data-testid={`new-bot-permission-${option.value}`}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                      selected ? "bg-selected font-medium" : "hover:bg-surface-hover",
                      option.value === "full" ? "text-warning" : "text-foreground",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        selected ? "bg-foreground" : "bg-transparent",
                      )}
                    />
                    <PermissionIcon access={option.value} />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body,
        )
      : null;

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            data-new-bot-popover="agent"
            data-testid="new-bot-agent-menu"
            style={
              pos
                ? { top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }
                : { top: 0, left: 0, visibility: "hidden" }
            }
            className="pointer-events-auto fixed z-(--z-menu) flex flex-col overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-elevated"
          >
            {/* Leading Chat default choice */}
            <button
              type="button"
              onClick={() => {
                onSelectChatDefault();
                onOpenChange(false);
              }}
              data-testid="new-bot-agent-chat-default"
              className={cn(
                "flex w-full shrink-0 items-center gap-2.5 border-b border-hairline px-3.5 py-2 text-left text-sm transition-colors hover:bg-surface-hover",
                useDefaultAgent ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
              <span className="flex-1">Chat default</span>
              {useDefaultAgent && <Check className="size-4 text-foreground" />}
            </button>

            {/* Search models across all supported agents */}
            <div className="shrink-0 p-2 pb-1.5">
              <label className="flex h-8 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
                <Search className="size-3.5 shrink-0 text-faint" />
                <input
                  ref={searchRef}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search all agents & models..."
                  aria-label="Search all agents and models"
                  spellCheck={false}
                  data-testid="new-bot-agent-search"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                />
              </label>
            </div>

            {/* 3-pane Agent rail + scrollable Models + Effort/Fast */}
            <div className="flex min-h-0 flex-1 gap-2 px-2 pb-2">
              {/* Left agent icon rail */}
              <div
                role="tablist"
                aria-label="Agents"
                className="flex w-9 shrink-0 flex-col items-center gap-1"
              >
                {harnessChoices.map((harness) => {
                  const active = !query && harness.id === activeHarness;
                  const pickedHarness = !useDefaultAgent && selectedHarness === harness.id;
                  return (
                    <button
                      key={harness.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      title={harness.name}
                      aria-label={harness.name}
                      onClick={() => {
                        setSearch("");
                        setActiveHarness(harness.id);
                      }}
                      data-testid={`new-bot-agent-tab-${harness.id}`}
                      className={cn(
                        "relative grid size-8 place-items-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                        active ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                      )}
                    >
                      <AgentMark id={harness.id} brand decorative className="size-4" />
                      {pickedHarness && (
                        <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-accent" />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Scrollable model list */}
              <div
                className="flex min-h-0 min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto rounded-xl border border-hairline bg-card/50 p-1.5 scrollbar-thin"
                data-testid="new-bot-agent-models"
              >
                {visibleModels.length === 0 ? (
                  <p className="px-2.5 py-3 text-xs text-faint">No matching models</p>
                ) : (
                  visibleModels.map((item) => {
                    const picked = !useDefaultAgent && selectedHarness === item.harness && selectedModel === item.id;
                    return (
                      <button
                        key={`${item.harness}:${item.id}`}
                        type="button"
                        title={item.fullName}
                        onClick={() => {
                          setActiveHarness(item.harness);
                          onSelectModel(item.harness, item.id);
                        }}
                        data-testid={`new-bot-model-${item.harness}-${item.id}`}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                          picked ? "bg-selected font-medium text-foreground" : "text-foreground/90 hover:bg-surface-hover",
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          {query && <AgentMark id={item.harness} brand decorative className="size-3.5 shrink-0" />}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{item.label}</span>
                            {query && (
                              <span className="block truncate text-2xs text-faint">{item.harnessName}</span>
                            )}
                          </span>
                        </span>
                        {picked && <Check className="size-3.5 shrink-0 text-foreground" />}
                      </button>
                    );
                  })
                )}
              </div>

              {/* Effort + Fast column (kept like before: Default through Max + Fast) */}
              <div className="flex w-36 shrink-0 flex-col rounded-xl border border-hairline bg-card/50 p-1.5">
                <span className="px-2 pb-1 pt-0.5 text-2xs font-medium text-faint">Effort</span>
                <div className="flex flex-col gap-0.5">
                  {EFFORT_OPTIONS.map((opt) => {
                    const picked = effort === opt.value;
                    return (
                      <button
                        key={opt.value || "default"}
                        type="button"
                        onClick={() => onEffortChange(opt.value)}
                        data-testid={`new-bot-effort-${opt.value || "default"}`}
                        className={cn(
                          "flex items-center justify-between rounded-lg px-2 py-1 text-left text-xs transition-colors",
                          picked ? "bg-selected font-medium text-foreground" : "text-foreground/85 hover:bg-surface-hover",
                        )}
                      >
                        <span>{opt.label}</span>
                        {picked && <Check className="size-3.5 text-foreground" />}
                      </button>
                    );
                  })}
                </div>
                <div className="my-1.5 h-px bg-hairline" />
                <label
                  title={fastAvailable ? "Uses credits 2× faster" : "Fast mode is available on Claude Opus and Sonnet models"}
                  className={cn(
                    "flex items-center justify-between gap-2 px-2 py-1 text-xs",
                    fastAvailable ? "cursor-pointer text-muted-foreground" : "cursor-not-allowed text-faint opacity-55",
                  )}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Zap className={cn("size-3.5", fastMode && fastAvailable ? "text-warning" : "text-faint")} /> Fast
                  </span>
                  <Switch
                    size="sm"
                    disabled={!fastAvailable}
                    checked={fastAvailable && fastMode}
                    onCheckedChange={onFastModeChange}
                    aria-label="Fast mode"
                  />
                </label>
              </div>
            </div>

            {/* Permissions footer bar below the 3-pane card */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline bg-card/40 px-3.5 py-2">
              <span className="text-xs text-muted-foreground">Permissions</span>
              <button
                ref={permTriggerRef}
                type="button"
                onClick={() => setPermissionsOpen((prev) => !prev)}
                aria-expanded={permissionsOpen}
                aria-haspopup="listbox"
                title={activePermission.note}
                className="inline-flex items-center gap-1.5 rounded-lg border border-hairline-strong bg-well px-2.5 py-1 text-xs text-foreground transition-colors hover:border-foreground/30"
                data-testid="new-bot-permissions-trigger"
              >
                {access === "full" && (
                  <span className="rounded bg-card px-1.5 py-px text-2xs text-muted-foreground">Default</span>
                )}
                <PermissionIcon access={access} />
                <span className={cn("font-medium", access === "full" ? "text-warning" : "text-foreground")}>
                  {activePermission.label}
                </span>
                {permissionsOpen ? (
                  <ChevronUp className="size-3 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3 text-muted-foreground" />
                )}
              </button>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">Agent</span>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-new-bot-trigger
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
          open ? "border-ring/70 ring-2 ring-ring/20" : "border-hairline-strong",
          useDefaultAgent ? "text-muted-foreground" : "text-foreground",
        )}
        data-testid="new-bot-agent-trigger"
      >
        {useDefaultAgent ? (
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
        ) : (
          <AgentMark id={selectedHarness || activeHarness} brand decorative className="size-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{triggerSummary}</span>
        {open ? (
          <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>
      {popover}
      {permissionsMenu}
    </div>
  );
}
