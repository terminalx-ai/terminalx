import { thisComputer, revealInFileManager } from "@/lib/platform";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  Filter,
  FolderOpen,
  Loader2,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  X,
} from "@/icons";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { AgentMark } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { McpPage } from "@/components/settings/McpSettings";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { errorMessage, fs, skills } from "@/lib/api";
import { AUTH_LABELS, RECOMMENDED } from "@/lib/mcpServers";
import type { DiscoveredSkill, SkillDetail, SkillSource } from "@/types/skills";

type AgentFilter = "claude" | "codex" | "both" | null;
type CustomizationsTab = "marketplace" | "installed";
type InstalledCategory = "all" | "skills" | "plugins" | "mcp";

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
  const [activeTab, setActiveTab] = useState<CustomizationsTab>("installed");
  const [category, setCategory] = useState<InstalledCategory>("all");
  const [rows, setRows] = useState<DiscoveredSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<AgentFilter>(initialAgent === "claude" || initialAgent === "codex" ? initialAgent : null);
  const [source, setSource] = useState<SkillSource | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

  const [pluginsOpen, setPluginsOpen] = useState(true);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [showAllPlugins, setShowAllPlugins] = useState(false);
  const [showAllSkills, setShowAllSkills] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<CustomizationsTab, HTMLButtonElement | null>>({ marketplace: null, installed: null });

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

  const counts = useMemo(
    () => ({
      all: rows.length,
      skills: rows.filter((skill) => skill.source !== "plugin").length,
      plugins: rows.filter((skill) => skill.source === "plugin").length,
      claude: rows.filter((skill) => reaches(skill, "claude")).length,
      codex: rows.filter((skill) => reaches(skill, "codex")).length,
      both: rows.filter((skill) => reaches(skill, "both")).length,
      personal: rows.filter((skill) => skill.source === "personal").length,
      repo: rows.filter((skill) => skill.source === "repo").length,
      plugin: rows.filter((skill) => skill.source === "plugin").length,
      bundled: rows.filter((skill) => skill.source === "bundled").length,
    }),
    [rows],
  );

  // If there are no plugins but there are skills, collapse the empty Plugins section and open Skills & Rules automatically so installed skills lead cleanly.
  useEffect(() => {
    if (!loading && counts.plugins === 0 && counts.skills > 0) {
      setPluginsOpen(false);
      setSkillsOpen(true);
    }
  }, [loading, counts.plugins, counts.skills]);

  // '/' focuses the search bar from anywhere outside inputs/dialogs; Escape clears search or closes the filter popover.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("[role='dialog']")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editable = !!target?.closest("input, textarea, select, [contenteditable='true']");
      if (event.key === "/" && !editable) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === "Escape") {
        if (target === searchRef.current && query) {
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
  }, [query, filtersOpen]);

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

  const browseRecommendations = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return RECOMMENDED;
    return RECOMMENDED.filter((item) =>
      item.title.toLocaleLowerCase().includes(needle)
      || item.description.toLocaleLowerCase().includes(needle)
      || item.target.toLocaleLowerCase().includes(needle),
    );
  }, [query]);

  const activeFilterCount = (agent ? 1 : 0) + (source ? 1 : 0);
  const isGroupedMode = category === "all" && !query.trim() && activeFilterCount === 0;
  const toggleCard = (dirPath: string) => setExpandedPath((current) => (current === dirPath ? null : dirPath));

  return (
    <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin px-6 pt-6 pb-16" data-testid="customizations-view">
      <div className="mx-auto flex w-full max-w-4xl flex-col" data-testid="customizations-column">
        {/* Top bar: Title on left, Marketplace | Installed pill toggle on right */}
        <header className="flex min-h-8 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Customizations</h1>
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
          <div className="mt-6 flex flex-col gap-6" data-testid="customizations-marketplace">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-hairline bg-veil-card/50 p-4">
              <div className="flex min-w-0 items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                  <Sparkles className="size-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-foreground">Install a skill or plugin from Git</h2>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    Preview files, verify executables, and install directly for Claude Code or Codex from any HTTPS repository.
                  </p>
                </div>
              </div>
              <Button variant="outline" size="sm" className="shrink-0 rounded-full px-3.5" onClick={() => setInstalling(true)}>
                <Plus aria-hidden /> Install from git…
              </Button>
            </div>

            <section className="flex flex-col gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Recommended MCP servers</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">Popular Model Context Protocol integrations for coding agents.</p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {browseRecommendations.map((item) => (
                  <div
                    key={item.name}
                    className="flex flex-col justify-between gap-3 rounded-2xl border border-hairline bg-veil-card/50 p-4 transition-colors hover:border-hairline-strong"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
                        <span className="shrink-0 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-faint">{AUTH_LABELS[item.auth]}</span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{item.description}</p>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-hairline pt-2.5">
                      <span className="min-w-0 truncate font-mono text-2xs text-faint">{item.target}</span>
                      <Button
                        size="xs"
                        variant="outline"
                        className="shrink-0 rounded-full"
                        onClick={() => {
                          setActiveTab("installed");
                          setCategory("mcp");
                        }}
                      >
                        <Server className="size-3" aria-hidden /> Configure
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
              {browseRecommendations.length === 0 && (
                <div className="flex flex-col items-start gap-2 py-6 text-left">
                  <p className="text-sm font-medium text-foreground">No matching catalog items</p>
                  <p className="text-xs text-muted-foreground">No catalog items match “{query.trim()}”.</p>
                  <Button variant="outline" size="xs" className="mt-1 rounded-full" onClick={() => setQuery("")}>
                    Clear search
                  </Button>
                </div>
              )}
            </section>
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
                    <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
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
                  {error && <div className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</div>}

                  {loading && !rows.length && (
                    <div className="flex items-center gap-2 py-8 text-xs text-faint">
                      <Loader2 className="size-3.5 animate-spin" /> Reading skill folders…
                    </div>
                  )}

                  {!loading && !error && !rows.length && (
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

                  {!loading && !error && rows.length > 0 && !filtered.length && (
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

                  {!loading && filtered.length > 0 && isGroupedMode && (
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
                              {pluginItems.length}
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
                            {pluginItems.length === 0 ? (
                              <p className="py-2 text-xs text-faint">No plugins installed.</p>
                            ) : (
                              <>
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

                  {!loading && filtered.length > 0 && !isGroupedMode && (
                    <div className="flex flex-col gap-2">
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
          <Loader2 className="size-3.5 animate-spin" /> Reading SKILL.md…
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
