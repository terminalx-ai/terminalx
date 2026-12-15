import { useMemo } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { ChevronRight, CircleAlert, FolderSearch, Image as ImageIcon, Sparkles } from "@/icons";
import { convertFileSrc } from "@tauri-apps/api/core";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { cn } from "@/lib/cn";
import { fileName, shortPath } from "@/lib/paths";
import { openImageViewer } from "@/lib/imageViewer";
import { useDisclosure } from "../disclosures";
import { LinkedText } from "../LinkedText";
import type { ToolCardProps } from "./types";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

export function isImagePath(path?: string | null): boolean {
  return !!path && IMAGE_EXT_RE.test(path.trim());
}

function assetSrc(raw: string): string {
  if (/^(data:|blob:|https?:|asset:)/i.test(raw)) return raw;
  try {
    return convertFileSrc(raw);
  } catch {
    return raw;
  }
}

interface GrepFileGroup {
  file: string;
  matches: { line?: string; text: string }[];
}

export function parseGrepResult(text: string): { matchCount: number; fileCount: number; groups: GrepFileGroup[] } {
  const lines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (!lines.length || /^no (?:files|matches)/i.test(lines[0].trim())) {
    return { matchCount: 0, fileCount: 0, groups: [] };
  }
  const foundFiles = lines[0].match(/^Found (\d+) files?/i);
  if (foundFiles) {
    const fileLines = lines.slice(1);
    return {
      matchCount: 0,
      fileCount: Number(foundFiles[1]),
      groups: fileLines.map((f) => ({ file: f.trim(), matches: [] })),
    };
  }
  const byFile = new Map<string, { line?: string; text: string }[]>();
  let matchCount = 0;
  for (const line of lines) {
    const m = line.match(/^(.+?):(\d+)[:-](.*)$/);
    if (m) {
      matchCount++;
      const list = byFile.get(m[1]) ?? [];
      list.push({ line: m[2], text: m[3] });
      byFile.set(m[1], list);
    }
  }
  if (matchCount > 0) {
    return {
      matchCount,
      fileCount: byFile.size,
      groups: [...byFile.entries()].map(([file, matches]) => ({ file, matches })),
    };
  }
  // Plain file path list (files_with_matches output mode)
  return {
    matchCount: 0,
    fileCount: lines.length,
    groups: lines.map((f) => ({ file: f.trim(), matches: [] })),
  };
}

/** Specialized card for `Grep` tool calls with match/file counts and grouped previews (03.11, PRO-227). */
export function GrepCard({ call, cwd, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`grep:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  const scope = typeof input.path === "string" && input.path ? shortPath(input.path, cwd) : typeof input.glob === "string" ? input.glob : null;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const parsed = useMemo(() => (call.result?.text && !failed ? parseGrepResult(call.result.text) : null), [call.result?.text, failed]);
  const summary = parsed
    ? parsed.matchCount > 0
      ? `${parsed.matchCount} ${parsed.matchCount === 1 ? "match" : "matches"} in ${parsed.fileCount} ${parsed.fileCount === 1 ? "file" : "files"}`
      : parsed.fileCount > 0
        ? `${parsed.fileCount} ${parsed.fileCount === 1 ? "file" : "files"}`
        : "no matches"
    : null;
  const hasBody = !!call.result?.text?.trim();

  const headerContent = (
    <>
      {!done ? (
        <ProcessingMark state="processing" tone="info" decorative className="size-3.5 shrink-0" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <FolderSearch className="size-3.5 shrink-0 text-merged" />
      )}
      <span className="shrink-0 font-medium text-foreground">{done ? "Searched" : "Searching"}</span>
      {pattern && (
        <span className="min-w-0 truncate rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground/90" title={pattern}>
          /{pattern}/
        </span>
      )}
      {scope && <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">in {scope}</span>}
      {summary && (
        <span className="ml-auto shrink-0 tabular-nums text-2xs text-faint" data-testid="grep-match-count">
          {summary}
        </span>
      )}
      {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", !summary && "ml-auto", open && "rotate-90")} />}
    </>
  );

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="grep-card">
      {hasBody ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs">
          {headerContent}
        </div>
      )}
      {open && hasBody && (
        <div className="max-h-72 overflow-y-auto scrollbar-thin border-t border-hairline px-3 py-2 text-xs">
          {failed || !parsed || parsed.groups.length === 0 ? (
            <pre className={cn("font-mono text-2xs whitespace-pre-wrap select-text", failed ? "text-destructive" : "text-muted-foreground")}>
              <LinkedText text={call.result!.text.slice(0, 8000)} context={linkContext} />
            </pre>
          ) : (
            <div className="space-y-2">
              {parsed.groups.slice(0, 20).map((group) => (
                <div key={group.file}>
                  <div className="flex items-center justify-between gap-2 font-mono text-2xs font-medium text-foreground">
                    <span className="truncate">{shortPath(group.file, cwd)}</span>
                    {group.matches.length > 0 && (
                      <span className="shrink-0 text-faint">{group.matches.length}</span>
                    )}
                  </div>
                  {group.matches.length > 0 && (
                    <div className="mt-0.5 space-y-0.5 border-l border-hairline pl-2 font-mono text-2xs text-muted-foreground">
                      {group.matches.slice(0, 5).map((m, i) => (
                        <div key={i} className="truncate">
                          {m.line && <span className="mr-1.5 text-faint">{m.line}:</span>}
                          <span>{m.text.trim()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Specialized card for `Read` tool calls targeting an image file (03.11, PRO-227). */
export function ImageReadCard({ call, cwd }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : "";
  const imageUrl = call.result?.images?.[0]?.url || path;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const label = fileName(path) || "Image";
  const displayPath = path ? shortPath(path, cwd) : "";

  return (
    <div className="my-2 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-testid="image-read-card">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs">
        {!done ? (
          <ProcessingMark state="processing" tone="info" decorative className="size-3.5 shrink-0" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <ImageIcon className="size-3.5 shrink-0 text-info" />
        )}
        <span className="shrink-0 font-medium text-foreground">{done ? "Read image" : "Reading image"}</span>
        {displayPath && (
          <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground" title={displayPath}>
            {displayPath}
          </span>
        )}
      </div>
      {!failed && imageUrl && (
        <div className="border-t border-hairline bg-well/40 p-2.5">
          <button
            type="button"
            onClick={() => openImageViewer([{ src: assetSrc(imageUrl), name: label, path: path || undefined }], 0)}
            className="cursor-zoom-in overflow-hidden rounded-lg border border-hairline outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            aria-label={`Preview ${label}`}
          >
            <PrivacyImage src={assetSrc(imageUrl)} alt={label} className="max-h-48 max-w-full rounded-md object-contain" />
          </button>
        </div>
      )}
      {failed && call.result?.text && (
        <p className="border-t border-hairline px-3 py-2 font-mono text-2xs text-destructive">{call.result.text}</p>
      )}
    </div>
  );
}

/** Specialized card for image generation tools (03.11, PRO-227). */
export function ImageGenCard({ call }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : typeof input.description === "string" ? input.description.trim() : "";
  const size = typeof input.size === "string" ? input.size : typeof input.aspect_ratio === "string" ? input.aspect_ratio : null;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const images = call.result?.images ?? [];

  return (
    <div className="my-2 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-testid="image-gen-card">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs">
        {!done ? (
          <ProcessingMark state="processing" tone="info" decorative className="size-3.5 shrink-0" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Sparkles className="size-3.5 shrink-0 text-accent" />
        )}
        <span className="shrink-0 font-medium text-foreground">{done ? "Generated image" : "Generating image"}</span>
        {size && <span className="rounded bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">{size}</span>}
      </div>
      {prompt && (
        <p className="border-t border-hairline px-3 py-2 text-xs text-muted-foreground">{prompt}</p>
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-hairline bg-well/40 p-2.5">
          {images.map((im, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() =>
                openImageViewer(
                  images.map((item) => ({ src: assetSrc(item.url), name: item.name || "Generated image" })),
                  idx,
                )
              }
              className="cursor-zoom-in overflow-hidden rounded-lg border border-hairline outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              aria-label={`View ${im.name || "generated image"}`}
            >
              <PrivacyImage src={assetSrc(im.url)} alt={im.name || "Generated image"} className="max-h-56 max-w-full object-contain" />
            </button>
          ))}
        </div>
      )}
      {failed && call.result?.text && (
        <p className="border-t border-hairline px-3 py-2 font-mono text-2xs text-destructive">{call.result.text}</p>
      )}
    </div>
  );
}
