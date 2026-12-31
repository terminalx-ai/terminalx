import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { Paperclip, Send, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  consumePendingSendFeedbackOpen,
  MAX_FEEDBACK_ATTACHMENTS,
  onOpenSendFeedback,
  sendLocalFeedback,
  type FeedbackAttachment,
} from "@/lib/localDiagnostics";
import { profile, thisComputer } from "@/lib/platform";

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.readAsDataURL(file);
  });
}

/**
 * In-app Send feedback dialog (PRO-142, `⌘⌥F`), reachable from
 * Settings → About → Help and the Help menu.
 */
export function SendFeedbackDialog() {
  const [open, setOpen] = useState(() => consumePendingSendFeedbackOpen());
  const [version, setVersion] = useState("");
  const [message, setMessage] = useState("");
  const [includeLogs, setIncludeLogs] = useState(true);
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => onOpenSendFeedback(() => {
    consumePendingSendFeedbackOpen();
    setOpen(true);
  }), []);

  useEffect(() => {
    if (!open || version) return;
    getVersion().then(setVersion).catch(() => setVersion("dev"));
  }, [open, version]);

  const resetAndClose = () => {
    setOpen(false);
    setMessage("");
    setIncludeLogs(true);
    setAttachments([]);
    setError(null);
  };

  const handleFilesSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    setError(null);
    const remaining = MAX_FEEDBACK_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setError(`You can attach up to ${MAX_FEEDBACK_ATTACHMENTS} images.`);
      return;
    }
    const chosen = files.filter((file) => file.type.startsWith("image/")).slice(0, remaining);
    if (files.length > remaining) {
      setError(`Only up to ${MAX_FEEDBACK_ATTACHMENTS} images can be attached.`);
    }
    try {
      const loaded = await Promise.all(
        chosen.map(async (file) => ({
          name: file.name,
          mimeType: file.type || "image/png",
          dataBase64: await readFileAsBase64(file),
        })),
      );
      setAttachments((current) => [...current, ...loaded].slice(0, MAX_FEEDBACK_ATTACHMENTS));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const removeAttachment = (index: number) => {
    setAttachments((current) => current.filter((_, idx) => idx !== index));
    setError(null);
  };

  const handleSubmit = async () => {
    if (!message.trim()) {
      setError("Please enter a message before sending.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await sendLocalFeedback({
        message: message.trim(),
        includeLogs,
        attachments,
      });
      if (!result.submitted && result.fallbackUrl) {
        await openExternalWebUrl(result.fallbackUrl);
      }
      showError("", undefined, {
        title: "Thanks, your feedback was sent",
        key: "send-feedback",
        tone: "success",
        copy: false,
      });
      resetAndClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) { if (!next) resetAndClose(); else setOpen(true); } }}>
      <DialogContent data-testid="send-feedback-dialog">
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
          <DialogDescription>A bug, or something that would make TerminalX better. Goes with your version: <span data-testid="feedback-version">TerminalX {version || "…"} on {profile.osName}</span>.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 text-body">
          <div className="tx-field rounded-[12px]">
            <textarea
              autoFocus
              aria-label="Message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && message.trim() && !busy) { event.preventDefault(); void handleSubmit(); } }}
              rows={6}
              maxLength={8000}
              disabled={busy}
              placeholder="What happened, and what did you expect?"
              className="block w-full resize-y bg-transparent px-3 py-2.5 text-body text-foreground outline-none placeholder:text-faint"
            />
            <div className="flex flex-wrap items-center gap-1.5 px-2 pb-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                aria-label="Attach images"
                className="hidden"
                onChange={(event) => void handleFilesSelected(event)}
              />
              <Button type="button" size="xs" variant="ghost" title={`Attach images · up to ${MAX_FEEDBACK_ATTACHMENTS}`} disabled={busy || attachments.length >= MAX_FEEDBACK_ATTACHMENTS} onClick={() => fileInputRef.current?.click()}>
                <Paperclip /> Attach images
              </Button>
              {attachments.length > 0 && (
                <ul className="contents" aria-label="Attached images">
                  {attachments.map((item, index) => (
                    <li key={`${item.name}:${index}`}>
                      <button type="button" aria-label={`Remove ${item.name}`} title={`Remove ${item.name}`} disabled={busy} onClick={() => removeAttachment(index)} className="tx-control tx-pressable inline-flex h-6.5 max-w-44 items-center gap-1 rounded-[8px] ps-2.5 pe-1.5 text-body text-foreground">
                        <span className="truncate">{item.name}</span><X aria-hidden className="size-3 shrink-0 text-faint" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {attachments.length > 0 && <span className="ms-auto pe-1 tabular-nums text-faint">{attachments.length} of {MAX_FEEDBACK_ATTACHMENTS}</span>}
            </div>
          </div>
          <Checkbox checked={includeLogs} disabled={busy} onChange={setIncludeLogs} label="Include recent logs" className="items-start gap-2.5">
            <span className="-mt-0.5 min-w-0">
              <span className="block font-medium text-foreground">Include recent logs</span>
              A summary of recent errors. Keys, tokens and secret variables are taken out before it leaves {thisComputer}.
            </span>
          </Checkbox>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={resetAndClose}>Cancel</Button>
          <Button type="button" disabled={busy || !message.trim()} onClick={() => void handleSubmit()}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Send />}
            Send feedback
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
