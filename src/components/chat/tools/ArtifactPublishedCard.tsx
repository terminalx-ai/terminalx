import { FileCode2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { showError } from "@/lib/errorToasts";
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

  const run = (action: () => Promise<unknown>, failed: string) => void Promise.resolve(action()).catch((error) => showError(failed, error));

  return (
    <div className="tx-quiet my-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl py-2.5 pr-2.5 pl-4" data-testid="artifact-published-card">
      <FileCode2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 basis-48">
        <div className="truncate text-body font-medium text-foreground" data-testid="artifact-card-title" title={input.path}>{title}</div>
        <div className="truncate text-support text-muted-foreground">
          Artifact published · <span data-testid="artifact-card-version">v{version}</span>{sizeLabel && ` · ${sizeLabel}`}
        </div>
      </div>
      {canAct && (
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => run(() => localArtifactsApi.revealFile(sessionId, slug, version), "Couldn't show the file")} data-testid="artifact-card-reveal">Show file</Button>
          <Button variant="ghost" size="sm" onClick={() => run(() => localArtifactsApi.openInBrowser(sessionId, slug, version), "Couldn't open the artifact in the browser")} data-testid="artifact-card-open-browser">Open in browser</Button>
          <Button variant="secondary" size="sm" onClick={() => openArtifactTab(sessionId, cwd ?? "", { slug, title, version })} data-testid="artifact-card-open">Open</Button>
        </div>
      )}
    </div>
  );
}
