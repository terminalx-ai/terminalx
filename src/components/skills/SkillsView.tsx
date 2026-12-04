import { EmptyView } from "@/components/start/EmptyView";
import { thisComputer, revealInFileManager } from "@/lib/platform";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Download, FileCode2, FolderOpen, Loader2, Plus, Puzzle, RefreshCw, Search, Server, Sparkles } from "@/icons";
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
type CustomizationsTab = "installed" | "browse";
type InstalledCategory = "all" | "skills" | "plugins" | "mcp";

const SOURCE_LABEL: Record<SkillSource, string> = {
  personal: "Personal",
  repo: "Repo",
  plugin: "Plugin",
  bundled: "Bundled",
};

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
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
        active
          ? "border-ring/50 bg-selected font-medium text-foreground"
          : "border-hairline-strong bg-veil-card text-muted-foreground hover:bg-veil-raised hover:text-foreground",
      )}
    >
      {label}
      {count !== undefined && <span className={cn("tabular-nums", active ? "text-muted-foreground" : "text-faint")}>{count}</span>}
    </button>
  );
}

/** Customizations: Installed & Browse views for Skills, Plugins, and MCP servers. */
export function SkillsView({ projectPath, initialAgent }: { projectPath: string | null; initialAgent: string | null }) {
  const [activeTab, setActiveTab] = useState<CustomizationsTab>("installed");
  const [category, setCategory] = useState<InstalledCategory>("all");
  const [rows, setRows] = useState<DiscoveredSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [browseQuery, setBrowseQuery] = useState("");
  const [agent, setAgent] = useState<AgentFilter>(initialAgent === "claude" || initialAgent === "codex" ? initialAgent : null);
  const [source, setSource] = useState<SkillSource | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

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

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return rows.filter((skill) => {
      if (category === "plugins" && skill.source !== "plugin") return false;
      if (category === "skills" && skill.source === "plugin") return false;
      if (agent && !reaches(skill, agent)) return false;
      if (source && skill.source !== source) return false;
      return !needle || skill.name.toLocaleLowerCase().includes(needle) || skill.description.toLocaleLowerCase().includes(needle);
    });
  }, [rows, category, agent, source, query]);

  const browseRecommendations = useMemo(() => {
    const needle = browseQuery.trim().toLocaleLowerCase();
    if (!needle) return RECOMMENDED;
    return RECOMMENDED.filter((item) =>
      item.title.toLocaleLowerCase().includes(needle)
      || item.description.toLocaleLowerCase().includes(needle)
      || item.target.toLocaleLowerCase().includes(needle),
    );
  }, [browseQuery]);

  const selected = filtered.find((skill) => skill.dirPath === selectedPath) ?? filtered[0] ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="customizations-view">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-hairline px-6 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Customizations</h1>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {projectPath
              ? `Installed skills, plugins, and MCP servers for ${projectPath.split("/").pop() ?? "this project"}`
              : `Installed skills, plugins, and MCP servers on ${thisComputer}`}
          </p>
        </div>

        <div role="tablist" aria-label="Customizations tabs" className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "installed"}
            onClick={() => setActiveTab("installed")}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              activeTab === "installed"
                ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Installed
            <span className="tabular-nums text-faint">{rows.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "browse"}
            onClick={() => setActiveTab("browse")}
            className={cn(
              "inline-flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              activeTab === "browse"
                ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Browse
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button variant="accent" size="sm" className="rounded-full px-3.5" onClick={() => setInstalling(true)}>
            <Download aria-hidden /> Install from git…
          </Button>
          <WithTooltip label="Refresh skills">
            <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label="Refresh skills" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>
              <RefreshCw className={cn(loading && "animate-spin")} />
            </Button>
          </WithTooltip>
        </div>
      </header>

      {activeTab === "browse" ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin" data-testid="customizations-browse">
          <div className="mx-auto flex max-w-4xl flex-col gap-6">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-hairline bg-card/70 p-4 shadow-[inset_0_0_0_0.5px_var(--border)]">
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
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Recommended MCP servers</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">Popular Model Context Protocol integrations for coding agents.</p>
                </div>
                <label className="flex h-8 w-full items-center gap-2 rounded-full border border-hairline bg-well px-3 focus-within:ring-2 focus-within:ring-ring/40 sm:w-64">
                  <Search className="size-3.5 shrink-0 text-faint" />
                  <input
                    value={browseQuery}
                    onChange={(event) => setBrowseQuery(event.target.value)}
                    placeholder="Filter catalog…"
                    aria-label="Filter catalog"
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {browseRecommendations.map((item) => (
                  <div
                    key={item.name}
                    className="flex flex-col justify-between gap-3 rounded-2xl border border-hairline bg-card/70 p-4 shadow-[inset_0_0_0_0.5px_var(--border)]"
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
                <div className="rounded-2xl border border-dashed border-hairline px-4 py-8 text-center text-xs text-faint">
                  No catalog items match “{browseQuery.trim()}”.
                </div>
              )}
            </section>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline px-6 py-2.5" aria-label="Customization categories">
            <FilterChip active={category === "all"} label="All" count={counts.all} onClick={() => setCategory("all")} />
            <FilterChip active={category === "skills"} label="Skills" count={counts.skills} onClick={() => setCategory("skills")} />
            <FilterChip active={category === "plugins"} label="Plugins" count={counts.plugins} onClick={() => setCategory("plugins")} />
            <FilterChip active={category === "mcp"} label="MCP" onClick={() => setCategory("mcp")} />
          </div>

          {category === "mcp" ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin" data-testid="customizations-mcp">
              <div className="mx-auto max-w-4xl">
                <McpPage />
              </div>
            </div>
          ) : (
            <div className="@container/skills flex min-h-0 flex-1 flex-col @2xl/skills:flex-row">
              <section className="flex max-h-[40%] w-full shrink-0 flex-col border-b border-hairline @2xl/skills:max-h-none @2xl/skills:w-[22.5rem] @2xl/skills:border-b-0 @2xl/skills:border-r">
                <div className="flex flex-col gap-2.5 border-b border-hairline p-3.5">
                  <label className="flex h-9 items-center gap-2 rounded-full border border-hairline bg-well px-3 focus-within:ring-2 focus-within:ring-ring/40">
                    <Search className="size-3.5 shrink-0 text-faint" />
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search skills and plugins"
                      aria-label="Search skills"
                      className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint"
                    />
                  </label>
                  <div className="flex flex-wrap gap-1.5" aria-label="Filter by agent">
                    <FilterChip active={agent === "claude"} label="Claude" count={counts.claude} onClick={() => setAgent(agent === "claude" ? null : "claude")} />
                    <FilterChip active={agent === "codex"} label="Codex" count={counts.codex} onClick={() => setAgent(agent === "codex" ? null : "codex")} />
                    <FilterChip active={agent === "both"} label="Both" count={counts.both} onClick={() => setAgent(agent === "both" ? null : "both")} />
                  </div>
                  <div className="flex flex-wrap gap-1.5" aria-label="Filter by source">
                    {(["personal", "repo", "plugin", "bundled"] as const).map((kind) => (
                      <FilterChip
                        key={kind}
                        active={source === kind}
                        label={SOURCE_LABEL[kind]}
                        count={counts[kind]}
                        onClick={() => setSource(source === kind ? null : kind)}
                      />
                    ))}
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2 scrollbar-thin">
                  {error && <div className="m-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}
                  {loading && !rows.length && (
                    <div className="flex items-center gap-2 px-3 py-6 text-xs text-faint">
                      <Loader2 className="size-3.5 animate-spin" /> Reading skill folders…
                    </div>
                  )}
                  {!loading && !error && !filtered.length && (
                    <div className="px-3 py-6 text-center text-xs text-faint">No skills match these filters.</div>
                  )}
                  <div className="flex flex-col gap-1">
                    {filtered.map((skill) => (
                      <button
                        key={skill.dirPath}
                        type="button"
                        onClick={() => setSelectedPath(skill.dirPath)}
                        className={cn(
                          "flex w-full flex-col gap-1 rounded-xl px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          selected?.dirPath === skill.dirPath
                            ? "bg-selected shadow-[inset_0_0_0_0.5px_var(--border)]"
                            : "hover:bg-veil-raised",
                        )}
                      >
                        <span className="flex w-full items-center gap-2">
                          {skill.source === "plugin" && <Puzzle className="size-3.5 shrink-0 text-accent" aria-hidden />}
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{skill.name}</span>
                          <span className="flex shrink-0 items-center gap-1 text-faint">
                            {skill.agents.map((id) => (
                              <AgentMark key={id} id={id} className="size-3.5" />
                            ))}
                          </span>
                        </span>
                        <span className="w-full truncate text-xs text-muted-foreground">{skill.description}</span>
                        <span className="mt-0.5 flex max-w-full items-center gap-1.5">
                          <span className="rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-faint">{SOURCE_LABEL[skill.source]}</span>
                          <span className="min-w-0 truncate rounded-full bg-veil-raised px-2 py-0.5 font-mono text-2xs text-faint">{skill.sourceLabel}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>

              <SkillReader skill={selected} onRefresh={() => setRefresh((value) => value + 1)} />
            </div>
          )}
        </div>
      )}
      {installing && <InstallSkillDialog onClose={() => setInstalling(false)} onInstalled={() => setRefresh((value) => value + 1)} />}
    </div>
  );
}

function SkillReader({ skill, onRefresh }: { skill: DiscoveredSkill | null; onRefresh: () => void }) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    if (skill) {
      skills
        .detail(skill.dirPath)
        .then((value) => live && setDetail(value))
        .catch((reason) => live && setError(errorMessage(reason)));
    }
    return () => {
      live = false;
    };
  }, [skill]);

  if (!skill) {
    return (
      <EmptyView title="Skills" guidance="Select a skill to read it.">
        <div className="mt-5 flex justify-center">
          <Button variant="secondary" className="rounded-full" onClick={onRefresh}>
            <RefreshCw aria-hidden /> Refresh skills
          </Button>
        </div>
      </EmptyView>
    );
  }

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-hairline px-6 py-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-base font-semibold text-foreground">{skill.name}</h2>
              <span className="rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-faint">{SOURCE_LABEL[skill.source]}</span>
              {skill.source === "plugin" && <span className="truncate text-xs text-faint">{skill.sourceLabel}</span>}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{skill.description}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-faint">
              {skill.roots.map((root) => (
                <span key={root} className="font-mono">{root}</span>
              ))}
              <span className="flex items-center gap-1">
                {skill.agents.map((id) => (
                  <span key={id} className="flex items-center gap-0.5 capitalize">
                    <AgentMark id={id} className="size-3" decorative /> {id}
                  </span>
                ))}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="ghost" size="sm" className="rounded-full" onClick={() => void revealItemInDir(skill.dirPath).catch(() => {})}>
              <FolderOpen /> {revealInFileManager}
            </Button>
            <Button variant="outline" size="sm" className="rounded-full" onClick={() => void fs.openPath(skill.skillFilePath).catch(() => {})}>
              <FileCode2 /> Open in editor
            </Button>
          </div>
        </div>
      </header>

      {error ? (
        <div className="m-5 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</div>
      ) : !detail ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-faint">
          <Loader2 className="size-3.5 animate-spin" /> Reading SKILL.md…
        </div>
      ) : (
        <div className="@container/skill-reader flex min-h-0 flex-1 flex-col @xl/skill-reader:flex-row">
          <div className="min-w-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin">
            <Markdown text={detail.markdown} webLinksOnly remoteImages={false} />
          </div>
          <aside className="max-h-44 w-full shrink-0 overflow-y-auto border-t border-hairline p-4 scrollbar-thin @xl/skill-reader:max-h-none @xl/skill-reader:w-56 @xl/skill-reader:border-l @xl/skill-reader:border-t-0">
            {detail.executableFiles.length > 0 && (
              <section className="mb-4 rounded-xl bg-warning/8 p-3 hairline">
                <h3 className="text-2xs font-semibold uppercase tracking-wide text-warning">Executable files</h3>
                <ul className="mt-1.5 flex flex-col gap-1">
                  {detail.executableFiles.map((path) => (
                    <li key={path} className="break-all font-mono text-2xs text-muted-foreground">{path}</li>
                  ))}
                </ul>
              </section>
            )}
            <h3 className="mb-2 text-2xs font-medium uppercase tracking-wide text-faint">Files</h3>
            <div className="flex flex-col">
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
          </aside>
        </div>
      )}
    </section>
  );
}
