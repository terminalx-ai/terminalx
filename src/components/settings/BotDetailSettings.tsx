import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyText } from "@/lib/clipboard";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Bot as BotIcon,
  Brain,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  Folder,
  MessageSquare,
  Monitor,
  Moon,
  Plug,
  Plus,
  Search,
  Share2,
  Shield,
  SmileyHappy,
  Trash2,
  UserRound,
  Users,
  Wrench,
  X,
  Zap,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentMark } from "@/components/AgentMark";
import { ChatAppDialog, chatAppRow } from "@/components/bots/BotChatApps";
import { BOT_AVATARS, BotMascotAvatar, setBotAvatarId, useBotAvatarId } from "@/components/bots/BotMascotAvatar";
import { accessLabel } from "@/components/bots/botLabels";
import { usePlaceName } from "@/components/bots/useBotPlace";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationName";
import { errorMessage, gh, issues, type GitHubConnectionStatus, type LinearStatus } from "@/lib/api";
import { useAutomationStore } from "@/lib/automations";
import { useBotChannels } from "@/lib/botChannels";
import { useChatApps } from "@/lib/botChatApps";
import { dutiesApi, dutiesOf } from "@/lib/botDuties";
import { botMemoryApi } from "@/lib/botMemory";
import { deleteBot, getBotStore, pauseBot, resumeBot, updateBot, useBotStore } from "@/lib/bots";
import { readBotPrefs, writeBotPrefs, type BotLocalPrefs } from "@/lib/botPrefs";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { mcp, type McpServerRow } from "@/lib/mcpServers";
import { EFFORT_LABEL, prettyModelId, refreshModels, useModels } from "@/lib/models";
import { familyNow, thisComputer } from "@/lib/platform";
import { useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { BotMention, BotPost } from "@/types/botChannels";
import type { ChatAppService } from "@/types/botChatApps";
import type { BotRoleMemory } from "@/types/botMemory";
import type { Bot, BotAccess, BotAsker } from "@/types/bots";
import {
  AddBotAppsModal,
  AppGlyphTile,
  BOT_APPS_CATALOG,
  readBotConnectedApps,
  writeBotConnectedApps,
  type BotConnectedAppsState,
} from "./AddBotAppsModal";
import { BotAppLogo } from "./BotAppLogo";

type SubPage =
  | null
  | "agent"
  | "permissions"
  | "computer"
  | "lookAround"
  | "memoryUpkeep"
  | "organizations"
  | "tools"
  | "whoCanAsk"
  | "connectors"
  | "soul"
  | "memory"
  | "skills";

const CONNECTOR_POST_KIND: Record<string, string> = {
  review: "Posted a review",
  changesRequested: "Asked for changes",
  comment: "Commented",
  reply: "Replied",
};

const CONNECTOR_MENTION_STATE: Record<string, string> = {
  waiting: "Waiting",
  delivered: "In a chat",
  notAccepted: "Blocked mention",
  failed: "Didn't reach it",
};

function connectorThreadLabel(thread: BotMention["thread"]): string {
  const ref = thread.kind === "linear" ? (thread.issue ?? "") : `${thread.repo ?? ""}#${thread.number ?? ""}`;
  return thread.title ? `${ref} · ${thread.title}` : ref;
}

const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isMentionAskerListed(mention: BotMention, askers: readonly BotAsker[]): boolean {
  const raw = mention.by.trim();
  const handle = raw.replace(/^@/, "").toLowerCase();
  if (!handle) return false;
  const id = handle.replace(/[^a-z0-9._@-]+/g, "-");
  return askers.some(
    (entry) =>
      entry.kind === "person" &&
      (entry.id.toLowerCase() === id ||
        entry.github?.toLowerCase() === handle ||
        entry.email?.toLowerCase() === raw.toLowerCase()),
  );
}

function oneClickAllowPayload(mention: BotMention, askers: readonly BotAsker[]): BotAsker | null {
  if (mention.state !== "notAccepted" || isMentionAskerListed(mention, askers)) return null;
  const raw = mention.by.trim();
  const handle = raw.replace(/^@/, "");
  if (mention.thread.kind === "github") {
    if (!GITHUB_LOGIN_RE.test(handle)) return null;
    return { kind: "person", id: handle.toLowerCase(), name: handle, may: "ask", github: handle };
  }
  if (!EMAIL_RE.test(raw)) return null;
  return { kind: "person", id: raw.toLowerCase().replace(/[^a-z0-9._@-]+/g, "-"), name: raw, may: "ask", email: raw };
}

const LOOK_AROUND_INTERVALS = [
  { value: "1h", label: "Every 1 hour" },
  { value: "2h", label: "Every 2 hours" },
  { value: "4h", label: "Every 4 hours" },
  { value: "8h", label: "Every 8 hours" },
  { value: "12h", label: "Every 12 hours" },
  { value: "24h", label: "Once a day" },
] as const;

const MEMORY_UPKEEP_TIMES = [
  { value: "00:00", label: "12:00 AM" },
  { value: "02:00", label: "2:00 AM" },
  { value: "03:00", label: "3:00 AM" },
  { value: "06:00", label: "6:00 AM" },
  { value: "22:00", label: "10:00 PM" },
] as const;

const COMPOSIO_STORAGE_KEY = "terminalx.bots.composioKey.v1";

/** Agents the runtime currently supports for bots (role, memory & access enforcement). */
const BOT_SUPPORTED_HARNESSES = new Set(["claude", "codex", "antigravity"]);

const DEFAULT_HARNESS_TOOLS = [
  "Gemini api docs",
  "Google workspace",
  "Rust analyzer lsp",
];

const FEATURED_CONNECTOR_IDS = ["slack", "telegram", "feishu", "google", "linear", "github"] as const;

const STALE_OPTIONS = [
  { value: "1d", label: "1 day" },
  { value: "3d", label: "3 days" },
  { value: "5d", label: "5 days" },
  { value: "7d", label: "7 days" },
  { value: "14d", label: "14 days" },
  { value: "30d", label: "30 days" },
  { value: "never", label: "Never" },
];

const ACCESS_CHOICES: { value: BotAccess; label: string; note: string }[] = [
  { value: "full", label: "Full access", note: "Runs commands, edits files, and opens PRs without asking." },
  { value: "askOutward", label: "Asks before acting outside", note: "Works locally; asks before pushing, commenting, or messaging." },
  { value: "readReport", label: "Read & report", note: "Reads code and writes reports only." },
];

function readComposioKey(): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "";
    return window.localStorage.getItem(COMPOSIO_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function localHostLabel(): string {
  const family = familyNow();
  if (family === "windows") return "Local Windows";
  if (family === "macos") return "Local Mac";
  return "Local Linux";
}

function ComposioLogo() {
  return (
    <span
      aria-hidden
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-[#0B172A] text-[#38BDF8] ring-1 ring-inset ring-[#38BDF8]/30"
    >
      <svg viewBox="0 0 24 24" className="size-4" fill="currentColor">
        <path d="M12 3L4 7.5v9L12 21l8-4.5v-9L12 3zm0 2.3l5.5 3.1-5.5 3.1-5.5-3.1L12 5.3zm-6 4.9l5 2.8v5.7l-5-2.8v-5.7zm12 5.7l-5 2.8V13l5-2.8v5.7z" />
      </svg>
    </span>
  );
}

/**
 * Single-bot Settings detail page (`<bot> / Settings`), with full
 * in-place sub-pages for Tools, Who can ask, Connectors, Soul, Memory, and Skills,
 * plus the "Add apps to <bot>" modal.
 */
export function BotDetailSettings({
  bot,
  onBack,
  onOpenChat,
  onManageHosts,
  onOpenMcp,
}: {
  bot: Bot;
  onBack: () => void;
  onOpenChat: (botId: string) => void;
  onOpenRoleMemory?: (botId: string) => void;
  onOpenSetup?: (botId: string) => void;
  onManageHosts?: () => void;
  onOpenMcp?: () => void;
}) {
  const botStore = useBotStore();
  const { status: accountStatus } = useAccount();
  const sessions = useSessionStore();
  const automations = useAutomationStore().automations;
  const allModels = useModels();
  const chatApps = useChatApps(bot.id);
  const botChannels = useBotChannels(bot.id);
  const avatarId = useBotAvatarId(bot.id, bot.roleTemplateId);
  const placeName = usePlaceName(bot.runsOn);

  const [subPage, setSubPage] = useState<SubPage>(null);
  const [chatAppDialog, setChatAppDialog] = useState<ChatAppService | null>(null);
  const [ghStatus, setGhStatus] = useState<"checking" | "connected" | "not-connected" | "unknown">("checking");
  const [linearStatus, setLinearStatus] = useState<{ state: "checking" | "connected" | "not-connected" | "unknown"; viewer?: string | null }>({ state: "checking" });
  const [prefs, setPrefs] = useState<BotLocalPrefs>(() => readBotPrefs(bot.id));
  const [appsState, setAppsState] = useState<BotConnectedAppsState>(() => readBotConnectedApps(bot.id));
  const [appsModalOpen, setAppsModalOpen] = useState(false);
  const [appsModalAppId, setAppsModalAppId] = useState<string | null>(null);
  const [appsModalCustomId, setAppsModalCustomId] = useState<string | null>(null);

  const openAppsModal = (opts?: { appId?: string | null; customId?: string | null }) => {
    setAppsModalAppId(opts?.appId ?? null);
    setAppsModalCustomId(opts?.customId ?? null);
    setAppsModalOpen(true);
  };
  const closeAppsModal = () => {
    setAppsModalOpen(false);
    setAppsModalAppId(null);
    setAppsModalCustomId(null);
  };

  const [expanded, setExpanded] = useState<null | "avatar" | "permissions" | "delete">(null);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agentSearch, setAgentSearch] = useState("");
  const [browsingHarness, setBrowsingHarness] = useState(bot.harness);
  const agentPickerRef = useRef<HTMLDivElement>(null);
  const agentSearchInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedShare, setCopiedShare] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(bot.name);
  const [liveMcpServers, setLiveMcpServers] = useState<McpServerRow[]>([]);
  const [newAskerInput, setNewAskerInput] = useState("");
  const [copiedFolder, setCopiedFolder] = useState(false);
  const [dutyRunNotice, setDutyRunNotice] = useState<string | null>(null);

  useEffect(() => {
    setNameDraft(bot.name);
    setEditingName(false);
  }, [bot.id, bot.name]);

  useEffect(() => {
    let live = true;
    mcp
      .list()
      .then((listing) => {
        if (!live || !listing?.servers) return;
        const active = listing.servers.filter((s) => !s.off && (s.auth === "none" || s.hasSecret));
        setLiveMcpServers(active);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [appsModalOpen, bot.id]);

  const commitRename = async () => {
    const trimmed = nameDraft.trim();
    setEditingName(false);
    if (!trimmed || trimmed === bot.name) {
      setNameDraft(bot.name);
      return;
    }
    await runMutation("rename", () => updateBot(bot.id, { name: trimmed }));
  };

  // Tools sub-page state
  const [composioOpen, setComposioOpen] = useState(true);
  const [composioInput, setComposioInput] = useState("");
  const [composioSaved, setComposioSaved] = useState(() => Boolean(readComposioKey()));
  const [harnessToolsOpen, setHarnessToolsOpen] = useState(false);

  // Soul & Memory in-place state
  const [memoryView, setMemoryView] = useState<BotRoleMemory | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [soulText, setSoulText] = useState("");
  const [soulSavedNote, setSoulSavedNote] = useState(false);
  const [newMemoryLine, setNewMemoryLine] = useState("");
  const [newSkillInput, setNewSkillInput] = useState("");

  useEffect(() => {
    setSubPage(null);
    setChatAppDialog(null);
    setPrefs(readBotPrefs(bot.id));
    setAppsState(readBotConnectedApps(bot.id));
    setExpanded(null);
    setAgentPickerOpen(false);
    setAgentSearch("");
    setBrowsingHarness(bot.harness);
    setError(null);
  }, [bot.id, bot.harness]);

  // Clear open chat app dialog whenever leaving the Connectors sub-page.
  useEffect(() => {
    if (subPage !== "connectors") setChatAppDialog(null);
  }, [subPage]);

  // Refresh models & focus search when opening the Agent & model picker popover.
  useEffect(() => {
    if (subPage === "agent") {
      void refreshModels();
      setBrowsingHarness(bot.harness);
    } else {
      setAgentPickerOpen(false);
      setAgentSearch("");
    }
  }, [subPage, bot.harness]);

  useEffect(() => {
    if (!agentPickerOpen) return;
    agentSearchInputRef.current?.focus();
    const onPointerDown = (event: MouseEvent) => {
      if (agentPickerRef.current && !agentPickerRef.current.contains(event.target as Node)) {
        setAgentPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setAgentPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [agentPickerOpen]);

  // Load GitHub & Linear connection health only while viewing the Connectors sub-page.
  useEffect(() => {
    if (subPage !== "connectors") return;
    let live = true;
    setGhStatus("checking");
    setLinearStatus({ state: "checking" });
    gh.connectionStatus().then(
      (status: GitHubConnectionStatus) => {
        if (live) setGhStatus(status.state === "connected" ? "connected" : "not-connected");
      },
      () => {
        if (live) setGhStatus("unknown");
      },
    );
    issues.linearStatus().then(
      (status: LinearStatus) => {
        if (live) setLinearStatus({ state: status.connected ? "connected" : "not-connected", viewer: status.viewer });
      },
      () => {
        if (live) setLinearStatus({ state: "unknown" });
      },
    );
    return () => {
      live = false;
    };
  }, [subPage, bot.id]);

  // Load role & memory whenever opening Soul or Memory sub-page.
  useEffect(() => {
    if (subPage !== "soul" && subPage !== "memory") return;
    let live = true;
    setMemoryLoading(true);
    setMemoryError(null);
    botMemoryApi
      .view(bot.id)
      .then(
        (view) => {
          if (!live) return;
          setMemoryView(view);
          setSoulText(view.role.text);
        },
        (cause) => {
          if (live) setMemoryError(errorMessage(cause));
        },
      )
      .finally(() => {
        if (live) setMemoryLoading(false);
      });
    return () => {
      live = false;
    };
  }, [subPage, bot.id]);

  const updateLocal = (patch: Partial<BotLocalPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      writeBotPrefs(bot.id, next);
      return next;
    });
  };

  const updateApps = (next: BotConnectedAppsState) => {
    setAppsState(next);
    writeBotConnectedApps(bot.id, next);
  };

  const runMutation = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const harnessName =
    sessions.harnesses.find((h) => h.id === bot.harness)?.name ??
    (bot.harness === "claude" ? "Claude Code" : bot.harness);

  const agentDisplay = bot.model ? `${harnessName} · ${prettyModelId(bot.model)}` : harnessName;
  const computerDisplay = bot.runsOn === "thisMac" ? localHostLabel() : placeName;

  const botDuties = useMemo(() => dutiesOf(automations, bot.id), [automations, bot.id]);
  const template = useMemo(
    () => botStore.templates?.find((t) => t.id === bot.roleTemplateId) ?? null,
    [botStore.templates, bot.roleTemplateId],
  );
  const connectedChatServices = useMemo(
    () => (chatApps?.services ?? []).filter((s) => s.connected),
    [chatApps],
  );
  const connectedCatalogItems = useMemo(() => {
    const liveIds = new Set(liveMcpServers.map((s) => s.name.toLowerCase()));
    return BOT_APPS_CATALOG.filter(
      (item) =>
        appsState.appIds.includes(item.id) ||
        liveIds.has(item.id.toLowerCase()) ||
        liveIds.has(`composio-${item.id.toLowerCase()}`),
    );
  }, [appsState.appIds, liveMcpServers]);
  const standaloneChatServices = useMemo(
    () =>
      connectedChatServices.filter(
        (svc) => !connectedCatalogItems.some((item) => item.id === svc.service),
      ),
    [connectedChatServices, connectedCatalogItems],
  );
  const totalConnectedApps = standaloneChatServices.length + connectedCatalogItems.length + appsState.custom.length;

  const knownOrgs = useMemo(
    () => (accountStatus.state === "signed-in" && accountStatus.organizations
      ? accountStatus.organizations.filter((org) => !org.isPersonal)
      : null),
    [accountStatus],
  );
  const unknownOrgs = useMemo(
    () => (bot.worksIn ?? []).filter((place) => place !== "personal" && !(knownOrgs ?? []).some((org) => org.id === place)),
    [bot.worksIn, knownOrgs],
  );
  const showOrganizations = (knownOrgs?.length ?? 0) > 0 || unknownOrgs.length > 0;
  const organizationsSummary = useMemo(() => {
    const places = bot.worksIn ?? ["personal"];
    const names = places.map((place) => {
      if (place === "personal") return "Personal";
      const org = knownOrgs?.find((item) => item.id === place);
      return org ? organizationName(org) : place;
    });
    if (names.length <= 2) return names.join(", ");
    return `${names[0]}, +${names.length - 1} more`;
  }, [bot.worksIn, knownOrgs]);

  const visibleActivityRows = useMemo<{ at: string; mention?: BotMention; post?: BotPost }[]>(() => {
    if (!botChannels) return [];
    return [
      ...botChannels.mentions.map((mention) => ({ at: mention.at, mention })),
      ...botChannels.posts.map((post) => ({ at: post.at, post })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 6);
  }, [botChannels]);

  const failingChatServicesCount = connectedChatServices.filter((service) => service.state === "failing").length;
  const failedMentionsCount = useMemo(
    () => visibleActivityRows.filter((row) => row.mention?.state === "failed").length,
    [visibleActivityRows],
  );
  const blockedMentionsCount = useMemo(
    () =>
      visibleActivityRows.filter(
        (row) => row.mention?.state === "notAccepted" && !isMentionAskerListed(row.mention, bot.whoCanAsk ?? []),
      ).length,
    [visibleActivityRows, bot.whoCanAsk],
  );
  const connectorIssuesCount = failingChatServicesCount + failedMentionsCount + blockedMentionsCount;

  const saveWorksIn = (nextWorksIn: string[]) => {
    const seen = bot;
    void runMutation("worksIn", () => {
      const now = getBotStore().bots.find((value) => value.id === seen.id);
      const unchanged = now !== undefined && JSON.stringify(now.worksIn ?? null) === JSON.stringify(seen.worksIn ?? null);
      return updateBot(seen.id, { worksIn: nextWorksIn, ifModified: unchanged ? now.modified : seen.modified });
    });
  };

  const allowMentionAsker = (mention: BotMention) => {
    if (busy?.startsWith("allow:")) return;
    const seen = bot;
    const askers = seen.whoCanAsk ?? [];
    const nextAsker = oneClickAllowPayload(mention, askers);
    if (!nextAsker) return;
    void runMutation(`allow:${mention.id}`, () => {
      const now = getBotStore().bots.find((value) => value.id === seen.id);
      const unchanged = now !== undefined && JSON.stringify(now.whoCanAsk ?? null) === JSON.stringify(seen.whoCanAsk ?? null);
      return updateBot(seen.id, {
        whoCanAsk: [...askers, nextAsker],
        ifModified: unchanged ? now.modified : seen.modified,
      });
    });
  };
  const whoCanAskLabel = !bot.whoCanAsk?.length
    ? totalConnectedApps > 0
      ? `${totalConnectedApps} app${totalConnectedApps === 1 ? "" : "s"}`
      : "Only you"
    : bot.whoCanAsk.length === 1
      ? "You + 1 other"
      : `You + ${bot.whoCanAsk.length} others`;

  const allSkills = useMemo(() => {
    const base = template?.skills ?? [];
    return [...new Set([...base, ...prefs.customSkills])];
  }, [template, prefs.customSkills]);

  const activeHarnessToolsCount = DEFAULT_HARNESS_TOOLS.filter((t) => !prefs.disabledTools.includes(t)).length;
  const totalToolsCount = activeHarnessToolsCount + connectedCatalogItems.length + appsState.custom.length;

  const harnessChoices = useMemo(() => {
    const supported = sessions.harnesses.filter((h) => BOT_SUPPORTED_HARNESSES.has(h.id.toLowerCase()));
    if (supported.length > 0) return supported;
    return [
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ];
  }, [sessions.harnesses]);

  const supportedModels = useMemo(
    () => allModels.filter((m) => BOT_SUPPORTED_HARNESSES.has(m.harness.toLowerCase())),
    [allModels],
  );

  const handleCopyShare = () => {
    void copyText(`@${bot.slug}`).catch(() => {});
    setCopiedShare(true);
    window.setTimeout(() => setCopiedShare(false), 1600);
  };

  const handleSaveComposioKey = () => {
    const trimmed = composioInput.trim();
    if (!trimmed) return;
    try {
      window.localStorage?.setItem(COMPOSIO_STORAGE_KEY, trimmed);
      setComposioSaved(true);
      setComposioInput("");
    } catch {
      // Ignore storage errors.
    }
  };

  const handleSaveSoul = async () => {
    if (!memoryView) return;
    await runMutation("soul", async () => {
      await botMemoryApi.writeRole(bot.id, soulText, memoryView.role.hash);
      const refreshed = await botMemoryApi.view(bot.id);
      setMemoryView(refreshed);
      setSoulText(refreshed.role.text);
      setSoulSavedNote(true);
      window.setTimeout(() => setSoulSavedNote(false), 1800);
    });
  };

  const handleAddMemory = async () => {
    const line = newMemoryLine.trim();
    if (!line) return;
    await runMutation("memory-add", async () => {
      await botMemoryApi.add(bot.id, "bot", line);
      setNewMemoryLine("");
      const refreshed = await botMemoryApi.view(bot.id);
      setMemoryView(refreshed);
    });
  };

  const handleForgetMemory = async (place: string, line: string, index: number) => {
    await runMutation(`memory-del-${index}`, async () => {
      await botMemoryApi.forget(bot.id, place, line, index);
      const refreshed = await botMemoryApi.view(bot.id);
      setMemoryView(refreshed);
    });
  };

  const handleDelete = async () => {
    await runMutation("delete", async () => {
      await deleteBot(bot.id);
      onBack();
    });
  };

  const renderSubPageHeader = (title: string) => (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <button type="button" onClick={onBack} className="hover:text-foreground">
          {bot.name}
        </button>
        <span aria-hidden className="text-faint">/</span>
        <button type="button" onClick={() => setSubPage(null)} className="hover:text-foreground">
          Settings
        </button>
        <span aria-hidden className="text-faint">/</span>
        <span className="font-medium text-foreground">{title}</span>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => setSubPage(null)}
          aria-label={`Back to ${bot.name} settings`}
          className="grid size-8 shrink-0 place-items-center rounded-full border border-hairline bg-card/80 text-muted-foreground transition-colors hover:border-hairline-strong hover:bg-card hover:text-foreground"
          data-testid="bot-subpage-back"
        >
          <ArrowLeft className="size-4" />
        </button>
        <h2 className="truncate text-xl font-semibold tracking-tight text-foreground">{title}</h2>
      </div>
    </div>
  );

  // -------------------- SUB-PAGE: AGENT AND MODEL --------------------
  if (subPage === "agent") {
    const activeHarnessId = BOT_SUPPORTED_HARNESSES.has(browsingHarness.toLowerCase())
      ? browsingHarness
      : harnessChoices[0]?.id ?? "claude";
    const activeHarnessModels = supportedModels.filter(
      (m) => m.harness.toLowerCase() === activeHarnessId.toLowerCase(),
    );
    const currentModelInfo =
      supportedModels.find(
        (m) =>
          m.harness.toLowerCase() === bot.harness.toLowerCase() &&
          (bot.model ? m.id === bot.model : m.isDefault),
      ) ?? null;

    const searchNeedle = agentSearch.trim().toLowerCase();
    const searchMatches = searchNeedle
      ? [
          ...harnessChoices
            .filter((h) => h.name.toLowerCase().includes(searchNeedle) || h.id.toLowerCase().includes(searchNeedle))
            .map((h) => ({
              key: `agent:${h.id}`,
              harness: h.id,
              harnessName: h.name,
              modelId: "",
              label: `${h.name} (Default)`,
              selected: bot.harness.toLowerCase() === h.id.toLowerCase() && !bot.model,
            })),
          ...supportedModels
            .filter((m) => {
              const hName = harnessChoices.find((h) => h.id.toLowerCase() === m.harness.toLowerCase())?.name ?? m.harness;
              return (
                m.label.toLowerCase().includes(searchNeedle) ||
                m.id.toLowerCase().includes(searchNeedle) ||
                hName.toLowerCase().includes(searchNeedle)
              );
            })
            .map((m) => {
              const hName = harnessChoices.find((h) => h.id.toLowerCase() === m.harness.toLowerCase())?.name ?? m.harness;
              return {
                key: `model:${m.harness}:${m.id}`,
                harness: m.harness,
                harnessName: hName,
                modelId: m.id,
                label: m.label || prettyModelId(m.id),
                selected: bot.harness.toLowerCase() === m.harness.toLowerCase() && bot.model === m.id,
              };
            }),
        ]
      : [];

    const rawEfforts =
      currentModelInfo && currentModelInfo.efforts.length > 0
        ? currentModelInfo.efforts
        : ["low", "medium", "high", "max"];
    const effortSteps: string[] = ["", ...rawEfforts];
    const currentEffortValue = bot.effort ?? "";
    const currentEffortIndex = Math.max(0, effortSteps.indexOf(currentEffortValue));
    const currentEffortLabel = currentEffortValue
      ? (EFFORT_LABEL[currentEffortValue] ?? currentEffortValue)
      : "Default";
    const fastSupported = supportsFastMode(bot.harness, bot.model || currentModelInfo?.id || "");
    const triggerLabel = bot.model
      ? `${harnessName} · ${currentModelInfo?.label || prettyModelId(bot.model)}`
      : harnessName;

    const pickAgentModel = (harnessId: string, modelId: string) => {
      const targetModel = allModels.find(
        (m) => m.harness.toLowerCase() === harnessId.toLowerCase() && m.id === modelId,
      );
      const nextEffort =
        bot.effort && targetModel && targetModel.efforts.length > 0 && !targetModel.efforts.includes(bot.effort)
          ? null
          : undefined;
      void runMutation("agent", async () => {
        await updateBot(bot.id, {
          harness: harnessId,
          model: modelId,
          ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
        });
        setAgentPickerOpen(false);
        setAgentSearch("");
      });
    };

    const pickEffortStep = (step: string) => {
      void runMutation("effort", () => updateBot(bot.id, { effort: step || null }));
    };

    return (
      <div className="flex flex-col gap-5 pb-12" data-testid="bot-subpage-agent">
        {renderSubPageHeader("Agent and model")}

        {error && (
          <MachineHostError
            error={error}
            onRestarted={() => setError(null)}
            onFailed={setError}
            className="rounded-xl bg-destructive/10 px-4 py-3 text-xs"
          />
        )}

        <div className="rounded-xl border border-hairline bg-card/55 p-4">
          <p className="text-sm font-semibold text-foreground">Agent</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Used for bot conversations and automations. Model and option changes apply to existing Home Chats on their next message.
          </p>

          <div ref={agentPickerRef} className="relative mt-3.5">
            {/* Full-width Agent & Model selector trigger */}
            <button
              type="button"
              disabled={busy === "agent"}
              aria-expanded={agentPickerOpen}
              onClick={() => {
                setBrowsingHarness(bot.harness);
                setAgentPickerOpen((open) => !open);
              }}
              data-testid="bot-agent-trigger"
              className={cn(
                "flex h-10 w-full items-center justify-between gap-2 rounded-lg border bg-well/80 px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                agentPickerOpen ? "border-hairline-strong bg-well" : "border-hairline-strong hover:border-foreground/25",
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <AgentMark id={bot.harness} brand className="size-4" decorative />
                <span className="truncate text-sm font-medium text-foreground">{triggerLabel}</span>
                {bot.effort && (
                  <span className="shrink-0 rounded border border-hairline bg-card px-1.5 py-0.5 text-2xs text-muted-foreground">
                    {currentEffortLabel}
                  </span>
                )}
              </span>
              <ChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform",
                  agentPickerOpen && "rotate-180",
                )}
              />
            </button>

            {/* Two-pane Agent & Model dropdown popover */}
            {agentPickerOpen && (
              <div
                data-testid="bot-agent-popover"
                className="mt-1.5 w-full max-w-[420px] overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-2xl"
              >
                {/* Top search input */}
                <div className="flex items-center gap-2 border-b border-hairline px-3 py-2.5">
                  <Search className="size-4 shrink-0 text-muted-foreground" />
                  <input
                    ref={agentSearchInputRef}
                    type="text"
                    value={agentSearch}
                    onChange={(event) => setAgentSearch(event.target.value)}
                    placeholder="Search all models and agents..."
                    aria-label="Search all models and agents"
                    className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                    data-testid="bot-agent-search"
                  />
                  {agentSearch && (
                    <button
                      type="button"
                      onClick={() => setAgentSearch("")}
                      aria-label="Clear search"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>

                {/* Middle two-pane body: Left agent icon rail + Right model list */}
                <div className="flex min-h-[240px] max-h-[300px]">
                  {/* Left Agent Icon Rail */}
                  <div
                    role="tablist"
                    aria-label="Agents"
                    className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-hairline p-1.5 scrollbar-thin"
                  >
                    {harnessChoices.map((h) => {
                      const activeRail = !searchNeedle && activeHarnessId.toLowerCase() === h.id.toLowerCase();
                      const isCurrentBotHarness = bot.harness.toLowerCase() === h.id.toLowerCase();
                      return (
                        <button
                          key={h.id}
                          type="button"
                          role="tab"
                          aria-selected={activeRail}
                          aria-label={h.name}
                          title={h.name}
                          onClick={() => {
                            setAgentSearch("");
                            setBrowsingHarness(h.id);
                          }}
                          data-testid={`bot-agent-rail-${h.id}`}
                          className={cn(
                            "relative grid size-9 shrink-0 place-items-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                            activeRail
                              ? "bg-veil-strong text-foreground ring-1 ring-inset ring-hairline-strong"
                              : "text-muted-foreground hover:bg-veil hover:text-foreground",
                          )}
                        >
                          <AgentMark id={h.id} brand={activeRail || isCurrentBotHarness} className="size-4.5" decorative />
                        </button>
                      );
                    })}
                  </div>

                  {/* Right Model List */}
                  <div className="min-w-0 flex-1 overflow-y-auto p-1.5 scrollbar-thin" data-testid="bot-model-list">
                    {searchNeedle ? (
                      searchMatches.length === 0 ? (
                        <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                          No matching models or agents.
                        </p>
                      ) : (
                        <div className="flex flex-col gap-0.5">
                          {searchMatches.map((item) => (
                            <button
                              key={item.key}
                              type="button"
                              disabled={busy === "agent"}
                              onClick={() => pickAgentModel(item.harness, item.modelId)}
                              className={cn(
                                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                                item.selected
                                  ? "bg-veil-strong font-medium text-foreground"
                                  : "text-foreground/90 hover:bg-veil",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <AgentMark id={item.harness} brand className="size-3.5 shrink-0" decorative />
                                <span className="truncate">{item.label}</span>
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                                <span>{item.harnessName}</span>
                                {item.selected && <Check className="size-3.5 text-accent" />}
                              </span>
                            </button>
                          ))}
                        </div>
                      )
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {activeHarnessModels.length > 0 ? (
                          <>
                            <button
                              type="button"
                              disabled={busy === "agent"}
                              onClick={() => pickAgentModel(activeHarnessId, "")}
                              className={cn(
                                "flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                                bot.harness.toLowerCase() === activeHarnessId.toLowerCase() && !bot.model
                                  ? "bg-veil-strong font-medium text-foreground"
                                  : "text-foreground/90 hover:bg-veil",
                              )}
                            >
                              <span className="truncate">Default</span>
                              {bot.harness.toLowerCase() === activeHarnessId.toLowerCase() && !bot.model && (
                                <Check className="size-3.5 shrink-0 text-accent" />
                              )}
                            </button>
                            {activeHarnessModels.map((m) => {
                              const picked =
                                bot.harness.toLowerCase() === activeHarnessId.toLowerCase() && bot.model === m.id;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  disabled={busy === "agent"}
                                  onClick={() => pickAgentModel(activeHarnessId, m.id)}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                                    picked
                                      ? "bg-veil-strong font-medium text-foreground"
                                      : "text-foreground/90 hover:bg-veil",
                                  )}
                                >
                                  <span className="truncate">{m.label || prettyModelId(m.id)}</span>
                                  {picked && <Check className="size-3.5 shrink-0 text-accent" />}
                                </button>
                              );
                            })}
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busy === "agent"}
                            onClick={() => pickAgentModel(activeHarnessId, "")}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                              bot.harness.toLowerCase() === activeHarnessId.toLowerCase()
                                ? "bg-veil-strong font-medium text-foreground"
                                : "text-foreground/90 hover:bg-veil",
                            )}
                          >
                            <span className="truncate">
                              Use {harnessChoices.find((h) => h.id === activeHarnessId)?.name ?? activeHarnessId} default
                            </span>
                            {bot.harness.toLowerCase() === activeHarnessId.toLowerCase() && (
                              <Check className="size-3.5 shrink-0 text-accent" />
                            )}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Bottom Effort slider + Fast toggle bar */}
                <div className="flex items-center justify-between gap-3 border-t border-hairline px-3 py-2.5">
                  <BotEffortSlider
                    stops={effortSteps.map((step) => ({
                      value: step,
                      label: step ? (EFFORT_LABEL[step] ?? step) : "Default",
                    }))}
                    value={effortSteps[currentEffortIndex] ?? ""}
                    disabled={busy === "effort"}
                    busy={busy === "effort"}
                    onValueChange={(nextValue) => pickEffortStep(nextValue)}
                    className="max-w-[260px]"
                  />

                  <button
                    type="button"
                    disabled={!fastSupported}
                    aria-pressed={fastSupported && prefs.fastMode}
                    title={fastSupported ? "Toggle Fast mode" : "Fast mode is not supported by this model"}
                    onClick={() => updateLocal({ fastMode: !prefs.fastMode })}
                    className={cn(
                      "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors",
                      fastSupported && prefs.fastMode
                        ? "border-accent/60 bg-selected text-foreground"
                        : "border-hairline bg-well/60 text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45",
                    )}
                  >
                    <Zap className="size-3" />
                    <span>Fast</span>
                  </button>
                </div>
              </div>
            )}
          </div>
          <p className="mt-2.5 text-2xs text-faint">
            Bots currently run on Claude Code, Codex, or Antigravity so they can receive their role, memory, and access rules.
          </p>
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: TOOLS --------------------
  if (subPage === "tools") {
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-tools">
        {renderSubPageHeader("Tools")}

        <div>
          <p className="text-sm font-semibold text-foreground">Tools</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {totalToolsCount} from {harnessName}
          </p>
        </div>

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          {/* Your MCP servers */}
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-hairline bg-well text-muted-foreground">
                <Plug className="size-4" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">Your MCP servers</p>
                <p className="text-xs text-muted-foreground">
                  {appsState.custom.length > 0
                    ? `${appsState.custom.length} custom server${appsState.custom.length === 1 ? "" : "s"} added`
                    : "None on this host yet"}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {onOpenMcp && (
                <button
                  type="button"
                  onClick={onOpenMcp}
                  className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  Manage
                </button>
              )}
              <Switch
                aria-label="Your MCP servers"
                checked={prefs.mcpServersEnabled}
                onCheckedChange={(on) => updateLocal({ mcpServersEnabled: on })}
              />
            </div>
          </div>

          {/* Composio apps */}
          <div className="flex flex-col">
            <button
              type="button"
              onClick={() => setComposioOpen((o) => !o)}
              className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-hover/40"
            >
              <ComposioLogo />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">Composio apps</p>
                <p className="text-xs text-muted-foreground">
                  Use Outlook, Notion, HubSpot and more through your Composio account.
                </p>
              </div>
              <ChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform",
                  !composioOpen && "-rotate-90",
                )}
              />
            </button>

            {composioOpen && (
              <div className="flex flex-col gap-3 px-4 pb-4 pt-1">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Your Composio project key lets your bots use the apps you connect there. It stays on this computer; bots never see it.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="password"
                    value={composioInput}
                    onChange={(event) => setComposioInput(event.target.value)}
                    placeholder={composioSaved ? "Key saved on this computer — paste to replace" : "Paste your key"}
                    aria-label="Composio project key"
                    className="h-9 min-w-[200px] flex-1 rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!composioInput.trim()}
                    onClick={handleSaveComposioKey}
                  >
                    Add key
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void openExternalWebUrl("https://app.composio.dev")}
                  >
                    Get a key <ExternalLink className="size-3" />
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* N more from your harness */}
          <div className="flex flex-col">
            <button
              type="button"
              onClick={() => setHarnessToolsOpen((o) => !o)}
              className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-hover/40"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-hairline bg-well text-muted-foreground">
                <Wrench className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">
                  {DEFAULT_HARNESS_TOOLS.length} more from your {harnessName}
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  {DEFAULT_HARNESS_TOOLS.join(", ")}
                </p>
              </div>
              <ChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform",
                  !harnessToolsOpen && "-rotate-90",
                )}
              />
            </button>

            {harnessToolsOpen && (
              <div className="flex flex-col divide-y divide-hairline border-t border-hairline bg-well/30">
                {DEFAULT_HARNESS_TOOLS.map((tool) => {
                  const enabled = !prefs.disabledTools.includes(tool);
                  return (
                    <div key={tool} className="flex items-center justify-between gap-3 px-4 py-2.5 pl-15">
                      <span className="text-xs text-foreground">{tool}</span>
                      <Switch
                        aria-label={tool}
                        checked={enabled}
                        onCheckedChange={(on) =>
                          updateLocal({
                            disabledTools: on
                              ? prefs.disabledTools.filter((t) => t !== tool)
                              : [...prefs.disabledTools, tool],
                          })
                        }
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Connected apps added to this bot */}
          {connectedCatalogItems.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <AppGlyphTile item={item} size="sm" added />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{item.description}</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => openAppsModal({ appId: item.id })}
                >
                  Manage
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => updateApps({ ...appsState, appIds: appsState.appIds.filter((id) => id !== item.id) })}
                >
                  Remove
                </Button>
              </div>
            </div>
          ))}

          {/* + Add a tool */}
          <button
            type="button"
            onClick={() => openAppsModal()}
            className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-hover/50"
            data-testid="bot-add-tool"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-dashed border-hairline-strong text-muted-foreground">
              <Plus className="size-4" />
            </span>
            <span className="text-sm font-medium text-foreground">Add a tool</span>
          </button>
        </div>

        <AddBotAppsModal
          open={appsModalOpen}
          botName={bot.name}
          state={appsState}
          onChange={updateApps}
          onClose={closeAppsModal}
          initialAppId={appsModalAppId}
          initialCustomId={appsModalCustomId}
        />
      </div>
    );
  }

  // -------------------- SUB-PAGE: PERMISSIONS --------------------
  if (subPage === "permissions") {
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-permissions">
        {renderSubPageHeader("Permissions")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Choose how much autonomy {bot.name} has when running commands, editing files, and reaching external services.
        </p>

        {error && (
          <MachineHostError
            error={error}
            onRestarted={() => setError(null)}
            onFailed={setError}
            className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs"
          />
        )}

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          {ACCESS_CHOICES.map((tier) => {
            const selected = bot.access === tier.value;
            return (
              <button
                key={tier.value}
                type="button"
                disabled={busy === "access"}
                onClick={() => void runMutation("access", () => updateBot(bot.id, { access: tier.value }))}
                className={cn(
                  "flex w-full items-start justify-between gap-3 px-4 py-3.5 text-left transition-colors",
                  selected ? "bg-veil-strong/60" : "hover:bg-surface-hover/50",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span>{tier.label}</span>
                    {tier.value === "full" && (
                      <span className="rounded border border-hairline bg-well px-1.5 py-px text-2xs font-normal text-muted-foreground">
                        Default
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{tier.note}</span>
                </span>
                <span className="mt-0.5 grid size-5 shrink-0 place-items-center">
                  {selected && <Check className="size-4 text-accent" />}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: COMPUTER --------------------
  if (subPage === "computer") {
    const folderLabel = `~/.raccoon/bots/${bot.slug}`;
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-computer">
        {renderSubPageHeader("Computer")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Where {bot.name} runs its conversations, memory files, and scheduled automations.
        </p>

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-3">
              <Monitor className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{computerDisplay}</p>
                <p className="text-xs text-muted-foreground">Active host for this bot</p>
              </div>
            </div>
            {onManageHosts && (
              <Button variant="outline" size="xs" onClick={onManageHosts}>
                Manage hosts
              </Button>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-3">
              <Folder className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">Home folder</p>
                <p className="truncate font-mono text-xs text-muted-foreground">{folderLabel}</p>
              </div>
            </div>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                void copyText(folderLabel).catch(() => {});
                setCopiedFolder(true);
                window.setTimeout(() => setCopiedFolder(false), 1600);
              }}
            >
              {copiedFolder ? "Copied" : "Copy path"}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: LOOK AROUND --------------------
  if (subPage === "lookAround") {
    const lookAroundDuty = botDuties.find((d) => d.name.toLowerCase().includes("look around")) ?? null;
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-look-around">
        {renderSubPageHeader("Look around")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {bot.name} periodically checks its projects, open items, and connected channels so nothing slips through.
        </p>

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          <SwitchRow
            icon={<Eye className="size-4" />}
            label="Look around"
            subtitle="Wake on a regular cadence when the bot is active."
            checked={prefs.lookAround}
            onCheckedChange={(on) => updateLocal({ lookAround: on })}
          />
          {prefs.lookAround && (
            <>
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm font-medium text-foreground">Cadence</span>
                <div className="relative">
                  <select
                    aria-label="Look around cadence"
                    value={prefs.lookAroundEvery}
                    onChange={(event) => updateLocal({ lookAroundEvery: event.target.value })}
                    className="h-8 appearance-none rounded-lg border border-hairline-strong bg-well pl-3 pr-8 text-xs text-foreground outline-none focus:border-ring/60"
                  >
                    {LOOK_AROUND_INTERVALS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                </div>
              </div>
              <div className="flex flex-col gap-2 px-4 py-3.5">
                <label className="text-xs font-medium text-foreground">What to watch (optional)</label>
                <input
                  type="text"
                  value={prefs.lookAroundFocus}
                  onChange={(event) => updateLocal({ lookAroundFocus: event.target.value })}
                  placeholder="e.g. Failing CI checks, unassigned Linear bugs, open PR reviews…"
                  className="h-9 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                />
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Run now</p>
                  <p className="text-xs text-muted-foreground">
                    {dutyRunNotice ?? (lookAroundDuty ? `Runs "${lookAroundDuty.name}" immediately.` : "Starts an on-demand check.")}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!bot.paused || !lookAroundDuty || busy === "look-now"}
                  onClick={() => {
                    if (!lookAroundDuty) return;
                    setDutyRunNotice(null);
                    void runMutation("look-now", async () => {
                      await dutiesApi.run(bot.id, lookAroundDuty.id);
                      setDutyRunNotice("Look around started.");
                    });
                  }}
                >
                  {busy === "look-now" ? <ProcessingMark size={14} tone="current" decorative /> : null} Look now
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: MEMORY UPKEEP --------------------
  if (subPage === "memoryUpkeep") {
    const tidyDuty = botDuties.find((d) => d.name.toLowerCase().includes("tidy") || d.name.toLowerCase().includes("memory")) ?? null;
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-memory-upkeep">
        {renderSubPageHeader("Memory upkeep")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Merge duplicates, flag changes, organize topics and move old notes to memory/archive.md. Only memory files change.
        </p>

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          <SwitchRow
            icon={<Moon className="size-4" />}
            label="Memory upkeep"
            subtitle="Keep MEMORY.md tidy and within its line budget."
            checked={!bot.memoryOff}
            disabled={busy === "memory"}
            onCheckedChange={(on) =>
              void runMutation("memory", () => updateBot(bot.id, { memoryOff: !on }))
            }
          />
          {!bot.memoryOff && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Schedule</p>
                  <p className="text-xs text-muted-foreground">Uses this computer&apos;s clock.</p>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative">
                    <select
                      aria-label="Memory upkeep repeat"
                      value={prefs.memoryUpkeepEvery}
                      onChange={(event) =>
                        updateLocal({ memoryUpkeepEvery: event.target.value as "daily" | "weekly" })
                      }
                      className="h-8 appearance-none rounded-lg border border-hairline-strong bg-well pl-3 pr-8 text-xs text-foreground outline-none focus:border-ring/60"
                    >
                      <option value="daily">Every day</option>
                      <option value="weekly">Every week</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  </div>
                  <span className="text-xs text-muted-foreground">after</span>
                  <div className="relative">
                    <select
                      aria-label="Memory upkeep time"
                      value={prefs.memoryUpkeepAt}
                      onChange={(event) => updateLocal({ memoryUpkeepAt: event.target.value })}
                      className="h-8 appearance-none rounded-lg border border-hairline-strong bg-well pl-3 pr-8 text-xs text-foreground outline-none focus:border-ring/60"
                    >
                      {MEMORY_UPKEEP_TIMES.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Last tidied</p>
                  <p className="text-xs text-muted-foreground">
                    {dutyRunNotice ?? "Runs automatically after new chats."}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!bot.paused || !tidyDuty || busy === "tidy-now"}
                  onClick={() => {
                    if (!tidyDuty) return;
                    setDutyRunNotice(null);
                    void runMutation("tidy-now", async () => {
                      await dutiesApi.run(bot.id, tidyDuty.id);
                      setDutyRunNotice("Memory upkeep started.");
                    });
                  }}
                >
                  {busy === "tidy-now" ? <ProcessingMark size={14} tone="current" decorative /> : null} Tidy now
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: WHO CAN ASK --------------------
  if (subPage === "whoCanAsk") {
    const askers = bot.whoCanAsk ?? [];
    const addAsker = async () => {
      const trimmed = newAskerInput.trim();
      if (!trimmed) return;
      const isEmail = trimmed.includes("@") && !trimmed.startsWith("@");
      const isGithub = trimmed.startsWith("@");
      const cleanHandle = isGithub ? trimmed.slice(1) : trimmed;
      const id = cleanHandle.toLowerCase().replace(/[^a-z0-9._@-]+/g, "-");
      if (askers.some((entry) => entry.id === id)) {
        setNewAskerInput("");
        return;
      }
      const nextEntry: BotAsker = {
        kind: "person",
        id,
        name: cleanHandle,
        may: "ask",
        ...(isEmail ? { email: trimmed } : {}),
        ...(isGithub ? { github: cleanHandle } : {}),
      };
      setNewAskerInput("");
      await runMutation("whoCanAsk", () => updateBot(bot.id, { whoCanAsk: [...askers, nextEntry] }));
    };
    const askerDisplay = (entry: BotAsker) => {
      if (entry.kind === "bot") {
        return botStore.bots.find((b) => b.id === entry.id)?.name ?? entry.name ?? entry.id;
      }
      return entry.name || entry.email || (entry.github ? `@${entry.github}` : entry.id);
    };
    const askerSubtitle = (entry: BotAsker) => {
      const parts = [
        entry.email,
        entry.github ? `@${entry.github}` : null,
        entry.may === "askApprove" ? "Can ask & approve" : entry.may === "handOff" ? "Can hand off" : "Can ask",
      ].filter(Boolean);
      return parts.join(" · ");
    };
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-whoCanAsk">
        {renderSubPageHeader("Who can ask")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Control who can reach {bot.name} from Slack, GitHub, Linear, or Telegram. You can always message your own bot.
        </p>

        {error && (
          <MachineHostError
            error={error}
            onRestarted={() => setError(null)}
            onFailed={setError}
            className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs"
          />
        )}

        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void addAsker();
          }}
        >
          <input
            type="text"
            value={newAskerInput}
            onChange={(event) => setNewAskerInput(event.target.value)}
            placeholder="Add email, @github handle, or teammate name…"
            className="h-9 flex-1 rounded-xl border border-hairline-strong bg-well px-3.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
          />
          <Button
            type="submit"
            size="sm"
            disabled={!newAskerInput.trim() || busy === "whoCanAsk"}
            className="bg-foreground text-background hover:bg-foreground/90"
          >
            {busy === "whoCanAsk" ? <ProcessingMark size={14} tone="current" decorative /> : <Plus />} Add
          </Button>
        </form>

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">You (Owner)</p>
              <p className="text-xs text-muted-foreground">Always allowed</p>
            </div>
            <span className="rounded-full bg-veil px-2.5 py-0.5 text-2xs font-medium text-muted-foreground">
              Owner
            </span>
          </div>
          {askers.map((person) => {
            const label = askerDisplay(person);
            return (
              <div key={`${person.kind}:${person.id}`} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{label}</p>
                  <p className="truncate text-xs text-muted-foreground">{askerSubtitle(person)}</p>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${label}`}
                  disabled={busy === "whoCanAsk"}
                  onClick={() =>
                    void runMutation("whoCanAsk", () =>
                      updateBot(bot.id, { whoCanAsk: askers.filter((entry) => entry.id !== person.id) }),
                    )
                  }
                  className="rounded p-1 text-faint hover:bg-surface-hover hover:text-destructive"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline bg-card/40 px-4 py-3">
          <p className="text-xs text-muted-foreground">
            Want teammates to reach {bot.name} in Slack, GitHub, or Linear?
          </p>
          <Button variant="outline" size="xs" onClick={() => setSubPage("connectors")}>
            Connectors
          </Button>
        </div>
      </div>
    );
  }

  // -------------------- SUB-PAGE: ORGANIZATIONS (WORKS IN) --------------------
  if (subPage === "organizations") {
    const orgs = knownOrgs ?? [];
    const places = bot.worksIn ?? ["personal"];
    const isOn = (place: string) => places.includes(place);
    const isLast = (place: string) => isOn(place) && places.length === 1;
    const togglePlace = (place: string, next: boolean) => {
      saveWorksIn(next ? [...places, place] : places.filter((value) => value !== place));
    };
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-organizations">
        {renderSubPageHeader("Organizations")}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {bot.name} is yours and goes where you work. Its role and skills go everywhere. What it learns inside an organization stays there.
        </p>

        {error && (
          <MachineHostError
            error={error}
            onRestarted={() => setError(null)}
            onFailed={setError}
            className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs"
          />
        )}

        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55" data-testid="bot-works-in">
          <div className="flex items-center justify-between gap-3 px-4 py-3" data-testid="bot-works-in-personal">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <UserRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <span>Personal</span>
                  <span className={cn("inline-flex items-center gap-1 text-2xs font-normal", isOn("personal") ? "text-add" : "text-faint")}>
                    <span aria-hidden className={cn("size-1.5 rounded-full", isOn("personal") ? "bg-add" : "bg-muted-foreground/40")} />
                    {isOn("personal") ? "On" : "Off"}
                  </span>
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">No organization · your own logins and {thisComputer}</p>
              </div>
            </div>
            <Switch
              aria-label="Works for you personally"
              checked={isOn("personal")}
              disabled={busy === "worksIn" || isLast("personal")}
              onCheckedChange={(next) => togglePlace("personal", next)}
              data-testid="bot-works-in-switch-personal"
            />
          </div>

          {orgs.map((org) => {
            const active = isOn(org.id);
            return (
              <div key={org.id} className="flex items-center justify-between gap-3 px-4 py-3" data-testid="bot-works-in-org">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <Building2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                      <span className="truncate" title={organizationName(org)}>{organizationName(org)}</span>
                      <span className={cn("inline-flex shrink-0 items-center gap-1 text-2xs font-normal", active ? "text-add" : "text-faint")}>
                        <span aria-hidden className={cn("size-1.5 rounded-full", active ? "bg-add" : "bg-muted-foreground/40")} />
                        {active ? "On" : "Off"}
                      </span>
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {active
                        ? `Its agent logins and connections · cloud time billed to ${organizationName(org)}`
                        : `You are a member. Turn on to let ${bot.name} take work there`}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={`Works in ${organizationName(org)}`}
                  checked={active}
                  disabled={busy === "worksIn" || isLast(org.id)}
                  onCheckedChange={(next) => togglePlace(org.id, next)}
                  data-testid={`bot-works-in-switch-${org.id}`}
                />
              </div>
            );
          })}

          {unknownOrgs.map((place) => (
            <div key={place} className="flex items-center justify-between gap-3 px-4 py-3" data-testid="bot-works-in-unknown">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <Building2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span className="truncate" title={place}>{place}</span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-normal text-add">
                      <span aria-hidden className="size-1.5 rounded-full bg-add" />
                      On
                    </span>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {knownOrgs
                      ? "An organization you are not in now, or one this version does not know"
                      : "Sign in to TerminalX to see your organizations and change this"}
                  </p>
                </div>
              </div>
              <Switch
                aria-label={`Works in ${place}`}
                checked={isOn(place)}
                disabled={busy === "worksIn" || isLast(place) || !knownOrgs}
                onCheckedChange={(next) => togglePlace(place, next)}
                data-testid={`bot-works-in-switch-${place}`}
              />
            </div>
          ))}
        </div>

        <p className="text-2xs leading-relaxed text-faint">
          A bot always works somewhere — the last switch stays locked on. Turning an organization off keeps its people in Who can ask as inactive until you turn it back on.
        </p>
      </div>
    );
  }

  // -------------------- SUB-PAGE: CONNECTORS --------------------
  if (subPage === "connectors") {
    const title = "Connectors";
    const featuredApps = FEATURED_CONNECTOR_IDS.map((id) => BOT_APPS_CATALOG.find((item) => item.id === id)!).filter(Boolean);
    const activityRows = visibleActivityRows;
    const allowingAny = busy?.startsWith("allow:") ?? false;

    const healthBadgeFor = (appId: string): { label: string; tone: "ok" | "error" | "muted"; detail?: string; chatService?: ChatAppService } | null => {
      if (appId === "github") {
        if (ghStatus === "connected") return { label: "Connected", tone: "ok" };
        if (ghStatus === "not-connected") return { label: "Not connected", tone: "muted" };
        return null;
      }
      if (appId === "linear") {
        if (linearStatus.state === "connected") {
          return { label: "Connected", tone: "ok", detail: linearStatus.viewer ? `As ${linearStatus.viewer} · replies signed as ${bot.name}` : undefined };
        }
        if (linearStatus.state === "not-connected") return { label: "Not connected", tone: "muted" };
        return null;
      }
      if (appId === "slack" || appId === "telegram") {
        const svc = chatApps?.services.find((entry) => entry.service === appId);
        if (!svc) return null;
        const row = chatAppRow(bot, appId, svc);
        if (!svc.connected) return { label: row.state, tone: "muted", detail: row.detail, chatService: appId };
        if (svc.state === "failing") return { label: row.state, tone: "error", detail: row.detail, chatService: appId };
        return { label: row.state, tone: row.on ? "ok" : "muted", detail: row.detail, chatService: appId };
      }
      return null;
    };

    const hasAnyConnectors = connectedCatalogItems.length > 0 || appsState.custom.length > 0 || standaloneChatServices.length > 0;

    return (
      <div className="flex flex-col gap-6 pb-10" data-testid="bot-subpage-connectors">
        {renderSubPageHeader(title)}

        {error && (
          <MachineHostError
            error={error}
            onRestarted={() => setError(null)}
            onFailed={setError}
            className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs"
          />
        )}

        {!hasAnyConnectors ? (
          <div className="flex flex-col items-center justify-center gap-4 py-12 text-center">
            <div className="flex flex-wrap items-center justify-center gap-2">
              {featuredApps.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  title={`Connect ${item.name}`}
                  onClick={() => openAppsModal({ appId: item.id })}
                  className="rounded-xl transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <AppGlyphTile item={item} size="md" />
                </button>
              ))}
            </div>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
              Let people reach {bot.name} in Slack, GitHub and Linear, and let it work in your Google and other apps.
            </p>
            <button
              type="button"
              onClick={() => openAppsModal()}
              className="mt-1 inline-flex h-10 items-center gap-2 rounded-xl bg-foreground px-4 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
              data-testid="bot-add-connector"
            >
              <Plus className="size-4" /> Add a connector
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
              {connectedCatalogItems.map((item) => {
                const health = healthBadgeFor(item.id);
                const failing = health?.tone === "error";
                return (
                  <div key={item.id} className={cn("flex items-center justify-between gap-3 px-4 py-3", failing && "bg-destructive/5")} data-testid={`bot-connector-row-${item.id}`}>
                    <div className="flex min-w-0 items-center gap-3">
                      <AppGlyphTile item={item} size="sm" added />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                          {health && (
                            <span
                              className={cn(
                                "inline-flex shrink-0 items-center gap-1 text-2xs",
                                health.tone === "ok" ? "text-add" : health.tone === "error" ? "text-destructive" : "text-faint",
                              )}
                              data-testid={`bot-connector-health-${item.id}`}
                            >
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 rounded-full",
                                  health.tone === "ok" ? "bg-add" : health.tone === "error" ? "bg-destructive" : "bg-muted-foreground/40",
                                )}
                              />
                              {health.label}
                            </span>
                          )}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">{health?.detail ?? item.description}</p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {failing && health?.chatService ? (
                        <Button variant="destructive" size="xs" aria-label={`Reconnect ${item.name}`} onClick={() => setChatAppDialog(health.chatService!)}>
                          Reconnect
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="xs"
                          aria-label={`Manage ${item.name}`}
                          onClick={() => (health?.chatService ? setChatAppDialog(health.chatService) : openAppsModal({ appId: item.id }))}
                        >
                          Manage
                        </Button>
                      )}
                      {!health?.chatService && (
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={`Remove ${item.name}`}
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => updateApps({ ...appsState, appIds: appsState.appIds.filter((id) => id !== item.id) })}
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}

              {standaloneChatServices.map((svc) => {
                const knownService = svc.service === "slack" || svc.service === "telegram" ? (svc.service as ChatAppService) : null;
                const row = knownService
                  ? chatAppRow(bot, knownService, svc)
                  : { state: svc.state === "failing" ? "Can't reach it" : "Connected", on: svc.state !== "failing", detail: svc.why || svc.account?.name || "" };
                const failing = svc.state === "failing";
                const catalog = BOT_APPS_CATALOG.find((item) => item.id === svc.service);
                const serviceLabel = catalog?.name ?? svc.service;
                return (
                  <div key={`chatapp:${svc.service}`} className={cn("flex items-center justify-between gap-3 px-4 py-3", failing && "bg-destructive/5")} data-testid={`bot-connector-row-${svc.service}`}>
                    <div className="flex min-w-0 items-center gap-3">
                      {catalog ? <AppGlyphTile item={catalog} size="sm" added /> : <BotAppLogo id={svc.service} name={serviceLabel} size="sm" added />}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="truncate text-sm font-medium text-foreground">{serviceLabel}</p>
                          <span
                            className={cn("inline-flex shrink-0 items-center gap-1 text-2xs", failing ? "text-destructive" : row.on ? "text-add" : "text-faint")}
                            data-testid={`bot-connector-health-${svc.service}`}
                          >
                            <span aria-hidden className={cn("size-1.5 rounded-full", failing ? "bg-destructive" : row.on ? "bg-add" : "bg-muted-foreground/40")} />
                            {row.state}
                          </span>
                        </div>
                        <p className="truncate text-xs text-muted-foreground">{row.detail}</p>
                      </div>
                    </div>
                    {knownService && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button variant={failing ? "destructive" : "outline"} size="xs" aria-label={`${failing ? "Reconnect" : "Manage"} ${serviceLabel}`} onClick={() => setChatAppDialog(knownService)}>
                          {failing ? "Reconnect" : "Manage"}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}

              {appsState.custom.map((server) => (
                <div key={server.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <BotAppLogo id="custom" name={server.name} size="sm" added />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{server.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{server.url}</p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => openAppsModal({ customId: server.id })}
                    >
                      Manage
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => updateApps({ ...appsState, custom: appsState.custom.filter((c) => c.id !== server.id) })}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            <div>
              <button
                type="button"
                onClick={() => openAppsModal()}
                className="inline-flex h-9 items-center gap-2 rounded-xl bg-foreground px-3.5 text-xs font-medium text-background transition-colors hover:bg-foreground/90"
                data-testid="bot-add-connector"
              >
                <Plus className="size-3.5" /> Add a connector
              </button>
            </div>
          </div>
        )}

        {activityRows.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="bot-connector-activity">
            <h3 className="px-0.5 text-xs font-medium text-muted-foreground">Recent activity</h3>
            <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
              {activityRows.map(({ mention, post }) => {
                const thread = (mention ?? post)!.thread;
                const label = connectorThreadLabel(thread);
                if (post) {
                  const postUrl = post.url || thread.url;
                  return (
                    <div key={`post:${post.at}:${post.url}`} className="flex items-center justify-between gap-3 px-4 py-2.5" data-testid="bot-connector-post">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-add" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-foreground" title={label}>
                            {label} · {CONNECTOR_POST_KIND[post.kind] ?? post.kind}
                          </p>
                          <p className="truncate text-2xs text-faint">On your behalf · {relativeTime(post.at)}</p>
                        </div>
                      </div>
                      {postUrl && (
                        <Button variant="ghost" size="xs" aria-label={`Open ${label}`} onClick={() => void openExternalWebUrl(postUrl)}>
                          Open
                        </Button>
                      )}
                    </div>
                  );
                }
                const m = mention!;
                const blocked = m.state === "notAccepted";
                const failed = m.state === "failed";
                const canAllowDirectly = oneClickAllowPayload(m, bot.whoCanAsk ?? []) !== null;
                const alreadyAllowed = isMentionAskerListed(m, bot.whoCanAsk ?? []);
                const dotTone = blocked ? "bg-warning" : failed ? "bg-destructive" : m.state === "delivered" ? "bg-add" : "bg-muted-foreground/40";
                return (
                  <div key={`mention:${m.id}`} className={cn("flex items-center justify-between gap-3 px-4 py-2.5", blocked && "bg-warning/5")} data-testid="bot-connector-mention">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotTone)} />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground" title={label}>
                          {label} · {CONNECTOR_MENTION_STATE[m.state] ?? m.state}
                        </p>
                        <p className="truncate text-2xs text-muted-foreground">
                          {blocked || failed ? `${m.by} · ${m.why}` : `${m.by} mentioned ${botChannels?.handle ?? `@${bot.slug}`}`} · {relativeTime(m.at)}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {blocked && canAllowDirectly && (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={allowingAny}
                          aria-label={`Allow ${m.by}`}
                          onClick={() => allowMentionAsker(m)}
                          data-testid="bot-connector-allow"
                        >
                          Allow
                        </Button>
                      )}
                      {blocked && !canAllowDirectly && !alreadyAllowed && (
                        <Button
                          variant="outline"
                          size="xs"
                          aria-label={`Open Who can ask for ${m.by}`}
                          onClick={() => setSubPage("whoCanAsk")}
                          data-testid="bot-connector-who-can-ask"
                        >
                          Who can ask
                        </Button>
                      )}
                      {thread.url && (
                        <Button variant="ghost" size="xs" aria-label={`Open ${label}`} onClick={() => void openExternalWebUrl(thread.url)}>
                          Open
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <AddBotAppsModal
          open={appsModalOpen}
          botName={bot.name}
          state={appsState}
          onChange={updateApps}
          onClose={closeAppsModal}
          initialAppId={appsModalAppId}
          initialCustomId={appsModalCustomId}
        />
        {chatAppDialog && <ChatAppDialog bot={bot} service={chatAppDialog} onClose={() => setChatAppDialog(null)} />}
      </div>
    );
  }

  // -------------------- SUB-PAGE: SOUL --------------------
  if (subPage === "soul") {
    const dirty = memoryView !== null && soulText !== memoryView.role.text;
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-soul">
        {renderSubPageHeader("Soul")}
        <p className="text-xs text-muted-foreground">
          Standing instructions that shape how {bot.name} thinks, communicates, and handles work.
        </p>

        {memoryError && <p role="alert" className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{memoryError}</p>}
        {error && <p role="alert" className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</p>}

        {memoryLoading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <ProcessingMark size={14} tone="current" decorative /> Loading standing instructions…
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <textarea
              value={soulText}
              onChange={(event) => setSoulText(event.target.value)}
              rows={14}
              spellCheck={false}
              aria-label="Bot soul instructions"
              className="min-h-[280px] w-full resize-y rounded-xl border border-hairline-strong bg-card/65 px-4 py-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-ring/60"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                {soulSavedNote ? "Saved." : dirty ? "Unsaved changes" : "Up to date"}
              </span>
              <div className="flex items-center gap-2">
                {dirty && memoryView && (
                  <Button variant="ghost" size="sm" onClick={() => setSoulText(memoryView.role.text)}>
                    Reset
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={!dirty || busy === "soul"}
                  className="bg-foreground text-background hover:bg-foreground/90"
                  onClick={() => void handleSaveSoul()}
                >
                  {busy === "soul" ? <ProcessingMark size={14} tone="current" decorative /> : null} Save
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // -------------------- SUB-PAGE: MEMORY --------------------
  if (subPage === "memory") {
    const botPlace = memoryView?.memory.places.find((place) => place.key === "bot") ?? memoryView?.memory.places[0] ?? null;
    const botLines = botPlace?.lines ?? [];
    const placeKey = botPlace?.key ?? "bot";
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-memory">
        {renderSubPageHeader("Memory")}
        <p className="text-xs text-muted-foreground">
          Notes {bot.name} remembers across conversations and scheduled duties.
        </p>

        {memoryError && <p role="alert" className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{memoryError}</p>}
        {error && <p role="alert" className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</p>}

        <div className="flex items-center gap-2">
          <input
            value={newMemoryLine}
            onChange={(event) => setNewMemoryLine(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleAddMemory();
              }
            }}
            placeholder={`Teach ${bot.name} something to remember…`}
            className="h-9 flex-1 rounded-xl border border-hairline-strong bg-well px-3.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
          />
          <Button
            size="sm"
            disabled={!newMemoryLine.trim() || busy === "memory-add"}
            className="bg-foreground text-background hover:bg-foreground/90"
            onClick={() => void handleAddMemory()}
          >
            {busy === "memory-add" ? <ProcessingMark size={14} tone="current" decorative /> : <Plus />} Add note
          </Button>
        </div>

        {memoryLoading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <ProcessingMark size={14} tone="current" decorative /> Loading memory…
          </p>
        ) : botLines.length === 0 ? (
          <div className="rounded-xl border border-hairline bg-card/55 px-4 py-6 text-center text-xs text-muted-foreground">
            No saved memory notes yet.
          </div>
        ) : (
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
            {botLines.map((line, idx) => (
              <div key={`${idx}:${line}`} className="flex items-start justify-between gap-3 px-4 py-3">
                <span className="min-w-0 flex-1 text-xs leading-relaxed text-foreground">{line}</span>
                <button
                  type="button"
                  aria-label="Forget note"
                  onClick={() => void handleForgetMemory(placeKey, line, idx)}
                  className="shrink-0 rounded p-1 text-faint hover:bg-surface-hover hover:text-destructive"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // -------------------- SUB-PAGE: SKILLS --------------------
  if (subPage === "skills") {
    const addSkill = () => {
      const trimmed = newSkillInput.trim();
      if (!trimmed) return;
      updateLocal({ customSkills: [...new Set([...prefs.customSkills, trimmed])] });
      setNewSkillInput("");
    };
    return (
      <div className="flex flex-col gap-5 pb-10" data-testid="bot-subpage-skills">
        {renderSubPageHeader("Skills")}
        <p className="text-xs text-muted-foreground">
          Reusable skill workflows available to {bot.name}.
        </p>

        <div className="flex items-center gap-2">
          <input
            value={newSkillInput}
            onChange={(event) => setNewSkillInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addSkill();
              }
            }}
            placeholder="Add a skill name (e.g. code-review)"
            className="h-9 flex-1 rounded-xl border border-hairline-strong bg-well px-3.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
          />
          <Button
            size="sm"
            disabled={!newSkillInput.trim()}
            className="bg-foreground text-background hover:bg-foreground/90"
            onClick={addSkill}
          >
            <Plus /> Add skill
          </Button>
        </div>

        {allSkills.length === 0 ? (
          <div className="rounded-xl border border-hairline bg-card/55 px-4 py-6 text-center text-xs text-muted-foreground">
            No skills assigned yet.
          </div>
        ) : (
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
            {allSkills.map((skill) => {
              const removable = prefs.customSkills.includes(skill);
              return (
                <div key={skill} className="flex items-center justify-between gap-3 px-4 py-3">
                  <span className="inline-flex items-center gap-2.5 text-sm font-medium text-foreground">
                    <BookOpen className="size-4 text-muted-foreground" />
                    <span>{skill}</span>
                  </span>
                  {removable ? (
                    <button
                      type="button"
                      onClick={() => updateLocal({ customSkills: prefs.customSkills.filter((s) => s !== skill) })}
                      className="text-xs text-muted-foreground hover:text-destructive"
                    >
                      Remove
                    </button>
                  ) : (
                    <span className="text-2xs text-faint">From role</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // -------------------- MAIN BOT DETAIL SETTINGS --------------------
  return (
    <div className="flex flex-col gap-5 pb-10" data-testid="bot-detail-settings">
      {/* Breadcrumb + Back heading */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={onBack}
            className="hover:text-foreground"
            data-testid="bot-detail-breadcrumb-back"
          >
            {bot.name}
          </button>
          <span aria-hidden className="text-faint">/</span>
          <span className="font-medium text-foreground">Settings</span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to Bots"
            className="grid size-8 shrink-0 place-items-center rounded-full border border-hairline bg-card/80 text-muted-foreground transition-colors hover:border-hairline-strong hover:bg-card hover:text-foreground"
            data-testid="bot-detail-back"
          >
            <ArrowLeft className="size-4" />
          </button>
          <h2 className="truncate text-xl font-semibold tracking-tight text-foreground">{bot.name}</h2>
        </div>
      </div>

      {error && (
        <MachineHostError
          error={error}
          onRestarted={() => setError(null)}
          onFailed={setError}
          className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs"
        />
      )}

      {/* Bot identity card */}
      <div className="flex flex-col rounded-xl border border-hairline bg-card/65">
        <div className="flex items-center gap-3.5 px-4 py-3">
          <button
            type="button"
            onClick={() => setExpanded((cur) => (cur === "avatar" ? null : "avatar"))}
            title="Change avatar"
            className="shrink-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <BotMascotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="md" paused={!!bot.paused} />
          </button>
          <div className="min-w-0 flex-1">
            {editingName ? (
              <input
                type="text"
                autoFocus
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setNameDraft(bot.name);
                    setEditingName(false);
                  }
                }}
                aria-label="Bot name"
                className="h-7 w-full max-w-[240px] rounded-md border border-hairline-strong bg-well px-2 text-sm font-semibold text-foreground outline-none focus:border-ring/60"
                data-testid="bot-rename-input"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setNameDraft(bot.name);
                  setEditingName(true);
                }}
                title="Click to rename"
                className="block max-w-full truncate rounded px-0.5 text-left text-sm font-semibold text-foreground transition-colors hover:bg-veil"
                data-testid="bot-rename-trigger"
              >
                {bot.name}
              </button>
            )}
            <p className="truncate text-xs text-muted-foreground">@{bot.slug}</p>
          </div>
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => onOpenChat(bot.id)}
          >
            <MessageSquare /> Open chat
          </Button>
          <button
            type="button"
            onClick={handleCopyShare}
            aria-label="Share bot"
            title={copiedShare ? "Copied @slug" : "Copy bot handle"}
            className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
          >
            {copiedShare ? <Check className="size-4 text-add" /> : <Share2 className="size-4" />}
          </button>
        </div>

        {expanded === "avatar" && (
          <div className="border-t border-hairline px-4 py-3">
            <p className="mb-2 text-2xs font-medium uppercase tracking-[.06em] text-faint">Choose avatar</p>
            <div className="flex flex-wrap gap-2">
              {BOT_AVATARS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setBotAvatarId(bot.id, item.id);
                    setExpanded(null);
                  }}
                  title={item.label}
                  className={cn(
                    "rounded-xl p-1 transition-all",
                    item.id === avatarId ? "bg-selected ring-2 ring-accent/70" : "hover:bg-surface-hover",
                  )}
                >
                  <BotMascotAvatar avatarId={item.id} size="sm" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Agent section */}
      <SectionGroup title="Agent">
        <ActionRow
          icon={<BotIcon className="size-4" />}
          label="Agent"
          value={agentDisplay}
          onClick={() => setSubPage("agent")}
        />

        <ActionRow
          icon={<Shield className="size-4" />}
          label="Permissions"
          value={
            <span className="inline-flex items-center gap-1.5">
              {bot.access === "full" && (
                <span className="rounded border border-hairline bg-well px-1.5 py-px text-2xs text-muted-foreground">
                  Default
                </span>
              )}
              <span>{accessLabel(bot.access)}</span>
            </span>
          }
          onClick={() => setSubPage("permissions")}
        />

        <ActionRow
          icon={<Monitor className="size-4" />}
          label="Computer"
          value={computerDisplay}
          onClick={() => setSubPage("computer")}
        />

        <SwitchRow
          icon={<Activity className="size-4" />}
          label="Active"
          checked={!bot.paused}
          disabled={busy === "active"}
          onCheckedChange={(on) =>
            void runMutation("active", () => (on ? resumeBot(bot.id) : pauseBot(bot.id, "app")))
          }
        />
      </SectionGroup>

      {/* Project section */}
      <SectionGroup title="Project">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="mt-0.5 shrink-0 text-muted-foreground">
              <Folder className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">Bound project</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Optional. Leave unset to keep this bot as a standalone folder bot.
              </p>
            </div>
          </div>
          <div className="relative shrink-0">
            <select
              aria-label="Bound project"
              value={prefs.boundProject}
              onChange={(event) => updateLocal({ boundProject: event.target.value })}
              className="h-8 appearance-none rounded-lg border border-hairline-strong bg-well pl-3 pr-8 text-xs text-foreground outline-none focus:border-ring/60"
            >
              <option value="">None (standalone)</option>
              {sessions.projects.map((project) => (
                <option key={project.path} value={project.path}>
                  {project.name}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          </div>
        </div>
      </SectionGroup>

      {/* Schedule section */}
      <SectionGroup title="Schedule">
        <SwitchRow
          icon={<Eye className="size-4" />}
          label="Look around"
          meta={prefs.lookAround ? prefs.lookAroundEvery : "Off"}
          checked={prefs.lookAround}
          onClick={() => setSubPage("lookAround")}
          onCheckedChange={(on) => updateLocal({ lookAround: on })}
        />
        <SwitchRow
          icon={<Moon className="size-4" />}
          label="Memory upkeep"
          meta={bot.memoryOff ? "Off" : prefs.memoryUpkeepEvery === "weekly" ? "Every week" : "Every day"}
          checked={!bot.memoryOff}
          disabled={busy === "memory"}
          onClick={() => setSubPage("memoryUpkeep")}
          onCheckedChange={(on) =>
            void runMutation("memory", () => updateBot(bot.id, { memoryOff: !on }))
          }
        />
      </SectionGroup>

      {/* Items section */}
      <SectionGroup title="Items">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <span className="inline-flex items-center gap-3 text-sm font-medium text-foreground">
            <Clock className="size-4 text-muted-foreground" />
            <span>Stale after</span>
          </span>
          <div className="relative shrink-0">
            <select
              aria-label="Stale after"
              value={prefs.staleAfter}
              onChange={(event) => updateLocal({ staleAfter: event.target.value })}
              className="h-8 appearance-none rounded-lg border border-hairline-strong bg-well pl-3 pr-8 text-xs text-foreground outline-none focus:border-ring/60"
            >
              {STALE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          </div>
        </div>
      </SectionGroup>

      {/* Soul and memory */}
      <SectionGroup title="Soul and memory">
        <ActionRow
          icon={<SmileyHappy className="size-4" />}
          label="Soul"
          onClick={() => setSubPage("soul")}
        />
        <ActionRow
          icon={<Brain className="size-4" />}
          label="Memory"
          value={bot.memoryOff ? "Off" : "1 file"}
          onClick={() => setSubPage("memory")}
        />
      </SectionGroup>

      {/* Access */}
      <SectionGroup title="Access">
        {showOrganizations && (
          <ActionRow
            icon={<Building2 className="size-4" />}
            label="Organizations"
            value={organizationsSummary}
            onClick={() => setSubPage("organizations")}
            testId="bot-detail-organizations"
          />
        )}
        <ActionRow
          icon={<Plug className="size-4" />}
          label="Connectors"
          value={
            connectorIssuesCount > 0 ? (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className={cn("size-1.5 rounded-full", failingChatServicesCount > 0 || failedMentionsCount > 0 ? "bg-destructive" : "bg-warning")} />
                <span>
                  {totalConnectedApps > 0 ? `${totalConnectedApps} connected · ` : ""}
                  {connectorIssuesCount} {connectorIssuesCount === 1 ? "issue" : "issues"}
                </span>
              </span>
            ) : totalConnectedApps > 0 ? (
              `${totalConnectedApps} connected`
            ) : (
              "None"
            )
          }
          onClick={() => setSubPage("connectors")}
          testId="bot-detail-connectors"
        />
        <ActionRow
          icon={<Users className="size-4" />}
          label="Who can ask"
          value={whoCanAskLabel}
          onClick={() => setSubPage("whoCanAsk")}
        />
        <ActionRow
          icon={<Wrench className="size-4" />}
          label="Tools"
          value={String(Math.max(totalToolsCount, botDuties.length > 0 ? totalToolsCount : totalToolsCount))}
          onClick={() => setSubPage("tools")}
        />
        <ActionRow
          icon={<BookOpen className="size-4" />}
          label="Skills"
          value={allSkills.length > 0 ? String(allSkills.length) : "None"}
          onClick={() => setSubPage("skills")}
        />
      </SectionGroup>

      {/* Standalone Sharing row */}
      <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
        <ActionRow
          icon={<Share2 className="size-4" />}
          label="Sharing"
          value={copiedShare ? "Copied" : undefined}
          onClick={handleCopyShare}
        />
      </div>

      {/* Notifications */}
      <SectionGroup title="Notifications">
        <SwitchRow
          label="Mute notifications"
          subtitle="Stop sending system notifications. Unread indicators still appear."
          checked={prefs.muteNotifications}
          onCheckedChange={(on) => updateLocal({ muteNotifications: on })}
        />
        <SwitchRow
          label="Needs permission"
          checked={!prefs.muteNotifications && prefs.notifyNeedsPermission}
          disabled={prefs.muteNotifications}
          onCheckedChange={(on) => updateLocal({ notifyNeedsPermission: on })}
        />
        <SwitchRow
          label="Task complete"
          checked={!prefs.muteNotifications && prefs.notifyTaskComplete}
          disabled={prefs.muteNotifications}
          onCheckedChange={(on) => updateLocal({ notifyTaskComplete: on })}
        />
        <SwitchRow
          label="Couldn't finish"
          checked={!prefs.muteNotifications && prefs.notifyCouldntFinish}
          disabled={prefs.muteNotifications}
          onCheckedChange={(on) => updateLocal({ notifyCouldntFinish: on })}
        />
      </SectionGroup>

      {/* Delete bot */}
      <div className="pt-1">
        {expanded === "delete" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3">
            <span className="text-xs text-destructive">
              Delete <strong>{bot.name}</strong>? Its home folder moves to trash.
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="xs" onClick={() => setExpanded(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="xs"
                disabled={busy === "delete"}
                onClick={() => void handleDelete()}
                data-testid="bot-delete-confirm"
              >
                {busy === "delete" ? <ProcessingMark size="icon" tone="current" decorative /> : <Trash2 />} Delete
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setExpanded("delete")}
            className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10"
            data-testid="bot-delete-trigger"
          >
            <Trash2 className="size-4" />
            <span>Delete bot...</span>
          </button>
        )}
      </div>
    </div>
  );
}

function SectionGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="px-0.5 text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
        {children}
      </div>
    </section>
  );
}

function ActionRow({
  icon,
  label,
  value,
  onClick,
  testId,
}: {
  icon: ReactNode;
  label: string;
  value?: ReactNode;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover/60"
    >
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{label}</span>
      {value !== undefined && <span className="max-w-[55%] shrink-0 truncate text-xs text-muted-foreground">{value}</span>}
      <ChevronRight className="size-4 shrink-0 text-faint" />
    </button>
  );
}

function SwitchRow({
  icon,
  label,
  subtitle,
  meta,
  checked,
  disabled,
  onClick,
  onCheckedChange,
}: {
  icon?: ReactNode;
  label: string;
  subtitle?: string;
  meta?: string;
  checked: boolean;
  disabled?: boolean;
  onClick?: () => void;
  onCheckedChange: (next: boolean) => void;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-4 px-4 py-3", onClick && "transition-colors hover:bg-surface-hover/60")}>
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="flex min-w-0 flex-1 items-start gap-3 text-left outline-none"
        >
          {icon && <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>}
          <div className="min-w-0">
            <p className={cn("text-sm font-medium", disabled ? "text-muted-foreground" : "text-foreground")}>{label}</p>
            {subtitle && <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>}
          </div>
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {icon && <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>}
          <div className="min-w-0">
            <p className={cn("text-sm font-medium", disabled ? "text-muted-foreground" : "text-foreground")}>{label}</p>
            {subtitle && <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>}
          </div>
        </div>
      )}
      <div className="flex shrink-0 items-center gap-2.5">
        {meta && (
          onClick ? (
            <button
              type="button"
              onClick={onClick}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <span>{meta}</span>
              <ChevronRight className="size-3.5 text-faint" />
            </button>
          ) : (
            <span className="text-xs text-muted-foreground">{meta}</span>
          )
        )}
        <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
      </div>
    </div>
  );
}

const EFFORT_THUMB_PX = 20;
const EFFORT_KEY_STEPS: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowUp: 1,
  PageUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageDown: -1,
};

/**
 * Draggable reasoning effort slider:
 * fixed sizer label column, vertically-centered h-4 pill track with exact fill width,
 * dead-center stop dots, crisp 20px sliding thumb, and optimistic state so the thumb
 * never snaps back while saving.
 */
function BotEffortSlider({
  stops,
  value,
  onValueChange,
  disabled = false,
  busy = false,
  className,
}: {
  stops: readonly { value: string; label: string }[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  busy?: boolean;
  className?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    pointerId: number;
    x: number;
    moved: boolean;
    value: string;
    f: number;
  } | null>(null);
  const [optimistic, setOptimistic] = useState<{ from: string; to: string } | null>(null);

  // Clear optimistic hold once the real prop updates or mutation finishes.
  useEffect(() => {
    if (!optimistic) return;
    if (value === optimistic.to || (!busy && value !== optimistic.from)) {
      setOptimistic(null);
    }
  }, [value, busy, optimistic]);

  const count = stops.length;
  const off = disabled || count === 0;
  const fractionOf = (idx: number): number => (count <= 1 ? 0 : idx / (count - 1));

  const effectiveValue =
    optimistic && optimistic.from === value && busy ? optimistic.to : value;
  const restIndex = Math.max(0, stops.findIndex((s) => s.value === effectiveValue));
  const dragIndex = drag ? stops.findIndex((s) => s.value === drag.value) : -1;
  const activeIndex = dragIndex !== -1 ? dragIndex : restIndex;
  const f = dragIndex !== -1 && drag?.moved ? drag.f : fractionOf(activeIndex);
  const current = stops[activeIndex];
  const isDragging = Boolean(drag?.moved);

  const pointAt = (clientX: number): { f: number; index: number } => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= EFFORT_THUMB_PX || count <= 1) {
      return { f: 0, index: 0 };
    }
    const raw = (clientX - rect.left - EFFORT_THUMB_PX / 2) / (rect.width - EFFORT_THUMB_PX);
    const fraction = Math.min(1, Math.max(0, raw));
    return { f: fraction, index: Math.round(fraction * (count - 1)) };
  };

  const commit = (nextIndex: number) => {
    const stop = stops[nextIndex];
    if (!stop) return;
    if (stop.value === value && !optimistic) return;
    setOptimistic({ from: value, to: stop.value });
    onValueChange(stop.value);
  };

  const thumbLeft = `calc(${f} * (100% - ${EFFORT_THUMB_PX}px))`;
  const fillWidth = `calc(${EFFORT_THUMB_PX / 2}px + ${f} * (100% - ${EFFORT_THUMB_PX}px))`;

  return (
    <div className={cn("flex min-w-0 flex-1 items-center gap-3", className)}>
      <span aria-hidden className="relative grid max-w-20 shrink-0 text-xs font-medium">
        {stops.map((stop) => (
          <span key={stop.value || "default"} className="invisible col-start-1 row-start-1 whitespace-nowrap">
            {stop.label}
          </span>
        ))}
        <span className={cn("col-start-1 row-start-1 truncate", off ? "text-muted-foreground" : "text-foreground")}>
          {current?.label ?? "Default"}
        </span>
      </span>

      <div
        ref={trackRef}
        role="slider"
        aria-label="Reasoning effort"
        aria-orientation="horizontal"
        aria-disabled={off || undefined}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, count - 1)}
        aria-valuenow={activeIndex}
        aria-valuetext={current?.label ?? "Default"}
        tabIndex={off ? undefined : 0}
        data-dragging={isDragging || undefined}
        data-testid="bot-effort-slider"
        className={cn(
          "group/effort relative h-6 min-w-[132px] flex-1 touch-none select-none outline-none",
          off ? "cursor-not-allowed opacity-50" : isDragging ? "cursor-grabbing" : "cursor-pointer",
        )}
        onPointerDown={(event) => {
          if (off || busy || drag || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic events cannot capture pointer.
          }
          const at = pointAt(event.clientX);
          setDrag({
            pointerId: event.pointerId,
            x: event.clientX,
            moved: false,
            value: stops[at.index]?.value ?? value,
            f: fractionOf(at.index),
          });
        }}
        onPointerMove={(event) => {
          if (drag?.pointerId !== event.pointerId) return;
          if (!drag.moved && Math.abs(event.clientX - drag.x) < 2) return;
          const at = pointAt(event.clientX);
          setDrag({
            ...drag,
            moved: true,
            value: stops[at.index]?.value ?? drag.value,
            f: at.f,
          });
        }}
        onPointerUp={(event) => {
          if (drag?.pointerId !== event.pointerId) return;
          const pickedValue = drag.value;
          setDrag(null);
          const next = stops.findIndex((s) => s.value === pickedValue);
          if (!off && !busy && next !== -1) commit(next);
        }}
        onPointerCancel={(event) => {
          if (drag?.pointerId === event.pointerId) setDrag(null);
        }}
        onLostPointerCapture={(event) => {
          if (drag?.pointerId === event.pointerId) setDrag(null);
        }}
        onKeyDown={(event) => {
          if (off || busy) return;
          const delta = EFFORT_KEY_STEPS[event.key];
          const next =
            delta !== undefined
              ? Math.min(count - 1, Math.max(0, activeIndex + delta))
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? count - 1
                  : null;
          if (next === null) return;
          event.preventDefault();
          commit(next);
        }}
      >
        {/* Rounded pill track (dead-center vertically) */}
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-1/2 h-4 -translate-y-1/2 overflow-hidden rounded-full bg-foreground/15 transition-colors duration-150 group-hover/effort:bg-foreground/20"
        >
          {/* Active progress fill up to thumb center */}
          <span
            className={cn(
              "block h-full rounded-full bg-foreground/30",
              isDragging ? "transition-none" : "transition-[width] duration-150 ease-out",
            )}
            style={{ width: fillWidth }}
          />
        </span>

        {/* Stop dots (dead-center horizontally & vertically on each stop) */}
        {stops.map((stop, stopIndex) => {
          const stopFraction = fractionOf(stopIndex);
          const on = stopFraction <= f + 0.001;
          return (
            <span
              key={stop.value || "default"}
              aria-hidden
              className={cn(
                "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors duration-150",
                on ? "bg-foreground/75" : "bg-foreground/40",
              )}
              style={{
                left: `calc(${EFFORT_THUMB_PX / 2}px + ${stopFraction} * (100% - ${EFFORT_THUMB_PX}px))`,
              }}
            />
          );
        })}

        {/* 20px circular sliding thumb (dead-center vertically, crisp ring) */}
        <span
          aria-hidden
          data-effort-thumb=""
          className={cn(
            "pointer-events-none absolute top-1/2 size-5 -translate-y-1/2 rounded-full border border-foreground/65 bg-background shadow-sm",
            isDragging ? "transition-none" : "transition-[left,border-color,box-shadow] duration-150 ease-out",
            !off &&
              "group-hover/effort:border-foreground/90 group-data-[dragging]/effort:border-foreground group-data-[dragging]/effort:shadow-md group-focus-visible/effort:ring-2 group-focus-visible/effort:ring-ring/50",
          )}
          style={{ left: thumbLeft }}
        />
      </div>
    </div>
  );
}
