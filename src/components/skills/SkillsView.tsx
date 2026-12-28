import { useEffect, useMemo, useRef, useState } from "react";
import { EllipsisVertical, FileText, Filter, Plus, Puzzle } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { McpPage } from "@/components/settings/McpSettings";
import { McpServerDialog, type McpDialogRequest } from "@/components/settings/McpServerDialog";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Blank, Notice, Page, PageHeader, Row, Rows, Section, StateWord, Toolbar } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { useAccount } from "@/lib/account";
import { errorMessage, skills } from "@/lib/api";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { googlePluginAuth, pluginApiKeys, type GooglePluginAccount, type PluginApiKeyAccount } from "@/lib/googlePluginAuth";
import { invalidateLocalCommands } from "@/lib/localCommands";
import { addMarketplacePlugin, removeMarketplacePlugin, setMarketplacePluginDisabled, useMarketplacePlugins } from "@/lib/marketplacePlugins";
import { checkedOnOpen, mcp, onMcpListing, recommendedAdded, sharingOrganizations, type McpListing, type McpServerRow, type McpStatus, type RecommendedServer } from "@/lib/mcpServers";
import { organizationName } from "@/lib/organizationName";
import { thisComputer } from "@/lib/platform";
import {
  ALL_CATALOG_ITEMS,
  BUILD_WITH_GOOGLE_PLUGIN_NAMES,
  CATALOG,
  DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES,
  SCIENCE_PLUGIN_NAMES,
  getPrimaryPluginCommand,
  resolvePluginDetail,
  type CatalogItem,
} from "@/lib/pluginCatalog";
import { openNewSessionWithPrompt } from "@/lib/sessions";
import type { DiscoveredSkill, SkillSource } from "@/types/skills";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { mcpStanding } from "./PluginAccounts";
import { PluginActionsMenu, PluginDetailPage } from "./PluginDetailPage";
import { PluginGlyph } from "./PluginLogo";
import { SkillPage, skillSourceLabel } from "./SkillPage";
import { SkillsSyncBanner } from "./SkillsSyncBanner";

type AgentFilter = "claude" | "codex" | "both" | null;
type View = "inUse" | "discover";

/** How many of a kind stand on the page before one asks for the rest. */
const SHOWN = 8;

const AGENTS: { value: string; label: string }[] = [{ value: "", label: "Any agent" }, { value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }, { value: "both", label: "Both of them" }];
const SOURCES: { value: string; label: string }[] = [{ value: "", label: "Anywhere" }, { value: "personal", label: "Yours" }, { value: "repo", label: "This project" }, { value: "plugin", label: "A plugin" }, { value: "bundled", label: "Built in" }];

function reaches(skill: DiscoveredSkill, agent: Exclude<AgentFilter, null>) {
  return agent === "both" ? skill.agents.includes("claude") && skill.agents.includes("codex") : skill.agents.includes(agent);
}

/** Which shelf's files could not be written, and why. Kept between visits, so the same reason is said once and not on each. */
const unwritten = new Map<string, string>();

/**
 * Writes the files of the plugins that are on for the agents on this computer, whenever that set changes. Nothing is
 * written on opening the page while there is nothing to write, or to take away again after a failure.
 */
function useRuntimeSync(shelf: string, names: string[], sync: ((names: string[]) => Promise<unknown>) | undefined) {
  const key = [...names].sort().join(",");
  const synced = useRef<string | null>(null);
  useEffect(() => {
    if (typeof sync !== "function") return;
    const first = synced.current === null;
    if (synced.current === key) return;
    synced.current = key;
    if (first && !key && !unwritten.has(shelf)) return;
    void Promise.resolve(sync(key ? key.split(",") : [])).then(() => {
      if (unwritten.delete(shelf) && !unwritten.size) dismissErrorKey("plugin-files");
      invalidateLocalCommands();
    }, (cause) => {
      const reason = errorMessage(cause);
      const said = [...unwritten.values()].includes(reason);
      unwritten.set(shelf, reason);
      if (!said) showError("The agents on this computer don’t have your latest plugin changes", cause, { title: "Couldn’t update the plugins", key: "plugin-files" });
    });
  }, [key]);
}

/** What agents can use here, and what else they could. */
export function SkillsView({ projectPath, initialAgent }: { projectPath: string | null; initialAgent: string | null }) {
  const { status: account } = useAccount();
  const [view, setView] = useState<View>("inUse");
  const [rows, setRows] = useState<DiscoveredSkill[]>([]);
  const [mcpListing, setMcpListing] = useState<McpListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<AgentFilter>(initialAgent === "claude" || initialAgent === "codex" ? initialAgent : null);
  const [source, setSource] = useState<SkillSource | null>(null);
  const [shelf, setShelf] = useState<string>("");
  const [selectedSkill, setSelectedSkill] = useState<DiscoveredSkill | null>(null);
  const [installing, setInstalling] = useState(false);
  const [selectedPlugin, setSelectedPlugin] = useState<{ item: CatalogItem; accounts: boolean } | null>(null);
  const [mcpDialog, setMcpDialog] = useState<McpDialogRequest | null>(null);
  const [pendingMcpPlugin, setPendingMcpPlugin] = useState<string | null>(null);
  const [savedMcpKeys, setSavedMcpKeys] = useState<Record<string, string>>({});
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpStatuses, setMcpStatuses] = useState<Record<string, McpStatus | "checking">>({});
  const marketplaceState = useMarketplacePlugins();
  const [googleAccounts, setGoogleAccounts] = useState<GooglePluginAccount[]>([]);
  const [googleAuthBusy, setGoogleAuthBusy] = useState(false);
  const [googleAuthError, setGoogleAuthError] = useState<string | null>(null);
  const [apiKeyAccounts, setApiKeyAccounts] = useState<PluginApiKeyAccount[]>([]);
  const [apiKeyBusyProvider, setApiKeyBusyProvider] = useState<string | null>(null);
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);

  /** The plugin whose Add is under way, and those added while this page is open: their tick is drawn where it was pressed. */
  const [adding, setAdding] = useState<string | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllSkills, setShowAllSkills] = useState(false);
  const [showAllPlugins, setShowAllPlugins] = useState(false);
  const [mcpOpened, setMcpOpened] = useState(false);
  const [openShelves, setOpenShelves] = useState<ReadonlySet<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);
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

  const on = marketplaceState.added.filter((name) => !marketplaceState.disabled.includes(name));
  const googleOn = ALL_CATALOG_ITEMS.filter((item) => item.auth?.providerId === "google" && on.includes(item.name)).map((item) => item.name);
  useRuntimeSync("google", googleOn, googlePluginAuth?.syncRuntime);
  useRuntimeSync("build-with-google", on.filter((name) => BUILD_WITH_GOOGLE_PLUGIN_NAMES.has(name)), googlePluginAuth?.syncBuildWithGoogleRuntime);
  useRuntimeSync("design", on.filter((name) => DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES.has(name)), googlePluginAuth?.syncDesignCreativeMediaRuntime);
  useRuntimeSync("science", on.filter((name) => SCIENCE_PLUGIN_NAMES.has(name)), googlePluginAuth?.syncScienceRuntime);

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

  useEffect(() => onMcpListing(setMcpListing), []);

  // '/' puts the keyboard in the search. Escape leaves a plugin or a skill; the search clears itself.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("[role='dialog']")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editable = !!target?.closest("input, textarea, select, [contenteditable='true']");
      const inside = selectedPlugin || selectedSkill;
      if (event.key === "/" && !editable && !inside) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === "Escape" && inside) {
        event.preventDefault();
        setSelectedPlugin(null);
        setSelectedSkill(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedPlugin, selectedSkill]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return rows.filter((skill) => (!agent || reaches(skill, agent)) && (!source || skill.source === source)
      && (!needle || `${skill.name} ${skill.description} ${skill.sourceLabel}`.toLocaleLowerCase().includes(needle)));
  }, [rows, agent, source, query]);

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
        setSelectedPlugin({ item, accounts: true });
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
      setSelectedPlugin({ item, accounts: true });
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
    setFresh((now) => new Set(now).add(item.name));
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
        setSelectedPlugin({ item, accounts: true });
      }
      setAdding(item.name);
      void installMcpPreset(item, item.mcp).finally(() => setAdding(null));
      return;
    }

    addMarketplacePlugin(item.name);
    // For Google OAuth plugins, launch real loopback Google OAuth automatically when no Google account is connected yet.
    if (item.auth?.providerId === "google" && googleAccounts.length === 0) {
      setSelectedPlugin({ item, accounts: true });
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

  const matches = (item: CatalogItem, needle: string) =>
    !needle || `${item.title} ${item.description} ${item.provider} ${item.slug ?? ""} ${item.capabilities.join(" ")}`.toLocaleLowerCase().includes(needle);
  const shelves = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return CATALOG
      .filter((category) => !shelf || category.id === shelf)
      .map((category) => ({ ...category, items: category.title.toLocaleLowerCase().includes(needle) ? category.items : category.items.filter((item) => matches(item, needle)) }))
      .filter((category) => category.items.length > 0);
  }, [query, shelf]);

  const addedPlugins = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    // What an agent or a source narrows is the skills on disk; a plugin from the catalogue is in every agent.
    if (agent || (source && source !== "plugin")) return [];
    return ALL_CATALOG_ITEMS.filter((item) => marketplaceState.added.includes(item.name) && matches(item, needle));
  }, [marketplaceState.added, query, agent, source]);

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

  const dialogs = (
    <>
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
              if (savedKey) setSavedMcpKeys((prev) => ({ ...prev, [pendingMcpPlugin]: savedKey }));
              addMarketplacePlugin(pendingMcpPlugin);
              setPendingMcpPlugin(null);
            }
            if (savedKey) checkMcpServer(savedKey);
          }}
        />
      )}
    </>
  );

  if (selectedSkill) return <div className="contents" data-testid="customizations-view"><SkillPage skill={selectedSkill} onBack={() => setSelectedSkill(null)} /></div>;

  if (selectedPlugin) {
    const current = selectedPlugin.item;
    const row = findMatchingMcpServer(current) ?? null;
    return (
      <div className="contents" data-testid="customizations-view">
        <PluginDetailPage
          key={current.name}
          item={current}
          accountsFirst={selectedPlugin.accounts}
          added={isCatalogAdded(current)}
          adding={adding === current.name}
          disabled={isCatalogDisabled(current)}
          accounts={current.auth?.providerId === "google" ? googleAccounts : []}
          signingIn={googleAuthBusy}
          authError={googleAuthError}
          apiKeyAccounts={apiKeyAccounts}
          apiKeyBusyProvider={apiKeyBusyProvider}
          apiKeyError={apiKeyError}
          mcpRow={row}
          mcpStatus={row ? mcpStatuses[row.key] : undefined}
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
          onSaveApiKey={handleSaveApiKey}
          onRemoveApiKey={(providerId) => void handleRemoveApiKey(providerId)}
          onMcpSignIn={() => row && void startMcpSignIn(row)}
          onMcpSignOut={() => row && void startMcpSignOut(row)}
          onMcpCheck={() => row && checkMcpServer(row.key)}
          onConfigureMcp={() => openCatalogMcp(current)}
          onSelectPrompt={(prompt) => openNewSessionWithPrompt(`/${getPrimaryPluginCommand(current)} ${prompt}`, projectPath ? { projectPath } : undefined)}
        />
        {dialogs}
      </div>
    );
  }

  const pluginSkills = filtered.filter((skill) => skill.source === "plugin");
  const ownSkills = filtered.filter((skill) => skill.source !== "plugin");
  const serverMatches = agent || source ? [] : mcpServers.filter((server) => `${server.name} ${server.target}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const inUseCount = filtered.length + addedPlugins.length + serverMatches.length;
  const discoverCount = shelves.reduce((sum, category) => sum + category.items.length, 0);
  const searching = !!query.trim();
  const nothingHere = !rows.length && !marketplaceState.added.length && !mcpServers.length;
  const clear = () => {
    setQuery("");
    setAgent(null);
    setSource(null);
    setShelf("");
  };

  /** A plugin of the catalogue as a row: Add where it is not here yet, and in that place its tick once it is. */
  const pluginRow = (item: CatalogItem, inUse: boolean) => {
    const added = isCatalogAdded(item);
    const off = added && isCatalogDisabled(item);
    const server = added ? findMatchingMcpServer(item) : undefined;
    const needsSignIn = !off && ((item.auth?.providerId === "google" && added && googleAccounts.length === 0) || (!!server && mcpStanding(server, mcpStatuses[server.key]).needsSignIn));
    return (
      <Row
        key={item.name}
        lead={<PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className={off ? "size-6! opacity-50" : "size-6!"} />}
        title={item.title}
        note={<span title={item.description}>{item.description}</span>}
        onOpen={() => setSelectedPlugin({ item, accounts: needsSignIn })}
        muted={off}
        state={!added ? null : off ? <StateWord tone="neutral">Off</StateWord> : needsSignIn ? <StateWord tone="attention">Needs sign-in</StateWord> : !inUse && <InUseWord fresh={fresh.has(item.name)} />}
        keepActions={!added}
        actions={added
          ? <PluginActionsMenu title={item.title} disabled={off} onToggleDisable={() => handleToggleDisablePlugin(item)} onRemove={() => handleRemovePlugin(item)} />
          : <Button variant="secondary" size="xs" busy={adding === item.name} aria-label={`Add ${item.title}`} onClick={() => handleAddPlugin(item)}>Add</Button>}
      />
    );
  };
  const skillRow = (skill: DiscoveredSkill) => (
    <Row
      key={skill.dirPath}
      data-testid="skill-row"
      lead={skill.source === "plugin" ? <Puzzle aria-hidden /> : <FileText aria-hidden />}
      title={skill.name}
      note={<span title={skill.description}>{skill.description}</span>}
      onOpen={() => setSelectedSkill(skill)}
      meta={<span className="flex items-center gap-2"><span data-testid="skill-source">{skillSourceLabel(skill)}</span><span className="flex items-center gap-1">{skill.agents.map((id) => <AgentMark key={id} id={id} className="size-3.5" />)}</span></span>}
    />
  );
  const more = (label: string, hidden: number, onPress: () => void) => hidden > 0 && <Button variant="ghost" size="sm" className="mt-1" onClick={onPress}>Show {hidden} more {label}</Button>;

  return (
    <div className="contents" data-testid="customizations-view">
      <Page>
        <PageHeader
          title="Plugins"
          lead={loading || nothingHere ? "Skills, plugins and MCP servers give agents more to work with." : `${inWords([[rows.length, "skill"], [marketplaceState.added.length, "plugin"], [mcpServers.length, "MCP server"]])} in use here.`}
          actions={<>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="More for plugins"><EllipsisVertical /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end"><DropdownMenuItem disabled={loading} onSelect={() => setRefresh((value) => value + 1)}>Look again for skills</DropdownMenuItem></DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button variant="secondary"><Plus aria-hidden /> Add your own</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setInstalling(true)}>A skill from git…</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setMcpDialog({ kind: "add" })}>An MCP server…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>}
        />

        <Toolbar
          search={query}
          onSearch={setQuery}
          searchRef={searchRef}
          searchLabel="Search plugins"
          placeholder="Search plugins and skills"
          onClear={clear}
          filters={view === "inUse" ? [
            ...(agent ? [{ id: "agent", label: AGENTS.find((option) => option.value === agent)!.label, onRemove: () => setAgent(null) }] : []),
            ...(source ? [{ id: "source", label: `From: ${SOURCES.find((option) => option.value === source)!.label.toLowerCase()}`, onRemove: () => setSource(null) }] : []),
          ] : shelf ? [{ id: "shelf", label: CATALOG.find((category) => category.id === shelf)!.title, onRemove: () => setShelf("") }] : []}
        >
          <Segmented<View>
            aria-label="What to show"
            className="h-8"
            value={view}
            onChange={setView}
            options={[
              { value: "inUse", label: searching ? `In use here ${inUseCount}` : "In use here", "aria-label": "In use here" },
              { value: "discover", label: searching ? `Discover ${discoverCount}` : "Discover", "aria-label": "Discover" },
            ]}
          />
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button variant="secondary"><Filter aria-hidden /> Filter</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              {view === "inUse" ? <>
                <DropdownMenuLabel>Skills read by</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={agent ?? ""} onValueChange={(next) => setAgent((next || null) as AgentFilter)}>
                  {AGENTS.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>From</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={source ?? ""} onValueChange={(next) => setSource((next || null) as SkillSource | null)}>
                  {SOURCES.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </> : (
                <DropdownMenuRadioGroup value={shelf} onValueChange={setShelf}>
                  <DropdownMenuRadioItem value="">Everything</DropdownMenuRadioItem>
                  {CATALOG.map((category) => <DropdownMenuRadioItem key={category.id} value={category.id}>{category.title}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </Toolbar>

        {view === "discover" ? (
          <div className="flex flex-col gap-8" data-testid="plugins-discover">
            {shelves.map((category) => {
              const open = searching || !!shelf || openShelves.has(category.id) || category.items.length <= category.preview + 1;
              const shown = open ? category.items : category.items.slice(0, category.preview);
              return (
                <Section key={category.id} title={category.title} note={category.subtitle}>
                  <Rows label={category.title}>{shown.map((item) => pluginRow(item, false))}</Rows>
                  {more(`in ${category.title}`, category.items.length - shown.length, () => setOpenShelves((now) => new Set(now).add(category.id)))}
                </Section>
              );
            })}
            {shelves.length === 0 && <NoMatch here="Nothing in Discover matches." there={inUseCount} label="Show what is in use here" onThere={() => setView("inUse")} onClear={clear} />}
          </div>
        ) : (
          <div className="flex flex-col gap-8" data-testid="plugins-in-use">
            {error && <Notice tone="failed" title="Couldn’t read the skill folders" action={<Button variant="secondary" size="sm" onClick={() => setRefresh((value) => value + 1)}>Try again</Button>}>{error}</Notice>}
            {loading && !rows.length && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading skill folders…</p>}
            {!loading && !error && nothingHere && !searching && !agent && !source && (
              <Blank
                icon={Puzzle}
                title={projectPath ? `Nothing added for ${projectPath.split(/[\\/]/).filter(Boolean).pop() ?? "this project"} yet` : `Nothing added on ${thisComputer} yet`}
                action={<Button variant="accent" onClick={() => setView("discover")}>See what there is</Button>}
                secondary={<Button variant="secondary" onClick={() => setInstalling(true)}>Install a skill from git…</Button>}
              >
                A plugin teaches agents a service or a craft: your documents, a design tool, a way of testing. One press adds it.
              </Blank>
            )}
            {!loading && !nothingHere && inUseCount === 0 && <NoMatch here="Nothing in use here matches." there={searching ? discoverCount : 0} label="Show matches in Discover" onThere={() => setView("discover")} onClear={clear} />}

            {addedPlugins.length + pluginSkills.length > 0 && (
              <Section title="Plugins" count={addedPlugins.length + pluginSkills.length}>
                <Rows label="Plugins">
                  {addedPlugins.map((item) => pluginRow(item, true))}
                  {(showAllPlugins || searching ? pluginSkills : pluginSkills.slice(0, SHOWN)).map(skillRow)}
                </Rows>
                {!showAllPlugins && !searching && more("plugins", pluginSkills.length - SHOWN, () => setShowAllPlugins(true))}
              </Section>
            )}
            {(ownSkills.length > 0 || !!projectPath) && (
              <div className={ownSkills.length > 0 ? undefined : "empty:hidden"}>
                <SkillsSyncBanner projectPath={projectPath} refreshKey={refresh} onSynced={() => setRefresh((value) => value + 1)} />
                {ownSkills.length > 0 && (
                  <Section title="Skills" count={ownSkills.length}>
                    <Rows label="Skills">{(showAllSkills || searching ? ownSkills : ownSkills.slice(0, SHOWN)).map(skillRow)}</Rows>
                    {!showAllSkills && !searching && more("skills", ownSkills.length - SHOWN, () => setShowAllSkills(true))}
                  </Section>
                )}
              </div>
            )}
            {(serverMatches.length > 0 || (!searching && !agent && !source && !nothingHere)) && (
              <Section fold title="MCP servers" count={mcpServers.length || undefined} note={serverMatches.map((server) => server.name).join(", ") || "Tools agents can call, set up by you"} onOpenChange={(open) => open && setMcpOpened(true)} data-testid="plugins-mcp">
                {mcpOpened && <McpPage />}
              </Section>
            )}
          </div>
        )}
      </Page>
      {dialogs}
    </div>
  );
}

/** "3 skills, 1 plugin and 2 MCP servers", without what there is none of. */
function inWords(counts: [number, string][]): string {
  const said = counts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}${count === 1 ? "" : "s"}`);
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}` : (said[0] ?? "Nothing");
}

/** "In use", where its Add button was. The tick draws itself for one that was just added. */
function InUseWord({ fresh }: { fresh: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <svg aria-hidden viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={fresh ? "tx-tick size-3.5 text-success" : "size-3.5"}><path pathLength={1} d="M3.5 8.5l3 3 6-7" /></svg>
      In use
    </span>
  );
}

function NoMatch({ here, there, label, onThere, onClear }: { here: string; there: number; label: string; onThere: () => void; onClear: () => void }) {
  return (
    <div role="status" data-testid="plugins-no-match" className="flex flex-col items-center gap-3 py-10 text-center">
      <p className="text-sm text-muted-foreground">{here}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {there > 0 && <Button variant="secondary" size="sm" onClick={onThere}>{label} ({there})</Button>}
        <Button variant="ghost" size="sm" onClick={onClear}>Clear search and filters</Button>
      </div>
    </div>
  );
}
