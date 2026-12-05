import { useRef, useState } from "react";
import { Check, Copy, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, type CloudScheduleWebhookTrigger } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { showError } from "@/lib/errorToasts";
import { whenText } from "@/lib/cloudSchedules";
import { useAutomationFence } from "./CloudAutomationScope";

export function WebhookPayloadHint() {
  return (
    <p className="text-2xs text-muted-foreground">
      Fields in the JSON body are available in the prompt as{" "}
      <code className="rounded border border-hairline bg-well px-1 py-0.5 font-mono text-foreground">{"{{payload.*}}"}</code>.
    </p>
  );
}

function WebhookCopyButton({ label, value }: { label: string; value: string }) {
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await copyText(value);
      setStatus("Copied");
    } catch {
      setStatus("Could not copy");
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button type="button" size="xs" variant="secondary" onClick={() => void copy()}>
        {status === "Copied" ? <Check className="text-add" /> : <Copy />}
        {label}
      </Button>
      <span role="status" className="text-2xs text-muted-foreground">{status}</span>
    </div>
  );
}

function WebhookSecret({ secret }: { secret: string }) {
  return (
    <div className="flex flex-col gap-2 text-xs">
      <p className="text-muted-foreground">Copy this secret now. It is only shown here once.</p>
      <code className="min-w-0 break-all rounded-xl border border-hairline bg-well px-3 py-2.5 font-mono text-2xs text-foreground select-text">
        {secret}
      </code>
      <WebhookCopyButton label="Copy secret" value={secret} />
    </div>
  );
}

export function WebhookSecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* Skip the shared exit animation, which clones the dialog content on unmount. */}
      <DialogContent
        width="max-w-md"
        data-state={undefined}
        data-testid="webhook-secret"
        className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated"
      >
        <DialogHeader>
          <DialogTitle>Webhook secret</DialogTitle>
          <DialogDescription>Set TERMINALX_WEBHOOK_SECRET in the tools that call this automation.</DialogDescription>
        </DialogHeader>
        <WebhookSecret secret={secret} />
        <DialogFooter>
          <Button variant="accent" size="sm" onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WebhookDetails({ trigger, orgId, scheduleId, disabled, onRotated }: {
  trigger: CloudScheduleWebhookTrigger;
  orgId: string;
  scheduleId: string;
  disabled: boolean;
  onRotated: (trigger: CloudScheduleWebhookTrigger) => void;
}) {
  const capture = useAutomationFence();
  const [confirming, setConfirming] = useState(false);
  const [rotating, setRotating] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [rotated, setRotated] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const { url, secretUpdatedAt } = trigger;
  const quotedUrl = "'" + url.replaceAll("'", "'\"'\"'") + "'";
  const curl = [
    "curl --request POST \\",
    '  --header "Authorization: Bearer $TERMINALX_WEBHOOK_SECRET" \\',
    "  --header 'Content-Type: application/json' \\",
    `  --data '{"ref":"main"}' ${quotedUrl}`,
  ].join("\n");

  const rotate = async () => {
    const current = capture();
    if (!current() || disabled || inFlight.current) return;
    inFlight.current = true;
    setRotating(true);
    setError(null);
    try {
      const response = await api.cloudAutomationRotateWebhookSecret(scheduleId, orgId);
      if (!current()) return;
      if (response.webhookTrigger) onRotated(response.webhookTrigger);
      setRotated(true);
      setSecret(response.webhookSecret ?? null);
      setConfirming(false);
      showError("Set the new secret in the tools that call this automation", undefined, { title: "Webhook secret rotated", tone: "success" });
    } catch {
      if (current()) setError("Could not rotate the webhook secret. Check the connection and try again.");
    } finally {
      inFlight.current = false;
      if (current()) setRotating(false);
    }
  };

  return (
    <section
      className="mt-1 flex min-w-0 flex-col gap-2.5 rounded-xl border border-hairline bg-well/60 p-3 text-xs"
      aria-label="Webhook details"
      data-testid="webhook-details"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {rotated ? (
          <span className="tx-status-pill tx-pill-success text-2xs">New secret · just now</span>
        ) : secretUpdatedAt ? (
          <span className="text-2xs text-muted-foreground">Secret updated {whenText(secretUpdatedAt)}</span>
        ) : (
          <span className="text-2xs font-medium text-muted-foreground">Webhook endpoint</span>
        )}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={() => { setError(null); setConfirming(true); }}
        >
          <RefreshCw /> Rotate secret
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg border border-hairline bg-background/60 px-2.5 py-1.5 font-mono text-2xs text-foreground select-text">
          {url}
        </code>
        <WebhookCopyButton label="Copy URL" value={url} />
      </div>
      {rotated && <p className="text-2xs text-muted-foreground">The old secret now returns 401.</p>}
      {secret && <WebhookSecretDialog secret={secret} onClose={() => setSecret(null)} />}
      <pre className="min-w-0 break-all whitespace-pre-wrap rounded-lg border border-hairline bg-background/60 px-2.5 py-2 font-mono text-2xs text-foreground select-text">
        {curl}
      </pre>
      <WebhookPayloadHint />
      <Dialog open={confirming} onOpenChange={(open) => { if (!open && !inFlight.current) setConfirming(false); }}>
        <DialogContent
          width="max-w-md"
          data-testid="webhook-rotate-confirm"
          className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated"
        >
          <DialogHeader>
            <DialogTitle>Rotate the webhook secret?</DialogTitle>
            <DialogDescription>
              The old secret stops working immediately and requests using it return 401. Update the tools that call this automation with the new secret. The URL stays the same.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={rotating} onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={rotating || disabled} onClick={() => void rotate()}>
              {rotating ? "Rotating…" : "Rotate secret"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
