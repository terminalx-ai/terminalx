import { useEffect, useState } from "react";
import { AttachmentPreview, hasTextPreview, isDrawableImage, useTextSnippet } from "./AttachmentPreview";
import { convertFileSrc } from "@tauri-apps/api/core";
import { fs } from "@/lib/api";
import { openAttachment, setLastFocused } from "@/lib/editors";
import { openImageViewer, type ViewerImage } from "@/lib/imageViewer";
import { isAbsolute, shortPath } from "@/lib/paths";
import { countLines, isPastedTextFileName, pastedTextTitle } from "@/lib/smartPaste";
import { cn } from "@/lib/cn";
import { formatSize } from "@/lib/workspaceSizes";

type SentFile = { name: string; path?: string; size?: number };

/** A stored attachment as the web view loads it: the asset protocol is scoped to the attachments folder. */
function assetUrl(path: string): string | undefined {
  try {
    return convertFileSrc(path);
  } catch {
    return undefined;
  }
}

/**
 * The files attached to a message the reader sent (PRO-290, screen 03.22),
 * above its text, each with the preview it had in the composer (PRO-461):
 * an image's thumbnail opens the image viewer on the message's images; any
 * other file is a card that opens its stored copy in a file tab of the
 * session, with the time the message was sent. Without `open` (a message
 * still sending, or a cloud session's file, which is not on this computer)
 * the cards only name the files.
 */
export function MessageFiles({ files, sessionId, sentAt, cwd, open, hasText = true }: {
  files: readonly SentFile[];
  sessionId?: string;
  sentAt?: string;
  cwd?: string;
  open: boolean;
  hasText?: boolean;
}) {
  if (!files.length) return null;
  const local = (file: SentFile) => open && !!sessionId && isAbsolute(file.path);
  const images: (ViewerImage & { at: number })[] = files.flatMap((file, at) => {
    const src = local(file) && isDrawableImage(file.name) ? assetUrl(file.path!) : undefined;
    return src ? [{ src, name: file.name, path: file.path, at }] : [];
  });
  return (
    <div className={cn(hasText && "mb-2", "flex flex-wrap items-end gap-2 whitespace-normal")} data-testid="message-files">
      {files.map((file, i) => {
        const openable = local(file);
        const image = images.find((im) => im.at === i);
        return (
          <SentFileCard
            key={`${i}:${file.path ?? file.name}`}
            file={file}
            thumbnail={image?.src}
            readText={openable && !image && hasTextPreview(file.name)}
            onView={image ? () => openImageViewer(images.map(({ at: _, ...shown }) => shown), images.indexOf(image)) : undefined}
            onOpen={openable ? () => {
              openAttachment(sessionId!, { path: file.path!, name: file.name }, sentAt, cwd);
              setLastFocused("editor");
            } : undefined}
          />
        );
      })}
    </div>
  );
}

function SentFileCard({ file, thumbnail, readText, onView, onOpen }: {
  file: SentFile;
  thumbnail?: string;
  readText: boolean;
  onView?: () => void;
  onOpen?: () => void;
}) {
  const text = useTextSnippet(file.path, readText);
  const meta = file.path ? shortPath(file.path) : undefined;
  const pastedNote = isPastedTextFileName(file.name)
    ? (file.size != null ? `Pasted text · ${formatSize(file.size)}` : "Pasted text")
    : undefined;
  return (
    <AttachmentPreview
      name={file.name}
      displayName={isPastedTextFileName(file.name) ? pastedTextTitle(file.name) : undefined}
      size={file.size}
      thumbnail={thumbnail}
      text={text}
      note={pastedNote}
      onView={onView}
      // A thumbnail that does not draw falls back to the card, which still opens the file.
      onOpen={onOpen}
      title={meta}
    />
  );
}

const PASTED_COLLAPSE_LINES = 6;
const PASTED_COLLAPSE_CHARS = 420;

/**
 * Full-width readable pasted-text blocks rendered inline inside a sent user bubble.
 * Reads each stored pasted-text file via `fs.readText`, clamps long content (~6 lines / 150px)
 * with a bottom fade, and offers a "Show more · <size> (<N> lines)" / "Show less" toggle.
 */
export function PastedMessageBlocks({ files, open, hasTextAbove = false }: {
  files: readonly SentFile[];
  open: boolean;
  hasTextAbove?: boolean;
}) {
  if (!files.length) return null;
  return (
    <div className={cn("flex min-w-0 flex-col gap-2.5", hasTextAbove && "mt-2.5 border-t border-hairline pt-2.5")} data-testid="pasted-message-blocks">
      {files.map((file, i) => (
        <PastedMessageBlock key={`${i}:${file.path ?? file.name}`} file={file} readable={open && isAbsolute(file.path)} />
      ))}
    </div>
  );
}

function PastedMessageBlock({ file, readable }: { file: SentFile; readable: boolean }) {
  const [content, setContent] = useState<string | null>(null);
  const [failed, setFailed] = useState(!readable);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
    if (!readable || !file.path) {
      setContent(null);
      setFailed(true);
      return;
    }
    let live = true;
    setFailed(false);
    void Promise.resolve(fs.readText(file.path))
      .then((read) => {
        if (!live) return;
        if (read && !read.binary) {
          setContent(read.content);
        } else {
          setContent(null);
          setFailed(true);
        }
      })
      .catch(() => {
        if (!live) return;
        setContent(null);
        setFailed(true);
      });
    return () => { live = false; };
  }, [file.path, readable]);

  const sizeLabel = file.size != null ? formatSize(file.size) : null;
  if (failed || content === null) {
    const fallbackLabel = sizeLabel ? `${pastedTextTitle(file.name)} · ${sizeLabel}` : pastedTextTitle(file.name);
    return (
      <div className="min-w-0 text-xs text-muted-foreground" data-testid="pasted-text-fallback">
        {fallbackLabel}
      </div>
    );
  }

  const lines = countLines(content);
  const collapsible = lines > PASTED_COLLAPSE_LINES || content.length > PASTED_COLLAPSE_CHARS;
  const clamped = collapsible && !expanded;
  const linePart = `${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
  const moreLabel = sizeLabel ? `Show more · ${sizeLabel} (${linePart})` : `Show more · ${linePart}`;

  return (
    <div className="min-w-0 w-full" data-testid="pasted-text-block">
      <div className={cn("relative min-w-0 w-full", clamped && "max-h-[150px] overflow-hidden")}>
        <div className="min-w-0 w-full whitespace-pre-wrap wrap-anywhere select-text text-sm leading-relaxed text-foreground">
          {content}
        </div>
        {clamped && (
          <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-raised via-raised/70 to-transparent" />
        )}
      </div>
      {collapsible && (
        <button
          type="button"
          data-testid="pasted-text-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1.5 inline-flex items-center text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded-sm"
        >
          {expanded ? "Show less" : moreLabel}
        </button>
      )}
    </div>
  );
}
