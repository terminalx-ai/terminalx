import { useMemo, useState } from "react";
import { FolderSearch, Image as ImageIcon, Sparkles } from "@/icons";
import { convertFileSrc } from "@tauri-apps/api/core";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { openChatLink, parseChatLink, type ChatLinkContext } from "@/lib/chatLinks";
import { fileName, shortPath } from "@/lib/paths";
import { openImageViewer } from "@/lib/imageViewer";
import { showError } from "@/lib/errorToasts";
import { useDisclosure } from "../disclosures";
import { LinkedText } from "../LinkedText";
import { firstLine, ShowMore, ToolOutput, ToolStep, toolStepState } from "./ToolStep";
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

/** How many files, and matches in a file, are listed before "Show more". */
const FILES_SHOWN = 20;
const MATCHES_SHOWN = 5;

/** A search of the code: what for, what it found, and each match, which opens its file at the line. */
export function GrepCard({ call, cwd, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`grep:${call.callId}`, defaultOpen ?? false);
  const [allFiles, setAllFiles] = useState(false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  const scope = typeof input.path === "string" && input.path ? shortPath(input.path, cwd) : typeof input.glob === "string" ? input.glob : null;
  const state = toolStepState(call);
  const failed = state === "failed";
  const parsed = useMemo(() => (call.result?.text && !failed ? parseGrepResult(call.result.text) : null), [call.result?.text, failed]);
  const summary = parsed
    ? parsed.matchCount > 0
      ? `${parsed.matchCount} ${parsed.matchCount === 1 ? "match" : "matches"} in ${parsed.fileCount} ${parsed.fileCount === 1 ? "file" : "files"}`
      : parsed.fileCount > 0
        ? `${parsed.fileCount} ${parsed.fileCount === 1 ? "file" : "files"}`
        : "no matches"
    : null;
  // "No matches" has said it all: there is nothing to open.
  const hasBody = failed ? (call.result?.text.trim().split("\n").length ?? 0) > 1 : !!parsed?.groups.length;
  const files = allFiles ? parsed?.groups ?? [] : parsed?.groups.slice(0, FILES_SHOWN) ?? [];

  return (
    <ToolStep
      testId="grep-card"
      state={state}
      icon={FolderSearch}
      tone="text-merged"
      verb={state === "running" ? "Searching" : failed ? "Couldn't search" : "Searched"}
      label={`search for ${pattern}`}
      target={<><span className="font-mono">{pattern}</span>{scope && <> <span className="text-faint">in</span> <span className="font-mono">{scope}</span></>}</>}
      targetTitle={scope ? `${pattern} in ${scope}` : pattern}
      fact={failed ? firstLine(call.result?.text) : summary && <span data-testid="grep-match-count">{summary}</span>}
      open={open}
      onToggle={hasBody ? () => setOpen((o) => !o) : undefined}
    >
      {!hasBody ? null : failed ? (
        <ToolOutput failed><LinkedText text={call.result!.text.slice(0, 8000)} context={linkContext} /></ToolOutput>
      ) : (
        <div className="max-h-72 space-y-2 overflow-y-auto scrollbar-thin py-0.5">
          {files.map((group) => <GrepFile key={group.file} group={group} cwd={cwd} linkContext={linkContext} />)}
          {!!parsed && parsed.groups.length > files.length && (
            <ShowMore onClick={() => setAllFiles(true)}>Show {parsed.groups.length - files.length} more files</ShowMore>
          )}
        </div>
      )}
    </ToolStep>
  );
}

function GrepFile({ group, cwd, linkContext }: { group: GrepFileGroup; cwd?: string; linkContext?: ChatLinkContext }) {
  const [all, setAll] = useState(false);
  const matches = all ? group.matches : group.matches.slice(0, MATCHES_SHOWN);
  const openAt = (line?: string) => {
    if (!linkContext) return;
    void openChatLink(parseChatLink(line ? `${group.file}:${line}` : group.file), linkContext).catch((error) => showError(`Couldn't open ${fileName(group.file)}`, error));
  };
  const lineClass = "block w-full truncate rounded px-1 text-left font-mono outline-none enabled:hover:bg-surface-hover enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";
  return (
    <div className="text-muted-foreground">
      <button type="button" disabled={!linkContext} title={group.file} onClick={() => openAt(group.matches[0]?.line)} className={`${lineClass} text-foreground`}>{shortPath(group.file, cwd)}</button>
      {matches.map((match, index) => (
        <button key={index} type="button" disabled={!linkContext} onClick={() => openAt(match.line)} className={lineClass}>
          <span aria-hidden className="mr-2 inline-block min-w-8 text-right tabular-nums text-faint">{match.line}</span>{match.text.trim()}
        </button>
      ))}
      {matches.length < group.matches.length && <div className="pl-10"><ShowMore onClick={() => setAll(true)}>Show {group.matches.length - matches.length} more in this file</ShowMore></div>}
    </div>
  );
}

const IMAGE_BUTTON = "tx-pressable block cursor-zoom-in overflow-hidden rounded-lg outline-none hairline focus-visible:ring-2 focus-visible:ring-ring/40";

/** An image the agent looked at: the picture itself, under the step that read it. */
export function ImageReadCard({ call, cwd }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : "";
  const imageUrl = call.result?.images?.[0]?.url || path;
  const state = toolStepState(call);
  const label = fileName(path) || "Image";
  const displayPath = path ? shortPath(path, cwd) : "";

  return (
    <ToolStep
      testId="image-read-card"
      state={state}
      icon={ImageIcon}
      tone="text-info"
      verb={state === "running" ? "Looking at image" : state === "failed" ? "Couldn't read image" : "Looked at image"}
      target={displayPath && <span className="font-mono">{displayPath}</span>}
      targetTitle={path}
      fact={state === "failed" ? firstLine(call.result?.text) : null}
    >
      {state !== "failed" && imageUrl && (
        <button type="button" onClick={() => openImageViewer([{ src: assetSrc(imageUrl), name: label, path: path || undefined }], 0)} className={IMAGE_BUTTON} aria-label={`Preview ${label}`}>
          <PrivacyImage src={assetSrc(imageUrl)} alt={label} className="max-h-48 max-w-full object-contain" />
        </button>
      )}
    </ToolStep>
  );
}

/** Images the agent made: what it asked for, then the pictures. */
export function ImageGenCard({ call }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : typeof input.description === "string" ? input.description.trim() : "";
  const size = typeof input.size === "string" ? input.size : typeof input.aspect_ratio === "string" ? input.aspect_ratio : null;
  const state = toolStepState(call);
  const images = call.result?.images ?? [];

  return (
    <ToolStep
      testId="image-gen-card"
      state={state}
      icon={Sparkles}
      tone="text-thinking"
      verb={state === "running" ? "Making image" : state === "failed" ? "Couldn't make image" : images.length > 1 ? `Made ${images.length} images` : "Made image"}
      fact={state === "failed" ? firstLine(call.result?.text) : size}
    >
      {(prompt || images.length > 0) && (
        <div className="space-y-2">
          {prompt && <p className="max-w-[70ch] text-muted-foreground select-text">{prompt}</p>}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {images.map((image, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => openImageViewer(images.map((item) => ({ src: assetSrc(item.url), name: item.name || "Generated image" })), index)}
                  className={IMAGE_BUTTON}
                  aria-label={`View ${image.name || "generated image"}`}
                >
                  <PrivacyImage src={assetSrc(image.url)} alt={image.name || "Generated image"} className="max-h-56 max-w-full object-contain" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </ToolStep>
  );
}
