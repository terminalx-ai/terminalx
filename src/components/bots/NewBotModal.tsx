import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  LayoutGrid,
  Loader2,
  Monitor,
  Pencil,
  Plus,
  Search,
  Server,
  Settings,
  Shield,
  X,
  Zap,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Switch } from "@/components/ui/controls";
import { errorMessage } from "@/lib/api";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { prettyModelId, useModels } from "@/lib/models";
import { familyNow, isMac } from "@/lib/platform";
import { openBot, useSessionStore } from "@/lib/sessions";
import type { Bot, BotAccess, BotCreateOptions, BotRoleTemplate } from "@/types/bots";
import {
  ORCA_AVATARS,
  OrcaBotAvatar,
  defaultAvatarForRole,
  setBotAvatarId,
  type OrcaAvatarId,
} from "./OrcaBotAvatar";
import { useCloudChoices, useMachineChoices } from "./useBotPlace";

type OpenMenu = null | "avatar" | "host" | "agent" | "project" | "template" | "permissions";

const EFFORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

const PERMISSION_OPTIONS: { value: BotAccess; label: string; note: string }[] = [
  { value: "full", label: "Full access", note: "Runs commands, edits files, and acts without asking." },
  { value: "askOutward", label: "Ask outward", note: "Works locally; asks before pushing or messaging." },
  { value: "readReport", label: "Read & report", note: "Reads code and writes reports only." },
];

/** Agents the runtime currently supports for bots (role, memory & access enforcement). */
const BOT_SUPPORTED_HARNESSES = new Set(["claude", "codex"]);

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
};

function localHostLabel(): string {
  const family = familyNow();
  if (family === "windows") return "Local Windows";
  if (family === "macos") return "Local Mac";
  return "Local Linux";
}

function shortModelLabel(id: string, displayName?: string): string {
  const raw = (displayName || prettyModelId(id) || id).trim();
  if (/opus/i.test(raw) && raw.length > 16) return "Opus";
  if (/sonnet/i.test(raw) && raw.length > 16) return "Sonnet";
  if (/haiku/i.test(raw) && raw.length > 16) return "Haiku";
  return raw;
}

export function NewBotModal({
  open,
  initialRoleId = null,
  onClose,
  onCreated,
  onManageHosts,
  onOpenTemplatesPage,
}: {
  open: boolean;
  initialRoleId?: string | null;
  onClose: () => void;
  onCreated?: (bot: Bot) => void;
  onManageHosts?: () => void;
  onOpenTemplatesPage?: (roleId?: string) => void;
}) {
  const botStore = useBotStore();
  const sessions = useSessionStore();
  const allModels = useModels();
  const cloudChoices = useCloudChoices();
  const machineChoices = useMachineChoices();

  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(botStore.templates);
  const [roleTemplateId, setRoleTemplateId] = useState<string>(initialRoleId ?? "cto");
  const [avatarId, setAvatarId] = useState<OrcaAvatarId>(() =>
    initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi",
  );
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [hostKey, setHostKey] = useState<string>("local");
  const [useDefaultAgent, setUseDefaultAgent] = useState(true);
  const [activeHarness, setActiveHarness] = useState<string>("claude");
  const [selectedHarness, setSelectedHarness] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [effort, setEffort] = useState<string>("");
  const [fastMode, setFastMode] = useState(false);
  const [access, setAccess] = useState<BotAccess>("full");
  const [linkedProjectPath, setLinkedProjectPath] = useState<string | null>(null);
  const [agentSearch, setAgentSearch] = useState("");
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Load templates when modal opens.
  useEffect(() => {
    if (!open) return;
    if (botStore.templates) {
      setTemplates(botStore.templates);
      return;
    }
    let live = true;
    loadBotTemplates().then((list) => { if (live) setTemplates(list); }, () => {});
    return () => { live = false; };
  }, [open, botStore.templates]);

  // Reset form state whenever opened with a new initialRoleId.
  useEffect(() => {
    if (!open) return;
    const picked = initialRoleId ? templates?.find((t) => t.id === initialRoleId) ?? null : null;
    setRoleTemplateId(initialRoleId ?? templates?.[0]?.id ?? "cto");
    setAvatarId(initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi");
    setName(picked ? picked.title : "");
    setDescription(picked ? picked.description : "");
    setHostKey("local");
    setUseDefaultAgent(true);
    setSelectedHarness("");
    setSelectedModel("");
    setEffort("");
    setFastMode(false);
    setAccess(picked?.recommendedAccess ?? "full");
    setLinkedProjectPath(null);
    setAgentSearch("");
    setOpenMenu(null);
    setError(null);
    setBusy(false);
    const id = window.setTimeout(() => nameRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, initialRoleId, templates]);

  // Close on Escape (first close any open popover, then the modal).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (openMenu) setOpenMenu(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, openMenu, onClose]);

  // Close popovers on outside click inside modal.
  useEffect(() => {
    if (!open || !openMenu) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-new-bot-popover]") || target?.closest("[data-new-bot-trigger]")) return;
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [open, openMenu]);

  const harnessChoices = useMemo(() => {
    const supported = sessions.harnesses.filter((h) => BOT_SUPPORTED_HARNESSES.has(h.id.toLowerCase()));
    if (supported.length > 0) return supported;
    return [
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ];
  }, [sessions.harnesses]);

  useEffect(() => {
    if (!harnessChoices.some((h) => h.id === activeHarness) && harnessChoices[0]) {
      setActiveHarness(harnessChoices[0].id);
    }
  }, [harnessChoices, activeHarness]);

  const visibleModels = useMemo(() => {
    const q = agentSearch.trim().toLowerCase();
    const fromStore = allModels
      .filter((m) => BOT_SUPPORTED_HARNESSES.has(m.harness.toLowerCase()))
      .filter((m) => (q ? true : m.harness === activeHarness))
      .map((m) => ({
        harness: m.harness,
        id: m.id,
        label: shortModelLabel(m.id, m.label),
        fullName: m.label || prettyModelId(m.id),
      }));
    const list =
      fromStore.length > 0
        ? fromStore
        : (FALLBACK_MODELS[activeHarness] ?? FALLBACK_MODELS.claude ?? []).map((m) => ({
            harness: activeHarness,
            id: m.id,
            label: m.label,
            fullName: m.label,
          }));
    if (!q) return list;
    return list.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.fullName.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.harness.toLowerCase().includes(q),
    );
  }, [allModels, activeHarness, agentSearch]);

  const hostOptions = useMemo(() => {
    const items: { key: string; label: string; kind: "local" | "remote"; note?: string }[] = [
      { key: "local", label: localHostLabel(), kind: "local" },
    ];
    for (const machine of machineChoices) {
      items.push({ key: machine.place.key, label: machine.name, kind: "remote", note: machine.unavailable });
    }
    for (const cloud of cloudChoices) {
      items.push({ key: cloud.place.key, label: cloud.name, kind: "remote", note: cloud.unavailable ?? cloud.note });
    }
    return items;
  }, [machineChoices, cloudChoices]);

  const selectedHost = hostOptions.find((h) => h.key === hostKey) ?? hostOptions[0]!;
  const linkedProject = sessions.projects.find((p) => p.path === linkedProjectPath) ?? null;

  const agentSummary = useMemo(() => {
    if (useDefaultAgent || !selectedModel) return "Chat default";
    const found = allModels.find((m) => m.id === selectedModel);
    return shortModelLabel(selectedModel, found?.label);
  }, [useDefaultAgent, selectedModel, allModels]);

  const activePermission = PERMISSION_OPTIONS.find((p) => p.value === access) ?? PERMISSION_OPTIONS[0]!;

  const applyTemplate = (template: BotRoleTemplate) => {
    setRoleTemplateId(template.id);
    setAvatarId(defaultAvatarForRole(template.id));
    if (!name.trim()) setName(template.title);
    setDescription(template.description);
    setAccess(template.recommendedAccess ?? "full");
    setOpenMenu(null);
  };

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    const chosenTemplateId = roleTemplateId || templates?.[0]?.id || "cto";
    const options: BotCreateOptions = { access };
    if (!useDefaultAgent && selectedHarness) options.harness = selectedHarness;
    if (!useDefaultAgent && selectedModel) options.model = selectedModel;
    if (effort) options.effort = effort;
    const desc = description.trim();
    const projectLine = linkedProject ? `\n\n## Linked project\n\n- ${linkedProject.name} (\`${linkedProject.path}\`)\n` : "";
    if (desc || projectLine) {
      options.roleText = `# ${trimmed}\n\n## What you do\n\n${desc || "Act as an autonomous teammate."}${projectLine}\n`;
    }
    try {
      const created = await createBot(chosenTemplateId, trimmed, options);
      setBotAvatarId(created.id, avatarId);
      onClose();
      if (onCreated) onCreated(created);
      else openBot(created.id);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="new-bot-modal-backdrop"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-bot-modal-title"
        className="relative w-full max-w-[540px] rounded-2xl border border-hairline-strong bg-background shadow-elevated"
        data-testid="new-bot-modal"
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault();
            void handleSubmit();
          }
        }}
      >
        {/* Subtle top sheen matching Orca modal header */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-28 rounded-t-2xl bg-gradient-to-b from-white/[0.06] via-white/[0.015] to-transparent"
        />

        <form
          className="relative flex flex-col gap-4 px-5 pt-4 pb-5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
          data-testid="bots-hire-form"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2">
            <h2 id="new-bot-modal-title" className="text-sm font-semibold text-foreground">
              New bot
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="new-bot-modal-close"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* Avatar + Large Inline Name */}
          <div className="flex items-center gap-4 pt-1">
            <div className="relative shrink-0">
              <button
                type="button"
                data-new-bot-trigger
                onClick={() => setOpenMenu((cur) => (cur === "avatar" ? null : "avatar"))}
                aria-label="Choose bot avatar"
                className="group relative rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                data-testid="new-bot-avatar-trigger"
              >
                <OrcaBotAvatar avatarId={avatarId} size="xl" />
                <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full border border-hairline-strong bg-background text-muted-foreground shadow-sm transition-colors group-hover:bg-card group-hover:text-foreground">
                  <Pencil className="size-3.5" />
                </span>
              </button>

              {openMenu === "avatar" && (
                <div
                  data-new-bot-popover
                  className="absolute left-0 top-[calc(100%+10px)] z-30 w-64 rounded-xl border border-hairline-strong bg-popover p-2.5 shadow-elevated"
                  data-testid="new-bot-avatar-picker"
                >
                  <p className="mb-2 px-1 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                    Choose avatar
                  </p>
                  <div className="grid grid-cols-4 gap-2">
                    {ORCA_AVATARS.map((item) => {
                      const picked = item.id === avatarId;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setAvatarId(item.id);
                            setOpenMenu(null);
                          }}
                          title={item.label}
                          className={cn(
                            "flex flex-col items-center gap-1 rounded-xl p-1 transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                            picked
                              ? "bg-selected ring-2 ring-accent/70"
                              : "hover:bg-surface-hover",
                          )}
                          data-testid={`new-bot-avatar-${item.id}`}
                        >
                          <OrcaBotAvatar avatarId={item.id} size="md" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <input
              ref={nameRef}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Name"
              aria-label="Bot name"
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-2xl font-semibold tracking-tight text-foreground outline-none placeholder:text-muted-foreground/65"
              data-testid="bots-hire-name"
            />
          </div>

          {/* Description textarea */}
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Who it is and what it does"
            aria-label="Who it is and what it does"
            rows={4}
            className="min-h-[116px] w-full resize-none rounded-xl border border-hairline-strong bg-well/60 px-3.5 py-3 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-muted-foreground/65 focus:border-ring/60"
            data-testid="new-bot-description"
          />

          {/* Host + Agent two-column pickers */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* Host */}
            <div className="relative flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Host</span>
              <button
                type="button"
                data-new-bot-trigger
                onClick={() => setOpenMenu((cur) => (cur === "host" ? null : "host"))}
                aria-expanded={openMenu === "host"}
                className={cn(
                  "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm text-foreground outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40",
                  openMenu === "host" ? "border-ring/70 ring-2 ring-ring/20" : "border-hairline-strong",
                )}
                data-testid="new-bot-host-trigger"
              >
                {selectedHost.kind === "local" ? (
                  <Monitor className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <Server className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">{selectedHost.label}</span>
                {openMenu === "host" ? (
                  <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                )}
              </button>

              {openMenu === "host" && (
                <div
                  data-new-bot-popover
                  className="absolute left-0 top-[calc(100%+6px)] z-30 w-full min-w-[260px] rounded-xl border border-hairline-strong bg-popover p-1.5 shadow-elevated"
                  data-testid="new-bot-host-menu"
                >
                  <div className="flex flex-col gap-0.5">
                    {hostOptions.map((item) => {
                      const active = item.key === hostKey;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => {
                            setHostKey(item.key);
                            setOpenMenu(null);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                            active ? "bg-selected font-medium text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                          )}
                        >
                          {item.kind === "local" ? (
                            <Monitor className="size-4 shrink-0" />
                          ) : (
                            <Server className="size-4 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          {item.note && <span className="shrink-0 text-2xs text-faint">{item.note}</span>}
                        </button>
                      );
                    })}
                  </div>
                  <div className="my-1.5 h-px bg-hairline" />
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onManageHosts?.();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-surface-hover"
                  >
                    <Plus className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">Add host</span>
                    <ChevronRight className="size-3.5 shrink-0 text-faint" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onManageHosts?.();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-surface-hover"
                  >
                    <Settings className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">Manage hosts</span>
                  </button>
                </div>
              )}
            </div>

            {/* Agent */}
            <div className="relative flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Agent</span>
              <button
                type="button"
                data-new-bot-trigger
                onClick={() => setOpenMenu((cur) => (cur === "agent" ? null : "agent"))}
                aria-expanded={openMenu === "agent"}
                className={cn(
                  "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40",
                  openMenu === "agent" ? "border-ring/70 ring-2 ring-ring/20" : "border-hairline-strong",
                  useDefaultAgent ? "text-muted-foreground" : "text-foreground",
                )}
                data-testid="new-bot-agent-trigger"
              >
                {useDefaultAgent ? (
                  <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
                ) : (
                  <AgentMark id={selectedHarness || activeHarness} brand decorative className="size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">{agentSummary}</span>
                {openMenu === "agent" ? (
                  <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                )}
              </button>

              {openMenu === "agent" && (
                <div
                  data-new-bot-popover
                  className="absolute right-0 top-[calc(100%+6px)] z-40 w-[min(460px,calc(100vw-2rem))] overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-elevated"
                  data-testid="new-bot-agent-menu"
                >
                  {/* Chat default row */}
                  <button
                    type="button"
                    onClick={() => {
                      setUseDefaultAgent(true);
                      setSelectedHarness("");
                      setSelectedModel("");
                      setOpenMenu(null);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 border-b border-hairline px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-surface-hover",
                      useDefaultAgent ? "font-medium text-foreground" : "text-muted-foreground",
                    )}
                  >
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/70" />
                    <span className="flex-1">Chat default</span>
                    {useDefaultAgent && <Check className="size-4 text-foreground" />}
                  </button>

                  {/* Search models */}
                  <div className="p-2.5 pb-2">
                    <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
                      <Search className="size-3.5 shrink-0 text-faint" />
                      <input
                        value={agentSearch}
                        onChange={(event) => setAgentSearch(event.target.value)}
                        placeholder="Search all agents & models..."
                        aria-label="Search all agents and models"
                        spellCheck={false}
                        className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                      />
                    </label>
                  </div>

                  {/* 3-pane Agent + Models + Effort/Fast */}
                  <div className="flex min-h-[220px] px-2.5 pb-2.5">
                    {/* Agent icon rail */}
                    <div className="flex w-10 shrink-0 flex-col items-center gap-1.5 pr-2">
                      {harnessChoices.map((harness) => {
                        const active = harness.id === activeHarness;
                        return (
                          <button
                            key={harness.id}
                            type="button"
                            title={harness.name}
                            aria-label={harness.name}
                            onClick={() => setActiveHarness(harness.id)}
                            className={cn(
                              "grid size-8 place-items-center rounded-lg transition-colors",
                              active ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                            )}
                          >
                            <AgentMark id={harness.id} brand decorative className="size-4" />
                          </button>
                        );
                      })}
                    </div>

                    {/* Model list */}
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-xl border border-hairline bg-card/50 p-1.5">
                      {visibleModels.length === 0 ? (
                        <p className="px-2.5 py-3 text-xs text-faint">No matching models</p>
                      ) : (
                        visibleModels.slice(0, 8).map((item) => {
                          const picked = !useDefaultAgent && selectedModel === item.id;
                          return (
                            <button
                              key={`${item.harness}:${item.id}`}
                              type="button"
                              onClick={() => {
                                setUseDefaultAgent(false);
                                setSelectedHarness(item.harness);
                                setSelectedModel(item.id);
                              }}
                              className={cn(
                                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                                picked ? "bg-selected font-medium text-foreground" : "text-foreground/90 hover:bg-surface-hover",
                              )}
                            >
                              <span className="truncate">{item.label}</span>
                              {picked && <Check className="size-3.5 shrink-0 text-foreground" />}
                            </button>
                          );
                        })
                      )}
                    </div>

                    {/* Effort + Fast */}
                    <div className="ml-2 flex w-36 shrink-0 flex-col rounded-xl border border-hairline bg-card/50 p-1.5">
                      <span className="px-2 pb-1 pt-0.5 text-2xs font-medium text-faint">Effort</span>
                      <div className="flex flex-col gap-0.5">
                        {EFFORT_OPTIONS.map((opt) => {
                          const picked = effort === opt.value;
                          return (
                            <button
                              key={opt.value || "default"}
                              type="button"
                              onClick={() => setEffort(opt.value)}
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
                      <label className="flex cursor-pointer items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <Zap className="size-3.5 text-faint" /> Fast
                        </span>
                        <Switch size="sm" checked={fastMode} onCheckedChange={setFastMode} aria-label="Fast mode" />
                      </label>
                    </div>
                  </div>

                  {/* Permissions footer */}
                  <div className="relative flex items-center justify-between border-t border-hairline bg-card/40 px-3.5 py-2.5">
                    <span className="text-xs text-muted-foreground">Permissions</span>
                    <button
                      type="button"
                      onClick={() => {
                        const idx = PERMISSION_OPTIONS.findIndex((p) => p.value === access);
                        const next = PERMISSION_OPTIONS[(idx + 1) % PERMISSION_OPTIONS.length]!;
                        setAccess(next.value);
                      }}
                      title={activePermission.note}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-hairline-strong bg-well px-2.5 py-1 text-xs text-foreground transition-colors hover:border-foreground/30"
                      data-testid="new-bot-permissions-cycle"
                    >
                      {access === "full" && (
                        <span className="rounded bg-card px-1.5 py-px text-2xs text-muted-foreground">Default</span>
                      )}
                      <Shield className={cn("size-3.5", access === "full" ? "text-warning" : "text-info")} />
                      <span className={cn("font-medium", access === "full" ? "text-warning" : "text-foreground")}>
                        {activePermission.label}
                      </span>
                      <ChevronDown className="size-3 text-muted-foreground" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Link to a project pill */}
          <div className="relative flex flex-wrap items-center gap-2 pt-0.5">
            {linkedProject ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline-strong bg-well px-3 py-1.5 text-xs text-foreground">
                <FolderGit2 className="size-3.5 text-muted-foreground" />
                <span className="max-w-[260px] truncate">{linkedProject.name}</span>
                <button
                  type="button"
                  onClick={() => setLinkedProjectPath(null)}
                  aria-label="Unlink project"
                  className="ml-0.5 rounded-full p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </span>
            ) : (
              <button
                type="button"
                data-new-bot-trigger
                onClick={() => setOpenMenu((cur) => (cur === "project" ? null : "project"))}
                className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-hairline-strong px-3.5 py-1.5 text-xs text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground"
                data-testid="new-bot-link-project"
              >
                <Plus className="size-3.5" /> Link to a project
              </button>
            )}

            {openMenu === "project" && (
              <div
                data-new-bot-popover
                className="absolute left-0 top-[calc(100%+6px)] z-30 w-72 rounded-xl border border-hairline-strong bg-popover p-1.5 shadow-elevated"
              >
                {sessions.projects.length === 0 ? (
                  <p className="px-2.5 py-2 text-xs text-faint">No projects added yet.</p>
                ) : (
                  <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto scrollbar-thin">
                    {sessions.projects.map((project) => (
                      <button
                        key={project.path}
                        type="button"
                        onClick={() => {
                          setLinkedProjectPath(project.path);
                          setOpenMenu(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-surface-hover"
                      >
                        <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{project.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {error && (
            <MachineHostError
              error={error}
              onRestarted={() => setError(null)}
              onFailed={setError}
              className="rounded-xl bg-destructive/10 px-3 py-2 text-xs"
            />
          )}

          {/* Footer: Template + Create Ctrl ↵ */}
          <div className="relative flex items-center justify-end gap-2.5 pt-2">
            <div className="relative">
              <button
                type="button"
                data-new-bot-trigger
                onClick={() => setOpenMenu((cur) => (cur === "template" ? null : "template"))}
                className="inline-flex h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover"
                data-testid="new-bot-template-trigger"
              >
                <LayoutGrid className="size-4 text-muted-foreground" />
                <span>Template</span>
              </button>

              {openMenu === "template" && (
                <div
                  data-new-bot-popover
                  className="absolute bottom-[calc(100%+8px)] right-0 z-30 w-80 rounded-xl border border-hairline-strong bg-popover p-1.5 shadow-elevated"
                  data-testid="new-bot-template-menu"
                >
                  <p className="px-2.5 py-1 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                    Start from a template
                  </p>
                  <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto scrollbar-thin">
                    {(templates ?? []).map((template) => {
                      const active = template.id === roleTemplateId;
                      return (
                        <button
                          key={template.id}
                          type="button"
                          onClick={() => applyTemplate(template)}
                          className={cn(
                            "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                            active ? "bg-selected" : "hover:bg-surface-hover",
                          )}
                        >
                          <OrcaBotAvatar avatarId={defaultAvatarForRole(template.id)} size="sm" className="mt-0.5" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-foreground">{template.title}</span>
                            <span className="block line-clamp-1 text-2xs text-muted-foreground">{template.description}</span>
                          </span>
                          {active && <Check className="mt-1 size-3.5 shrink-0 text-foreground" />}
                        </button>
                      );
                    })}
                  </div>
                  {onOpenTemplatesPage && (
                    <>
                      <div className="my-1 h-px bg-hairline" />
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          onClose();
                          onOpenTemplatesPage(roleTemplateId);
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                      >
                        <span>Browse all templates</span>
                        <ChevronRight className="size-3.5" />
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={!name.trim() || busy}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                !name.trim() || busy
                  ? "cursor-not-allowed bg-foreground/25 text-background/60"
                  : "bg-foreground text-background hover:bg-foreground/90",
              )}
              data-testid="bots-hire-submit"
            >
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              <span>Create</span>
              <kbd className="rounded border border-background/20 bg-background/10 px-1.5 py-0.5 font-mono text-2xs leading-none text-background/80">
                {isMac ? "⌘↵" : "Ctrl ↵"}
              </kbd>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
