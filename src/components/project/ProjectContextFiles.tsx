import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FileText, FolderOpen, Palette, Sparkles } from "@/icons";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, fs, invoke } from "@/lib/api";
import { bytesText } from "@/lib/cloudResources";
import { cn } from "@/lib/cn";
import { openFile } from "@/lib/editors";
import { revealInFileManager } from "@/lib/platform";

export type ContextFileKind = "design" | "claude" | "agents" | "gemini";

export interface ProjectContextFile {
  path: string;
  relativePath: string;
  filename: string;
  kind: ContextFileKind;
  exists: boolean;
  byteSize: number;
  title?: string;
  preview?: string;
}

const KIND_META: Record<
  ContextFileKind,
  { label: string; badgeClass: string; icon: typeof FileText }
> = {
  design: {
    label: "Design system",
    badgeClass: "bg-accent/10 text-accent ring-accent/30",
    icon: Palette,
  },
  claude: {
    label: "Claude",
    badgeClass: "bg-well text-muted-foreground ring-hairline-strong",
    icon: Sparkles,
  },
  agents: {
    label: "Agents",
    badgeClass: "bg-well text-muted-foreground ring-hairline-strong",
    icon: FileText,
  },
  gemini: {
    label: "Gemini",
    badgeClass: "bg-well text-muted-foreground ring-hairline-strong",
    icon: Sparkles,
  },
};

export function fetchProjectContextFiles(projectPath: string): Promise<ProjectContextFile[]> {
  return invoke<ProjectContextFile[]>("project_context_files", { projectPath });
}

export interface ProjectContextFilesProps {
  path: string;
  reloadKey?: number;
}

/**
 * Displays recognized project instruction & design context files (`DESIGN.md`,
 * `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) on the project overview page with
 * click-to-open in the file viewer.
 */
export function ProjectContextFiles({ path, reloadKey = 0 }: ProjectContextFilesProps) {
  const [files, setFiles] = useState<ProjectContextFile[]>([]);
  const [viewerFile, setViewerFile] = useState<ProjectContextFile | null>(null);
  const [viewerMode, setViewerMode] = useState<"preview" | "source">("preview");
  const [viewerContent, setViewerContent] = useState<string | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const viewerRequestIdRef = useRef(0);

  useEffect(() => {
    return () => {
      viewerRequestIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let live = true;
    void Promise.resolve(fetchProjectContextFiles(path))
      .then((found) => {
        if (!live) return;
        setFiles(Array.isArray(found) ? found.filter((entry) => entry.exists) : []);
      })
      .catch(() => {
        if (live) setFiles([]);
      });
    return () => {
      live = false;
    };
  }, [path, reloadKey]);

  const handleCloseViewer = () => {
    viewerRequestIdRef.current += 1;
    setViewerFile(null);
    setViewerLoading(false);
    setViewerError(null);
    setViewerContent(null);
  };

  const handleOpen = (file: ProjectContextFile) => {
    // Register in the shared file viewer store AND open the inline preview dialog
    // so clicking from ProjectOverview immediately shows the document.
    openFile(`checkout:${path}`, path, file.relativePath, undefined, path);
    const requestId = ++viewerRequestIdRef.current;
    setViewerFile(file);
    setViewerMode("preview");
    setViewerContent(null);
    setViewerError(null);
    setViewerLoading(true);
    void Promise.resolve(fs.readText(file.path))
      .then((loaded) => {
        if (viewerRequestIdRef.current !== requestId) return;
        setViewerContent(loaded?.content ?? "");
      })
      .catch((cause) => {
        if (viewerRequestIdRef.current !== requestId) return;
        setViewerError(errorMessage(cause));
      })
      .finally(() => {
        if (viewerRequestIdRef.current !== requestId) return;
        setViewerLoading(false);
      });
  };

  if (!files.length) {
    return null;
  }

  return (
    <section aria-label="Context files" data-testid="project-context-files">
      <div className="mb-3 flex items-baseline gap-2 border-b border-hairline pb-2.5">
        <h2 className="text-sm font-medium text-foreground">Context files</h2>
        <span className="text-xs text-faint">Recognized design &amp; agent docs</span>
      </div>
      <ul className="flex flex-col gap-1">
        {files.map((file) => {
          const meta = KIND_META[file.kind] ?? KIND_META.agents;
          const Icon = meta.icon;
          const subtitle = file.title && file.preview
            ? `${file.title} — ${file.preview}`
            : file.title ?? file.preview ?? null;
          return (
            <li key={file.path}>
              <button
                type="button"
                onClick={() => handleOpen(file)}
                className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-xl px-3 py-2 text-left outline-none transition-colors hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Icon
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0",
                    file.kind === "design" ? "text-accent" : "text-faint",
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate font-mono text-sm font-medium text-foreground">
                      {file.relativePath}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ring-inset",
                        meta.badgeClass,
                      )}
                    >
                      {meta.label}
                    </span>
                  </span>
                  {subtitle && (
                    <span className="mt-0.5 block truncate text-xs text-faint">{subtitle}</span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-2xs tabular-nums text-faint">
                  {bytesText(file.byteSize)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      <Dialog open={viewerFile !== null} onOpenChange={(open) => !open && handleCloseViewer()}>
        <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col gap-4 overflow-hidden">
          {viewerFile && (
            <>
              <div className="flex items-start justify-between gap-3 pr-6">
                <div className="min-w-0 flex-1">
                  <DialogTitle className="truncate font-mono text-sm font-semibold">
                    {viewerFile.relativePath}
                  </DialogTitle>
                  <DialogDescription className="mt-0.5 text-xs text-faint">
                    {KIND_META[viewerFile.kind].label} · {bytesText(viewerFile.byteSize)}
                  </DialogDescription>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="xs"
                    variant={viewerMode === "preview" ? "secondary" : "ghost"}
                    onClick={() => setViewerMode("preview")}
                  >
                    Preview
                  </Button>
                  <Button
                    size="xs"
                    variant={viewerMode === "source" ? "secondary" : "ghost"}
                    onClick={() => setViewerMode("source")}
                  >
                    Source
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={revealInFileManager}
                    onClick={() => void revealItemInDir(viewerFile.path)}
                  >
                    <FolderOpen aria-hidden className="size-3.5" />
                  </Button>
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-hairline bg-well/60 p-4 scrollbar-thin">
                {viewerLoading ? (
                  <div className="flex items-center gap-2 py-6 text-xs text-faint">
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    Reading {viewerFile.filename}…
                  </div>
                ) : viewerError ? (
                  <div role="alert" className="text-xs text-destructive">
                    {viewerError}
                  </div>
                ) : viewerMode === "source" ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                    {viewerContent ?? ""}
                  </pre>
                ) : (
                  <Markdown text={viewerContent ?? ""} webLinksOnly remoteImages={false} />
                )}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
