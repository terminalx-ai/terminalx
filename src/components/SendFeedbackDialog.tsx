import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { Paperclip, Send, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  MAX_FEEDBACK_ATTACHMENTS,
  onOpenSendFeedback,
  sendLocalFeedback,
  type FeedbackAttachment,
} from "@/lib/localDiagnostics";
import { profile } from "@/lib/platform";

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
 * Settings › About › Help and the Help menu.
 */
export function SendFeedbackDialog() {
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState("");
  const [message, setMessage] = useState("");
  const [includeLogs, setIncludeLogs] = useState(true);
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => onOpenSendFeedback(() => setOpen(true)), []);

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
      <DialogContent className="max-w-lg" data-testid="send-feedback-dialog">
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
          <DialogDescription>
            Share a bug report or suggestion for TerminalX {version ? `v${version}` : ""} on {profile.osName}.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between rounded-md bg-well px-2.5 py-1.5 text-2xs text-muted-foreground">
            <span>Version</span>
            <span className="font-mono text-foreground" data-testid="feedback-version">
              TerminalX {version || "…"} · {profile.osName}
            </span>
          </div>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-foreground">Message</span>
            <textarea
              aria-label="Message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              rows={5}
              maxLength={8000}
              disabled={busy}
              placeholder="What happened, what did you expect, or what would make TerminalX better?"
              className="w-full resize-y rounded-md border border-border bg-well px-2.5 py-2 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
            />
          </label>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                Attach images · up to {MAX_FEEDBACK_ATTACHMENTS} ({attachments.length}/{MAX_FEEDBACK_ATTACHMENTS})
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                aria-label="Attach images"
                className="hidden"
                onChange={(event) => void handleFilesSelected(event)}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || attachments.length >= MAX_FEEDBACK_ATTACHMENTS}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="size-3" /> Attach images
              </Button>
            </div>
            {attachments.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label="Attached images">
                {attachments.map((item, index) => (
                  <li
                    key={`${item.name}:${index}`}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-hairline bg-well px-2 py-1 text-2xs"
                  >
                    <span className="max-w-44 truncate">{item.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${item.name}`}
                      disabled={busy}
                      onClick={() => removeAttachment(index)}
                      className="text-faint hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <label className="flex items-start gap-2 rounded-md border border-hairline bg-well/50 p-2.5">
            <input
              type="checkbox"
              checked={includeLogs}
              disabled={busy}
              onChange={(event) => setIncludeLogs(event.target.checked)}
              className="mt-0.5"
            />
            <span className="min-w-0">
              <span className="block font-medium text-foreground">Include recent logs</span>
              <span className="block text-2xs text-muted-foreground">
                Adds a redacted summary of recent app log errors and versions. API keys, tokens, and sensitive environment variables are stripped before leaving this computer.
              </span>
            </span>
          </label>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={resetAndClose}>
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={busy || !message.trim()} onClick={() => void handleSubmit()}>
              {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Send />}
              Send feedback
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
