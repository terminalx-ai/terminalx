import { ExternalLink, FileCode2, FolderOpen, Eye } from "@/icons";
import { Button } from "@/components/ui/button";
import { openArtifactTab } from "@/lib/editors";
import { formatArtifactBytes, localArtifactsApi } from "@/lib/localArtifacts";
import type { ToolCardProps } from "./types";

interface PublishedArtifactInput {
  sessionId?: string;
  slug?: string;
  title?: string;
  version?: number;
  kind?: string;
  sizeBytes?: number;
  path?: string;
}

/**
 * Chat card `'Artifact published'` rendered on `terminalx artifact publish` calls (PRO-245).
 * Offers `Open` (centre tab), `Open in browser`, and `Reveal file`.
 */
export function ArtifactPublishedCard({ call, sessionId: propSessionId, cwd }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as PublishedArtifactInput;
  const sessionId = input.sessionId ?? propSessionId ?? "";
  const slug = input.slug ?? "";
  const title = input.title ?? (slug || "Artifact");
  const version = typeof input.version === "number" ? input.version : 1;
  const sizeLabel = typeof input.sizeBytes === "number" ? formatArtifactBytes(input.sizeBytes) : null;

  const canAct = !!sessionId && !!slug;

  return (
    <div
      className="my-2.5 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle"
      data-testid="artifact-published-card"
    >
      <div className="flex items-center gap-2 border-b border-border-subtle px-3.5 py-2">
        <FileCode2 className="size-3.5 shrink-0 text-accent" />
        <span className="text-xs font-medium text-foreground">Artifact published</span>
        <span
          className="rounded bg-veil-strong px-1.5 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums"
          data-testid="artifact-card-version"
        >
          v{version}
        </span>
        {sizeLabel && <span className="ml-auto text-2xs text-faint">{sizeLabel}</span>}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground" data-testid="artifact-card-title">
            {title}
          </div>
          {input.path && (
            <div className="truncate font-mono text-2xs text-muted-foreground" title={input.path}>
              {input.path}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={!canAct}
            onClick={() => openArtifactTab(sessionId, cwd ?? "", { slug, title, version })}
            data-testid="artifact-card-open"
          >
            <Eye className="size-3" />
            Open
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!canAct}
            onClick={() => void localArtifactsApi.openInBrowser(sessionId, slug, version)}
            data-testid="artifact-card-open-browser"
          >
            <ExternalLink className="size-3" />
            Open in browser
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!canAct}
            onClick={() => void localArtifactsApi.revealFile(sessionId, slug, version)}
            data-testid="artifact-card-reveal"
          >
            <FolderOpen className="size-3" />
            Reveal file
          </Button>
        </div>
      </div>
    </div>
  );
}
