import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FileText, FolderOpen, Palette, Sparkles } from "@/icons";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Row, Rows, Section } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, fs, invoke } from "@/lib/api";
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
  { label: string; icon: typeof FileText }
> = {
  design: {
    label: "Design system",
    icon: Palette,
  },
  claude: {
    label: "Claude",
    icon: Sparkles,
  },
  agents: {
    label: "Agents",
    icon: FileText,
  },
  gemini: {
    label: "Gemini",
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
    <Section title="Context files" count={files.length} note="What agents read before they start" fold data-testid="project-context-files">
      <Rows label="Context files">
        {files.map((file) => {
          const meta = KIND_META[file.kind] ?? KIND_META.agents;
          const Icon = meta.icon;
          return (
            <Row key={file.path} lead={<Icon aria-hidden />} title={<span className="font-mono">{file.relativePath}</span>} state={<span className="text-support text-muted-foreground">{meta.label}</span>}
              note={file.title && file.preview ? `${file.title}: ${file.preview}` : file.title ?? file.preview} onOpen={() => handleOpen(file)} />
          );
        })}
      </Rows>

      <Dialog open={viewerFile !== null} onOpenChange={(open) => !open && handleCloseViewer()}>
        <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col gap-4 overflow-hidden">
          {viewerFile && (
            <>
              <div className="flex items-start justify-between gap-3 pr-6">
                <div className="min-w-0 flex-1">
                  <DialogTitle className="truncate font-mono text-code font-semibold">
                    {viewerFile.relativePath}
                  </DialogTitle>
                  <DialogDescription className="mt-0.5 text-support text-faint">
                    {KIND_META[viewerFile.kind].label} · {Math.max(1, Math.round(viewerFile.byteSize / 1024))} KB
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

              <div className="min-h-0 flex-1 overflow-y-auto border-y border-hairline py-4 scrollbar-thin">
                {viewerLoading ? (
                  <div className="flex items-center gap-2 py-6 text-support text-faint">
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    Reading {viewerFile.filename}…
                  </div>
                ) : viewerError ? (
                  <div role="alert" className="text-body text-destructive">
                    {viewerError}
                  </div>
                ) : viewerMode === "source" ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-code leading-relaxed text-foreground">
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
    </Section>
  );
}
