import { Fragment, useEffect, useState } from "react";
import { Check, Copy } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { FileChip } from "./FileChip";
import { AttachmentPreview } from "./AttachmentPreview";
import { fs } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { openImageViewer } from "@/lib/imageViewer";
import { summaryParts, type Refusal } from "@/lib/attachmentRules";
import { countLines, isPastedTextFileName, longPasteLabel, pastedTextTitle } from "@/lib/smartPaste";
import { cn } from "@/lib/cn";
import type { Attachment, Attachments } from "./useImageAttachments";

/** What a refused chip says after its name. */
const REFUSED_LABEL: Record<Refusal, string> = { reserved: "reserved name", "too-large": "too large" };

const PART_TONE = { attached: undefined, refused: "text-destructive", notAdded: "text-warning" } as const;

function decodeBase64Utf8(data: string): string | null {
  try {
    const binary = atob(data);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The files on the draft (PRO-290, screen 03.23): a line counting them,
 * "10 attached · 1 refused · 4 not added", then each one with its preview,
 * wrapping (PRO-461): an image as its thumbnail, which opens the image
 * viewer on the draft's images, and any other file as a card with its type,
 * size and, for text, its first lines. A refused file is a red chip with its
 * reason, and is never sent; every one has its remove control.
 */
export function AttachmentChips({ attach, className }: { attach: Attachments; className?: string }) {
  const { attachments, notAdded } = attach;
  const [previewId, setPreviewId] = useState<string | null>(null);
  const previewing = previewId ? attachments.find((a) => a.id === previewId && !a.refused) ?? null : null;
  if (!attachments.length && !notAdded) return null;
  const refused = attachments.filter((a) => a.refused).length;
  const shown = attachments.filter((a) => !a.refused && a.previewUrl);
  const view = (id: string) => openImageViewer(shown.map((a) => ({ src: a.previewUrl!, name: a.name })), shown.findIndex((a) => a.id === id));
  const parts = summaryParts({ attached: attachments.length - refused, refused, notAdded });
  return (
    <div className={cn("mb-1.5 min-w-0 px-1", className)} data-testid="composer-attachments">
      <div className="mb-1.5 text-2xs text-faint" data-testid="attachment-summary">
        {parts.map((part, index) => (
          <Fragment key={part.kind}>
            {index > 0 && <span aria-hidden className="mx-[3px] whitespace-pre"> · </span>}
            <span className={PART_TONE[part.kind]}>{part.text}</span>
          </Fragment>
        ))}
      </div>
      {attachments.length > 0 && (
        <div className="flex max-h-[min(40vh,240px)] min-w-0 flex-wrap items-end gap-2 overflow-y-auto scrollbar-thin pt-1.5 pr-1.5" role="list" aria-label="Attached files" data-testid="attachment-list">
          {attachments.map((a) => {
            const isPasted = !a.refused && isPastedTextFileName(a.name);
            return (
              <span key={a.id} role="listitem" className="min-w-0 max-w-full">
                {a.refused ? (
                  <FileChip
                    name={a.name}
                    refused={REFUSED_LABEL[a.refused]}
                    title={`${a.name}: ${REFUSED_LABEL[a.refused]}, not sent`}
                    onRemove={() => attach.remove(a.id)}
                  />
                ) : (
                  <AttachmentPreview
                    name={a.name}
                    displayName={isPasted ? pastedTextTitle(a.name) : undefined}
                    size={a.size}
                    thumbnail={a.previewUrl}
                    text={a.text}
                    note={a.note}
                    onView={a.previewUrl ? () => view(a.id) : undefined}
                    onOpen={isPasted ? () => setPreviewId(a.id) : undefined}
                    onRemove={() => attach.remove(a.id)}
                  />
                )}
              </span>
            );
          })}
        </div>
      )}
      {previewing && (
        <PastedTextPreviewDialog
          attachment={previewing}
          onClose={() => setPreviewId(null)}
          onInsertAsText={(content) => {
            attach.insertText(content);
            attach.remove(previewing.id);
            setPreviewId(null);
          }}
        />
      )}
    </div>
  );
}

function PastedTextPreviewDialog({
  attachment,
  onClose,
  onInsertAsText,
}: {
  attachment: Attachment;
  onClose: () => void;
  onInsertAsText: (content: string) => void;
}) {
  const [content, setContent] = useState<string | null>(() => {
    if (attachment.fullText !== undefined) return attachment.fullText;
    if (attachment.file?.data) return decodeBase64Utf8(attachment.file.data);
    return null;
  });
  const [loading, setLoading] = useState(content === null && Boolean(attachment.file?.path));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (content !== null || !attachment.file?.path) return;
    let live = true;
    setLoading(true);
    void Promise.resolve(fs.readText(attachment.file.path))
      .then((read) => {
        if (!live) return;
        setContent(read && !read.binary ? read.content : "");
      })
      .catch(() => {
        if (live) setContent("");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [attachment.file?.path, content]);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const title = pastedTextTitle(attachment.name);
  const subtitle = content !== null ? longPasteLabel(content.length, countLines(content)) : (attachment.note ?? "");

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent layout="pinned" width="max-w-[40rem]" data-testid="pasted-text-preview-dialog">
        <DialogHeader>
          <DialogTitle className="text-base font-medium text-foreground">{title}</DialogTitle>
          {subtitle && <DialogDescription className="text-xs text-muted-foreground">{subtitle}</DialogDescription>}
        </DialogHeader>
        <DialogScrollArea aria-label={`${title} contents`}>
          <div className="rounded-lg border border-hairline bg-raised p-3 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere select-text text-foreground">
            {loading ? (
              <span className="text-muted-foreground">Loading pasted text…</span>
            ) : content ? (
              content
            ) : (
              <span className="text-muted-foreground">Unable to preview pasted text.</span>
            )}
          </div>
        </DialogScrollArea>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!content}
            onClick={() => { if (content) void copyText(content).then(() => setCopied(true)); }}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!content}
            onClick={() => { if (content) onInsertAsText(content); }}
          >
            Insert as text
          </Button>
          <Button type="button" size="sm" variant="accent" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
