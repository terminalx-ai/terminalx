import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { AtSign, Code, ExternalLink, Eye, FolderOpen, ShieldCheck } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { Markdown } from "@/components/chat/Markdown";
import { ExcalidrawPreview } from "@/components/preview/ExcalidrawPreview";
import type { ArtifactEditorEntry } from "@/lib/editors";
import { getSessionStore } from "@/lib/sessions";
import { getTerminalState } from "@/lib/terminal";
import {
  ARTIFACT_SANDBOX,
  addArtifactToChat,
  artifactDataUrl,
  buildSandboxedHtml,
  formatArtifactBytes,
  formatArtifactTime,
  localArtifactsApi,
  type LocalArtifactContent,
  type LocalArtifactRecord,
} from "@/lib/localArtifacts";

const PdfSurface = lazy(() => import("@/components/editor/PdfSurface"));

/**
 * Full-size local artifact viewer opened in a centre tab (PRO-245).
 * Displays `'Sandboxed'` badge, version selector (`v1`, `v2`, …), `'Add to chat'`
 * (`@path`), `'Open in browser'`, and `'Reveal file'`.
 */
export function LocalArtifactViewer({
  entry,
  visible,
}: {
  entry: ArtifactEditorEntry;
  visible: boolean;
}) {
  const { sessionId, slug } = entry.artifact;
  const [record, setRecord] = useState<LocalArtifactRecord | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(
    entry.artifact.version ?? null,
  );
  const [content, setContent] = useState<LocalArtifactContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addedNotice, setAddedNotice] = useState(false);
  const [excalidrawMode, setExcalidrawMode] = useState<"preview" | "source">("preview");

  useEffect(() => {
    setSelectedVersion(entry.artifact.version ?? null);
    setExcalidrawMode("preview");
  }, [entry.artifact.slug, entry.artifact.version]);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    localArtifactsApi
      .list(sessionId)
      .then((list) => {
        if (!live) return;
        const found = list.find((a) => a.slug === slug) ?? null;
        setRecord(found);
      })
      .catch(() => {
        if (live) setRecord(null);
      });
    return () => {
      live = false;
    };
  }, [sessionId, slug, visible]);

  const activeVersion = selectedVersion ?? record?.latestVersion ?? null;

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setError(null);
    localArtifactsApi
      .content(sessionId, slug, activeVersion)
      .then((res) => {
        if (live) setContent(res);
      })
      .catch((err) => {
        if (live) {
          setContent(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      live = false;
    };
  }, [sessionId, slug, activeVersion, visible]);

  useEffect(() => {
    if (!addedNotice) return;
    const id = window.setTimeout(() => setAddedNotice(false), 1600);
    return () => window.clearTimeout(id);
  }, [addedNotice]);

  const versions = record?.versions ?? [];
  const title = content?.title ?? record?.title ?? entry.artifact.title;
  const shownVersion = content?.version ?? activeVersion ?? 1;
  const dataUrl = useMemo(() => (content ? artifactDataUrl(content) : null), [content]);

  const handleAddToChat = () => {
    if (!content?.path) return;
    const store = getSessionStore();
    const session = store.sessions.find((s) => s.id === sessionId);
    const selected = getTerminalState().selected[sessionId];
    const selectedAgentId =
      selected?.kind === "agent" && session?.tabs.some((t) => t.id === selected.id)
        ? selected.id
        : null;
    const targetTabId =
      selectedAgentId ?? session?.tabs.find((t) => t.harness !== "terminal")?.id ?? null;
    if (targetTabId) {
      addArtifactToChat(targetTabId, content.path);
      setAddedNotice(true);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="local-artifact-viewer">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground" data-testid="artifact-viewer-title">
          {title}
        </span>

        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-add/30 bg-add/10 px-1.5 py-0.5 text-2xs font-medium text-add"
          data-testid="artifact-sandboxed-badge"
        >
          <ShieldCheck className="size-3" />
          Sandboxed
        </span>

        {versions.length > 0 ? (
          <OnyxSelect
            variant="compact"
            aria-label="Artifact version"
            value={String(shownVersion)}
            onValueChange={(next) => setSelectedVersion(Number(next))}
            data-testid="artifact-version-select"
            className="h-6 px-2 font-mono text-2xs"
            options={versions.map((ver) => ({
              value: String(ver.version),
              label: `v${ver.version} · ${formatArtifactTime(ver.createdAt)}`,
            }))}
          />
        ) : (
          <span className="rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
            v{shownVersion}
          </span>
        )}

        {content && (
          <span className="shrink-0 text-2xs text-faint">
            {formatArtifactBytes(content.sizeBytes)}
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {content?.kind === "excalidraw" && (
            <Segmented<"preview" | "source">
              aria-label="Excalidraw view"
              value={excalidrawMode}
              onChange={setExcalidrawMode}
              options={[
                {
                  value: "preview",
                  "aria-label": "Preview",
                  title: "Preview",
                  label: (
                    <>
                      <Eye aria-hidden className="size-3" />
                      <span>Preview</span>
                    </>
                  ),
                },
                {
                  value: "source",
                  "aria-label": "JSON Source",
                  title: "JSON Source",
                  label: (
                    <>
                      <Code aria-hidden className="size-3" />
                      <span>JSON</span>
                    </>
                  ),
                },
              ]}
            />
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!content?.path}
            onClick={handleAddToChat}
            data-testid="artifact-add-to-chat"
          >
            <AtSign className="size-3" />
            {addedNotice ? "Added to chat" : "Add to chat"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void localArtifactsApi.openInBrowser(sessionId, slug, shownVersion)}
            data-testid="artifact-open-in-browser"
          >
            <ExternalLink className="size-3" />
            Open in browser
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void localArtifactsApi.revealFile(sessionId, slug, shownVersion)}
            data-testid="artifact-reveal-file"
          >
            <FolderOpen className="size-3" />
            Reveal file
          </Button>
        </div>
      </header>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {error ? (
          <div className="p-6 text-xs text-destructive" role="alert">
            {error}
          </div>
        ) : !content ? (
          <div className="p-6 text-xs text-muted-foreground">Loading artifact…</div>
        ) : content.kind === "html" && content.text != null ? (
          <iframe
            title={title}
            sandbox={ARTIFACT_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={buildSandboxedHtml(content.text)}
            data-testid="local-artifact-iframe"
            className="h-full w-full border-0 bg-white"
          />
        ) : content.kind === "image" && dataUrl ? (
          <div className="flex h-full w-full items-center justify-center overflow-auto bg-well p-6">
            <img
              src={dataUrl}
              alt={title}
              data-testid="local-artifact-image"
              className="max-h-full max-w-full rounded-lg border border-hairline object-contain shadow-sm"
            />
          </div>
        ) : content.kind === "video" && dataUrl ? (
          <div className="flex h-full w-full items-center justify-center overflow-auto bg-well p-6">
            <video
              src={dataUrl}
              controls
              preload="metadata"
              aria-label={title}
              data-testid="local-artifact-video"
              className="max-h-full max-w-full rounded-lg border border-hairline bg-black shadow-sm"
            />
          </div>
        ) : content.kind === "pdf" && content.dataBase64 ? (
          <div data-testid="local-artifact-pdf" className="flex h-full w-full flex-col">
            <Suspense fallback={<div className="p-6 text-xs text-muted-foreground">Loading PDF…</div>}>
              <PdfSurface data={content.dataBase64} name={title} />
            </Suspense>
          </div>
        ) : content.kind === "markdown" && content.text != null ? (
          <div className="h-full overflow-y-auto scrollbar-thin px-8 py-6">
            <Markdown text={content.text} className="mx-auto max-w-2xl text-sm" remoteImages={false} webLinksOnly rawHtml={false} />
          </div>
        ) : content.kind === "excalidraw" && content.text != null ? (
          excalidrawMode === "preview" ? (
            <div data-testid="local-artifact-excalidraw" className="h-full w-full">
              <ExcalidrawPreview content={content.text} title={title} />
            </div>
          ) : (
            <pre
              data-testid="local-artifact-excalidraw-source"
              className="h-full overflow-auto scrollbar-thin whitespace-pre-wrap px-6 py-4 font-mono text-xs text-foreground select-text"
            >
              {content.text}
            </pre>
          )
        ) : (
          <pre className="h-full overflow-auto scrollbar-thin whitespace-pre-wrap px-6 py-4 font-mono text-xs text-foreground select-text">
            {content.text ?? ""}
          </pre>
        )}
      </div>
    </div>
  );
}
