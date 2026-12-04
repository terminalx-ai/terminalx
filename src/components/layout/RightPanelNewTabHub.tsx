/**
 * Onyx Side Panel New Tab Hub & Auxiliary Hub Views.
 *
 * Provides:
 * - `RightPanelNewTabHub`: calm `+` New Tab launcher opening Swarm, Review (Changes),
 *   Terminal, Files, Browser, Side Question, and Plugins / Customizations in right-panel
 *   pill tabs, plus quick access to active checks, artifacts, ports, computer, and open files.
 * - `RightPanelTerminalTab`: right-panel Terminal launcher & shell status card.
 * - `RightPanelSideQuestionTab`: lightweight ephemeral side-question scratchpad scoped to
 *   the current session without interrupting the active turn.
 * - `RightPanelPluginsTab`: quick-access Customizations (Skills, Plugins, MCP) launcher.
 */
import { useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowRight,
  Check,
  Copy,
  FileCode2,
  FileDiff,
  FolderTree,
  GitPullRequest,
  Globe,
  MessageCircleQuestion,
  Monitor,
  Network,
  Plug,
  Puzzle,
  Send,
  Sparkles,
  SquareTerminal,
  Trash2,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { SwarmMascotAvatar } from "@/components/orchestration/SwarmHiveGraph";
import type { SwarmWorker } from "@/lib/swarmBoard";
import type { PanelTab } from "@/lib/panelTab";

export type RightPanelHubTabId = "hub" | "terminal" | "side-question" | "plugins";

export interface RightPanelOpenFileSummary {
  id: string;
  name: string;
  rel: string;
}

/** Right-panel switchable Subagent tab view opened when inspecting a live swarm worker. */
export function RightPanelSubagentTab({
  worker,
  onFocusTab,
  onOpenSwarm,
}: {
  worker: SwarmWorker;
  onFocusTab?: () => void;
  onOpenSwarm: () => void;
}) {
  return (
    <div
      data-testid={`panel-hub-subagent-${worker.name}`}
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="flex items-start justify-between gap-2 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
        <div className="flex min-w-0 items-center gap-2.5">
          <SwarmMascotAvatar
            state={worker.state}
            isCoordinator={worker.name.toLowerCase() === "coordinator"}
            size={28}
          />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">@{worker.name}</div>
            <div className="truncate text-2xs text-muted-foreground">
              {worker.role || "Swarm subagent"} · {worker.state}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
          {worker.model || "inherited"}
        </span>
      </div>

      {worker.ownedSlice && (
        <div className="rounded-xl border border-hairline bg-card/80 p-3 text-xs">
          <div className="mb-1 text-2xs font-semibold uppercase tracking-wide text-faint">
            Owned slice
          </div>
          <p className="leading-relaxed text-foreground">{worker.ownedSlice}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {worker.tabId && onFocusTab && (
          <Button size="xs" variant="accent" onClick={onFocusTab}>
            Focus session tab
          </Button>
        )}
        <Button size="xs" variant="outline" onClick={onOpenSwarm}>
          <Network aria-hidden />
          Back to Swarm
        </Button>
      </div>
    </div>
  );
}

export interface RightPanelNewTabHubProps {
  isGit: boolean;
  changesCount: number | null;
  checksFailing: boolean;
  activeSwarmId: string | null;
  hasArtifacts: boolean;
  hasBrowser: boolean;
  hasPorts: boolean;
  portsCount: number;
  hasComputer: boolean;
  hasTerminals: boolean;
  openFiles: readonly RightPanelOpenFileSummary[];
  onOpenCoreTab: (tab: PanelTab) => void;
  onOpenHubTab: (tab: Exclude<RightPanelHubTabId, "hub">) => void;
  onFocusFile?: (fileId: string) => void;
}

interface HubTileProps {
  testId: string;
  icon: ReactNode;
  title: string;
  description: string;
  badge?: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}

function HubTile({
  testId,
  icon,
  title,
  description,
  badge,
  disabled = false,
  onClick,
}: HubTileProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3 text-left shadow-[inset_0_0_0_0.5px_var(--card-edge,var(--hairline))] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        disabled
          ? "cursor-not-allowed opacity-50"
          : "hover:border-hairline-strong hover:bg-raised/70",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-well/80 text-muted-foreground transition-colors group-hover:text-foreground">
          {icon}
        </span>
        {badge}
      </div>
      <div className="space-y-0.5">
        <div className="text-xs font-semibold text-foreground">{title}</div>
        <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
    </button>
  );
}

export function RightPanelNewTabHub({
  isGit,
  changesCount,
  checksFailing,
  activeSwarmId,
  hasArtifacts,
  hasBrowser,
  hasPorts,
  portsCount,
  hasComputer,
  hasTerminals,
  openFiles,
  onOpenCoreTab,
  onOpenHubTab,
  onFocusFile,
}: RightPanelNewTabHubProps) {
  return (
    <div
      data-testid="right-panel-new-tab-hub"
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="space-y-1">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">Side Panel Hub</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Open a workbench view in a right-panel tab without leaving your conversation.
        </p>
      </div>

      {/* Primary Surface Tiles */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <HubTile
          testId="hub-open-swarm"
          icon={<Network aria-hidden className="size-3.5" />}
          title="Swarm"
          description="Live 5-tab Swarm overview, board, members, hive graph, and raw inspector."
          badge={
            activeSwarmId ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-2 py-0.5 text-2xs font-medium text-accent">
                <span aria-hidden className="size-1.5 rounded-full bg-accent" />
                Live
              </span>
            ) : undefined
          }
          onClick={() => onOpenCoreTab("swarm")}
        />

        <HubTile
          testId="hub-open-changes"
          icon={<FileDiff aria-hidden className="size-3.5" />}
          title="Review"
          description={
            isGit
              ? "Inspect changed files, unified/split hunks, and inline review comments."
              : "Git repository required to review branch changes."
          }
          disabled={!isGit}
          badge={
            isGit && changesCount != null && changesCount > 0 ? (
              <span className="rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                {changesCount}
              </span>
            ) : undefined
          }
          onClick={() => onOpenCoreTab("changes")}
        />

        <HubTile
          testId="hub-open-terminal"
          icon={<SquareTerminal aria-hidden className="size-3.5" />}
          title="Terminal"
          description="Run commands and inspect shell output alongside your active session."
          badge={
            hasTerminals ? (
              <span className="rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
                Shell
              </span>
            ) : undefined
          }
          onClick={() => onOpenHubTab("terminal")}
        />

        <HubTile
          testId="hub-open-files"
          icon={<FolderTree aria-hidden className="size-3.5" />}
          title="Files"
          description="Browse workspace folders, filter files, and open code beside chat."
          onClick={() => onOpenCoreTab("files")}
        />

        <HubTile
          testId="hub-open-browser"
          icon={<Globe aria-hidden className="size-3.5" />}
          title="Browser"
          description={
            hasBrowser
              ? "Inspect live preview pages shared with the agent."
              : "Browser preview is available for local interactive sessions."
          }
          disabled={!hasBrowser}
          onClick={() => onOpenCoreTab("browser")}
        />

        <HubTile
          testId="hub-open-side-question"
          icon={<MessageCircleQuestion aria-hidden className="size-3.5" />}
          title="Side Question"
          description="Jot a quick side question or scratchpad note without interrupting the turn."
          onClick={() => onOpenHubTab("side-question")}
        />

        <HubTile
          testId="hub-open-plugins"
          icon={<Puzzle aria-hidden className="size-3.5" />}
          title="Plugins & Customizations"
          description="Jump to installed skills, plugins, and connected MCP servers."
          onClick={() => onOpenHubTab("plugins")}
        />
      </div>

      {/* Additional & Session-Specific Surfaces */}
      {(isGit || hasArtifacts || hasPorts || hasComputer) && (
        <section className="space-y-1.5">
          <h3 className="px-0.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
            More views
          </h3>
          <div className="flex flex-col gap-1">
            {isGit && (
              <button
                type="button"
                data-testid="hub-open-branch"
                onClick={() => onOpenCoreTab("branch")}
                className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card/80 px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-hairline-strong hover:bg-raised/60"
              >
                <GitPullRequest aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 font-medium">Checks &amp; Pull Request</span>
                {checksFailing && (
                  <span className="rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive">
                    Failing
                  </span>
                )}
                <ArrowRight aria-hidden className="size-3 text-faint" />
              </button>
            )}
            {hasArtifacts && (
              <button
                type="button"
                data-testid="hub-open-artifacts"
                onClick={() => onOpenCoreTab("artifacts")}
                className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card/80 px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-hairline-strong hover:bg-raised/60"
              >
                <Sparkles aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 font-medium">Artifacts</span>
                <ArrowRight aria-hidden className="size-3 text-faint" />
              </button>
            )}
            {hasPorts && (
              <button
                type="button"
                data-testid="hub-open-ports"
                onClick={() => onOpenCoreTab("ports")}
                className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card/80 px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-hairline-strong hover:bg-raised/60"
              >
                <Plug aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 font-medium">Forwarded Ports</span>
                {portsCount > 0 && (
                  <span className="rounded-full bg-well px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                    {portsCount}
                  </span>
                )}
                <ArrowRight aria-hidden className="size-3 text-faint" />
              </button>
            )}
            {hasComputer && (
              <button
                type="button"
                data-testid="hub-open-computer"
                onClick={() => onOpenCoreTab("computer")}
                className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card/80 px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-hairline-strong hover:bg-raised/60"
              >
                <Monitor aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 font-medium">Computer</span>
                <ArrowRight aria-hidden className="size-3 text-faint" />
              </button>
            )}
          </div>
        </section>
      )}

      {/* Open Code Files Quick Access */}
      {openFiles.length > 0 && (
        <section className="space-y-1.5" data-testid="hub-open-files-section">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Open files
            </h3>
            <span className="font-mono text-2xs tabular-nums text-faint">{openFiles.length}</span>
          </div>
          <div className="flex flex-col gap-1">
            {openFiles.map((file) => (
              <button
                key={file.id}
                type="button"
                onClick={() => onFocusFile?.(file.id)}
                title={file.rel}
                className="flex items-center gap-2 rounded-xl border border-hairline bg-card/80 px-3 py-2 text-left text-xs transition-colors hover:border-hairline-strong hover:bg-raised/60"
              >
                <FileCode2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium text-foreground">{file.name}</span>
                <span className="ml-auto truncate font-mono text-2xs text-faint">{file.rel}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** Right-panel Terminal hub tab bridging workspace shell launch and dock expansion. */
export function RightPanelTerminalTab({
  cwd,
  sessionId,
  canOpenLocalShell,
  onExpandDock,
  onOpenFiles,
}: {
  cwd: string;
  sessionId?: string;
  canOpenLocalShell: boolean;
  onExpandDock: () => void;
  onOpenFiles: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const handleLaunchShell = () => {
    if (!sessionId || !canOpenLocalShell) {
      onExpandDock();
      return;
    }
    setBusy(true);
    setNotice(null);
    onExpandDock();
    void import("@/lib/terminal")
      .then((m) => m.openDockTerminal?.(sessionId, cwd))
      .then(() => setNotice("Opened shell terminal in the panel dock below."))
      .catch(() => setNotice("Expanded the terminal dock below."))
      .finally(() => setBusy(false));
  };

  return (
    <div
      data-testid="panel-hub-terminal"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-y-auto bg-background p-6 text-center scrollbar-thin"
    >
      <span className="flex size-10 items-center justify-center rounded-xl border border-hairline bg-card text-foreground shadow-surface">
        <SquareTerminal aria-hidden className="size-5" />
      </span>
      <div className="max-w-xs space-y-1">
        <h3 className="text-sm font-semibold text-foreground">Workspace Terminal</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Open a shell in{" "}
          <code className="rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground">
            {cwd}
          </code>{" "}
          directly in the side panel dock.
        </p>
      </div>
      {notice && <p className="text-2xs text-add">{notice}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          size="xs"
          variant="accent"
          disabled={busy}
          data-testid="hub-terminal-launch"
          onClick={handleLaunchShell}
        >
          <SquareTerminal aria-hidden />
          {busy ? "Opening shell…" : "Open shell terminal"}
        </Button>
        <Button size="xs" variant="outline" onClick={onOpenFiles}>
          <FolderTree aria-hidden />
          Browse files
        </Button>
      </div>
    </div>
  );
}

interface ScratchNote {
  id: string;
  text: string;
  createdAt: string;
}

/** Right-panel ephemeral Side Question scratchpad tab. */
export function RightPanelSideQuestionTab({
  cwd,
  mentionTabId,
}: {
  cwd: string;
  mentionTabId?: string | null;
}) {
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState<ScratchNote[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    setNotes((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${prev.length}`,
        text: trimmed,
        createdAt: new Date().toISOString().slice(11, 16),
      },
    ]);
    setDraft("");
  };

  const handleCopy = (note: ScratchNote) => {
    void copyText(note.text)
      .then(() => {
        setCopiedId(note.id);
        window.setTimeout(() => setCopiedId((cur) => (cur === note.id ? null : cur)), 1500);
      })
      .catch(() => {});
  };

  return (
    <div
      data-testid="panel-hub-side-question"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="border-b border-hairline bg-card/70 px-4 py-3">
        <div className="flex items-center gap-2">
          <MessageCircleQuestion aria-hidden className="size-4 text-accent" />
          <h3 className="text-xs font-semibold text-foreground">Side Question</h3>
          {mentionTabId && (
            <span className="ml-auto rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
              Context linked
            </span>
          )}
        </div>
        <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
          Capture quick questions or follow-ups for{" "}
          <span className="font-mono text-foreground">{cwd.split("/").pop() || cwd}</span> without
          interrupting your active turn.
        </p>
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-4 scrollbar-thin">
        {notes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
            <MessageCircleQuestion aria-hidden className="size-4 text-faint" />
            <p>Ask a side question or park a follow-up note here.</p>
          </div>
        ) : (
          notes.map((note) => (
            <article
              key={note.id}
              data-testid={`side-question-note-${note.id}`}
              className="rounded-xl border border-hairline bg-card p-3 text-xs shadow-surface"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-faint">
                <span className="font-mono tabular-nums">{note.createdAt}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Copy side question"
                    onClick={() => handleCopy(note)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
                  >
                    {copiedId === note.id ? (
                      <Check aria-hidden className="size-3 text-add" />
                    ) : (
                      <Copy aria-hidden className="size-3" />
                    )}
                    {copiedId === note.id ? "Copied" : "Copy"}
                  </button>
                  <button
                    type="button"
                    aria-label="Delete side question"
                    onClick={() => setNotes((prev) => prev.filter((item) => item.id !== note.id))}
                    className="grid size-5 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 aria-hidden className="size-3" />
                  </button>
                </div>
              </div>
              <p className="whitespace-pre-wrap leading-relaxed text-foreground">{note.text}</p>
            </article>
          ))
        )}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-hairline bg-card/80 p-3">
        <div className="flex items-end gap-2 rounded-2xl border border-hairline bg-background p-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
          <textarea
            rows={2}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Write a side question…"
            aria-label="Side question input"
            data-testid="side-question-input"
            className="min-h-10 flex-1 resize-none bg-transparent px-1 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none"
          />
          <Button
            type="submit"
            size="xs"
            variant="accent"
            disabled={!draft.trim()}
            data-testid="side-question-submit"
          >
            <Send aria-hidden />
            Add
          </Button>
        </div>
      </form>
    </div>
  );
}

/** Right-panel Plugins & Customizations quick-access view. */
export function RightPanelPluginsTab() {
  const openCustomizations = () => {
    void import("@/lib/sessions").then((m) => m.openSkills?.()).catch(() => {});
  };

  return (
    <div
      data-testid="panel-hub-plugins"
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">Plugins &amp; Customizations</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Manage installed skills, plugins, and MCP tool servers for this workspace.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-2">
        <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg border border-hairline bg-well text-accent">
              <Puzzle aria-hidden className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-foreground">Skills &amp; Plugins</div>
              <div className="text-2xs text-muted-foreground">
                Browse installed skills, repo plugins, and Git catalog entries.
              </div>
            </div>
          </div>
          <Button
            size="xs"
            variant="accent"
            data-testid="hub-plugins-open-customizations"
            onClick={openCustomizations}
            className="self-start"
          >
            <Puzzle aria-hidden />
            Open Customizations
          </Button>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg border border-hairline bg-well text-muted-foreground">
              <Plug aria-hidden className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-foreground">MCP Servers</div>
              <div className="text-2xs text-muted-foreground">
                Configure Model Context Protocol tools inside Customizations or Settings.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
