import { useRef, useState, type ChangeEvent } from "react";
import { Loader2, Paperclip, Send, X } from "@/icons";
import { openSupportReport } from "@/components/SupportReportDialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  MAX_FEEDBACK_ATTACHMENTS,
  sendLocalFeedback,
  type FeedbackAttachment,
} from "@/lib/localDiagnostics";

type FeedbackTypeId =
  | "bug"
  | "feature"
  | "auth-billing"
  | "remote-control"
  | "general";

const FEEDBACK_TYPES: readonly {
  id: FeedbackTypeId;
  label: string;
  placeholder: string;
  showSteps: boolean;
}[] = [
  {
    id: "bug",
    label: "Bug Report",
    placeholder: "Describe the bug you encountered...",
    showSteps: true,
  },
  {
    id: "feature",
    label: "Feature Request",
    placeholder: "Describe the feature you would like to see...",
    showSteps: false,
  },
  {
    id: "auth-billing",
    label: "Auth and Billing",
    placeholder: "Describe your authentication or billing issue...",
    showSteps: false,
  },
  {
    id: "remote-control",
    label: "Remote Control Issue",
    placeholder: "Describe the remote control issue you encountered...",
    showSteps: true,
  },
  {
    id: "general",
    label: "General Feedback",
    placeholder: "Share your thoughts or suggestions...",
    showSteps: false,
  },
];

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
 * Settings → Give Feedback: embedded feedback form with Feedback Type radio
 * group, Description guidance, and Steps to Reproduce.
 */
export function GiveFeedbackSettingsTab() {
  const [feedbackType, setFeedbackType] = useState<FeedbackTypeId>("bug");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState("");
  const [includeLogs, setIncludeLogs] = useState(true);
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selectedSpec = FEEDBACK_TYPES.find((item) => item.id === feedbackType) ?? FEEDBACK_TYPES[0];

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

  const handleSubmit = async () => {
    if (!description.trim()) {
      setError("Please describe your feedback before submitting.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const parts = [
        `[${selectedSpec.label}]`,
        description.trim(),
        steps.trim() ? `Steps to Reproduce:\n${steps.trim()}` : null,
      ].filter(Boolean);
      const result = await sendLocalFeedback({
        message: parts.join("\n\n"),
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
      setDescription("");
      setSteps("");
      setAttachments([]);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6" data-testid="give-feedback-settings-tab">
      {/* Feedback Type radio group */}
      <fieldset className="flex flex-col gap-2.5" disabled={busy}>
        <legend className="mb-2 text-xs font-medium text-foreground">Feedback Type</legend>
        <div role="radiogroup" aria-label="Feedback Type" className="flex flex-col gap-2">
          {FEEDBACK_TYPES.map((item) => {
            const checked = feedbackType === item.id;
            return (
              <label
                key={item.id}
                className="inline-flex w-fit cursor-pointer items-center gap-2.5 text-xs select-none"
              >
                <input
                  type="radio"
                  name="feedback-type"
                  value={item.id}
                  checked={checked}
                  onChange={() => setFeedbackType(item.id)}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                    checked
                      ? "border-accent bg-accent/15"
                      : "border-hairline-strong bg-transparent",
                  )}
                >
                  {checked && <span className="size-2 rounded-full bg-accent" />}
                </span>
                <span className={cn(checked ? "font-medium text-foreground" : "text-muted-foreground")}>
                  {item.label}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {/* Description */}
      <div className="flex flex-col gap-2">
        <label htmlFor="feedback-description" className="text-xs font-medium text-foreground">
          Description
        </label>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Please describe the issue in detail. The more actionable your feedback, the quicker our team can address your request. Some helpful information includes:
        </p>
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
          <li>Steps to reproduce the issue</li>
          <li>Expected behavior</li>
          <li>Actual behavior</li>
          <li>Any error messages</li>
          <li>Any relevant information</li>
        </ul>
        <textarea
          id="feedback-description"
          aria-label="Description"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          rows={6}
          maxLength={8000}
          disabled={busy}
          placeholder={selectedSpec.placeholder}
          className="mt-1 w-full resize-y rounded-lg border border-hairline bg-well/60 px-3 py-2.5 text-xs leading-relaxed text-foreground outline-none transition-colors placeholder:text-faint focus:border-ring"
        />
      </div>

      {/* Steps to Reproduce */}
      {selectedSpec.showSteps && (
        <div className="flex flex-col gap-2">
          <label htmlFor="feedback-steps" className="text-xs font-medium text-foreground">
            Steps to Reproduce
          </label>
          <textarea
            id="feedback-steps"
            aria-label="Steps to Reproduce"
            value={steps}
            onChange={(event) => setSteps(event.target.value)}
            rows={4}
            maxLength={4000}
            disabled={busy}
            placeholder="Please list the steps to reproduce the issue"
            className="w-full resize-y rounded-lg border border-hairline bg-well/60 px-3 py-2.5 text-xs leading-relaxed text-foreground outline-none transition-colors placeholder:text-faint focus:border-ring"
          />
        </div>
      )}

      {/* Attachments & logs */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={includeLogs}
              disabled={busy}
              onChange={(event) => setIncludeLogs(event.target.checked)}
              className="size-3.5 rounded accent-accent"
            />
            <span>Include recent redacted logs</span>
          </label>

          <div className="flex items-center gap-2">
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
              <Paperclip aria-hidden className="size-3" />
              Attach images ({attachments.length}/{MAX_FEEDBACK_ATTACHMENTS})
            </Button>
          </div>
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
                  onClick={() => setAttachments((current) => current.filter((_, idx) => idx !== index))}
                  className="text-faint hover:text-foreground"
                >
                  <X aria-hidden className="size-3" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
        <button
          type="button"
          onClick={openSupportReport}
          className="text-xs text-muted-foreground outline-none transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Send a support report instead
        </button>
        <Button
          type="button"
          size="sm"
          disabled={busy || !description.trim()}
          onClick={() => void handleSubmit()}
        >
          {busy ? <Loader2 className="animate-spin" /> : <Send />}
          Submit Feedback
        </Button>
      </div>
    </div>
  );
}
