import { useEffect, useId, useState } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover as PopoverPrimitive } from "radix-ui";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, ImagePlus, RotateCcw, Search } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { IconPicker } from "@/components/ui/IconPicker";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { githubAvatarUrl, useGithubIdentity } from "@/lib/githubIdentity";
import { setProjectLogo, updateProject } from "@/lib/sessions";
import type { DetectedFavicon, Project } from "@/types/session";
import { MASCOTS, PROJECT_COLORS, PixelMascot, colorCss } from "@/components/layout/PixelMascot";
import { ProjectGlyph } from "@/components/layout/ProjectRail";

type IconPickerTab = "icons" | "emoji" | "detected" | "upload";

const TABS: readonly { id: IconPickerTab; label: string }[] = [
  { id: "icons", label: "Icons" },
  { id: "emoji", label: "Emoji" },
  { id: "detected", label: "Detected" },
  { id: "upload", label: "Upload" },
];

const EMOJI_CHOICES: readonly { emoji: string; keywords: string }[] = [
  { emoji: "🚀", keywords: "rocket launch ship deploy" },
  { emoji: "⚡", keywords: "lightning zap fast speed" },
  { emoji: "🔥", keywords: "fire hot flame" },
  { emoji: "✨", keywords: "sparkles magic ai" },
  { emoji: "🛠️", keywords: "tools build wrench hammer" },
  { emoji: "📦", keywords: "package box bundle" },
  { emoji: "🧪", keywords: "test lab experiment flask" },
  { emoji: "🐛", keywords: "bug debug fix" },
  { emoji: "🔒", keywords: "lock security auth" },
  { emoji: "🌐", keywords: "globe web site internet" },
  { emoji: "📱", keywords: "phone mobile ios android" },
  { emoji: "💻", keywords: "laptop computer desktop code" },
  { emoji: "🖥️", keywords: "server monitor screen" },
  { emoji: "🗄️", keywords: "database storage archive" },
  { emoji: "☁️", keywords: "cloud infra deploy" },
  { emoji: "🧭", keywords: "compass nav explore" },
  { emoji: "📚", keywords: "books docs documentation" },
  { emoji: "🎨", keywords: "art design palette ui" },
  { emoji: "🧩", keywords: "puzzle plugin extension" },
  { emoji: "🤖", keywords: "robot bot agent ai" },
  { emoji: "🦀", keywords: "crab rust" },
  { emoji: "🐍", keywords: "snake python" },
  { emoji: "🦝", keywords: "raccoon mascot terminalx" },
  { emoji: "🌿", keywords: "leaf plant nature green" },
  { emoji: "💎", keywords: "gem ruby diamond" },
  { emoji: "⭐", keywords: "star favorite" },
  { emoji: "🎯", keywords: "target goal focus" },
  { emoji: "🏗️", keywords: "construction architecture infra" },
];

/**
 * PRO-185, design 11.03: Repository / project icon picker with Icons, Emoji,
 * Detected (repo favicons + GitHub owner avatar), and Upload tabs, while
 * keeping Colour and Mascot choices.
 */
export function ProjectIconPicker({
  project,
  onPicked,
}: {
  project: Project;
  onPicked?: () => void;
}) {
  const [tab, setTab] = useState<IconPickerTab>("icons");
  const [emojiQuery, setEmojiQuery] = useState("");
  const [customEmoji, setCustomEmoji] = useState("");
  const [favicons, setFavicons] = useState<DetectedFavicon[] | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const emojiSearchId = useId();
  const identity = useGithubIdentity(project.kind === "folder" ? null : project.path);
  const githubOwner = identity?.repo?.split("/")[0] ?? null;

  useEffect(() => {
    if (tab !== "detected") return;
    let live = true;
    setDetectError(null);
    api.detectProjectFavicons(project.path)
      .then((found) => { if (live) setFavicons(found); })
      .catch((cause) => { if (live) { setFavicons([]); setDetectError(errorMessage(cause)); } });
    return () => { live = false; };
  }, [tab, project.path]);

  const run = async (action: () => Promise<unknown>, close = false) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (close) onPicked?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const pickUpload = async () => {
    const file = await openDialog({
      multiple: false,
      title: "Project icon",
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico"] }],
    });
    if (typeof file === "string") {
      await run(() => setProjectLogo(project.path, file), true);
    }
  };

  const filteredEmoji = EMOJI_CHOICES.filter((entry) => {
    const q = emojiQuery.trim().toLowerCase();
    if (!q) return true;
    return entry.emoji.includes(q) || entry.keywords.includes(q);
  });

  const hasCustomLook = !!(project.logo || project.icon || project.mascot);
  const activeIconId = project.icon?.kind === "icon" ? project.icon.id : "";
  const activeEmoji = project.icon?.kind === "emoji" ? project.icon.value : "";
  const activeGithub = project.icon?.kind === "github" ? project.icon.owner : "";

  return (
    <div className="w-[18.5rem] space-y-3" data-testid="project-icon-picker">
      <div role="tablist" aria-label="Icon source" className="grid grid-cols-4 gap-1 rounded-md bg-well p-0.5">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            onClick={() => setTab(entry.id)}
            className={cn(
              "h-7 rounded px-1.5 text-body font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              tab === entry.id ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {tab === "icons" && (
        <div role="tabpanel" aria-label="Icons" className="space-y-3">
          <IconPicker
            label="Icons"
            value={activeIconId}
            disabled={busy}
            onChange={(id) => void run(() => updateProject(project.path, { icon: { kind: "icon", id } }))}
          />
          <div>
            <div className="mb-1.5 text-body font-medium">Colour</div>
            <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Colour">
              {PROJECT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  disabled={busy}
                  aria-checked={(project.color ?? "slate") === c.id}
                  onClick={() => void run(() => updateProject(project.path, { color: c.id }))}
                  className={cn(
                    "size-5 rounded-full ring-offset-2 ring-offset-popover outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    (project.color ?? "slate") === c.id && "ring-2 ring-foreground/60",
                  )}
                  style={{ background: c.css }}
                  title={c.id}
                />
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 text-body font-medium">Mascot</div>
            <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Mascot">
              <button
                type="button"
                role="radio"
                disabled={busy}
                aria-checked={!project.mascot && !project.icon && !project.logo}
                onClick={() => void run(() => updateProject(project.path, { mascot: null, icon: null, logo: null }))}
                className={cn(
                  "flex size-7 items-center justify-center rounded-md hover:bg-veil-raised",
                  !project.mascot && !project.icon && !project.logo && "bg-veil-strong",
                )}
                title="Folder"
              >
                <FolderOpen className="size-4" style={{ color: colorCss(project.color) }} />
              </button>
              {MASCOTS.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  disabled={busy}
                  aria-checked={project.mascot === m}
                  onClick={() => void run(() => updateProject(project.path, { mascot: m }))}
                  className={cn(
                    "flex size-7 items-center justify-center rounded-md hover:bg-veil-raised",
                    project.mascot === m && "bg-veil-strong",
                  )}
                  title={m}
                >
                  <PixelMascot id={m} color={project.color} size={16} />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "emoji" && (
        <div role="tabpanel" aria-label="Emoji" className="space-y-2.5">
          <label htmlFor={emojiSearchId} className="flex items-center gap-2 rounded-md border border-border bg-well px-2">
            <Search aria-hidden className="size-3.5 text-muted-foreground" />
            <input
              id={emojiSearchId}
              type="search"
              aria-label="Search emoji"
              placeholder="Search emoji…"
              value={emojiQuery}
              onChange={(event) => setEmojiQuery(event.target.value)}
              className="h-8 min-w-0 flex-1 bg-transparent text-body outline-none"
            />
          </label>
          <div role="group" aria-label="Emoji choices" className="grid max-h-36 grid-cols-7 gap-1 overflow-y-auto scrollbar-thin">
            {filteredEmoji.map((entry) => (
              <Button
                key={entry.emoji}
                type="button"
                variant={activeEmoji === entry.emoji ? "secondary" : "ghost"}
                size="icon"
                disabled={busy}
                aria-label={`Emoji ${entry.emoji}`}
                aria-pressed={activeEmoji === entry.emoji}
                onClick={() => void run(() => updateProject(project.path, { icon: { kind: "emoji", value: entry.emoji } }), true)}
              >
                <span className="text-base leading-none">{entry.emoji}</span>
              </Button>
            ))}
            {!filteredEmoji.length && <p role="status" className="col-span-7 py-2 text-support text-muted-foreground">No matching emoji.</p>}
          </div>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              const value = customEmoji.trim();
              if (!value) return;
              void run(() => updateProject(project.path, { icon: { kind: "emoji", value } }), true);
            }}
          >
            <input
              aria-label="Custom emoji"
              placeholder="Or type any emoji…"
              value={customEmoji}
              maxLength={16}
              onChange={(event) => setCustomEmoji(event.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-well px-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !customEmoji.trim()}>Use</Button>
          </form>
        </div>
      )}

      {tab === "detected" && (
        <div role="tabpanel" aria-label="Detected" className="space-y-2">
          {favicons === null && (
            <p role="status" className="flex items-center gap-2 py-2 text-support text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-3.5" />
              Checking repository for favicons…
            </p>
          )}
          {detectError && <p role="alert" className="text-body text-destructive">{detectError}</p>}
          {favicons && favicons.length > 0 && (
            <div className="space-y-1">
              <div className="text-body font-medium text-muted-foreground">Repository favicons</div>
              {favicons.map((favicon) => (
                <button
                  key={favicon.relativePath}
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => setProjectLogo(project.path, favicon.path), true)}
                  className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-veil-raised disabled:opacity-50"
                >
                  <span className="flex size-7 shrink-0 items-center justify-center rounded bg-well">
                    <img src={favicon.dataUrl} alt="" className="size-4 object-contain" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-code">{favicon.relativePath}</span>
                    <span className="block text-support text-faint">Favicon in repository</span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {githubOwner && (
            <div className="space-y-1">
              <div className="text-body font-medium text-muted-foreground">GitHub</div>
              <button
                type="button"
                disabled={busy}
                aria-pressed={activeGithub === githubOwner}
                onClick={() => void run(() => updateProject(project.path, { icon: { kind: "github", owner: githubOwner } }), true)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-veil-raised disabled:opacity-50",
                  activeGithub === githubOwner && "bg-selected",
                )}
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded bg-well">
                  <PrivacyImage
                    src={githubAvatarUrl(githubOwner, 48)}
                    alt=""
                    width={20}
                    height={20}
                    className="size-5 rounded-full object-cover"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium">{githubOwner}</span>
                  <span className="block truncate text-support text-faint">GitHub owner avatar ({identity?.repo})</span>
                </span>
              </button>
            </div>
          )}
          {favicons && favicons.length === 0 && !githubOwner && !detectError && (
            <p role="status" className="py-2 text-support text-muted-foreground">
              No favicon or GitHub repository detected for this project.
            </p>
          )}
        </div>
      )}

      {tab === "upload" && (
        <div role="tabpanel" aria-label="Upload" className="space-y-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void pickUpload()}
            className="tx-control flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left disabled:opacity-50"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-well">
              {project.logo ? <ProjectGlyph project={project} size={20} /> : <ImagePlus className="size-4 text-muted-foreground" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium">{project.logo ? "Replace image…" : "Choose image…"}</span>
              <span className="block text-support text-faint">PNG, JPEG, WebP, GIF, ICO, or SVG up to 5 MB</span>
            </span>
          </button>
          {project.logo && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void run(() => setProjectLogo(project.path, null))}
            >
              Remove uploaded image
            </Button>
          )}
        </div>
      )}

      {hasCustomLook && (
        <div className="border-t border-hairline pt-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(() => updateProject(project.path, { icon: null, mascot: null, logo: null }))}
          >
            <RotateCcw />
            Reset to default
          </Button>
        </div>
      )}

      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </div>
  );
}

/**
 * PRO-185, designs 11.02 & 11.03: Project → General "Icon" row with preview and "Change" popover.
 */
export function ProjectIconRow({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 px-4 py-3.5" data-testid="project-icon-row">
      <div className="flex items-center gap-6">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="tx-quiet flex size-9 shrink-0 items-center justify-center rounded-md">
            <ProjectGlyph project={project} size={20} />
          </span>
          <div className="min-w-0">
            <h4 className="text-body font-medium text-foreground">Icon</h4>
            <p className="mt-0.5 text-support leading-[1.4] text-muted-foreground">Shown next to the project in the sidebar.</p>
          </div>
        </div>
        <div className="shrink-0">
          <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
            <PopoverPrimitive.Trigger asChild>
              <Button type="button" size="sm" variant="outline" aria-haspopup="dialog">Change</Button>
            </PopoverPrimitive.Trigger>
            <PopoverPrimitive.Portal>
              <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
                side="bottom"
                align="end"
                sideOffset={6}
                collisionPadding={12}
                sticky="always"
                aria-label="Choose a project icon"
                className="z-(--z-menu) max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain scrollbar-thin rounded-lg bg-popover p-3 text-popover-foreground shadow-surface hairline outline-none data-[state=open]:animate-fade-in"
              >
                <ProjectIconPicker project={project} onPicked={() => setOpen(false)} />
              </PopoverPrimitive.Content>
            </PopoverPrimitive.Portal>
          </PopoverPrimitive.Root>
        </div>
      </div>
    </div>
  );
}
