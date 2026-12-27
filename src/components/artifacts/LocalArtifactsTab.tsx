import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileCode2, FileText, Image as ImageIcon, Play, Search, Upload, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { ExcalidrawPreview } from "@/components/preview/ExcalidrawPreview";
import { cn } from "@/lib/cn";
import { openArtifactTab } from "@/lib/editors";
import {
  ACCEPTED_ARTIFACT_EXTENSIONS,
  ARTIFACT_SANDBOX,
  artifactDataUrl,
  buildSandboxedHtml,
  fileToBase64,
  formatArtifactTime,
  localArtifactsApi,
  useLocalArtifacts,
  type LocalArtifactContent,
  type LocalArtifactRecord,
} from "@/lib/localArtifacts";

const PUBLISH_HINT = 'terminalx artifact publish report.html \\\n  --title "Benchmark"';

function ArtifactThumbnail({
  sessionId,
  artifact,
}: {
  sessionId: string;
  artifact: LocalArtifactRecord;
}) {
  const [content, setContent] = useState<LocalArtifactContent | null>(null);

  useEffect(() => {
    let live = true;
    localArtifactsApi
      .content(sessionId, artifact.slug, artifact.latestVersion)
      .then((res) => {
        if (live) setContent(res);
      })
      .catch(() => {
        if (live) setContent(null);
      });
    return () => {
      live = false;
    };
  }, [sessionId, artifact.slug, artifact.latestVersion]);

  if (artifact.kind === "html" && content?.text != null) {
    return (
      <div className="relative h-28 w-full overflow-hidden border-b border-hairline bg-white">
        <iframe
          title={`${artifact.title} preview`}
          sandbox={ARTIFACT_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={buildSandboxedHtml(content.text)}
          tabIndex={-1}
          data-testid={`artifact-preview-iframe-${artifact.slug}`}
          className="pointer-events-none h-[224px] w-[200%] origin-top-left scale-50 border-0 bg-white"
        />
      </div>
    );
  }

  if (artifact.kind === "image" && content) {
    const src = artifactDataUrl(content);
    if (src) {
      return (
        <div className="flex h-28 w-full items-center justify-center overflow-hidden border-b border-hairline bg-well p-2">
          <img
            src={src}
            alt={artifact.title}
            className="max-h-full max-w-full rounded object-contain"
          />
        </div>
      );
    }
  }

  if (artifact.kind === "video") {
    const src = content ? artifactDataUrl(content) : null;
    return (
      <div
        className="relative flex h-28 w-full flex-col items-center justify-center gap-1 overflow-hidden border-b border-hairline bg-well text-muted-foreground"
        data-testid={`artifact-preview-video-${artifact.slug}`}
      >
        {src ? (
          <video
            src={src}
            muted
            playsInline
            preload="metadata"
            className="h-full w-full object-cover"
          />
        ) : (
          <>
            <Play className="size-6 text-accent" />
            <span className="font-mono text-2xs uppercase">VIDEO</span>
          </>
        )}
      </div>
    );
  }

  if (artifact.kind === "pdf") {
    return (
      <div className="flex h-28 w-full flex-col items-center justify-center gap-1 border-b border-hairline bg-well text-muted-foreground">
        <FileText className="size-6 text-destructive/80" />
        <span className="font-mono text-2xs uppercase">PDF</span>
      </div>
    );
  }

  if (artifact.kind === "excalidraw" && content?.text != null) {
    return (
      <div
        className="h-28 w-full overflow-hidden border-b border-hairline bg-well"
        data-testid={`artifact-preview-excalidraw-${artifact.slug}`}
      >
        <ExcalidrawPreview content={content.text} title={artifact.title} thumbnail />
      </div>
    );
  }

  if ((artifact.kind === "markdown" || artifact.kind === "text") && content?.text) {
    return (
      <div className="h-28 w-full overflow-hidden border-b border-hairline bg-well p-2.5 text-left">
        <pre className="line-clamp-6 whitespace-pre-wrap font-mono text-3xs leading-relaxed text-muted-foreground">
          {content.text.slice(0, 400)}
        </pre>
      </div>
    );
  }

  const PlaceholderIcon = artifact.kind === "image" ? ImageIcon : FileCode2;
  return (
    <div className="flex h-28 w-full items-center justify-center border-b border-hairline bg-well text-faint">
      <PlaceholderIcon className="size-6" />
    </div>
  );
}

/**
 * Right panel `Artifacts` tab for local session artifacts (PRO-245).
 * Shows empty state, drop zone (`Drop HTML, images or PDFs`), and a grid of
 * sandboxed cards that open full-size in a centre tab.
 */
export function LocalArtifactsTab({
  sessionId,
  cwd,
  tabId,
  active,
}: {
  sessionId: string;
  cwd: string;
  tabId: string | null;
  active: boolean;
}) {
  const { artifacts, loading, error, reload } = useLocalArtifacts(sessionId, active);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const needle = query.trim().toLowerCase();
  const visibleArtifacts = useMemo(() => {
    if (!needle) return artifacts;
    return artifacts.filter(
      (artifact) =>
        artifact.title.toLowerCase().includes(needle) ||
        artifact.slug.toLowerCase().includes(needle) ||
        artifact.kind.toLowerCase().includes(needle) ||
        (artifact.sourceTabTitle?.toLowerCase().includes(needle) ?? false),
    );
  }, [artifacts, needle]);

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (!list.length) return;
      setUploading(true);
      setDropError(null);
      try {
        for (const file of list) {
          const base64 = await fileToBase64(file);
          await localArtifactsApi.publishBytes(sessionId, file.name, base64, {
            sourceTabId: tabId,
            sourceTabTitle: "Dropped",
          });
        }
        await reload();
      } catch (err) {
        setDropError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploading(false);
      }
    },
    [sessionId, tabId, reload],
  );

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setDragging(true);
  }, []);

  const onDragLeave = useCallback((event: React.DragEvent) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      if (event.dataTransfer?.files?.length) {
        void handleFiles(event.dataTransfer.files);
      }
    },
    [handleFiles],
  );

  const openCard = (artifact: LocalArtifactRecord) => {
    openArtifactTab(sessionId, cwd, {
      slug: artifact.slug,
      title: artifact.title,
      version: artifact.latestVersion,
    });
  };

  return (
    <div
      className="@container flex h-full flex-col overflow-y-auto scrollbar-thin p-3"
      data-testid="panel-artifacts"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPTED_ARTIFACT_EXTENSIONS.join(",")}
        className="hidden"
        data-testid="artifacts-file-input"
        onChange={(event) => {
          if (event.target.files?.length) {
            void handleFiles(event.target.files);
            event.target.value = "";
          }
        }}
      />

      {/* Drop zone always reachable for HTML, images or PDFs */}
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        data-testid="artifacts-drop-zone"
        data-dragging={dragging ? "true" : "false"}
        className={cn(
          "flex w-full shrink-0 items-center justify-center gap-2 rounded-xl border border-dashed px-3 py-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
          dragging
            ? "border-accent bg-accent/10 text-foreground"
            : "border-hairline-strong bg-card/70 text-muted-foreground hover:border-foreground/30 hover:bg-veil-raised hover:text-foreground",
        )}
      >
        <Upload className="size-3.5 shrink-0" />
        <span>{uploading ? "Adding artifact…" : "Drop HTML, images or PDFs"}</span>
      </button>

      {artifacts.length > 1 && (
        <div className="mt-2.5 flex h-8 shrink-0 items-center gap-2 rounded-full border border-hairline bg-well px-3 transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20">
          <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter session artifacts…"
            aria-label="Filter session artifacts"
            data-testid="artifacts-search-input"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-faint outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear artifact filter"
              onClick={() => setQuery("")}
              className="grid size-4 shrink-0 place-items-center rounded-full text-faint hover:bg-veil-strong hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
            </button>
          )}
        </div>
      )}

      {(dropError || error) && (
        <p role="alert" className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {dropError ?? error}
        </p>
      )}

      {loading && artifacts.length === 0 ? (
        <div
          role="status"
          data-testid="artifacts-loading"
          className="mt-3 grid grid-cols-1 gap-2.5 @[480px]:grid-cols-2"
        >
          {[0, 1].map((slot) => (
            <div
              key={slot}
              className="overflow-hidden rounded-xl border border-hairline bg-card shadow-surface"
            >
              <div className="h-28 w-full animate-pulse border-b border-hairline bg-well" />
              <div className="space-y-1.5 p-2.5">
                <div className="h-3 w-2/3 animate-pulse rounded bg-well" />
                <div className="h-2.5 w-1/3 animate-pulse rounded bg-well" />
              </div>
            </div>
          ))}
        </div>
      ) : !loading && artifacts.length === 0 ? (
        <div
          className="flex flex-1 flex-col items-center justify-center px-3 py-8 text-center"
          data-testid="artifacts-empty"
        >
          <span
            aria-hidden
            className="grid size-10 place-items-center rounded-xl border border-hairline bg-veil-raised text-muted-foreground"
          >
            <FileCode2 className="size-5" />
          </span>
          <p className="mt-3 text-xs font-medium text-foreground">Nothing published yet</p>
          <p className="mt-1 max-w-64 text-xs leading-relaxed text-muted-foreground">
            Pages an agent publishes for this session appear here with sandboxed previews.
          </p>
          <pre
            className="mt-3 w-full max-w-64 overflow-x-auto rounded-lg border border-hairline bg-well px-3 py-2 text-left font-mono text-2xs leading-relaxed text-muted-foreground"
            data-testid="artifacts-publish-hint"
          >
            {PUBLISH_HINT}
          </pre>
        </div>
      ) : visibleArtifacts.length === 0 ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center"
          data-testid="artifacts-no-match"
        >
          <p className="text-xs text-muted-foreground">No artifacts match &ldquo;{query.trim()}&rdquo;.</p>
          <Button type="button" variant="secondary" size="xs" onClick={() => setQuery("")}>
            <X /> Clear filter
          </Button>
        </div>
      ) : (
        <div
          className="mt-3 grid grid-cols-1 gap-2.5 @[480px]:grid-cols-2"
          data-testid="artifacts-grid"
        >
          {visibleArtifacts.map((artifact) => (
            <button
              key={artifact.slug}
              type="button"
              onClick={() => openCard(artifact)}
              data-testid={`artifact-card-${artifact.slug}`}
              className="group flex flex-col overflow-hidden rounded-xl border border-hairline bg-card text-left shadow-surface outline-none transition-colors hover:border-hairline-strong hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            >
              <ArtifactThumbnail sessionId={sessionId} artifact={artifact} />
              <div className="flex flex-col gap-1 p-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                    {artifact.title}
                  </span>
                  <span
                    className="shrink-0 rounded bg-veil-strong px-1.5 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums"
                    data-testid={`artifact-version-${artifact.slug}`}
                  >
                    v{artifact.latestVersion}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 text-2xs text-faint">
                  <span className="shrink-0">{formatArtifactTime(artifact.updatedAt)}</span>
                  {artifact.sourceTabTitle && (
                    <>
                      <span>·</span>
                      <span className="min-w-0 truncate">{artifact.sourceTabTitle}</span>
                    </>
                  )}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
