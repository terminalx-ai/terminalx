import { thisComputer, revealInFileManager } from "@/lib/platform";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  EllipsisVertical,
  ExternalLink,
  FileCode2,
  Filter,
  FolderOpen,
  Github,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { SkillsSyncBanner } from "./SkillsSyncBanner";
import { PluginGlyph, PluginLogo } from "./PluginLogo";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { AgentMark } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { McpPage } from "@/components/settings/McpSettings";
import { McpServerDialog, type McpDialogRequest } from "@/components/settings/McpServerDialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationName";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { errorMessage, fs, skills } from "@/lib/api";
import { invalidateLocalCommands } from "@/lib/localCommands";
import {
  googlePluginAuth,
  pluginApiKeys,
  type GoogleOAuthConfig,
  type GooglePluginAccount,
  type PluginApiKeyAccount,
} from "@/lib/googlePluginAuth";
import {
  addMarketplacePlugin,
  removeMarketplacePlugin,
  setMarketplacePluginDisabled,
  useMarketplacePlugins,
} from "@/lib/marketplacePlugins";
import { AUTH_LABELS, agentsLabel, checkedOnOpen, mcp, recommendedAdded, sharingOrganizations, type McpListing, type McpServerRow, type McpStatus, type RecommendedServer } from "@/lib/mcpServers";
import { openNewSessionWithPrompt } from "@/lib/sessions";
import { resolveCommandModalDoc } from "@/lib/pluginCommandDocs";
import {
  ALL_CATALOG_ITEMS,
  BUILD_WITH_GOOGLE_PLUGIN_NAMES,
  CATALOG,
  CONTEXT_TOKEN_BUDGET,
  DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES,
  FEATURED,
  GOOGLE_WORKSPACE_PLUGIN_NAMES,
  SCIENCE_PLUGIN_NAMES,
  getPrimaryPluginCommand,
  resolvePluginDetail,
  type CatalogCategory,
  type CatalogItem,
  type FeaturedPlugin,
  type PluginApiKeySpec,
  type PluginAuthConfig,
  type PluginCommand,
  type ResolvedPluginDetail,
} from "@/lib/pluginCatalog";
import type { DiscoveredSkill, SkillDetail, SkillSource } from "@/types/skills";

type AgentFilter = "claude" | "codex" | "both" | null;
type CustomizationsTab = "marketplace" | "installed";
type InstalledCategory = "all" | "skills" | "plugins" | "mcp";
type PluginDetailTab = "overview" | "accounts" | "skills" | "mcp" | "agents" | "rules" | "hooks" | "ui-plugins" | "permissions";

function PluginDocCodeBlock({
  lang,
  code,
  iconOnlyCopy = false,
}: {
  lang: string;
  code: string;
  iconOnlyCopy?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => setCopied(false));
  };
  return (
    <div className="my-2.5 overflow-hidden rounded-lg border border-hairline bg-well">
      <div className="flex items-center justify-between border-b border-hairline px-3.5 py-1.5 text-2xs text-muted-foreground">
        <span className="font-mono">{lang || "text"}</span>
        <button
          type="button"
          title={copied ? "Copied" : "Copy"}
          aria-label={copied ? "Copied snippet" : `Copy ${lang || "code"} snippet`}
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded p-1 text-2xs text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {copied ? <Check className="size-3.5 text-add" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          {!iconOnlyCopy && <span>{copied ? "Copied" : "Copy"}</span>}
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-3 font-mono text-xs leading-relaxed text-foreground/95">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Renders plugin README / SKILL.md markdown while extracting fenced code blocks into lightweight
 * copyable cards so plugin detail pages never rely on Streamdown's lazy syntax-highlighter chunk.
 */
function PluginDocContent({ text, iconOnlyCopy = false }: { text: string; iconOnlyCopy?: boolean }) {
  const parts = useMemo(() => {
    const out: Array<{ kind: "md"; text: string } | { kind: "code"; lang: string; code: string }> = [];
    const fence = /```([\w-]*)\r?\n([\s\S]*?)```/g;
    let cursor = 0;
    for (const match of text.matchAll(fence)) {
      const idx = match.index ?? 0;
      if (idx > cursor) {
        const chunk = text.slice(cursor, idx).trim();
        if (chunk) out.push({ kind: "md", text: chunk });
      }
      out.push({ kind: "code", lang: match[1] ?? "", code: (match[2] ?? "").replace(/\r?\n$/, "") });
      cursor = idx + match[0].length;
    }
    if (cursor < text.length) {
      const tail = text.slice(cursor).trim();
      if (tail) out.push({ kind: "md", text: tail });
    }
    return out;
  }, [text]);

  return (
    <div className="flex flex-col gap-2">
      {parts.map((part, index) =>
        part.kind === "code" ? (
          <PluginDocCodeBlock key={`code-${index}`} lang={part.lang} code={part.code} iconOnlyCopy={iconOnlyCopy} />
        ) : (
          <Markdown key={`md-${index}`} text={part.text} webLinksOnly remoteImages={false} />
        ),
      )}
    </div>
  );
}

function openExternalLink(url: string): void {
  void Promise.resolve()
    .then(() => (typeof openUrl === "function" ? openUrl(url) : Promise.reject(new Error("no opener"))))
    .catch(() => {
      if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
    });
}

const SOURCE_LABEL: Record<SkillSource, string> = {
  personal: "Personal",
  repo: "Repo",
  plugin: "Plugin",
  bundled: "Built In",
};

function skillSourceLabel(skill: DiscoveredSkill): string | null {
  const mapped = SOURCE_LABEL[skill.source];
  if (mapped) return mapped;
  const fallback = skill.sourceLabel?.trim() || (typeof skill.source === "string" ? skill.source.trim() : "");
  if (!fallback) return null;
  return fallback.charAt(0).toUpperCase() + fallback.slice(1);
}

const INITIAL_SECTION_PREVIEW = 8;

function reaches(skill: DiscoveredSkill, agent: Exclude<AgentFilter, null>) {
  return agent === "both" ? skill.agents.includes("claude") && skill.agents.includes("codex") : skill.agents.includes(agent);
}

function FilterChip({ active, label, count, onClick }: { active: boolean; label: string; count?: number; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
        active
          ? "border-ring/50 bg-selected font-medium text-foreground"
          : "border-hairline bg-veil-card/50 text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      )}
    >
      <span>{label}</span>
      {count !== undefined && <span className={cn("tabular-nums", active ? "text-muted-foreground" : "text-faint")}>{count}</span>}
    </button>
  );
}

/** Customizations: centered single-column Installed & Marketplace views for Skills, Plugins, and MCP servers. */
export function SkillsView({ projectPath, initialAgent }: { projectPath: string | null; initialAgent: string | null }) {
  const { status: account } = useAccount();
  const [activeTab, setActiveTab] = useState<CustomizationsTab>("installed");
  const [category, setCategory] = useState<InstalledCategory>("all");
  const [rows, setRows] = useState<DiscoveredSkill[]>([]);
  const [mcpListing, setMcpListing] = useState<McpListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<AgentFilter>(initialAgent === "claude" || initialAgent === "codex" ? initialAgent : null);
  const [source, setSource] = useState<SkillSource | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [selectedPlugin, setSelectedPlugin] = useState<{ item: CatalogItem; tab: PluginDetailTab } | null>(null);
  const [mcpDialog, setMcpDialog] = useState<McpDialogRequest | null>(null);
  const [pendingMcpPlugin, setPendingMcpPlugin] = useState<string | null>(null);
  const [savedMcpKeys, setSavedMcpKeys] = useState<Record<string, string>>({});
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpStatuses, setMcpStatuses] = useState<Record<string, McpStatus | "checking">>({});
  const marketplaceState = useMarketplacePlugins();
  const [googleAccounts, setGoogleAccounts] = useState<GooglePluginAccount[]>([]);
  const [googleOAuthConfig, setGoogleOAuthConfig] = useState<GoogleOAuthConfig | null>(null);
  const [googleOAuthConfigBusy, setGoogleOAuthConfigBusy] = useState(false);
  const [googleAuthBusy, setGoogleAuthBusy] = useState(false);
  const [googleAuthError, setGoogleAuthError] = useState<string | null>(null);
  const [apiKeyAccounts, setApiKeyAccounts] = useState<PluginApiKeyAccount[]>([]);
  const [apiKeyBusyProvider, setApiKeyBusyProvider] = useState<string | null>(null);
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);

  const [pluginsOpen, setPluginsOpen] = useState(true);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [showAllPlugins, setShowAllPlugins] = useState(false);
  const [showAllSkills, setShowAllSkills] = useState(false);
  const [expandedCats, setExpandedCats] = useState<Set<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<CustomizationsTab, HTMLButtonElement | null>>({ marketplace: null, installed: null });
  const sharingOrgs = useMemo(() => sharingOrganizations(account), [account]);
  const orgName = (id: string) => {
    const org = (account.organizations ?? []).find((item) => item.id === id);
    return org ? organizationName(org) : "your organization";
  };

  useEffect(() => {
    let live = true;
    if (typeof googlePluginAuth?.list === "function") {
      void Promise.resolve(googlePluginAuth.list())
        .then((accounts) => {
          if (live && Array.isArray(accounts)) setGoogleAccounts(accounts);
        })
        .catch(() => {});
    }
    if (typeof googlePluginAuth?.getOAuthConfig === "function") {
      void Promise.resolve(googlePluginAuth.getOAuthConfig())
        .then((config) => {
          if (live && config) setGoogleOAuthConfig(config);
        })
        .catch(() => {});
    }
    if (typeof pluginApiKeys?.list === "function") {
      void Promise.resolve(pluginApiKeys.list())
        .then((keys) => {
          if (live && Array.isArray(keys)) setApiKeyAccounts(keys);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [refresh]);

  // Sync managed Google Workspace SKILL.md files and the `google-workspace` stdio MCP entry
  // whenever enabled Google Workspace plugins change (add, disable, enable, remove).
  const enabledGooglePluginsKey = useMemo(() => {
    const disabledSet = new Set(marketplaceState.disabled);
    const active = ALL_CATALOG_ITEMS
      .filter((item) => item.auth?.providerId === "google" && marketplaceState.added.includes(item.name) && !disabledSet.has(item.name))
      .map((item) => item.name)
      .sort();
    return active.join(",");
  }, [marketplaceState.added, marketplaceState.disabled]);

  const syncedGoogleKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof googlePluginAuth?.syncRuntime !== "function") return;
    if (syncedGoogleKeyRef.current === null && enabledGooglePluginsKey === "") {
      syncedGoogleKeyRef.current = "";
      return;
    }
    if (syncedGoogleKeyRef.current === enabledGooglePluginsKey) return;
    syncedGoogleKeyRef.current = enabledGooglePluginsKey;
    const enabledList = enabledGooglePluginsKey ? enabledGooglePluginsKey.split(",") : [];
    void Promise.resolve(googlePluginAuth.syncRuntime(enabledList))
      .then(() => invalidateLocalCommands())
      .catch(() => {});
  }, [enabledGooglePluginsKey]);

  // Sync managed Build with Google SKILL.md files and HTTP/stdio MCP entries
  // locally into ~/.claude and ~/.codex whenever enabled plugins change.
  const enabledBuildWithGoogleKey = useMemo(() => {
    const disabledSet = new Set(marketplaceState.disabled);
    const active = marketplaceState.added
      .filter((name) => BUILD_WITH_GOOGLE_PLUGIN_NAMES.has(name) && !disabledSet.has(name))
      .sort();
    return active.join(",");
  }, [marketplaceState.added, marketplaceState.disabled]);

  const syncedBuildWithGoogleKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof googlePluginAuth?.syncBuildWithGoogleRuntime !== "function") return;
    if (syncedBuildWithGoogleKeyRef.current === null && enabledBuildWithGoogleKey === "") {
      syncedBuildWithGoogleKeyRef.current = "";
      return;
    }
    if (syncedBuildWithGoogleKeyRef.current === enabledBuildWithGoogleKey) return;
    syncedBuildWithGoogleKeyRef.current = enabledBuildWithGoogleKey;
    const enabledList = enabledBuildWithGoogleKey ? enabledBuildWithGoogleKey.split(",") : [];
    void Promise.resolve(googlePluginAuth.syncBuildWithGoogleRuntime(enabledList))
      .then(() => invalidateLocalCommands())
      .catch(() => {});
  }, [enabledBuildWithGoogleKey]);

  // Sync managed Design, Creative & Media SKILL.md files and HTTP MCP entries
  // locally into ~/.claude and ~/.codex whenever enabled plugins change.
  const enabledDesignCreativeMediaKey = useMemo(() => {
    const disabledSet = new Set(marketplaceState.disabled);
    const active = marketplaceState.added
      .filter((name) => DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES.has(name) && !disabledSet.has(name))
      .sort();
    return active.join(",");
  }, [marketplaceState.added, marketplaceState.disabled]);

  const syncedDesignCreativeMediaKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof googlePluginAuth?.syncDesignCreativeMediaRuntime !== "function") return;
    if (syncedDesignCreativeMediaKeyRef.current === null && enabledDesignCreativeMediaKey === "") {
      syncedDesignCreativeMediaKeyRef.current = "";
      return;
    }
    if (syncedDesignCreativeMediaKeyRef.current === enabledDesignCreativeMediaKey) return;
    syncedDesignCreativeMediaKeyRef.current = enabledDesignCreativeMediaKey;
    const enabledList = enabledDesignCreativeMediaKey ? enabledDesignCreativeMediaKey.split(",") : [];
    void Promise.resolve(googlePluginAuth.syncDesignCreativeMediaRuntime(enabledList))
      .then(() => invalidateLocalCommands())
      .catch(() => {});
  }, [enabledDesignCreativeMediaKey]);

  // Sync managed Science SKILL.md files locally into ~/.claude and ~/.codex whenever enabled plugins change.
  const enabledScienceKey = useMemo(() => {
    const disabledSet = new Set(marketplaceState.disabled);
    const active = marketplaceState.added
      .filter((name) => SCIENCE_PLUGIN_NAMES.has(name) && !disabledSet.has(name))
      .sort();
    return active.join(",");
  }, [marketplaceState.added, marketplaceState.disabled]);

  const syncedScienceKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof googlePluginAuth?.syncScienceRuntime !== "function") return;
    if (syncedScienceKeyRef.current === null && enabledScienceKey === "") {
      syncedScienceKeyRef.current = "";
      return;
    }
    if (syncedScienceKeyRef.current === enabledScienceKey) return;
    syncedScienceKeyRef.current = enabledScienceKey;
    const enabledList = enabledScienceKey ? enabledScienceKey.split(",") : [];
    void Promise.resolve(googlePluginAuth.syncScienceRuntime(enabledList))
      .then(() => invalidateLocalCommands())
      .catch(() => {});
  }, [enabledScienceKey]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    skills
      .list(projectPath, refresh > 0)
      .then((found) => {
        if (!live) return;
        setRows(found);
        setError(null);
      })
      .catch((reason) => live && setError(errorMessage(reason)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [projectPath, refresh]);

  useEffect(() => {
    let live = true;
    if (typeof mcp?.list !== "function") return;
    void Promise.resolve(mcp.list())
      .then((listing) => {
        if (live && listing) setMcpListing(listing);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [refresh]);

  const counts = useMemo(
    () => {
      const addedCount = marketplaceState.added.length;
      return {
        all: rows.length + addedCount,
        skills: rows.filter((skill) => skill.source !== "plugin").length,
        plugins: rows.filter((skill) => skill.source === "plugin").length + addedCount,
        claude: rows.filter((skill) => reaches(skill, "claude")).length,
        codex: rows.filter((skill) => reaches(skill, "codex")).length,
        both: rows.filter((skill) => reaches(skill, "both")).length,
        personal: rows.filter((skill) => skill.source === "personal").length,
        repo: rows.filter((skill) => skill.source === "repo").length,
        plugin: rows.filter((skill) => skill.source === "plugin").length + addedCount,
        bundled: rows.filter((skill) => skill.source === "bundled").length,
      };
    },
    [rows, marketplaceState.added.length],
  );

  // If there are no plugins but there are skills, collapse the empty Plugins section and open Skills & Rules automatically so installed skills lead cleanly.
  useEffect(() => {
    if (!loading && counts.plugins === 0 && counts.skills > 0) {
      setPluginsOpen(false);
      setSkillsOpen(true);
    }
  }, [loading, counts.plugins, counts.skills]);

  // '/' focuses the search bar from anywhere outside inputs/dialogs; Escape closes detail view, clears search, or closes the filter popover.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("[role='dialog']")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editable = !!target?.closest("input, textarea, select, [contenteditable='true']");
      if (event.key === "/" && !editable && !selectedPlugin) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === "Escape") {
        if (selectedPlugin) {
          event.preventDefault();
          setSelectedPlugin(null);
        } else if (target === searchRef.current && query) {
          event.preventDefault();
          setQuery("");
        } else if (filtersOpen) {
          event.preventDefault();
          setFiltersOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [query, filtersOpen, selectedPlugin]);

  const handleTabKeyDown = (event: React.KeyboardEvent) => {
    const tabs: CustomizationsTab[] = ["marketplace", "installed"];
    let next: CustomizationsTab | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const idx = tabs.indexOf(activeTab);
      next = tabs[(idx + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    } else if (event.key === "Home") {
      next = tabs[0];
    } else if (event.key === "End") {
      next = tabs[tabs.length - 1];
    }
    if (!next) return;
    event.preventDefault();
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  };

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return rows.filter((skill) => {
      if (category === "plugins" && skill.source !== "plugin") return false;
      if (category === "skills" && skill.source === "plugin") return false;
      if (agent && !reaches(skill, agent)) return false;
      if (source && skill.source !== source) return false;
      return !needle
        || skill.name.toLocaleLowerCase().includes(needle)
        || skill.description.toLocaleLowerCase().includes(needle)
        || skill.sourceLabel.toLocaleLowerCase().includes(needle);
    });
  }, [rows, category, agent, source, query]);

  const pluginItems = useMemo(() => filtered.filter((skill) => skill.source === "plugin"), [filtered]);
  const skillItems = useMemo(() => filtered.filter((skill) => skill.source !== "plugin"), [filtered]);

  const installedSkillNames = useMemo(
    () => new Set(rows.map((skill) => skill.name.trim().toLocaleLowerCase())),
    [rows],
  );
  const mcpServers = mcpListing?.servers ?? [];

  const findMatchingMcpServerIn = (
    item: CatalogItem,
    servers: readonly McpServerRow[],
    keyMap: Readonly<Record<string, string>> = savedMcpKeys,
  ): McpServerRow | undefined => {
    const rememberedKey = keyMap[item.name];
    if (rememberedKey) {
      const byKey = servers.find((row) => row.key === rememberedKey);
      if (byKey) return byKey;
    }

    const normTarget = (target: string) => target.trim().replace(/\/+$/, "").toLowerCase();
    const detail = resolvePluginDetail(item);
    const candidateTargets = new Set<string>();
    if (item.mcp?.target) candidateTargets.add(normTarget(item.mcp.target));
    for (const spec of detail.mcpServers) {
      if (spec.url) candidateTargets.add(normTarget(spec.url));
    }
    if (candidateTargets.size > 0) {
      const byTarget = servers.find((row) => candidateTargets.has(normTarget(row.target)));
      if (byTarget) return byTarget;
    }

    const candidateNames = new Set<string>([item.name.toLocaleLowerCase()]);
    if (item.slug) candidateNames.add(item.slug.toLocaleLowerCase());
    if (item.mcp?.name) candidateNames.add(item.mcp.name.toLocaleLowerCase());
    for (const spec of detail.mcpServers) {
      if (spec.name) candidateNames.add(spec.name.toLocaleLowerCase());
    }
    return servers.find((server) => candidateNames.has(server.name.toLocaleLowerCase()));
  };

  const findMatchingMcpServer = (item: CatalogItem): McpServerRow | undefined =>
    findMatchingMcpServerIn(item, mcpServers);

  const friendlyMcpError = (reason: unknown): string => {
    const raw = errorMessage(reason);
    if (raw.includes("mcp_servers_unavailable")) {
      return "MCP server sync is unavailable for the current account. Sign in to an MCP-enabled organization or configure MCP in Settings.";
    }
    return raw;
  };

  const checkMcpServer = (key: string) => {
    if (typeof mcp?.check !== "function") return;
    setMcpStatuses((prev) => ({ ...prev, [key]: "checking" }));
    void Promise.resolve(mcp.check(key))
      .then((status) => setMcpStatuses((prev) => ({ ...prev, [key]: status })))
      .catch(() => setMcpStatuses((prev) => ({ ...prev, [key]: { state: "unreachable", detail: "Not checked" } })));
  };

  const startMcpSignIn = async (row: McpServerRow) => {
    if (mcpBusy || typeof mcp?.signIn !== "function") return;
    setMcpBusy(true);
    setMcpError(null);
    try {
      const next = await mcp.signIn(row.key);
      if (next) setMcpListing(next);
      checkMcpServer(row.key);
    } catch (reason) {
      setMcpError(friendlyMcpError(reason));
    } finally {
      setMcpBusy(false);
    }
  };

  const startMcpSignOut = async (row: McpServerRow) => {
    if (mcpBusy || typeof mcp?.signOut !== "function") return;
    setMcpBusy(true);
    setMcpError(null);
    try {
      const next = await mcp.signOut(row.key);
      if (next) setMcpListing(next);
      setMcpStatuses((prev) => ({ ...prev, [row.key]: { state: "needsSignIn" } }));
    } catch (reason) {
      setMcpError(friendlyMcpError(reason));
    } finally {
      setMcpBusy(false);
    }
  };

  const installMcpPreset = async (item: CatalogItem, preset: RecommendedServer): Promise<boolean> => {
    if (mcpBusy || typeof mcp?.save !== "function") return false;
    setMcpBusy(true);
    setMcpError(null);
    try {
      const next = await mcp.save({
        name: preset.name,
        target: preset.target,
        auth: preset.auth,
        headerNames: [],
        agents: { claudeCode: true, codex: true },
        organization: null,
        clientId: null,
        secret: {},
      });
      if (next) setMcpListing(next);
      const saved = next ? findMatchingMcpServerIn(item, next.servers) : undefined;
      if (!saved) {
        setMcpError(`Could not install MCP server "${preset.name}". Use Configure MCP… to set it up manually.`);
        setSelectedPlugin({ item, tab: "accounts" });
        return false;
      }
      setSavedMcpKeys((prev) => ({ ...prev, [item.name]: saved.key }));
      addMarketplacePlugin(item.name);
      if (preset.auth === "oauth" && typeof mcp?.signIn === "function") {
        const signed = await mcp.signIn(saved.key);
        if (signed) setMcpListing(signed);
        checkMcpServer(saved.key);
      } else if (checkedOnOpen(saved)) {
        checkMcpServer(saved.key);
      }
      return true;
    } catch (reason) {
      setMcpError(friendlyMcpError(reason));
      setSelectedPlugin({ item, tab: "accounts" });
      return false;
    } finally {
      setMcpBusy(false);
    }
  };

  const isCatalogAdded = (item: CatalogItem): boolean => {
    if (marketplaceState.added.includes(item.name)) return true;
    if (findMatchingMcpServer(item)) return true;
    if (item.mcp && recommendedAdded(item.mcp, mcpServers)) return true;
    const key = item.name.toLocaleLowerCase();
    const slug = (item.slug ?? item.name).toLocaleLowerCase();
    return installedSkillNames.has(key) || installedSkillNames.has(slug);
  };

  const isCatalogDisabled = (item: CatalogItem): boolean => {
    const mcpRow = findMatchingMcpServer(item);
    if (mcpRow) return mcpRow.off || marketplaceState.disabled.includes(item.name);
    return marketplaceState.disabled.includes(item.name);
  };

  const startGoogleSignIn = async (scopes: readonly string[], autoAddPluginName?: string) => {
    if (googleAuthBusy) return;
    setGoogleAuthBusy(true);
    setGoogleAuthError(null);
    try {
      const next = await googlePluginAuth.signIn(scopes);
      const accountsList = Array.isArray(next) ? next : [];
      setGoogleAccounts(accountsList);
      if (autoAddPluginName && accountsList.length > 0) {
        addMarketplacePlugin(autoAddPluginName);
      }
    } catch (reason) {
      setGoogleAuthError(errorMessage(reason));
    } finally {
      setGoogleAuthBusy(false);
    }
  };

  const handleAddPlugin = (item: CatalogItem) => {
    // MCP servers needing a pasted token (bearer/headers) or custom client identity (Slack) open the pre-filled MCP dialog first.
    if (item.mcp) {
      const existing = findMatchingMcpServer(item);
      if (existing) {
        addMarketplacePlugin(item.name);
        if (existing.off && typeof mcp?.setOff === "function") {
          void Promise.resolve(mcp.setOff(existing.key, false))
            .then((next) => { if (next) setMcpListing(next); })
            .catch(() => {});
        }
        return;
      }
      if (item.mcp.auth === "bearer" || item.mcp.auth === "headers" || item.mcp.name === "slack") {
        setPendingMcpPlugin(item.name);
        setMcpDialog({ kind: "add", recommended: item.mcp });
        return;
      }
      if (item.mcp.auth === "oauth") {
        setSelectedPlugin({ item, tab: "accounts" });
      }
      void installMcpPreset(item, item.mcp);
      return;
    }

    addMarketplacePlugin(item.name);
    // For Google OAuth plugins, launch real loopback Google OAuth automatically when no Google account is connected yet.
    if (item.auth?.providerId === "google" && googleAccounts.length === 0) {
      setSelectedPlugin({ item, tab: "accounts" });
      void startGoogleSignIn(item.auth.scopes);
    }
  };

  const handleSetGoogleAccountLabel = async (email: string, label: string) => {
    setGoogleAuthError(null);
    try {
      const next = await googlePluginAuth.setLabel(email, label.trim() || null);
      setGoogleAccounts(Array.isArray(next) ? next : []);
    } catch (reason) {
      setGoogleAuthError(errorMessage(reason));
    }
  };

  const handleSignOutGoogleAccount = async (email: string) => {
    setGoogleAuthError(null);
    try {
      const next = await googlePluginAuth.signOut(email);
      setGoogleAccounts(Array.isArray(next) ? next : []);
    } catch (reason) {
      setGoogleAuthError(errorMessage(reason));
    }
  };

  const handleSaveGoogleOAuthConfig = async (clientId: string, clientSecret: string | null): Promise<boolean> => {
    if (googleOAuthConfigBusy || typeof googlePluginAuth?.saveOAuthConfig !== "function") return false;
    setGoogleOAuthConfigBusy(true);
    setGoogleAuthError(null);
    try {
      const next = await googlePluginAuth.saveOAuthConfig(clientId, clientSecret);
      if (next) setGoogleOAuthConfig(next);
      return true;
    } catch (reason) {
      setGoogleAuthError(errorMessage(reason));
      return false;
    } finally {
      setGoogleOAuthConfigBusy(false);
    }
  };

  const handleClearGoogleOAuthConfig = async () => {
    if (googleOAuthConfigBusy || typeof googlePluginAuth?.clearOAuthConfig !== "function") return;
    setGoogleOAuthConfigBusy(true);
    setGoogleAuthError(null);
    try {
      const next = await googlePluginAuth.clearOAuthConfig();
      if (next) setGoogleOAuthConfig(next);
    } catch (reason) {
      setGoogleAuthError(errorMessage(reason));
    } finally {
      setGoogleOAuthConfigBusy(false);
    }
  };

  const handleSaveApiKey = async (providerId: string, rawKey: string): Promise<boolean> => {
    if (apiKeyBusyProvider || typeof pluginApiKeys?.save !== "function") return false;
    setApiKeyBusyProvider(providerId);
    setApiKeyError(null);
    try {
      const next = await pluginApiKeys.save(providerId, rawKey);
      if (Array.isArray(next)) setApiKeyAccounts(next);
      return true;
    } catch (reason) {
      setApiKeyError(errorMessage(reason));
      return false;
    } finally {
      setApiKeyBusyProvider(null);
    }
  };

  const handleRemoveApiKey = async (providerId: string) => {
    if (apiKeyBusyProvider || typeof pluginApiKeys?.remove !== "function") return;
    setApiKeyBusyProvider(providerId);
    setApiKeyError(null);
    try {
      const next = await pluginApiKeys.remove(providerId);
      if (Array.isArray(next)) setApiKeyAccounts(next);
    } catch (reason) {
      setApiKeyError(errorMessage(reason));
    } finally {
      setApiKeyBusyProvider(null);
    }
  };

  const handleToggleDisablePlugin = (item: CatalogItem) => {
    const nextDisabled = !isCatalogDisabled(item);
    setMarketplacePluginDisabled(item.name, nextDisabled);
    const mcpRow = findMatchingMcpServer(item);
    if (mcpRow && typeof mcp?.setOff === "function") {
      void Promise.resolve(mcp.setOff(mcpRow.key, nextDisabled))
        .then((next) => { if (next) setMcpListing(next); })
        .catch(() => {});
    }
  };

  const handleRemovePlugin = (item: CatalogItem) => {
    removeMarketplacePlugin(item.name);
    setSavedMcpKeys((prev) => {
      if (!(item.name in prev)) return prev;
      const next = { ...prev };
      delete next[item.name];
      return next;
    });
    const mcpRow = findMatchingMcpServer(item);
    if (mcpRow && typeof mcp?.remove === "function") {
      void Promise.resolve(mcp.remove(mcpRow.key))
        .then((next) => { if (next) setMcpListing(next); })
        .catch(() => {});
    }
  };

  // Marketplace catalog, filtered by the search box: narrow each shelf and drop empties.
  const catalogResults = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return CATALOG;
    return CATALOG
      .map((cat) => {
        const categoryMatch = cat.title.toLocaleLowerCase().includes(needle);
        return {
          ...cat,
          items: categoryMatch
            ? cat.items
            : cat.items.filter(
                (item) =>
                  item.title.toLocaleLowerCase().includes(needle)
                  || item.description.toLocaleLowerCase().includes(needle)
                  || item.provider.toLocaleLowerCase().includes(needle)
                  || (item.slug ?? "").toLocaleLowerCase().includes(needle)
                  || item.capabilities.some((cap) => cap.toLocaleLowerCase().includes(needle)),
              ),
        };
      })
      .filter((cat) => cat.items.length > 0);
  }, [query]);

  // Marketplace plugins added by the user (shown alongside discovered plugins in Installed).
  const addedCatalogPlugins = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return ALL_CATALOG_ITEMS.filter((item) => {
      if (!marketplaceState.added.includes(item.name)) return false;
      if (!needle) return true;
      return item.title.toLocaleLowerCase().includes(needle) || item.description.toLocaleLowerCase().includes(needle);
    });
  }, [marketplaceState.added, query]);

  const openCatalogMcp = (item: CatalogItem) => {
    const existing = findMatchingMcpServer(item);
    if (existing) {
      setPendingMcpPlugin(item.name);
      setMcpDialog({ kind: "edit", row: existing });
      return;
    }
    const resolvedServer = resolvePluginDetail(item).mcpServers[0];
    const preset: RecommendedServer = item.mcp ?? {
      name: resolvedServer?.name ?? item.name,
      title: item.title,
      description: item.description,
      target: resolvedServer?.url ?? "",
      auth: resolvedServer?.noSignInNeeded
        ? "none"
        : resolvedServer?.authBadge === "BEARER"
          ? "bearer"
          : "oauth",
      icon: item.icon,
      tint: item.tint,
    };
    setPendingMcpPlugin(item.name);
    setMcpDialog({ kind: "add", recommended: preset });
  };

  const toggleCategory = (id: string) =>
    setExpandedCats((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const activeFilterCount = (agent ? 1 : 0) + (source ? 1 : 0);
  const isGroupedMode = category === "all" && !query.trim() && activeFilterCount === 0;
  const filteredCatalogPlugins = category === "skills" || agent || (source && source !== "plugin") ? [] : addedCatalogPlugins;
  const totalInstalledCount = rows.length + marketplaceState.added.length;
  const totalFilteredCount = filtered.length + filteredCatalogPlugins.length;
  const toggleCard = (dirPath: string) => setExpandedPath((current) => (current === dirPath ? null : dirPath));

  if (selectedPlugin) {
    const current = selectedPlugin.item;
    const authAccounts = current.auth?.providerId === "google" ? googleAccounts : [];
    const matchedMcpRow = findMatchingMcpServer(current) ?? null;
    const matchedMcpStatus = matchedMcpRow ? mcpStatuses[matchedMcpRow.key] : undefined;
    return (
      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin px-6 pt-4 pb-16" data-testid="customizations-view">
        <PluginDetailPage
          key={`${current.name}:${selectedPlugin.tab}`}
          item={current}
          initialTab={selectedPlugin.tab}
          added={isCatalogAdded(current)}
          disabled={isCatalogDisabled(current)}
          accounts={authAccounts}
          oauthConfig={current.auth?.providerId === "google" ? googleOAuthConfig : null}
          oauthConfigBusy={googleOAuthConfigBusy}
          signingIn={googleAuthBusy}
          authError={googleAuthError}
          apiKeyAccounts={apiKeyAccounts}
          apiKeyBusyProvider={apiKeyBusyProvider}
          apiKeyError={apiKeyError}
          mcpRow={matchedMcpRow}
          mcpStatus={matchedMcpStatus}
          mcpBusy={mcpBusy}
          mcpError={mcpError}
          onBack={() => {
            setGoogleAuthError(null);
            setMcpError(null);
            setSelectedPlugin(null);
          }}
          onAdd={() => handleAddPlugin(current)}
          onToggleDisable={() => handleToggleDisablePlugin(current)}
          onRemove={() => handleRemovePlugin(current)}
          onSignIn={() => {
            if (current.auth) void startGoogleSignIn(current.auth.scopes, current.name);
          }}
          onSetAccountLabel={(email, label) => void handleSetGoogleAccountLabel(email, label)}
          onSignOutAccount={(email) => void handleSignOutGoogleAccount(email)}
          onSaveOAuthConfig={handleSaveGoogleOAuthConfig}
          onClearOAuthConfig={() => void handleClearGoogleOAuthConfig()}
          onSaveApiKey={handleSaveApiKey}
          onRemoveApiKey={(providerId) => void handleRemoveApiKey(providerId)}
          onMcpSignIn={() => matchedMcpRow && void startMcpSignIn(matchedMcpRow)}
          onMcpSignOut={() => matchedMcpRow && void startMcpSignOut(matchedMcpRow)}
          onMcpCheck={() => matchedMcpRow && checkMcpServer(matchedMcpRow.key)}
          onConfigureMcp={() => openCatalogMcp(current)}
          onInstallFromGit={() => setInstalling(true)}
          onSelectPrompt={(prompt) => {
            const command = getPrimaryPluginCommand(current);
            openNewSessionWithPrompt(
              `/${command} ${prompt}`,
              projectPath ? { projectPath } : undefined,
            );
          }}
        />
        {installing && <InstallSkillDialog onClose={() => setInstalling(false)} onInstalled={() => setRefresh((value) => value + 1)} />}
        {mcpDialog && (
          <McpServerDialog
            request={mcpDialog}
            callbackUrl={mcpListing?.callbackUrl ?? ""}
            organizations={sharingOrgs}
            orgName={orgName}
            onClose={() => {
              setMcpDialog(null);
              setPendingMcpPlugin(null);
            }}
            onSaved={(next, savedKey) => {
              setMcpListing(next);
              setMcpDialog(null);
              setMcpError(null);
              if (pendingMcpPlugin) {
                if (savedKey) {
                  setSavedMcpKeys((prev) => ({ ...prev, [pendingMcpPlugin]: savedKey }));
                }
                addMarketplacePlugin(pendingMcpPlugin);
                setPendingMcpPlugin(null);
              }
              if (savedKey) checkMcpServer(savedKey);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="@container min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin px-6 pt-6 pb-16" data-testid="customizations-view">
      <div className="mx-auto flex w-full max-w-4xl flex-col" data-testid="customizations-column">
        {/* Top bar: Title on left, Marketplace | Installed pill toggle on right */}
        <header className="flex min-h-8 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Plugins</h1>
          </div>

          <div
            role="tablist"
            aria-label="Customizations tabs"
            onKeyDown={handleTabKeyDown}
            className="inline-flex h-8 items-center rounded-full border border-hairline bg-well p-0.5"
          >
            <button
              ref={(el) => { tabRefs.current.marketplace = el; }}
              type="button"
              role="tab"
              aria-selected={activeTab === "marketplace"}
              tabIndex={activeTab === "marketplace" ? 0 : -1}
              onClick={() => setActiveTab("marketplace")}
              className={cn(
                "inline-flex h-full items-center rounded-full px-3.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                activeTab === "marketplace"
                  ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Marketplace
            </button>
            <button
              ref={(el) => { tabRefs.current.installed = el; }}
              type="button"
              role="tab"
              aria-selected={activeTab === "installed"}
              tabIndex={activeTab === "installed" ? 0 : -1}
              onClick={() => setActiveTab("installed")}
              className={cn(
                "inline-flex h-full items-center rounded-full px-3.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                activeTab === "installed"
                  ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Installed
            </button>
          </div>
        </header>

        {/* Clean full-width search bar */}
        <div className="mt-4 flex items-center gap-2">
          <label className="flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-full border border-hairline bg-well px-4 transition-colors focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/20">
            <Search className="size-3.5 shrink-0 text-faint" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={activeTab === "marketplace" ? "Search marketplace…" : "Search customizations…"}
              aria-label="Search customizations"
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="inline-flex size-5 items-center justify-center rounded-full text-faint outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <X className="size-3" />
              </button>
            )}
          </label>
        </div>

        {activeTab === "marketplace" ? (
          <div className="mt-6 flex flex-col gap-10" data-testid="customizations-marketplace">
            {FEATURED && !query.trim() && (() => {
              const featured = FEATURED;
              return (
                <FeaturedCard
                  featured={featured}
                  added={isCatalogAdded(featured)}
                  disabled={isCatalogDisabled(featured)}
                  onAdd={() => handleAddPlugin(featured)}
                  onDetails={() => setSelectedPlugin({ item: featured, tab: "overview" })}
                  onToggleDisable={() => handleToggleDisablePlugin(featured)}
                  onRemove={() => handleRemovePlugin(featured)}
                />
              );
            })()}

            {catalogResults.map((cat) => (
              <CatalogSection
                key={cat.id}
                category={cat}
                searching={!!query.trim()}
                expanded={expandedCats.has(cat.id)}
                isAdded={isCatalogAdded}
                isDisabled={isCatalogDisabled}
                onToggle={() => toggleCategory(cat.id)}
                onSelect={(item) => setSelectedPlugin({ item, tab: "overview" })}
                onAdd={(item) => handleAddPlugin(item)}
                onToggleDisable={(item) => handleToggleDisablePlugin(item)}
                onRemove={(item) => handleRemovePlugin(item)}
              />
            ))}

            {catalogResults.length === 0 && (
              <div className="flex flex-col items-start gap-2 py-6 text-left">
                <p className="text-sm font-medium text-foreground">No matching plugins</p>
                <p className="text-xs text-muted-foreground">No plugins match “{query.trim()}”.</p>
                <Button variant="outline" size="xs" className="mt-1 rounded-full" onClick={() => setQuery("")}>
                  Clear search
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="mt-4 flex flex-col">
            {/* Compact category filter bar + clean popover trigger for Agent/Source filters + Create/Refresh */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" aria-label="Customization categories">
                <FilterChip active={category === "all"} label="All" count={counts.all} onClick={() => setCategory("all")} />
                <FilterChip active={category === "skills"} label="Skills" count={counts.skills} onClick={() => setCategory("skills")} />
                <FilterChip active={category === "plugins"} label="Plugins" count={counts.plugins} onClick={() => setCategory("plugins")} />
                <FilterChip active={category === "mcp"} label="MCP" onClick={() => setCategory("mcp")} />
              </div>

              <div className="flex items-center gap-1.5">
                {category !== "mcp" && (
                  <button
                    type="button"
                    aria-label="Filter by agent or source"
                    aria-expanded={filtersOpen}
                    onClick={() => setFiltersOpen((open) => !open)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      filtersOpen || activeFilterCount > 0
                        ? "border-ring/50 bg-selected text-foreground"
                        : "border-hairline bg-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <Filter aria-hidden className="size-3" />
                    <span>Filter</span>
                    {activeFilterCount > 0 && (
                      <span className="inline-flex size-4 items-center justify-center rounded-full bg-accent text-2xs font-medium text-accent-foreground tabular-nums">
                        {activeFilterCount}
                      </span>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setInstalling(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <Plus aria-hidden className="size-3.5" />
                  <span>Create</span>
                </button>

                <WithTooltip label="Refresh skills">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 rounded-full text-muted-foreground"
                    aria-label="Refresh skills"
                    disabled={loading}
                    onClick={() => setRefresh((value) => value + 1)}
                  >
                    {loading ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                  </Button>
                </WithTooltip>
              </div>
            </div>

            {/* Collapsible secondary filters popover — keeps Agent & Source filters intact without cluttering the main canvas */}
            {filtersOpen && category !== "mcp" && (
              <div
                data-testid="customizations-filter-popover"
                className="mt-3 flex flex-col gap-2.5 rounded-xl border border-hairline bg-veil-card/60 p-3"
              >
                <div className="flex flex-wrap items-center gap-1.5" aria-label="Filter by agent">
                  <span className="mr-1 text-2xs font-medium text-faint">Agent</span>
                  <FilterChip active={agent === "claude"} label="Claude" count={counts.claude} onClick={() => setAgent(agent === "claude" ? null : "claude")} />
                  <FilterChip active={agent === "codex"} label="Codex" count={counts.codex} onClick={() => setAgent(agent === "codex" ? null : "codex")} />
                  <FilterChip active={agent === "both"} label="Both" count={counts.both} onClick={() => setAgent(agent === "both" ? null : "both")} />
                </div>
                <div className="flex flex-wrap items-center gap-1.5" aria-label="Filter by source">
                  <span className="mr-1 text-2xs font-medium text-faint">Source</span>
                  {(["personal", "repo", "plugin", "bundled"] as const).map((kind) => (
                    <FilterChip
                      key={kind}
                      active={source === kind}
                      label={SOURCE_LABEL[kind]}
                      count={counts[kind]}
                      onClick={() => setSource(source === kind ? null : kind)}
                    />
                  ))}
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setAgent(null);
                        setSource(null);
                      }}
                      className="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Content */}
            <div className="mt-6 flex flex-col gap-5">
              {category === "mcp" ? (
                <div data-testid="customizations-mcp">
                  <McpPage />
                </div>
              ) : (
                <>
                  {(category === "all" || category === "skills") && (
                    <SkillsSyncBanner
                      projectPath={projectPath}
                      refreshKey={refresh}
                      onSynced={() => setRefresh((value) => value + 1)}
                    />
                  )}

                  {error && <div className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</div>}

                  {loading && !rows.length && (
                    <div className="flex items-center gap-2 py-8 text-xs text-faint">
                      <ProcessingMark tone="current" decorative className="size-3.5" /> Reading skill folders…
                    </div>
                  )}

                  {!loading && !error && !rows.length && !addedCatalogPlugins.length && (
                    <div className="flex flex-col items-center rounded-2xl border border-hairline bg-veil-card/40 px-6 py-10 text-center">
                      <h2 className="text-sm font-semibold text-foreground">Skills</h2>
                      <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                        {projectPath
                          ? `No skills or plugins discovered yet for ${projectPath.split(/[\\/]/).filter(Boolean).pop() ?? "this project"}.`
                          : `No skills or plugins discovered yet on ${thisComputer}.`}
                      </p>
                      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                        <Button variant="secondary" size="sm" className="rounded-full" onClick={() => setRefresh((value) => value + 1)}>
                          <RefreshCw aria-hidden className="size-3.5" /> Refresh skills
                        </Button>
                        <Button variant="outline" size="sm" className="rounded-full" onClick={() => setInstalling(true)}>
                          <Download aria-hidden className="size-3.5" /> Install from git…
                        </Button>
                      </div>
                    </div>
                  )}

                  {!loading && !error && totalInstalledCount > 0 && totalFilteredCount === 0 && (
                    <div className="flex flex-col items-start gap-2 py-6 text-left" data-testid="customizations-empty-filter">
                      <p className="text-sm font-medium text-foreground">No matching customizations</p>
                      <p className="text-xs text-muted-foreground">No customizations match these filters.</p>
                      <Button
                        variant="outline"
                        size="xs"
                        className="mt-1 rounded-full"
                        onClick={() => {
                          setQuery("");
                          setCategory("all");
                          setAgent(null);
                          setSource(null);
                        }}
                      >
                        Reset filters
                      </Button>
                    </div>
                  )}

                  {!loading && (filtered.length > 0 || addedCatalogPlugins.length > 0) && isGroupedMode && (
                    <div className="flex flex-col gap-5">
                      {/* Plugins group */}
                      <section aria-label="Plugins">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            aria-expanded={pluginsOpen}
                            onClick={() => setPluginsOpen((open) => !open)}
                            className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                          >
                            <span className="text-sm font-semibold text-foreground">Plugins</span>
                            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                              {pluginItems.length + addedCatalogPlugins.length}
                            </span>
                            {pluginsOpen ? (
                              <ChevronDown aria-hidden className="size-3.5 text-faint" />
                            ) : (
                              <ChevronRight aria-hidden className="size-3.5 text-faint" />
                            )}
                          </button>
                        </div>
                        {pluginsOpen && (
                          <div className="mt-2.5 flex flex-col gap-2">
                            {pluginItems.length === 0 && addedCatalogPlugins.length === 0 ? (
                              <p className="py-2 text-xs text-faint">No plugins installed.</p>
                            ) : (
                              <>
                                {addedCatalogPlugins.map((item) => (
                                  <PluginCard
                                    key={item.name}
                                    item={item}
                                    added
                                    disabled={isCatalogDisabled(item)}
                                    onSelect={() => setSelectedPlugin({ item, tab: "overview" })}
                                    onAdd={() => handleAddPlugin(item)}
                                    onToggleDisable={() => handleToggleDisablePlugin(item)}
                                    onRemove={() => handleRemovePlugin(item)}
                                  />
                                ))}
                                {(showAllPlugins ? pluginItems : pluginItems.slice(0, INITIAL_SECTION_PREVIEW)).map((skill) => (
                                  <SkillCard
                                    key={skill.dirPath}
                                    skill={skill}
                                    expanded={expandedPath === skill.dirPath}
                                    onToggle={() => toggleCard(skill.dirPath)}
                                  />
                                ))}
                                {!showAllPlugins && pluginItems.length > INITIAL_SECTION_PREVIEW && (
                                  <button
                                    type="button"
                                    onClick={() => setShowAllPlugins(true)}
                                    className="self-start rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                                  >
                                    Show all {pluginItems.length} plugins
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </section>

                      {/* Skills & Rules group */}
                      <section aria-label="Skills & Rules">
                        <button
                          type="button"
                          aria-expanded={skillsOpen}
                          onClick={() => setSkillsOpen((open) => !open)}
                          className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        >
                          <span className="text-sm font-semibold text-foreground">Skills &amp; Rules</span>
                          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                            {skillItems.length}
                          </span>
                          {skillsOpen ? (
                            <ChevronDown aria-hidden className="size-3.5 text-faint" />
                          ) : (
                            <ChevronRight aria-hidden className="size-3.5 text-faint" />
                          )}
                        </button>
                        {skillsOpen && (
                          <div className="mt-2.5 flex flex-col gap-2">
                            {skillItems.length === 0 ? (
                              <p className="py-2 text-xs text-faint">No skills installed.</p>
                            ) : (
                              <>
                                {(showAllSkills ? skillItems : skillItems.slice(0, INITIAL_SECTION_PREVIEW)).map((skill) => (
                                  <SkillCard
                                    key={skill.dirPath}
                                    skill={skill}
                                    expanded={expandedPath === skill.dirPath}
                                    onToggle={() => toggleCard(skill.dirPath)}
                                  />
                                ))}
                                {!showAllSkills && skillItems.length > INITIAL_SECTION_PREVIEW && (
                                  <button
                                    type="button"
                                    onClick={() => setShowAllSkills(true)}
                                    className="self-start rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                                  >
                                    Show all {skillItems.length} skills
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </section>

                      {/* MCP Servers collapsible group */}
                      <section aria-label="MCP Servers">
                        <button
                          type="button"
                          aria-expanded={mcpOpen}
                          onClick={() => setMcpOpen((open) => !open)}
                          className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        >
                          <span className="text-sm font-semibold text-foreground">MCP Servers</span>
                          {mcpOpen ? (
                            <ChevronDown aria-hidden className="size-3.5 text-faint" />
                          ) : (
                            <ChevronRight aria-hidden className="size-3.5 text-faint" />
                          )}
                        </button>
                        {mcpOpen && (
                          <div className="mt-3">
                            <McpPage />
                          </div>
                        )}
                      </section>
                    </div>
                  )}

                  {!loading && totalFilteredCount > 0 && !isGroupedMode && (
                    <div className="flex flex-col gap-2">
                      {filteredCatalogPlugins.map((item) => (
                        <PluginCard
                          key={item.name}
                          item={item}
                          added
                          disabled={isCatalogDisabled(item)}
                          onSelect={() => setSelectedPlugin({ item, tab: "overview" })}
                          onAdd={() => handleAddPlugin(item)}
                          onToggleDisable={() => handleToggleDisablePlugin(item)}
                          onRemove={() => handleRemovePlugin(item)}
                        />
                      ))}
                      {filtered.map((skill) => (
                        <SkillCard
                          key={skill.dirPath}
                          skill={skill}
                          expanded={expandedPath === skill.dirPath}
                          onToggle={() => toggleCard(skill.dirPath)}
                        />
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {installing && <InstallSkillDialog onClose={() => setInstalling(false)} onInstalled={() => setRefresh((value) => value + 1)} />}
      {mcpDialog && (
        <McpServerDialog
          request={mcpDialog}
          callbackUrl={mcpListing?.callbackUrl ?? ""}
          organizations={sharingOrgs}
          orgName={orgName}
          onClose={() => {
            setMcpDialog(null);
            setPendingMcpPlugin(null);
          }}
          onSaved={(next, savedKey) => {
            setMcpListing(next);
            setMcpDialog(null);
            setMcpError(null);
            if (pendingMcpPlugin) {
              if (savedKey) {
                setSavedMcpKeys((prev) => ({ ...prev, [pendingMcpPlugin]: savedKey }));
              }
              addMarketplacePlugin(pendingMcpPlugin);
              setPendingMcpPlugin(null);
            }
            if (savedKey) checkMcpServer(savedKey);
          }}
        />
      )}
    </div>
  );
}

function SkillCard({
  skill,
  expanded,
  onToggle,
}: {
  skill: DiscoveredSkill;
  expanded: boolean;
  onToggle: () => void;
}) {
  const initial = skill.name.trim()[0]?.toUpperCase() || "S";
  const badgeLabel = skillSourceLabel(skill);
  return (
    <div
      data-testid="skill-card"
      className={cn(
        "overflow-hidden rounded-xl border transition-colors",
        expanded
          ? "border-hairline-strong bg-veil-card/70"
          : "border-transparent bg-transparent hover:border-hairline hover:bg-surface-hover",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-3.5 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <span
          aria-hidden
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-xl text-sm font-semibold",
            skill.source === "plugin"
              ? "bg-accent/15 text-accent"
              : "bg-veil-raised text-foreground/90",
          )}
        >
          {skill.source === "plugin" ? <Puzzle className="size-4" /> : initial}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{skill.name}</span>
            {badgeLabel && (
              <span className="shrink-0 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-muted-foreground" data-testid="skill-source-badge">
                {badgeLabel}
              </span>
            )}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">{skill.description}</span>
        </span>

        <span className="flex shrink-0 items-center gap-2">
          <span className="flex items-center gap-1 text-faint">
            {skill.agents.map((id) => (
              <AgentMark key={id} id={id} className="size-3.5" />
            ))}
          </span>
          <ChevronRight
            aria-hidden
            className={cn("size-4 text-faint transition-transform", expanded && "rotate-90 text-foreground")}
          />
        </span>
      </button>

      {expanded && <SkillDetailPanel skill={skill} />}
    </div>
  );
}

function SkillDetailPanel({ skill }: { skill: DiscoveredSkill }) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    skills
      .detail(skill.dirPath)
      .then((value) => live && setDetail(value))
      .catch((reason) => live && setError(errorMessage(reason)));
    return () => {
      live = false;
    };
  }, [skill.dirPath]);

  return (
    <div className="border-t border-hairline bg-background/40 px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-faint">
          {skill.sourceLabel && <span className="font-mono">{skill.sourceLabel}</span>}
          {skill.roots.map((root) => (
            <span key={root} className="font-mono">{root}</span>
          ))}
          <span className="flex items-center gap-1.5">
            {skill.agents.map((id) => (
              <span key={id} className="flex items-center gap-0.5 capitalize">
                <AgentMark id={id} className="size-3" decorative /> {id}
              </span>
            ))}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="ghost" size="xs" className="rounded-full" onClick={() => void revealItemInDir(skill.dirPath).catch(() => {})}>
            <FolderOpen className="size-3" /> {revealInFileManager}
          </Button>
          <Button variant="outline" size="xs" className="rounded-full" onClick={() => void fs.openPath(skill.skillFilePath).catch(() => {})}>
            <FileCode2 className="size-3" /> Open in editor
          </Button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>
      ) : !detail ? (
        <div className="flex items-center gap-2 py-4 text-xs text-faint">
          <ProcessingMark tone="current" decorative className="size-3.5" /> Reading SKILL.md…
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {detail.executableFiles.length > 0 && (
            <section className="rounded-xl bg-warning/8 p-3 hairline">
              <h3 className="text-2xs font-semibold uppercase tracking-wide text-warning">Executable files</h3>
              <ul className="mt-1.5 flex flex-col gap-1">
                {detail.executableFiles.map((path) => (
                  <li key={path} className="break-all font-mono text-2xs text-muted-foreground">{path}</li>
                ))}
              </ul>
            </section>
          )}

          <div className="max-h-80 overflow-y-auto rounded-xl border border-hairline bg-well/40 px-4 py-3 text-xs scrollbar-thin">
            <Markdown text={detail.markdown} webLinksOnly remoteImages={false} />
          </div>

          {detail.files.length > 0 && (
            <details className="group/files">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-faint hover:text-foreground [&::-webkit-details-marker]:hidden">
                <span>Files ({detail.files.length})</span>
                <ChevronRight aria-hidden className="size-3 transition-transform group-open/files:rotate-90" />
              </summary>
              <div className="mt-2 flex flex-col rounded-lg border border-hairline bg-well/30 p-2">
                {detail.files.map((file) => {
                  const depth = file.path.split("/").length - 1;
                  return (
                    <div key={file.path} className="flex h-[24px] min-w-0 items-center gap-1 text-xs text-muted-foreground" style={{ paddingLeft: depth * 10 }} title={file.path}>
                      {file.isDir ? <ChevronDown className="size-3 shrink-0 text-faint" /> : <span className="w-3 shrink-0" />}
                      <FileTypeIcon name={file.name} isDir={file.isDir} isOpen={file.isDir} size={15} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      {file.executable && <span className="size-1.5 shrink-0 rounded-full bg-warning" title="Executable" />}
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/** Three-dot menu for a plugin with Disable / Enable and Remove options. */
function PluginActionsMenu({
  title,
  disabled,
  onToggleDisable,
  onRemove,
}: {
  title: string;
  disabled: boolean;
  onToggleDisable: () => void;
  onRemove: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`More options for ${title}`}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <EllipsisVertical className="size-4" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[8.5rem]">
        <DropdownMenuItem onSelect={onToggleDisable}>
          {disabled ? "Enable" : "Disable"}
        </DropdownMenuItem>
        <DropdownMenuItem destructive onSelect={onRemove}>
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One marketplace row: official brand logo, title, description, and either a three-dot menu (Disable/Remove) or add affordance. */
function PluginCard({
  item,
  added,
  disabled,
  onSelect,
  onAdd,
  onToggleDisable,
  onRemove,
}: {
  item: CatalogItem;
  added: boolean;
  disabled: boolean;
  onSelect: () => void;
  onAdd: () => void;
  onToggleDisable: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="group flex items-center gap-2 rounded-xl px-2 py-2 transition-colors hover:bg-surface-hover">
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <span className={cn("flex size-10 shrink-0 items-center justify-center", disabled && "opacity-50")}>
          <PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className="size-9" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className={cn("truncate text-sm font-medium text-foreground", disabled && "text-muted-foreground")}>{item.title}</span>
            {added && disabled && (
              <span className="shrink-0 rounded-full bg-veil-raised px-1.5 py-px text-2xs font-medium text-faint">Disabled</span>
            )}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{item.description}</span>
        </span>
      </button>
      {added ? (
        <PluginActionsMenu
          title={item.title}
          disabled={disabled}
          onToggleDisable={onToggleDisable}
          onRemove={onRemove}
        />
      ) : (
        <button
          type="button"
          aria-label={`Add ${item.title}`}
          onClick={onAdd}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <Plus className="size-4" aria-hidden />
        </button>
      )}
    </div>
  );
}

/** A catalog category: heading, subtitle, a two-column grid of plugins, and a See-more fold. */
function CatalogSection({
  category,
  searching,
  expanded,
  isAdded,
  isDisabled,
  onToggle,
  onSelect,
  onAdd,
  onToggleDisable,
  onRemove,
}: {
  category: CatalogCategory;
  searching: boolean;
  expanded: boolean;
  isAdded: (item: CatalogItem) => boolean;
  isDisabled: (item: CatalogItem) => boolean;
  onToggle: () => void;
  onSelect: (item: CatalogItem) => void;
  onAdd: (item: CatalogItem) => void;
  onToggleDisable: (item: CatalogItem) => void;
  onRemove: (item: CatalogItem) => void;
}) {
  const shown = searching || expanded ? category.items : category.items.slice(0, category.preview);
  const hidden = category.items.length - category.preview;
  return (
    <section aria-label={category.title}>
      <h2 className="text-base font-semibold text-foreground">{category.title}</h2>
      <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-muted-foreground">{category.subtitle}</p>
      <div className="mt-3 grid grid-cols-1 gap-x-8 gap-y-0.5 @min-[580px]:grid-cols-2">
        {shown.map((item) => (
          <PluginCard
            key={item.name}
            item={item}
            added={isAdded(item)}
            disabled={isDisabled(item)}
            onSelect={() => onSelect(item)}
            onAdd={() => onAdd(item)}
            onToggleDisable={() => onToggleDisable(item)}
            onRemove={() => onRemove(item)}
          />
        ))}
      </div>
      {!searching && hidden > 0 && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <span aria-hidden className="text-sm leading-none">{expanded ? "−" : "+"}</span>
          <span>{expanded ? "See less" : `See ${hidden} more`}</span>
        </button>
      )}
    </section>
  );
}

/** The featured pick: an icon cluster beside a title, blurb, and primary add / details actions. */
function FeaturedCard({
  featured,
  added,
  disabled,
  onAdd,
  onDetails,
  onToggleDisable,
  onRemove,
}: {
  featured: FeaturedPlugin;
  added: boolean;
  disabled: boolean;
  onAdd: () => void;
  onDetails: () => void;
  onToggleDisable: () => void;
  onRemove: () => void;
}) {
  const clusterLogos = [
    { name: "google-docs", icon: "FileText", tint: "text-[#4285f4]" },
    { name: "google-sheets", icon: "Sheet", tint: "text-[#34a853]" },
    { name: "figma", icon: "PenTool", tint: "text-[#f24e1e]" },
    { name: "firebase", icon: "Flame", tint: "text-[#ffca28]" },
    { name: "context7", icon: "BookOpen", tint: "text-[#3ecf8e]" },
    { name: "stripe", icon: "CreditCard", tint: "text-[#7a73ff]" },
  ];
  return (
    <div className="grid grid-cols-1 overflow-hidden rounded-2xl border border-hairline bg-veil-card/50 @min-[560px]:grid-cols-[1.1fr_1fr]">
      <div className="relative hidden min-h-[184px] items-center justify-center bg-gradient-to-br from-accent/20 via-veil-raised/30 to-transparent p-6 @min-[560px]:flex">
        <div className="grid grid-cols-3 gap-4">
          {clusterLogos.map((glyph, index) => (
            <PluginLogo
              key={glyph.name}
              name={glyph.name}
              icon={glyph.icon}
              tint={glyph.tint}
              className="size-8"
              boxClassName={cn("size-14 rounded-2xl bg-well shadow-sm", index % 2 === 1 && "translate-y-3")}
            />
          ))}
        </div>
      </div>
      <div className="flex flex-col justify-center gap-2 p-6">
        <span className="text-2xs font-medium uppercase tracking-wide text-faint">Featured</span>
        <h2 className="text-lg font-semibold text-foreground">{featured.title}</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">{featured.description}</p>
        <div className="mt-2 flex items-center gap-2">
          {added ? (
            <>
              <span className="inline-flex h-8 items-center gap-1.5 rounded-full border border-hairline bg-veil-raised px-3.5 text-xs font-medium text-muted-foreground">
                <Check className="size-3.5" aria-hidden />
                {disabled ? "Disabled" : "Added"}
              </span>
              <PluginActionsMenu
                title={featured.title}
                disabled={disabled}
                onToggleDisable={onToggleDisable}
                onRemove={onRemove}
              />
            </>
          ) : (
            <Button size="sm" className="rounded-full px-4" onClick={onAdd}>
              <Plus className="size-3.5" aria-hidden /> Add
            </Button>
          )}
          <Button size="sm" variant="outline" className="rounded-full px-4" onClick={onDetails}>
            Details
          </Button>
        </div>
      </div>
    </div>
  );
}

/** OAuth provider card rendered inside the plugin detail Accounts tab (backed by real Rust loopback OAuth + Keychain). */
function PluginAuthCard({
  auth,
  pluginTitle,
  added,
  accounts,
  oauthConfig: _oauthConfig,
  oauthConfigBusy: _oauthConfigBusy,
  signingIn,
  authError,
  onAdd,
  onSignIn,
  onSetAccountLabel,
  onSignOutAccount,
  onSaveOAuthConfig: _onSaveOAuthConfig,
  onClearOAuthConfig: _onClearOAuthConfig,
}: {
  auth: PluginAuthConfig;
  pluginTitle: string;
  added: boolean;
  accounts: readonly GooglePluginAccount[];
  oauthConfig: GoogleOAuthConfig | null;
  oauthConfigBusy: boolean;
  signingIn: boolean;
  authError: string | null;
  onAdd: () => void;
  onSignIn: () => void;
  onSetAccountLabel: (email: string, label: string) => void;
  onSignOutAccount: (email: string) => void;
  onSaveOAuthConfig: (clientId: string, clientSecret: string | null) => Promise<boolean>;
  onClearOAuthConfig: () => void;
}) {
  const [editingLabelFor, setEditingLabelFor] = useState<string | null>(null);
  const [labelInput, setLabelInput] = useState("");
  /* Custom Google OAuth client state temporarily commented out:
  const [customOpen, setCustomOpen] = useState(false);
  const [clientIdInput, setClientIdInput] = useState("");
  const [clientSecretInput, setClientSecretInput] = useState("");
  */

  const hasAccount = accounts.length > 0;
  const connected = added && hasAccount;
  /* Custom Google OAuth client helpers temporarily commented out:
  const missingClientError = !!authError && /client id|not configured/i.test(authError);
  const showCustomForm = customOpen || missingClientError;

  const configBadgeLabel = !_oauthConfig
    ? null
    : _oauthConfig.source === "env"
      ? "Configured via env"
      : _oauthConfig.source === "custom"
        ? "Custom client saved"
        : "Setup required";
  */

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-hairline bg-veil-card/40 p-4" data-testid="plugin-auth-card">
      {/* Header: provider name, OAUTH pill, CONNECTED / SIGNING IN / NOT CONNECTED pill */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-foreground">{auth.providerLabel}</span>
        <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
          {auth.authType}
        </span>
        <span
          data-testid="plugin-auth-status"
          className={cn(
            "rounded px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide",
            connected ? "bg-add/15 text-add" : "bg-veil-raised text-faint",
          )}
        >
          {signingIn ? "SIGNING IN…" : connected ? "CONNECTED" : hasAccount ? "NOT ADDED" : "NOT CONNECTED"}
        </span>
      </div>

      {/* Used for, Domains, Scopes */}
      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
        <p>Used for: {auth.usedFor}</p>
        <p>Domains: {auth.domains.join(", ")}</p>
        {auth.scopes.length > 0 && (
          <div>
            <p>Scopes:</p>
            <ul className="mt-0.5 flex flex-col gap-0.5 pl-3 font-mono text-2xs text-muted-foreground/90">
              {auth.scopes.map((scope) => (
                <li key={scope}>{scope}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {authError && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {authError}
        </p>
      )}

      {/* Connected accounts list */}
      {accounts.length > 0 && (
        <div className="mt-1 flex flex-col gap-2">
          {accounts.map((entry) => {
            const isEditing = editingLabelFor === entry.email;
            return (
              <div
                key={entry.email}
                data-testid="plugin-account-row"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-well/80 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-medium text-foreground">{entry.email}</span>
                  {entry.label && (
                    <span className="shrink-0 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-muted-foreground">
                      {entry.label}
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onSetAccountLabel(entry.email, labelInput);
                      setEditingLabelFor(null);
                    }}
                  >
                    <input
                      aria-label={`Label for ${entry.email}`}
                      autoFocus
                      value={labelInput}
                      onChange={(event) => setLabelInput(event.target.value)}
                      placeholder="e.g. personal, work"
                      className="h-7 w-32 rounded-full border border-hairline bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/50"
                    />
                    <Button type="submit" size="xs" variant="secondary" className="h-7 rounded-full px-2.5">
                      Save
                    </Button>
                    <Button type="button" size="xs" variant="ghost" className="h-7 rounded-full px-2" onClick={() => setEditingLabelFor(null)}>
                      Cancel
                    </Button>
                  </form>
                ) : (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingLabelFor(entry.email);
                        setLabelInput(entry.label ?? "");
                      }}
                      className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {entry.label ? "Edit label" : "Add label"}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSignOutAccount(entry.email)}
                      className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      Sign out
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Real OAuth sign-in / Add account button */}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {!added && hasAccount && (
          <Button size="xs" className="h-7 rounded-full px-3 text-xs" onClick={onAdd}>
            <Plus className="size-3" aria-hidden /> Add {pluginTitle}
          </Button>
        )}
        <button
          type="button"
          disabled={signingIn}
          onClick={onSignIn}
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
        >
          {signingIn && <ProcessingMark tone="current" decorative className="size-3" />}
          {signingIn ? "Waiting for browser sign-in…" : hasAccount ? "Add account" : "Sign in"}
        </button>
      </div>

      {/* Collapsible BYO OAuth client configuration temporarily commented out:
      {auth.providerId === "google" && (
        <div className="mt-1 border-t border-hairline pt-3">
          <button
            type="button"
            aria-expanded={showCustomForm}
            onClick={() => setCustomOpen((open) => !open)}
            className="-mx-1.5 inline-flex flex-wrap items-center gap-2 rounded-lg px-1.5 py-1 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            {showCustomForm ? (
              <ChevronDown aria-hidden className="size-3.5 text-faint" />
            ) : (
              <ChevronRight aria-hidden className="size-3.5 text-faint" />
            )}
            <span className="font-medium">Custom Google OAuth client</span>
            {configBadgeLabel && (
              <span
                data-testid="google-oauth-config-source"
                className={cn(
                  "rounded-full px-2 py-0.5 text-3xs font-medium",
                  oauthConfig?.source === "none"
                    ? "bg-warning/15 text-warning"
                    : "bg-veil-raised text-muted-foreground",
                )}
              >
                {configBadgeLabel}
              </span>
            )}
          </button>

          {showCustomForm && (
            <form
              data-testid="google-oauth-custom-form"
              className="mt-3 flex flex-col gap-2.5 rounded-lg bg-well/60 p-3"
              onSubmit={(event) => {
                event.preventDefault();
                void onSaveOAuthConfig(clientIdInput, clientSecretInput.trim() ? clientSecretInput : null).then((ok) => {
                  if (ok) {
                    setClientIdInput("");
                    setClientSecretInput("");
                  }
                });
              }}
            >
              <p className="text-2xs leading-relaxed text-muted-foreground">
                For self-hosted or open-source builds, create a <strong className="font-medium text-foreground">Desktop app</strong>{" "}
                OAuth 2.0 Client ID in Google Cloud Console and save it here. Credentials are stored in {secretStoreThe}.
              </p>

              {oauthConfig?.configured && oauthConfig.clientIdMasked && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-background/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
                  <span className="font-mono" data-testid="google-oauth-masked-id">
                    Active: {oauthConfig.clientIdMasked}
                  </span>
                  <span>
                    {oauthConfig.source === "env"
                      ? oauthConfig.hasCustomSaved
                        ? "Env overrides saved custom client"
                        : "Loaded from environment"
                      : oauthConfig.hasClientSecret
                        ? "Saved with secret"
                        : "Saved (PKCE only)"}
                  </span>
                </div>
              )}

              <div className="flex flex-col gap-1">
                <label htmlFor="google-oauth-client-id" className="text-2xs font-medium text-foreground">
                  Google OAuth Client ID
                </label>
                <input
                  id="google-oauth-client-id"
                  aria-label="Google OAuth Client ID"
                  value={clientIdInput}
                  onChange={(event) => setClientIdInput(event.target.value)}
                  placeholder={oauthConfig?.clientIdMasked ?? "1234567890-abc.apps.googleusercontent.com"}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 rounded-lg border border-hairline bg-background px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/50"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="google-oauth-client-secret" className="text-2xs font-medium text-foreground">
                  Client Secret <span className="font-normal text-muted-foreground">(optional)</span>
                </label>
                <input
                  id="google-oauth-client-secret"
                  aria-label="Google OAuth Client Secret"
                  type="password"
                  value={clientSecretInput}
                  onChange={(event) => setClientSecretInput(event.target.value)}
                  placeholder={
                    oauthConfig?.source === "custom" && oauthConfig.hasClientSecret
                      ? `Saved in ${secretStoreShort} · paste to replace`
                      : "GOCSPX-… (required by some Google Desktop clients)"
                  }
                  autoComplete="off"
                  className="h-8 rounded-lg border border-hairline bg-background px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/50"
                />
              </div>

              <div className="mt-0.5 flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="xs"
                  variant="secondary"
                  disabled={oauthConfigBusy || !clientIdInput.trim()}
                  className="h-7 rounded-full px-3"
                >
                  {oauthConfigBusy && <ProcessingMark tone="current" decorative className="size-3" />}
                  Save client
                </Button>
                {oauthConfig?.hasCustomSaved && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={oauthConfigBusy}
                    onClick={onClearOAuthConfig}
                    className="h-7 rounded-full px-3 text-muted-foreground hover:text-destructive"
                  >
                    Remove custom client
                  </Button>
                )}
              </div>
            </form>
          )}
        </div>
      )}
      */}
    </div>
  );
}

/** MCP server connection card rendered inside the plugin detail Accounts tab for MCP-backed plugins. */
function PluginMcpCard({
  item,
  mcpRow,
  mcpStatus,
  busy,
  error,
  onAdd,
  onSignIn,
  onSignOut,
  onCheck,
  onConfigureMcp,
}: {
  item: CatalogItem;
  mcpRow: McpServerRow | null;
  mcpStatus?: McpStatus | "checking";
  busy: boolean;
  error: string | null;
  onAdd: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onCheck: () => void;
  onConfigureMcp: () => void;
}) {
  const auth = mcpRow?.auth ?? item.mcp?.auth ?? "oauth";
  const target = mcpRow?.target ?? item.mcp?.target ?? "";
  const isChecking = mcpStatus === "checking";
  const isConnected =
    !!mcpRow &&
    !mcpRow.off &&
    (mcpStatus !== undefined && mcpStatus !== "checking"
      ? mcpStatus.state === "connected"
      : mcpRow.auth === "none" || mcpRow.hasSecret);
  const needsSignIn =
    !!mcpRow &&
    !mcpRow.off &&
    (mcpStatus !== undefined && mcpStatus !== "checking"
      ? mcpStatus.state === "needsSignIn"
      : mcpRow.auth === "oauth" && !mcpRow.hasSecret);

  const statusLabel = busy
    ? "CONNECTING…"
    : isChecking
      ? "CHECKING…"
      : !mcpRow
        ? "NOT CONFIGURED"
        : mcpRow.off
          ? "DISABLED"
          : isConnected
            ? "CONNECTED"
            : needsSignIn
              ? "NEEDS SIGN-IN"
              : mcpStatus && mcpStatus.state === "unreachable"
                ? "UNREACHABLE"
                : "CONFIGURED";

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-hairline bg-veil-card/40 p-4" data-testid="plugin-mcp-card">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-foreground">{mcpRow?.name ?? item.mcp?.name ?? item.name}</span>
        <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
          {AUTH_LABELS[auth]}
        </span>
        <span
          data-testid="plugin-mcp-status"
          className={cn(
            "rounded px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide",
            isConnected
              ? "bg-add/15 text-add"
              : needsSignIn
                ? "bg-warning/15 text-warning"
                : "bg-veil-raised text-faint",
          )}
        >
          {statusLabel}
        </span>
      </div>

      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
        <p>Used for: MCP server{mcpRow ? ` (${agentsLabel(mcpRow.agents)})` : " (Claude Code, Codex)"}</p>
        {target && <p className="truncate font-mono text-2xs">Endpoint: {target}</p>}
        {mcpStatus && mcpStatus !== "checking" && mcpStatus.state === "unreachable" && (
          <p className="text-2xs text-warning">{mcpStatus.detail}</p>
        )}
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="mt-1 flex flex-wrap items-center gap-2">
        {mcpRow ? (
          <>
            {mcpRow.auth === "oauth" && (needsSignIn || !mcpRow.hasSecret) && (
              <button
                type="button"
                disabled={busy}
                onClick={onSignIn}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
              >
                {busy && <ProcessingMark tone="current" decorative className="size-3" />}
                Sign in
              </button>
            )}
            {mcpRow.auth === "oauth" && mcpRow.hasSecret && (
              <button
                type="button"
                disabled={busy}
                onClick={onSignOut}
                className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
              >
                Sign out
              </button>
            )}
            {!mcpRow.off && (
              <button
                type="button"
                disabled={busy || isChecking}
                onClick={onCheck}
                className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
              >
                {isChecking ? "Checking…" : "Check"}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onConfigureMcp}
              className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              Edit MCP…
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onAdd}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              {busy && <ProcessingMark tone="current" decorative className="size-3" />}
              {busy ? "Connecting…" : "Connect MCP server"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onConfigureMcp}
              className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              Configure MCP…
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** Bordered API-key provider card (e.g. ncbi, openalex, openfda) shown in the Accounts tab. */
function PluginApiKeyCard({
  spec,
  saved,
  busy,
  onSave,
  onRemove,
}: {
  spec: PluginApiKeySpec;
  saved: PluginApiKeyAccount | undefined;
  busy: boolean;
  onSave: (providerId: string, apiKey: string) => Promise<boolean>;
  onRemove: (providerId: string) => void;
}) {
  const [draftKey, setDraftKey] = useState("");
  const connected = !!saved;

  const submit = async () => {
    const trimmed = draftKey.trim();
    if (!trimmed || busy) return;
    const ok = await onSave(spec.providerId, trimmed);
    if (ok) setDraftKey("");
  };

  return (
    <div
      data-testid={`plugin-apikey-card-${spec.providerId}`}
      className="flex flex-col gap-4 rounded-xl border border-hairline bg-veil-card/40 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">{spec.label}</span>
          <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
            API KEY
          </span>
          {connected && (
            <span className="rounded bg-add/15 px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-add">
              CONNECTED
            </span>
          )}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{spec.summary}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{spec.instructions}</p>
        <button
          type="button"
          onClick={() => openExternalLink(spec.getKeyUrl)}
          className="inline-flex w-fit items-center gap-1 text-xs font-medium text-accent outline-none hover:underline focus-visible:underline"
        >
          <span>Get API key</span>
          <ExternalLink aria-hidden className="size-3" />
        </button>
        <p className="text-xs text-faint">Domains: {spec.domains.join(", ")}</p>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {connected ? (
          <>
            <span className="rounded-full border border-hairline bg-veil-raised/60 px-3 py-1 font-mono text-xs text-muted-foreground">
              {saved.maskedKey}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => onRemove(spec.providerId)}
              className="inline-flex h-8 items-center rounded-full border border-hairline bg-transparent px-3.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              Sign out
            </button>
          </>
        ) : (
          <>
            <input
              type="password"
              value={draftKey}
              onChange={(event) => setDraftKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submit();
                }
              }}
              placeholder="Paste key"
              aria-label={`Paste ${spec.label} API key`}
              disabled={busy}
              className="h-8 w-40 rounded-full border border-hairline bg-background/60 px-3 text-xs text-foreground placeholder:text-faint outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/30 disabled:opacity-50"
            />
            <Button
              size="sm"
              disabled={busy || !draftKey.trim()}
              onClick={() => void submit()}
              className="h-8 rounded-full px-3.5 text-xs font-medium"
            >
              {busy ? "Saving…" : "Sign in"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** Modal showing full SKILL.md command documentation when clicking any command row. */
function PluginCommandModal({
  item,
  detail,
  cmd,
  onClose,
}: {
  item: CatalogItem;
  detail: ResolvedPluginDetail;
  cmd: PluginCommand;
  onClose: () => void;
}) {
  const doc = useMemo(() => resolveCommandModalDoc(item, detail, cmd), [item, detail, cmd]);
  const description = doc.description ?? cmd.description;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[44rem]"
        overlayClassName="bg-(--scrim) backdrop-blur-[2px]"
        data-testid="plugin-command-modal"
        className="flex max-h-[82vh] flex-col overflow-hidden rounded-2xl border border-hairline bg-popover p-0 shadow-2xl"
      >
        <header className="shrink-0 border-b border-hairline px-6 pt-5 pb-4">
          <div className="flex items-start justify-between gap-4">
            <DialogTitle className="font-mono text-base font-semibold text-foreground">
              {cmd.command}
            </DialogTitle>
            <button
              type="button"
              aria-label="Close command details"
              onClick={onClose}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-hairline bg-transparent text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X aria-hidden className="size-4" />
            </button>
          </div>
          <DialogDescription className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
            {description}
          </DialogDescription>
        </header>

        <div className="plugin-command-doc min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin">
          <PluginDocContent text={doc.markdown} iconOnlyCopy />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** In-page plugin detail screen with breadcrumb, prompts, Overview/Accounts/Skills/Permissions tabs, context usage, and three-dot Disable/Remove menu. */
function PluginDetailPage({
  item,
  initialTab,
  added,
  disabled,
  accounts,
  oauthConfig,
  oauthConfigBusy,
  signingIn,
  authError,
  apiKeyAccounts,
  apiKeyBusyProvider,
  apiKeyError,
  mcpRow,
  mcpStatus,
  mcpBusy,
  mcpError,
  onBack,
  onAdd,
  onToggleDisable,
  onRemove,
  onSignIn,
  onSetAccountLabel,
  onSignOutAccount,
  onSaveOAuthConfig,
  onClearOAuthConfig,
  onSaveApiKey,
  onRemoveApiKey,
  onMcpSignIn,
  onMcpSignOut,
  onMcpCheck,
  onConfigureMcp,
  onInstallFromGit,
  onSelectPrompt,
}: {
  item: CatalogItem;
  initialTab: PluginDetailTab;
  added: boolean;
  disabled: boolean;
  accounts: readonly GooglePluginAccount[];
  oauthConfig: GoogleOAuthConfig | null;
  oauthConfigBusy: boolean;
  signingIn: boolean;
  authError: string | null;
  apiKeyAccounts: readonly PluginApiKeyAccount[];
  apiKeyBusyProvider: string | null;
  apiKeyError: string | null;
  mcpRow: McpServerRow | null;
  mcpStatus?: McpStatus | "checking";
  mcpBusy: boolean;
  mcpError: string | null;
  onBack: () => void;
  onAdd: () => void;
  onToggleDisable: () => void;
  onRemove: () => void;
  onSignIn: () => void;
  onSetAccountLabel: (email: string, label: string) => void;
  onSignOutAccount: (email: string) => void;
  onSaveOAuthConfig: (clientId: string, clientSecret: string | null) => Promise<boolean>;
  onClearOAuthConfig: () => void;
  onSaveApiKey: (providerId: string, apiKey: string) => Promise<boolean>;
  onRemoveApiKey: (providerId: string) => void;
  onMcpSignIn: () => void;
  onMcpSignOut: () => void;
  onMcpCheck: () => void;
  onConfigureMcp: () => void;
  onInstallFromGit: () => void;
  onSelectPrompt: (prompt: string) => void;
}) {
  const [subTab, setSubTab] = useState<PluginDetailTab>(initialTab);
  const [commandsOpen, setCommandsOpen] = useState(true);
  const [agentsOpen, setAgentsOpen] = useState(true);
  const [rulesOpen, setRulesOpen] = useState(true);
  const [hooksOpen, setHooksOpen] = useState(true);
  const [uiPluginsOpen, setUiPluginsOpen] = useState(true);
  const [mcpServersOpen, setMcpServersOpen] = useState(true);
  const [skillsBreakdownOpen, setSkillsBreakdownOpen] = useState(false);
  const [rulesBreakdownOpen, setRulesBreakdownOpen] = useState(false);
  const [mcpBreakdownOpen, setMcpBreakdownOpen] = useState(false);
  const [expandedMcpServers, setExpandedMcpServers] = useState<Record<string, boolean>>({});
  const [activeCommandModal, setActiveCommandModal] = useState<PluginCommand | null>(null);
  const [expandedRuleName, setExpandedRuleName] = useState<string | null>(null);

  const detail = useMemo(() => resolvePluginDetail(item), [item]);
  const openCommandByName = (rawName: string, fallbackDescription: string) => {
    const normalized = rawName.trim().replace(/^\//, "").toLowerCase();
    const matched = detail.commands.find(
      (entry) => entry.command.replace(/^\//, "").toLowerCase() === normalized,
    );
    if (matched) {
      setActiveCommandModal(matched);
      return;
    }
    setActiveCommandModal({
      command: rawName.trim().startsWith("/") ? rawName.trim() : `/${rawName.trim()}`,
      description: fallbackDescription,
      tokens: 180,
    });
  };
  const hasMcpTab = detail.mcpServers.length > 0 || !!mcpRow;
  const hasRemoteMcp = detail.mcpServers.some(
    (server) => server.url.startsWith("http://") || server.url.startsWith("https://"),
  );
  const hasAccountsTab =
    !!detail.auth ||
    item.name === "gemini-api" ||
    (added && (hasRemoteMcp || detail.apiKeys.length > 0)) ||
    !!mcpRow ||
    (!!mcpError && (hasRemoteMcp || !!item.mcp)) ||
    initialTab === "accounts";
  const hasSkillsTab = detail.commands.length > 0;
  const hasAgentsTab = detail.agents.length > 0;
  const hasRulesTab = detail.rules.length > 0;
  const hasHooksTab = detail.hooks.length > 0;
  const hasUiPluginsTab = detail.uiPlugins.length > 0;
  const hasPermissionsTab =
    !!detail.auth || item.name === "gemini-api" || (added && (hasMcpTab || detail.apiKeys.length > 0));
  const showDeveloper =
    !GOOGLE_WORKSPACE_PLUGIN_NAMES.has(item.name) &&
    !SCIENCE_PLUGIN_NAMES.has(item.name) &&
    !!detail.developer;
  const skillPctNum = (detail.skillTokens / CONTEXT_TOKEN_BUDGET) * 100;
  const rulePctNum = (detail.ruleTokens / CONTEXT_TOKEN_BUDGET) * 100;
  const mcpPctNum = (detail.mcpTokens / CONTEXT_TOKEN_BUDGET) * 100;
  const totalPctNum = (detail.totalTokens / CONTEXT_TOKEN_BUDGET) * 100;
  const skillPctLabel = skillPctNum.toFixed(1);
  const rulePctLabel = rulePctNum.toFixed(1);
  const mcpPctLabel = mcpPctNum.toFixed(1);
  const totalPctLabel = totalPctNum.toFixed(1);
  const hasNoSignInMcp = !detail.auth && detail.mcpServers.some((server) => server.noSignInNeeded);

  const tabs = useMemo(
    () =>
      ([
        ["overview", "Overview"],
        ...(hasAccountsTab ? ([["accounts", "Accounts"]] as const) : []),
        ...(hasSkillsTab ? ([["skills", "Skills"]] as const) : []),
        ...(hasMcpTab ? ([["mcp", "MCP"]] as const) : []),
        ...(hasAgentsTab ? ([["agents", "Agents"]] as const) : []),
        ...(hasRulesTab ? ([["rules", "Rules"]] as const) : []),
        ...(hasHooksTab ? ([["hooks", "Hooks"]] as const) : []),
        ...(hasPermissionsTab ? ([["permissions", "Permissions"]] as const) : []),
        ...(hasUiPluginsTab ? ([["ui-plugins", "UI Plugins"]] as const) : []),
      ] as const),
    [hasAccountsTab, hasSkillsTab, hasMcpTab, hasAgentsTab, hasRulesTab, hasHooksTab, hasUiPluginsTab, hasPermissionsTab],
  );

  return (
    <div className="flex flex-col" data-testid="plugin-detail-page">
      {/* Top breadcrumb bar */}
      <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs">
        <button
          type="button"
          onClick={onBack}
          className="rounded-md px-1 py-0.5 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Plugins
        </button>
        <span aria-hidden className="text-faint">/</span>
        <span className="font-medium text-foreground">{detail.slug}</span>
      </nav>

      {/* Centered detail body */}
      <div className="mx-auto mt-8 flex w-full max-w-2xl flex-col">
        {/* Header: official brand logo + title on left, Added/Add + three-dot Disable/Remove menu on right */}
        <header className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3.5">
            <PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className={cn("size-11", disabled && "opacity-50")} />
            <h1 className="truncate text-xl font-semibold tracking-tight text-foreground">{item.title}</h1>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {added ? (
              <>
                <span
                  data-testid="plugin-detail-status"
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-hairline bg-veil-raised/80 px-3.5 text-xs font-medium text-muted-foreground"
                >
                  {!disabled && <Check className="size-3.5" aria-hidden />}
                  {disabled ? "Disabled" : "Added"}
                </span>
                <PluginActionsMenu
                  title={item.title}
                  disabled={disabled}
                  onToggleDisable={onToggleDisable}
                  onRemove={onRemove}
                />
              </>
            ) : (
              <Button size="sm" className="h-8 rounded-full px-4 text-xs font-medium" onClick={onAdd}>
                Add
              </Button>
            )}
          </div>
        </header>

        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{item.description}</p>

        {/* Example prompts card (only rendered when the plugin defines suggested prompts) */}
        {detail.prompts.length > 0 && (
          <div className="mt-5 flex flex-col gap-1 rounded-xl border border-hairline bg-transparent px-3 py-3">
            {detail.prompts.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => onSelectPrompt(prompt)}
                className="group/prompt flex w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-left text-sm text-foreground/95 outline-none transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className="size-5" />
                <span className="min-w-0 flex-1">{prompt}</span>
                <ArrowRight
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/prompt:opacity-100 group-focus-visible/prompt:opacity-100"
                />
              </button>
            ))}
          </div>
        )}

        {/* Sub-navigation pills */}
        <div role="tablist" aria-label="Plugin sections" className="mt-6 flex flex-wrap items-center gap-1.5">
          {tabs.map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={subTab === tab}
              onClick={() => setSubTab(tab)}
              className={cn(
                "rounded-full px-3.5 py-1.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
                subTab === tab
                  ? "bg-veil-raised text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {subTab === "overview" && (
          <div className="mt-6 flex flex-col">
            {detail.overviewDoc && (
              <div className="mb-7 flex flex-col" data-testid="plugin-overview-doc">
                {detail.overviewDoc.heroLogo && (
                  <div className="my-6 flex justify-center">
                    <PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className="size-20" />
                  </div>
                )}
                <h2 className="text-xl font-semibold tracking-tight text-foreground">{detail.overviewDoc.heading}</h2>
                <div className="mt-2.5 text-sm leading-relaxed text-foreground/90">
                  <Markdown text={detail.overviewDoc.lead} webLinksOnly remoteImages={false} />
                </div>

                {detail.overviewDoc.sections && detail.overviewDoc.sections.length > 0 && (
                  <div className="flex flex-col">
                    {detail.overviewDoc.sections.map((sec) => (
                      <section key={sec.heading} className="mt-7">
                        <h3 className="text-base font-semibold text-foreground">{sec.heading}</h3>
                        {sec.variant === "warning" ? (
                          <div className="mt-2.5 rounded-lg border border-warning/35 bg-warning/10 px-4 py-3 text-sm leading-relaxed text-foreground/95">
                            <PluginDocContent text={sec.body} iconOnlyCopy />
                          </div>
                        ) : sec.variant === "tip" ? (
                          <div className="mt-2.5 border-l-2 border-add pl-4 py-1 text-sm leading-relaxed text-foreground/90">
                            <p className="mb-1 text-2xs font-semibold uppercase tracking-wide text-add">TIP</p>
                            <PluginDocContent text={sec.body} iconOnlyCopy />
                          </div>
                        ) : sec.variant === "note" ? (
                          <div className="mt-2.5 border-l-2 border-accent pl-4 py-1 text-sm leading-relaxed text-foreground/90">
                            <p className="mb-1 text-2xs font-semibold uppercase tracking-wide text-accent">NOTE</p>
                            <PluginDocContent text={sec.body} iconOnlyCopy />
                          </div>
                        ) : (
                          <div className="mt-2.5 text-sm leading-relaxed text-foreground/90">
                            <PluginDocContent text={sec.body} iconOnlyCopy />
                          </div>
                        )}
                      </section>
                    ))}
                  </div>
                )}

                {detail.overviewDoc.commandRefTable && detail.overviewDoc.commandRefTable.length > 0 && (
                  <section className="mt-7">
                    <h3 className="text-base font-semibold text-foreground">📖 Command Reference</h3>
                    <div className="mt-3 overflow-hidden rounded-lg border border-hairline">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr className="border-b border-hairline bg-veil-card/30">
                            <th className="w-[34%] px-4 py-3 text-xs font-semibold text-foreground">Command</th>
                            <th className="px-4 py-3 text-xs font-semibold text-foreground">Description</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-hairline">
                          {detail.overviewDoc.commandRefTable.map((row) => (
                            <tr
                              key={row.command}
                              onClick={() => openCommandByName(row.command, row.description)}
                              className="cursor-pointer transition-colors hover:bg-surface-hover/60"
                            >
                              <td className="px-4 py-3 align-top">
                                <button
                                  type="button"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openCommandByName(row.command, row.description);
                                  }}
                                  className="inline-block rounded bg-veil-raised px-2 py-0.5 font-mono text-xs text-accent outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                                >
                                  {row.command}
                                </button>
                              </td>
                              <td className="px-4 py-3 align-top text-sm leading-relaxed text-foreground/90 [&_.prose-chat_p:first-child]:mt-0! [&_.prose-chat_p:last-child]:mb-0!">
                                <Markdown text={row.description} webLinksOnly remoteImages={false} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                {(detail.overviewDoc.skillsTable?.length || detail.overviewDoc.mcpServerSummary) && (
                  <section className="mt-7">
                    <h3 className="text-base font-semibold text-foreground">What&apos;s included</h3>

                    {detail.overviewDoc.skillsTable && detail.overviewDoc.skillsTable.length > 0 && (
                      <div className="mt-3.5">
                        <h4 className="text-sm font-semibold text-foreground">Skills</h4>
                        <div className="mt-3 overflow-hidden rounded-lg border border-hairline">
                          <table className="w-full border-collapse text-left text-sm">
                            <thead>
                              <tr className="border-b border-hairline bg-veil-card/30">
                                <th className="w-[34%] px-4 py-3 text-xs font-semibold text-foreground">Skill</th>
                                <th className="px-4 py-3 text-xs font-semibold text-foreground">Description</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-hairline">
                              {detail.overviewDoc.skillsTable.map((row) => (
                                <tr
                                  key={row.skill}
                                  onClick={() => openCommandByName(row.skill, row.description)}
                                  className="cursor-pointer transition-colors hover:bg-surface-hover/60"
                                >
                                  <td className="px-4 py-3.5 align-top">
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        openCommandByName(row.skill, row.description);
                                      }}
                                      className="inline-block rounded bg-veil-raised px-2 py-0.5 font-mono text-xs text-accent outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                                    >
                                      {row.skill}
                                    </button>
                                  </td>
                                  <td className="px-4 py-3.5 align-top text-sm leading-relaxed text-foreground/90 [&_.prose-chat_p:first-child]:mt-0! [&_.prose-chat_p:last-child]:mb-0!">
                                    <Markdown text={row.description} webLinksOnly remoteImages={false} />
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {detail.overviewDoc.mcpServerSummary && (
                      <div className="mt-6">
                        <h4 className="text-sm font-semibold text-foreground">MCP server</h4>
                        <div className="mt-2.5 text-sm leading-relaxed text-foreground/90">
                          <Markdown text={detail.overviewDoc.mcpServerSummary} webLinksOnly remoteImages={false} />
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {detail.overviewDoc.prerequisites && (
                  <section className="mt-7">
                    <h3 className="text-base font-semibold text-foreground">Prerequisites</h3>
                    <div className="mt-2.5 text-sm leading-relaxed text-foreground/90">
                      <Markdown text={detail.overviewDoc.prerequisites} webLinksOnly remoteImages={false} />
                    </div>
                  </section>
                )}

                {detail.overviewDoc.examplePrompts && detail.overviewDoc.examplePrompts.length > 0 && (
                  <section className="mt-7">
                    <h3 className="text-base font-semibold text-foreground">Example prompts</h3>
                    <ul className="mt-2.5 flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-foreground/90">
                      {detail.overviewDoc.examplePrompts.map((prompt) => (
                        <li key={prompt}>
                          <Markdown text={prompt} webLinksOnly remoteImages={false} />
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {detail.overviewDoc.resources && detail.overviewDoc.resources.length > 0 && (
                  <section className="mt-7">
                    <h3 className="text-base font-semibold text-foreground">Resources</h3>
                    <ul className="mt-2.5 flex list-disc flex-col gap-2 pl-5 text-sm">
                      {detail.overviewDoc.resources.map((res) => (
                        <li key={res.url} className="text-foreground/90">
                          <button
                            type="button"
                            onClick={() => openExternalLink(res.url)}
                            className="inline-flex items-center gap-1.5 text-left text-accent outline-none hover:underline focus-visible:underline"
                          >
                            {res.kind === "github" && <Github aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
                            <span>{res.label}</span>
                            <ExternalLink aria-hidden className="size-3.5 shrink-0 opacity-75" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {detail.overviewDoc.footerNote && (
                  <div className="mt-6 text-sm text-muted-foreground">
                    <Markdown text={detail.overviewDoc.footerNote} webLinksOnly remoteImages={false} />
                  </div>
                )}
              </div>
            )}

            {/* Collapsible Commands section */}
            {detail.commands.length > 0 && (
              <section aria-label="Commands">
                <button
                  type="button"
                  aria-expanded={commandsOpen}
                  onClick={() => setCommandsOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">Commands</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.commands.length}
                  </span>
                  {commandsOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {commandsOpen && (
                  <div className="mt-3 flex flex-col gap-1">
                    {detail.commands.map((cmd) => (
                      <button
                        key={cmd.command}
                        type="button"
                        onClick={() => setActiveCommandModal(cmd)}
                        className="-mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-baseline gap-3 rounded-lg px-2 py-1.5 text-left text-sm outline-none transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                      >
                        <span className="shrink-0 font-mono font-semibold text-foreground">{cmd.command}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{cmd.description}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible MCP servers section */}
            {detail.mcpServers.length > 0 && (
              <section className={detail.commands.length > 0 ? "mt-7" : ""} aria-label="MCP servers">
                <button
                  type="button"
                  aria-expanded={mcpServersOpen}
                  onClick={() => setMcpServersOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">MCP servers</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.mcpServers.length}
                  </span>
                  {mcpServersOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {mcpServersOpen && (
                  <div className="mt-3 flex flex-col gap-2.5">
                    {detail.mcpServers.map((server) => (
                      <div key={server.name} className="flex items-baseline gap-3 text-sm">
                        <span className="shrink-0 font-semibold text-foreground">{server.name}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{server.url}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible Agents section */}
            {detail.agents.length > 0 && (
              <section className="mt-7" aria-label="Agents">
                <button
                  type="button"
                  aria-expanded={agentsOpen}
                  onClick={() => setAgentsOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">Agents</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.agents.length}
                  </span>
                  {agentsOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {agentsOpen && (
                  <div className="mt-3 flex flex-col gap-3">
                    {detail.agents.map((agent) => (
                      <div key={agent.name} className="flex items-baseline gap-3 text-sm">
                        <span className="shrink-0 font-mono font-semibold text-foreground">{agent.name}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{agent.description}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible Rules section */}
            {detail.rules.length > 0 && (
              <section className="mt-7" aria-label="Rules">
                <button
                  type="button"
                  aria-expanded={rulesOpen}
                  onClick={() => setRulesOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">Rules</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.rules.length}
                  </span>
                  {rulesOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {rulesOpen && (
                  <div className="mt-3 flex flex-col gap-3">
                    {detail.rules.map((rule) => (
                      <div key={rule.name} className="flex items-baseline gap-3 text-sm">
                        <span className="shrink-0 font-mono font-semibold text-foreground">{rule.name}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{rule.description}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible Hooks section */}
            {detail.hooks.length > 0 && (
              <section className="mt-7" aria-label="Hooks">
                <button
                  type="button"
                  aria-expanded={hooksOpen}
                  onClick={() => setHooksOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">Hooks</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.hooks.length}
                  </span>
                  {hooksOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {hooksOpen && (
                  <div className="mt-3 flex flex-col gap-3">
                    {detail.hooks.map((hook) => (
                      <div key={hook.name} className="flex items-baseline gap-2.5 text-sm">
                        <span className="shrink-0 font-mono font-semibold text-foreground">{hook.name}</span>
                        <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground">
                          {hook.event}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{hook.command}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible UI plugins section */}
            {detail.uiPlugins.length > 0 && (
              <section className="mt-7" aria-label="UI plugins">
                <button
                  type="button"
                  aria-expanded={uiPluginsOpen}
                  onClick={() => setUiPluginsOpen((open) => !open)}
                  className="-mx-1.5 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="text-base font-semibold text-foreground">UI plugins</span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-veil-raised px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                    {detail.uiPlugins.length}
                  </span>
                  {uiPluginsOpen ? (
                    <ChevronDown aria-hidden className="size-4 text-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="size-4 text-faint" />
                  )}
                </button>

                {uiPluginsOpen && (
                  <div className="mt-3 flex flex-col gap-3">
                    {detail.uiPlugins.map((panel) => (
                      <div key={panel.name} className="flex items-baseline gap-3 text-sm">
                        <span className="shrink-0 font-semibold text-foreground">{panel.name}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{panel.description}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Multi-segment Context usage bar (shown when plugin is added or on Gemini API reference) */}
            {(added || item.name === "gemini-api") && (
            <section className="mt-8" aria-label="Context usage">
              <h2 className="text-sm font-semibold text-foreground">
                Context usage{" "}
                <span className="font-normal text-muted-foreground">({detail.totalTokens.toLocaleString()} tokens)</span>
              </h2>
              <div className="mt-2.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>Customizations</span>
                <span className="tabular-nums">
                  {detail.totalTokens.toLocaleString()} / {CONTEXT_TOKEN_BUDGET.toLocaleString()} tokens ({totalPctLabel}%)
                </span>
              </div>
              <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-veil-raised">
                {detail.skillTokens > 0 && (
                  <div
                    className="h-full bg-accent transition-all"
                    style={{ width: `${Math.min(100, Math.max(1.5, skillPctNum))}%` }}
                  />
                )}
                {detail.ruleTokens > 0 && (
                  <div
                    className="h-full bg-thinking transition-all"
                    style={{ width: `${Math.min(100 - Math.min(100, skillPctNum), Math.max(1.5, rulePctNum))}%` }}
                  />
                )}
                {detail.mcpTokens > 0 && (
                  <div
                    className="h-full bg-add transition-all"
                    style={{ width: `${Math.min(100 - Math.min(100, skillPctNum + rulePctNum), Math.max(1.5, mcpPctNum))}%` }}
                  />
                )}
              </div>

              {/* Skills breakdown row */}
              {detail.commands.length > 0 && (
                <>
                  <div className="mt-3 flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-2 text-muted-foreground">
                      <span aria-hidden className="size-2 rounded-full bg-accent" />
                      <span>Skills</span>
                      <span className="tabular-nums text-faint">
                        ({detail.skillTokens.toLocaleString()} tokens) {skillPctLabel}%
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setSkillsBreakdownOpen((open) => !open)}
                      className="font-medium text-accent outline-none hover:underline focus-visible:underline"
                    >
                      {skillsBreakdownOpen
                        ? "Hide breakdown"
                        : `Show ${detail.commands.length} ${detail.commands.length === 1 ? "breakdown" : "breakdowns"}`}
                    </button>
                  </div>
                  {skillsBreakdownOpen && (
                    <div className="mt-2 flex flex-col gap-1 rounded-xl border border-hairline bg-veil-card/40 px-2.5 py-2 text-xs">
                      {detail.commands.map((cmd) => (
                        <button
                          key={cmd.command}
                          type="button"
                          onClick={() => setActiveCommandModal(cmd)}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left outline-none transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        >
                          <span className="font-mono text-foreground">{cmd.command}</span>
                          <span className="tabular-nums text-muted-foreground">{cmd.tokens.toLocaleString()} tokens</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* Rules breakdown row */}
              {detail.ruleTokens > 0 && (
                <>
                  <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-2 text-muted-foreground">
                      <span aria-hidden className="size-2 rounded-full bg-thinking" />
                      <span>Rules</span>
                      <span className="tabular-nums text-faint">
                        ({detail.ruleTokens.toLocaleString()} tokens) {rulePctLabel}%
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setRulesBreakdownOpen((open) => !open)}
                      className="font-medium text-accent outline-none hover:underline focus-visible:underline"
                    >
                      {rulesBreakdownOpen
                        ? "Hide breakdown"
                        : `Show ${detail.rules.length} ${detail.rules.length === 1 ? "breakdown" : "breakdowns"}`}
                    </button>
                  </div>
                  {rulesBreakdownOpen && (
                    <div className="mt-2 flex flex-col gap-1.5 rounded-xl border border-hairline bg-veil-card/40 px-3.5 py-2.5 text-xs">
                      {detail.rules.map((rule) => (
                        <div key={rule.name} className="flex items-center justify-between gap-2">
                          <span className="font-mono text-foreground">{rule.name}</span>
                          <span className="tabular-nums text-muted-foreground">{rule.tokens.toLocaleString()} tokens</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* MCP Tools breakdown row */}
              {detail.mcpTokens > 0 && (
                <>
                  <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-2 text-muted-foreground">
                      <span aria-hidden className="size-2 rounded-full bg-add" />
                      <span>Mcp Tools</span>
                      <span className="tabular-nums text-faint">
                        ({detail.mcpTokens.toLocaleString()} tokens) {mcpPctLabel}%
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setMcpBreakdownOpen((open) => !open)}
                      className="font-medium text-accent outline-none hover:underline focus-visible:underline"
                    >
                      {mcpBreakdownOpen
                        ? "Hide breakdown"
                        : `Show ${detail.mcpServers.length} ${detail.mcpServers.length === 1 ? "breakdown" : "breakdowns"}`}
                    </button>
                  </div>
                  {mcpBreakdownOpen && (
                    <div className="mt-2 flex flex-col gap-1.5 rounded-xl border border-hairline bg-veil-card/40 px-3.5 py-2.5 text-xs">
                      {detail.mcpServers.map((server) => (
                        <div key={server.name} className="flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-medium text-foreground">{server.name}</span>
                            <span className="tabular-nums text-muted-foreground">{server.tokens.toLocaleString()} tokens</span>
                          </div>
                          {server.tools.map((tool) => (
                            <div key={tool.name} className="flex items-center justify-between gap-2 pl-3 text-faint">
                              <span className="font-mono">{tool.name}</span>
                              {tool.tokens !== undefined && (
                                <span className="tabular-nums">{tool.tokens.toLocaleString()} tokens</span>
                              )}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
            )}
          </div>
        )}

        {subTab === "accounts" && (
          <div className="mt-5 flex flex-col gap-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Services this plugin connects to on your behalf. Credentials stay on this machine and are only sent to the domains listed.
              {hasMcpTab ? " If you add multiple accounts, MCP servers use the one marked Default." : ""}
            </p>
            {detail.auth ? (
              <PluginAuthCard
                auth={detail.auth}
                pluginTitle={item.title}
                added={added}
                accounts={accounts}
                oauthConfig={oauthConfig}
                oauthConfigBusy={oauthConfigBusy}
                signingIn={signingIn}
                authError={authError}
                onAdd={onAdd}
                onSignIn={onSignIn}
                onSetAccountLabel={onSetAccountLabel}
                onSignOutAccount={onSignOutAccount}
                onSaveOAuthConfig={onSaveOAuthConfig}
                onClearOAuthConfig={onClearOAuthConfig}
              />
            ) : detail.apiKeys.length > 0 ? (
              <div className="flex flex-col gap-3" data-testid="plugin-apikey-accounts">
                {detail.apiKeys.map((spec) => (
                  <PluginApiKeyCard
                    key={spec.providerId}
                    spec={spec}
                    saved={apiKeyAccounts.find((entry) => entry.providerId === spec.providerId)}
                    busy={apiKeyBusyProvider === spec.providerId}
                    onSave={onSaveApiKey}
                    onRemove={onRemoveApiKey}
                  />
                ))}
                {apiKeyError && (
                  <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {apiKeyError}
                  </p>
                )}
              </div>
            ) : item.mcp || mcpRow ? (
              <PluginMcpCard
                item={item}
                mcpRow={mcpRow}
                mcpStatus={mcpStatus}
                busy={mcpBusy}
                error={mcpError}
                onAdd={onAdd}
                onSignIn={onMcpSignIn}
                onSignOut={onMcpSignOut}
                onCheck={onMcpCheck}
                onConfigureMcp={onConfigureMcp}
              />
            ) : hasNoSignInMcp ? (
              <div className="flex flex-col gap-2.5">
                {detail.mcpServers.map((server) => (
                  <div
                    key={server.name}
                    data-testid="plugin-no-signin-card"
                    className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-veil-card/40 p-4"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{server.name}</span>
                      <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                        {server.authBadge ?? "OAUTH"}
                      </span>
                      <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                        NO SIGN-IN NEEDED
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">Used for: {server.name} (MCP)</p>
                    <p className="text-xs text-muted-foreground">Domains: {server.domain}</p>
                    {mcpError && (
                      <p role="alert" className="mt-1 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                        {mcpError}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : detail.mcpServers.length > 0 ? (
              <div className="flex flex-col gap-2.5">
                {detail.mcpServers.map((server) => (
                  <div
                    key={server.name}
                    className="flex flex-col gap-2 rounded-xl border border-hairline bg-veil-card/40 p-4"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{server.name}</span>
                      <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                        {server.authBadge ?? "OAUTH"}
                      </span>
                      <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-faint">
                        NOT CONFIGURED
                      </span>
                    </div>
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      <p>Used for: {server.name} (MCP)</p>
                      <p>Domains: {server.domain}</p>
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onConfigureMcp}
                        className="inline-flex h-7 items-center rounded-full border border-hairline bg-transparent px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        Configure MCP…
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div
                data-testid="plugin-no-signin-card"
                className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-veil-card/40 p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">{detail.slug}</span>
                  <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                    SKILLS
                  </span>
                  <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                    NO SIGN-IN NEEDED
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">Used for: /{detail.slug} (Skills)</p>
                <p className="text-xs text-muted-foreground">
                  Runs locally with no TerminalX account required. Check Overview → Prerequisites for local CLI or API key setup.
                </p>
              </div>
            )}
          </div>
        )}

        {subTab === "agents" && (
          <div className="mt-6 flex flex-col gap-3" data-testid="plugin-agents-tab">
            {detail.agents.map((agent) => (
              <div key={agent.name} className="flex items-baseline gap-3 text-sm">
                <span className="shrink-0 font-mono font-semibold text-foreground">{agent.name}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">{agent.description}</span>
              </div>
            ))}
          </div>
        )}

        {subTab === "hooks" && (
          <div className="mt-6 flex flex-col gap-3" data-testid="plugin-hooks-tab">
            {detail.hooks.map((hook) => (
              <div key={hook.name} className="flex items-baseline gap-2.5 text-sm">
                <span className="shrink-0 font-mono font-semibold text-foreground">{hook.name}</span>
                <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground">
                  {hook.event}
                </span>
                <span className="min-w-0 flex-1 font-mono text-xs text-muted-foreground">{hook.command}</span>
              </div>
            ))}
          </div>
        )}

        {subTab === "ui-plugins" && (
          <div className="mt-6 flex flex-col gap-3" data-testid="plugin-ui-plugins-tab">
            {detail.uiPlugins.map((panel) => (
              <div key={panel.name} className="flex items-baseline gap-3 text-sm">
                <span className="shrink-0 font-semibold text-foreground">{panel.name}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">{panel.description}</span>
              </div>
            ))}
          </div>
        )}

        {subTab === "rules" && (
          <div className="mt-6 flex flex-col gap-2.5" data-testid="plugin-rules-tab">
            {detail.rules.map((rule) => {
              const expanded = expandedRuleName === rule.name;
              return (
                <button
                  key={rule.name}
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedRuleName((cur) => (cur === rule.name ? null : rule.name))}
                  className="flex flex-col rounded-lg px-2 py-2 text-left outline-none transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="flex w-full items-baseline gap-3 text-sm">
                    <span className="shrink-0 font-mono font-semibold text-foreground">{rule.name}</span>
                    {rule.trigger && (
                      <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium text-muted-foreground">
                        {rule.trigger}
                      </span>
                    )}
                    <span className={cn("min-w-0 flex-1 text-muted-foreground", !expanded && "truncate")}>
                      {rule.description}
                    </span>
                  </span>
                  {expanded && (
                    <span className="mt-1 text-xs tabular-nums text-faint">
                      Context budget: {rule.tokens.toLocaleString()} tokens
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {subTab === "skills" && (
          <div className="mt-6 flex flex-col gap-1.5" data-testid="plugin-skills-tab">
            {detail.commands.map((cmd) => (
              <button
                key={cmd.command}
                type="button"
                onClick={() => setActiveCommandModal(cmd)}
                className="-mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-baseline gap-3 rounded-lg px-2 py-2 text-left text-sm outline-none transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <span className="shrink-0 font-mono font-semibold text-foreground">{cmd.command}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{cmd.description}</span>
              </button>
            ))}
            {!detail.overviewDoc && (
              <div className="mt-3 flex items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {item.capabilities.map((cap) => (
                    <span key={cap} className="rounded-full border border-hairline bg-veil-card/60 px-2.5 py-0.5 text-2xs text-muted-foreground">
                      {cap}
                    </span>
                  ))}
                </div>
                <Button size="xs" variant="outline" className="shrink-0 rounded-full" onClick={onInstallFromGit}>
                  <Download className="size-3" aria-hidden /> Install from git…
                </Button>
              </div>
            )}
          </div>
        )}

        {subTab === "mcp" && (
          <div className="mt-6 flex flex-col gap-3" data-testid="plugin-mcp-tab">
            {detail.mcpServers.map((server) => {
              const isOpen = !!expandedMcpServers[server.name];
              const isServerDisabled = disabled || !!mcpRow?.off;
              const isUnreachable = mcpStatus !== undefined && mcpStatus !== "checking" && mcpStatus.state === "unreachable";
              const isNeedsSignIn = mcpStatus !== undefined && mcpStatus !== "checking" && mcpStatus.state === "needsSignIn";
              const dotClass = isServerDisabled
                ? "bg-faint"
                : isUnreachable || isNeedsSignIn
                  ? "bg-warning"
                  : "bg-add";
              const toolCount = server.tools.length;
              const isConfiguredMcpEnabled = !!mcpRow && !mcpRow.off && !disabled;
              const showLiveTools = item.mcp
                ? isConfiguredMcpEnabled && toolCount > 0
                : (added || isConfiguredMcpEnabled || item.name === "gemini-api") && toolCount > 0;
              return (
                <div key={server.name} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2.5 text-sm">
                    <span className="font-semibold text-foreground">{server.name}</span>
                    {showLiveTools ? (
                      <>
                        <span
                          aria-label={isServerDisabled ? "Disabled" : isUnreachable ? "Unreachable" : "Enabled"}
                          className={cn("size-2 rounded-full", dotClass)}
                        />
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() =>
                            setExpandedMcpServers((prev) => ({ ...prev, [server.name]: !prev[server.name] }))
                          }
                          className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          {isOpen ? (
                            <ChevronDown aria-hidden className="size-4" />
                          ) : (
                            <ChevronRight aria-hidden className="size-4" />
                          )}
                          <span>
                            {toolCount} {toolCount === 1 ? "tool" : "tools"} enabled
                          </span>
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 truncate text-muted-foreground">{server.url}</span>
                        {item.mcp && !mcpRow && (
                          <span className="rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs font-medium uppercase tracking-wide text-faint">
                            NOT CONFIGURED
                          </span>
                        )}
                      </>
                    )}
                    {mcpRow ? (
                      <div className="ml-auto flex items-center gap-1.5">
                        {!mcpRow.off && (
                          <button
                            type="button"
                            disabled={mcpBusy || mcpStatus === "checking"}
                            onClick={onMcpCheck}
                            className="inline-flex h-6 items-center rounded-full border border-hairline px-2.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                          >
                            {mcpStatus === "checking" ? "Checking…" : "Check"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={onConfigureMcp}
                          className="inline-flex h-6 items-center rounded-full border border-hairline px-2.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                        >
                          Edit MCP…
                        </button>
                      </div>
                    ) : item.mcp ? (
                      <div className="ml-auto flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={onConfigureMcp}
                          className="inline-flex h-6 items-center rounded-full border border-hairline px-2.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                        >
                          Configure MCP…
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {isOpen && toolCount > 0 && (
                    <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-veil-card/40 px-4 py-3">
                      {server.tools.map((tool) => (
                        <div key={tool.name} className="flex flex-col gap-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs font-semibold text-foreground">{tool.name}</span>
                            {tool.tokens !== undefined && (
                              <span className="text-2xs tabular-nums text-faint">
                                {tool.tokens.toLocaleString()} tokens
                              </span>
                            )}
                          </div>
                          <p className="text-xs leading-relaxed text-muted-foreground">{tool.description}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {mcpError && (
              <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {mcpError}
              </p>
            )}
          </div>
        )}

        {subTab === "permissions" && (
          <div className="mt-6 flex flex-col gap-2" data-testid="plugin-permissions-tab">
            <p className="text-sm font-medium text-muted-foreground">Allowed by you</p>
            <p className="text-sm text-muted-foreground">
              Nothing is always allowed. You&apos;ll be asked before this plugin makes changes.
            </p>
          </div>
        )}

        {/* Footer: Developer (Build with Google), Version, and external Links */}
        <footer className="mt-8 flex flex-wrap items-start justify-between gap-6 border-t border-hairline pt-5">
          <div className="flex flex-wrap items-start gap-10">
            {showDeveloper && (
              <div>
                <p className="text-xs text-muted-foreground">Developer</p>
                {detail.developerUrl ? (
                  <button
                    type="button"
                    onClick={() => openExternalLink(detail.developerUrl!)}
                    className="mt-1 inline-flex items-center gap-1 text-sm font-semibold text-foreground outline-none transition-colors hover:text-accent focus-visible:underline"
                  >
                    <span>{detail.developer}</span>
                    <ExternalLink aria-hidden className="size-3.5 text-muted-foreground" />
                  </button>
                ) : (
                  <p className="mt-1 text-sm font-semibold text-foreground">{detail.developer}</p>
                )}
              </div>
            )}
            <div>
              <p className="text-xs text-muted-foreground">Version</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-foreground">{detail.version}</p>
            </div>
          </div>

          {(detail.websiteUrl || detail.repositoryUrl) && (
            <div>
              <p className="text-xs text-muted-foreground">Links</p>
              <div className="mt-1 flex items-center gap-4">
                {detail.websiteUrl && (
                  <button
                    type="button"
                    onClick={() => openExternalLink(detail.websiteUrl!)}
                    className="inline-flex items-center gap-1 text-sm font-semibold text-foreground outline-none transition-colors hover:text-accent focus-visible:underline"
                  >
                    <span>Website</span>
                    <ExternalLink aria-hidden className="size-3.5 text-muted-foreground" />
                  </button>
                )}
                {detail.repositoryUrl && (
                  <button
                    type="button"
                    onClick={() => openExternalLink(detail.repositoryUrl!)}
                    className="inline-flex items-center gap-1 text-sm font-semibold text-foreground outline-none transition-colors hover:text-accent focus-visible:underline"
                  >
                    <span>Repository</span>
                    <ExternalLink aria-hidden className="size-3.5 text-muted-foreground" />
                  </button>
                )}
              </div>
            </div>
          )}
        </footer>
      </div>

      {activeCommandModal && (
        <PluginCommandModal
          item={item}
          detail={detail}
          cmd={activeCommandModal}
          onClose={() => setActiveCommandModal(null)}
        />
      )}
    </div>
  );
}
